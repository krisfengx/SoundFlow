# -*- coding: utf-8 -*-
"""卡拉OK 原生 Skia 侧车的渲染封装：KTrack/KStyle JSON → 侧车 configure → RGBA 帧。

侧车是简化协议（Karaoke Skia sidecar protocol v1）：CPU Raster 后端、单字体快照，
尚未实现上游的完整 skia_layout IR 与 GPOS shaping。侧车 P04 已放宽为按 codepoint
取字形（``font.unicharToGlyph`` + ``getPath``），因此中文/日文/韩文等只要字体快照含
对应字形即可直接渲染，不再降级为 ``?``。复杂连字/组合音标 shaping 仍属 P05 范畴。

字体策略：优先显式 ``font_path``/``font_base64``；否则用 :func:`discover_cjk_font`
按平台探测系统已装 CJK 字体（只读系统目录，不向 C 盘/工作区外写任何文件）。

本模块不阻塞 Tauri 主线程；worker action 应调用 :func:`render_frames_to_png` 落盘。
"""
from __future__ import annotations

import base64
import os
from pathlib import Path
import struct
import zlib
from typing import Any

try:  # 同时支持 flat worker 模块导入与包导入
    from karaoke_skia_bridge import KaraokeSkiaBridge, KaraokeSkiaError
except ImportError:  # pragma: no cover - 包导入路径
    from .karaoke_skia_bridge import KaraokeSkiaBridge, KaraokeSkiaError  # type: ignore[no-redef]

REPO_ROOT = Path(__file__).resolve().parents[1]
DEFAULT_SIDECAR = Path(
    os.environ.get(
        "KAROKE_SKIA_SIDECAR",
        str(REPO_ROOT / ".venv/cache/skia-deps/native/windows-x64-raster/karaoke_skia_sidecar.exe"),
    )
)
BACKEND_NAME = "skia-native"
SIDECAR_BACKEND = "skia"
SIDECAR_API = "raster"
DEGRADED_CHAR = "?"
# 侧车 P04 接受合法可打印 Unicode codepoint；仅 C0/C1 控制符、UTF-16 代理项与
# 超过 U+10FFFF 的值会被侧车拒绝，统一降级为 ? 并在 degraded 里回报。
UNICODE_MAX = 0x10FFFF
DEFAULT_BEFORE_ARGB = "ffffffff"
DEFAULT_AFTER_ARGB = "ffff5a6f"

# 系统 CJK 字体候选（只读探测；不复制、不写入系统目录）。按平台优先顺序排列，
# SimHei/微软雅黑覆盖简体中文，PingFang/Noto 覆盖 macOS/Linux。
CJK_FONT_CANDIDATES: tuple[str, ...] = tuple(
    path for path in (
        "C:/Windows/Fonts/simhei.ttf",
        "C:/Windows/Fonts/msyh.ttc",
        "C:/Windows/Fonts/msyhbd.ttc",
        "C:/Windows/Fonts/simsun.ttc",
        "/System/Library/Fonts/PingFang.ttc",
        "/System/Library/Fonts/STHeiti Light.ttc",
        "/System/Library/Fonts/Hiragino Sans GB.ttc",
        "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
        "/usr/share/fonts/truetype/noto/NotoSansCJK-Regular.ttc",
        "/usr/share/fonts/truetype/wqy/wqy-zenhei.ttc",
    )
)


def discover_cjk_font(extra_candidates: tuple[str, ...] = ()) -> str:
    """返回第一个存在的 CJK 字体绝对路径；找不到返回空串（不写任何文件）。"""
    for raw in (*extra_candidates, *CJK_FONT_CANDIDATES):
        try:
            path = Path(raw).expanduser()
        except (OSError, ValueError):
            continue
        if path.is_file():
            return str(path)
    return ""


class KaraokeSkiaRenderError(RuntimeError):
    """可展示给用户的原生 Skia 渲染错误。"""


def _text(value: Any, default: str = "") -> str:
    return str(value) if value is not None else default


def _integer(value: Any, default: int = 0) -> int:
    try:
        return int(value)
    except (TypeError, ValueError, OverflowError):
        return default


def _number(value: Any, default: float = 0.0) -> float:
    try:
        result = float(value)
    except (TypeError, ValueError, OverflowError):
        return default
    return result if result == result and abs(result) != float("inf") else default


def _css_to_argb(value: Any, fallback: str) -> str:
    """把 CSS 颜色转成侧车要求的 8 位 AARRGGBB 十六进制字符串。"""
    text = _text(value, "").strip()
    if len(text) == 8 and all(character in "0123456789abcdefABCDEF" for character in text):
        return text.upper()
    if text.startswith("#"):
        text = text[1:]
    alpha = "FF"
    if len(text) == 8:  # RRGGBBAA（前端更常见）→ AARRGGBB
        alpha, text = text[6:8], text[:6]
    if len(text) == 3:
        text = "".join(character * 2 for character in text)
    if len(text) == 6 and all(character in "0123456789abcdefABCDEF" for character in text):
        return (alpha + text).upper()
    return fallback


def ascii_cell_char(char: str) -> str:
    """单字符规范化：合法 Unicode 可打印字符原样保留；结构非法字符降级为 ``?``。

    函数名保留以兼容既有调用方；语义已扩展为 Unicode（中文/假名/谚文等直接传给侧车）。
    """
    if len(char) != 1:
        return DEGRADED_CHAR
    codepoint = ord(char)
    control = codepoint < 0x20 or (0x7F <= codepoint < 0xA0)
    surrogate = 0xD800 <= codepoint <= 0xDFFF
    if control or surrogate or codepoint > UNICODE_MAX:
        return DEGRADED_CHAR
    return char


def resolve_sidecar_path(sidecar_path: str | Path | None = None) -> Path:
    """返回侧车绝对路径；缺失时抛出可展示的中文错误。"""
    candidate = Path(sidecar_path) if sidecar_path else DEFAULT_SIDECAR
    candidate = candidate.expanduser()
    if not candidate.is_absolute():
        candidate = REPO_ROOT / candidate
    if not candidate.is_file():
        raise KaraokeSkiaRenderError(
            f"未找到原生 Skia 渲染侧车：{candidate}。请先执行 python scripts/build-karaoke-skia.py 构建，或改用 WebView GPU 渲染。"
        )
    return candidate


def map_track_to_lines(
    track: dict[str, Any],
    style: dict[str, Any],
    width: int,
    height: int,
    *,
    degraded: list[str] | None = None,
) -> list[dict[str, Any]]:
    """把 KTrack/KStyle 投影为侧车 ``lines`` 数组（cells 逐字时间）。

    ``degraded`` 若传入，会追加所有被降级为 ``?`` 的原始字符，方便上层给出提示。
    """
    raw_lines = track.get("lines") if isinstance(track, dict) else None
    if not isinstance(raw_lines, list) or not raw_lines:
        raise KaraokeSkiaRenderError("字幕轨道为空，原生 Skia 渲染至少需要一行歌词")
    if width < 1 or height < 1:
        raise KaraokeSkiaRenderError("原生 Skia 渲染尺寸无效，请使用正整数宽高")

    roles: dict[str, dict[str, Any]] = {}
    if isinstance(track.get("roles"), list):
        for role in track["roles"]:
            if isinstance(role, dict) and role.get("id") is not None:
                roles[_text(role["id"])] = role

    font_size = max(1.0, _number(style.get("fontSize"), 40.0))
    before_default = _css_to_argb(style.get("primary"), DEFAULT_BEFORE_ARGB)
    after_default = _css_to_argb(style.get("secondary"), DEFAULT_AFTER_ARGB)
    mapped: list[dict[str, Any]] = []

    for line in raw_lines:
        if not isinstance(line, dict):
            continue
        start_ms = _integer(line.get("start"), 0)
        end_ms = _integer(line.get("end"), max(start_ms, 60000))
        role_id = ""
        cells: list[dict[str, Any]] = []
        raw_chars = line.get("chars")
        if isinstance(raw_chars, list):
            for item in raw_chars:
                if not isinstance(item, dict):
                    continue
                if not role_id:
                    role_id = _text(item.get("role"))
                char_start = _integer(item.get("start"), start_ms)
                char_end = _integer(item.get("end"), end_ms)
                for original in _text(item.get("char")):
                    cell_char = ascii_cell_char(original)
                    if cell_char != original and degraded is not None:
                        degraded.append(original)
                    cells.append({"ch": cell_char, "start_ms": char_start, "end_ms": char_end})
        if not cells:  # 兼容只有 text 字段的轨道 JSON
            for original in _text(line.get("text")):
                cell_char = ascii_cell_char(original)
                if cell_char != original and degraded is not None:
                    degraded.append(original)
                cells.append({"ch": cell_char, "start_ms": start_ms, "end_ms": end_ms})
        if not cells:
            continue

        role = roles.get(role_id, {})
        mapped.append({
            "cells": cells,
            "start_ms": start_ms,
            "end_ms": end_ms,
            "font_size": font_size,
            "letter_spacing": 0,
            "space_width": max(2.0, round(font_size * 0.25, 2)),
            "center_x": round(width / 2.0, 2),
            "bottom_y": round(height * 0.9, 2),
            "before_argb": _css_to_argb(role.get("beforeColor"), before_default),
            "after_argb": _css_to_argb(role.get("color"), after_default),
        })

    if not mapped:
        raise KaraokeSkiaRenderError("字幕轨道没有可渲染字符；请检查逐字时间轴是否为空")
    return mapped


def render_frames(
    track: dict[str, Any],
    style: dict[str, Any],
    times: list[int],
    width: int,
    height: int,
    *,
    font_path: str | Path | None = None,
    font_base64: str | None = None,
    sidecar_path: str | Path | None = None,
    timeout: float = 20.0,
    bridge_factory: Any = None,
    degraded: list[str] | None = None,
) -> list[bytes]:
    """渲染逐帧直 RGBA8888 数据；无论成功或失败都会关闭侧车进程。"""
    if not isinstance(style, dict) or not isinstance(track, dict):
        raise KaraokeSkiaRenderError("原生 Skia 渲染失败：track 与 style 必须是 JSON 对象")
    if not isinstance(times, list) or not times:
        raise KaraokeSkiaRenderError("没有可渲染的时间点，请检查时间轴")
    size_width, size_height = _integer(width, 0), _integer(height, 0)
    if not 1 <= size_width <= 8192 or not 1 <= size_height <= 8192:
        raise KaraokeSkiaRenderError("原生 Skia 渲染尺寸超出 1..8192 范围")
    if not font_base64 and not font_path:
        # 未显式指定字体时自动探测系统 CJK 字体（只读，不写系统目录）。
        font_path = discover_cjk_font()
        if not font_path:
            raise KaraokeSkiaRenderError(
                "原生 Skia 渲染需要字体：请传入 font_path/font_base64，或在系统安装 CJK 字体（微软雅黑/黑体/PingFang/Noto CJK）")
    font_arguments: dict[str, str] = {}
    if font_base64:
        try:
            base64.b64decode(font_base64, validate=True)
        except (ValueError, UnicodeDecodeError) as error:
            raise KaraokeSkiaRenderError(f"字体 base64 无效：{error}") from error
        font_arguments["font_base64"] = font_base64
    else:
        font_file = Path(str(font_path)).expanduser()
        if not font_file.is_file():
            raise KaraokeSkiaRenderError(f"字体文件不存在：{font_file}")
        font_arguments["font_path"] = str(font_file)

    executable = resolve_sidecar_path(sidecar_path)
    bridge = bridge_factory(executable) if bridge_factory else KaraokeSkiaBridge(
        executable, timeout=timeout, heartbeat_interval=0)
    try:
        bridge.start()
        info = bridge.backend_info() if hasattr(bridge, "backend_info") else {}
        if _text(info.get("api") or info.get("execution_target") or SIDECAR_API) != SIDECAR_API:
            raise KaraokeSkiaRenderError(
                f"原生 Skia 侧车后端不是 CPU Raster：{_text(info.get('api'), 'unknown')}")
        lines = map_track_to_lines(track, style, size_width, size_height, degraded=degraded)
        bridge.configure(size_width, size_height, lines, **font_arguments)
        frames: list[bytes] = []
        expected = size_width * size_height * 4
        for time_ms in times:
            pixels, frame_width, frame_height = bridge.render_rgba(_integer(time_ms, 0))
            if (frame_width, frame_height) != (size_width, size_height) or len(pixels) != expected:
                raise KaraokeSkiaRenderError(
                    f"原生 Skia 返回帧尺寸/长度不一致：期望 {size_width}x{size_height} ({expected} 字节)，"
                    f"实际 {frame_width}x{frame_height} ({len(pixels)} 字节)")
            frames.append(bytes(pixels))
        return frames
    except KaraokeSkiaError as error:
        raise KaraokeSkiaRenderError(f"原生 Skia 渲染失败：{error}") from error
    finally:
        bridge.shutdown()


def _png_chunk(kind: bytes, data: bytes) -> bytes:
    return (struct.pack(">I", len(data)) + kind + data
            + struct.pack(">I", zlib.crc32(kind + data) & 0xFFFFFFFF))


def write_rgba_png(path: str | Path, rgba: bytes, width: int, height: int) -> Path:
    """用标准库把直 RGBA8888 帧写成 PNG（不依赖 Pillow）。"""
    if width < 1 or height < 1 or len(rgba) != width * height * 4:
        raise KaraokeSkiaRenderError("PNG 写入失败：RGBA 数据与宽高不一致")
    stride = width * 4
    raw = bytearray()
    for row in range(height):
        raw.append(0)  # PNG filter type: None
        raw.extend(rgba[row * stride:(row + 1) * stride])
    header = struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0)
    png = (b"\x89PNG\r\n\x1a\n"
           + _png_chunk(b"IHDR", header)
           + _png_chunk(b"IDAT", zlib.compress(bytes(raw), 6))
           + _png_chunk(b"IEND", b""))
    target = Path(path)
    target.parent.mkdir(parents=True, exist_ok=True)
    target.write_bytes(png)
    return target


def render_frames_to_png(
    track: dict[str, Any],
    style: dict[str, Any],
    times: list[int],
    width: int,
    height: int,
    *,
    out_dir: str | Path,
    font_path: str | Path | None = None,
    font_base64: str | None = None,
    sidecar_path: str | Path | None = None,
    start_index: int = 0,
    timeout: float = 20.0,
    bridge_factory: Any = None,
    degraded: list[str] | None = None,
) -> list[str]:
    """worker action 入口：渲染并落盘到项目内目录，返回 PNG 绝对路径列表。"""
    target_dir = Path(out_dir).expanduser()
    if not target_dir.is_absolute():
        target_dir = REPO_ROOT / target_dir
    try:
        target_dir.resolve().relative_to(REPO_ROOT.resolve())
    except ValueError as error:
        raise KaraokeSkiaRenderError(
            f"原生 Skia 帧目录必须位于项目内：{target_dir}") from error
    frames = render_frames(
        track, style, times, width, height,
        font_path=font_path, font_base64=font_base64, sidecar_path=sidecar_path,
        timeout=timeout, bridge_factory=bridge_factory, degraded=degraded,
    )
    paths: list[str] = []
    offset = max(0, _integer(start_index, 0))
    for index, rgba in enumerate(frames):
        target = write_rgba_png(target_dir / f"frame_{offset + index:06d}.png", rgba, width, height)
        paths.append(str(target))
    return paths
