# -*- coding: utf-8 -*-
"""卡拉OK字幕工程的 ``.yurika`` 持久化内核。

工程只写在现有 dataRoot 约定的 ``<data_root>/editor-projects/karaoke`` 下；
所有写入都经过 schema 校验、路径越界检查与 tmp + os.replace 原子替换。
外部调用方（worker）不需要知道文件布局，只传工程名或工程路径即可。
"""
from __future__ import annotations

import json
import math
import os
import re
import tempfile
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

from _project_paths import data_root

SCHEMA_VERSION = 1
PROJECT_EXTENSION = ".yurika"
PROJECTS_SUBDIR = Path("editor-projects") / "karaoke"
BACKUP_SUBDIR = "backups"
DEFAULT_BACKUP_KEEP = 5
MAX_NAME_LENGTH = 120

_BACKGROUND_TYPES = frozenset({"color", "image", "video", "sequence", "none"})
_UNSAFE_NAME = re.compile(r'[\\/:*?"<>|\r\n]+')


class ProjectError(ValueError):
    """工程格式、schema 或路径越界错误。"""


def projects_dir() -> Path:
    """当前 dataRoot 下的卡拉OK工程目录。"""
    return data_root() / PROJECTS_SUBDIR


def backups_dir() -> Path:
    return projects_dir() / BACKUP_SUBDIR


def safe_project_name(name: Any) -> str:
    """把界面工程名转成安全的 ``.yurika`` 文件名。"""
    stem = _UNSAFE_NAME.sub("_", str(name or "")).strip().strip(".")
    stem = stem[:MAX_NAME_LENGTH] or "untitled"
    return stem if stem.lower().endswith(PROJECT_EXTENSION) else stem + PROJECT_EXTENSION


def _resolve_within(candidate: Path, root: Path) -> Path:
    base = root.resolve()
    resolved = (base / candidate if not candidate.is_absolute() else candidate).resolve()
    try:
        resolved.relative_to(base)
    except ValueError as exc:
        raise ProjectError(f"工程路径越界：{candidate}") from exc
    return resolved


def resolve_project_path(path: str | os.PathLike[str]) -> Path:
    """解析工程路径；相对路径基于工程目录，绝对路径也必须位于工程目录内。"""
    candidate = Path(path)
    resolved = _resolve_within(candidate, projects_dir())
    if resolved.suffix.lower() != PROJECT_EXTENSION:
        raise ProjectError(f"工程文件必须使用 {PROJECT_EXTENSION} 扩展名：{path}")
    return resolved


def project_path(name: str) -> Path:
    """由工程名得到工程目录下的绝对路径。"""
    return projects_dir() / safe_project_name(name)


def _reject_constant(value: str) -> None:
    raise ProjectError(f"工程 JSON 不允许 {value}")


def _is_number(value: Any) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool) and math.isfinite(value)


def _require_record(value: Any, label: str) -> dict[str, Any]:
    if not isinstance(value, dict):
        raise ProjectError(f"{label} 必须是对象")
    return value


def _require_text(value: Any, label: str, *, max_length: int = MAX_NAME_LENGTH) -> str:
    if not isinstance(value, str) or not value.strip():
        raise ProjectError(f"{label} 必须是非空字符串")
    if len(value) > max_length:
        raise ProjectError(f"{label} 超出长度限制 {max_length}")
    return value


def _require_number(value: Any, label: str, *, positive: bool = False) -> float:
    if not _is_number(value) or (positive and value <= 0):
        raise ProjectError(f"{label} 必须是{'正数' if positive else '有限数字'}")
    return float(value)


def validate_project(data: Any) -> dict[str, Any]:
    """校验 ``.yurika`` schema，返回不共享引用的规范化副本。"""
    project = _require_record(data, "工程")
    version = project.get("version")
    if isinstance(version, bool) or not isinstance(version, int) or version != SCHEMA_VERSION:
        raise ProjectError(f"不支持的工程版本：{version!r}（期望 {SCHEMA_VERSION}）")
    _require_text(project.get("name"), "工程 name")

    track = _require_record(project.get("track"), "工程 track")
    _require_text(track.get("id"), "track.id")
    _require_text(track.get("name"), "track.name", max_length=MAX_NAME_LENGTH * 4)
    lines = track.get("lines")
    roles = track.get("roles")
    if not isinstance(lines, list) or not isinstance(roles, list):
        raise ProjectError("track.lines 与 track.roles 必须是数组")
    for index, line in enumerate(lines):
        entry = _require_record(line, f"track.lines[{index}]")
        _require_text(entry.get("id"), f"track.lines[{index}].id")
        if not isinstance(entry.get("chars"), list):
            raise ProjectError(f"track.lines[{index}].chars 必须是数组")
        _require_number(entry.get("start"), f"track.lines[{index}].start")
        _require_number(entry.get("end"), f"track.lines[{index}].end")
        for char_index, char in enumerate(entry["chars"]):
            item = _require_record(char, f"track.lines[{index}].chars[{char_index}]")
            if not isinstance(item.get("char"), str):
                raise ProjectError(f"track.lines[{index}].chars[{char_index}].char 必须是字符串")
            _require_number(item.get("start"), f"chars[{char_index}].start")
            _require_number(item.get("end"), f"chars[{char_index}].end")
    for index, role in enumerate(roles):
        entry = _require_record(role, f"track.roles[{index}]")
        _require_text(entry.get("id"), f"track.roles[{index}].id")
        _require_text(entry.get("name"), f"track.roles[{index}].name")

    style = _require_record(project.get("style"), "工程 style")
    _require_text(style.get("fontFamily"), "style.fontFamily")
    _require_number(style.get("fontSize"), "style.fontSize", positive=True)

    background = _require_record(project.get("background"), "工程 background")
    if background.get("type") not in _BACKGROUND_TYPES:
        raise ProjectError(f"不支持的 background.type：{background.get('type')!r}")
    if not isinstance(background.get("value"), str):
        raise ProjectError("background.value 必须是字符串")

    project_roles = project.get("roles")
    if not isinstance(project_roles, list):
        raise ProjectError("工程 roles 必须是数组")
    for index, role in enumerate(project_roles):
        entry = _require_record(role, f"roles[{index}]")
        _require_text(entry.get("id"), f"roles[{index}].id")
        _require_text(entry.get("name"), f"roles[{index}].name")

    timeline = _require_record(project.get("timeline"), "工程 timeline")
    _require_number(timeline.get("fps"), "timeline.fps", positive=True)
    _require_number(timeline.get("width"), "timeline.width", positive=True)
    _require_number(timeline.get("height"), "timeline.height", positive=True)

    try:
        return json.loads(json.dumps(project, ensure_ascii=False, allow_nan=False))
    except (TypeError, ValueError) as exc:
        raise ProjectError(f"工程包含无法序列化的值：{exc}") from exc


def _write_atomic(path: Path, data: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    payload = json.dumps(data, ensure_ascii=False, indent=2, allow_nan=False) + "\n"
    descriptor, temporary = tempfile.mkstemp(
        prefix=f".{path.name}.", suffix=".tmp", dir=str(path.parent)
    )
    try:
        with os.fdopen(descriptor, "w", encoding="utf-8", newline="\n") as stream:
            stream.write(payload)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, path)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


def save_project(
    path: str | os.PathLike[str],
    data: dict[str, Any],
    *,
    backup: bool = False,
    backup_keep: int = DEFAULT_BACKUP_KEEP,
) -> dict[str, Any]:
    """校验并原子保存工程；``backup=True`` 时同时轮转一份备份。"""
    target = resolve_project_path(path)
    project = validate_project(data)
    project["updatedAt"] = datetime.now(timezone.utc).isoformat(timespec="milliseconds")
    _write_atomic(target, project)
    if backup:
        auto_backup(target, project, keep=backup_keep)
    return project


def load_project(path: str | os.PathLike[str]) -> dict[str, Any]:
    """读取并校验工程；坏文件抛 ProjectError，不返回半截数据。"""
    target = resolve_project_path(path)
    try:
        content = target.read_text(encoding="utf-8")
    except OSError as exc:
        raise ProjectError(f"无法读取工程文件：{target}（{exc}）") from exc
    try:
        raw = json.loads(content, parse_constant=_reject_constant)
    except (json.JSONDecodeError, ProjectError) as exc:
        raise ProjectError(f"工程文件不是合法 JSON：{target}（{exc}）") from exc
    return validate_project(raw)


def auto_backup(
    path: str | os.PathLike[str],
    data: dict[str, Any],
    *,
    keep: int = DEFAULT_BACKUP_KEEP,
) -> Path:
    """把工程快照写入 backups/ 并保留最近 ``keep`` 份。"""
    source = resolve_project_path(path)
    project = validate_project(data)
    root = backups_dir().resolve()
    keep = max(1, int(keep))
    stamp = datetime.now(timezone.utc).strftime("%Y%m%dT%H%M%S%fZ")
    target = root / f"{source.stem}.{stamp}-{uuid.uuid4().hex[:6]}{PROJECT_EXTENSION}"
    target = _resolve_within(target, root)
    _write_atomic(target, project)

    backups = sorted(
        root.glob(f"{source.stem}.*{PROJECT_EXTENSION}"),
        key=lambda item: item.name,
        reverse=True,
    )
    for stale in backups[keep:]:
        try:
            stale.unlink()
        except OSError:
            pass
    return target


def list_projects() -> list[dict[str, Any]]:
    """列出工程目录中的 ``.yurika`` 文件，坏文件标记 invalid 而不中断。"""
    root = projects_dir()
    if not root.is_dir():
        return []
    result: list[dict[str, Any]] = []
    for path in root.glob(f"*{PROJECT_EXTENSION}"):
        try:
            project = load_project(path)
            valid = True
            name = str(project.get("name") or path.stem)
        except ProjectError:
            valid = False
            name = path.stem
        stat = path.stat()
        result.append({
            "name": name,
            "path": str(path),
            "file": path.name,
            "size": stat.st_size,
            "mtime": stat.st_mtime,
            "valid": valid,
        })
    return sorted(result, key=lambda item: item["mtime"], reverse=True)
