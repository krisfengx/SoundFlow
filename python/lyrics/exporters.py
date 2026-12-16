# -*- coding: utf-8 -*-
"""歌词导出器：统一歌词 JSON → LRC（标准行级 / 增强逐字）。"""
from __future__ import annotations

from lyrics.schema import Lyrics


def _ms_to_lrc_tag(ms: int) -> str:
    """毫秒 → [mm:ss.xx]（厘秒）。"""
    if ms < 0:
        ms = 0
    total_cs = (ms + 5) // 10
    m, rem = divmod(total_cs, 6000)
    s, cs = divmod(rem, 100)
    return f"[{m:02d}:{s:02d}.{cs:02d}]"


def _ms_to_word_tag(ms: int) -> str:
    """毫秒 → <mm:ss.xx>（增强 LRC 逐字标签）。"""
    if ms < 0:
        ms = 0
    total_cs = (ms + 5) // 10
    m, rem = divmod(total_cs, 6000)
    s, cs = divmod(rem, 100)
    return f"<{m:02d}:{s:02d}.{cs:02d}>"


def to_lrc(lyrics: Lyrics, *, enhanced: bool = False) -> str:
    """Lyrics → LRC 文本。

    enhanced=False：标准 LRC，行级时间戳（滚动歌词 / 各播放器通用）。
    enhanced=True ：增强 LRC，行级标签后每字带 <mm:ss.xx> 逐字标签
                    （Lyricify / 歌词滚动姬等逐字渲染器可用）。
    """
    lines: list[str] = []
    for line in lyrics.lines:
        tag = _ms_to_lrc_tag(line.start)
        if enhanced and line.words:
            parts = [tag]
            for w in line.words:
                parts.append(_ms_to_word_tag(w.start))
                parts.append(w.char)
            lines.append("".join(parts))
        else:
            lines.append(tag + line.text)
    return "\n".join(lines) + "\n"


def _ms_to_srt_time(ms: int) -> str:
    """毫秒 → SRT 时间戳 HH:MM:SS,mmm。"""
    if ms < 0:
        ms = 0
    h, rem = divmod(ms, 3600000)
    m, rem = divmod(rem, 60000)
    s, mmm = divmod(rem, 1000)
    return f"{h:02d}:{m:02d}:{s:02d},{mmm:03d}"


def to_srt(lyrics: Lyrics) -> str:
    """Lyrics → 行级 SRT（主歌词行；和声行合并进主行时段或独立块）。"""
    lines = [ln for ln in lyrics.lines if ln.words or ln.text.strip()]
    out: list[str] = []
    seq = 0
    for ln in lines:
        text = ln.text.strip() or "".join(w.char for w in ln.words).strip()
        if not text:
            continue
        start = ln.words[0].start if ln.words else ln.start
        end = ln.words[-1].end if ln.words else ln.end
        if end <= start:
            end = start + 500
        seq += 1
        out.append(f"{seq}")
        out.append(f"{_ms_to_srt_time(start)} --> {_ms_to_srt_time(end)}")
        out.append(text)
        out.append("")
    return "\n".join(out)
