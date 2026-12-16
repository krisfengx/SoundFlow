# -*- coding: utf-8 -*-
"""联网歌词检索门面：多来源聚合，保持旧的调用签名。

旧调用方（worker / 歌词页 / CLI）无需改动：

* ``search(query, limit)`` → 候选列表，旧字段原样保留；
* ``fetch_lrc(song_id)``  → ``{lyricsText, format, wordLevel, ...}``；
* ``SearchError`` / ``yrc_to_lrc`` 仍从本模块导出。

新增可选参数：

* ``search(..., sources=["netease", "lrclib"])`` 限定来源（不传=全部）；
* ``fetch_lrc(token)`` 接受搜索结果里的 ``id`` opaque token；纯数字仍按网易云处理。

接口定义见 :mod:`lyrics.search_contract`，来源实现见 :mod:`lyrics.search_providers`。
"""
from __future__ import annotations

from typing import Any

from .lyrics_alignment import build_estimated_verbatim_lrc
from .search_contract import SearchError, SearchService
from .search_providers import build_default_providers, yrc_to_lrc

_service = SearchService(build_default_providers())


def list_sources() -> list[dict[str, str]]:
    """返回可用来源 ``[{key, label}]``，供界面渲染筛选器。"""
    return _service.metadata()


def search(
    query: str, limit: int = 10, sources: Any = None, *, artist: str = "", provider_pages: dict[str, int] | None = None
) -> list[dict[str, Any]]:
    """关键词搜歌；单源失败自动隔离，全部失败才抛 SearchError。"""
    return _service.search(query, limit=limit, sources=sources, artist=artist, provider_pages=provider_pages)


def search_batch(
    query: str, limit: int = 10, sources: Any = None, *, artist: str = "", provider_pages: dict[str, int] | None = None
) -> dict[str, Any]:
    """带分页/溢出/错误状态的搜索（与参考 LyricsSearchBatch 等价）。"""
    return _service.search_batch(query, limit=limit, sources=sources, artist=artist, provider_pages=provider_pages)


def fetch_lrc(song_id: Any, *, song_name: str = "", sources: Any = None) -> dict[str, Any]:
    """按 opaque token 拉歌词；纯数字 songId 走网易云旧协议。

    ``sources`` 保留为兼容参数：单源拉取由 token 决定来源，此处忽略。
    """
    del sources
    if song_id is None or str(song_id).strip() == "":
        raise SearchError("缺少歌曲标识")
    return _service.fetch(str(song_id).strip(), song_name=song_name)


__all__ = [
    "SearchError", "list_sources", "search", "search_batch", "fetch_lrc",
    "yrc_to_lrc", "build_estimated_verbatim_lrc",
]
