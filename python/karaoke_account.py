# -*- coding: utf-8 -*-
"""卡拉 OK 下载步骤的账号登录与 Cookie 管理。

设计约束
--------
* 只写项目内目录：默认 ``<repo>/data/settings/karaoke/``，外部路径只能作为
  导入源读取；显式写入路径也必须在 ``PROJECT_ROOT`` 内；
* 按参考项目的公开行为实现：Bilibili 二维码生成/轮询 API、Netscape Cookie
  文件、Set-Cookie/redirect_url 合并、YouTube Netscape 导入与
  cookies-from-browser；
* 所有网络访问走可注入的 ``_open``，单测无需联网。

worker action 注册和 yt-dlp ``--cookies`` 接入由调用方完成：
``cookie_path_for_download()`` 返回 Bilibili + YouTube 合并后的 Netscape 文件。
"""
from __future__ import annotations

import base64
import email.utils
import hashlib
import http.cookiejar
import http.cookies
import json
import os
import shutil
import subprocess
import tempfile
import time
import urllib.parse
import urllib.request
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Callable

PROJECT_ROOT = Path(__file__).resolve().parents[1]
COOKIE_RELATIVE_PATH = Path("data") / "settings" / "karaoke" / "bilibili_cookies.txt"
YOUTUBE_COOKIE_RELATIVE_PATH = Path("data") / "settings" / "karaoke" / "youtube_cookies.txt"
COMBINED_COOKIE_RELATIVE_PATH = Path("data") / "settings" / "karaoke" / "cookies.txt"
ENV_COOKIE_PATH = "SOUNDFLOW_KARAOKE_COOKIE_PATH"

SOURCE_BILIBILI = "bilibili"
SOURCE_YOUTUBE = "youtube"

BILIBILI_QR_GENERATE_URL = "https://passport.bilibili.com/x/passport-login/web/qrcode/generate"
BILIBILI_QR_POLL_URL = "https://passport.bilibili.com/x/passport-login/web/qrcode/poll"
BILIBILI_NAV_URL = "https://api.bilibili.com/x/web-interface/nav"
QR_IMAGE_API = "https://api.qrserver.com/v1/create-qr-code/?size=240x240&data={data}"
IMPORTANT_COOKIE_NAMES = ("SESSDATA", "bili_jct", "DedeUserID", "DedeUserID__ckMd5", "sid")
YOUTUBE_AUTH_COOKIES = {"SAPISID", "__Secure-1PAPISID", "__Secure-3PAPISID"}
YOUTUBE_BROWSERS = {
    "firefox", "chrome", "chromium", "edge", "brave", "vivaldi", "opera", "safari",
}

try:  # 与歌词/下载 worker 共享同一套 CA 发现逻辑，缺失时不影响本模块导入
    from worker_https import build_ssl_context as _shared_ssl_context
except Exception:  # pragma: no cover - 独立导入场景
    _shared_ssl_context = None


def _ssl_context():
    if _shared_ssl_context is not None:
        try:
            return _shared_ssl_context()
        except Exception:
            pass
    try:
        import ssl

        return ssl.create_default_context()
    except Exception:  # pragma: no cover
        return None


def _within(path: Path, root: Path) -> bool:
    try:
        path.resolve().relative_to(root.resolve())
        return True
    except (OSError, ValueError):
        return False


def _normalize_platform(platform: str | None) -> str:
    text = str(platform or "").strip().lower()
    if text in {"youtube", "yt", "y"}:
        return SOURCE_YOUTUBE
    return SOURCE_BILIBILI


def resolved_cookie_path(platform: str = SOURCE_BILIBILI) -> Path:
    """返回项目内的 Cookie 路径；越界配置直接拒绝，不静默改写。"""
    platform = _normalize_platform(platform)
    if platform == SOURCE_YOUTUBE:
        return PROJECT_ROOT / YOUTUBE_COOKIE_RELATIVE_PATH
    configured = os.environ.get(ENV_COOKIE_PATH, "").strip()
    if configured:
        candidate = Path(configured).expanduser()
        if not candidate.is_absolute():
            candidate = PROJECT_ROOT / candidate
        if not _within(candidate, PROJECT_ROOT):
            raise ValueError("Bilibili Cookie 路径必须位于项目目录内")
        return candidate
    return PROJECT_ROOT / COOKIE_RELATIVE_PATH


def _project_cookie_path(cookie_path: str | Path) -> Path:
    candidate = Path(cookie_path).expanduser()
    if not candidate.is_absolute():
        candidate = PROJECT_ROOT / candidate
    if not _within(candidate, PROJECT_ROOT):
        raise ValueError("Cookie 路径必须位于项目目录内")
    return candidate


def _coerce_int(*values: Any) -> int | None:
    for value in values:
        if value is None or value == "":
            continue
        try:
            return int(value)
        except (TypeError, ValueError):
            continue
    return None


def _first_text(*values: Any) -> str:
    for value in values:
        if value is None:
            continue
        text = str(value).strip()
        if text:
            return text
    return ""


def _parse_cookie_expires(raw: Any) -> int | None:
    if raw is None or raw == "":
        return None
    if isinstance(raw, (int, float)):
        return int(raw) or None
    text = str(raw).strip()
    if text.isdigit():
        return int(text) or None
    try:
        parsed = email.utils.parsedate_tz(text)
        return int(email.utils.mktime_tz(parsed)) if parsed else None
    except (TypeError, ValueError, OverflowError):
        return None


def _valid_expiry(expires: int | None) -> bool:
    return not expires or expires <= 0 or expires > int(time.time())


def _header_values(headers: Any, name: str) -> list[str]:
    if headers is None:
        return []
    getter = getattr(headers, "get_all", None)
    if callable(getter):
        values = getter(name) or []
    elif isinstance(headers, dict):
        value = headers.get(name) or headers.get(name.lower())
        values = value if isinstance(value, list) else [value]
    else:
        getter = getattr(headers, "get", None)
        value = getter(name) if callable(getter) else None
        values = value if isinstance(value, list) else [value]
    return [str(item) for item in values if item]


def _image_data_url(data: bytes, default: str = "image/jpeg") -> str:
    if not data:
        return ""
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        mime = "image/png"
    elif data.startswith(b"\xff\xd8\xff"):
        mime = "image/jpeg"
    elif data.startswith((b"GIF87a", b"GIF89a")):
        mime = "image/gif"
    elif len(data) >= 12 and data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        mime = "image/webp"
    else:
        mime = default
    return f"data:{mime};base64," + base64.b64encode(data).decode("ascii")


@dataclass(slots=True)
class QrLoginTicket:
    login_url: str
    qrcode_key: str
    image_bytes: bytes = b""

    def payload(self) -> dict[str, Any]:
        return {
            "loginUrl": self.login_url,
            "qrcodeKey": self.qrcode_key,
            "imageDataUrl": _image_data_url(self.image_bytes, "image/png"),
        }


@dataclass(slots=True)
class QrLoginStatus:
    code: int
    message: str
    success: bool = False

    def as_dict(self) -> dict[str, Any]:
        return {"code": self.code, "message": self.message, "success": self.success}


@dataclass(slots=True)
class AccountProfile:
    nickname: str
    avatar_url: str = ""
    avatar_bytes: bytes = b""
    uid: str = ""
    level: int | None = None

    def as_dict(self) -> dict[str, Any]:
        return {
            "nickname": self.nickname,
            "avatarUrl": self.avatar_url,
            "avatarDataUrl": _image_data_url(self.avatar_bytes),
            "uid": self.uid,
            "level": self.level,
        }


@dataclass(slots=True)
class AccountStatus:
    loggedIn: bool
    label: str
    message: str
    expiresAt: int | None = None
    profile: AccountProfile | None = None
    platform: str = SOURCE_BILIBILI
    nickname: str = ""
    avatar_url: str = ""
    verified: bool = False

    def as_dict(self) -> dict[str, Any]:
        return {
            "loggedIn": self.loggedIn,
            "label": self.label,
            "message": self.message,
            "expiresAt": self.expiresAt,
            "cookiePath": cookie_path_for_download(),
            "platform": self.platform,
            "nickname": self.nickname,
            "avatarUrl": self.avatar_url,
            "verified": self.verified,
            "profile": self.profile.as_dict() if self.profile is not None else None,
        }


@dataclass(slots=True)
class YouTubeStatus:
    status: str
    loggedIn: bool
    label: str
    message: str

    def as_dict(self) -> dict[str, Any]:
        return {
            "status": self.status,
            "loggedIn": self.loggedIn,
            "label": self.label,
            "message": self.message,
            "cookiePath": youtube_cookie_path_for_download(),
            "platform": SOURCE_YOUTUBE,
        }


def _fallback_message(code: int) -> str:
    if code == 86101:
        return "尚未扫码，请在手机上打开 Bilibili 扫描二维码"
    if code == 86090:
        return "已扫码，请在手机上确认登录"
    if code == 86038:
        return "二维码已过期，请重新扫码"
    return "登录状态未知，请重试"


def _inspect_cookie_file(path: Path) -> AccountStatus:
    if not path.is_file():
        return AccountStatus(False, "未登录", "尚未保存 Bilibili 登录信息")
    try:
        text = path.read_text(encoding="utf-8", errors="ignore")
    except OSError as exc:
        return AccountStatus(False, "检测失败", f"无法读取 Cookie 文件：{exc}")

    expired_seen = False
    for line in text.splitlines():
        stripped = line.strip()
        if stripped.startswith("#HttpOnly_"):
            stripped = stripped[len("#HttpOnly_"):]
        parts = stripped.split("\t")
        if len(parts) < 7 or stripped.startswith("#"):
            continue
        domain, _flag, cookie_path, _secure, expires_raw, name, value = parts[:7]
        if "bilibili" not in domain.lower() or name.strip() != "SESSDATA" or not value.strip():
            continue
        if cookie_path.strip() not in ("", "/"):
            continue
        expires = _coerce_int(expires_raw)
        if expires and expires > 0 and expires <= int(time.time()):
            expired_seen = True
            continue
        return AccountStatus(True, "已登录", "Bilibili 登录有效，下载时将使用此 Cookie", expires)
    if expired_seen:
        return AccountStatus(False, "登录已过期", "请重新扫码登录")
    return AccountStatus(False, "未登录", "Cookie 文件中没有有效的 SESSDATA")


def _atomic_save_jar(jar: http.cookiejar.MozillaCookieJar, target: Path) -> Path:
    target.parent.mkdir(parents=True, exist_ok=True)
    handle, temp_name = tempfile.mkstemp(
        prefix=f"{target.stem}-", suffix=".tmp", dir=str(target.parent)
    )
    os.close(handle)
    temp_path = Path(temp_name)
    try:
        for cookie in jar:
            cookie.discard = False
        jar.filename = str(temp_path)
        jar.save(ignore_discard=True, ignore_expires=True)
        os.replace(temp_path, target)
    finally:
        temp_path.unlink(missing_ok=True)
    return target


def _load_jar(path: Path) -> http.cookiejar.MozillaCookieJar:
    jar = http.cookiejar.MozillaCookieJar(str(path))
    if path.is_file():
        try:
            jar.load(ignore_discard=True, ignore_expires=True)
        except (OSError, ValueError, http.cookiejar.LoadError):
            pass
    return jar


class CookieStore:
    """Netscape Cookie 文件的项目内存储；不碰用户目录。"""

    def __init__(self, cookie_path: str | Path | None = None, *, platform: str = SOURCE_BILIBILI) -> None:
        self.platform = _normalize_platform(platform)
        self._path = resolved_cookie_path(self.platform) if cookie_path is None else _project_cookie_path(cookie_path)

    @property
    def path(self) -> Path:
        return self._path

    def jar(self) -> http.cookiejar.MozillaCookieJar:
        return _load_jar(self._path)

    def save(self, jar: http.cookiejar.CookieJar) -> Path:
        if not isinstance(jar, http.cookiejar.MozillaCookieJar):
            converted = http.cookiejar.MozillaCookieJar()
            for cookie in jar:
                converted.set_cookie(cookie)
            jar = converted
        path = _atomic_save_jar(jar, self._path)
        rebuild_combined_cookie_file()
        return path

    def delete(self) -> bool:
        removed = False
        for path in (self._path, self._path.with_suffix(".verified")):
            if path.is_file():
                try:
                    path.unlink()
                    removed = True
                except OSError:
                    pass
        rebuild_combined_cookie_file()
        return removed

    def status(self) -> AccountStatus:
        return _inspect_cookie_file(self._path)


class BilibiliAccountClient:
    """扫码登录与账号资料读取；``_open`` 可注入，测试全程离线。"""

    def __init__(
        self,
        store: CookieStore | None = None,
        *,
        opener_factory: Callable[[http.cookiejar.CookieJar], Any] | None = None,
        timeout: float = 20,
    ) -> None:
        self.store = store or CookieStore()
        self._jar = self.store.jar()
        self._timeout = timeout
        factory = opener_factory or self._default_opener
        self._opener = factory(self._jar)

    @staticmethod
    def _default_opener(jar: http.cookiejar.CookieJar) -> Any:
        handlers: list[Any] = [urllib.request.HTTPCookieProcessor(jar)]
        context = _ssl_context()
        if context is not None:
            handlers.insert(0, urllib.request.HTTPSHandler(context=context))
        return urllib.request.build_opener(*handlers)

    def _request(self, url: str) -> urllib.request.Request:
        return urllib.request.Request(
            url,
            headers={
                "User-Agent": "Mozilla/5.0",
                "Referer": "https://www.bilibili.com/",
            },
        )

    def _open(self, url: str, *, with_cookies: bool = True) -> Any:
        opener = self._opener if with_cookies else self._default_opener(self._jar)
        return opener.open(self._request(url), timeout=self._timeout)

    def _read_json(self, response: Any) -> dict[str, Any]:
        raw = response.read()
        if isinstance(raw, bytes):
            raw = raw.decode("utf-8", errors="ignore")
        payload = json.loads(raw or "{}")
        return payload if isinstance(payload, dict) else {}

    def request_qr_ticket(self) -> QrLoginTicket:
        with self._open(BILIBILI_QR_GENERATE_URL) as response:
            payload = self._read_json(response)
        data = payload.get("data") if isinstance(payload.get("data"), dict) else {}
        login_url = str(data.get("url") or "")
        qrcode_key = str(data.get("qrcode_key") or "")
        if not login_url or not qrcode_key:
            raise RuntimeError("Bilibili 未返回有效的二维码登录信息")
        return QrLoginTicket(login_url, qrcode_key, self._fetch_qr_image(login_url))

    def _fetch_qr_image(self, login_url: str) -> bytes:
        url = QR_IMAGE_API.format(data=urllib.parse.quote(login_url, safe=""))
        try:
            with self._open(url, with_cookies=False) as response:
                return response.read()
        except Exception:
            return b""

    def poll_login(self, qrcode_key: str, *, persist: bool = True) -> QrLoginStatus:
        key = str(qrcode_key or "").strip()
        if not key:
            raise ValueError("缺少 qrcodeKey")
        query = urllib.parse.urlencode({"qrcode_key": key})
        with self._open(f"{BILIBILI_QR_POLL_URL}?{query}") as response:
            payload = self._read_json(response)
            headers = response.headers
        data = payload.get("data") if isinstance(payload.get("data"), dict) else {}
        code_value = _coerce_int(data.get("code"), payload.get("code"))
        code = -1 if code_value is None else code_value
        message = _first_text(data.get("message"), payload.get("message"))
        if code != 0:
            return QrLoginStatus(code, message or _fallback_message(code), False)

        self._merge_set_cookie_headers(headers)
        redirect_url = str(data.get("url") or "")
        self._merge_redirect_url(redirect_url)
        if not self._has_sessdata():
            return QrLoginStatus(-2, "登录成功但未获取到 SESSDATA，请重新扫码", False)
        if persist:
            self.store.save(self._jar)
        return QrLoginStatus(0, "登录成功", True)

    def fetch_profile(self) -> AccountProfile | None:
        """参考项目的 nav 探测；失败时返回 None，不影响本地 Cookie 状态。"""
        with self._open(BILIBILI_NAV_URL) as response:
            payload = self._read_json(response)
        data = payload.get("data") if isinstance(payload.get("data"), dict) else {}
        if not data.get("isLogin"):
            return None
        avatar_url = str(data.get("face") or "")
        return AccountProfile(
            nickname=str(data.get("uname") or "Bilibili 用户"),
            avatar_url=avatar_url,
            avatar_bytes=self._fetch_bytes(avatar_url),
            uid=str(data.get("mid") or ""),
            level=_coerce_int(data.get("level")),
        )

    def _fetch_bytes(self, url: str) -> bytes:
        if not url:
            return b""
        try:
            with self._open(url, with_cookies=False) as response:
                return response.read()
        except Exception:
            return b""

    def _merge_set_cookie_headers(self, headers: Any) -> None:
        parser = http.cookies.SimpleCookie()
        for raw in _header_values(headers, "Set-Cookie"):
            try:
                parser.load(raw)
            except http.cookies.CookieError:
                continue
        for name in IMPORTANT_COOKIE_NAMES:
            morsel = parser.get(name)
            if morsel is None or not morsel.value:
                continue
            self._set_cookie(
                name,
                morsel.value,
                domain=str(morsel.get("domain") or ".bilibili.com"),
                path=str(morsel.get("path") or "/"),
                expires=_parse_cookie_expires(morsel.get("expires")),
                secure=bool(morsel.get("secure")),
                http_only=bool(morsel.get("httponly")) or name == "SESSDATA",
            )

    def _merge_redirect_url(self, redirect_url: str) -> None:
        if not redirect_url:
            return
        query = urllib.parse.parse_qs(urllib.parse.urlparse(redirect_url).query, keep_blank_values=False)
        expires_values = query.get("Expires") or []
        expires = _parse_cookie_expires(expires_values[0]) if expires_values else None
        for name in IMPORTANT_COOKIE_NAMES:
            values = query.get(name) or []
            if not values or not values[0]:
                continue
            self._set_cookie(name, values[0], expires=expires, http_only=name == "SESSDATA")

    def _set_cookie(
        self,
        name: str,
        value: str,
        *,
        domain: str = ".bilibili.com",
        path: str = "/",
        expires: int | None = None,
        secure: bool = True,
        http_only: bool = False,
    ) -> None:
        cookie = http.cookiejar.Cookie(
            version=0,
            name=name,
            value=value,
            port=None,
            port_specified=False,
            domain=domain,
            domain_specified=True,
            domain_initial_dot=domain.startswith("."),
            path=path,
            path_specified=True,
            secure=secure,
            expires=expires,
            discard=False,
            comment=None,
            comment_url=None,
            # MozillaCookieJar 保存前缀时匹配的是标准库常量 "HTTPOnly"。
            rest={"HTTPOnly": None} if http_only else {},
            rfc2109=False,
        )
        self._jar.set_cookie(cookie)

    def _has_sessdata(self) -> bool:
        return any(
            cookie.name == "SESSDATA"
            and cookie.value
            and "bilibili" in cookie.domain.lower()
            and _valid_expiry(cookie.expires)
            for cookie in self._jar
        )


def _youtube_domain(domain: str) -> bool:
    host = str(domain or "").lstrip(".").lower()
    return host == "youtube.com" or host.endswith(".youtube.com")


def _youtube_auth_digest(jar: http.cookiejar.CookieJar) -> str:
    entries = sorted(
        (cookie.domain, cookie.path, cookie.name, cookie.value)
        for cookie in jar
        if _youtube_domain(cookie.domain)
        and cookie.name in YOUTUBE_AUTH_COOKIES
        and cookie.value
        and (cookie.expires in (None, 0) or not cookie.is_expired())
    )
    return hashlib.sha256(json.dumps(entries).encode("utf-8")).hexdigest() if entries else ""


def youtube_account_status() -> YouTubeStatus:
    path = resolved_cookie_path(SOURCE_YOUTUBE)
    if not path.is_file():
        return YouTubeStatus("未登录", False, "未登录", "尚未保存 YouTube 登录 Cookie")
    jar = _load_jar(path)
    digest = _youtube_auth_digest(jar)
    if not digest:
        return YouTubeStatus("未登录", False, "未登录", "Cookie 文件中没有有效的 YouTube 登录 Cookie")
    # 仅按 SAPISID / __Secure-1PAPISID / __Secure-3PAPISID 存在性判定，
    # 不做在线账号验证，因此始终明确标注为待验证。
    return YouTubeStatus(
        "已导入，待验证", True, "已导入，待验证",
        "YouTube Cookie 已导入（未进行在线账号验证），下载时由 yt-dlp 使用此 Cookie",
    )


def import_youtube_cookie_file(source: str | Path, *, verified: bool = False) -> Path:
    """导入任意浏览器的 Netscape cookies.txt；失败时保留原有 Cookie。"""
    source_path = Path(source).expanduser()
    if not source_path.is_file():
        raise ValueError("Cookie 文件不存在")
    incoming = http.cookiejar.MozillaCookieJar(str(source_path))
    try:
        incoming.load(ignore_discard=True, ignore_expires=True)
    except (OSError, ValueError, http.cookiejar.LoadError) as exc:
        raise ValueError("无法读取 Cookie 文件，请选择 Netscape 格式的 cookies.txt。") from exc

    jar = http.cookiejar.MozillaCookieJar()
    for cookie in incoming:
        # 浏览器导出/yt-dlp 用 0 表示会话 Cookie；stdlib 会把它当成 1970 年过期。
        if cookie.expires == 0:
            cookie.expires = None
        if _youtube_domain(cookie.domain) and not cookie.is_expired():
            cookie.discard = False
            jar.set_cookie(cookie)
    digest = _youtube_auth_digest(jar)
    if not digest:
        raise ValueError("文件中没有有效的 YouTube 登录 Cookie，请登录后重新导出。")

    target = resolved_cookie_path(SOURCE_YOUTUBE)
    _atomic_save_jar(jar, target)
    marker = target.with_suffix(".verified")
    try:
        marker.unlink(missing_ok=True)
        if verified:
            marker.write_text(digest, encoding="ascii")
    except OSError:
        pass
    rebuild_combined_cookie_file()
    return target


def import_youtube_cookie_from_browser(browser: str) -> Path:
    """用 yt-dlp 的 cookies-from-browser 导出到项目内；仅接受已知浏览器名。"""
    name = str(browser or "").strip().lower()
    if name not in YOUTUBE_BROWSERS:
        raise ValueError("不支持的浏览器，请从列表中选择。")
    target = resolved_cookie_path(SOURCE_YOUTUBE)
    target.parent.mkdir(parents=True, exist_ok=True)
    temp_dir = PROJECT_ROOT / "data" / "temp"
    temp_dir.mkdir(parents=True, exist_ok=True)

    with tempfile.TemporaryDirectory(prefix="youtube-browser-", dir=str(temp_dir)) as scratch:
        candidate = Path(scratch) / "cookies.txt"
        try:
            from yt_dlp import YoutubeDL
        except ModuleNotFoundError:
            YoutubeDL = None
        if YoutubeDL is not None:
            options = {
                "quiet": True,
                "no_warnings": True,
                "skip_download": True,
                "cookiesfrombrowser": (name,),
            }
            try:
                with YoutubeDL(options) as ydl:
                    ydl.cookiejar.save(str(candidate), ignore_discard=True, ignore_expires=True)
            except Exception as exc:  # noqa: BLE001
                raise RuntimeError(f"从浏览器导入 Cookie 失败：{exc}") from exc
        else:
            cli = shutil.which("yt-dlp")
            if not cli:
                raise RuntimeError("未找到 yt-dlp。请安装 yt-dlp 后再导入浏览器 Cookie。")
            command = [
                cli, "--cookies-from-browser", name, "--cookies", str(candidate),
                "--skip-download", "--dump-single-json", "--no-warnings", "--no-update",
                "https://www.youtube.com/",
            ]
            kwargs: dict[str, Any] = {}
            if os.name == "nt":
                kwargs["creationflags"] = getattr(subprocess, "CREATE_NO_WINDOW", 0)
            try:
                completed = subprocess.run(
                    command, capture_output=True, text=True, encoding="utf-8",
                    errors="ignore", check=False, timeout=60, **kwargs,
                )
            except (OSError, subprocess.SubprocessError) as exc:
                raise RuntimeError(f"从浏览器导入 Cookie 失败：{exc}") from exc
            if completed.returncode != 0 and not candidate.is_file():
                message = completed.stderr.strip() or completed.stdout.strip() or "yt-dlp 导入失败"
                raise RuntimeError(message)
        if not candidate.is_file() or candidate.stat().st_size <= 0:
            raise RuntimeError("未能从浏览器导入有效 Cookie。请确认浏览器中已登录 YouTube。")
        return import_youtube_cookie_file(candidate)


def rebuild_combined_cookie_file() -> Path | None:
    """合并两平台 Cookie，供 worker 无差别传给 yt-dlp ``--cookies``。"""
    target = PROJECT_ROOT / COMBINED_COOKIE_RELATIVE_PATH
    combined = http.cookiejar.MozillaCookieJar()
    for platform in (SOURCE_BILIBILI, SOURCE_YOUTUBE):
        source = resolved_cookie_path(platform)
        if not source.is_file():
            continue
        for cookie in _load_jar(source):
            cookie.discard = False
            combined.set_cookie(cookie)
    if not any(True for _ in combined):
        target.unlink(missing_ok=True)
        return None
    return _atomic_save_jar(combined, target)


def cookie_path_for_download(url: str = "") -> str:
    """yt-dlp ``--cookies`` 用；无 Cookie 时返回空串以允许匿名下载。"""
    text = str(url or "").lower()
    if text:
        platform = SOURCE_YOUTUBE if "youtube.com" in text or "youtu.be" in text else SOURCE_BILIBILI
        path = resolved_cookie_path(platform)
        return str(path) if path.is_file() else ""
    combined = rebuild_combined_cookie_file()
    return str(combined) if combined is not None and combined.is_file() else ""


def youtube_cookie_path_for_download() -> str:
    path = resolved_cookie_path(SOURCE_YOUTUBE)
    return str(path) if path.is_file() else ""


def qr_ticket() -> QrLoginTicket:
    return BilibiliAccountClient().request_qr_ticket()


def poll_login(qrcode_key: str) -> QrLoginStatus:
    return BilibiliAccountClient().poll_login(qrcode_key)


def account_status() -> AccountStatus:
    return CookieStore().status()


def fetch_bilibili_profile(client: BilibiliAccountClient | None = None) -> AccountProfile | None:
    return (client or BilibiliAccountClient()).fetch_profile()


def logout(platform: str = SOURCE_BILIBILI) -> bool:
    return CookieStore(platform=platform).delete()


# worker action 可直接映射的 JSON 载荷；二进制二维码以 data URL 传出。
def qr_ticket_payload() -> dict[str, Any]:
    return qr_ticket().payload()


def poll_login_payload(qrcode_key: str) -> dict[str, Any]:
    return poll_login(qrcode_key).as_dict()


def account_status_payload(*, include_profile: bool = True) -> dict[str, Any]:
    status = account_status()
    if status.loggedIn and include_profile:
        try:
            profile = fetch_bilibili_profile()
        except Exception:  # noqa: BLE001 — 资料获取失败不应让本地登录状态变成错误
            profile = None
        status.profile = profile
        status.verified = profile is not None
        if profile is not None:
            status.nickname = profile.nickname
            status.avatar_url = profile.avatar_url
            status.message = "Bilibili 登录有效，账号身份已验证"
        else:
            status.message = "Bilibili Cookie 本地有效，账号身份未验证"
    data = status.as_dict()
    youtube = youtube_account_status().as_dict()
    data["youtube"] = youtube
    data["platforms"] = {
        SOURCE_BILIBILI: {key: value for key, value in data.items() if key != "youtube" and key != "platforms"},
        SOURCE_YOUTUBE: youtube,
    }
    return data


def logout_payload(platform: str = SOURCE_BILIBILI) -> dict[str, Any]:
    platform = _normalize_platform(platform)
    return {
        "loggedOut": logout(platform),
        "platform": platform,
        "cookiePath": cookie_path_for_download(),
    }


def youtube_import_file_payload(payload: dict[str, Any] | None = None) -> dict[str, Any]:
    payload = payload or {}
    source = _first_text(payload.get("path"), payload.get("source"), payload.get("filePath"))
    if not source:
        raise ValueError("缺少 Cookie 文件路径")
    target = import_youtube_cookie_file(source)
    status = youtube_account_status().as_dict()
    status["path"] = str(target)
    status["cookiePath"] = cookie_path_for_download()
    return status


def youtube_import_browser_payload(payload: dict[str, Any] | None = None) -> dict[str, Any]:
    payload = payload or {}
    browser = _first_text(payload.get("browser"), payload.get("source")) or "firefox"
    target = import_youtube_cookie_from_browser(browser)
    status = youtube_account_status().as_dict()
    status["path"] = str(target)
    status["cookiePath"] = cookie_path_for_download()
    return status


def youtube_logout_payload() -> dict[str, Any]:
    return logout_payload(SOURCE_YOUTUBE)


__all__ = [
    "BILIBILI_NAV_URL", "BILIBILI_QR_GENERATE_URL", "BILIBILI_QR_POLL_URL",
    "IMPORTANT_COOKIE_NAMES", "QR_IMAGE_API", "SOURCE_BILIBILI", "SOURCE_YOUTUBE",
    "YOUTUBE_AUTH_COOKIES", "YOUTUBE_BROWSERS", "AccountProfile", "AccountStatus",
    "BilibiliAccountClient", "CookieStore", "QrLoginStatus", "QrLoginTicket",
    "YouTubeStatus", "account_status", "account_status_payload", "cookie_path_for_download",
    "fetch_bilibili_profile", "import_youtube_cookie_file", "import_youtube_cookie_from_browser",
    "logout", "logout_payload", "poll_login", "poll_login_payload", "qr_ticket",
    "qr_ticket_payload", "rebuild_combined_cookie_file", "resolved_cookie_path",
    "youtube_account_status", "youtube_cookie_path_for_download", "youtube_import_browser_payload",
    "youtube_import_file_payload", "youtube_logout_payload",
]
