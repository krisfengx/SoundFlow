# -*- coding: utf-8 -*-
"""与参考歌词检索行为对齐的纯函数层。

覆盖：查询归一化 / 相关性排序 / 歌曲去重键 / 分页计数 / LRC 清洗 /
介绍行过滤 / 逐字铺轴估计 / QQ 占位符 / KRC 语言轨解析。

本模块不依赖 UI、不发网络请求，可被 provider 与 SearchService 共用。
"""
from __future__ import annotations

import base64
import binascii
import json
import re
import unicodedata
from dataclasses import is_dataclass, replace
from difflib import SequenceMatcher
from typing import Any

# ---------------------------------------------------------------------------
# 常量 / 正则
# ---------------------------------------------------------------------------

_TIMESTAMP_PATTERN = re.compile(r"\[(\d{1,3}):(\d{2})(?:[.:](\d{2,3}))?\]")
_TOKEN_SPLIT_PATTERN = re.compile(r"[\s\-_/\\|,.;:!?()\[\]{}'\"`~]+")
_LRC_METADATA_LINE_PATTERN = re.compile(r"^\[(?:ar|al|au|by|offset|ti|tool):.*\]$", re.IGNORECASE)
_LRC_ANY_TIMESTAMP_PATTERN = re.compile(r"[\[<](\d{1,3}):(\d{2})(?:[.:](\d{2,3}))?[\]>]")
_LRC_TIMESTAMP_TOKEN_PATTERN = re.compile(
    r"(?P<open>[\[<])(\d{1,3}):(\d{2})(?:[.:](\d{2,3}))?(?P<close>[\]>])"
)
_INTRO_CREDIT_LINE_PATTERN = re.compile(
    r"^(?:作词|作曲|编曲|制作人|合声|和声|作詞|作曲|編曲|詞|曲|編|lyric(?:s|ist)?|composer|"
    r"arranger|producer|prod|歌手|演唱|vocal|artist)\s*[:：]",
    re.IGNORECASE,
)
_CREDIT_ANYWHERE_PATTERN = re.compile(
    r"(?:executive\s*produce|sound\s*produce|produce\s*[:：]|produced\s+by|"
    r"arranged\s+by|written\s+by|composed\s+by|lyrics?\s+by|music\s+by|vocal\s+by)",
    re.IGNORECASE,
)
_LINE_DURATION_PATTERN = re.compile(r"^\[(\d+),(\d+)\](.*)$")
_KRC_WORD_PATTERN = re.compile(r"<(?P<start>\d+),(?P<duration>\d+),\d+>(?P<content>[^<]*)")
_YRC_WORD_PATTERN = re.compile(r"\((?P<start>\d+),(?P<duration>\d+),\d+\)(?P<content>[^()]*)")

_LATIN_WORD_EXTRA_CHARS = "'’"
_NON_LATIN_ALPHA_CODE_RANGES = (
    (0x1100, 0x11FF), (0x2E80, 0x2FDF), (0x3000, 0x303F),
    (0x3040, 0x30FF), (0x3130, 0x318F), (0x3400, 0x4DBF),
    (0x4E00, 0x9FFF), (0xA960, 0xA97F), (0xAC00, 0xD7AF),
    (0xF900, 0xFAFF), (0xFF66, 0xFF9F), (0x20000, 0x2FA1F),
)


# ---------------------------------------------------------------------------
# 文本归一化 / 相关性
# ---------------------------------------------------------------------------

def normalize_text(text: str) -> str:
    normalized = unicodedata.normalize("NFKC", text or "")
    normalized = normalized.casefold()
    return re.sub(r"\s+", " ", normalized).strip()


def compact_compare_text(text: str) -> str:
    return re.sub(r"[^0-9a-z\u3040-\u30ff\u3400-\u9fff]+", "", normalize_text(text))


def tokenize(text: str) -> list[str]:
    return [token for token in _TOKEN_SPLIT_PATTERN.split(text) if token]


def score_text(keyword: str, text: str) -> float:
    k = normalize_text(keyword)
    t = normalize_text(text)
    if not k or not t:
        return 0.0
    if k == t:
        return 100.0
    score = SequenceMatcher(None, k, t).ratio() * 100
    if k in t:
        score = max(score, 92.0)
    kw_tokens, text_tokens = tokenize(k), tokenize(t)
    if kw_tokens and text_tokens:
        overlap = sum(1 for token in kw_tokens if token in text_tokens)
        if overlap:
            score = max(score, overlap / len(kw_tokens) * 95.0)
        prefix_hits = sum(
            1 for token in kw_tokens
            if any(text_token.startswith(token) for text_token in text_tokens)
        )
        if prefix_hits:
            score = max(score, prefix_hits / len(kw_tokens) * 90.0)
    return round(min(score, 100.0), 2)


def title_match_tier(keyword: str, title: str) -> int:
    k, t = normalize_text(keyword), normalize_text(title)
    if not k or not t:
        return 0
    if k == t:
        return 4
    ck = re.sub(r"[^0-9a-z\u3040-\u30ff\u3400-\u9fff]+", "", k)
    ct = re.sub(r"[^0-9a-z\u3040-\u30ff\u3400-\u9fff]+", "", t)
    if ck and ck == ct:
        return 4
    if t.startswith(k) or (ct and ck and ct.startswith(ck)):
        return 3
    if k in t or (ck and ck in ct):
        return 2
    return 1 if score_text(keyword, title) >= 80 else 0


def build_query_variants(keyword: str) -> list[str]:
    """参考项目的查询变体：整串 + 分隔符拆分后的整句/各段。"""
    variants: list[str] = []

    def add(value: str) -> None:
        cleaned = " ".join(value.split())
        if cleaned and cleaned not in variants:
            variants.append(cleaned)

    add(keyword)
    for separator in (" - ", " / ", "、", "|"):
        if separator in keyword:
            parts = [part.strip() for part in keyword.split(separator) if part.strip()]
            if len(parts) >= 2:
                add(" ".join(parts))
                for part in parts:
                    add(part)
            break
    return variants


def split_title_artist(keyword: str, artist: str = "") -> tuple[str, str]:
    """单一搜索框的「歌名 歌手」写法 → (歌名, 歌手)。

    显式 artist 优先；否则仅在恰好两段时拆分（歌名本身可能含空格）。
    """
    query = " ".join((keyword or "").split())
    explicit = " ".join((artist or "").split())
    if explicit:
        if query.endswith(explicit):
            query = query[:-len(explicit)].strip(" -/、|")
        return query, explicit
    parts = query.split(" ")
    if len(parts) == 2 and all(parts):
        return parts[0], parts[1]
    return query, ""


def best_match_source(candidate: Any) -> str:
    fields = {
        "歌名": getattr(candidate, "title_score", 0.0),
        "歌手": getattr(candidate, "artist_score", 0.0),
        "专辑": getattr(candidate, "album_score", 0.0),
        "歌词片段": getattr(candidate, "lyrics_score", 0.0),
    }
    return max(fields.items(), key=lambda item: item[1])[0]


def rank_candidate(candidate: Any, keyword: str, *, artist: str = "") -> Any:
    """计算参考项目的匹配分；frozen dataclass 用 replace 返回新对象。

    SoundFlow 只有一个搜索框，额外用「歌名 歌手」拆分参与评分，
    保证精确匹配的歌名/歌手排在翻唱版之前。
    """
    title = getattr(candidate, "title", getattr(candidate, "name", ""))
    artist_value = getattr(candidate, "artist", "")
    album = getattr(candidate, "album", "")
    snippet = getattr(candidate, "plain_lyrics", "")
    priority = getattr(candidate, "source_priority", 0) or 0
    title_query, artist_query = split_title_artist(keyword, artist)
    values = {
        "title_match_tier": max(
            title_match_tier(keyword, title),
            title_match_tier(title_query, title),
        ),
        "title_score": max(score_text(keyword, title), score_text(title_query, title)),
        "artist_score": max(
            score_text(keyword, artist_value),
            score_text(artist_query, artist_value) if artist_query else 0.0,
        ),
        "album_score": score_text(keyword, album),
        "lyrics_score": score_text(keyword, snippet),
    }
    values["display_score"] = round(
        values["title_score"] * 0.55
        + values["artist_score"] * 0.25
        + values["album_score"] * 0.12
        + values["lyrics_score"] * 0.08
        + priority / 20.0,
        1,
    )
    values["match_source"] = best_match_source(type("_View", (), values)())
    if is_dataclass(candidate):
        params = getattr(candidate, "__dataclass_params__", None)
        if params is not None and params.frozen:
            return replace(candidate, **values)
    for key, value in values.items():
        try:
            setattr(candidate, key, value)
        except (AttributeError, TypeError):
            pass
    return candidate


def sort_key(candidate: Any) -> tuple:
    """参考 _sort_key：歌名层级 > 来源优先级 > 分数；UtaTen 钉住前两位。"""
    provider = getattr(candidate, "provider_id", getattr(candidate, "provider", ""))
    position = getattr(candidate, "provider_position", 10_000)
    common = (
        getattr(candidate, "title_match_tier", 0),
        getattr(candidate, "title_score", 0.0),
        getattr(candidate, "artist_score", 0.0),
        getattr(candidate, "album_score", 0.0),
        getattr(candidate, "lyrics_score", 0.0),
        getattr(candidate, "display_score", 0.0),
    )
    if provider == "utaten":
        pinned = 3 - position if position <= 2 else 0
        return (pinned, *common, -getattr(candidate, "query_variant_index", 0), -position)
    return (
        *common[:1],
        -getattr(candidate, "query_variant_index", 0),
        -position,
        getattr(candidate, "source_priority", 0),
        *common[1:],
    )


def page_count(limit: int, page_size: int) -> int:
    return max(1, (max(int(limit or 0), 1) + int(page_size) - 1) // int(page_size))


# ---------------------------------------------------------------------------
# LRC 清洗 / 时间戳
# ---------------------------------------------------------------------------

def format_lrc_timestamp(milliseconds: int) -> str:
    total_cs = max(0, int(milliseconds) + 5) // 10
    return f"{total_cs // 6000:02}:{(total_cs % 6000) // 100:02}.{total_cs % 100:02}"


def parse_timestamp_match(match: re.Match[str]) -> int:
    fraction = match.group(3) or "00"
    return (int(match.group(1)) * 60_000 + int(match.group(2)) * 1_000
            + int(fraction.ljust(3, "0")[:3]))


def parse_lrc_lines(text: str) -> list[tuple[int, str]]:
    lines: list[tuple[int, str]] = []
    for raw in (text or "").splitlines():
        matches = list(_TIMESTAMP_PATTERN.finditer(raw))
        if not matches:
            continue
        body = _TIMESTAMP_PATTERN.sub("", raw).strip()
        for match in matches:
            lines.append((parse_timestamp_match(match), body))
    return sorted(lines, key=lambda item: item[0])


def normalize_lyric_spacing(text: str) -> str:
    return str(text or "").replace("\u3000", " ")


def normalize_lrc_timestamp_tokens(text: str) -> str:
    def repl(match: re.Match[str]) -> str:
        fraction = match.group(4) or "00"
        ms = (int(match.group(2)) * 60_000 + int(match.group(3)) * 1_000
              + int(fraction.ljust(3, "0")[:3]))
        return f"{match.group('open')}{format_lrc_timestamp(ms)}{match.group('close')}"

    return _LRC_TIMESTAMP_TOKEN_PATTERN.sub(repl, text)


def remove_spaces_after_timestamps(text: str) -> str:
    return re.sub(r"(?<=[\]>])[ \t]+", "", text)


def sanitize_lrc_text(text: str) -> str:
    """去元数据/非时间轴行、统一时间戳、去时间戳后空格。"""
    if not (text or "").strip():
        return ""
    raw_lines = [normalize_lyric_spacing(line).strip() for line in text.splitlines()]
    has_timestamped = any(_LRC_ANY_TIMESTAMP_PATTERN.search(line) for line in raw_lines)
    kept: list[str] = []
    for raw in raw_lines:
        if not raw or _LRC_METADATA_LINE_PATTERN.match(raw):
            continue
        if has_timestamped and not _LRC_ANY_TIMESTAMP_PATTERN.search(raw):
            continue
        line = remove_spaces_after_timestamps(normalize_lrc_timestamp_tokens(raw))
        if not _LRC_TIMESTAMP_TOKEN_PATTERN.sub("", line).strip():
            continue
        kept.append(line)
    return "\n".join(kept).strip()


def strip_lrc_timestamps(text: str) -> str:
    if not (text or "").strip():
        return ""
    body: list[str] = []
    for raw in text.splitlines():
        line = normalize_lyric_spacing(raw).strip()
        if not line or _LRC_METADATA_LINE_PATTERN.match(line):
            continue
        body.append(_LRC_TIMESTAMP_TOKEN_PATTERN.sub("", line).strip())
    return "\n".join([line for line in body if line]).strip()


def strip_parenthetical_segments(text: str) -> str:
    return re.sub(r"[\(\[\{（【「『].*?[\)\]\}）】」』]", "", text or "").strip()


def looks_like_intro_credit_line_v2(
    text: str, *, title: str = "", artist: str = "", album: str = ""
) -> bool:
    content = (text or "").strip()
    if not content:
        return False
    if _INTRO_CREDIT_LINE_PATTERN.match(content):
        return True
    if len(content) <= 60 and _CREDIT_ANYWHERE_PATTERN.search(content):
        return True
    indexes = [idx for idx in (content.find(":"), content.find("：")) if idx >= 0]
    if indexes and 0 < min(indexes) <= 8 and len(content) <= 48:
        return True
    if indexes and 0 < min(indexes) <= 20 and len(content) <= 60:
        prefix = content[:min(indexes)]
        if re.search(r"[A-Za-z]{2,}", prefix) or re.search(
            r"(录音|混音|制作|合声|和声|吉他|贝斯|鼓|弦乐|钢琴|编写|演唱|作词|作曲|编曲)", prefix
        ):
            return True

    compact_content = compact_compare_text(content)
    pairs = (
        (title, artist, 8), (title, album, 8),
        (strip_parenthetical_segments(title), strip_parenthetical_segments(artist), 14),
        (strip_parenthetical_segments(title), strip_parenthetical_segments(album), 14),
    )
    for first, second, limit in pairs:
        a, b = compact_compare_text(first), compact_compare_text(second)
        if a and b and a in compact_content and b in compact_content:
            remainder = compact_content.replace(a, "", 1).replace(b, "", 1)
            if len(remainder) <= limit:
                return True

    normalized_content = normalize_text(content)
    for value in (title, strip_parenthetical_segments(title)):
        normalized_title = normalize_text(value)
        if not normalized_title or not normalized_content.startswith(normalized_title):
            continue
        if len(content) > 96:
            continue
        tail = normalized_content[len(normalized_title):].strip()
        if tail.startswith(("-", "–", "—", "/", "／")) or any(
            sep in content for sep in (" - ", " / ", "/", "／")
        ):
            return True
    return False


def strip_leading_intro_lines(
    text: str, *, title: str = "", artist: str = "", album: str = ""
) -> str:
    """保留头部元数据（含 utaten marker），过滤开头至多 5 行介绍信息。"""
    if not (text or "").strip():
        return ""
    raw_lines = [line.strip() for line in text.splitlines() if line.strip()]
    header_end = 0
    while header_end < len(raw_lines) and _LRC_METADATA_LINE_PATTERN.match(raw_lines[header_end]):
        header_end += 1
    header, body = raw_lines[:header_end], raw_lines[header_end:]
    drop = 0
    for index in range(min(20, len(body))):
        content = _LRC_TIMESTAMP_TOKEN_PATTERN.sub("", body[index]).strip()
        if looks_like_intro_credit_line_v2(content, title=title, artist=artist, album=album):
            drop += 1
            continue
        break
    return "\n".join(header + body[drop:]).strip()


# ---------------------------------------------------------------------------
# 估逐字（按 SoundFlow 增强 LRC：<mm:ss.xx> 内联标签）
# ---------------------------------------------------------------------------

def _is_latin_word_char(char: str) -> bool:
    if char in _LATIN_WORD_EXTRA_CHARS:
        return True
    if not char.isalpha():
        return False
    code = ord(char)
    return not any(start <= code <= end for start, end in _NON_LATIN_ALPHA_CODE_RANGES)


def split_verbatim_units(text: str) -> list[tuple[int, str]]:
    units: list[tuple[int, str]] = []
    word = ""
    word_start = 0
    for index, char in enumerate(text):
        if _is_latin_word_char(char):
            if not word:
                word_start = index
            word += char
            continue
        if word:
            units.append((word_start, word))
            word = ""
        if not char.isspace():
            units.append((index, char))
    if word:
        units.append((word_start, word))
    return units


def render_verbatim_units(units: list[tuple[int, str]]) -> str:
    return "".join(f"<{format_lrc_timestamp(ms)}>{text}" for ms, text in units)


def estimate_line_end_ms(start_ms: int, next_start_ms: int | None, text: str) -> int:
    if next_start_ms is not None and next_start_ms > start_ms:
        return next_start_ms
    visible = max(1, sum(1 for char in text if not char.isspace()))
    return start_ms + min(max(visible * 140, 1_200), 7_000)


def build_estimated_verbatim_lrc(text: str) -> str:
    """行级 LRC → 增强逐字 LRC（拉丁整词、汉字/假名/谚文单字均摊）。"""
    lines = parse_lrc_lines(text)
    rendered: list[str] = []
    for index, (start_ms, line_text) in enumerate(lines):
        if not line_text:
            continue
        next_start = lines[index + 1][0] if index + 1 < len(lines) else None
        end_ms = estimate_line_end_ms(start_ms, next_start, line_text)
        units = split_verbatim_units(line_text)
        if not units:
            rendered.append(f"[{format_lrc_timestamp(start_ms)}]{line_text}")
            continue
        visible = sum(1 for char in line_text if not char.isspace())
        span = max(end_ms - start_ms, visible * 40)
        step = max(span // len(units), 40)
        pieces = [
            (start_ms + min(i * step, span), unit)
            for i, (_offset, unit) in enumerate(units)
        ]
        leading = line_text[:units[0][0]]
        if leading:
            pieces[0] = (pieces[0][0], leading + pieces[0][1])
        for i, (offset, unit) in enumerate(units):
            gap_start, gap_end = offset + len(unit), (
                units[i + 1][0] if i + 1 < len(units) else len(line_text)
            )
            if gap_end > gap_start:
                pieces[i] = (pieces[i][0], pieces[i][1] + line_text[gap_start:gap_end])
        rendered.append(f"[{format_lrc_timestamp(start_ms)}]{render_verbatim_units(pieces)}")
    return "\n".join(rendered)


# ---------------------------------------------------------------------------
# QQ / 酷狗辅助
# ---------------------------------------------------------------------------

def coerce_qq_lyric(value: object) -> str:
    text = str(value or "").strip()
    if not text:
        return ""
    if "[" in text and "]" in text:
        return sanitize_lrc_text(text)
    try:
        decoded = base64.b64decode(text).decode("utf-8", "replace").strip()
    except (binascii.Error, ValueError):
        decoded = text
    return sanitize_lrc_text(decoded)


def strip_qq_translation_placeholders(text: str) -> str:
    if not (text or "").strip():
        return ""
    kept = []
    for line in text.splitlines():
        if _LRC_TIMESTAMP_TOKEN_PATTERN.sub("", line).strip() == "//":
            continue
        kept.append(line)
    return "\n".join(kept).strip()


def flatten_kugou_language_row(row: object) -> str:
    if isinstance(row, list):
        text = "".join(str(part or "") for part in row)
    else:
        text = str(row or "")
    return re.sub(r"\s+", " ", text).strip()


def _is_kugou_translation_credit(text: str) -> bool:
    normalized = normalize_text(text)
    return any(marker in normalized for marker in (
        "以下歌词翻译由", "歌词翻译由", "文曲大模型提供",
    ))


def extract_kugou_language_translation(text: str, line_starts: list[int]) -> str:
    parts: list[str] = []
    for match in re.finditer(r"^\[language:([^\]]+)\]", text or "", flags=re.MULTILINE):
        encoded = match.group(1).strip()
        if not encoded:
            continue
        try:
            payload = json.loads(
                base64.b64decode(encoded + "=" * (-len(encoded) % 4))
                .decode("utf-8", "replace")
            )
        except (binascii.Error, UnicodeDecodeError, json.JSONDecodeError, ValueError):
            continue
        if not isinstance(payload, dict):
            continue
        for item in payload.get("content", []):
            if not isinstance(item, dict):
                continue
            try:
                item_type = int(item.get("type") or -1)
            except (TypeError, ValueError):
                continue
            if item_type != 1 or not isinstance(item.get("lyricContent"), list):
                continue
            for index, row in enumerate(item["lyricContent"]):
                if index >= len(line_starts):
                    break
                translated = flatten_kugou_language_row(row)
                if not translated or _is_kugou_translation_credit(translated):
                    continue
                parts.append(f"[{format_lrc_timestamp(line_starts[index])}]{translated}")
    return sanitize_lrc_text("\n".join(parts))


def convert_yrc_text(text: str) -> tuple[str, str, str]:
    """网易 YRC 逐字 → (行级 LRC, 逐字增强 LRC, 纯文本)。"""
    line_parts: list[str] = []
    verbatim_parts: list[str] = []
    for raw in (text or "").splitlines():
        match = _LINE_DURATION_PATTERN.match(raw.strip())
        if not match:
            continue
        start_ms = int(match.group(1))
        words = list(_YRC_WORD_PATTERN.finditer(match.group(3)))
        if not words:
            clean = re.sub(r"\(\d+,\d+,\d+\)", "", match.group(3)).strip()
            if clean:
                line_parts.append(f"[{format_lrc_timestamp(start_ms)}]{clean}")
            continue
        pieces = [(int(word.group("start")), word.group("content")) for word in words if word.group("content")]
        merged = "".join(text for _ms, text in pieces).strip()
        if merged:
            line_parts.append(f"[{format_lrc_timestamp(start_ms)}]{merged}")
            verbatim_parts.append(f"[{format_lrc_timestamp(start_ms)}]{render_verbatim_units(pieces)}")
    line_lyrics = sanitize_lrc_text("\n".join(line_parts))
    verbatim = sanitize_lrc_text("\n".join(verbatim_parts))
    return line_lyrics, verbatim, strip_lrc_timestamps(line_lyrics) or strip_lrc_timestamps(verbatim)


def convert_krc_text(text: str) -> tuple[str, str, str, str]:
    """KRC → (行级 LRC, 逐字增强 LRC, 纯文本, 翻译 LRC)。"""
    line_parts: list[str] = []
    verbatim_parts: list[str] = []
    line_starts: list[int] = []
    for raw in (text or "").splitlines():
        match = _LINE_DURATION_PATTERN.match(raw.strip())
        if not match:
            continue
        line_start = int(match.group(1))
        line_starts.append(line_start)
        words = list(_KRC_WORD_PATTERN.finditer(match.group(3)))
        if not words:
            clean = match.group(3).strip()
            if clean:
                line_parts.append(f"[{format_lrc_timestamp(line_start)}]{clean}")
            continue
        pieces: list[tuple[int, str]] = []
        body: list[str] = []
        for word in words:
            content = word.group("content")
            if not content:
                continue
            body.append(content)
            pieces.append((line_start + int(word.group("start")), content))
        merged = "".join(body).strip()
        if merged:
            line_parts.append(f"[{format_lrc_timestamp(line_start)}]{merged}")
            verbatim_parts.append(f"[{format_lrc_timestamp(line_start)}]{render_verbatim_units(pieces)}")
    line_lyrics = sanitize_lrc_text("\n".join(line_parts))
    verbatim_lyrics = sanitize_lrc_text("\n".join(verbatim_parts))
    plain = strip_lrc_timestamps(line_lyrics) or strip_lrc_timestamps(verbatim_lyrics)
    return (
        line_lyrics,
        verbatim_lyrics,
        plain,
        extract_kugou_language_translation(text, line_starts),
    )
