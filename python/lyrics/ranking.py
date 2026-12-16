# -*- coding: utf-8 -*-
"""检索排序公共入口（参考 krok_helper/lyrics.py 的排序函数命名）。

实现集中在 :mod:`lyrics.lyrics_alignment`；下划线别名为参考函数名。
"""
from __future__ import annotations

from .lyrics_alignment import (
    best_match_source,
    build_query_variants,
    compact_compare_text,
    normalize_text,
    page_count,
    rank_candidate,
    score_text,
    sort_key,
    split_title_artist,
    title_match_tier,
    tokenize,
)

_build_query_variants = build_query_variants
_rank_candidate = rank_candidate
_sort_key = sort_key
_title_match_tier = title_match_tier
_score_text = score_text
_tokenize = tokenize
_normalize_text = normalize_text
_best_match_source = best_match_source
_page_count = page_count

__all__ = [
    "build_query_variants", "rank_candidate", "sort_key", "title_match_tier",
    "score_text", "tokenize", "normalize_text", "compact_compare_text",
    "best_match_source", "page_count", "split_title_artist",
]
