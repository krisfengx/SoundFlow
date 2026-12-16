# -*- coding: utf-8 -*-
"""歌词清洗公共入口（参考 krok_helper/lyrics.py 的清洗函数命名）。

实现集中在 :mod:`lyrics.lyrics_alignment`，本模块同时暴露无下划线与
下划线两套名称，方便按参考函数名直接调用。
"""
from __future__ import annotations

from .lyrics_alignment import (
    build_estimated_verbatim_lrc,
    coerce_qq_lyric,
    convert_krc_text,
    convert_yrc_text,
    estimate_line_end_ms,
    extract_kugou_language_translation,
    format_lrc_timestamp,
    looks_like_intro_credit_line_v2,
    normalize_lrc_timestamp_tokens,
    normalize_lyric_spacing,
    parse_lrc_lines,
    remove_spaces_after_timestamps,
    sanitize_lrc_text,
    split_verbatim_units,
    strip_leading_intro_lines,
    strip_lrc_timestamps,
    strip_parenthetical_segments,
    strip_qq_translation_placeholders,
)

_sanitize_lrc_text = sanitize_lrc_text
_strip_lrc_timestamps = strip_lrc_timestamps
_normalize_lrc_timestamp_tokens = normalize_lrc_timestamp_tokens
_remove_spaces_after_timestamps = remove_spaces_after_timestamps
_normalize_lyric_spacing = normalize_lyric_spacing
_strip_leading_intro_lines = strip_leading_intro_lines
_looks_like_intro_credit_line_v2 = looks_like_intro_credit_line_v2
_strip_parenthetical_segments = strip_parenthetical_segments
_build_estimated_verbatim_lrc = build_estimated_verbatim_lrc
_split_verbatim_units = split_verbatim_units
_estimate_line_end_ms = estimate_line_end_ms
_coerce_qq_lyric = coerce_qq_lyric
_strip_qq_translation_placeholders = strip_qq_translation_placeholders
_convert_krc_text = convert_krc_text

__all__ = [
    "sanitize_lrc_text", "strip_lrc_timestamps", "normalize_lrc_timestamp_tokens",
    "remove_spaces_after_timestamps", "normalize_lyric_spacing",
    "strip_leading_intro_lines", "looks_like_intro_credit_line_v2",
    "strip_parenthetical_segments", "build_estimated_verbatim_lrc",
    "split_verbatim_units", "estimate_line_end_ms", "parse_lrc_lines",
    "format_lrc_timestamp", "coerce_qq_lyric", "strip_qq_translation_placeholders",
    "convert_krc_text", "convert_yrc_text", "extract_kugou_language_translation",
]
