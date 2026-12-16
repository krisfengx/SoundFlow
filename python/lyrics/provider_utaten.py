# -*- coding: utf-8 -*-
"""UtaTen（うたてん）第五歌词源。

搜索端对齐参考项目：``/search?title=&artist_name=&sort=&page=`` 主接口 +
``show_artists=1`` 回退接口，浏览器常规请求头，解析 ``searchResult`` 表，
按标题/歌手本地收窄。歌词页用 HTMLParser 处理 ruby，输出参考项目的
``{表记||假名}`` 标注与 ``[tool:utaten-ruby]`` 标记；同时保留旧的
``@ruby`` 占位时间轴，兼容 SoundFlow 既有调用方。

HTML 抓取容错：网络/结构异常统一抛 SearchError，由 SearchService 隔离。
"""
from __future__ import annotations

import html
from html.parser import HTMLParser
import re
import urllib.parse
import urllib.request

from . import lyrics_alignment as al
from ._ssl import shared_ssl_context
from .search_contract import (
    SOURCE_PRIORITIES,
    Candidate,
    FetchedLyrics,
    SearchError,
)

_BASE = "https://utaten.com"
_UA = ("Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
       "(KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36")
# UtaTen 新搜索接口对非浏览器请求返回空 body，因此带齐浏览器常规头。
_SEARCH_HEADERS = {
    "User-Agent": _UA,
    "Accept": ("text/html,application/xhtml+xml,application/xml;q=0.9,"
               "image/avif,image/webp,*/*;q=0.8"),
    "Accept-Language": "ja,en-US;q=0.7,en;q=0.3",
    "Referer": f"{_BASE}/search",
    "Upgrade-Insecure-Requests": "1",
    "Sec-Fetch-Dest": "document",
    "Sec-Fetch-Mode": "navigate",
    "Sec-Fetch-Site": "same-origin",
}
_LEGACY_HEADERS = {
    "Accept-Language": "ja,en;q=0.8",
    "User-Agent": "SoundFlow (lyrics search)",
}
_LYRIC_LINK_RE = re.compile(
    r'<a[^>]+href="(?:https?://utaten\.com)?/lyric/([A-Za-z0-9_-]+)/?[^"]*"[^>]*>(.*?)</a>',
    re.I | re.S,
)
_ARTIST_LINK_RE = re.compile(
    r'<a[^>]+href="(?:https?://utaten\.com)?/artist/(\d+)/?[^"]*"[^>]*>(.*?)</a>',
    re.I | re.S,
)
_RUBY_RE = re.compile(r"<ruby[^>]*>(.*?)</ruby>", re.I | re.S)
_RT_RE = re.compile(r"<rt[^>]*>(.*?)</rt>", re.I | re.S)
UTATEN_RUBY_MARKER = "[tool:utaten-ruby]"


def _http_html(url: str, timeout: int = 12, headers: dict[str, str] | None = None) -> str:
    """唯一网络出口；测试 patch 此函数即可，不触发真实请求。"""
    req = urllib.request.Request(url, headers=dict(headers or _SEARCH_HEADERS))
    try:
        with urllib.request.urlopen(
            req, timeout=timeout, context=shared_ssl_context()
        ) as resp:
            return resp.read().decode("utf-8", "replace")
    except Exception as exc:  # noqa: BLE001 — 统一为可展示错误
        raise SearchError(f"UtaTen 请求失败: {exc}") from exc


def _clean(value: str) -> str:
    text = re.sub(r"<[^>]+>", "", value or "")
    return html.unescape(text).replace("\u3000", " ").strip()


def _placeholder_tag(index: int) -> str:
    # 每行留 100ms 占位间隔；不是真实演唱时间，仅方便打轴页读取。
    ms = max(0, int(index)) * 100
    return f"[00:{ms // 1000:02d}.{(ms % 1000) // 10:02d}]"


def _strip_html_tags(text: str) -> str:
    text = re.sub(r"(?is)<script.*?</script>|<style.*?</style>", "", text or "")
    text = re.sub(r"(?is)<br\s*/?>", "\n", text)
    text = re.sub(r"(?is)<[^>]+>", "", text)
    return " ".join(html.unescape(text).split())


def has_utaten_search_table(html_text: str) -> bool:
    return bool(re.search(
        r'<table[^>]*class="[^"]*\bsearchResult\b', html_text or "", re.IGNORECASE
    ))


def _normalize_inline(text: str) -> str:
    return re.sub(r"\s+", " ", html.unescape(text or "").replace("\u3000", " ")).strip()


def _escape_annotated(text: str) -> str:
    return (text or "").replace("{", "｛").replace("}", "｝")


def utaten_title_matches(candidate_title: str, query_title: str) -> bool:
    query = al.normalize_text(query_title)
    candidate = al.normalize_text(candidate_title)
    return bool(query and candidate and query in candidate)


def utaten_artist_matches(candidate_artist: str, query_artist: str) -> bool:
    query = al.normalize_text(query_artist).replace(" ", "")
    candidate = al.normalize_text(candidate_artist).replace(" ", "")
    return bool(query and candidate and query in candidate)


def parse_search_results(html_text: str, *, base_url: str = _BASE) -> list[dict[str, str]]:
    """解析 ``searchResult`` 表；空 body / 非结果页返回空列表。"""
    if not has_utaten_search_table(html_text):
        return []
    table = re.search(
        r'<table[^>]*class="[^"]*\bsearchResult\b[^"]*"[^>]*>(?P<body>.*?)</table>',
        html_text, re.IGNORECASE | re.DOTALL,
    )
    if not table:
        return []
    items: list[dict[str, str]] = []
    for row_match in re.finditer(r"<tr\b[^>]*>(?P<row>.*?)</tr>", table.group("body"), re.I | re.S):
        row = row_match.group("row")
        title_match = re.search(
            r'class="[^"]*\bsearchResult__title\b[^"]*"[^>]*>.*?<a\s+href="(?P<href>[^"]+)"[^>]*>(?P<title>.*?)</a>',
            row, re.I | re.S,
        )
        if not title_match:
            continue
        artist_match = re.search(
            r'class="[^"]*\bsearchResult__artist\b[^"]*"[^>]*>.*?<p>\s*<a\s+href="[^"]+"[^>]*>(?P<artist>.*?)</a>',
            row, re.I | re.S,
        )
        snippet_match = re.search(
            r'class="[^"]*\blyricList__beginning\b[^"]*"[^>]*>.*?<a\s+href="[^"]+"[^>]*>(?P<snippet>.*?)</a>',
            row, re.I | re.S,
        )
        title = _strip_html_tags(title_match.group("title"))
        if not title:
            continue
        items.append({
            "title": title,
            "artist": _strip_html_tags(artist_match.group("artist")) if artist_match else "",
            "snippet": _strip_html_tags(snippet_match.group("snippet")) if snippet_match else "",
            "url": urllib.parse.urljoin(base_url, html.unescape(title_match.group("href"))),
        })
    return items


def parse_search_html(page: str, limit: int = 10) -> list[Candidate]:
    """兼容旧调用方：优先参考项目的表解析，失败回退旧链接正则。"""
    text = str(page or "")
    out: list[Candidate] = []
    for index, entry in enumerate(parse_search_results(text), start=1):
        source_url = entry["url"]
        song_id = source_url.rstrip("/").rsplit("/", 1)[-1]
        out.append(Candidate(
            provider="utaten", track_id=song_id, name=entry["title"],
            artist=entry["artist"], ref={"url": source_url},
            provider_name="UtaTen", source_priority=SOURCE_PRIORITIES["utaten"],
            provider_position=index, plain_lyrics=entry["snippet"],
            source_url=source_url,
        ))
        if len(out) >= max(1, int(limit or 10)):
            return out
    if out:
        return out
    if "<" not in text or ("utaten" not in text.lower() and "/lyric/" not in text.lower()):
        raise SearchError("UtaTen 返回的页面结构异常")
    seen: set[str] = set()
    for match in _LYRIC_LINK_RE.finditer(text):
        song_id = match.group(1)
        name = _clean(match.group(2))
        if not name or song_id in seen:
            continue
        seen.add(song_id)
        tail = text[match.end():match.end() + 3000]
        artist_match = _ARTIST_LINK_RE.search(tail)
        out.append(Candidate(
            provider="utaten", track_id=song_id, name=name,
            artist=_clean(artist_match.group(2)) if artist_match else "",
            ref={"url": f"{_BASE}/lyric/{song_id}/"},
            provider_name="UtaTen", source_priority=SOURCE_PRIORITIES["utaten"],
            provider_position=len(out) + 1,
            source_url=f"{_BASE}/lyric/{song_id}/",
        ))
        if len(out) >= max(1, int(limit or 10)):
            break
    return out


class _UtatenRubyLyricsParser(HTMLParser):
    """参考项目的 ruby 解析：span.ruby/rb/rt → ``{rb||rt}`` 标注。"""

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.parts: list[str] = []
        self._stack: list[str] = []
        self._rb: list[str] = []
        self._rt: list[str] = []

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        if tag.lower() == "br":
            self.parts.append("\n")
            return
        if tag.lower() != "span":
            self._stack.append("")
            return
        classes = set(str(dict(attrs).get("class") or "").split())
        if "ruby" in classes:
            self._stack.append("ruby")
            self._rb, self._rt = [], []
        elif "rb" in classes:
            self._stack.append("rb")
        elif "rt" in classes:
            self._stack.append("rt")
        else:
            self._stack.append("")

    def handle_endtag(self, tag: str) -> None:
        if tag.lower() != "span" or not self._stack:
            return
        kind = self._stack.pop()
        if kind == "ruby":
            rb, rt = _normalize_inline("".join(self._rb)), _normalize_inline("".join(self._rt))
            if rb and rt:
                self.parts.append(f"{{{_escape_annotated(rb)}||{_escape_annotated(rt)}}}")
            elif rb:
                self.parts.append(rb)
            self._rb, self._rt = [], []

    def handle_data(self, data: str) -> None:
        if not data:
            return
        current = self._stack[-1] if self._stack else ""
        if current == "rb":
            self._rb.append(data)
        elif current == "rt":
            self._rt.append(data)
        elif "rt" not in self._stack:
            self.parts.append(data)


def parse_utaten_lyrics_page(
    html_text: str, *, title: str = "", artist: str = ""
) -> tuple[str, str]:
    """→ (纯文本歌词, 参考格式标注 LRC)。"""
    body_match = re.search(
        r'<div[^>]*class="[^"]*\blyricBody\b[^"]*"[^>]*>.*?'
        r'<div[^>]*class="[^"]*\bhiragana\b[^"]*"[^>]*>(?P<body>.*?)</div>',
        html_text or "", re.I | re.S,
    )
    if not body_match:
        return "", ""
    parser = _UtatenRubyLyricsParser()
    parser.feed(body_match.group("body"))
    lines = [line for line in (
        _normalize_inline(raw) for raw in "".join(parser.parts).splitlines()
    ) if line]
    annotated = "\n".join(lines).strip()
    if not annotated:
        return "", ""
    metadata = [UTATEN_RUBY_MARKER]
    if title.strip():
        metadata.append(f"[ti:{title.strip()}]")
    if artist.strip():
        metadata.append(f"[ar:{artist.strip()}]")
    plain = re.sub(r"\{([^{}|]+)\|\|([^{}]*)\}", r"\1", annotated)
    return plain.strip(), "\n".join(metadata + [annotated]).strip()


def parse_lyric_html(page: str) -> tuple[list[str], dict[str, str]]:
    """兼容旧调用方：提取歌词行与假名注音；失败抛 SearchError。"""
    text = str(page or "")
    if "<" not in text:
        raise SearchError("UtaTen 歌词页内容为空")
    # 真实页面用 span.ruby/rb/rt；优先走参考项目的 HTMLParser，避免把假名读音
    # 混进正文（旧 <ruby> 结构的测试夹具继续走下面的兼容解析）。
    reference_plain, reference_annotated = parse_utaten_lyrics_page(text)
    if reference_plain.strip() and reference_annotated:
        lines = [line.strip() for line in reference_plain.splitlines() if line.strip()]
        ruby = dict(re.findall(r"\{([^{}|]+)\|\|([^{}]*)\}", reference_annotated))
        return lines[:200], ruby
    body_match = re.search(
        r'<div[^>]*class="[^"]*(?:lyricBody|lyric-body|lyric_text)[^"]*"[^>]*>(.*?)</div>',
        text, re.I | re.S,
    )
    body = body_match.group(1) if body_match else text
    body = re.sub(r"<(script|style)[^>]*>.*?</\1>", "", body, flags=re.I | re.S)

    ruby: dict[str, str] = {}

    def replace_ruby(match: re.Match[str]) -> str:
        inner = match.group(1)
        rt = _RT_RE.search(inner)
        if not rt:
            return _clean(inner)
        surface = _clean(inner[:rt.start()])
        reading = _clean(rt.group(1))
        if surface and reading and surface not in ruby:
            ruby[surface] = reading
        return surface

    body = _RUBY_RE.sub(replace_ruby, body)
    body = re.sub(r"<br\s*/?>", "\n", body, flags=re.I)
    body = re.sub(r"</p>|</li>|</div>", "\n", body, flags=re.I)
    body = _clean(body.replace("\r", ""))
    lines = [line.strip() for line in body.split("\n") if line.strip()]
    lines = [line for line in lines if not line.startswith(("作詞", "作曲", "ふりがな", "UtaTen"))]
    if not lines:
        raise SearchError("UtaTen 没有返回可显示的歌词")
    return lines[:200], ruby


def lyrics_text_from_page(page: str) -> str:
    """旧格式：带占位时间戳的 LRC + ``@ruby`` 行。"""
    lines, ruby = parse_lyric_html(page)
    rows: list[str] = []
    if ruby:
        rows.append("@ruby " + " ".join(f"{key}={value}" for key, value in ruby.items()))
    rows.extend(f"{_placeholder_tag(index)}{line}" for index, line in enumerate(lines))
    return "\n".join(rows) + "\n"


class UtaTenProvider:
    key = "utaten"
    label = "UtaTen"

    def _search_once(
        self,
        title: str,
        artist: str = "",
        sort: str = "popular_sort_asc",
        page: int = 1,
    ) -> list[dict[str, str]]:
        title, artist = " ".join(title.split()), " ".join(artist.split())
        if not title and not artist:
            return []
        primary_params = {
            "title": title, "artist_name": artist, "sub_title": "", "lyricist": "",
            "composer": "", "beginning": "", "body": "", "tag": "",
            "sort": sort, "page": str(max(1, page)),
        }
        primary_error: SearchError | None = None
        try:
            entries = parse_search_results(_http_html(
                f"{_BASE}/search?{urllib.parse.urlencode(primary_params)}",
                headers=dict(_SEARCH_HEADERS),
            ))
            if entries:
                return self._filter_entries(entries, title=title, artist=artist)
        except SearchError as exc:
            primary_error = exc

        legacy_params = {
            "sort": sort, "title": title, "artist_name": artist, "beginning": "",
            "body": "", "lyricist": "", "composer": "", "sub_title": "", "tag": "",
            "show_artists": "1",
        }
        legacy_error: SearchError | None = None
        try:
            entries = parse_search_results(_http_html(
                f"{_BASE}/search?{urllib.parse.urlencode(legacy_params)}",
                headers=dict(_LEGACY_HEADERS),
            ))
            if entries:
                return self._filter_entries(entries, title=title, artist=artist)
        except SearchError as exc:
            legacy_error = exc
        if primary_error and legacy_error:
            raise SearchError(f"UtaTen 搜索失败: {primary_error}；回退: {legacy_error}")
        if primary_error:
            raise primary_error
        if legacy_error:
            raise legacy_error
        return []

    @staticmethod
    def _filter_entries(
        entries: list[dict[str, str]], *, title: str, artist: str
    ) -> list[dict[str, str]]:
        if title:
            entries = [entry for entry in entries if utaten_title_matches(entry["title"], title)]
        if artist:
            filtered = [entry for entry in entries if utaten_artist_matches(entry["artist"], artist)]
            # 服务端 artist_name 已经权威过滤；本地过滤若全删宁可保留原结果。
            if filtered:
                entries = filtered
        return entries

    def search(self, query: str, limit: int, artist: str = "", page: int = 1) -> list[Candidate]:
        title = " ".join((query or "").split())
        artist = " ".join((artist or "").split())
        # worker 只有一个搜索框：没有独立 artist 字段时按「歌名 歌手」拆分。
        if not artist:
            title, artist = al.split_title_artist(title)
        # 单一搜索框的 "歌名 歌手" 写法：把尾部歌手字段从 title 中剥离。
        if artist and title and title.endswith(artist):
            title = title[:-len(artist)].strip(" -/、|")
        if not title and not artist:
            return []
        popular = self._search_once(title, artist=artist, page=page)
        latest: list[dict[str, str]] = []
        if title and len(popular) >= 2:
            try:
                latest = self._search_once(title, artist=artist, sort="release_date_desc", page=page)
            except SearchError:
                latest = []
        all_items = list(popular or latest)
        if popular and latest:
            newest = next((item for item in latest if item["url"] != all_items[0]["url"]), None)
            if newest is not None:
                all_items = [item for item in all_items if item["url"] != newest["url"]]
                all_items.insert(1, newest)
        out: list[Candidate] = []
        for position, entry in enumerate(all_items, start=1):
            source_url = entry["url"]
            song_id = source_url.rstrip("/").rsplit("/", 1)[-1]
            out.append(Candidate(
                provider=self.key, track_id=song_id, name=entry["title"],
                artist=entry["artist"], ref={"url": source_url},
                provider_name=self.label, source_priority=SOURCE_PRIORITIES[self.key],
                provider_position=position, plain_lyrics=entry["snippet"],
                source_url=source_url,
            ))
            if len(out) >= max(1, int(limit or 10)):
                break
        return out

    def fetch(self, candidate: Candidate) -> FetchedLyrics:
        url = str((candidate.ref or {}).get("url") or candidate.source_url or "")
        if not url:
            song_id = urllib.parse.quote(str(candidate.track_id or ""), safe="")
            url = f"{_BASE}/lyric/{song_id}/"
        page = _http_html(url)
        plain_text = lyrics_text_from_page(page)
        _annotated_plain, annotated = parse_utaten_lyrics_page(
            page, title=candidate.name, artist=candidate.artist
        )
        if not plain_text.strip():
            raise SearchError("UtaTen 没有返回可用歌词")
        return FetchedLyrics(
            lyrics_text=plain_text, provider=self.key,
            word_level=False, translation_included=False,
            plain_lyrics=plain_text,
            verbatim_lyrics=al.build_estimated_verbatim_lrc(plain_text),
            annotation_lyrics=annotated, source_url=url,
        )


def build_provider() -> UtaTenProvider:
    """给 SearchService 注册用。"""
    return UtaTenProvider()
