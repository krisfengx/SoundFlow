# -*- coding: utf-8 -*-
"""卡拉 OK 工作台的下载工具探测与代理自动探测。

只提供纯逻辑与本机探测；不复制参考项目 GPL 代码，按相同协议独立实现。
所有函数在没有外部依赖时也能安全调用，返回可展示的中文状态。
"""
from __future__ import annotations

import hashlib
import io
import os
import shutil
import socket
import subprocess
import sys
import urllib.error
import urllib.request
import zipfile
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable, Iterable

# aria2c 固定版本：与参考项目 scripts/fetch_aria2.py 同一份官方 release，
# 只信任解压后 aria2c.exe 的 SHA-256，避免下载到被替换的二进制。
ARIA2_VERSION = "1.37.0"
ARIA2_ARCHIVE = f"aria2-{ARIA2_VERSION}-win-64bit-build1"
ARIA2_URL = (
    f"https://github.com/aria2/aria2/releases/download/release-{ARIA2_VERSION}/{ARIA2_ARCHIVE}.zip"
)
ARIA2C_SHA256 = "be2099c214f63a3cb4954b09a0becd6e2e34660b886d4c898d260febfe9d70c2"
ARIA2C_EXPECTED_SIZE = 5_649_408
ARIA2_PAYLOAD_NAMES = ("aria2c.exe", "COPYING", "LICENSE.OpenSSL", "AUTHORS")
# GitHub 直连在部分网络会被断开；按顺序尝试镜像，文件仍用固定 SHA-256 校验。
ARIA2_MIRRORS = (
    "https://ghproxy.net/",
    "https://gh-proxy.com/",
    "https://ghfast.top/",
)

# 常见本地代理端口（参考项目同口径：7890 Clash / 1080 / 10809 v2ray / 10808 等）。
COMMON_PROXY_PORTS: tuple[int, ...] = (7890, 7897, 10809, 10808, 1080, 8080, 3128, 8118, 1081, 8888)

# aria2c 多连接参数：与参考项目 ytdlp_service.py 的口径一致（异步 DNS=false
# 走系统解析器避免 B 站 akamai 无 IPv6 出口、控制文件 1 秒刷新便于显示进度）。
ARIA2C_DOWNLOAD_ARGS: tuple[str, ...] = (
    "--max-tries=10",
    "--retry-wait=2",
    "--connect-timeout=10",
    "--timeout=10",
    "--async-dns=false",
    "--max-connection-per-server=16",
    "--split=16",
    "--min-split-size=1M",
    "--summary-interval=1",
)


def build_aria2c_args(
    *,
    timeout_sec: int | None = None,
    retries: int | None = None,
    connections: int | None = None,
) -> list[str]:
    """按「下载设置」里的超时/重试/并发生成 aria2c 参数。

    未传的项沿用参考项目默认值；全部做上下限夹取，避免界面填出非法值。
    """
    timeout = 10 if timeout_sec is None else max(1, min(120, int(timeout_sec)))
    tries = 10 if retries is None else max(1, min(20, int(retries)))
    conns = 16 if connections is None else max(1, min(32, int(connections)))
    return [
        f"--max-tries={tries}",
        "--retry-wait=2",
        f"--connect-timeout={timeout}",
        f"--timeout={timeout}",
        "--async-dns=false",
        f"--max-connection-per-server={conns}",
        f"--split={conns}",
        "--min-split-size=1M",
        "--summary-interval=1",
    ]


@dataclass(frozen=True)
class ProxyInfo:
    url: str
    source: str  # system | scan | manual

    @property
    def valid(self) -> bool:
        return bool(self.url) and "://" in self.url


def read_system_proxy() -> ProxyInfo | None:
    """读取环境变量与 Windows 注册表的系统代理，优先 HTTPS。"""
    for key in ("HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy"):
        value = os.environ.get(key, "").strip()
        if value and "://" in value:
            return ProxyInfo(url=value, source="system")
    if os.name == "nt":
        try:
            import winreg  # type: ignore

            with winreg.OpenKey(
                winreg.HKEY_CURRENT_USER,
                r"Software\Microsoft\Windows\CurrentVersion\Internet Settings",
            ) as key:
                enabled, _ = winreg.QueryValueEx(key, "ProxyEnable")
                server, _ = winreg.QueryValueEx(key, "ProxyServer")
            if enabled and server:
                url = str(server).strip()
                if "://" not in url:
                    url = f"http://{url}"
                return ProxyInfo(url=url, source="system")
        except (OSError, ImportError, ValueError):
            pass
    return None


def _port_open(host: str, port: int, timeout: float = 0.25) -> bool:
    try:
        with socket.create_connection((host, port), timeout=timeout):
            return True
    except OSError:
        return False


def scan_local_proxy_ports(ports: Iterable[int] = COMMON_PROXY_PORTS) -> list[int]:
    return [port for port in ports if _port_open("127.0.0.1", port)]


def detect_proxy_auto(extra_ports: Iterable[int] = ()) -> ProxyInfo | None:
    """先系统代理，再扫本地常见端口；都不通时返回 None。"""
    system = read_system_proxy()
    if system and system.valid:
        return system
    ports = tuple(dict.fromkeys((*COMMON_PROXY_PORTS, *extra_ports)))
    found = scan_local_proxy_ports(ports)
    if not found:
        return None
    return ProxyInfo(url=f"http://127.0.0.1:{found[0]}", source="scan")


def parse_manual_proxy(value: str) -> ProxyInfo | None:
    url = str(value or "").strip()
    if not url:
        return None
    if "://" not in url:
        url = f"http://{url}"
    if ":" not in url.rsplit("@", 1)[-1].split("://", 1)[-1]:
        return None
    return ProxyInfo(url=url, source="manual")


def resolve_proxy(mode: str, manual_value: str = "") -> ProxyInfo | None:
    normalized = str(mode or "").strip().lower()
    if normalized == "system":
        return read_system_proxy()
    if normalized == "auto":
        return detect_proxy_auto()
    if normalized in {"manual", "custom"}:
        return parse_manual_proxy(manual_value)
    return None


def proxy_payload(info: ProxyInfo | None) -> dict[str, Any]:
    if not info or not info.valid:
        return {}
    return {"http": info.url, "https": info.url}


def _sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _user_aria2c_dir() -> Path:
    base = os.environ.get("LOCALAPPDATA") or os.environ.get("XDG_DATA_HOME")
    root = Path(base) if base else Path.home() / ".local" / "share"
    return root / "SoundFlow" / "tools" / "aria2"


def aria2c_install_dirs() -> list[Path]:
    """可写的安装目录，按优先级排列：项目 .venv/tools/aria2 -> 旧 tools/aria2 -> 程序目录 -> 用户数据目录。"""
    project_root = Path(__file__).resolve().parents[1]
    return [
        project_root / ".venv" / "tools" / "aria2",
        project_root / "tools" / "aria2",
        Path(sys.executable).parent / "tools" / "aria2",
        _user_aria2c_dir(),
    ]


def _writable_directory(path: Path) -> bool:
    try:
        path.mkdir(parents=True, exist_ok=True)
        probe = path / ".soundflow-write-test"
        probe.write_text("", encoding="utf-8")
        probe.unlink(missing_ok=True)
        return True
    except OSError:
        return False


def _download_bytes(url: str, timeout: float) -> bytes:
    request = urllib.request.Request(url, headers={"User-Agent": f"SoundFlow/{ARIA2_VERSION}"})
    with urllib.request.urlopen(request, timeout=timeout) as response:  # noqa: S310 - 固定官方 release 地址
        return response.read()


def install_aria2c(
    timeout: float = 180,
    progress: Callable[[str], None] | None = None,
) -> tuple[str, str]:
    """下载并校验官方 aria2c，返回 (可执行文件路径, 输出)。

    已存在且哈希正确的副本直接复用；下载后只按 aria2c.exe 的 SHA-256 校验，
    哈希不符会删除文件并报错，不把未经核对的二进制留在磁盘上。
    """
    targets = aria2c_install_dirs()
    for directory in targets:
        exe = directory / "aria2c.exe"
        try:
            if exe.is_file() and _sha256(exe.read_bytes()) == ARIA2C_SHA256:
                return str(exe), f"aria2c {ARIA2_VERSION} 已存在"
        except OSError:
            continue

    if progress:
        progress(f"正在下载 aria2c {ARIA2_VERSION}…")
    archive = b""
    errors: list[str] = []
    for url in (ARIA2_URL, *(prefix + ARIA2_URL for prefix in ARIA2_MIRRORS)):
        try:
            archive = _download_bytes(url, timeout)
            break
        except urllib.error.HTTPError as exc:
            errors.append(f"HTTP {exc.code}（{url}）")
        except (urllib.error.URLError, TimeoutError, OSError) as exc:
            errors.append(f"{exc}（{url}）")
    if not archive:
        raise RuntimeError(
            "下载 aria2c 失败：GitHub 与镜像均不可用。可手动下载 "
            f"{ARIA2_URL}，解压后把 aria2c.exe 放到 .venv\\tools\\aria2。"
            f" 详情：{'；'.join(errors[-3:])}"
        )

    if progress:
        progress("正在校验 aria2c…")
    try:
        with zipfile.ZipFile(io.BytesIO(archive)) as bundle:
            names = bundle.namelist()
            payloads: dict[str, bytes] = {}
            for name in ARIA2_PAYLOAD_NAMES:
                member = next(
                    (item for item in names if item == name or item.endswith(f"/{name}")),
                    None,
                )
                if member is None:
                    raise RuntimeError(f"aria2 压缩包里找不到 {name}")
                payloads[name] = bundle.read(member)
    except zipfile.BadZipFile as exc:
        raise RuntimeError("下载到的 aria2 压缩包无效，请稍后重试") from exc

    exe_bytes = payloads["aria2c.exe"]
    if len(exe_bytes) != ARIA2C_EXPECTED_SIZE or _sha256(exe_bytes) != ARIA2C_SHA256:
        raise RuntimeError("aria2c.exe 校验失败，已放弃安装；请稍后重试或手动下载官方版本")

    for directory in targets:
        if not _writable_directory(directory):
            continue
        for name, payload in payloads.items():
            (directory / name).write_bytes(payload)
        if progress:
            progress("aria2c 已安装，正在重新探测…")
        return str(directory / "aria2c.exe"), f"aria2c {ARIA2_VERSION} 已安装到 {directory}"

    raise RuntimeError("没有可写的 aria2c 安装目录，请检查程序目录或用户数据目录权限")


def aria2c_search_dirs() -> list[Path]:
    """aria2c 的查找目录，顺序与参考项目 ytdlp_service 一致。

    优先随包/项目分发的副本（版本可控），再 PATH，最后常见安装目录。
    """
    dirs: list[Path] = []
    meipass = getattr(sys, "_MEIPASS", "")
    if meipass:
        dirs.append(Path(meipass))
    project_root = Path(__file__).resolve().parents[1]
    dirs.extend((Path(sys.executable).parent, project_root))
    locations: list[Path] = []
    # 统一环境：优先项目 .venv/tools/aria2，再兼容旧的 tools/aria2。
    locations.append(project_root / ".venv" / "tools" / "aria2")
    for base in dict.fromkeys(dirs):
        locations.append(base / "tools" / "aria2")
        locations.append(base / "build" / "vendor" / "aria2")
    locations.append(_user_aria2c_dir())
    if os.name == "nt":
        for base in (os.environ.get("LOCALAPPDATA", ""), os.environ.get("PROGRAMFILES", "")):
            if not base:
                continue
            for relative in ("aria2", "aria2c", r"scoop\shims", r"Chocolatey\bin"):
                locations.append(Path(base) / relative)
    return locations


def find_aria2c(extra_dirs: Iterable[str] = ()) -> str:
    """按配置目录 -> 随包/项目目录 -> PATH -> 常见安装目录顺序找 aria2c。"""
    names = ("aria2c.exe", "aria2c") if os.name == "nt" else ("aria2c",)
    for directory in extra_dirs:
        if not directory:
            continue
        for name in names:
            candidate = Path(directory) / name
            if candidate.is_file():
                return str(candidate)
    for directory in aria2c_search_dirs():
        for name in names:
            candidate = directory / name
            if candidate.is_file():
                return str(candidate)
    found = shutil.which("aria2c")
    return found or ""


def ytdlp_version() -> str:
    """返回已安装 yt-dlp 版本；缺失时返回空串。

    优先读发行版元数据，这样 pip 刚装完、Worker 进程尚未重新 import 时也能显示版本。
    """
    import importlib
    import importlib.metadata

    importlib.invalidate_caches()
    try:
        value = importlib.metadata.version("yt-dlp")
        if value:
            return str(value)
    except importlib.metadata.PackageNotFoundError:
        pass
    try:
        yt_dlp = importlib.import_module("yt_dlp")
        return str(getattr(yt_dlp, "version", getattr(yt_dlp, "__version__", "")) or "")
    except ImportError:
        return ""


def update_ytdlp(timeout: float = 180) -> tuple[str, str]:
    """安装或升级 yt-dlp，始终使用当前 Worker 解释器。返回 (新版本, 输出)。

    已安装时优先走 yt-dlp 自带 -U；但 -U 会访问 GitHub API 查最新版本，
    在共享网络/代理下经常被 403 rate limit 挡住。此时自动回退到
    ``pip install -U yt-dlp``（PyPI 不走 GitHub API），避免把限流错误直接抛给用户。
    缺失时 ``python -m yt_dlp -U`` 必然报 ``No module named yt_dlp``，直接走 pip。
    """
    output = ""
    if ytdlp_version():
        cmd = [sys.executable, "-m", "yt_dlp", "-U"]
        try:
            proc = subprocess.run(
                cmd, capture_output=True, text=True, encoding="utf-8", errors="replace",
                timeout=timeout, check=False,
            )
        except FileNotFoundError as exc:
            raise RuntimeError(f"无法启动 Python 更新 yt-dlp：{exc}") from exc
        output = "\n".join(part.strip() for part in (proc.stdout or "", proc.stderr or "") if part.strip())
        if proc.returncode != 0:
            # 自更新失败（常见：GitHub 403 rate limit）时回退 PyPI，成功则不算失败。
            try:
                fallback_output = _pip_install_ytdlp(timeout)
            except RuntimeError as exc:
                raise RuntimeError(
                    f"yt-dlp 更新失败：{output[-400:] or '无输出'}\n"
                    f"PyPI 回退也失败：{exc}"
                ) from exc
            output = f"{output}\n{fallback_output}".strip()
    else:
        output = _pip_install_ytdlp(timeout)
    version = ytdlp_version()
    if not version:
        version = _parse_ytdlp_update_version(output)
    return version, output[-2000:]


def _pip_install_ytdlp(timeout: float) -> str:
    """在 Worker 解释器里安装 yt-dlp；镜像源没有包时回退官方 PyPI。"""
    base = [sys.executable, "-m", "pip", "install", "--disable-pip-version-check", "-U", "yt-dlp"]
    outputs: list[str] = []
    for cmd in (base, base + ["-i", "https://pypi.org/simple"]):
        try:
            proc = subprocess.run(
                cmd, capture_output=True, text=True, encoding="utf-8", errors="replace",
                timeout=timeout, check=False,
            )
        except FileNotFoundError as exc:
            raise RuntimeError(f"无法启动 Python 更新 yt-dlp：{exc}") from exc
        text = "\n".join(part.strip() for part in (proc.stdout or "", proc.stderr or "") if part.strip())
        outputs.append(text)
        if proc.returncode == 0:
            return text
    raise RuntimeError(f"yt-dlp 更新失败：{'\n'.join(outputs)[-600:] or '无输出'}")


def _parse_ytdlp_update_version(output: str) -> str:
    for line in reversed(output.splitlines()):
        stripped = line.strip()
        if "Updating to version" in stripped:
            return stripped.split("Updating to version", 1)[1].strip(" .")
        if stripped.startswith("yt-dlp "):
            return stripped.split(" ", 1)[1].strip()
    return ""
