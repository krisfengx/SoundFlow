# -*- coding: utf-8 -*-
"""P1 导出/音频命令构造：只拼参数，不执行进程。

覆盖音频拼接/去静音/交叉淡化/变速、透明 PNG 序列与 MOV、Hi-Res MKV 轨道保留。
所有函数都是纯函数；外部路径用 pathlib 兼容 Windows/Unix，不写死盘符。
worker 侧拿到命令后用 ``subprocess.run`` 执行，测试通过 mock 验证参数。
"""
from __future__ import annotations

import mimetypes
from pathlib import Path
from typing import Any, Iterable, Sequence

_TEMPO_MODES = frozenset({"rubberband", "asetrate", "atempo"})


def _text(value: Any, default: str = "") -> str:
    return str(value if value is not None else default)


def _path(value: Any) -> str:
    return str(Path(_text(value))) if _text(value) else ""


def _num(value: Any, default: float) -> float:
    try:
        result = float(value)
    except (TypeError, ValueError):
        return float(default)
    return result if result == result and result not in (float("inf"), float("-inf")) else float(default)


def _fmt(value: float) -> str:
    return f"{max(0.0, float(value)):.6f}"


def _base_args(ffmpeg: Any) -> list[str]:
    return [_text(ffmpeg, "ffmpeg"), "-y", "-hide_banner", "-loglevel", "warning"]


def _normalize_filter(sample_rate: int, channels: int = 2) -> str:
    rate = max(1, int(sample_rate or 48000))
    layout = "mono" if channels <= 1 else "stereo"
    return (
        f"aresample={rate}:async=1:first_pts=0,"
        f"aformat=sample_rates={rate}:channel_layouts={layout}"
    )


def write_concat_list(path: Any, inputs: Iterable[Any]) -> str:
    """写出 ffmpeg concat demuxer 列表（UTF-8）；返回文件路径。"""
    rows: list[str] = []
    for item in inputs:
        escaped = _path(item).replace("\\", "/").replace("'", "'\\''")
        if escaped:
            rows.append(f"file '{escaped}'\n")
    target = Path(_path(path))
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_text("".join(rows), encoding="utf-8")
    return str(target)


def build_audio_concat_command(
    ffmpeg: Any,
    concat_list: Any,
    output: Any,
    *,
    sample_rate: int = 48000,
    audio_codec: str = "pcm_s16le",
) -> list[str]:
    """多段拼接（concat demuxer）；不重编码时把 audio_codec 设为 copy。"""
    return [
        *_base_args(ffmpeg),
        "-f", "concat", "-safe", "0", "-i", _path(concat_list),
        "-af", _normalize_filter(sample_rate),
        "-c:a", _text(audio_codec, "pcm_s16le"),
        _path(output),
    ]


def build_silence_removal_command(
    ffmpeg: Any,
    source: Any,
    output: Any,
    *,
    threshold_db: float = -45,
    min_silence_s: float = 0.3,
    pad_s: float = 0.05,
    sample_rate: int = 48000,
) -> list[str]:
    """silenceremove：阈值用 dBFS，stop_periods=-1 表示移除所有静音段。"""
    threshold = max(-120.0, min(0.0, _num(threshold_db, -45)))
    pad = _fmt(pad_s)
    duration = _fmt(min_silence_s)
    filt = (
        f"silenceremove=start_periods=1:start_duration={duration}:"
        f"start_threshold={threshold:g}dB:stop_periods=-1:"
        f"stop_duration={duration}:stop_threshold={threshold:g}dB"
    )
    return [
        *_base_args(ffmpeg),
        "-i", _path(source),
        "-af", f"{_normalize_filter(sample_rate)},{filt}",
        "-c:a", "pcm_s16le",
        _path(output),
    ]


def build_crossfade_command(
    ffmpeg: Any,
    inputs: Sequence[Any],
    output: Any,
    *,
    crossfade_s: float = 0.2,
    fade_in_s: float = 0.0,
    fade_out_s: float = 0.0,
    duration_s: float = 0.0,
    sample_rate: int = 48000,
) -> list[str]:
    """相邻段用 acrossfade 串联；淡入淡出作用于首尾整段。"""
    sources = [_path(item) for item in inputs if _path(item)]
    if not sources:
        raise ValueError("至少需要一段输入音频")
    args = [*_base_args(ffmpeg)]
    for source in sources:
        args.extend(["-i", source])
    normal = _normalize_filter(sample_rate)
    chains: list[str] = []
    for index in range(len(sources)):
        chain = [normal]
        if fade_in_s > 0 and index == 0:
            chain.append(f"afade=t=in:st=0:d={_fmt(fade_in_s)}")
        chains.append(f"[{index}:a:0]" + ",".join(chain) + f"[s{index}]")
    current = "[s0]"
    for index in range(1, len(sources)):
        merged = f"[m{index}]"
        chains.append(
            f"{current}[s{index}]acrossfade=d={_fmt(crossfade_s)}:c1=tri:c2=tri{merged}"
        )
        current = merged
    if fade_out_s > 0:
        start = max(0.0, _num(duration_s, 0.0) - _num(fade_out_s, 0.0))
        chains.append(f"{current}afade=t=out:st={_fmt(start)}:d={_fmt(fade_out_s)}[out]")
        current = "[out]"
    args.extend(["-filter_complex", ";".join(chains), "-map", current, "-c:a", "pcm_s16le", _path(output)])
    return args


def tempo_filter(rate: float, mode: str = "rubberband", sample_rate: int = 48000) -> str:
    """变速滤镜。

    atempo 实际上保持音高（变速不变调）；asetrate+aresample 才会变调；
    rubberband 也是变速不变调但要求 ffmpeg 带 librubberband 滤镜。
    """
    speed = max(0.01, _num(rate, 1.0))
    chosen = _text(mode, "rubberband").strip().lower()
    if chosen not in _TEMPO_MODES:
        chosen = "rubberband"
    if chosen == "rubberband":
        return f"rubberband=tempo={speed:.4f}"
    if chosen == "asetrate":
        sample = max(1, int(sample_rate or 48000))
        return f"asetrate={sample}*{speed:.4f},aresample={sample}"
    factors: list[str] = []
    remaining = speed
    while remaining > 2 + 1e-9:
        factors.append("atempo=2.0000")
        remaining /= 2
    while remaining < 0.5 - 1e-9:
        factors.append("atempo=0.5000")
        remaining /= 0.5
    factors.append(f"atempo={remaining:.4f}")
    return ",".join(factors)


def build_tempo_command(
    ffmpeg: Any,
    source: Any,
    output: Any,
    *,
    rate: float = 1.0,
    mode: str = "rubberband",
    sample_rate: int = 48000,
) -> list[str]:
    return [
        *_base_args(ffmpeg),
        "-i", _path(source),
        "-af", f"{_normalize_filter(sample_rate)},{tempo_filter(rate, mode, sample_rate)}",
        "-c:a", "pcm_s16le",
        _path(output),
    ]


def build_transparent_png_command(
    ffmpeg: Any,
    source: Any,
    output_pattern: Any,
    *,
    fps: int = 30,
    start_number: int = 1,
) -> list[str]:
    """透明 PNG 序列：显式 -pix_fmt rgba 保证 alpha 通道。"""
    return [
        *_base_args(ffmpeg),
        "-i", _path(source),
        "-vf", f"fps={max(1, int(fps or 30))},format=rgba",
        "-c:v", "png", "-pix_fmt", "rgba",
        "-start_number", str(max(0, int(start_number or 1))),
        _path(output_pattern),
    ]


def build_transparent_mov_command(
    ffmpeg: Any,
    input_pattern: Any,
    output: Any,
    *,
    codec: str = "prores4444",
    fps: int = 30,
    start_number: int = 1,
) -> list[str]:
    """透明 MOV：ProRes4444（yuva444p10le）或 QuickTime rle（argb）。"""
    chosen = _text(codec, "prores4444").strip().lower()
    if chosen in {"qtrle", "quicktime rle"}:
        video_options = ["-c:v", "qtrle", "-pix_fmt", "argb"]
    else:
        video_options = ["-c:v", "prores_ks", "-profile:v", "4444", "-pix_fmt", "yuva444p10le"]
    return [
        *_base_args(ffmpeg),
        "-framerate", str(max(1, int(fps or 30))),
        "-start_number", str(max(0, int(start_number or 1))),
        "-i", _path(input_pattern),
        *video_options, "-an",
        _path(output),
    ]


def attachment_mimetype(path: Any) -> str:
    """MKV 附件的 mimetype；未知扩展名回退 octet-stream。"""
    suffix = Path(_path(path)).suffix.lower()
    known = {".ttf": "font/ttf", ".otf": "font/otf", ".ttc": "font/collection",
             ".woff": "font/woff", ".woff2": "font/woff2", ".png": "image/png"}
    if suffix in known:
        return known[suffix]
    guessed, _encoding = mimetypes.guess_type(_path(path))
    return _text(guessed, "application/octet-stream")


def build_hires_mkv_command(
    ffmpeg: Any,
    video: Any,
    output: Any,
    *,
    audios: Sequence[Any] = (),
    subtitles: Sequence[Any] = (),
    attachments: Sequence[Any] = (),
    audio_codec: str = "flac",
    subtitle_codec: str = "copy",
    keep_all_video_tracks: bool = False,
    languages: dict[str, str] | None = None,
) -> list[str]:
    """Hi-Res MKV：视频无损封装，字幕/附件轨保留，音轨默认 FLAC 无损。"""
    video_path = _path(video)
    if not video_path:
        raise ValueError("缺少主视频输入")
    audio_paths = [_path(item) for item in audios if _path(item)]
    subtitle_paths = [_path(item) for item in subtitles if _path(item)]
    attachment_paths = [_path(item) for item in attachments if _path(item)]

    args = [*_base_args(ffmpeg), "-i", video_path]
    for path in audio_paths:
        args.extend(["-i", path])
    for path in subtitle_paths:
        args.extend(["-i", path])

    if keep_all_video_tracks:
        args.extend(["-map", "0:v?"])
    else:
        args.extend(["-map", "0:v:0"])
    if audio_paths:
        for index in range(len(audio_paths)):
            args.extend(["-map", f"{index + 1}:a:0?"])
    else:
        args.extend(["-map", "0:a?"])
    args.extend(["-map", "0:s?"])
    for index in range(len(subtitle_paths)):
        args.extend(["-map", f"{len(audio_paths) + index + 1}:s:0?"])

    args.extend([
        "-c:v", "copy",
        "-c:a", _text(audio_codec, "flac"),
        "-c:s", _text(subtitle_codec, "copy"),
        "-map_metadata", "0", "-map_chapters", "0",
    ])
    lang_map = languages or {}
    for stream, lang in lang_map.items():
        args.extend([f"-metadata:s:{stream}", f"language={lang}"])
    for index, path in enumerate(attachment_paths):
        args.extend(["-attach", path, f"-metadata:s:t:{index}", f"mimetype={attachment_mimetype(path)}"])
    args.append(_path(output))
    return args


def probe_filters_command(ffmpeg: Any) -> list[str]:
    """探测可用滤镜列表（供 UI 提示 rubberband 是否可降级）。"""
    return [_text(ffmpeg, "ffmpeg"), "-hide_banner", "-filters"]
