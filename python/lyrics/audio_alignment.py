# -*- coding: utf-8 -*-
"""音视频内容级对齐：与参考项目 krok_helper/audio_alignment.py 同一套算法。

流程（与上游逐段一致）：

1. ffmpeg 取 8kHz 单声道 s16le PCM；
2. 每 100 采样（80 峰值/秒）取绝对峰值并缩放到 0..1；
3. 半径 2 的滑动平均 → 去均值 → L2 归一化，得到能量包络；
4. 在 ±searchMs 内逐 lag 做原始点积（不是逐 lag 再归一化）；
5. 用次峰（距最佳峰 0.5s 以外）算置信度，返回完整对齐指标；
6. 支持从当前视图左边界切片后再搜索（上游 video_start/audio_start）。

``offsetMs`` 保持旧语义：**施加到原唱音源的位移**（正=音频往后，负=音频往前），
worker 的导出与前端的符号翻转都依赖它；``mediaOffsetMs`` 是上游口径的
media offset（音频相对视频的延迟），两者互为相反数。
"""
from __future__ import annotations

import array
import subprocess
import sys
from typing import Any, Callable, Sequence

# 上游常量：WAVEFORM_SAMPLE_RATE / WAVEFORM_PEAKS_PER_SECOND / AUTO_ALIGN_SEARCH_SECONDS
DEFAULT_SAMPLE_RATE = 8_000
DEFAULT_PEAKS_PER_SECOND = 80
DEFAULT_HOP_MS = 1000.0 / DEFAULT_PEAKS_PER_SECOND  # 12.5ms，与 80 峰值/秒等价
DEFAULT_SEARCH_MS = 6_000
DEFAULT_MAX_SECONDS = 300
SMOOTH_RADIUS = 2
SECOND_PEAK_EXCLUSION_SECONDS = 0.5

_Runner = Callable[..., Any]


def decode_mono_pcm(
    path: str,
    ffmpeg: str,
    sample_rate: int = DEFAULT_SAMPLE_RATE,
    max_seconds: int = DEFAULT_MAX_SECONDS,
    runner: _Runner | None = None,
) -> array.array:
    """用 ffmpeg 把任意媒体的音轨解码为单声道 s16le，不写临时文件。

    上游 `_build_waveform_command` 用 s16le + 8kHz；这里只多一个 ``-t`` 上限，
    输出格式与采样率完全一致，峰值口径才能和上游对上。
    """
    run = runner or subprocess.run
    cmd = [
        ffmpeg, "-nostdin", "-hide_banner", "-v", "error", "-i", str(path),
        "-map", "0:a:0", "-vn", "-sn", "-dn", "-ac", "1",
        "-ar", str(int(sample_rate)),
        "-t", str(int(max_seconds)), "-f", "s16le", "pipe:1",
    ]
    try:
        proc = run(cmd, capture_output=True, timeout=300)
    except TypeError:  # 测试里的简易 runner 不接受 timeout
        proc = run(cmd, capture_output=True)
    raw = getattr(proc, "stdout", b"") or b""
    if getattr(proc, "returncode", 0) != 0:
        detail = getattr(proc, "stderr", b"") or b""
        if isinstance(detail, bytes):
            detail = detail.decode("utf-8", errors="replace")
        raise RuntimeError(f"无法解码音频轨道：{path}\n{str(detail).strip()[-600:]}")
    usable = len(raw) - (len(raw) % 2)
    samples = array.array("h")
    samples.frombytes(raw[:usable])
    if sys.byteorder == "big":
        samples.byteswap()
    return samples


def build_envelope(
    samples: Sequence[int],
    sample_rate: int = DEFAULT_SAMPLE_RATE,
    peaks_per_second: int = DEFAULT_PEAKS_PER_SECOND,
) -> list[float]:
    """上游 `_build_peaks`：每 1/pps 秒取 abs/32768 峰值，上限 1.0。"""
    pps = max(1, int(peaks_per_second))
    window = max(1, int(round(int(sample_rate) / pps)))
    peaks: list[float] = []
    for start in range(0, len(samples), window):
        chunk = samples[start:start + window]
        peak = max((abs(int(value)) for value in chunk), default=0)
        peaks.append(min(1.0, peak / 32768.0))
    return peaks


def smooth_values(values: Sequence[float], radius: int = SMOOTH_RADIUS) -> list[float]:
    """上游 `_smooth_values`：半径 2 的滑动平均。"""
    values = list(values)
    if not values:
        return []
    out: list[float] = []
    for index in range(len(values)):
        start = max(0, index - radius)
        end = min(len(values), index + radius + 1)
        out.append(sum(values[start:end]) / max(1, end - start))
    return out


def normalize_envelope(values: Sequence[float]) -> list[float]:
    """上游 `_normalize_envelope`：平滑 → 去均值 → L2 归一（不做逐 lag 归一）。"""
    smoothed = smooth_values(values)
    if not smoothed:
        return []
    mean = sum(smoothed) / len(smoothed)
    centered = [value - mean for value in smoothed]
    energy = sum(value * value for value in centered)
    if energy <= 1e-9:
        return []
    scale = energy ** 0.5
    return [value / scale for value in centered]


def correlation_score(reference: Sequence[float], target: Sequence[float], offset_steps: int) -> tuple[float, int]:
    """上游 `_correlation_score`：对齐后的重叠段原始点积。"""
    reference_start = max(0, offset_steps)
    target_start = max(0, -offset_steps)
    overlap = min(len(reference) - reference_start, len(target) - target_start)
    if overlap <= 0:
        return -1.0, 0
    score = 0.0
    for index in range(overlap):
        score += reference[reference_start + index] * target[target_start + index]
    return score, overlap


def _correlation_scores_numpy(
    reference: Sequence[float], target: Sequence[float], max_steps: int, min_overlap: int
) -> tuple[list[float], list[int]]:
    """numpy 快速路径：数学与 correlation_score 完全相同，只把循环向量化。"""
    import numpy as np  # type: ignore

    ref = np.asarray(reference, dtype=np.float64)
    tgt = np.asarray(target, dtype=np.float64)
    scores: list[float] = []
    overlaps: list[int] = []
    for steps in range(-max_steps, max_steps + 1):
        rs, ts = max(0, steps), max(0, -steps)
        overlap = min(len(ref) - rs, len(tgt) - ts)
        if overlap < min_overlap:
            scores.append(-1.0)
            overlaps.append(0)
            continue
        scores.append(float(np.dot(ref[rs:rs + overlap], tgt[ts:ts + overlap])))
        overlaps.append(overlap)
    return scores, overlaps


def _correlation_scores_python(
    reference: Sequence[float], target: Sequence[float], max_steps: int, min_overlap: int
) -> tuple[list[float], list[int]]:
    scores: list[float] = []
    overlaps: list[int] = []
    for steps in range(-max_steps, max_steps + 1):
        score, overlap = correlation_score(reference, target, steps)
        if overlap < min_overlap:
            scores.append(-1.0)
            overlaps.append(0)
        else:
            scores.append(score)
            overlaps.append(overlap)
    return scores, overlaps


def slice_envelope(values: Sequence[float], start_ms: int, peaks_per_second: int = DEFAULT_PEAKS_PER_SECOND) -> list[float]:
    """上游 `_slice_waveform_peaks`：按视图左边界丢掉开头的峰值。"""
    pps = max(1, int(peaks_per_second))
    start = max(0, int(round(int(start_ms) / 1000.0 * pps)))
    return list(values[start:])


def find_offset_ms(
    reference: Sequence[float],
    target: Sequence[float],
    hop_ms: float = DEFAULT_HOP_MS,
    search_ms: int = DEFAULT_SEARCH_MS,
    start_ms: int = 0,
) -> dict[str, Any]:
    """按上游 `estimate_waveform_alignment` 求偏移与全部指标。

    ``reference``/``target`` 是原始峰值列表（不是已归一化的包络）；调用方传
    (视频峰值, 音频峰值)，返回的 ``offsetMs`` 就是施加到音频的位移。
    """
    hop = max(0.1, float(hop_ms))
    pps = 1000.0 / hop
    search = max(0, int(search_ms))
    if start_ms:
        reference = slice_envelope(reference, start_ms, pps)
        target = slice_envelope(target, start_ms, pps)

    ref = normalize_envelope(reference)
    tgt = normalize_envelope(target)
    if not ref or not tgt:
        raise RuntimeError("波形能量变化太少，无法自动对齐")

    max_steps = max(1, int(round(search / 1000.0 * pps)))
    shorter_seconds = min(len(ref), len(tgt)) / pps
    min_overlap = max(1, int(round(min(10.0, shorter_seconds * 0.25) * pps)))
    exclusion = max(1, int(round(SECOND_PEAK_EXCLUSION_SECONDS * pps)))

    try:
        scores, overlaps = _correlation_scores_numpy(ref, tgt, max_steps, min_overlap)
    except ImportError:
        scores, overlaps = _correlation_scores_python(ref, tgt, max_steps, min_overlap)

    best_steps = 0
    best_score = -1.0
    second_score = -1.0
    best_overlap = 0
    for steps, score in zip(range(-max_steps, max_steps + 1), scores):
        if score < 0:
            continue
        if score > best_score:
            if abs(steps - best_steps) > exclusion:
                second_score = best_score
            best_score = score
            best_steps = steps
            best_overlap = overlaps[steps + max_steps]
        elif abs(steps - best_steps) > exclusion and score > second_score:
            second_score = score

    if best_score <= -1.0 or best_overlap <= 0:
        raise RuntimeError("未能在搜索范围内找到可靠的自动对齐位置")

    second = max(second_score, 0.0)
    separation = max(0.0, best_score - second)
    confidence = max(0.0, min(1.0, best_score * 0.75 + separation * 0.5))
    offset_ms = int(round(best_steps * hop))
    return {
        "offsetMs": offset_ms,
        "mediaOffsetMs": -offset_ms,
        "confidence": round(confidence, 4),
        "searchRangeMs": search,
        "score": round(best_score, 6),
        "secondScore": round(second, 6),
        "overlapMs": int(round(best_overlap * hop)),
        "searchSeconds": round(search / 1000.0, 3),
        "pps": round(pps, 3),
        "viewStartMs": int(start_ms),
    }


def align_offset_ms(
    video: str,
    audio: str,
    ffmpeg: str,
    search_ms: int = DEFAULT_SEARCH_MS,
    hop_ms: float = DEFAULT_HOP_MS,
    sample_rate: int = DEFAULT_SAMPLE_RATE,
    max_seconds: int = DEFAULT_MAX_SECONDS,
    runner: _Runner | None = None,
    on_stage: Callable[[str, str], None] | None = None,
    start_ms: int = 0,
) -> dict[str, Any]:
    """从两路媒体取 s16le 峰值，按上游算法搜索全局偏移。

    ``start_ms`` 是当前波形视图左边界（上游 video_start_seconds/audio_start_seconds，
    两边取同一个值）；两路都从该点切片后再搜索。
    """
    if on_stage:
        on_stage("decode", "解码视频音轨包络")
    video_pcm = decode_mono_pcm(video, ffmpeg, sample_rate, max_seconds, runner)
    if on_stage:
        on_stage("decode", "解码原唱音频包络")
    audio_pcm = decode_mono_pcm(audio, ffmpeg, sample_rate, max_seconds, runner)
    if not video_pcm or not audio_pcm:
        raise RuntimeError("音视频中至少一路没有可解码的音频轨道，无法自动对齐")

    pps = 1000.0 / max(0.1, float(hop_ms))
    result = find_offset_ms(
        build_envelope(video_pcm, sample_rate, round(pps)),
        build_envelope(audio_pcm, sample_rate, round(pps)),
        hop_ms=hop_ms, search_ms=search_ms, start_ms=start_ms,
    )
    result["videoDurationMs"] = int(round(len(video_pcm) * 1000 / sample_rate))
    result["audioDurationMs"] = int(round(len(audio_pcm) * 1000 / sample_rate))
    if on_stage:
        on_stage("correlate", f"搜索 ±{int(search_ms)}ms 互相关峰值（视图 {int(start_ms)}ms 起）")
    return result
