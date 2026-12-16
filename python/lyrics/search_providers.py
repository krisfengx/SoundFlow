# -*- coding: utf-8 -*-
"""歌词来源实现：网易云 / QQ 音乐 / 酷狗 / LRCLIB / UtaTen。

所有来源只产出 ``search_contract`` 定义的 Candidate / FetchedLyrics；
LRC 清洗、相关性字段、逐字转换统一走 :mod:`lyrics.lyrics_alignment`，
与参考项目的行为保持一致。网络出口统一走 ``search_contract.http_json``。
"""
from __future__ import annotations

import base64
import binascii
import hashlib
import json
import random
import re
import string
import time
import urllib.parse
import zlib

from . import lyrics_alignment as al
from .search_contract import (
    PROVIDER_PAGE_SIZE,
    SOURCE_PRIORITIES,
    Candidate,
    FetchedLyrics,
    SearchError,
    http_json,
)

_NETEASE_BASE = "https://music.163.com"
_NETEASE_MODULUS = (
    "00e0b509f6259df8642dbc35662901477df22677ec152b5ff68ace615bb7"
    "b725152b3ab17a876aea8a5aa76d2e417629ec4ee341f56135fccf695280"
    "104e0312ecbda92557c93870114af6c9d05c4f7f0c3685b7a46bee255932"
    "575cce10b424d813cfe4875d3e82047b97ddef52741d546b8e289dc6935b"
    "3ece0462db0a22b8e7"
)
_NETEASE_NONCE = "0CoJUm6Qyw8W8jud"
_NETEASE_PUBKEY = "010001"
_NETEASE_IV = "0102030405060708"

_YRC_LINE_RE = re.compile(r"^\[(\d+),(\d+)\](.*)$")
_YRC_WORD_RE = re.compile(r"\((\d+),(\d+),\d+\)([^()]*)")

_KUGOU_SALT = "LnT6xpN3khm36zse0QzvmgTZ3waWdRSA"
_KUGOU_KRC_KEY = b"@Gaw^2tGQ61-\xce\xd2ni"
_KRC_LINE_RE = re.compile(r"^\[(\d+),(\d+)\](.*)$")
_KRC_WORD_RE = re.compile(r"<(\d+),(\d+),\d+>([^<>]*)")
_LRC_WORD_TAG_RE = re.compile(r"<\d{1,3}:\d{1,2}\.\d{2}>")


def _ms_to_lrc_tag(ms: int) -> str:
    total_cs = max(0, int(ms) + 5) // 10
    return f"{total_cs // 6000:02}:{(total_cs % 6000) // 100:02}.{total_cs % 100:02}"


def _has_word_tags(text: str) -> bool:
    return bool(_LRC_WORD_TAG_RE.search(text or ""))


def _clean_lyrics(text: str, candidate: Candidate) -> str:
    """参考清洗链：统一时间戳/去元数据 → 去开头介绍行。

    同时把「去掉介绍前」的清洗结果存到 candidate.ref，供上层做
    「省略歌曲介绍」开关的原/过滤两版切换；不改变返回值语义。
    """
    cleaned = al.sanitize_lrc_text(text)
    candidate.ref["_raw_cleaned_lyrics"] = cleaned
    return al.strip_leading_intro_lines(
        cleaned, title=candidate.name, artist=candidate.artist, album=candidate.album
    )


def _snippet(text: str, limit: int = 180) -> str:
    plain = al.strip_lrc_timestamps(text)
    return plain[:limit]


# ---------------------------------------------------------------------------
# 网易云音乐
# ---------------------------------------------------------------------------

def yrc_to_lrc(yrc: str) -> str:
    """YRC 明文逐字 → 增强 LRC（每行 ``[mm:ss.xx]<mm:ss.xx>字…``）。"""
    return al.convert_yrc_text(yrc)[1]


def _netease_aes_b64(text: str, key: str) -> str:
    from Crypto.Cipher import AES

    pad = 16 - len(text.encode()) % 16
    data = (text + chr(pad) * pad).encode()
    cipher = AES.new(key.encode(), AES.MODE_CBC, _NETEASE_IV.encode())
    return base64.b64encode(cipher.encrypt(data)).decode()


def _netease_rsa(sec_key: str) -> str:
    value = int("".join(reversed(sec_key)).encode().hex(), 16)
    result = pow(value, int(_NETEASE_PUBKEY, 16), int(_NETEASE_MODULUS, 16))
    return f"{result:0256x}"


def _netease_weapi(path: str, payload: dict, timeout: int = 12) -> dict:
    text = json.dumps(payload)
    sec_key = "".join(random.choice(string.ascii_letters + string.digits) for _ in range(16))
    form = urllib.parse.urlencode({
        "params": _netease_aes_b64(_netease_aes_b64(text, _NETEASE_NONCE), sec_key),
        "encSecKey": _netease_rsa(sec_key),
    }).encode()
    url = f"{_NETEASE_BASE}{path.replace('/api/', '/weapi/', 1)}"
    return http_json(url, data=form, headers={
        "Referer": "https://music.163.com/",
        "Content-Type": "application/x-www-form-urlencoded",
        "Cookie": "os=pc; appver=2.9.7",
    }, timeout=timeout)


class NeteaseProvider:
    key = "netease"
    label = "网易云音乐"

    def search(self, query: str, limit: int, page: int = 1) -> list[Candidate]:
        data = http_json(
            f"{_NETEASE_BASE}/api/search/get/",
            data=urllib.parse.urlencode({"s": query, "type": 1, "limit": limit,
                                         "offset": max(0, page - 1) * limit}).encode(),
            headers={"Referer": "https://music.163.com/",
                     "Content-Type": "application/x-www-form-urlencoded"},
        )
        songs = ((data.get("result") or {}).get("songs") if isinstance(data, dict) else None) or []
        if not songs:
            fallback = http_json(
                f"{_NETEASE_BASE}/api/search/pc?s={urllib.parse.quote(query)}&type=1&limit={limit}",
                headers={"Referer": "https://music.163.com/"},
            )
            songs = ((fallback.get("result") or {}).get("songs") if isinstance(fallback, dict) else None) or []
        out: list[Candidate] = []
        for position, song in enumerate(songs, start=1):
            if not isinstance(song, dict) or not song.get("id"):
                continue
            out.append(Candidate(
                provider=self.key,
                track_id=str(song["id"]),
                name=str(song.get("name") or ""),
                artist=" / ".join(str(a.get("name") or "") for a in (song.get("artists") or [])[:3] if isinstance(a, dict)),
                album=str((song.get("album") or {}).get("name") or "") if isinstance(song.get("album"), dict) else "",
                duration_ms=int(song.get("duration") or 0),
                provider_name=self.label,
                source_priority=SOURCE_PRIORITIES[self.key],
                provider_position=position,
            ))
        return out[:limit]

    def fetch(self, candidate: Candidate) -> FetchedLyrics:
        translation = ""
        try:
            data = _netease_weapi("/api/song/lyric/v1", {
                "id": int(candidate.track_id), "cp": False, "tv": -1, "lv": -1,
                "rv": -1, "kv": -1, "yv": 1, "ytv": -1, "yrv": -1,
            })
            yrc = str((data.get("yrc") or {}).get("lyric") or "")
            translation = str((data.get("tlyric") or {}).get("lyric") or "")
            if yrc.strip():
                line, verbatim, plain = al.convert_yrc_text(yrc)
                line, verbatim = _clean_lyrics(line, candidate), _clean_lyrics(verbatim, candidate)
                if line or verbatim:
                    return FetchedLyrics(
                        lyrics_text=verbatim or line, provider=self.key,
                        word_level=_has_word_tags(verbatim),
                        translation_included=bool(translation.strip()),
                        line_lyrics=line, verbatim_lyrics=verbatim, plain_lyrics=plain,
                        translation_lyrics=al.sanitize_lrc_text(translation),
                    )
            lrc = str((data.get("lrc") or {}).get("lyric") or "")
            if lrc.strip():
                line = _clean_lyrics(lrc, candidate)
                return FetchedLyrics(
                    lyrics_text=line, provider=self.key,
                    translation_included=bool(translation.strip()),
                    line_lyrics=line, plain_lyrics=al.strip_lrc_timestamps(line),
                    translation_lyrics=al.sanitize_lrc_text(translation),
                )
        except Exception:  # noqa: BLE001 — 加密端点不可用（含缺依赖）时回退公开端点
            pass
        data = http_json(
            f"{_NETEASE_BASE}/api/song/lyric?id={int(candidate.track_id)}"
            "&lv=-1&kv=-1&tv=-1&rv=-1&yv=1",
            headers={"Referer": "https://music.163.com/"},
        )
        translation = str((data.get("tlyric") or {}).get("lyric") or "")
        line = _clean_lyrics(str((data.get("lrc") or {}).get("lyric") or ""), candidate)
        if not line:
            raise SearchError("该歌曲没有可用的 LRC 歌词")
        return FetchedLyrics(
            lyrics_text=line, provider=self.key,
            translation_included=bool(translation.strip()),
            line_lyrics=line, plain_lyrics=al.strip_lrc_timestamps(line),
            translation_lyrics=al.sanitize_lrc_text(translation),
        )


# ---------------------------------------------------------------------------
# LRCLIB（搜索结果自带歌词，fetch 不再发请求）
# ---------------------------------------------------------------------------

class LrclibProvider:
    key = "lrclib"
    label = "LRCLIB"

    def search(self, query: str, limit: int, page: int = 1) -> list[Candidate]:
        payload = http_json(
            "https://lrclib.net/api/search?" + urllib.parse.urlencode({"q": query, "page": page}),
            headers={"Accept": "application/json"},
        )
        if not isinstance(payload, list):
            raise SearchError("LRCLIB 返回数据格式异常")
        out: list[Candidate] = []
        for position, entry in enumerate(payload, start=1):
            if not isinstance(entry, dict) or not entry.get("id"):
                continue
            synced = al.sanitize_lrc_text(str(entry.get("syncedLyrics") or ""))
            plain = al.sanitize_lrc_text(str(entry.get("plainLyrics") or ""))
            if not synced and not plain:
                continue
            out.append(Candidate(
                provider=self.key,
                track_id=str(entry.get("id") or ""),
                name=str(entry.get("trackName") or ""),
                artist=str(entry.get("artistName") or ""),
                album=str(entry.get("albumName") or ""),
                duration_ms=int(float(entry.get("duration") or 0) * 1000),
                ref={"s": synced, "p": plain},
                provider_name=self.label,
                source_priority=SOURCE_PRIORITIES[self.key],
                provider_position=position,
                plain_lyrics=_snippet(plain or al.strip_lrc_timestamps(synced)),
                lyrics_loaded=bool(synced or plain),
            ))
            if len(out) >= limit:
                break
        return out

    def fetch(self, candidate: Candidate) -> FetchedLyrics:
        line = _clean_lyrics(str(candidate.ref.get("s") or ""), candidate)
        plain = al.strip_leading_intro_lines(
            str(candidate.ref.get("p") or ""),
            title=candidate.name, artist=candidate.artist, album=candidate.album,
        )
        if not line and not plain:
            plain = al.strip_lrc_timestamps(line)
        if not line and not plain:
            raise SearchError("LRCLIB 没有返回可用歌词")
        real_word = _has_word_tags(line)
        estimated = "" if not line or real_word else al.build_estimated_verbatim_lrc(line)
        return FetchedLyrics(
            lyrics_text=line or plain, provider=self.key,
            word_level=real_word,
            line_lyrics=line, verbatim_lyrics=line if real_word else estimated,
            plain_lyrics=plain,
        )


# ---------------------------------------------------------------------------
# QQ 音乐
# ---------------------------------------------------------------------------

def _qq_lyric_text(value: object) -> str:
    return al.coerce_qq_lyric(value)


class QqProvider:
    key = "qq"
    label = "QQ 音乐"

    def search(self, query: str, limit: int, page: int = 1) -> list[Candidate]:
        payload = {
            "comm": {"ct": 23, "cv": 0, "format": "json", "uin": 0},
            "req_0": {
                "module": "music.search.SearchCgiService",
                "method": "DoSearchForQQMusicDesktop",
                "param": {"remoteplace": "txt.mqq.all", "query": query,
                          "search_type": 0, "page_num": max(1, page), "num_per_page": limit},
            },
        }
        data = http_json(
            "https://u.y.qq.com/cgi-bin/musicu.fcg",
            data=json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8"),
            headers={"Content-Type": "application/json",
                     "Referer": "https://i2.y.qq.com/n3/other/pages/myqq/index.html",
                     "Accept-Encoding": "gzip", "User-Agent": "Mozilla/5.0"},
        )
        req = data.get("req_0") if isinstance(data, dict) else None
        req_data = req.get("data") if isinstance(req, dict) else None
        body = req_data.get("body") if isinstance(req_data, dict) else None
        song_group = body.get("song") if isinstance(body, dict) else None
        songs = song_group.get("list") if isinstance(song_group, dict) else None
        if not isinstance(songs, list):
            raise SearchError("QQ 音乐返回了无效的歌曲列表")
        out: list[Candidate] = []
        for position, song in enumerate(songs, start=1):
            if not isinstance(song, dict):
                continue
            mid = str(song.get("mid") or "")
            if not mid:
                continue
            artists = song.get("singer") or []
            album = song.get("album") if isinstance(song.get("album"), dict) else {}
            out.append(Candidate(
                provider=self.key,
                track_id=str(song.get("id") or mid),
                name=str(song.get("title") or song.get("name") or ""),
                artist=" / ".join(str(a.get("name") or "") for a in artists if isinstance(a, dict) and a.get("name")),
                album=str(album.get("name") or ""),
                duration_ms=int(float(song.get("interval") or 0) * 1000),
                ref={"mid": mid, "id": str(song.get("id") or "")},
                provider_name=self.label,
                source_priority=SOURCE_PRIORITIES[self.key],
                provider_position=position,
            ))
            if len(out) >= limit:
                break
        return out

    def _fetch_play_lyric_info(self, mid: str, song_id: int | None = None) -> dict:
        """参考项目的 GetPlayLyricInfo 备用接口：主接口缺翻译时使用。"""
        payload = {
            "comm": {"ct": 11, "cv": "1003006", "v": "1003006", "tmeAppID": "qqmusic"},
            "req": {
                "module": "music.musichallSong.PlayLyricInfo",
                "method": "GetPlayLyricInfo",
                "param": {"songMID": mid, "songID": song_id or 0,
                          "qrc": 0, "trans": 1, "roma": 0},
            },
        }
        try:
            response = http_json(
                "https://u.y.qq.com/cgi-bin/musicu.fcg",
                data=json.dumps(payload, ensure_ascii=False, separators=(",", ":")).encode("utf-8"),
                headers={"Content-Type": "application/json", "Referer": "https://y.qq.com/"},
            )
        except SearchError:
            return {}
        req = response.get("req") if isinstance(response, dict) else None
        data = req.get("data") if isinstance(req, dict) else None
        return data if isinstance(data, dict) else {}

    def fetch(self, candidate: Candidate) -> FetchedLyrics:
        mid = str(candidate.ref.get("mid") or "")
        if not mid:
            raise SearchError("QQ 音乐候选缺少 songmid")
        url = "https://c.y.qq.com/lyric/fcgi-bin/fcg_query_lyric_new.fcg?" + urllib.parse.urlencode({
            "songmid": mid, "g_tk": "5381", "loginUin": "0", "hostUin": "0",
            "format": "json", "inCharset": "utf8", "outCharset": "utf-8",
            "notice": "0", "platform": "yqq.json", "needNewCode": "0", "nobase64": "1",
        })
        try:
            data = http_json(url, headers={"Referer": "https://y.qq.com/"})
        except SearchError as exc:
            raise SearchError(f"QQ 音乐歌词请求失败: {exc}") from exc
        line = _qq_lyric_text(data.get("lyric") if isinstance(data, dict) else "")
        translation = al.strip_qq_translation_placeholders(
            _qq_lyric_text(data.get("trans") if isinstance(data, dict) else "")
        )
        if not line or not translation:
            try:
                song_id = int(candidate.ref.get("id") or candidate.track_id)
            except (TypeError, ValueError):
                song_id = 0
            modern = self._fetch_play_lyric_info(mid, song_id)
            if not translation:
                translation = al.strip_qq_translation_placeholders(_qq_lyric_text(
                    modern.get("trans") or modern.get("transLyric")
                    or modern.get("translate") or modern.get("translation")
                    or modern.get("lt_lyric")
                ))
            if not line:
                line = _qq_lyric_text(modern.get("lyric"))
        line = _clean_lyrics(line, candidate)
        translation = al.strip_leading_intro_lines(
            al.sanitize_lrc_text(translation),
            title=candidate.name, artist=candidate.artist, album=candidate.album,
        )
        if not line:
            raise SearchError("QQ 音乐没有返回可用歌词")
        real_word = _has_word_tags(line)
        estimated = "" if real_word else al.build_estimated_verbatim_lrc(line)
        return FetchedLyrics(
            lyrics_text=line, provider=self.key,
            word_level=real_word,
            translation_included=bool(translation.strip()),
            line_lyrics=line, verbatim_lyrics=line if real_word else estimated,
            plain_lyrics=al.strip_lrc_timestamps(line),
            translation_lyrics=translation,
        )


# ---------------------------------------------------------------------------
# 酷狗音乐（KRC 逐字 → 增强 LRC）
# ---------------------------------------------------------------------------

def _kugou_signature(params: dict[str, str]) -> str:
    joined = "".join(
        f"{key}={json.dumps(value, ensure_ascii=False) if isinstance(value, dict) else value}"
        for key, value in sorted(params.items())
    )
    return hashlib.md5(f"{_KUGOU_SALT}{joined}{_KUGOU_SALT}".encode("utf-8")).hexdigest()


def _decrypt_krc(payload: bytes) -> str:
    body = payload[4:] if payload[:4] == b"krc1" else payload
    plain = bytes(item ^ _KUGOU_KRC_KEY[idx % len(_KUGOU_KRC_KEY)]
                  for idx, item in enumerate(body))
    return zlib.decompress(plain).decode("utf-8", "replace").lstrip("\ufeff")


def _krc_to_enhanced_lrc(text: str) -> str:
    """KRC ``[start,dur]<wordStart,wordDur,flag>字`` → 增强 LRC。"""
    return al.convert_krc_text(text)[1]


class KugouProvider:
    key = "kugou"
    label = "酷狗音乐"

    def search(self, query: str, limit: int, page: int = 1) -> list[Candidate]:
        # 此端点的 HTTPS 证书与主机名不匹配（mobilecdnbj.kugou.com），
        # 参考项目同样使用 http://；歌词正文端点仍走 HTTPS。
        out: list[Candidate] = []
        total_pages = max(page, al.page_count(limit, PROVIDER_PAGE_SIZE))
        for current_page in range(max(1, page), total_pages + 1):
            url = "http://mobilecdnbj.kugou.com/api/v3/search/song?" + urllib.parse.urlencode({
                "showtype": "14", "highlight": "", "pagesize": str(PROVIDER_PAGE_SIZE),
                "tag_aggr": "1", "plat": "0", "sver": "5", "keyword": query,
                "correct": "1", "api_ver": "1", "version": "9108", "page": str(current_page),
            })
            data = http_json(url)
            info = data.get("data", {}).get("info") if isinstance(data, dict) else None
            if not isinstance(info, list) or not info:
                break
            for song in info:
                if not isinstance(song, dict):
                    continue
                track_id = str(song.get("album_audio_id") or song.get("audio_id") or song.get("hash") or "")
                if not track_id:
                    continue
                duration_ms = int(float(song.get("duration") or 0) * 1000)
                out.append(Candidate(
                    provider=self.key,
                    track_id=track_id,
                    name=str(song.get("songname") or ""),
                    artist=str(song.get("singername") or "").replace("、", " / "),
                    album=str(song.get("album_name") or ""),
                    duration_ms=duration_ms,
                    ref={"hash": str(song.get("hash") or ""),
                         "album_audio_id": str(song.get("album_audio_id") or ""),
                         "duration_ms": duration_ms},
                    provider_name=self.label,
                    source_priority=SOURCE_PRIORITIES[self.key],
                    provider_position=(current_page - 1) * PROVIDER_PAGE_SIZE + len(out) + 1,
                ))
                if len(out) >= limit:
                    return out[:limit]
            if len(info) < PROVIDER_PAGE_SIZE:
                break
        return out[:limit]

    def _request_lyrics(self, url: str, params: dict[str, str]) -> dict:
        base = {"appid": "3116", "clientver": "11070", **params}
        query = urllib.parse.urlencode({**base, "signature": _kugou_signature(base)})
        now_ms = str(int(time.time() * 1000))
        data = http_json(f"{url}?{query}", headers={
            "KG-CLIENTTIMEMS": now_ms, "KG-RC": "1", "KG-Rec": "1",
            "mid": hashlib.md5(now_ms.encode()).hexdigest(),
            "User-Agent": "Android14-1070-11070-201-0-Lyric-wifi",
        })
        code = data.get("error_code", data.get("errcode", 0)) if isinstance(data, dict) else -1
        if code not in (0, 200):
            raise SearchError(str(data.get("error_msg") or data.get("errmsg") or "酷狗音乐接口返回错误"))
        return data

    def fetch(self, candidate: Candidate) -> FetchedLyrics:
        song_hash = str(candidate.ref.get("hash") or "")
        album_audio_id = str(candidate.ref.get("album_audio_id") or "")
        duration_ms = int(candidate.ref.get("duration_ms") or candidate.duration_ms or 0)
        if not song_hash or not album_audio_id or duration_ms <= 0:
            raise SearchError("酷狗音乐候选缺少必要参数")
        keyword = f"{candidate.artist} - {candidate.name}".strip(" -")
        found = self._request_lyrics("https://lyrics.kugou.com/v1/search", {
            "album_audio_id": album_audio_id, "duration": str(duration_ms),
            "hash": song_hash, "keyword": keyword, "lrctxt": "1", "man": "no",
        })
        matches = found.get("candidates") if isinstance(found, dict) else None
        if not isinstance(matches, list) or not matches or not isinstance(matches[0], dict):
            raise SearchError("酷狗音乐没有找到歌词")
        info = matches[0]
        downloaded = self._request_lyrics("https://lyrics.kugou.com/download", {
            "accesskey": str(info.get("accesskey") or ""), "charset": "utf8",
            "client": "mobi", "fmt": "krc", "id": str(info.get("id") or ""), "ver": "1",
        })
        content = str(downloaded.get("content") or "")
        if not content:
            raise SearchError("酷狗音乐没有返回歌词内容")
        try:
            raw = base64.b64decode(content)
            if int(downloaded.get("contenttype") or 0) == 2:
                plain_text = raw.decode("utf-8", "replace")
                line = al.sanitize_lrc_text(plain_text) if "[" in plain_text and "]" in plain_text else ""
                verbatim = ""
                plain = plain_text if not line else al.strip_lrc_timestamps(line)
                translation = ""
                word_level = False
            else:
                line, verbatim, plain, translation = al.convert_krc_text(_decrypt_krc(raw))
                word_level = _has_word_tags(verbatim)
        except (binascii.Error, ValueError, zlib.error) as exc:
            raise SearchError(f"酷狗音乐歌词解密失败: {exc}") from exc
        line = _clean_lyrics(line, candidate)
        verbatim = _clean_lyrics(verbatim, candidate)
        translation = al.strip_leading_intro_lines(
            al.sanitize_lrc_text(translation),
            title=candidate.name, artist=candidate.artist, album=candidate.album,
        )
        if not (line or verbatim or plain):
            raise SearchError("酷狗音乐没有返回可显示的歌词")
        return FetchedLyrics(
            lyrics_text=verbatim or line or plain, provider=self.key,
            word_level=word_level,
            translation_included=bool(translation.strip()),
            line_lyrics=line, verbatim_lyrics=verbatim, plain_lyrics=plain,
            translation_lyrics=translation,
        )


# ---------------------------------------------------------------------------
# 默认来源注册
# ---------------------------------------------------------------------------

def build_default_providers() -> list:
    """默认顺序即注册顺序；排序优先级由 SOURCE_PRIORITIES 决定。

    UtaTen 是可选来源：模块缺失或导入失败时不影响其余四源。
    """
    # 注册顺序与参考一致：QQ > 酷狗 > 网易 > UtaTen > LRCLIB。
    providers: list = [QqProvider(), KugouProvider(), NeteaseProvider()]
    try:
        from .provider_utaten import build_provider
        providers.append(build_provider())
    except ImportError:
        pass
    providers.append(LrclibProvider())
    return providers
