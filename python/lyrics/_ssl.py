# -*- coding: utf-8 -*-
"""歌词检索共用的 HTTPS 信任锚。

证书校验策略（与参考项目 ``krok_helper.network.build_ssl_context`` 一致）：

1. ``ssl.create_default_context()`` —— 以系统根证书为第一信任锚；
2. ``load_verify_locations(cafile=certifi.where())`` —— 补上 certifi 附带的
   SECOM 等系统根缺失的 CA（UtaTen 等站点依赖）；
3. certifi 缺失 / 损坏 / 加载失败时降级为纯系统根证书。

**绝不**使用 ``CERT_NONE`` 或任何关闭证书校验的写法；这是用户安全底线。
上下文单例缓存，供 ``search_contract.http_json`` 与 UtaTen 的 HTML 出口共用。
"""
from __future__ import annotations

import ssl
import threading
import urllib.request
from pathlib import Path

_context: ssl.SSLContext | None = None
_context_lock = threading.Lock()


def _project_cafile() -> str:
    """Worker 自带运行时里的 certifi 证书包（import certifi 不可见时的兜底）。

    UtaTen 使用的 JPRS DV CA 不在部分系统根证书库中；项目 .venv 自带的
    certifi 包包含该 CA。这里只 **追加信任锚**，不降低证书校验强度。
    """
    root = Path(__file__).resolve().parents[2]
    for relative in (
        ".venv/python/runtime-envs/cpu/Lib/site-packages/certifi/cacert.pem",
        ".venv/python/runtime-envs/cuda/Lib/site-packages/certifi/cacert.pem",
        "python-runtime/Lib/site-packages/certifi/cacert.pem",
        ".venv/bootstrap/Lib/site-packages/certifi/cacert.pem",
    ):
        candidate = root / relative
        if candidate.is_file():
            return str(candidate)
    return ""


def _make_context() -> ssl.SSLContext:
    """构造双信任锚 context；certifi 不可用时安全降级。"""
    context = ssl.create_default_context()
    cafile = ""
    try:
        import certifi

        cafile = str(certifi.where() or "")
    except (ImportError, AttributeError, OSError, ssl.SSLError, ValueError, TypeError):
        cafile = ""
    if not cafile:
        cafile = _project_cafile()
    if cafile:
        try:
            context.load_verify_locations(cafile=cafile)
        except (OSError, ssl.SSLError, ValueError, TypeError):
            pass
    # 显式兜底，避免 Python 默认值变化导致校验被放宽。
    context.verify_mode = ssl.CERT_REQUIRED
    context.check_hostname = True
    return context


def shared_ssl_context() -> ssl.SSLContext:
    """返回缓存的 SSL context（系统根 + certifi，线程安全单例）。"""
    global _context
    if _context is None:
        with _context_lock:
            if _context is None:
                _context = _make_context()
    return _context


def https_handler() -> urllib.request.HTTPSHandler:
    """给需要自定义 opener 的调用方使用的 HTTPSHandler。"""
    return urllib.request.HTTPSHandler(context=shared_ssl_context())
