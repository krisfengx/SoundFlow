# -*- coding: utf-8 -*-
"""卡拉 OK 工作台后台：六个步骤共用的 ``karaoke`` worker 命令。

前端通过 Tauri ``start_karaoke_task`` -> ``spawn_worker_background(..., "karaoke")``
启动本命令；所有事件都带 payload.taskId，前端按任务 id 过滤，互不串台。

设计约束
--------
* 只写项目内目录：显式 outDir 若在项目外，自动回退到 ``<repo>/data/outputs``；
* FFmpeg / FFprobe 找不到时返回可展示的中文错误，不伪装成功；
* yt-dlp 优先 ``import yt_dlp``，缺失时给出明确提示；
* 分离必须显式传 model，无模型直接报错，不假成功。
"""
from __future__ import annotations

import hashlib
import json
import os
import platform
import re
import shutil
import subprocess
import sys
import time
from pathlib import Path
from typing import Any

import karaoke_export

from worker_cancel import TaskCancelled, raise_if_cancelled
from worker_protocol import emit, emit_error

PROJECT_ROOT = Path(__file__).resolve().parents[1]
OUTPUT_ROOT = PROJECT_ROOT / "data" / "outputs"
TEMP_ROOT = PROJECT_ROOT / "data" / "temp"


# ---------------------------------------------------------------------------
# 通用工具
# ---------------------------------------------------------------------------

def _safe_output_dir(raw: Any, fallback_name: str = "karaoke") -> Path:
    """把 outDir 限制在项目内；项目外路径一律改写到 data/outputs 下。

    相对路径的两种语义都要保留：
    * ``data/outputs/xxx`` 已经是相对项目根的输出路径，直接解析，别再拼前缀；
    * ``aligned`` / ``subtitles_v2`` 这类裸名字仍落到 ``OUTPUT_ROOT/<name>``。
    """
    text = str(raw or "").strip()
    candidate = Path(text).expanduser() if text else OUTPUT_ROOT / fallback_name
    if not candidate.is_absolute():
        try:
            outputs_relative = OUTPUT_ROOT.relative_to(PROJECT_ROOT)
        except ValueError:
            outputs_relative = Path("data") / "outputs"
        if candidate.parts[:len(outputs_relative.parts)] == outputs_relative.parts:
            candidate = PROJECT_ROOT / candidate
        else:
            candidate = OUTPUT_ROOT / candidate
    candidate = candidate.resolve()
    try:
        candidate.relative_to(PROJECT_ROOT.resolve())
    except ValueError:
        candidate = (OUTPUT_ROOT / fallback_name).resolve()
    candidate.mkdir(parents=True, exist_ok=True)
    return candidate


def _temp_dir() -> Path:
    """临时 lrc/json 落盘位置：优先 data/temp，只读安装时退回 scratch_dir。"""
    try:
        TEMP_ROOT.mkdir(parents=True, exist_ok=True)
        return TEMP_ROOT
    except OSError:
        from _project_paths import scratch_dir

        return scratch_dir()


def _cancel_marker(task_id: str) -> Path:
    safe = re.sub(r"[^A-Za-z0-9_.-]+", "_", task_id) or "task"
    return _temp_dir() / "karaoke-cancel" / f"{safe}.cancel"


def _cancel_requested(task_id: str) -> bool:
    try:
        if _cancel_marker(task_id).exists():
            return True
    except OSError:
        pass
    # worker_cancel 由 worker.main 注入 cancelFile（infer/lyrics 任务也会用）
    try:
        raise_if_cancelled()
    except TaskCancelled:
        return True
    return False


def _check_cancel(task_id: str) -> None:
    raise_if_cancelled()
    if _cancel_marker(task_id).exists():
        raise TaskCancelled()


def _stage(task_id: str, stage: str, message: str) -> None:
    _check_cancel(task_id)
    emit("task_stage", {"stage": stage, "message": message}, task_id=task_id)


def _progress(task_id: str, stage: str, percent: float, message: str) -> None:
    _check_cancel(task_id)
    emit("task_progress", {"stage": stage, "percent": round(float(percent), 1),
                           "message": message}, task_id=task_id)


def _progress_v2(task_id: str, stats: dict[str, Any]) -> None:
    """B 档导出进度：在旧字段上补帧数、帧率、ETA 和当前分段。"""
    _check_cancel(task_id)
    emit("task_progress", {
        "stage": str(stats.get("stage") or "render"),
        "percent": round(float(stats.get("percent") or 0), 1),
        "message": str(stats.get("message") or ""),
        "etaSeconds": stats.get("etaSeconds"),
        "frame": int(stats.get("frame") or 0),
        "fps": round(float(stats.get("fps") or 0), 1),
        "chunk": int(stats.get("chunk") or 1),
        "chunks": int(stats.get("chunks") or 1),
    }, task_id=task_id)


def _done(task_id: str, payload: dict[str, Any]) -> int:
    emit("task_done", payload, task_id=task_id)
    return 0


def _friendly_error(exc: Exception) -> str:
    """把常见依赖/环境异常转成可展示的中文提示，同时保留原始信息。"""
    message = str(exc)
    if isinstance(exc, ModuleNotFoundError):
        module = str(getattr(exc, "name", "") or "").strip()
        hint = {
            "numpy": "数值计算依赖 numpy 未安装，请在应用内「设置 → 运行环境」安装推理依赖",
            "pymss": "插件运行时 pymss 未安装，请在应用内「设置 → 运行环境」安装",
            "torch": "AI 对齐依赖 torch 未安装，请在应用内「设置 → 运行环境」安装",
            "soundfile": "音频解码依赖 soundfile 未安装，请在应用内「设置 → 运行环境」安装",
        }.get(module)
        if hint:
            return f"{hint}（{message}）"
    if isinstance(exc, FileNotFoundError):
        return f"找不到所需文件：{message}"
    if isinstance(exc, PermissionError):
        return f"没有文件访问权限：{message}"
    return message


def _fail(task_id: str, exc: Exception, detail: str | None = None) -> int:
    return emit_error("KARAOKE_FAILED", _friendly_error(exc), detail, task_id=task_id)


_TOOL_DIRS: list[str] = []


def _set_tool_paths(payload: dict[str, Any], task_id: str) -> int:
    """设置页下发的 FFmpeg 目录；仅接受项目内或绝对路径，找不到立即报错。"""
    raw = str(payload.get("ffmpegDir") or "").strip()
    if raw:
        candidate = Path(raw).expanduser()
        if not candidate.is_absolute():
            candidate = (PROJECT_ROOT / candidate).resolve()
        if not candidate.is_dir():
            return _fail(task_id, ValueError(f"FFmpeg 目录不存在：{candidate}"))
        if candidate in _TOOL_DIRS:
            _TOOL_DIRS.remove(candidate)
        _TOOL_DIRS.insert(0, str(candidate))
    return _done(task_id, {"ffmpegDirs": list(_TOOL_DIRS)})


def _require_tool(name: str) -> str:
    suffixes = (".exe", ".bat", ".cmd", "") if os.name == "nt" else ("",)
    for directory in list(_TOOL_DIRS) + [os.environ.get("SOUNDFLOW_FFMPEG_DIR", "")]:
        if not directory:
            continue
        for suffix in suffixes:
            candidate = Path(directory) / f"{name}{suffix}"
            if candidate.is_file():
                return str(candidate)
    path = shutil.which(name)
    if not path:
        raise RuntimeError(f"未找到 {name}，请确认 FFmpeg 已安装并加入 PATH，或在设置里指定 FFmpeg 目录")
    return path


def _export_output_path(out_dir: Path, payload: dict[str, Any], default_name: str) -> Path:
    """导出文件名：界面传 fileName 时用它（自动补 .mp4 并去重），否则沿用默认名。"""
    raw = str(payload.get("fileName") or "").strip()
    if not raw:
        return out_dir / default_name
    stem = re.sub(r'[\\/:*?"<>|\r\n]+', "_", raw).strip()
    if stem.lower().endswith(".mp4"):
        stem = stem[:-4]
    stem = stem or default_name[:-4]
    candidate = out_dir / f"{stem}.mp4"
    index = 2
    while candidate.exists():
        candidate = out_dir / f"{stem}_{index}.mp4"
        index += 1
    return candidate


def _safe_filename(name: Any, default: str) -> str:
    value = re.sub(r'[\\/:*?"<>|\r\n]+', "_", str(name or "")).strip()
    return value or default


def _load_ytdlp() -> Any:
    import importlib

    try:
        return importlib.import_module("yt_dlp")
    except ImportError as exc:
        # 弹窗里刚装完 yt-dlp 时，当前进程的 import 缓存可能还没刷新。
        importlib.invalidate_caches()
        try:
            return importlib.import_module("yt_dlp")
        except ImportError as retry_exc:
            raise RuntimeError(
                "未安装 yt-dlp，无法解析或下载在线视频；请点击下载设置里的「更新 yt-dlp」安装"
            ) from retry_exc


def _run(cmd: list[str], *, timeout: float | None = 300) -> subprocess.CompletedProcess:
    return subprocess.run(
        cmd, capture_output=True, text=True, encoding="utf-8", errors="replace",
        timeout=timeout, check=False,
    )


# ---------------------------------------------------------------------------
# 1-3. 视频下载
# ---------------------------------------------------------------------------

def _format_entry(fmt: dict[str, Any]) -> dict[str, Any]:
    height = fmt.get("height")
    fps = fmt.get("fps")
    vcodec = str(fmt.get("vcodec") or "none")
    acodec = str(fmt.get("acodec") or "none")
    ext = str(fmt.get("ext") or "")
    size = fmt.get("filesize") or fmt.get("filesize_approx") or 0
    label_bits = []
    if height:
        label_bits.append(f"{height}p")
    if fps:
        label_bits.append(f"{fps:g}fps" if isinstance(fps, (int, float)) else f"{fps}fps")
    if vcodec != "none":
        label_bits.append("视频")
    if acodec != "none":
        label_bits.append("音频")
    label = " / ".join(label_bits) or str(fmt.get("format_id") or ext or "默认")
    return {
        "key": str(fmt.get("format_id") or ""),
        "label": label,
        "ext": ext,
        "height": int(height) if height else 0,
        "fps": float(fps) if isinstance(fps, (int, float)) else 0,
        "vcodec": vcodec,
        "acodec": acodec,
        "size": int(size) if isinstance(size, (int, float)) else 0,
    }


def _parse_result(url: str, info: dict[str, Any]) -> dict[str, Any]:
    width = info.get("width") or 0
    height = info.get("height") or 0
    resolution = str(info.get("resolution") or "").strip()
    if not resolution and width and height:
        resolution = f"{width}x{height}"
    size = info.get("filesize") or info.get("filesize_approx") or 0
    formats = [_format_entry(f) for f in (info.get("formats") or [])
               if isinstance(f, dict) and (f.get("vcodec") != "none" or f.get("acodec") != "none")]
    return {
        "url": url,
        "title": str(info.get("title") or url),
        "source": str(info.get("extractor_key") or info.get("extractor") or ""),
        "duration": int(info.get("duration") or 0),
        "resolution": resolution,
        "size": int(size) if isinstance(size, (int, float)) else 0,
        "formats": formats,
        # 旧版工作台把 formats 当字符串数组用，额外给一份 format id 列表
        "formatKeys": [item["key"] for item in formats if item["key"]],
    }


def _download_parse(payload: dict[str, Any], task_id: str) -> int:
    urls = payload.get("urls") or []
    if isinstance(urls, str):
        urls = [urls]
    urls = [str(u).strip() for u in urls if str(u or "").strip()]
    if not urls:
        raise ValueError("缺少视频链接（urls）")
    yt_dlp = _load_ytdlp()
    results: list[dict[str, Any]] = []
    total = len(urls)
    for index, url in enumerate(urls, start=1):
        _stage(task_id, "parse", f"解析视频信息 {index}/{total}")
        _progress(task_id, "parse", (index - 1) * 100 / total, url)
        opts = {
            "quiet": True, "no_warnings": True, "skip_download": True,
            "noplaylist": True, "socket_timeout": 20,
        }
        _cookiefile = _download_cookiefile(url)
        if _cookiefile:
            opts["cookiefile"] = _cookiefile
        with yt_dlp.YoutubeDL(opts) as ydl:
            info = ydl.extract_info(url, download=False)
        if not isinstance(info, dict):
            raise RuntimeError(f"无法解析视频信息：{url}")
        results.append(_parse_result(url, info))
        _check_cancel(task_id)
    _progress(task_id, "parse", 100, "解析完成")
    return _done(task_id, {"results": results})


def _download_cancel(payload: dict[str, Any], task_id: str) -> int:
    target = str(payload.get("targetTaskId") or payload.get("cancelTaskId") or task_id).strip()
    marker = _cancel_marker(target)
    marker.parent.mkdir(parents=True, exist_ok=True)
    marker.touch()
    return _done(task_id, {"taskId": target, "cancelled": True})


def _download_start(payload: dict[str, Any], task_id: str) -> int:
    url = str(payload.get("url") or "").strip()
    if not url:
        raise ValueError("缺少视频链接（url）")
    out_dir = _safe_output_dir(payload.get("outDir"), "downloads")
    yt_dlp = _load_ytdlp()
    name = _safe_filename(payload.get("fileName"), "")
    template = name if "%(ext)s" in name else (name + ".%(ext)s" if name else "%(title)s.%(ext)s")
    outtmpl = str(out_dir / template)

    def hook(status: dict[str, Any]) -> None:
        _check_cancel(task_id)
        if status.get("status") != "downloading":
            return
        percent = str(status.get("_percent_str") or "").strip().rstrip("%")
        try:
            value = float(percent)
        except (TypeError, ValueError):
            done, total = status.get("downloaded_bytes") or 0, status.get("total_bytes") or 0
            value = (float(done) / float(total) * 100) if total else 0.0
        _progress(task_id, "downloading", min(value, 100.0), "正在下载视频")

    requested_format = payload.get("format") or "bestvideo+bestaudio/best"
    if isinstance(requested_format, dict):
        requested_format = requested_format.get("key") or requested_format.get("id") or "best"
    elif isinstance(requested_format, (list, tuple)) and requested_format:
        requested_format = requested_format[0]

    auto_merge = payload.get("autoMerge")
    auto_merge = auto_merge if isinstance(auto_merge, bool) else True
    write_thumbnail = bool(payload.get("downloadCover"))
    format_text = str(requested_format)
    if not auto_merge:
        # 关闭合并时只取单一格式，避免 yt-dlp 仍然拼出多文件并尝试 merge。
        format_text = format_text.rsplit("/", 1)[-1]
        if "+" in format_text:
            format_text = format_text.split("+", 1)[0]

    # 下载设置（界面「下载设置」弹窗）：超时 / 重试 / 并发，全部夹到安全区间。
    def _int_setting(key: str, default: int, low: int, high: int) -> int:
        try:
            value = int(payload.get(key))
        except (TypeError, ValueError):
            return default
        return max(low, min(high, value))

    timeout_sec = _int_setting("timeoutSec", 20, 1, 120)
    retries = _int_setting("retries", 10, 1, 20)
    concurrency = _int_setting("concurrency", 3, 1, 8)

    _stage(task_id, "downloading", "开始下载视频")
    opts = {
        "format": format_text,
        "outtmpl": outtmpl, "noplaylist": True, "quiet": True, "no_warnings": True,
        "socket_timeout": timeout_sec, "progress_hooks": [hook],
        "writethumbnail": write_thumbnail,
        "retries": retries, "fragment_retries": retries,
        "concurrent_fragment_downloads": concurrency,
    }
    _cookiefile = _download_cookiefile(url)
    if _cookiefile:
        opts["cookiefile"] = _cookiefile
    if auto_merge:
        opts["merge_output_format"] = "mp4"
    elif format_text != str(requested_format):
        _stage(task_id, "downloading", "已关闭自动合并，仅下载单一格式")

    # aria2c 多连接：只对 B 站启用（参考项目同口径，YouTube 自带分片更快），
    # 找不到或启动失败时自动回退 yt-dlp 内置分块下载。
    use_aria2c = payload.get("useAria2c")
    use_aria2c = True if use_aria2c is None else bool(use_aria2c)
    aria2c = ""
    if use_aria2c and "bilibili" in url.lower():
        try:
            import karaoke_download_tools as tools
            aria2c = tools.find_aria2c([d for d in _TOOL_DIRS if d])
        except ImportError:
            aria2c = ""
    info: dict[str, Any] = {}
    last_ydl: dict[str, Any] = {}

    def extract(download_opts: dict[str, Any]) -> dict[str, Any]:
        with yt_dlp.YoutubeDL(download_opts) as ydl:
            last_ydl["instance"] = ydl
            return ydl.extract_info(url, download=True) or {}

    if aria2c:
        import karaoke_download_tools as tools  # aria2c 非空时该模块必然可导入
        _stage(task_id, "downloading", "使用 aria2c 多连接下载")
        boosted = dict(opts)
        boosted["external_downloader"] = {"default": aria2c}
        boosted["external_downloader_args"] = {
            "aria2c": tools.build_aria2c_args(
                timeout_sec=timeout_sec, retries=retries, connections=concurrency * 4,
            )
        }
        try:
            info = extract(boosted)
        except Exception as exc:  # noqa: BLE001  失败后必须回退，不把 aria2c 问题暴露成硬失败
            karaoke_fail = str(exc)
            _stage(task_id, "downloading", f"aria2c 下载失败，回退内置分块下载：{karaoke_fail[:160]}")
            fallback = dict(opts)
            fallback["http_chunk_size"] = 10485760
            info = extract(fallback)
    else:
        if use_aria2c and "bilibili" in url.lower() and not auto_merge:
            # 单格式时给内置分块，抗断流口径与参考项目一致。
            opts["http_chunk_size"] = 10485760
        info = extract(opts)
    _check_cancel(task_id)
    requested = (info or {}).get("requested_downloads") or (info or {}).get("_requested_downloads") or []
    path_value = ""
    if requested and isinstance(requested[0], dict):
        path_value = str(requested[0].get("filepath") or "")
    if not path_value:
        try:
            path_value = str(last_ydl["instance"].prepare_filename(info)) if last_ydl else ""
        except Exception:
            path_value = ""
    candidate = Path(path_value) if path_value else None
    if candidate is None or not candidate.exists():
        matches = sorted(out_dir.glob("*.mp4"), key=lambda p: p.stat().st_mtime, reverse=True)
        if not matches:
            raise RuntimeError("下载已完成但未找到输出文件")
        candidate = matches[0]
    thumbnail = ""
    if write_thumbnail:
        for extension in ("jpg", "jpeg", "png", "webp"):
            matches = sorted(out_dir.glob(f"{candidate.stem}.{extension}"),
                             key=lambda p: p.stat().st_mtime, reverse=True)
            if matches:
                thumbnail = str(matches[0])
                break
        if not thumbnail:
            for extension in ("jpg", "jpeg", "png", "webp"):
                matches = sorted(out_dir.glob(f"*.{extension}"),
                                 key=lambda p: p.stat().st_mtime, reverse=True)
                if matches:
                    thumbnail = str(matches[0])
                    break
    _progress(task_id, "downloading", 100, "下载完成")
    return _done(task_id, {
        "path": str(candidate), "name": candidate.name, "thumbnail": thumbnail,
    })


def _active_runtime_backend() -> str:
    """从 Worker 继承的 active-runtime.json 读出当前激活后端（cpu/cuda/rocm/mlx）。"""
    file = str(os.environ.get("SOUNDFLOW_ACTIVE_RUNTIME_FILE") or "").strip()
    if not file:
        return ""
    try:
        with open(file, "r", encoding="utf-8") as handle:
            data = json.load(handle)
        return str(data.get("backend") or "").strip().lower()
    except (OSError, ValueError):
        return ""


def _download_tools_probe(payload: dict[str, Any], task_id: str) -> int:
    """探测 aria2c 与 yt-dlp 版本，供下载页显示一键更新按钮和加速状态。"""
    import karaoke_download_tools as tools

    aria2c = tools.find_aria2c([d for d in _TOOL_DIRS if d])
    # 明确告诉前端：检测/更新的是当前 Worker 解释器环境，不是系统 PATH 里的 Python。
    return _done(task_id, {
        "aria2c": aria2c,
        "aria2cAvailable": bool(aria2c),
        "ytdlpVersion": tools.ytdlp_version(),
        "pythonPath": sys.executable,
        "pythonVersion": platform.python_version(),
        "runtimeBackend": _active_runtime_backend(),
    })


def _download_tools_install_aria2(payload: dict[str, Any], task_id: str) -> int:
    """一键下载 aria2c：固定官方版本 + SHA-256 校验，装到可写 tools/aria2。"""
    import karaoke_download_tools as tools

    _stage(task_id, "install", "正在下载 aria2c…")
    path, output = tools.install_aria2c(
        progress=lambda message: _progress(task_id, "install", 50, message),
    )
    _progress(task_id, "install", 100, "aria2c 已就绪")
    return _done(task_id, {"path": path, "output": output})


def _download_tools_update(payload: dict[str, Any], task_id: str) -> int:
    """一键更新 yt-dlp：走当前 Worker 解释器，成功后回报新版本。"""
    import karaoke_download_tools as tools

    _stage(task_id, "update", "正在更新 yt-dlp…")
    version, output = tools.update_ytdlp()
    _progress(task_id, "update", 100, "yt-dlp 已更新")
    return _done(task_id, {"version": version, "output": output})


def _proxy_detect(payload: dict[str, Any], task_id: str) -> int:
    """代理自动探测：系统代理 -> 本地常见端口扫描，返回可直接使用的 URL。"""
    import karaoke_download_tools as tools

    mode = str(payload.get("mode") or "auto").strip().lower()
    manual = str(payload.get("proxyUrl") or "").strip()
    info = tools.resolve_proxy(mode, manual)
    if not info or not info.valid:
        return _done(task_id, {
            "mode": mode, "detected": False, "source": "",
            "url": "", "message": "未探测到可用代理，将使用直连",
        })
    return _done(task_id, {
        "mode": mode, "detected": True, "source": info.source,
        "url": info.url, "message": f"已探测到代理（{info.source}）：{info.url}",
    })


def _update_sources_probe(payload: dict[str, Any], task_id: str) -> int:
    """更新源优先级探测：按 UI 保存的顺序回显，供更新逻辑读取。"""
    import karaoke_download_tools as tools  # noqa: F401  保持导入一致性

    raw = payload.get("sources") or []
    sources = [str(s).strip().lower() for s in raw if str(s or "").strip()]
    known = {"github", "ghproxy-1", "ghproxy-2", "ghproxy-3", "modelscope"}
    ordered = [s for s in sources if s in known]
    ordered += [s for s in ("github", "ghproxy-1", "ghproxy-2", "ghproxy-3", "modelscope") if s not in ordered]
    return _done(task_id, {"sources": ordered, "primary": ordered[0] if ordered else "github"})


# ---------------------------------------------------------------------------
# 4-5. 音视频对齐
# ---------------------------------------------------------------------------

def _waveform_simple_wav_peaks(path: str | Path, resolution: int) -> tuple[list[float], float]:
    """不依赖 numpy/soundfile 的真实峰值回退：直接读解码后的 PCM WAV。"""
    import array
    import wave

    with wave.open(str(path), "rb") as handle:
        frames = int(handle.getnframes())
        rate = int(handle.getframerate() or 16000)
        channels = max(1, int(handle.getnchannels()))
        width = int(handle.getsampwidth())
        raw = handle.readframes(frames)
    if width == 2:
        values = array.array("h")
        values.frombytes(raw[:len(raw) - len(raw) % 2])
        scale = 32768.0
    elif width == 4:
        values = array.array("i")
        values.frombytes(raw[:len(raw) - len(raw) % 4])
        scale = 2147483648.0
    else:
        raise RuntimeError(f"不支持的 PCM 位宽：{width * 8}bit")
    if sys.byteorder == "big":
        values.byteswap()
    buckets = max(1, min(max(80, resolution), max(1, frames)))
    span = max(1, (len(values) + buckets - 1) // buckets)
    peaks: list[float] = []
    for start in range(0, len(values), span):
        chunk = values[start:start + span]
        peak = max((abs(int(value)) for value in chunk), default=0)
        peaks.append(round(min(1.0, peak / scale), 5))
    return peaks[:buckets], frames / rate * 1000.0


def _decode_align_wav(ffmpeg: str, source: str, target: Path) -> None:
    """把任意媒体的音轨解码成项目临时目录内的 16k 单声道 WAV。"""
    proc = _run([
        ffmpeg, "-y", "-nostdin", "-v", "error", "-i", source,
        "-map", "0:a:0", "-vn", "-ac", "1", "-ar", "16000",
        "-c:a", "pcm_s16le", str(target),
    ], timeout=300)
    if proc.returncode != 0 or not target.exists():
        detail = "\n".join(proc.stderr.splitlines()[-8:])
        raise RuntimeError(f"无法解码音频以生成波形：{source}\n{detail}")


def _waveform_peaks(payload: dict[str, Any], task_id: str) -> int:
    """真实波形峰值：解码两路音轨后透传 worker_audio.waveform_peaks。"""
    import worker_audio

    video = str(payload.get("video") or "").strip()
    audio = str(payload.get("audio") or "").strip()
    if not video or not audio:
        raise ValueError("缺少 video 或 audio 参数")
    for path in (video, audio):
        if not Path(path).exists():
            raise FileNotFoundError(f"文件不存在：{path}")
    ffmpeg = _require_tool("ffmpeg")
    temp_root = _temp_dir() / "karaoke_waveform" / re.sub(r"[^A-Za-z0-9_.-]+", "_", task_id)
    temp_root.mkdir(parents=True, exist_ok=True)
    # 每秒 80 个峰值（参考软件口径）：4 分钟歌曲约 19040 点，
    # 上限放宽到 120000 以覆盖约 25 分钟素材，避免被旧 12000 上限截断成色块。
    resolution = max(80, min(120000, int(payload.get("resolution") or 4000)))
    result: dict[str, Any] = {"results": []}
    for role, source in (("video", video), ("audio", audio)):
        _stage(task_id, "waveform", f"生成{role == 'video' and '视频' or '音频'}波形")
        wav_path = temp_root / f"{role}.wav"
        _decode_align_wav(ffmpeg, source, wav_path)
        captured: dict[str, Any] = {}
        errors: list[str] = []
        original_emit = worker_audio.emit
        original_error = worker_audio.emit_error

        def capture(event_type: str, event_payload: dict[str, Any] | None = None, **kwargs: Any) -> Any:
            if event_type == "waveform_peaks":
                captured.update(event_payload or {})
                return None
            return original_emit(event_type, event_payload, **kwargs)

        def capture_error(code: str, message: str, detail: str | None = None, **kwargs: Any) -> int:
            errors.append(str(message))
            return 1

        worker_audio.emit = capture
        worker_audio.emit_error = capture_error
        try:
            worker_audio.cmd_waveform_peaks({
                "path": str(wav_path), "resolution": resolution,
                "cacheDir": str(temp_root / "cache"),
            })
        except Exception as exc:  # 依赖缺失时继续走纯 Python 回退
            errors.append(str(exc))
        finally:
            worker_audio.emit = original_emit
            worker_audio.emit_error = original_error
        peaks = captured.get("peaks")
        if not isinstance(peaks, list) or not peaks:
            peaks, duration_ms = _waveform_simple_wav_peaks(wav_path, resolution)
            source_name = "fallback"
        else:
            duration_ms = float(captured.get("duration") or 0) * 1000.0
            source_name = "worker"
        normalized = [max(0.0, min(1.0, float(value))) for value in peaks]
        result[f"{role}Peaks"] = normalized
        result[f"{role}DurationMs"] = int(round(duration_ms))
        result["results"].append({
            "role": role, "peaks": normalized,
            "durationMs": int(round(duration_ms)), "source": source_name,
        })
        _check_cancel(task_id)
    _progress(task_id, "waveform", 100, "波形生成完成")
    return _done(task_id, result)


def _waveform_audio(payload: dict[str, Any], task_id: str) -> int:
    """单路音频波形峰值：打轴页只有一条音轨，不需要视频侧。

    返回结构与 ``waveform_peaks`` 对齐（peaks / durationMs / results），
    前端因此可以复用同一套解码逻辑。
    """
    import worker_audio

    path = str(payload.get("audio") or payload.get("input") or "").strip()
    if not path:
        raise ValueError("缺少 audio（需要生成波形的音频路径）")
    if not Path(path).exists():
        raise FileNotFoundError(f"文件不存在：{path}")
    ffmpeg = _require_tool("ffmpeg")
    temp_root = _temp_dir() / "karaoke_waveform" / re.sub(r"[^A-Za-z0-9_.-]+", "_", task_id)
    temp_root.mkdir(parents=True, exist_ok=True)
    # 合成时间轴需要放大后仍然细：按上游每秒 80 个峰值的口径放宽上限。
    resolution = max(80, min(120000, int(payload.get("resolution") or 1200)))
    _stage(task_id, "waveform", "生成音频波形")
    _progress(task_id, "waveform", 5, "解码音轨")
    wav_path = temp_root / "audio.wav"
    _decode_align_wav(ffmpeg, path, wav_path)
    _check_cancel(task_id)
    captured: dict[str, Any] = {}
    errors: list[str] = []
    original_emit = worker_audio.emit
    original_error = worker_audio.emit_error

    def capture(event_type: str, event_payload: dict[str, Any] | None = None, **kwargs: Any) -> Any:
        if event_type == "waveform_peaks":
            captured.update(event_payload or {})
            return None
        return original_emit(event_type, event_payload, **kwargs)

    def capture_error(code: str, message: str, detail: str | None = None, **kwargs: Any) -> int:
        errors.append(str(message))
        return 1

    worker_audio.emit = capture
    worker_audio.emit_error = capture_error
    try:
        worker_audio.cmd_waveform_peaks({
            "path": str(wav_path), "resolution": resolution,
            "cacheDir": str(temp_root / "cache"),
        })
    except Exception as exc:  # 依赖缺失时继续走纯 Python 回退
        errors.append(str(exc))
    finally:
        worker_audio.emit = original_emit
        worker_audio.emit_error = original_error
    peaks = captured.get("peaks")
    if not isinstance(peaks, list) or not peaks:
        peaks, duration_ms = _waveform_simple_wav_peaks(wav_path, resolution)
        source_name = "fallback"
    else:
        duration_ms = float(captured.get("duration") or 0) * 1000.0
        source_name = "worker"
    normalized = [max(0.0, min(1.0, float(value))) for value in peaks]
    _progress(task_id, "waveform", 100, "波形生成完成")
    return _done(task_id, {
        "audioPeaks": normalized,
        "audioDurationMs": int(round(duration_ms)),
        "peaks": normalized,
        "durationMs": int(round(duration_ms)),
        "source": source_name,
        "results": [{
            "role": "audio", "peaks": normalized,
            "durationMs": int(round(duration_ms)), "source": source_name,
        }],
    })


def _align_auto(payload: dict[str, Any], task_id: str) -> int:
    from lyrics import audio_alignment

    video = str(payload.get("video") or "").strip()
    audio = str(payload.get("audio") or "").strip()
    if not video or not audio:
        raise ValueError("缺少 video 或 audio 参数")
    for path in (video, audio):
        if not Path(path).exists():
            raise FileNotFoundError(f"文件不存在：{path}")
    ffmpeg = _require_tool("ffmpeg")
    try:
        search_ms = max(0, min(60000, int(payload.get("searchMs") or 6000)))
    except (TypeError, ValueError):
        search_ms = 6000
    try:
        start_ms = max(0, int(payload.get("startMs") or 0))
    except (TypeError, ValueError):
        start_ms = 0
    result = audio_alignment.align_offset_ms(
        video, audio, ffmpeg, search_ms=search_ms, start_ms=start_ms,
        on_stage=lambda stage, message: _stage(task_id, stage, message),
    )
    _check_cancel(task_id)
    _progress(task_id, "align", 100, "自动对齐完成")
    return _done(task_id, {
        **result, "videoPath": video, "audioPath": audio, "results": [result],
    })

def _probe_duration_ms(path: str | Path, ffprobe: str) -> int:
    proc = _run([
        ffprobe, "-v", "error", "-show_entries", "format=duration",
        "-of", "default=noprint_wrappers=1:nokey=1", str(path),
    ], timeout=60)
    if proc.returncode != 0:
        detail = "\n".join(proc.stderr.splitlines()[-6:])
        raise RuntimeError(f"无法探测时长：{path}\n{detail}")
    try:
        return int(round(float(proc.stdout.strip().splitlines()[0]) * 1000))
    except (IndexError, TypeError, ValueError) as exc:
        raise RuntimeError(f"无法读取媒体时长：{path}") from exc


def _align_probe(payload: dict[str, Any], task_id: str) -> int:
    video = str(payload.get("video") or "").strip()
    audio = str(payload.get("audio") or "").strip()
    if not video or not audio:
        raise ValueError("缺少 video 或 audio 参数")
    for path in (video, audio):
        if not Path(path).exists():
            raise FileNotFoundError(f"文件不存在：{path}")
    ffprobe = _require_tool("ffprobe")
    _stage(task_id, "probe", "探测音视频时长")
    video_ms = _probe_duration_ms(video, ffprobe)
    audio_ms = _probe_duration_ms(audio, ffprobe)
    # 不再返回伪造的置信度：用同一套互相关逻辑给出真实偏移与置信度。
    from lyrics import audio_alignment

    ffmpeg = _require_tool("ffmpeg")
    offset = audio_alignment.align_offset_ms(
        video, audio, ffmpeg,
        on_stage=lambda stage, message: _stage(task_id, stage, message),
    )
    result = {
        "videoDurationMs": video_ms, "audioDurationMs": audio_ms,
        "videoPath": video, "audioPath": audio, **offset,
    }
    return _done(task_id, {**result, "results": [result]})


_ALIGN_AUDIO_TARGETS = {"vocals", "audio", "original"}


def _is_audio_target(align_target: Any) -> bool:
    """对齐原唱音源（导出 WAV）；其余值都按对齐字幕视频处理。"""
    return str(align_target or "subtitle").strip().lower() in _ALIGN_AUDIO_TARGETS


def _align_shift(offset_ms: int, align_target: str) -> tuple[int, str]:
    """偏移量是「被移动的那条轨道自身的位移」。

    与参考软件（Lin-K Lyrics）一致：对齐字幕视频时移动视频轨，对齐原唱音源时移动音源轨。
    返回 (位移毫秒, 轨道名)，轨道名只可能是 video / audio。
    """
    shift = int(offset_ms or 0)
    return (shift, "audio") if _is_audio_target(align_target) else (shift, "video")


def _resolve_align_encoder(
    ffmpeg: str, encoder: Any, task_id: str, runner: Any = None
) -> tuple[str, list[str], str]:
    """把界面的 software/hardware 映射为真实 ffmpeg 编码器；硬编不可用回退 libx264。"""
    value = str(encoder or "software").strip().lower()
    if value in {"", "software", "cpu", "libx264", "x264"}:
        return "libx264", ["-c:v", "libx264", "-preset", "veryfast", "-crf", "20"], "cpu"
    if value in {"hardware", "gpu", "auto"}:
        mode = _gpu_select_encoder(ffmpeg, "auto", "h264", task_id, runner)
        if mode == "cpu" and _gpu_available_encoders(ffmpeg, runner) is not None:
            _stage(task_id, "encoder_fallback", "未检测到可用硬件编码器，已回退 libx264 CPU 软编")
        return (_GPU_ENCODER_NAMES["h264"][mode],
                _gpu_encoder_options(mode, "h264", 20, "veryfast", 30), mode)
    mode = _gpu_normalize_mode(value)
    if mode in _GPU_HARDWARE_MODES:
        available = _gpu_available_encoders(ffmpeg, runner)
        name = _GPU_ENCODER_NAMES["h264"][mode]
        if available is None or name not in available:
            _stage(task_id, "encoder_fallback",
                   f"{_GPU_ENCODER_LABELS[mode]}不可用，已回退 libx264 CPU 软编")
            mode = "cpu"
        return (_GPU_ENCODER_NAMES["h264"][mode],
                _gpu_encoder_options(mode, "h264", 20, "veryfast", 30), mode)
    return value, ["-c:v", value, "-preset", "veryfast", "-crf", "20"], "custom"


def _probe_has_audio(path: str | Path, ffprobe: str) -> bool:
    proc = _run([
        ffprobe, "-v", "error", "-select_streams", "a:0",
        "-show_entries", "stream=index", "-of", "csv=p=0", str(path),
    ], timeout=60)
    return proc.returncode == 0 and bool(str(proc.stdout or "").strip())


def _build_align_command(
    video: str | Path,
    audio: str | Path,
    output: str | Path,
    offset_ms: int,
    lead_fill: bool,
    tail_mode: str,
    encoder: str,
    ffmpeg: str,
    video_ms: int = 0,
    audio_ms: int = 0,
    lead_mode: str = "",
    *,
    reencode: bool = True,
    keep_audio: bool = False,
    cut_point_ms: int = 0,
    align_target: str = "subtitle",
    encoder_options: list[str] | None = None,
) -> list[str]:
    """构造对齐合成命令。

    offset_ms 是目标轨道的位移：对齐字幕视频时移动视频轨，对齐原唱音源时移动音源轨。
    视频轨延后 → 片头补画面；视频轨提前 → 裁掉多余片头；音源轨延后 → 补静音；
    音源轨提前 → 裁掉音源开头。
    """
    shift, track = _align_shift(int(offset_ms or 0), align_target)
    video_shift = shift if track == "video" else 0
    audio_shift = shift if track == "audio" else 0
    mode = str(tail_mode or "trim").strip().lower()
    if not reencode:
        # 视频流拷模式：用 -itsoffset 移动时间戳，不做任何滤镜。
        cmd: list[str] = [ffmpeg, "-y"]
        if video_shift:
            cmd += ["-itsoffset", f"{video_shift / 1000.0:g}", "-i", str(video), "-i", str(audio)]
        elif audio_shift:
            cmd += ["-i", str(video), "-itsoffset", f"{audio_shift / 1000.0:g}", "-i", str(audio)]
        else:
            cmd += ["-i", str(video), "-i", str(audio)]
        cmd += ["-map", "0:v:0"]
        if keep_audio:
            cmd += ["-map", "0:a:0?"]
        cmd += ["-map", "1:a:0", "-c:v", "copy"]
        if keep_audio:
            cmd += ["-c:a:0", "copy", "-c:a:1", "aac", "-b:a", "192k"]
        else:
            cmd += ["-c:a", "aac", "-b:a", "192k"]
        if shift < 0:
            cmd += ["-avoid_negative_ts", "make_zero"]
        if cut_point_ms and cut_point_ms > 0:
            cmd += ["-t", f"{int(cut_point_ms) / 1000.0:g}"]
        elif mode in {"trim", "cut", "none", ""}:
            cmd.append("-shortest")
        cmd += ["-movflags", "+faststart", str(output)]
        return cmd

    vf: list[str] = []
    af: list[str] = []
    if video_shift > 0:
        lead = video_shift / 1000.0
        mode_lead = str(lead_mode or "").strip().lower()
        if mode_lead == "white":
            vf.append(f"tpad=start_duration={lead:g}:start_mode=add:color=white")
        elif mode_lead == "freeze":
            vf.append(f"tpad=start_duration={lead:g}:start_mode=clone")
        else:
            vf.append(f"tpad=start_duration={lead:g}:start_mode=add:color=black")
    elif video_shift < 0:
        vf.append(f"trim=start={abs(video_shift) / 1000.0:g},setpts=PTS-STARTPTS")
    if audio_shift > 0:
        af.append(f"adelay={audio_shift}|{audio_shift}")
    elif audio_shift < 0:
        af.append(f"atrim=start={abs(audio_shift) / 1000.0:g},asetpts=PTS-STARTPTS")
    vf.append("setpts=PTS-STARTPTS")
    af.append("asetpts=PTS-STARTPTS")

    tail_seconds = 0.0
    if video_ms and audio_ms:
        video_end = video_ms + video_shift
        audio_end = audio_ms + audio_shift
        tail_seconds = max(0.0, audio_end - video_end) / 1000.0
    if mode in {"freeze", "hold", "clone", "audio-end"} and tail_seconds > 0:
        vf.append(f"tpad=stop_duration={tail_seconds:g}:stop_mode=clone")
    elif mode in {"black", "pad", "add"} and tail_seconds > 0:
        vf.append(f"tpad=stop_duration={tail_seconds:g}:stop_mode=add:color=black")
    if mode in {"silent", "apad"}:
        af.append("apad")

    filter_complex = f"[0:v]{','.join(vf)}[v];[1:a]{','.join(af)}[a]"
    cmd = [
        ffmpeg, "-y", "-i", str(video), "-i", str(audio),
        "-filter_complex", filter_complex, "-map", "[v]", "-map", "[a]",
    ]
    if keep_audio:
        filter_complex += ";[0:a:0]asetpts=PTS-STARTPTS[va]"
        cmd[cmd.index("-filter_complex") + 1] = filter_complex
        cmd += ["-map", "[va]"]
    cmd += list(encoder_options or ["-c:v", str(encoder or "libx264"),
                                    "-preset", "veryfast", "-crf", "20"])
    cmd += ["-c:a", "aac", "-b:a", "192k"]
    if keep_audio:
        cmd += ["-c:a:1", "aac", "-b:a", "160k"]
    if cut_point_ms and cut_point_ms > 0:
        cmd += ["-t", f"{int(cut_point_ms) / 1000.0:g}"]
    elif mode in {"trim", "cut", "none", ""}:
        cmd.append("-shortest")
    cmd += ["-movflags", "+faststart", str(output)]
    return cmd


def _build_aligned_name(
    video_name: str,
    audio_name: str,
    template: Any,
    out_dir: Path,
    *,
    extension: str = "mp4",
    default_template: str = "{video_name}_aligned",
) -> str:
    """对齐导出命名模板：{video_name}/{audio_name} 占位 + 非法字符 + 防重名。"""
    raw = str(template or "").strip() or default_template
    rendered = raw.replace("{video_name}", video_name or "video").replace("{audio_name}", audio_name or "audio")
    base = re.sub(r'[\\/:*?"<>|\r\n]+', "_", rendered).strip().strip(".") or "aligned"
    ext = extension.lstrip(".")
    candidate = out_dir / f"{base}.{ext}"
    index = 2
    while candidate.exists():
        candidate = out_dir / f"{base}_{index}.{ext}"
        index += 1
    return candidate.name


def _build_align_audio_command(
    audio: str | Path,
    output: str | Path,
    offset_ms: int,
    ffmpeg: str,
) -> list[str]:
    """对齐原唱音源：只处理音源本身，导出 PCM WAV。

    offset>0 在前面补静音（音源延后），offset<0 裁掉开头（音源提前），0 仅转封装。
    """
    shift = int(offset_ms or 0)
    filters: list[str] = []
    if shift > 0:
        filters.append(f"adelay={shift}|{shift}")
    elif shift < 0:
        filters.append(f"atrim=start={abs(shift) / 1000.0:g}")
        filters.append("asetpts=PTS-STARTPTS")
    cmd: list[str] = [ffmpeg, "-y", "-i", str(audio), "-vn"]
    if filters:
        cmd += ["-af", ",".join(filters)]
    cmd += ["-c:a", "pcm_s16le", str(output)]
    return cmd


def _align_export_audio(
    payload: dict[str, Any],
    task_id: str,
    video: str,
    audio: str,
    out_dir: Path,
    ffmpeg: str,
    ffprobe: str,
) -> int:
    """对齐原唱音源：输出 {audio_name}_aligned.wav。"""
    if not _probe_has_audio(audio, ffprobe):
        raise RuntimeError("原唱音源里没有检测到音频流")
    output = out_dir / _build_aligned_name(
        Path(video).stem if video else "", Path(audio).stem,
        payload.get("nameTemplate"), out_dir,
        extension="wav", default_template="{audio_name}_aligned",
    )
    offset_ms = int(payload.get("offsetMs") or 0)
    _stage(task_id, "align", "对齐原唱音源")
    if offset_ms < 0:
        _stage(task_id, "align", f"裁掉音源开头 {abs(offset_ms) / 1000.0:.3f}s")
    elif offset_ms > 0:
        _stage(task_id, "align", f"音源前面补 {offset_ms / 1000.0:.3f}s 静音")
    _progress(task_id, "align", 30, "正在生成对齐音频")
    proc = _run(_build_align_audio_command(audio, output, offset_ms, ffmpeg))
    if proc.returncode != 0:
        detail = "\n".join(str(proc.stderr or "").splitlines()[-12:])
        raise RuntimeError(f"对齐音频导出失败：{detail}")
    _check_cancel(task_id)
    _progress(task_id, "align", 100, "对齐完成")
    return _done(task_id, {
        "path": str(output), "kind": "wav", "alignTarget": "vocals", "offsetMs": offset_ms,
    })


def _align_export(payload: dict[str, Any], task_id: str) -> int:
    video = str(payload.get("video") or "").strip()
    audio = str(payload.get("audio") or "").strip()
    if not video or not audio:
        raise ValueError("缺少 video 或 audio 参数")
    for path in (video, audio):
        if not Path(path).exists():
            raise FileNotFoundError(f"文件不存在：{path}")
    ffmpeg = _require_tool("ffmpeg")
    ffprobe = _require_tool("ffprobe")
    out_dir = _safe_output_dir(payload.get("outDir"), "aligned")
    align_target = str(payload.get("alignTarget") or "subtitle")
    if _is_audio_target(align_target):
        return _align_export_audio(payload, task_id, video, audio, out_dir, ffmpeg, ffprobe)
    output = out_dir / _build_aligned_name(
        Path(video).stem, Path(audio).stem,
        payload.get("nameTemplate"), out_dir,
    )

    _stage(task_id, "align", "对齐音视频")
    video_ms = _probe_duration_ms(video, ffprobe)
    audio_ms = _probe_duration_ms(audio, ffprobe)
    _progress(task_id, "align", 30, "正在按偏移合成")
    raw_lead = payload.get("leadFill")
    lead_mode = "" if isinstance(raw_lead, bool) else str(raw_lead or "").strip().lower()
    lead_fill = raw_lead if isinstance(raw_lead, bool) else lead_mode not in {"crop", "trim", "cut", "none"}
    reencode = bool(payload.get("reencode1080p60", payload.get("reencode", False)))
    keep_audio = bool(payload.get("keepAudio")) and _probe_has_audio(video, ffprobe)
    if payload.get("keepAudio") and not keep_audio:
        _stage(task_id, "align", "视频没有音轨，已跳过保留原音轨")
    try:
        cut_point_ms = max(0, int(payload.get("cutPointMs", payload.get("cutPoint")) or 0))
    except (TypeError, ValueError):
        cut_point_ms = 0
    encoder_name, encoder_options, mode = _resolve_align_encoder(
        ffmpeg, payload.get("encoder"), task_id
    )
    if not reencode:
        _stage(task_id, "align", "非重编码模式：视频流拷贝，仅移动音轨时间戳")
        if lead_fill and lead_mode:
            _stage(task_id, "align", f"片头「{lead_mode}」补帧需要重编码，非重编码模式已跳过；勾选重编码后生效")
    cmd = _build_align_command(
        video, audio, output, int(payload.get("offsetMs") or 0),
        lead_fill, str(payload.get("tailMode") or "trim"),
        encoder_name, ffmpeg, video_ms, audio_ms, lead_mode,
        reencode=reencode, keep_audio=keep_audio, cut_point_ms=cut_point_ms,
        align_target=align_target, encoder_options=encoder_options,
    )
    proc = _run(cmd)
    if proc.returncode != 0 and mode in _GPU_HARDWARE_MODES:
        detail = "\n".join(proc.stderr.splitlines()[-12:])
        _stage(task_id, "encoder_fallback", f"{encoder_name} 编码失败，已回退 libx264 CPU 软编")
        cmd = _build_align_command(
            video, audio, output, int(payload.get("offsetMs") or 0),
            lead_fill, str(payload.get("tailMode") or "trim"),
            "libx264", ffmpeg, video_ms, audio_ms, lead_mode,
            reencode=reencode, keep_audio=keep_audio, cut_point_ms=cut_point_ms,
            align_target=align_target,
            encoder_options=["-c:v", "libx264", "-preset", "veryfast", "-crf", "20"],
        )
        proc = _run(cmd)
    if proc.returncode != 0:
        detail = "\n".join(proc.stderr.splitlines()[-12:])
        raise RuntimeError(f"音视频对齐失败：{detail}")
    _check_cancel(task_id)
    _progress(task_id, "align", 100, "对齐完成")
    return _done(task_id, {
        "path": str(output), "encoder": encoder_name, "reencoded": reencode,
        "keptAudio": keep_audio, "cutPointMs": cut_point_ms, "alignTarget": align_target,
    })


# ---------------------------------------------------------------------------
# 5.5 对齐预览音频（播放用）
# ---------------------------------------------------------------------------

#: 预览 WAV 的缓存目录名（放在 data/temp 下，按需清理）。
_PREVIEW_CACHE_SUBDIR = "karaoke_preview"
#: 预览采样率：够听清对位即可，压到 22.05k 让 4 分钟的歌只有 ~21MB。
_PREVIEW_SAMPLE_RATE = 22050
#: 缓存上限：超过就按修改时间删最旧的，避免临时目录无限长大。
_PREVIEW_CACHE_LIMIT = 8


def _preview_cache_dir() -> Path:
    root = _temp_dir() / _PREVIEW_CACHE_SUBDIR
    root.mkdir(parents=True, exist_ok=True)
    return root


def _preview_cache_key(
    video: str, audio: str, offset_ms: int, align_target: str
) -> str:
    """缓存键带上源文件的 mtime+大小：换了同名文件也会重新生成。"""
    parts: list[str] = ["v2", str(offset_ms), str(align_target)]
    for path in (video, audio):
        try:
            stat = Path(path).stat()
            parts.append(f"{path}:{int(stat.st_mtime)}:{stat.st_size}")
        except OSError:
            parts.append(f"{path}:missing")
    return hashlib.sha1("|".join(parts).encode("utf-8")).hexdigest()[:16]


def _trim_preview_cache(keep: Path) -> None:
    try:
        entries = sorted(
            (item for item in _preview_cache_dir().glob("*.wav") if item != keep),
            key=lambda item: item.stat().st_mtime,
        )
    except OSError:
        return
    for stale in entries[: max(0, len(entries) - (_PREVIEW_CACHE_LIMIT - 1))]:
        try:
            stale.unlink()
        except OSError:
            pass


def _build_preview_command(
    video: str | Path,
    audio: str | Path,
    output: str | Path,
    offset_ms: int,
    align_target: str,
    ffmpeg: str,
    *,
    video_audio: bool = True,
    audio_audio: bool = True,
) -> list[str]:
    """把两条音轨按当前偏移混成一条 WAV，供界面直接播放。

    与参考软件的预览命令同构：目标轨道先按偏移做 adelay/atrim，再用 amix 叠加。
    normalize=0 保证不把两轨各除以 2，最后用 volume 收一点余量避免削波。
    某一侧没有音轨时（字幕视频常常是纯画面）就只播另一侧，而不是直接失败。
    """
    shift, track = _align_shift(int(offset_ms or 0), align_target)
    video_shift = shift if track == "video" else 0
    audio_shift = shift if track == "audio" else 0

    def chain(input_index: int, delta_ms: int, label: str) -> str:
        filters = [f"[{input_index}:a:0]asetpts=PTS-STARTPTS"]
        if delta_ms > 0:
            filters.append(f"adelay={delta_ms}|{delta_ms}")
        elif delta_ms < 0:
            filters.append(f"atrim=start={abs(delta_ms) / 1000.0:g},asetpts=PTS-STARTPTS")
        return ",".join(filters) + f"[{label}]"

    inputs: list[str] = []
    chains: list[str] = []
    labels: list[str] = []
    if video_audio:
        inputs += ["-i", str(video)]
        chains.append(chain(len(labels), video_shift, "pv"))
        labels.append("pv")
    if audio_audio:
        inputs += ["-i", str(audio)]
        chains.append(chain(len(labels), audio_shift, "pa"))
        labels.append("pa")
    if not labels:
        raise RuntimeError("两条素材都没有音频流，无法试听预览")

    if len(labels) == 1:
        graph = ";".join(chains)
        out_label = labels[0]
    else:
        graph = ";".join(chains + [
            f"[{labels[0]}][{labels[1]}]"
            "amix=inputs=2:duration=longest:dropout_transition=0:normalize=0,volume=0.8[out]",
        ])
        out_label = "out"

    return [
        ffmpeg, "-y", "-nostdin", "-v", "error",
        *inputs,
        "-filter_complex", graph,
        "-map", f"[{out_label}]", "-vn", "-sn", "-dn",
        "-ac", "2", "-ar", str(_PREVIEW_SAMPLE_RATE),
        "-c:a", "pcm_s16le",
        str(output),
    ]


def _align_preview_audio(payload: dict[str, Any], task_id: str) -> int:
    """生成播放预览用的 WAV（两条音轨按当前偏移混音）。

    前端拿 path 之后用 <audio> 播放、以音频时钟驱动播放头，因此这里只负责
    落一个可 seek 的完整文件；偏移或素材变化会命中新的缓存键重新生成。
    """
    video = str(payload.get("video") or "").strip()
    audio = str(payload.get("audio") or "").strip()
    if not video or not audio:
        raise ValueError("缺少 video 或 audio 参数")
    for path in (video, audio):
        if not Path(path).exists():
            raise FileNotFoundError(f"文件不存在：{path}")
    ffmpeg = _require_tool("ffmpeg")
    ffprobe = _require_tool("ffprobe")
    video_audio = _probe_has_audio(video, ffprobe)
    audio_audio = _probe_has_audio(audio, ffprobe)
    if not video_audio and not audio_audio:
        raise RuntimeError("两条素材都没有音频流，无法试听预览")

    offset_ms = int(payload.get("offsetMs") or 0)
    align_target = str(payload.get("alignTarget") or "subtitle")
    key = _preview_cache_key(video, audio, offset_ms, align_target)
    output = _preview_cache_dir() / f"{key}.wav"

    if output.exists() and output.stat().st_size > 44:
        _progress(task_id, "preview", 100, "预览音频已就绪")
        return _done(task_id, {
            "path": str(output), "cached": True,
            "offsetMs": offset_ms, "alignTarget": align_target,
        })

    _stage(task_id, "preview", "生成预览音频")
    if not video_audio:
        _stage(task_id, "preview", "字幕视频没有音轨，只播放原唱音源")
    elif not audio_audio:
        _stage(task_id, "preview", "原唱音源没有音轨，只播放视频音轨")
    _progress(task_id, "preview", 20, "按偏移混合两条音轨")
    proc = _run(_build_preview_command(
        video, audio, output, offset_ms, align_target, ffmpeg,
        video_audio=video_audio, audio_audio=audio_audio,
    ), timeout=900)
    if proc.returncode != 0 or not output.exists():
        detail = "\n".join(str(proc.stderr or "").splitlines()[-10:])
        try:
            output.unlink()
        except OSError:
            pass
        raise RuntimeError(f"预览音频生成失败：{detail}")
    _check_cancel(task_id)
    _trim_preview_cache(output)
    _progress(task_id, "preview", 100, "预览音频已就绪")
    return _done(task_id, {
        "path": str(output), "cached": False,
        "offsetMs": offset_ms, "alignTarget": align_target,
    })


# ---------------------------------------------------------------------------
# 6. 人声分离（转发 cmd_infer）
# ---------------------------------------------------------------------------

# 和声伴奏：参考项目在 karaoke 类模型上取 other/karaoke 轨（去掉主唱保留和声与伴奏）。
# 只有模型真实声明该轨时才可用，绝不把普通两轨模型的结果伪装成和声伴奏。
HARMONY_STEM_TOKENS = ("other", "karaoke", "harmony", "backing")


def _separation_paths(captured: dict[str, Any], out_dir: Path) -> dict[str, str]:
    result = {"vocals": "", "instrumental": "", "harmony": ""}
    outputs = captured.get("outputs") or []
    files = captured.get("files") or []

    def classify(stem_or_name: str, path: str) -> None:
        key = stem_or_name.lower()
        if any(token in key for token in ("vocal", "lead")) and not result["vocals"]:
            result["vocals"] = path
        elif any(token in key for token in ("instrument", "no_vocal", "accompaniment", "inst")) and not result["instrumental"]:
            result["instrumental"] = path
        elif any(token in key for token in HARMONY_STEM_TOKENS) and not result["harmony"]:
            result["harmony"] = path

    for item in outputs:
        if isinstance(item, dict):
            classify(str(item.get("stem") or ""), str(item.get("path") or ""))
    for path in files:
        classify(str(path), str(path))
    for key, keywords in (
        ("vocals", ("vocal", "lead")),
        ("instrumental", ("instrument", "no_vocal", "accompaniment")),
        ("harmony", HARMONY_STEM_TOKENS),
    ):
        if result[key]:
            continue
        for pattern in ("*.wav", "*.flac", "*.mp3"):
            for path in sorted(out_dir.glob(pattern)):
                if any(word in path.name.lower() for word in keywords):
                    result[key] = str(path)
                    break
            if result[key]:
                break
    return result


def _separate_start(payload: dict[str, Any], task_id: str) -> int:
    model = str(payload.get("model") or "").strip()
    if not model:
        raise ValueError("缺少 model 参数，人声分离需要指定已下载的模型")
    input_path = str(payload.get("input") or "").strip()
    if not input_path:
        raise ValueError("缺少 input 参数")
    if not Path(input_path).exists():
        raise FileNotFoundError(f"输入文件不存在：{input_path}")
    out_dir = _safe_output_dir(payload.get("outDir"), "separation")
    out_format = str(payload.get("outFormat") or "wav")

    _stage(task_id, "prepare_audio", "准备音频")
    _progress(task_id, "prepare_audio", 5, "检查输入音频")
    _stage(task_id, "load_model", "加载模型")
    _progress(task_id, "load_model", 20, f"加载模型 {model}")
    _stage(task_id, "infer", "推理（分离）")
    _progress(task_id, "infer", 50, "正在分离人声与伴奏")

    import worker_infer

    captured: dict[str, Any] = {}
    original_emit = worker_infer.emit

    def capture(event_type: str, event_payload: dict[str, Any] | None = None, **kwargs: Any) -> Any:
        if event_type == "task_done":
            captured.update(event_payload or {})
            return None
        return original_emit(event_type, event_payload, **kwargs)

    forward = {k: v for k, v in payload.items() if k != "tasks"}
    forward.update({
        "taskId": task_id, "input": input_path, "model": model,
        "output": str(out_dir), "outputDir": str(out_dir), "outputFormat": out_format,
    })
    worker_infer.emit = capture
    try:
        code = worker_infer.cmd_infer(forward)
    finally:
        worker_infer.emit = original_emit
    if code:
        return code
    _check_cancel(task_id)

    _stage(task_id, "encode", "编码输出")
    _progress(task_id, "encode", 85, "整理输出文件")
    paths = _separation_paths(captured, out_dir)
    if not paths["vocals"] or not paths["instrumental"]:
        raise RuntimeError(
            "分离完成但未找到 vocals/instrumental 输出，请检查输出目录或模型配置"
        )
    _stage(task_id, "save", "保存")
    _progress(task_id, "save", 95, "保存分离结果")
    requested = payload.get("tasks") or []
    if isinstance(requested, str):
        requested = [requested]
    requested = [str(item).strip().lower() for item in requested]

    if "harmony" in requested and not paths["harmony"]:
        raise RuntimeError(
            "当前模型没有提供和声伴奏所需的 other/karaoke 音轨，无法提取和声伴奏；"
            "请改用带独立和声/other 轨的模型。不会用普通伴奏冒充和声伴奏。"
        )

    def wanted(key: str, item: str) -> bool:
        if key == "harmony":
            return "harmony" in item or "other" in item or "和声" in item
        if key == "vocals":
            return "vocal" in item or "人声" in item
        if key == "instrumental":
            return "instrument" in item or "no_vocal" in item or "伴奏" in item
        return False

    results = []
    for key, path in paths.items():
        if not path:
            continue
        if requested and not any(wanted(key, item) for item in requested):
            continue
        results.append({"stem": key, "path": path})
    return _done(task_id, {**paths, "results": results})


# ---------------------------------------------------------------------------
# 7-8. 歌词检索（转发 cmd_lyrics）
# ---------------------------------------------------------------------------

def _forward_lyrics(payload: dict[str, Any], task_id: str, action: str) -> int:
    from worker_lyrics import cmd_lyrics

    forward = dict(payload)
    forward.update({"taskId": task_id, "action": action})
    return cmd_lyrics(forward)


# ---------------------------------------------------------------------------
# 8b. AI 辅助打轴：复用 worker_lyrics 的 asr/import 链路
# ---------------------------------------------------------------------------

# 与歌词模块模型仓库的对齐引擎对齐（qwen3-fa / ultra / ultra-head / mms / tifa /
# paraformer 都复用同一个 worker_lyrics 导入链路和同一份模型目录）。
_AI_ENGINES = {
    "qwen": "qwen",
    "qwen-ultra": "qwen-ultra",
    "qwen-ultra-head": "qwen-ultra-head",
    "mms": "mms",
    "tifa": "tifa",
    "paraformer": "paraformer",
    "whisper": "whisper",
}


def _lines_from_lyrics_dict(data: dict[str, Any]) -> list[dict[str, Any]]:
    """Lyrics JSON → 前端逐字内核需要的 lines 结构。"""
    from lyrics.schema import Lyrics

    lyrics = Lyrics.from_dict(data or {})
    lines: list[dict[str, Any]] = []
    for index, line in enumerate(lyrics.lines, start=1):
        item: dict[str, Any] = {
            "id": line.id or f"L{index:04d}",
            "text": line.text,
            "start": int(line.start),
            "end": int(line.end),
            "words": [
                {"char": word.char, "start": int(word.start), "end": int(word.end)}
                for word in line.words
            ],
        }
        if line.agent:
            item["role"] = line.agent
        if line.is_background:
            item["is_background"] = True
        if line.translation:
            item["translation"] = line.translation
        lines.append(item)
    return lines


def _timing_ai(payload: dict[str, Any], task_id: str) -> int:
    import json as _json
    import tempfile

    import worker_lyrics

    model = str(payload.get("model") or payload.get("engine") or "qwen").strip().lower()
    if model not in _AI_ENGINES:
        raise ValueError(f"不支持的打轴模型：{model}（可选 {', '.join(_AI_ENGINES)}）")
    audio = str(payload.get("audio") or payload.get("input") or "").strip()
    if not audio:
        raise ValueError("缺少 audio（待打轴的音频路径）")
    if not Path(audio).exists():
        raise FileNotFoundError(f"音频文件不存在：{audio}")
    text = str(payload.get("text") or payload.get("lyricsText") or "")
    if model != "whisper" and not text.strip():
        raise ValueError("缺少歌词文本（text），强制对齐需要歌词原文")

    from lyrics.lrc import looks_like_lrc

    fmt = str(payload.get("lyricsFormat") or ("lrc" if looks_like_lrc(text) else "text"))
    model_size = payload.get("modelSize") or (
        "small" if model == "whisper" else "qwen3-asr" if model == "qwen" else None
    )
    # 复用歌词模块的模型目录，避免 AI 打轴另下载一份对齐模型。
    model_dir = str(payload.get("modelDir") or "").strip()
    out_dir = _safe_output_dir(None, f"timing_{re.sub(r'[^A-Za-z0-9_-]+', '_', task_id)}")
    forward: dict[str, Any] = {
        "taskId": task_id,
        "action": "asr",  # worker_lyrics 的 import 分支由 lyricsSource=import 触发
        "input": audio, "audio": audio,
        "output": str(out_dir),
        "lyricsSource": "auto" if model == "whisper" else "import",
        "lyricsText": text, "lyricsFormat": fmt,
        "engine": _AI_ENGINES[model], "model": model,
        "modelSize": model_size,
        "modelDir": model_dir or None,
        "language": payload.get("language") or None,
        "device": payload.get("device") or "auto",
        "computeType": payload.get("computeType") or None,
        "source": "karaoke",
        "exportLyrics": False, "exportTtml": False, "ktvDuet": False,
        "burnVideo": False,
    }

    _stage(task_id, "prepare_audio", f"准备音频（{model}）")
    _progress(task_id, "prepare_audio", 5, "检查待打轴音频")

    captured: dict[str, Any] = {}
    errors: list[tuple[str, str]] = []
    original_emit = worker_lyrics.emit
    original_error = worker_lyrics.emit_error

    def capture(event_type: str, event_payload: dict[str, Any] | None = None, **kwargs: Any) -> Any:
        if event_type == "lyrics_ready":
            captured["lyrics"] = dict(event_payload or {}).get("lyrics")
        if event_type == "task_done":
            captured["done"] = dict(event_payload or {})
            # 只向前端发统一后的 {lines} 结构
            return None
        return original_emit(event_type, event_payload, **kwargs)

    def capture_error(code: str, message: str, detail: str | None = None, **kwargs: Any) -> int:
        errors.append((str(code), str(message)))
        return original_error(code, message, detail, **kwargs)

    worker_lyrics.emit = capture
    worker_lyrics.emit_error = capture_error
    # worker_lyrics 的中间 wav 写在 tempfile 目录；临时改到项目内，避免写到 C 盘
    old_tempdir = tempfile.tempdir
    tempfile.tempdir = str(_temp_dir())
    try:
        code = worker_lyrics.cmd_lyrics(forward)
    finally:
        tempfile.tempdir = old_tempdir
        worker_lyrics.emit = original_emit
        worker_lyrics.emit_error = original_error

    if code:
        if not errors:
            return emit_error(
                "KARAOKE_FAILED",
                f"AI 打轴失败（{model}）：后台未返回可用结果，请检查模型与依赖",
                task_id=task_id,
            )
        return code

    data = captured.get("lyrics")
    if not data:
        outputs = dict(captured.get("done") or {}).get("outputs") or {}
        path = outputs.get("lyricsJson") if isinstance(outputs, dict) else None
        if path and Path(str(path)).is_file():
            data = _json.loads(Path(str(path)).read_text(encoding="utf-8"))
    if not isinstance(data, dict):
        raise RuntimeError("AI 打轴完成但未拿到歌词时间轴")
    lines = _lines_from_lyrics_dict(data)
    if not lines:
        raise RuntimeError("AI 打轴完成但歌词行为空")
    _check_cancel(task_id)
    _stage(task_id, "done", "AI 打轴完成")
    _progress(task_id, "done", 100, "生成逐字时间轴")
    return _done(task_id, {"lines": lines})


# ---------------------------------------------------------------------------
# 9. 时间轴导入
# ---------------------------------------------------------------------------

def _lyrics_lines(text: str) -> list[dict[str, Any]]:
    from lyrics.lrc import looks_like_lrc, parse_lrc
    from lyrics.schema import tokenize_pronounceable

    if not looks_like_lrc(text):
        raise ValueError("导入内容不是 LRC（缺少 [mm:ss.xx] 时间标签）")
    lines: list[dict[str, Any]] = []
    for index, row in enumerate(parse_lrc(text), start=1):
        start = int(row["start_ms"])
        end = int(row["end_ms"])
        words = [{"char": str(w[0]), "start": int(w[1]), "end": int(w[2])}
                 for w in (row.get("words") or [])]
        if not words:
            tokens = tokenize_pronounceable(str(row.get("text") or ""))
            span = max(1, end - start)
            step = span // max(1, len(tokens))
            for position, token in enumerate(tokens):
                word_start = start + position * step
                words.append({"char": token, "start": word_start,
                              "end": max(word_start + 1, start + (position + 1) * step)})
        lines.append({
            "id": f"L{index:04d}", "text": str(row.get("text") or ""),
            "start": start, "end": end, "words": words,
        })
    if not lines:
        raise ValueError("LRC 中没有可导入的歌词行")
    return lines


def _timing_import(payload: dict[str, Any], task_id: str) -> int:
    text = str(payload.get("text") or "")
    # audio 预留给后续强制对齐；当前按 LRC 自带时间轴导入。
    _stage(task_id, "import", "解析 LRC 时间轴")
    lines = _lyrics_lines(text)
    _progress(task_id, "import", 100, f"导入 {len(lines)} 行")
    return _done(task_id, {"lines": lines})


# ---------------------------------------------------------------------------
# 10. 字幕烧录
# ---------------------------------------------------------------------------

def _lyrics_from_lrc(text: str) -> Any:
    from lyrics.schema import Line, Lyrics, Word

    rows_data = _lyrics_lines(text)
    lines = []
    for row in rows_data:
        lines.append(Line(
            id=row["id"], text=row["text"], start=row["start"], end=row["end"],
            words=[Word(w["char"], w["start"], w["end"]) for w in row["words"]],
        ))
    return Lyrics(version=1, source="user", lines=lines)


def _build_black_background(ffmpeg: str, output: Path, fps: int, duration: float) -> list[str]:
    return [
        ffmpeg, "-y", "-f", "lavfi", "-i", f"color=c=black:s=1920x1080:r={fps}",
        "-f", "lavfi", "-i", "anullsrc=channel_layout=stereo:sample_rate=48000",
        "-t", f"{duration:g}", "-c:v", "libx264", "-pix_fmt", "yuv420p",
        "-preset", "veryfast", "-c:a", "aac", "-shortest", str(output),
    ]


def _with_ffmpeg_options(cmd: list[str], encoder: str, fps: int, crf: int = 0) -> list[str]:
    """把界面选择的编码器/帧率/CRF 覆盖到 compose 生成的命令上。"""
    out = list(cmd)
    if encoder and "libx264" != encoder:
        out = [encoder if item == "libx264" else item for item in out]
    if crf:
        out = [str(crf) if index and out[index - 1] == "-crf" else item
               for index, item in enumerate(out)]
    if fps:
        out = out[:-1] + ["-r", str(fps), out[-1]]
    return out


def _subtitle_export(payload: dict[str, Any], task_id: str) -> int:
    from lyrics import ass_gen, compose

    import json as _json

    from lyrics.schema import Lyrics

    ffmpeg = _require_tool("ffmpeg")
    text = str(payload.get("enhancedLrc") or payload.get("lrcText") or "").strip()
    lyrics_json = str(payload.get("lyricsJson") or "").strip()
    if not text and not lyrics_json:
        raise ValueError("缺少 lrcText / enhancedLrc / lyricsJson")
    out_dir = _safe_output_dir(payload.get("outDir"), "subtitles")
    temp = _temp_dir()
    lrc_path = temp / f"{task_id}.lrc"
    json_path = temp / f"{task_id}.json"
    ass_path = temp / f"{task_id}.ass"
    fps = max(1, int(payload.get("fps") or 25))
    encoder = str(payload.get("encoder") or "libx264")

    _stage(task_id, "subtitle", "解析歌词")
    if lyrics_json:
        lyrics = Lyrics.from_dict(_json.loads(lyrics_json))
        lrc_text = "\n".join(
            f"[{line.start // 60000:02d}:{(line.start % 60000) // 1000:02d}.{(line.start % 1000) // 10:02d}]{line.text}"
            for line in lyrics.lines
        )
    else:
        lyrics = _lyrics_from_lrc(text)
        lrc_text = text
    lrc_path.write_text(lrc_text, encoding="utf-8")
    json_path.write_text(_json.dumps(lyrics.to_dict(), ensure_ascii=False, indent=2), encoding="utf-8")
    _progress(task_id, "subtitle", 20, "生成 ASS 字幕")
    template_aliases = {"全局默认": "classic_ktv", "主唱样式": "apple_music", "和声样式": "two_line"}
    template = str(payload.get("template") or "classic_ktv")
    template = template_aliases.get(template, template)
    if template not in ass_gen.TEMPLATES:
        template = "classic_ktv"
    ass_gen.save_ass(ass_gen.build_ass(lyrics, template=template), ass_path)

    background = str(payload.get("background") or "").strip()
    duration = max(2.0, (lyrics.lines[-1].end / 1000.0) + 2.0) if lyrics.lines else 5.0
    if background and Path(background).suffix.lower() in {".png", ".jpg", ".jpeg", ".webp"}:
        bg_video = temp / f"{task_id}_bg.mp4"
        proc = _run([
            ffmpeg, "-y", "-loop", "1", "-framerate", str(fps), "-i", background,
            "-f", "lavfi", "-i", "anullsrc=channel_layout=stereo:sample_rate=48000",
            "-t", f"{duration:g}", "-c:v", "libx264", "-pix_fmt", "yuv420p",
            "-c:a", "aac", "-shortest", str(bg_video),
        ])
        if proc.returncode != 0:
            raise RuntimeError("生成背景视频失败")
        background = str(bg_video)
    elif not background:
        bg_video = temp / f"{task_id}_bg.mp4"
        proc = _run(_build_black_background(ffmpeg, bg_video, fps, duration))
        if proc.returncode != 0:
            raise RuntimeError("生成黑底视频失败")
        background = str(bg_video)

    # 独立静音轨：避免背景视频没有音频流时 compose 的 -map 0:a:0 失败
    silent_audio = temp / f"{task_id}_silent.wav"
    proc = _run([
        ffmpeg, "-y", "-f", "lavfi", "-i",
        "anullsrc=channel_layout=stereo:sample_rate=48000",
        "-t", f"{duration:g}", "-c:a", "pcm_s16le", str(silent_audio),
    ])
    if proc.returncode != 0:
        raise RuntimeError("生成静音音轨失败")

    output = _export_output_path(out_dir, payload, "subtitle_export.mp4")
    _progress(task_id, "subtitle", 60, "烧录字幕")
    cmd = compose.build_ffmpeg_command(
        background, output, ass_path, audio_path=silent_audio,
        audio_track="instrumental", ffmpeg=ffmpeg, has_video=True,
    )
    try:
        crf = int(payload.get("crf") or 0)
    except (TypeError, ValueError):
        crf = 0
    cmd = _with_ffmpeg_options(cmd, encoder, fps, crf)
    proc = _run(cmd)
    if proc.returncode != 0:
        detail = "\n".join(proc.stderr.splitlines()[-12:])
        raise RuntimeError(f"字幕烧录失败：{detail}")
    _check_cancel(task_id)
    _progress(task_id, "subtitle", 100, "导出完成")
    return _done(task_id, {"path": str(output)})


def _subtitle_export_v2(payload: dict[str, Any], task_id: str) -> int:
    """B 档导出：保持 subtitle_export 不变，独立走编码器探测 + 多段并行。"""
    import json as _json

    from lyrics import ass_gen
    from lyrics.schema import Lyrics

    ffmpeg = _require_tool("ffmpeg")
    text = str(payload.get("enhancedLrc") or payload.get("lrcText") or "").strip()
    lyrics_json = str(payload.get("lyricsJson") or "").strip()
    if not text and not lyrics_json:
        raise ValueError("缺少 lrcText / enhancedLrc / lyricsJson")

    out_dir = _safe_output_dir(payload.get("outDir"), "subtitles_v2")
    temp = _temp_dir()
    if not temp.resolve().is_relative_to(PROJECT_ROOT.resolve()):
        raise RuntimeError("临时目录不在项目内，无法安全导出字幕视频")
    safe_task = re.sub(r"[^A-Za-z0-9_.-]+", "_", task_id) or "task"
    ass_path = temp / f"{safe_task}_v2.ass"
    try:
        fps = max(1, min(120, int(payload.get("fps") or 30)))
    except (TypeError, ValueError):
        fps = 30

    _stage(task_id, "subtitle_v2", "解析歌词")
    if lyrics_json:
        lyrics = Lyrics.from_dict(_json.loads(lyrics_json))
    else:
        lyrics = _lyrics_from_lrc(text)
    if not lyrics.lines:
        raise ValueError("字幕歌词为空，无法导出")

    template_aliases = {
        "全局默认": "classic_ktv", "主唱样式": "apple_music",
        "和声样式": "two_line", "注音样式": "classic_ktv",
    }
    template = str(payload.get("template") or "classic_ktv")
    template = template_aliases.get(template, template)
    if template not in ass_gen.TEMPLATES:
        template = "classic_ktv"
    ass_gen.save_ass(ass_gen.build_ass(lyrics, template=template), ass_path)

    duration_ms = max(2000, int(lyrics.lines[-1].end) + 2000)
    background = str(payload.get("background") or "").strip()
    output = _export_output_path(out_dir, payload, "subtitle_export_v2.mp4")

    _progress_v2(task_id, {
        "stage": "prepare", "percent": 5, "frame": 0, "fps": 0, "chunk": 1,
        "etaSeconds": None, "message": "字幕与背景准备中",
    })
    result = karaoke_export.export_video(
        ffmpeg=ffmpeg,
        ass_path=ass_path,
        background=background,
        output=output,
        temp_root=temp,
        task_id=task_id,
        duration_ms=duration_ms,
        fps=fps,
        range_value=payload.get("range"),
        encoder=payload.get("encoder") or "cpu",
        codec=payload.get("codec") or "h264",
        crf=payload.get("crf") if payload.get("crf") is not None else 23,
        preset=str(payload.get("preset") or "medium"),
        workers=payload.get("workers", payload.get("processes", "auto")),
        backend=payload.get("backend") or "ass",
        keep_intermediates=bool(payload.get("keepIntermediates")),
        runner=lambda cmd: _run(cmd, timeout=None),
        is_cancelled=lambda: _cancel_requested(task_id),
        on_stage=lambda name, message: _stage(task_id, name, message),
        on_progress=lambda stats: _progress_v2(task_id, stats),
    )
    _progress_v2(task_id, {
        "stage": "done", "percent": 100, "frame": result["frames"],
        "fps": 0, "chunk": result["chunks"], "chunks": result["chunks"],
        "etaSeconds": 0, "message": "导出完成",
    })
    return _done(task_id, result)


# ---------------------------------------------------------------------------
# 10b. GPU 渲染帧合成（subtitle_export_gpu）
#
# 字幕帧已由浏览器 OffscreenCanvas 用 Skia GPU 画好并落到 PNG 序列；这里
# 只负责用 ffmpeg 合成，绝不再回退 libass。硬编不可用/失败只换 CPU 编码器。
# ---------------------------------------------------------------------------

_GPU_ENCODER_MODES = frozenset({"cpu", "auto", "nvenc", "qsv", "amf", "videotoolbox"})
_GPU_HARDWARE_MODES = frozenset({"nvenc", "qsv", "amf", "videotoolbox"})
_GPU_CODECS = frozenset({"h264", "hevc"})
_GPU_MODE_ALIASES = {
    "libx264": "cpu", "libx265": "cpu", "software": "cpu", "soft": "cpu",
    "nvidia": "nvenc", "h264_nvenc": "nvenc", "hevc_nvenc": "nvenc",
    "h264_qsv": "qsv", "hevc_qsv": "qsv",
    "h264_amf": "amf", "hevc_amf": "amf",
    "h264_videotoolbox": "videotoolbox", "hevc_videotoolbox": "videotoolbox",
    "apple": "videotoolbox",
}
_GPU_CODEC_ALIASES = {"h265": "hevc", "x264": "h264", "x265": "hevc"}
_GPU_ENCODER_NAMES = {
    "h264": {
        "cpu": "libx264", "nvenc": "h264_nvenc", "qsv": "h264_qsv",
        "amf": "h264_amf", "videotoolbox": "h264_videotoolbox",
    },
    "hevc": {
        "cpu": "libx265", "nvenc": "hevc_nvenc", "qsv": "hevc_qsv",
        "amf": "hevc_amf", "videotoolbox": "hevc_videotoolbox",
    },
}
_GPU_ENCODER_LABELS = {
    "cpu": "CPU 软编", "nvenc": "NVIDIA NVENC", "qsv": "Intel QSV",
    "amf": "AMD AMF", "videotoolbox": "Apple VideoToolbox",
}
_GPU_AUTO_PRIORITY = ("nvenc", "qsv", "amf", "videotoolbox")
_GPU_CPU_PRESETS = ("ultrafast", "superfast", "veryfast", "faster", "fast",
                    "medium", "slow", "slower", "veryslow")


def _gpu_normalize_mode(value: Any) -> str:
    mode = str(value or "cpu").strip().lower()
    mode = _GPU_MODE_ALIASES.get(mode, mode)
    return mode if mode in _GPU_ENCODER_MODES else "cpu"


def _gpu_normalize_codec(value: Any) -> str:
    codec = str(value or "h264").strip().lower()
    codec = _GPU_CODEC_ALIASES.get(codec, codec)
    return codec if codec in _GPU_CODECS else "h264"


def _gpu_available_encoders(
    ffmpeg: str, runner: Any = None
) -> set[str] | None:
    """返回可用编码器集合；探测无输出时返回 None（信息不足，不擅自降级）。"""
    run = runner or _run
    try:
        proc = run([ffmpeg, "-hide_banner", "-encoders"])
        stdout = getattr(proc, "stdout", "") or ""
        if not isinstance(stdout, str):
            return None
    except Exception:
        return None
    found: set[str] = set()
    for line in stdout.splitlines():
        parts = line.split()
        for token in parts[:2]:
            if token in {"libx264", "libx265"} or token.startswith(("h264_", "hevc_")):
                found.add(token)
    return found or None


def _gpu_select_encoder(
    ffmpeg: str, mode: Any, codec: Any, task_id: str, runner: Any = None
) -> str:
    """解析编码模式；硬编不可用只回退 CPU，与 libass 渲染后端无关。"""
    selected = _gpu_normalize_mode(mode)
    video_codec = _gpu_normalize_codec(codec)
    available = _gpu_available_encoders(ffmpeg, runner)
    if selected == "auto":
        if available:
            for candidate in _GPU_AUTO_PRIORITY:
                if _GPU_ENCODER_NAMES[video_codec][candidate] in available:
                    return candidate
            _stage(task_id, "encoder_fallback", "未检测到可用硬件编码器，使用 CPU 软编合成 GPU 字幕帧")
            return "cpu"
        return "cpu"
    if selected in _GPU_HARDWARE_MODES and available is not None:
        if _GPU_ENCODER_NAMES[video_codec][selected] not in available:
            _stage(task_id, "encoder_fallback",
                   f"{_GPU_ENCODER_LABELS[selected]}不可用，已回退 CPU 软编（字幕帧仍由 GPU 渲染）")
            return "cpu"
    return selected


def _gpu_encoder_options(mode: str, codec: str, crf: Any, preset: Any, fps: Any) -> list[str]:
    try:
        quality = max(0, min(51, int(crf if crf is not None else 23)))
    except (TypeError, ValueError):
        quality = 23
    cpu_preset = str(preset or "medium").strip().lower()
    if cpu_preset not in _GPU_CPU_PRESETS:
        cpu_preset = "medium"
    name = _GPU_ENCODER_NAMES[codec][mode]
    tag = ["-tag:v", "hvc1"] if codec == "hevc" else []
    if mode == "cpu":
        return ["-c:v", name, "-preset", cpu_preset, "-crf", str(quality), *tag]
    rate = max(1, min(120, int(fps or 30)))
    base = min(30.0, max(2.0, 12.0 - (quality - 18) * 0.35))
    bitrate = max(1, round(base * min(2.0, max(0.5, rate / 30.0))))
    if mode == "nvenc":
        index = _GPU_CPU_PRESETS.index(cpu_preset)
        return [
            "-c:v", name, "-preset", f"p{max(1, min(7, index + 1))}",
            "-rc", "vbr", "-b:v", f"{bitrate}M",
            "-maxrate", f"{max(bitrate, int(bitrate * 1.5))}M",
            "-bufsize", f"{bitrate * 3}M", *tag,
        ]
    if mode == "qsv":
        return ["-c:v", name, "-global_quality", str(max(1, quality)), *tag]
    if mode == "amf":
        options = ["-c:v", name, "-quality", "balanced", "-rc", "cqp",
                   "-qp_i", str(quality), "-qp_p", str(quality)]
        if codec == "h264":
            options += ["-qp_b", str(quality)]
        return [*options, *tag]
    # videotoolbox
    return ["-c:v", name, "-allow_sw", "0", "-b:v", f"{bitrate}M", *tag]


def _gpu_build_command(
    ffmpeg: str,
    frames_pattern: str,
    fps: int,
    output: Path,
    encoder_options: list[str],
    audio_paths: list[str],
) -> list[str]:
    cmd = [
        ffmpeg, "-y", "-hide_banner", "-loglevel", "warning",
        "-framerate", str(fps), "-start_number", "0", "-i", frames_pattern,
    ]
    for audio in audio_paths:
        cmd += ["-i", audio]
    cmd += ["-map", "0:v:0"]
    for index in range(len(audio_paths)):
        cmd += ["-map", f"{index + 1}:a:0"]
    cmd += ["-pix_fmt", "yuv420p", *encoder_options]
    if audio_paths:
        cmd += ["-c:a", "aac", "-b:a", "192k", "-shortest"]
    cmd += ["-movflags", "+faststart", str(output)]
    return cmd


def _gpu_count_frames(frames_dir: Path) -> int:
    """只统计从 frame_000000.png 开始的连续序列；ffmpeg 也按此顺序读。"""
    count = 0
    while count < 1_000_000 and (frames_dir / f"frame_{count:06d}.png").is_file():
        count += 1
    return count


def _gpu_app_temp_root() -> Path:
    """Tauri 注入的 dataRoot/temp，和 save_karaoke_frames 的落盘根一致。"""
    raw = os.environ.get("SOUNDFLOW_DATA_ROOT", "").strip()
    if raw:
        return Path(raw).expanduser() / "temp"
    from _project_paths import data_root

    return data_root() / "temp"


def _gpu_safe_task_id(value: Any) -> str:
    """与 Rust 端 safe_karaoke_task_id 相同的规则。"""
    safe = "".join(
        ch if (ch.isascii() and (ch.isalnum() or ch in "_-.")) else "_"
        for ch in str(value or "")
    )[:96]
    return safe if safe not in {"", ".", ".."} else "task"


def _gpu_resolve_frames_dir(payload: dict[str, Any], task_id: str) -> Path:
    """framesDir 可为绝对路径或相对 app temp 的路径；再退回 framesTaskId/frameDirName。

    startKaraokeTask 会把 payload.taskId 换成 worker 自身的 ID，因此落盘 taskId
    必须以 framesDir/framesTaskId 为准，不能用最终 task_id 推导。
    """
    temp_root = _gpu_app_temp_root()
    raw = str(payload.get("framesDir") or "").strip()
    if raw:
        path = Path(raw).expanduser()
        if path.is_absolute():
            return path
        candidate = temp_root / path
        if candidate.is_dir():
            return candidate
        legacy = PROJECT_ROOT / "data" / "temp" / path
        return legacy if legacy.is_dir() else candidate
    for key in ("frameDirName", "framesTaskId"):
        value = str(payload.get(key) or "").strip()
        if not value:
            continue
        candidate = temp_root / value
        if candidate.is_dir():
            return candidate
        candidate = temp_root / "karaoke_frames" / _gpu_safe_task_id(value)
        if candidate.is_dir():
            return candidate
    return temp_root / "karaoke_frames" / _gpu_safe_task_id(task_id)


def _subtitle_export_gpu(payload: dict[str, Any], task_id: str) -> int:
    ffmpeg = _require_tool("ffmpeg")
    frames_dir = _gpu_resolve_frames_dir(payload, task_id)
    if not frames_dir.is_dir():
        raise FileNotFoundError(f"GPU 字幕帧目录不存在：{frames_dir}")
    try:
        fps = max(1, min(120, int(payload.get("fps") or 30)))
    except (TypeError, ValueError):
        fps = 30
    frames = _gpu_count_frames(frames_dir)
    if not frames:
        raise RuntimeError("未找到 GPU 渲染帧 frame_000000.png，无法合成视频")

    out_dir = _safe_output_dir(payload.get("outDir"), "subtitles_gpu")
    output = _export_output_path(out_dir, payload, "subtitle_export_gpu.mp4")
    frames_pattern = str(frames_dir / "frame_%06d.png")
    audio_paths = [
        str(payload.get(key) or "").strip()
        for key in ("audioPath", "backgroundAudioPath")
        if str(payload.get(key) or "").strip()
    ]
    codec = _gpu_normalize_codec(payload.get("codec"))
    crf = payload.get("crf") if payload.get("crf") is not None else 23
    preset = str(payload.get("preset") or "medium")
    mode = _gpu_select_encoder(ffmpeg, payload.get("encoder"), codec, task_id)

    _progress_v2(task_id, {
        "stage": "prepare", "percent": 5, "frame": 0, "fps": fps,
        "etaSeconds": None, "chunk": 1, "chunks": 1,
        "message": f"准备合成 {frames} 帧 GPU 字幕",
    })
    _stage(task_id, "encode", f"正在合成视频（{_GPU_ENCODER_LABELS.get(mode, mode)}）")
    cmd = _gpu_build_command(
        ffmpeg, frames_pattern, fps, output,
        _gpu_encoder_options(mode, codec, crf, preset, fps), audio_paths,
    )
    proc = _run(cmd, timeout=None)
    if proc.returncode != 0 and mode in _GPU_HARDWARE_MODES:
        detail = "\n".join(proc.stderr.splitlines()[-12:])
        _stage(task_id, "encoder_fallback",
               f"{_GPU_ENCODER_LABELS[mode]}编码失败，已回退 CPU 软编（字幕帧仍由 GPU 渲染）")
        mode = "cpu"
        cmd = _gpu_build_command(
            ffmpeg, frames_pattern, fps, output,
            _gpu_encoder_options(mode, codec, crf, preset, fps), audio_paths,
        )
        proc = _run(cmd, timeout=None)
    if proc.returncode != 0:
        detail = "\n".join(proc.stderr.splitlines()[-12:])
        raise RuntimeError(f"GPU 字幕视频合成失败：{detail}")
    _check_cancel(task_id)
    _progress_v2(task_id, {
        "stage": "done", "percent": 100, "frame": frames, "fps": fps,
        "etaSeconds": 0, "chunk": 1, "chunks": 1, "message": "GPU 字幕视频导出完成",
    })
    # framesDir 由前端 delete_karaoke_frames 清理（keepFrames !== true 时）；
    # Python 不删，避免与前端清理/下一批落盘竞态。
    return _done(task_id, {
        "path": str(output), "encoder": mode, "codec": codec,
        "backend": "gpu", "frames": frames, "fps": fps,
    })


def _subtitle_export_native(payload: dict[str, Any], task_id: str) -> int:
    """原生 Skia 侧车导出：侧车逐帧渲染 PNG → ffmpeg 合成视频（复用 GPU 编码链）。

    与 GPU 路径的区别：帧由本地 C++ Skia 侧车生成（CPU Raster，支持中文 codepoint），
    不经浏览器 OffscreenCanvas。仍用同一套 ffmpeg 硬编/软编回退与 audio 合成。
    """
    from karaoke_skia_render import KaraokeSkiaRenderError, render_frames_to_png, discover_cjk_font

    ffmpeg = _require_tool("ffmpeg")
    try:
        times = [int(value) for value in (payload.get("times") or [])]
    except (TypeError, ValueError) as exc:
        return _fail(task_id, ValueError(f"times 必须是毫秒整数数组：{exc}"))
    if not times:
        return _fail(task_id, ValueError("缺少 times 帧时间数组"))
    try:
        width = max(16, min(7680, int(payload.get("width") or 1920)))
        height = max(16, min(4320, int(payload.get("height") or 1080)))
        fps = max(1, min(120, int(payload.get("fps") or 30)))
    except (TypeError, ValueError) as exc:
        return _fail(task_id, ValueError(f"帧尺寸/fps 非法：{exc}"))

    font_path = str(payload.get("fontPath") or "").strip() or None
    font_base64 = str(payload.get("fontBase64") or "").strip() or None
    if not font_path and not font_base64:
        font_path = discover_cjk_font() or None

    frames_dir = _temp_dir() / "karaoke_native_frames" / _gpu_safe_task_id(payload.get("framesTaskId") or task_id)
    frames_dir.mkdir(parents=True, exist_ok=True)
    _stage(task_id, "native_render", f"原生 Skia 渲染 {len(times)} 帧（CPU Raster，字体：{font_path or '内嵌'}）")
    _progress_v2(task_id, {
        "stage": "render", "percent": 5, "frame": 0, "frames": len(times), "fps": fps,
        "etaSeconds": None, "chunk": 1, "chunks": 1, "message": "原生 Skia 渲染准备中",
    })
    try:
        # 侧车内部逐帧渲染；进度按块回报（侧车一次渲染整批，落到 frame_%06d.png）。
        render_frames_to_png(
            payload.get("track") or {}, payload.get("style") or {},
            times, width, height,
            out_dir=str(frames_dir), font_path=font_path, font_base64=font_base64,
        )
    except KaraokeSkiaRenderError as exc:
        return _fail(task_id, exc)
    except Exception as exc:  # noqa: BLE001
        return _fail(task_id, exc)
    _check_cancel(task_id)
    frames = _gpu_count_frames(frames_dir)
    if frames != len(times):
        return _fail(task_id, RuntimeError(
            f"原生 Skia 渲染帧数不一致：期望 {len(times)}，实际 {frames}"))
    _progress_v2(task_id, {
        "stage": "render", "percent": 40, "frame": frames, "frames": frames, "fps": fps,
        "etaSeconds": None, "chunk": 1, "chunks": 1, "message": f"原生 Skia 渲染完成（{frames} 帧）",
    })

    out_dir = _safe_output_dir(payload.get("outDir"), "subtitles_native")
    output = _export_output_path(out_dir, payload, "subtitle_export_native.mp4")
    frames_pattern = str(frames_dir / "frame_%06d.png")
    audio_paths = [
        str(payload.get(key) or "").strip()
        for key in ("audioPath", "backgroundAudioPath")
        if str(payload.get(key) or "").strip()
    ]
    codec = _gpu_normalize_codec(payload.get("codec"))
    crf = payload.get("crf") if payload.get("crf") is not None else 23
    preset = str(payload.get("preset") or "medium")
    mode = _gpu_select_encoder(ffmpeg, payload.get("encoder"), codec, task_id)
    _stage(task_id, "native_encode", f"正在合成视频（{_GPU_ENCODER_LABELS.get(mode, mode)}）")
    cmd = _gpu_build_command(
        ffmpeg, frames_pattern, fps, output,
        _gpu_encoder_options(mode, codec, crf, preset, fps), audio_paths,
    )
    proc = _run(cmd, timeout=None)
    if proc.returncode != 0 and mode in _GPU_HARDWARE_MODES:
        _stage(task_id, "encoder_fallback",
               f"{_GPU_ENCODER_LABELS[mode]}编码失败，已回退 CPU 软编（字幕帧仍由原生 Skia 渲染）")
        mode = "cpu"
        cmd = _gpu_build_command(
            ffmpeg, frames_pattern, fps, output,
            _gpu_encoder_options(mode, codec, crf, preset, fps), audio_paths,
        )
        proc = _run(cmd, timeout=None)
    if proc.returncode != 0:
        detail = "\n".join(proc.stderr.splitlines()[-12:])
        raise RuntimeError(f"原生 Skia 字幕视频合成失败：{detail}")
    _check_cancel(task_id)

    keep_frames = bool(payload.get("keepFrames"))
    if not keep_frames:
        shutil.rmtree(frames_dir, ignore_errors=True)

    _progress_v2(task_id, {
        "stage": "done", "percent": 100, "frame": frames, "frames": frames, "fps": fps,
        "etaSeconds": 0, "chunk": 1, "chunks": 1, "message": "原生 Skia 字幕视频导出完成",
    })
    return _done(task_id, {
        "path": str(output), "encoder": mode, "codec": codec,
        "backend": "skia-native", "api": "raster", "hardware": False,
        "frames": frames, "fps": fps, "font": font_path or "embedded",
    })


# ---------------------------------------------------------------------------
# 11. Hi-Res 混流
# ---------------------------------------------------------------------------

HIRES_DEFAULT_OFF_TEMPLATE = "{video_name}_off"


def _render_hires_template(template: str, path: Path, video_stem: str) -> str:
    """按参考项目的 {video_name} / {audio_name} 占位符渲染命名模板。"""
    try:
        return template.format(video_name=video_stem, audio_name=path.stem)
    except (KeyError, IndexError, ValueError):
        return f"{video_stem}_off_{path.stem}"


def _hires_name(
    naming: Any,
    path: Path,
    index: int,
    video_stem: str = "",
    *,
    template: str = "",
    total: int = 1,
) -> str:
    """Hi-Res 输出命名，对齐参考项目 fixed / template / video_name 三种模式。

    * ``fixed``: 固定名 ``off_vocal``（单条伴奏）；多条伴奏回退 ``{video}_{audio}``；
    * ``template``: 用用户模板渲染，支持 ``{video_name}`` / ``{audio_name}``；
    * ``video_name``: 固定 ``{video_name}_off`` 模板；
    * ``suffix`` / ``keep`` / ``video`` / ``source``: SoundFlow 历史上的兼容值。
    """
    stem = path.stem
    raw = str(naming if naming is not None else "").strip()
    mode = raw.lower()

    if mode == "fixed":
        name = "off_vocal" if total <= 1 else f"{video_stem or 'video'}_{stem}"
    elif mode == "video_name":
        name = _render_hires_template(HIRES_DEFAULT_OFF_TEMPLATE, path, video_stem)
    elif mode == "template":
        tpl = template.strip() or HIRES_DEFAULT_OFF_TEMPLATE
        name = _render_hires_template(tpl, path, video_stem)
        if "{audio_name}" not in tpl and total > 1:
            name = f"{name}_{stem}"
    elif "{" in raw and "}" in raw:
        # 旧行为：直接把 naming 当模板用（兼容既有调用方）。
        name = _render_hires_template(raw, path, video_stem)
    elif mode == "suffix":
        name = f"{stem}_Hi-Res"
    elif mode in {"keep", "video", "source"}:
        base = video_stem or stem
        name = f"{base}_Hi-Res_{index}"
    elif not mode:
        name = f"{stem}_hires"
    else:
        name = f"{stem}_hires"

    # 多条伴奏同名时补序号防覆盖（参考项目 resolve_off_output_paths 同口径）。
    if mode in {"template", "video_name", "fixed"} and total > 1 and index > 1:
        if name in {"off_vocal", f"{video_stem}_off"}:
            name = f"{name}_{index}"
    return _safe_filename(name, f"{stem}_hires") + ".mp4"


def _build_hires_command(
    video: str | Path,
    audio: str | Path,
    output: str | Path,
    ffmpeg: str,
    on_vocal: bool = False,
    audio_rate: int = 0,
) -> list[str]:
    """FLAC 32-bit stereo；低于 48k 提升到 48k；MP4 +faststart。"""
    cmd = [ffmpeg, "-y", "-i", str(video), "-i", str(audio), "-map", "0:v:0"]
    if on_vocal:
        cmd += ["-map", "0:a:0?"]
    cmd += [
        "-map", "1:a:0", "-c:v", "copy",
        "-c:a", "flac", "-sample_fmt", "s32", "-ac", "2",
    ]
    if not audio_rate or int(audio_rate) < 48000:
        cmd += ["-ar", "48000"]
    cmd += ["-movflags", "+faststart", str(output)]
    return cmd


def _hires_mux(payload: dict[str, Any], task_id: str) -> int:
    video = str(payload.get("video") or "").strip()
    if not video or not Path(video).exists():
        raise FileNotFoundError(f"视频文件不存在：{video}")
    tracks = payload.get("instrumentals") or []
    if isinstance(tracks, str):
        tracks = [tracks]
    tracks = [str(p).strip() for p in tracks if str(p or "").strip()]
    if not tracks:
        raise ValueError("缺少 instrumentals（伴奏文件列表）")
    ffmpeg = _require_tool("ffmpeg")
    ffprobe = _require_tool("ffprobe")
    out_dir = _safe_output_dir(payload.get("outDir"), "hires")
    on_vocal = bool(payload.get("onVocal"))

    results: list[dict[str, str]] = []
    total = len(tracks)
    for index, audio in enumerate(tracks, start=1):
        _stage(task_id, "mux", f"混流 {index}/{total}")
        if not Path(audio).exists():
            raise FileNotFoundError(f"伴奏文件不存在：{audio}")
        output = out_dir / _hires_name(
            payload.get("naming"), Path(audio), index, Path(video).stem,
            template=str(payload.get("nameTemplate") or payload.get("template") or ""),
            total=total,
        )
        rate = _probe_sample_rate(audio, ffprobe)
        cmd = _build_hires_command(video, audio, output, ffmpeg, on_vocal, rate)
        proc = _run(cmd)
        if proc.returncode != 0:
            detail = "\n".join(proc.stderr.splitlines()[-12:])
            raise RuntimeError(f"Hi-Res 混流失败：{detail}\n{audio}")
        _check_cancel(task_id)
        _progress(task_id, "mux", index * 100 / total, output.name)
        results.append({"path": str(output), "name": output.name})
    return _done(task_id, {"results": results})


def _probe_sample_rate(path: str | Path, ffprobe: str) -> int:
    proc = _run([
        ffprobe, "-v", "error", "-select_streams", "a:0",
        "-show_entries", "stream=sample_rate", "-of",
        "default=noprint_wrappers=1:nokey=1", str(path),
    ], timeout=60)
    if proc.returncode != 0:
        return 0
    try:
        return int(proc.stdout.strip().splitlines()[0])
    except (IndexError, TypeError, ValueError):
        return 0


# ---------------------------------------------------------------------------
# 7. 字幕工程 .yurika 持久化（karaoke_project 内核）
# ---------------------------------------------------------------------------

def _project_payload_data(payload: dict[str, Any]) -> dict[str, Any]:
    raw = payload.get("project")
    if isinstance(raw, dict):
        return raw
    if not isinstance(raw, str) or not raw.strip():
        raise ValueError("缺少 project 参数，需传入 .yurika JSON 字符串")
    try:
        data = json.loads(raw)
    except json.JSONDecodeError as exc:
        raise ValueError(f"工程 JSON 解析失败：{exc}") from exc
    if not isinstance(data, dict):
        raise ValueError("工程 JSON 根节点必须是对象")
    return data


def _karaoke_project_save(payload: dict[str, Any], task_id: str) -> int:
    import karaoke_project

    name = str(payload.get("name") or "").strip()
    if not name:
        raise ValueError("缺少 name 参数")
    path = karaoke_project.project_path(name)
    try:
        karaoke_project.save_project(path, _project_payload_data(payload),
                                     backup=bool(payload.get("backup")))
    except karaoke_project.ProjectError as exc:
        return _fail(task_id, exc)
    _stage(task_id, "project", "工程已保存")
    return _done(task_id, {"path": str(path), "name": name})


def _read_text_file(payload: dict[str, Any], task_id: str) -> int:
    """读取文本类工程/歌词文件（lrc / txt / sug / yurika / n3proj / json）。

    桌面端没有通用的前端文件读取通道，这里借 worker 完成，避免新增 Rust 命令；
    只读不写，并限制单文件大小，防止误选视频把内存吃满。
    """
    raw_path = str(payload.get("path") or "").strip()
    if not raw_path:
        raise ValueError("缺少 path 参数")
    path = Path(raw_path)
    if not path.exists():
        raise FileNotFoundError(f"文件不存在：{path}")
    if not path.is_file():
        raise ValueError(f"不是文件：{path}")
    limit = int(payload.get("maxBytes") or 32 * 1024 * 1024)
    if path.stat().st_size > limit:
        raise ValueError(f"文件过大（>{limit // (1024 * 1024)}MB）：{path.name}")
    text = path.read_text(encoding="utf-8-sig", errors="replace")
    _stage(task_id, "read", f"已读取 {path.name}")
    return _done(task_id, {
        "path": str(path),
        "name": path.name,
        "text": text,
        "results": [{"path": str(path), "name": path.name, "text": text}],
    })


def _karaoke_project_load(payload: dict[str, Any], task_id: str) -> int:
    import karaoke_project

    raw_path = str(payload.get("path") or "").strip()
    name = str(payload.get("name") or "").strip()
    if raw_path:
        path = karaoke_project.resolve_project_path(raw_path)
    elif name:
        path = karaoke_project.project_path(name)
    else:
        raise ValueError("缺少 name 或 path 参数")
    try:
        project = karaoke_project.load_project(path)
    except karaoke_project.ProjectError as exc:
        return _fail(task_id, exc)
    _stage(task_id, "project", "工程已载入")
    return _done(task_id, {"path": str(path), "project": project})


def _karaoke_project_list(payload: dict[str, Any], task_id: str) -> int:
    import karaoke_project

    try:
        projects = karaoke_project.list_projects()
    except karaoke_project.ProjectError as exc:
        return _fail(task_id, exc)
    return _done(task_id, {"projects": projects})


# ---------------------------------------------------------------------------
# 7c. Bilibili 账号：扫码登录 / 状态 / 退出（Cookie 只落项目内）
# ---------------------------------------------------------------------------

def _account_status(payload: dict[str, Any], task_id: str) -> int:
    import karaoke_account

    return _done(task_id, karaoke_account.account_status_payload())


def _account_qr_ticket(payload: dict[str, Any], task_id: str) -> int:
    import karaoke_account

    _stage(task_id, "account_qr", "正在获取 Bilibili 二维码")
    try:
        data = karaoke_account.qr_ticket_payload()
    except Exception as exc:  # noqa: BLE001 — 统一为可展示错误
        return _fail(task_id, exc)
    return _done(task_id, data)


def _account_qr_poll(payload: dict[str, Any], task_id: str) -> int:
    import karaoke_account

    key = str(payload.get("qrcodeKey") or payload.get("qrcode_key") or "").strip()
    if not key:
        return _fail(task_id, ValueError("缺少 qrcodeKey"))
    try:
        data = karaoke_account.poll_login_payload(key)
    except Exception as exc:  # noqa: BLE001
        return _fail(task_id, exc)
    return _done(task_id, data)


def _account_logout(payload: dict[str, Any], task_id: str) -> int:
    import karaoke_account

    try:
        data = karaoke_account.logout_payload()
    except Exception as exc:  # noqa: BLE001
        return _fail(task_id, exc)
    return _done(task_id, data)


def _account_youtube_import_file(payload: dict[str, Any], task_id: str) -> int:
    import karaoke_account

    try:
        data = karaoke_account.youtube_import_file_payload(payload)
    except Exception as exc:  # noqa: BLE001
        return _fail(task_id, exc)
    _stage(task_id, "account_youtube", "YouTube Cookie 已导入")
    return _done(task_id, data)


def _account_youtube_import_browser(payload: dict[str, Any], task_id: str) -> int:
    import karaoke_account

    try:
        data = karaoke_account.youtube_import_browser_payload(payload)
    except Exception as exc:  # noqa: BLE001
        return _fail(task_id, exc)
    _stage(task_id, "account_youtube", "已从浏览器导入 YouTube Cookie")
    return _done(task_id, data)


def _account_youtube_logout(payload: dict[str, Any], task_id: str) -> int:
    import karaoke_account

    try:
        data = karaoke_account.youtube_logout_payload()
    except Exception as exc:  # noqa: BLE001
        return _fail(task_id, exc)
    return _done(task_id, data)


_LEGACY_SUG_TEXT_EXT = {".json", ".txt", ".csv", ".yaml", ".yml", ".toml", ".ini", ".sug"}


def _legacy_sug_import(payload: dict[str, Any], task_id: str) -> int:
    """旧 SUG 兼容导入：只复制文本/JSON 配置，跳过已存在，不覆盖现有配置。"""
    from _project_paths import data_root

    source = str(payload.get("sourceDir") or "").strip()
    if not source:
        return _fail(task_id, ValueError("缺少 sourceDir"))
    source_path = Path(source).expanduser()
    if not source_path.is_absolute():
        source_path = (PROJECT_ROOT / source_path).resolve()
    if not source_path.is_dir():
        return _fail(task_id, ValueError(f"旧 SUG 数据目录不存在：{source_path}"))

    dest_raw = str(payload.get("destinationDir") or "settings/karaoke/legacy-sug").strip()
    dest = Path(dest_raw).expanduser()
    if not dest.is_absolute():
        dest = data_root() / dest
    dest = dest.resolve()
    try:
        dest.relative_to(PROJECT_ROOT.resolve())
    except ValueError:
        return _fail(task_id, ValueError("旧 SUG 导入目标必须在项目内"))
    dest.mkdir(parents=True, exist_ok=True)

    imported: list[str] = []
    skipped = 0
    for path in sorted(source_path.rglob("*")):
        if not path.is_file() or path.suffix.lower() not in _LEGACY_SUG_TEXT_EXT:
            continue
        target = dest / path.relative_to(source_path)
        if target.exists():
            skipped += 1
            continue
        target.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(path, target)
        imported.append(str(target))
    _stage(task_id, "legacy_sug", f"旧 SUG 导入完成：{len(imported)} 个文件，跳过 {skipped} 个已存在")
    return _done(task_id, {"importedCount": len(imported), "skippedCount": skipped, "paths": imported})


def _skia_render_frames(payload: dict[str, Any], task_id: str) -> int:
    """原生 Skia 侧车渲染：probe 探测可用性，否则逐帧渲染为项目内 PNG。"""
    from karaoke_skia_render import (
        KaraokeSkiaRenderError,
        render_frames_to_png,
        resolve_sidecar_path,
    )

    if payload.get("probe"):
        try:
            path = resolve_sidecar_path(payload.get("sidecarPath"))
        except KaraokeSkiaRenderError as exc:
            return _fail(task_id, exc)
        return _done(task_id, {
            "available": True, "backend": "skia-native",
            "api": "raster", "hardware": False, "path": str(path),
        })

    try:
        times = [int(value) for value in (payload.get("times") or [])]
    except (TypeError, ValueError) as exc:
        return _fail(task_id, ValueError(f"times 必须是毫秒整数数组：{exc}"))
    if not times:
        return _fail(task_id, ValueError("缺少 times 帧时间数组"))
    try:
        width = max(16, min(7680, int(payload.get("width") or 1920)))
        height = max(16, min(4320, int(payload.get("height") or 1080)))
    except (TypeError, ValueError) as exc:
        return _fail(task_id, ValueError(f"帧尺寸非法：{exc}"))

    out_dir = str(payload.get("outDir") or "").strip()
    if not out_dir:
        out_dir = str(_temp_dir() / "karaoke_frames" / re.sub(r"[^A-Za-z0-9_.-]+", "_", task_id))
    from karaoke_skia_render import discover_cjk_font

    font_path = str(payload.get("fontPath") or "").strip() or None
    font_base64 = str(payload.get("fontBase64") or "").strip() or None
    if not font_path and not font_base64:
        font_path = discover_cjk_font() or None
    degraded: list[str] = []

    _stage(task_id, "skia_native",
           f"原生 Skia 渲染准备中（字体：{font_path or '内嵌字体'}）")
    try:
        paths = render_frames_to_png(
            payload.get("track") or {}, payload.get("style") or {},
            times, width, height,
            out_dir=out_dir, font_path=font_path, font_base64=font_base64,
            degraded=degraded,
        )
    except KaraokeSkiaRenderError as exc:
        return _fail(task_id, exc)
    except Exception as exc:  # noqa: BLE001
        return _fail(task_id, exc)

    for index, _ in enumerate(paths, start=1):
        _progress(task_id, "skia_native", index * 100 / max(1, len(paths)),
                  f"原生 Skia 渲染 {index}/{len(paths)}")
    result: dict[str, Any] = {
        "frames": paths, "backend": "skia-native",
        "degraded": degraded, "count": len(paths),
        "font": font_path or "embedded", "api": "raster", "hardware": False,
    }
    if degraded:
        _stage(task_id, "skia_native",
               f"有 {len(degraded)} 个结构非法字符（控制符/代理项）已降级为 ?；中文等常规字形正常渲染")
    return _done(task_id, result)


def _download_cookiefile(url: str = "") -> str:
    """yt-dlp ``--cookies`` 用；按 URL 域名选 Cookie，无文件返回空串不阻断匿名下载。"""
    try:
        import karaoke_account

        return karaoke_account.cookie_path_for_download(url)
    except Exception:  # noqa: BLE001 — 账号模块异常不应阻断下载
        return ""


# ---------------------------------------------------------------------------
# 8. 多段音频合成（拼接 / 去静音 / 交叉淡化 / 变速）
# ---------------------------------------------------------------------------

_AUDIO_MERGE_CODECS = {
    "wav": "pcm_s16le", "flac": "flac", "mp3": "libmp3lame", "m4a": "aac",
}


def _audio_merge_checked(cmd: list[str], label: str) -> None:
    proc = _run(cmd)
    if proc.returncode != 0:
        detail = "\n".join(str(proc.stderr or "").splitlines()[-12:])
        raise RuntimeError(f"音频合成失败（{label}）：{detail}")


def _audio_merge_detect(payload: dict[str, Any], task_id: str) -> int:
    """按当前阈值/最短静音时长检测每段的首尾静音，供「重新检测」按钮使用。"""
    segments = payload.get("segments")
    if not isinstance(segments, list) or not segments:
        return _fail(task_id, ValueError("至少需要一段音频"))
    ffmpeg = _require_tool("ffmpeg")
    try:
        threshold = float(payload.get("thresholdDb", -40))
    except (TypeError, ValueError):
        threshold = -40.0
    try:
        min_silence = max(0.01, float(payload.get("minSilenceMs", 100)) / 1000.0)
    except (TypeError, ValueError):
        min_silence = 0.1
    results: list[dict[str, Any]] = []
    total = 0
    for index, segment in enumerate(segments):
        if not isinstance(segment, dict):
            continue
        path = str(segment.get("path") or "").strip()
        if not path or not Path(path).is_file():
            continue
        _stage(task_id, "detect", f"检测第 {index + 1}/{len(segments)} 段静音")
        proc = _run([
            ffmpeg, "-hide_banner", "-nostats", "-i", path,
            "-af", f"silencedetect=noise={threshold:g}dB:d={min_silence:g}",
            "-f", "null", "-",
        ])
        text = str(proc.stderr or "")
        starts = [float(value) for value in re.findall(r"silence_start:\s*([0-9.]+)", text)]
        ends = [float(value) for value in re.findall(r"silence_end:\s*([0-9.]+)", text)]
        ranges = [
            {"startMs": round(start * 1000), "endMs": round(end * 1000)}
            for start, end in zip(starts, ends)
        ]
        total += len(ranges)
        results.append({"path": path, "ranges": ranges})
    _progress(task_id, "detect", 100, "静音检测完成")
    return _done(task_id, {"segments": results, "total": total})


def _audio_merge(payload: dict[str, Any], task_id: str) -> int:
    import karaoke_formats

    segments = payload.get("segments")
    if not isinstance(segments, list) or not segments:
        return _fail(task_id, ValueError("至少需要一段音频"))
    options = payload.get("options")
    if options is None:
        options = {}
    if not isinstance(options, dict):
        return _fail(task_id, ValueError("options 必须是对象"))
    fmt = str(payload.get("outputFormat") or "wav").strip().lower().lstrip(".")
    if fmt not in _AUDIO_MERGE_CODECS:
        return _fail(task_id, ValueError(f"不支持的输出格式：{fmt}"))
    ffmpeg = _require_tool("ffmpeg")
    ffprobe = _require_tool("ffprobe")
    out_dir = _safe_output_dir(payload.get("outputDir"), "audio_merge")
    out_name = _safe_filename(payload.get("outputName"), "merged")
    output = out_dir / f"{out_name}.{fmt}"
    work = TEMP_ROOT / "audio_merge" / re.sub(r"[^A-Za-z0-9_.-]+", "_", task_id)
    work.mkdir(parents=True, exist_ok=True)

    def num(value: Any, default: float) -> float:
        try:
            result = float(value)
        except (TypeError, ValueError):
            return float(default)
        return result if result == result and result not in (float("inf"), float("-inf")) else float(default)

    sample_rate = 48000
    threshold_db = num(options.get("thresholdDb", -45), -45)
    min_silence_s = max(0.0, num(options.get("minSilenceMs", 300), 300) / 1000.0)
    pad_s = max(0.0, num(options.get("padMs", 60), 60) / 1000.0)
    remove_silence = bool(options.get("removeSilence", True))
    crossfade_s = max(0.0, num(options.get("crossfadeMs"), 0) / 1000.0)
    fade_in_s = max(0.0, num(payload.get("fadeInMs"), 0) / 1000.0)
    fade_out_s = max(0.0, num(payload.get("fadeOutMs"), 0) / 1000.0)
    # 新合成页参数：直拼/交叉淡化 + 接缝淡化 + 间隔 + 首尾整体淡化。
    splice_mode = str(payload.get("spliceMode") or ("crossfade" if crossfade_s > 0 else "butt")).strip().lower()
    if splice_mode not in ("butt", "crossfade"):
        splice_mode = "butt"
    joint_fade_s = max(0.0, num(payload.get("jointFadeMs"), crossfade_s * 1000.0) / 1000.0)
    gap_s = max(0.0, num(payload.get("gapMs"), 0) / 1000.0)
    head_fade = bool(payload.get("headFade"))
    tail_fade = bool(payload.get("tailFade"))
    rate = max(0.01, num(options.get("rate", 1), 1))
    tempo_mode = str(options.get("tempoMode") or "rubberband")
    normalize = bool(options.get("normalize"))

    try:
        stages: list[Path] = []
        for index, segment in enumerate(segments):
            if not isinstance(segment, dict):
                return _fail(task_id, ValueError(f"第 {index + 1} 段不是对象"))
            source = str(segment.get("path") or "").strip()
            if not source or not Path(source).is_file():
                return _fail(task_id, FileNotFoundError(f"第 {index + 1} 段音频不存在：{source}"))
            _stage(task_id, "audio_merge", f"处理第 {index + 1}/{len(segments)} 段")
            current = Path(source)
            if remove_silence:
                target = work / f"seg{index}_silence.wav"
                _audio_merge_checked(karaoke_formats.build_silence_removal_command(
                    ffmpeg, current, target, threshold_db=threshold_db,
                    min_silence_s=min_silence_s, pad_s=pad_s, sample_rate=sample_rate,
                ), "去静音")
                current = target
            filters: list[str] = []
            start_s = max(0.0, num(segment.get("startSec"), 0))
            end_s = max(0.0, num(segment.get("endSec"), 0))
            if end_s > start_s:
                filters.append(f"atrim=start={start_s:g}:end={end_s:g},asetpts=PTS-STARTPTS")
            gain_db = num(segment.get("gainDb"), 0)
            if abs(gain_db) > 1e-6:
                filters.append(f"volume={gain_db:g}dB")
            if normalize:
                filters.append("loudnorm=I=-16:TP=-1.5:LRA=11")
            if abs(rate - 1.0) > 1e-6:
                filters.append(karaoke_formats.tempo_filter(rate, tempo_mode, sample_rate))
            if joint_fade_s > 0 or gap_s > 0:
                duration_s = max(0.0, _probe_duration_ms(current, ffprobe) / 1000.0)
                if splice_mode == "crossfade":
                    fade_in = min(joint_fade_s, duration_s / 2.0) if index == 0 and head_fade else 0.0
                    fade_out = min(joint_fade_s, duration_s / 2.0) if index == len(segments) - 1 and tail_fade else 0.0
                else:
                    fade_in = joint_fade_s if (index > 0 or head_fade) else 0.0
                    fade_out = joint_fade_s if (index < len(segments) - 1 or tail_fade) else 0.0
                    fade_in = min(fade_in, duration_s / 2.0)
                    fade_out = min(fade_out, duration_s / 2.0)
                if fade_in > 0:
                    filters.append(f"afade=t=in:st=0:d={fade_in:g}:curve=qsin")
                if fade_out > 0:
                    filters.append(f"afade=t=out:st={max(0.0, duration_s - fade_out):g}:d={fade_out:g}:curve=qsin")
                if splice_mode == "butt" and gap_s > 0 and index < len(segments) - 1:
                    filters.append(f"apad=pad_dur={gap_s:g}")
            if filters:
                target = work / f"seg{index}_fx.wav"
                _audio_merge_checked([
                    ffmpeg, "-y", "-hide_banner", "-loglevel", "warning",
                    "-i", str(current), "-af", ",".join(filters),
                    "-ar", str(sample_rate), "-ac", "2", "-c:a", "pcm_s16le", str(target),
                ], "逐段处理")
                current = target
            stages.append(current)
            _check_cancel(task_id)
        _progress(task_id, "audio_merge", 55, "正在拼接音频段")
        combined = work / "merged_raw.wav"
        if splice_mode == "crossfade" and joint_fade_s > 0 and len(stages) > 1:
            _audio_merge_checked(karaoke_formats.build_crossfade_command(
                ffmpeg, stages, combined, crossfade_s=joint_fade_s, sample_rate=sample_rate,
            ), "交叉淡化")
        else:
            concat_list = karaoke_formats.write_concat_list(work / "concat.txt", stages)
            _audio_merge_checked(karaoke_formats.build_audio_concat_command(
                ffmpeg, concat_list, combined, sample_rate=sample_rate, audio_codec="pcm_s16le",
            ), "拼接")
        # 旧调用方用 fadeInMs/fadeOutMs；新合成页用 headFade/tailFade + jointFadeMs，
        # 逐段已处理，避免再叠一次全局淡化。
        final_filters: list[str] = []
        legacy_fades = "jointFadeMs" not in payload
        if legacy_fades and fade_in_s > 0:
            final_filters.append(f"afade=t=in:st=0:d={fade_in_s:g}")
        if legacy_fades and fade_out_s > 0:
            duration_s = _probe_duration_ms(combined, ffprobe) / 1000.0
            final_filters.append(f"afade=t=out:st={max(0.0, duration_s - fade_out_s):g}:d={fade_out_s:g}")
        encode = [
            ffmpeg, "-y", "-hide_banner", "-loglevel", "warning", "-i", str(combined),
        ]
        if final_filters:
            encode += ["-af", ",".join(final_filters)]
        encode += ["-c:a", _AUDIO_MERGE_CODECS[fmt], str(output)]
        _audio_merge_checked(encode, "编码输出")
        _check_cancel(task_id)
        _progress(task_id, "audio_merge", 100, "音频合成完成")
        return _done(task_id, {"path": str(output), "segments": len(stages), "format": fmt})
    finally:
        for stale in work.glob("*.wav"):
            try:
                stale.unlink()
            except OSError:
                pass


# ---------------------------------------------------------------------------
# 入口分发
# ---------------------------------------------------------------------------

_ACTIONS = {
    "download_parse": _download_parse,
    "download_start": _download_start,
    "download_cancel": _download_cancel,
    "download_tools_probe": _download_tools_probe,
    "download_tools_update": _download_tools_update,
    "download_tools_install_aria2": _download_tools_install_aria2,
    "proxy_detect": _proxy_detect,
    "update_sources_probe": _update_sources_probe,
    "align_probe": _align_probe,
    "align_auto": _align_auto,
    "waveform_peaks": _waveform_peaks,
    "waveform_audio": _waveform_audio,
    "align_export": _align_export,
    "align_preview_audio": _align_preview_audio,
    "separate_start": _separate_start,
    "lyrics_search": lambda p, t: _forward_lyrics(p, t, "search_lyrics"),
    "lyrics_fetch": lambda p, t: _forward_lyrics(p, t, "fetch_lyrics"),
    "timing_ai": _timing_ai,
    "timing_import": _timing_import,
    "subtitle_export": _subtitle_export,
    "subtitle_export_v2": _subtitle_export_v2,
    "subtitle_export_gpu": _subtitle_export_gpu,
    "subtitle_export_native": _subtitle_export_native,
    "hires_mux": _hires_mux,
    "karaoke_project_save": _karaoke_project_save,
    "karaoke_project_load": _karaoke_project_load,
    "karaoke_project_list": _karaoke_project_list,
    "read_text_file": _read_text_file,
    "audio_merge": _audio_merge,
    "audio_merge_detect": _audio_merge_detect,
    "account_status": _account_status,
    "account_qr_ticket": _account_qr_ticket,
    "account_qr_poll": _account_qr_poll,
    "account_logout": _account_logout,
    "account_youtube_import_file": _account_youtube_import_file,
    "account_youtube_import_browser": _account_youtube_import_browser,
    "account_youtube_logout": _account_youtube_logout,
    "skia_render_frames": _skia_render_frames,
    "set_tool_paths": _set_tool_paths,
    "legacy_sug_import": _legacy_sug_import,
}


def cmd_karaoke(payload: dict[str, Any]) -> int:
    task_id = str(payload.get("taskId") or f"karaoke_{int(time.time() * 1000)}")
    action = str(payload.get("action") or "").strip().lower()
    handler = _ACTIONS.get(action)
    if handler is None:
        return emit_error("KARAOKE_FAILED", f"未知的 karaoke action：{action}", task_id=task_id)
    try:
        return handler(payload, task_id)
    except TaskCancelled:
        raise
    except Exception as exc:
        import traceback

        return _fail(task_id, exc, traceback.format_exc())
