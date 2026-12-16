# -*- coding: utf-8 -*-
"""B 档字幕视频导出内核。

只负责三件事：编码器探测与映射、把时间轴切成多段并行渲染、用 ffmpeg
``-progress`` 做进度与停滞检测。素材/字幕的准备工作由调用方（worker_karaoke）
完成后传入路径；本模块不写项目目录之外的文件。

所有外部进程都通过可注入的 ``runner`` / ``popen`` 调用，便于单测全量 mock。
"""
from __future__ import annotations

import math
import os
import re
import shutil
import subprocess
import threading
import time
import uuid
from dataclasses import dataclass, replace
from pathlib import Path
from typing import Any, Callable, Iterable, Sequence

from worker_cancel import TaskCancelled

ENCODER_MODES = frozenset({
    "cpu", "auto", "nvenc", "qsv", "amf", "videotoolbox",
})
HARDWARE_MODES = frozenset({"nvenc", "qsv", "amf", "videotoolbox"})
VIDEO_CODECS = frozenset({"h264", "hevc"})
CPU_PRESETS = (
    "ultrafast", "superfast", "veryfast", "faster", "fast",
    "medium", "slow", "slower", "veryslow",
)
MAX_WORKERS = 16

# 把界面值和旧版 ffmpeg 编码器名都归一到模式名，避免面板换字段后旧请求失效。
_MODE_ALIASES = {
    "libx264": "cpu", "libx265": "cpu", "software": "cpu", "soft": "cpu",
    "nvidia": "nvenc", "h264_nvenc": "nvenc", "hevc_nvenc": "nvenc",
    "h264_qsv": "qsv", "hevc_qsv": "qsv",
    "h264_amf": "amf", "hevc_amf": "amf",
    "h264_videotoolbox": "videotoolbox", "hevc_videotoolbox": "videotoolbox",
    "apple": "videotoolbox",
}
_CODEC_ALIASES = {"h265": "hevc", "x264": "h264", "x265": "hevc"}
_ENCODER_NAMES = {
    "h264": {
        "cpu": "libx264", "nvenc": "h264_nvenc", "qsv": "h264_qsv",
        "amf": "h264_amf", "videotoolbox": "h264_videotoolbox",
    },
    "hevc": {
        "cpu": "libx265", "nvenc": "hevc_nvenc", "qsv": "hevc_qsv",
        "amf": "hevc_amf", "videotoolbox": "hevc_videotoolbox",
    },
}
_ENCODER_LABELS = {
    "cpu": "CPU 软编", "nvenc": "NVIDIA NVENC", "qsv": "Intel QSV",
    "amf": "AMD AMF", "videotoolbox": "Apple VideoToolbox",
}
_AUTO_PRIORITY = ("nvenc", "qsv", "amf", "videotoolbox")

_PROGRESS_KEYS = frozenset({
    "frame", "fps", "out_time_ms", "out_time_us", "out_time",
    "speed", "progress", "total_size", "bitrate",
})
_STALL_GRACE_S = 120.0
_STARTUP_GRACE_S = 300.0
_EMIT_INTERVAL_S = 0.5
_POLL_INTERVAL_S = 0.05


# ---------------------------------------------------------------------------
# 编码器
# ---------------------------------------------------------------------------

@dataclass(frozen=True)
class EncoderPlan:
    mode: str
    ffmpeg_name: str
    label: str
    hardware: bool
    options: tuple[str, ...] = ()


def normalize_encoder_mode(value: Any) -> str:
    mode = str(value or "cpu").strip().lower()
    mode = _MODE_ALIASES.get(mode, mode)
    return mode if mode in ENCODER_MODES else "cpu"


def normalize_codec(value: Any) -> str:
    codec = str(value or "h264").strip().lower()
    return _CODEC_ALIASES.get(codec, codec) if _CODEC_ALIASES.get(codec, codec) in VIDEO_CODECS else "h264"


def normalize_preset(value: Any) -> str:
    preset = str(value or "medium").strip().lower()
    return preset if preset in CPU_PRESETS else "medium"


def normalize_workers(value: Any) -> int:
    if value is None or str(value).strip().lower() in {"", "auto"}:
        return max(1, min(MAX_WORKERS, os.cpu_count() or 4))
    try:
        return max(1, min(MAX_WORKERS, int(value)))
    except (TypeError, ValueError):
        return 1


def default_runner(cmd: Sequence[str]) -> subprocess.CompletedProcess:
    """短命令（探测/背景/合并）的同步执行入口。"""
    return subprocess.run(
        list(cmd), capture_output=True, text=True, encoding="utf-8",
        errors="replace", check=False,
    )


def available_encoders(ffmpeg: str, runner: Callable[..., Any] = default_runner) -> frozenset[str]:
    """解析 ``ffmpeg -encoders``；探测失败按“没有硬编”处理，不抛异常。"""
    try:
        proc = runner([ffmpeg, "-hide_banner", "-encoders"])
        stdout = str(getattr(proc, "stdout", "") or "")
    except Exception:
        return frozenset()
    found: set[str] = set()
    for line in stdout.splitlines():
        parts = line.split()
        for token in parts[:2]:
            if token in {"libx264", "libx265"} or token.startswith(("h264_", "hevc_")):
                found.add(token)
    return frozenset(found)


def _plan_for_mode(mode: str, codec: str, *, options: Sequence[str] = ()) -> EncoderPlan:
    return EncoderPlan(
        mode=mode, ffmpeg_name=_ENCODER_NAMES[codec][mode],
        label=_ENCODER_LABELS[mode], hardware=mode in HARDWARE_MODES,
        options=tuple(options),
    )


def select_encoder(
    ffmpeg: str,
    mode: Any,
    codec: Any,
    *,
    runner: Callable[..., Any] = default_runner,
    on_stage: Callable[[str, str], None] | None = None,
) -> EncoderPlan:
    """按可用性解析自动模式；硬件不可用/自动失败时回退 CPU 并说明原因。"""
    selected = normalize_encoder_mode(mode)
    video_codec = normalize_codec(codec)
    encoders = available_encoders(ffmpeg, runner)

    if selected == "auto":
        for candidate in _AUTO_PRIORITY:
            if _ENCODER_NAMES[video_codec][candidate] in encoders:
                return _plan_for_mode(candidate, video_codec)
        if on_stage:
            on_stage("encoder_fallback", "未检测到可用硬件编码器，自动使用 CPU 软编")
        return _plan_for_mode("cpu", video_codec)

    if _ENCODER_NAMES[video_codec][selected] not in encoders:
        if selected in HARDWARE_MODES and on_stage:
            on_stage("encoder_fallback", f"{_ENCODER_LABELS[selected]}不可用，已回退 CPU 软编")
        selected = "cpu"
    return _plan_for_mode(selected, video_codec)


def estimate_bitrate_mbps(crf: Any, fps: Any) -> int:
    """把 0-51 的 CRF 刻度近似成硬编码率（Mbps）；帧率越高码率越高。"""
    quality = max(0, min(51, int(crf or 23)))
    rate = max(1, min(120, int(fps or 30)))
    base = min(30.0, max(2.0, 12.0 - (quality - 18) * 0.35))
    return max(1, round(base * min(2.0, max(0.5, rate / 30.0))))


def _nvenc_preset(preset: str) -> str:
    order = CPU_PRESETS
    index = order.index(preset) if preset in order else 5
    return f"p{max(1, min(7, index + 1))}"


def build_encoder_options(
    plan: EncoderPlan,
    crf: Any,
    preset: Any,
    codec: Any,
    fps: Any,
) -> tuple[str, ...]:
    """生成视频编码参数；硬编不用 x264 的 CRF/preset 语义。"""
    video_codec = normalize_codec(codec)
    quality = max(0, min(51, int(crf or 23)))
    cpu_preset = normalize_preset(preset)
    bitrate = estimate_bitrate_mbps(quality, fps)
    tag = ["-tag:v", "hvc1"] if video_codec == "hevc" else []
    name = plan.ffmpeg_name or _ENCODER_NAMES[video_codec][plan.mode]

    if plan.mode == "cpu":
        return ("-c:v", name, "-preset", cpu_preset, "-crf", str(quality), *tag)
    if plan.mode == "nvenc":
        return (
            "-c:v", name, "-preset", _nvenc_preset(cpu_preset),
            "-rc", "vbr", "-b:v", f"{bitrate}M",
            "-maxrate", f"{max(bitrate, int(bitrate * 1.5))}M",
            "-bufsize", f"{bitrate * 3}M", *tag,
        )
    if plan.mode == "qsv":
        return ("-c:v", name, "-global_quality", str(max(1, quality)), *tag)
    if plan.mode == "amf":
        options = [
            "-c:v", name, "-quality", "balanced", "-rc", "cqp",
            "-qp_i", str(quality), "-qp_p", str(quality),
        ]
        if video_codec == "h264":
            options += ["-qp_b", str(quality)]
        return (*options, *tag)
    if plan.mode == "videotoolbox":
        return ("-c:v", name, "-allow_sw", "0", "-b:v", f"{bitrate}M", *tag)
    return ("-c:v", name, "-preset", cpu_preset, "-crf", str(quality), *tag)


def with_quality(
    plan: EncoderPlan, crf: Any, preset: Any, codec: Any, fps: Any
) -> EncoderPlan:
    return replace(plan, options=build_encoder_options(plan, crf, preset, codec, fps))


# ---------------------------------------------------------------------------
# 时间轴与命令
# ---------------------------------------------------------------------------

def resolve_export_range(
    range_value: Any, duration_ms: Any, fps: Any
) -> tuple[int, int, int]:
    """返回 (起帧, 止帧, 实际时长毫秒)；帧区间左闭右开。"""
    rate = max(1, min(120, int(fps or 30)))
    total_ms = max(1, int(duration_ms or 1))
    start_ms, end_ms = 0, total_ms
    if isinstance(range_value, dict):
        try:
            if "startMs" in range_value or "endMs" in range_value:
                start_ms = max(0, int(range_value.get("startMs") or 0))
                end_ms = int(range_value.get("endMs") or 0)
            else:
                # 面板早期草稿用秒制 {start,end}；保留兼容，但契约仍是 startMs/endMs。
                start_ms = max(0, int(round(float(range_value.get("start") or 0) * 1000)))
                end_ms = int(round(float(range_value.get("end") or 0) * 1000))
        except (TypeError, ValueError):
            start_ms, end_ms = 0, total_ms
        end_ms = min(max(start_ms + 1, end_ms), total_ms)
    start_frame = int(math.floor(start_ms * rate / 1000.0))
    end_frame = int(math.ceil(end_ms * rate / 1000.0))
    if end_frame <= start_frame:
        end_frame = start_frame + 1
    return start_frame, end_frame, int(round((end_frame - start_frame) * 1000.0 / rate))


def plan_chunks(total_frames: Any, workers: Any) -> list[tuple[int, int]]:
    """把 [0, total_frames) 均分成不超过 workers 段，返回全局帧区间。"""
    total = max(1, int(total_frames or 1))
    count = max(1, min(normalize_workers(workers), total))
    base, remainder = divmod(total, count)
    chunks: list[tuple[int, int]] = []
    cursor = 0
    for index in range(count):
        end = cursor + base + (1 if index < remainder else 0)
        chunks.append((cursor, end))
        cursor = end
    return chunks


def escape_ass_filter_path(path: str | Path) -> str:
    """Windows 盘符冒号需要在滤镜图里转义。"""
    text = str(Path(path).resolve()).replace("\\", "/")
    return text.replace(":", "\\\\:")


def build_prepare_background_command(
    ffmpeg: str,
    background: str | Path,
    output: str | Path,
    fps: int,
    duration_s: float,
) -> list[str]:
    suffix = Path(str(background)).suffix.lower() if background else ""
    if suffix in {".png", ".jpg", ".jpeg", ".webp", ".bmp", ".gif"}:
        inputs = ["-loop", "1", "-framerate", str(fps), "-i", str(background)]
    elif background and Path(str(background)).exists():
        inputs = ["-stream_loop", "-1", "-i", str(background)]
    else:
        inputs = ["-f", "lavfi", "-i", f"color=c=black:s=1920x1080:r={fps}"]
    return [
        ffmpeg, "-y", "-hide_banner", "-loglevel", "warning",
        *inputs,
        "-an", "-t", f"{max(duration_s, 0.001):.6f}",
        "-vf", "scale=trunc(iw/2)*2:trunc(ih/2)*2",
        "-r", str(fps), "-fps_mode", "cfr",
        "-c:v", "libx264", "-pix_fmt", "yuv420p", "-preset", "veryfast", "-crf", "20",
        str(output),
    ]


def build_silent_audio_command(ffmpeg: str, output: str | Path, duration_s: float) -> list[str]:
    return [
        ffmpeg, "-y", "-hide_banner", "-loglevel", "warning",
        "-f", "lavfi", "-i", "anullsrc=channel_layout=stereo:sample_rate=48000",
        "-t", f"{max(duration_s, 0.001):.6f}", "-c:a", "pcm_s16le", str(output),
    ]


def build_chunk_command(
    ffmpeg: str,
    background_video: str | Path,
    ass_path: str | Path,
    output: str | Path,
    start_frame: int,
    end_frame: int,
    fps: int,
    encoder_options: Sequence[str],
) -> list[str]:
    """每段独立烧录 ASS；-copyts 保证 ASS 使用字幕的绝对时间。"""
    rate = max(1, int(fps or 30))
    start_s = start_frame / rate
    end_s = end_frame / rate
    vf = (
        f"ass={escape_ass_filter_path(ass_path)},"
        f"trim=start={start_s:.6f}:end={end_s:.6f},"
        "setpts=PTS-STARTPTS"
        f",fps={rate}"
    )
    return [
        ffmpeg, "-y", "-hide_banner", "-loglevel", "warning",
        "-progress", "pipe:1", "-nostats", "-copyts",
        "-ss", f"{start_s:.6f}", "-i", str(background_video),
        "-vf", vf, "-an",
        "-t", f"{(end_frame - start_frame) / rate:.6f}",
        "-r", str(rate), "-fps_mode", "cfr",
        *encoder_options, str(output),
    ]


def write_concat_list(path: str | Path, outputs: Iterable[str | Path]) -> None:
    lines = []
    for item in outputs:
        escaped = str(Path(item).resolve()).replace("\\", "/").replace("'", "'\\''")
        lines.append(f"file '{escaped}'\n")
    Path(path).write_text("".join(lines), encoding="utf-8")


def build_concat_command(
    ffmpeg: str,
    list_path: str | Path,
    silent_audio: str | Path,
    output: str | Path,
) -> list[str]:
    return [
        ffmpeg, "-y", "-hide_banner", "-loglevel", "warning",
        "-f", "concat", "-safe", "0", "-i", str(list_path),
        "-i", str(silent_audio),
        "-map", "0:v:0", "-map", "1:a:0",
        "-c:v", "copy", "-c:a", "aac", "-b:a", "128k",
        "-shortest", "-movflags", "+faststart", str(output),
    ]


# ---------------------------------------------------------------------------
# 进度与看门狗
# ---------------------------------------------------------------------------

def parse_progress_line(line: str) -> tuple[str, str] | None:
    text = str(line).strip()
    if "=" not in text:
        return None
    key, _, value = text.partition("=")
    key, value = key.strip(), value.strip()
    if key not in _PROGRESS_KEYS:
        return None
    if key in {"frame", "total_size"} and not value.isdigit():
        return None
    if key == "fps" and value != "N/A":
        try:
            float(value)
        except ValueError:
            return None
    if key in {"out_time_ms", "out_time_us"}:
        try:
            int(value)
        except ValueError:
            return None
    return key, value


def parse_out_time_ms(value: str) -> int:
    text = str(value).strip()
    try:
        micros = int(text)
    except ValueError:
        match = re.fullmatch(r"(\d+):(\d{2}):(\d{2})\.(\d+)", text)
        if not match:
            return 0
        hours, minutes, seconds, fraction = match.groups()
        return int(round((int(hours) * 3600 + int(minutes) * 60 + int(seconds)) * 1000
                         + float("0." + fraction) * 1000))
    # ffmpeg 的 out_time_ms 实际上常以微秒计数，统一按微秒换算。
    return int(round(micros / 1000.0))


def estimate_eta_seconds(
    done_frames: int, total_frames: int, elapsed_s: float, fps: float = 0.0
) -> float | None:
    total = int(total_frames or 0)
    done = max(0, int(done_frames or 0))
    if total <= 0 or done >= total:
        return 0.0
    rate = float(fps or 0.0)
    if rate <= 0 and elapsed_s > 0:
        rate = done / float(elapsed_s)
    if rate <= 0:
        return None
    return round((total - done) / rate, 1)


class ProgressTracker:
    """汇总多段 ffmpeg 的 frame/fps/out_time，按全局帧数计算百分比与 ETA。"""

    def __init__(
        self,
        chunks: Sequence[tuple[int, int]],
        fps: int,
        *,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self.chunks = [tuple(item) for item in chunks]
        self.expected = [max(0, end - start) for start, end in self.chunks]
        self.frames = [0 for _ in self.chunks]
        self.fps_values: dict[int, float] = {}
        self.out_time_ms = 0
        self.clock = clock
        self.started_at = clock()
        self.last_progress_at = self.started_at
        self.progress_seen = False
        self._lock = threading.Lock()

    def observe(self, chunk_index: int, key: str, value: str, now: float | None = None) -> None:
        moment = self.clock() if now is None else float(now)
        with self._lock:
            if key == "frame":
                try:
                    self.frames[chunk_index] = min(
                        self.expected[chunk_index], max(0, int(value))
                    )
                except (TypeError, ValueError):
                    return
            elif key == "fps" and value != "N/A":
                try:
                    self.fps_values[chunk_index] = max(0.0, float(value))
                except (TypeError, ValueError):
                    pass
            elif key in {"out_time_ms", "out_time_us", "out_time"}:
                self.out_time_ms = max(self.out_time_ms, parse_out_time_ms(value))
            self.last_progress_at = moment
            self.progress_seen = True

    def complete(self, chunk_index: int, now: float | None = None) -> None:
        moment = self.clock() if now is None else float(now)
        with self._lock:
            self.frames[chunk_index] = self.expected[chunk_index]
            self.last_progress_at = moment

    def snapshot(self, now: float | None = None) -> dict[str, Any]:
        moment = self.clock() if now is None else float(now)
        with self._lock:
            done = sum(self.frames)
            total = sum(self.expected)
            fps = max(self.fps_values.values(), default=0.0)
            elapsed = max(0.0, moment - self.started_at)
            active = next(
                (index for index, expected in enumerate(self.expected)
                 if self.frames[index] < expected),
                max(0, len(self.chunks) - 1),
            )
        eta = estimate_eta_seconds(done, total, elapsed, fps)
        return {
            "stage": "render",
            "percent": round(min(100.0, done * 100.0 / total) if total else 100.0, 1),
            "frame": done,
            "fps": round(fps, 1),
            "etaSeconds": eta,
            "chunk": active + 1,
            "chunks": len(self.chunks),
            "message": f"渲染第 {active + 1}/{len(self.chunks)} 段 · {done}/{total} 帧",
        }


def watchdog_reason(
    now: float,
    started_at: float,
    last_progress_at: float,
    *,
    progress_seen: bool,
    hardware: bool = False,
    grace_s: float = _STALL_GRACE_S,
    startup_grace_s: float = _STARTUP_GRACE_S,
) -> str | None:
    """只用最后一次进度时间判断停滞；长时间慢跑不会被误杀。"""
    if not progress_seen:
        return "startup_stall" if now - started_at >= startup_grace_s else None
    if now - last_progress_at >= grace_s:
        return "progress_stall"
    return None


@dataclass
class RenderResult:
    ok: bool
    frames: int = 0
    stderr: str = ""
    stalled: bool = False
    cancelled: bool = False


def default_popen(cmd: Sequence[str]) -> Any:
    return subprocess.Popen(
        list(cmd), stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        text=True, encoding="utf-8", errors="replace", bufsize=1,
    )


def render_chunks(
    *,
    commands: Sequence[Sequence[str]],
    chunks: Sequence[tuple[int, int]],
    fps: int,
    is_cancelled: Callable[[], bool],
    on_progress: Callable[[dict[str, Any]], None],
    on_stage: Callable[[str, str], None] | None = None,
    clock: Callable[[], float] = time.monotonic,
    sleep: Callable[[float], None] = time.sleep,
    popen: Callable[..., Any] = default_popen,
    hardware: bool = False,
    grace_s: float = _STALL_GRACE_S,
    startup_grace_s: float = _STARTUP_GRACE_S,
) -> RenderResult:
    """并行启动分段 ffmpeg；主线程只做进度汇总、取消检查和停滞判断。"""
    tracker = ProgressTracker(chunks, fps, clock=clock)
    processes: list[Any] = []
    stderr_tail: list[list[str]] = [[] for _ in commands]
    reported_startup_stall = False
    last_emit = tracker.started_at - _EMIT_INTERVAL_S

    def read_pipe(index: int, proc: Any) -> None:
        try:
            for line in getattr(proc, "stdout", None) or ():
                parsed = parse_progress_line(line)
                if parsed:
                    tracker.observe(index, parsed[0], parsed[1], now=clock())
            stderr_tail[index].extend(list(getattr(proc, "stderr", None) or ())[-12:])
        except Exception as exc:  # 读管道异常作为该段失败交给主线程处理
            stderr_tail[index].append(f"进度读取失败：{exc}")

    def terminate_all() -> None:
        for proc in processes:
            try:
                if proc.poll() is None:
                    proc.terminate()
            except Exception:
                pass
        for proc in processes:
            try:
                proc.wait(timeout=3)
            except Exception:
                killer = getattr(proc, "kill", None)
                if callable(killer):
                    try:
                        killer()
                    except Exception:
                        pass

    threads: list[threading.Thread] = []
    try:
        for index, cmd in enumerate(commands):
            processes.append(popen(list(cmd)))
        for index, proc in enumerate(processes):
            thread = threading.Thread(
                target=read_pipe, args=(index, proc),
                name=f"karaoke-export-progress-{index}", daemon=True,
            )
            thread.start()
            threads.append(thread)

        while True:
            moment = clock()
            if is_cancelled():
                terminate_all()
                return RenderResult(ok=False, cancelled=True, stderr="用户取消导出")

            reason = watchdog_reason(
                moment, tracker.started_at, tracker.last_progress_at,
                progress_seen=tracker.progress_seen, hardware=hardware,
                grace_s=grace_s, startup_grace_s=startup_grace_s,
            )
            if reason == "startup_stall" and not reported_startup_stall:
                reported_startup_stall = True
                if on_stage:
                    on_stage("watchdog", "ffmpeg 启动后长时间没有进度，仍在等待（可点停止导出）")
            elif reason == "progress_stall":
                if on_stage and hardware:
                    on_stage("watchdog", "检测到编码进度停滞，准备回退 CPU 重新渲染")
                terminate_all()
                return RenderResult(ok=False, stalled=True, stderr="编码进度停滞")

            if moment - last_emit >= _EMIT_INTERVAL_S:
                try:
                    on_progress(tracker.snapshot(moment))
                except TaskCancelled:
                    terminate_all()
                    raise
                last_emit = moment

            if not any(thread.is_alive() for thread in threads) and all(
                proc.poll() is not None for proc in processes
            ):
                break
            sleep(_POLL_INTERVAL_S)

        codes = [proc.wait() for proc in processes]
        if any(code != 0 for code in codes):
            detail = "\n".join(
                line for parts in stderr_tail for line in parts if line.strip()
            )
            return RenderResult(ok=False, stderr=detail or f"ffmpeg 退出码：{codes}")
        for index in range(len(chunks)):
            tracker.complete(index, now=clock())
        on_progress(tracker.snapshot(clock()))
        return RenderResult(ok=True, frames=sum(tracker.expected))
    except TaskCancelled:
        terminate_all()
        raise
    finally:
        for thread in threads:
            thread.join(timeout=1.0)


# ---------------------------------------------------------------------------
# 导出编排
# ---------------------------------------------------------------------------

def _cleanup_dir(path: Path, keep: bool) -> None:
    if keep or not path.exists():
        return
    for child in sorted(path.rglob("*"), key=lambda item: len(item.parts), reverse=True):
        try:
            child.unlink() if child.is_file() else child.rmdir()
        except OSError:
            pass
    try:
        path.rmdir()
    except OSError:
        pass


def _exec(runner: Callable[..., Any], cmd: Sequence[str], label: str) -> Any:
    proc = runner(list(cmd))
    if int(getattr(proc, "returncode", 0) or 0) != 0:
        tail = "\n".join(str(getattr(proc, "stderr", "") or "").splitlines()[-12:])
        raise RuntimeError(f"{label}失败：{tail}")
    return proc


def resolve_backend(
    backend: Any,
    *,
    gpu_command_builder: Callable[..., Sequence[str]] | None = None,
    on_stage: Callable[[str, str], None] | None = None,
) -> str:
    value = str(backend or "ass").strip().lower()
    if value == "gpu":
        if gpu_command_builder is not None:
            return "gpu"
        if on_stage:
            on_stage("backend_fallback", "GPU 渲染后端不可用，已使用 libass 渲染")
        return "ass"
    if value in {"cpu", "ass"}:
        return "ass"
    raise ValueError(f"不支持的渲染后端：{value}")


def export_video(
    *,
    ffmpeg: str,
    ass_path: str | Path,
    background: str | Path,
    output: str | Path,
    temp_root: str | Path,
    task_id: str,
    duration_ms: int,
    fps: int,
    range_value: Any = None,
    encoder: Any = "cpu",
    codec: Any = "h264",
    crf: Any = 23,
    preset: str = "medium",
    workers: Any = "auto",
    backend: Any = "ass",
    keep_intermediates: bool = False,
    gpu_command_builder: Callable[..., Sequence[str]] | None = None,
    encoder_probe: Callable[..., Any] | None = None,
    runner: Callable[..., Any] = default_runner,
    popen: Callable[..., Any] = default_popen,
    is_cancelled: Callable[[], bool] = lambda: False,
    on_stage: Callable[[str, str], None] | None = None,
    on_progress: Callable[[dict[str, Any]], None] | None = None,
    clock: Callable[[], float] = time.monotonic,
    sleep: Callable[[float], None] = time.sleep,
) -> dict[str, Any]:
    """准备背景、分段渲染、合并输出；失败/取消时只清理项目内中间目录。"""
    stage = on_stage or (lambda _name, _message: None)
    progress = on_progress or (lambda _stats: None)
    output_path = Path(output)
    temp_base = Path(temp_root) / "karaoke-export"
    temp_base.mkdir(parents=True, exist_ok=True)
    run_id = f"{re.sub(r'[^A-Za-z0-9_.-]+', '_', task_id) or 'task'}-{uuid.uuid4().hex[:8]}"
    work_dirs: list[Path] = []
    video_codec = normalize_codec(codec)
    rate = max(1, min(120, int(fps or 30)))

    def make_work_dir(suffix: str) -> Path:
        path = temp_base / f"{run_id}-{suffix}"
        path.mkdir(parents=True, exist_ok=True)
        work_dirs.append(path)
        return path

    try:
        if is_cancelled():
            raise TaskCancelled()
        effective_backend = resolve_backend(
            backend, gpu_command_builder=gpu_command_builder, on_stage=stage
        )
        probe = encoder_probe or runner
        plan = select_encoder(ffmpeg, encoder, video_codec, runner=probe, on_stage=stage)
        plan = with_quality(plan, crf, preset, video_codec, rate)

        start_frame, end_frame, actual_duration_ms = resolve_export_range(
            range_value, duration_ms, rate
        )
        chunks = plan_chunks(end_frame - start_frame, workers)
        stage("prepare", f"准备背景与静音音轨（{len(chunks)} 段并行渲染）")
        first_dir = make_work_dir("encode")

        bg_video = first_dir / "background.mp4"
        silent_audio = first_dir / "silent.wav"
        duration_s = (end_frame - start_frame) / rate
        _exec(runner, build_prepare_background_command(
            ffmpeg, background, bg_video, rate, duration_s
        ), "生成背景视频")
        _exec(runner, build_silent_audio_command(
            ffmpeg, silent_audio, duration_s
        ), "生成静音音轨")

        def attempt(work_dir: Path, current_plan: EncoderPlan, use_gpu: bool) -> RenderResult:
            outputs = [work_dir / f"chunk_{index:03d}.mp4" for index in range(len(chunks))]
            commands = []
            for index, ((start, end), chunk_path) in enumerate(zip(chunks, outputs)):
                builder = gpu_command_builder if use_gpu else None
                if builder is not None:
                    command = builder(
                        ffmpeg=ffmpeg, background=bg_video, ass=ass_path,
                        output=chunk_path, start_frame=start, end_frame=end,
                        fps=rate, encoder_options=current_plan.options,
                    )
                else:
                    command = build_chunk_command(
                        ffmpeg, bg_video, ass_path, chunk_path,
                        start, end, rate, current_plan.options,
                    )
                commands.append(list(command))
            result = render_chunks(
                commands=commands, chunks=chunks, fps=rate,
                is_cancelled=is_cancelled, on_progress=progress, on_stage=stage,
                clock=clock, sleep=sleep, popen=popen,
                hardware=current_plan.hardware,
            )
            if not result.ok:
                return result
            concat_list = work_dir / "concat.txt"
            write_concat_list(concat_list, outputs)
            merged = _exec(
                runner,
                build_concat_command(ffmpeg, concat_list, silent_audio, output_path),
                "合并分段视频",
            )
            return RenderResult(ok=True, frames=result.frames, stderr=str(merged.stderr or ""))

        result = attempt(first_dir, plan, effective_backend == "gpu")
        if effective_backend == "gpu" and not result.ok:
            stage("backend_fallback", "GPU 渲染失败，已使用 libass 重新渲染")
            effective_backend = "ass"
            fallback_dir = make_work_dir("ass")
            result = attempt(fallback_dir, plan, False)

        if not result.ok and plan.hardware and not result.cancelled:
            stage("encoder_fallback", "硬件编码失败或停滞，已切换到 CPU 软编重新渲染")
            cpu_plan = with_quality(
                _plan_for_mode("cpu", video_codec), crf, preset, video_codec, rate
            )
            fallback_dir = make_work_dir("cpu")
            result = attempt(fallback_dir, cpu_plan, False)
            plan = cpu_plan

        if not result.ok:
            if result.cancelled:
                raise TaskCancelled()
            raise RuntimeError(f"字幕分段渲染失败：{result.stderr}")

        stage("done", f"字幕视频导出完成（{plan.label}）")
        payload = {
            "path": str(output_path),
            "encoder": plan.mode,
            "codec": video_codec,
            "backend": effective_backend,
            "frames": int(result.frames),
            "durationMs": int(actual_duration_ms),
            "chunks": len(chunks),
        }
        if not keep_intermediates:
            for path in work_dirs:
                _cleanup_dir(path, False)
        return payload
    except BaseException:
        if not keep_intermediates:
            for path in work_dirs:
                _cleanup_dir(path, False)
        raise


def require_ffmpeg(name: str = "ffmpeg") -> str:
    path = shutil.which(name)
    if not path:
        raise RuntimeError(f"未找到 {name}，请确认 FFmpeg 已安装并加入 PATH")
    return path
