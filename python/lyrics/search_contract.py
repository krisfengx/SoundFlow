# -*- coding: utf-8 -*-
"""多源歌词检索的稳定契约层。

worker / 前端只依赖本模块定义的数据形状；新增歌词来源只需实现
:class:`LyricProvider` 并注册到 :class:`SearchService`，无需改动
``worker_lyrics.py`` 的两个 action 协议。

兼容性约束（旧调用方不能破坏）：

* ``search_lyrics`` 的 ``task_done.results`` 仍含
  ``songId / name / artist / album / durationMs``；
* ``fetch_lyrics`` 仍接受纯数字 ``songId``（按网易云处理）；
* fetch 结果仍含 ``lyricsText / format / wordLevel / translationIncluded``。

新增字段全部可选：候选的 ``id / source / sourceLabel / wordLevel``，
fetch 结果的 ``source / id``。前端可以只认旧字段。

跨请求状态放在 opaque token 里（provider + base64url 的候选快照），
不需要服务端会话，也不把歌词文本塞进返回列表。
"""
from __future__ import annotations

import base64
import gzip
import json
import re
import unicodedata
import urllib.request
from dataclasses import dataclass, field
from typing import Any, Protocol, runtime_checkable

from ._ssl import shared_ssl_context

LEGACY_PROVIDER = "netease"
_DEFAULT_UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
               "(KHTML, like Gecko) Chrome/126.0 Safari/537.36")


class SearchError(RuntimeError):
    """检索或拉取失败（可展示给用户的可重试错误）。"""


def _b64u(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")


def _unb64u(text: str) -> bytes:
    return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))


@dataclass(frozen=True)
class Candidate:
    """来源无关的歌曲候选。

    ``ref`` 只放该来源 fetch 所需的最小参数（如 QQ 的 mid、酷狗的 hash），
    会随 token 一起回传；不放敏感信息。排序/状态字段与参考项目的
    ``LyricsSearchCandidate`` 对齐，供聚合去重与相关性排序使用。
    """

    provider: str
    track_id: str
    name: str
    artist: str = ""
    album: str = ""
    duration_ms: int = 0
    word_level: bool = False
    ref: dict[str, Any] = field(default_factory=dict)
    # --- 参考项目对齐字段（全部有默认值，不破坏旧 worker 调用） ---
    provider_id: str = ""
    provider_name: str = ""
    source_url: str = ""
    source_priority: int = 0
    provider_position: int = 10_000
    query_variant_index: int = 0
    lyrics_loaded: bool = False
    load_error: str = ""
    line_lyrics: str = ""
    verbatim_lyrics: str = ""
    plain_lyrics: str = ""
    translation_lyrics: str = ""
    provider_payload: Any | None = None
    lyrics_payload: Any | None = None
    title_match_tier: int = 0
    title_score: float = 0.0
    artist_score: float = 0.0
    album_score: float = 0.0
    lyrics_score: float = 0.0
    display_score: float = 0.0
    match_source: str = ""

    def __post_init__(self) -> None:
        # 旧调用方不传 provider_id，自动与 provider 保持一致。
        if not self.provider_id:
            object.__setattr__(self, "provider_id", self.provider)

    @property
    def title(self) -> str:
        return self.name

    @property
    def key(self) -> str:
        """参考项目的去重键：来源 + 曲目 ID（同歌可跨来源保留）。"""
        return f"{self.provider}:{self.track_id}"

    @property
    def token(self) -> str:
        return encode_candidate(self)

    def to_worker_dict(self, *, source_label: str = "") -> dict[str, Any]:
        """转成 worker ``search_lyrics`` 的结果项（旧字段 + 新字段）。"""
        return {
            "songId": int(self.track_id) if self.track_id.isdigit() else 0,
            "id": self.token,
            "name": self.name,
            "artist": self.artist,
            "album": self.album,
            "durationMs": int(self.duration_ms or 0),
            "source": self.provider,
            "sourceLabel": source_label or self.provider,
            "wordLevel": bool(self.word_level),
            # 匹配度明细：界面用它显示「匹配字段: 歌名；歌名 100 / 歌手 0 / …」
            "titleScore": round(float(self.title_score or 0)),
            "artistScore": round(float(self.artist_score or 0)),
            "albumScore": round(float(self.album_score or 0)),
            "lyricsScore": round(float(self.lyrics_score or 0)),
            "matchSource": self.match_source or "",
        }


def encode_candidate(candidate: Candidate) -> str:
    """把候选编码成 ``provider:base64url(json)`` 字符串。"""
    payload = {
        "id": candidate.track_id,
        "n": candidate.name,
        "a": candidate.artist,
        "al": candidate.album,
        "d": int(candidate.duration_ms or 0),
        "w": 1 if candidate.word_level else 0,
        "u": candidate.source_url or "",
        "p": candidate.provider_name or "",
        "r": dict(candidate.ref or {}),
    }
    raw = json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    return f"{candidate.provider}:{_b64u(raw)}"


def decode_candidate(token: str) -> Candidate:
    """从 token 还原候选；纯数字按网易云旧协议处理。"""
    text = (token or "").strip()
    if not text:
        raise SearchError("歌词来源标识为空")
    if text.isdigit():
        return Candidate(provider=LEGACY_PROVIDER, track_id=text, name="")
    provider, sep, encoded = text.partition(":")
    if not sep or not provider or not encoded:
        raise SearchError("歌词来源标识格式无效")
    try:
        payload = json.loads(_unb64u(encoded).decode("utf-8"))
    except Exception as exc:  # noqa: BLE001 — 统一为可展示错误
        raise SearchError("歌词来源标识无法解析") from exc
    if not isinstance(payload, dict) or not str(payload.get("id") or ""):
        raise SearchError("歌词来源标识缺少曲目 ID")
    ref = payload.get("r")
    return Candidate(
        provider=provider,
        track_id=str(payload["id"]),
        name=str(payload.get("n") or ""),
        artist=str(payload.get("a") or ""),
        album=str(payload.get("al") or ""),
        duration_ms=int(payload.get("d") or 0),
        word_level=bool(payload.get("w")),
        ref=dict(ref) if isinstance(ref, dict) else {},
        source_url=str(payload.get("u") or ""),
        provider_name=str(payload.get("p") or ""),
    )


@dataclass
class FetchedLyrics:
    """来源无关的歌词正文；行级/逐字/翻译分轨与参考候选保持一致。"""

    lyrics_text: str
    provider: str
    token: str = ""
    word_level: bool = False
    translation_included: bool = False
    line_lyrics: str = ""
    verbatim_lyrics: str = ""
    plain_lyrics: str = ""
    translation_lyrics: str = ""
    annotation_lyrics: str = ""
    # 「省略歌曲介绍」关闭时用的逐字轨：含被剥掉的介绍行，且同样带字级时间戳。
    raw_verbatim_lyrics: str = ""
    sanitized: bool = True
    source_url: str = ""

    @property
    def best_text(self) -> str:
        """真实逐字优先；否则行级优先，估算逐字只作为独立轨道返回。"""
        if self.word_level and self.verbatim_lyrics.strip():
            return self.verbatim_lyrics.strip()
        return (
            self.line_lyrics.strip()
            or self.plain_lyrics.strip()
            or self.verbatim_lyrics.strip()
            or self.lyrics_text.strip()
        )

    def to_worker(self, *, song_name: str = "", token: str = "") -> dict[str, Any]:
        """转成 worker ``fetch_lyrics`` 的结果（旧字段 + 新字段）。"""
        payload: dict[str, Any] = {
            "lyricsText": self.best_text,
            "format": "lrc",
            "wordLevel": bool(self.word_level),
            "translationIncluded": bool(self.translation_included),
            "source": self.provider,
            "id": token or self.token,
            "songName": song_name,
            "lineLyrics": self.line_lyrics,
            "verbatimLyrics": self.verbatim_lyrics,
            "plainLyrics": self.plain_lyrics,
            "translationLyrics": self.translation_lyrics,
            "annotationLyrics": self.annotation_lyrics,
        }
        if self.raw_verbatim_lyrics:
            payload["rawVerbatimLyrics"] = self.raw_verbatim_lyrics
        return payload


@runtime_checkable
class LyricProvider(Protocol):
    """歌词来源插件协议。实现者不应依赖任何 UI 框架。"""

    key: str
    label: str

    def search(self, query: str, limit: int) -> list[Candidate]:
        """关键词搜歌；网络错误抛 SearchError。"""
        ...

    def fetch(self, candidate: Candidate) -> FetchedLyrics:
        """按候选拉取歌词正文；无歌词抛 SearchError。"""
        ...


def http_json(
    url: str,
    *,
    data: bytes | None = None,
    headers: dict[str, str] | None = None,
    timeout: int = 12,
) -> Any:
    """所有 provider 共用的 HTTP+JSON 出口，便于测试统一 mock。

    代理由 worker 进程的 ``configure_process_proxy`` 统一注入环境变量，
    这里不自行读取代理配置。
    """
    merged = {"User-Agent": _DEFAULT_UA, "Accept": "application/json, text/plain, */*"}
    merged.update(headers or {})
    req = urllib.request.Request(url, data=data, headers=merged)
    try:
        with urllib.request.urlopen(
            req, timeout=timeout, context=shared_ssl_context()
        ) as resp:
            payload = resp.read()
            encoding = getattr(resp, "headers", {}).get("Content-Encoding", "")
            if "gzip" in encoding.lower() or payload[:2] == b"\x1f\x8b":
                payload = gzip.decompress(payload)
            body = payload.decode("utf-8", "replace")
    except Exception as exc:  # noqa: BLE001 — 统一为可展示错误
        raise SearchError(f"请求失败: {exc}") from exc
    try:
        return json.loads(body)
    except (ValueError, TypeError) as exc:
        raise SearchError("返回内容不是合法 JSON") from exc


def _norm_key(text: str) -> str:
    return "".join(
        ch for ch in unicodedata.normalize("NFKC", text or "").casefold()
        if ch.isalnum()
    )


# 参考项目的来源优先级：QQ > 酷狗 > 网易 > UtaTen > LRCLIB。
SOURCE_PRIORITIES = {"qq": 40, "kugou": 30, "netease": 20, "utaten": 15, "lrclib": 10}
PROVIDER_PAGE_SIZE = 25


class SearchService:
    """串行聚合（单源失败隔离），按参考项目做相关性排序与去重。

    串行而非线程池是有意的：worker 侧已有代理与取消语义，并发外部请求
    会让失败归因和超时更难控制；五个来源各自超时 12s，整体仍可接受。
    """

    def __init__(self, providers: list[LyricProvider]):
        self.providers = list(providers)
        self._by_key = {p.key: p for p in self.providers}
        self._priority = {
            p.key: SOURCE_PRIORITIES.get(p.key, idx) for idx, p in enumerate(self.providers)
        }

    def metadata(self) -> list[dict[str, str]]:
        return [{"key": p.key, "label": p.label} for p in self.providers]

    def _selected(self, sources: Any) -> list[LyricProvider]:
        if not sources:
            return list(self.providers)
        wanted = [sources] if isinstance(sources, str) else list(sources)
        keys = [str(item).strip() for item in wanted if str(item).strip()]
        if not keys:
            return list(self.providers)
        picked = [self._by_key[key] for key in keys if key in self._by_key]
        if not picked:
            raise SearchError("没有可用的歌词来源：" + ", ".join(keys))
        return picked

    def search_batch(
        self,
        query: str,
        limit: int = 10,
        sources: Any = None,
        *,
        provider_pages: dict[str, int] | None = None,
        artist: str = "",
    ) -> dict[str, Any]:
        """返回与参考 ``LyricsSearchBatch`` 等价的分页/溢出/错误状态。"""
        query = " ".join((query or "").split())
        artist = " ".join((artist or "").split())
        if not query and not artist:
            return {
                "results": [], "overflow_results": [], "next_provider_pages": {},
                "has_more": False, "errors": [], "provider_pages": {}, "limit": 10,
            }
        try:
            limit = max(1, min(int(limit), 1000))
        except (TypeError, ValueError):
            limit = 10
        from .lyrics_alignment import rank_candidate, sort_key

        ranked: dict[str, Candidate] = {}
        errors: list[str] = []
        next_provider_pages: dict[str, int] = {}
        rank_keyword = query or artist
        selected = self._selected(sources)
        request_pages = {
            provider.key: max(1, int((provider_pages or {}).get(provider.key, 1)))
            for provider in selected
        }
        for provider in selected:
            try:
                # 参考项目做法：每个来源独立页码，每次只取一页（25 条）。
                page = request_pages[provider.key]
                request_limit = PROVIDER_PAGE_SIZE
                if provider.key == "utaten":
                    found = provider.search(query, request_limit, artist=artist, page=page)
                else:
                    found = provider.search(query or artist, request_limit, page=page)
                if not isinstance(found, list):
                    found = []
                if len(found) >= request_limit:
                    next_provider_pages[provider.key] = page + 1
                for candidate in found:
                    candidate = rank_candidate(candidate, rank_keyword, artist=artist)
                    existing = ranked.get(candidate.key)
                    if existing is None or sort_key(candidate) > sort_key(existing):
                        ranked[candidate.key] = candidate
            except SearchError as exc:
                errors.append(f"{provider.label}: {exc}")
            except Exception as exc:  # noqa: BLE001 — 单源异常不能拖垮聚合
                errors.append(f"{provider.label}: {type(exc).__name__}: {exc}")

        if not ranked and errors:
            raise SearchError("；".join(errors))

        ordered = sorted(ranked.values(), key=sort_key, reverse=True)
        visible, overflow = ordered[:limit], ordered[limit:]
        def to_row(candidate: Candidate) -> dict[str, Any]:
            return candidate.to_worker_dict(
                source_label=getattr(self._by_key.get(candidate.provider), "label", candidate.provider)
            )

        rows = [to_row(candidate) for candidate in visible]
        overflow_rows = [to_row(candidate) for candidate in overflow]
        has_more = bool(next_provider_pages or overflow_rows)
        return {
            "results": rows,
            "overflow_results": overflow_rows,
            "next_provider_pages": next_provider_pages,
            "has_more": has_more,
            "errors": list(dict.fromkeys(errors)),
            "provider_pages": request_pages,
            "limit": limit,
        }

    def search(self, query: str, limit: int = 10, sources: Any = None, *, artist: str = "", provider_pages: dict[str, int] | None = None) -> list[dict[str, Any]]:
        batch = self.search_batch(query, limit=limit, sources=sources, artist=artist, provider_pages=provider_pages)
        rows = batch["results"]
        # worker 的 task_done 只透传 results；把分页状态附带在每行，供前端滚动加载。
        for row in rows:
            row["hasMore"] = bool(batch["has_more"])
            row["searchErrors"] = list(batch["errors"])
        return rows

    def fetch(self, token: str, *, song_name: str = "") -> dict[str, Any]:
        candidate = decode_candidate(token)
        provider = self._by_key.get(candidate.provider)
        if provider is None:
            raise SearchError(f"暂不支持的歌词来源: {candidate.provider}")
        result = provider.fetch(candidate)
        if not result.best_text.strip():
            raise SearchError("该歌曲没有可用的歌词")
        payload = result.to_worker(song_name=song_name, token=candidate.token)
        # 「省略歌曲介绍」开关需要原/过滤两版：provider 清洗时记录了去掉
        # 介绍前的文本；仅当它和过滤版不同才附带，避免多余字段。
        raw = str(candidate.ref.get("_raw_cleaned_lyrics") or "").strip()
        if raw:
            if raw != payload.get("lyricsText"):
                payload["rawLyricsText"] = raw
            # 参考项目的按字视图会把含介绍行一起转成增强 LRC，
            # 因此「含介绍」版也要有完整的字级时间戳，而不是退回按行文本。
            if re.search(r"<\d{1,3}:\d{1,2}\.\d{2}>", raw):
                raw_verbatim = raw
            else:
                from . import lyrics_alignment as al
                raw_verbatim = al.build_estimated_verbatim_lrc(raw)
            if raw_verbatim and raw_verbatim != payload.get("verbatimLyrics"):
                result.raw_verbatim_lyrics = raw_verbatim
                payload["rawVerbatimLyrics"] = raw_verbatim
        candidate.ref.pop("_raw_cleaned_lyrics", None)
        return payload
