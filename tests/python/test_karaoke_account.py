# -*- coding: utf-8 -*-
"""Bilibili / YouTube 账号模块单测：HTTP、yt-dlp 全部 mock，只写项目内临时目录。"""
from __future__ import annotations

import io
import json
import os
import shutil
import sys
import tempfile
import time
import types
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "python"))

import karaoke_account as ka  # noqa: E402


class FakeResponse(io.BytesIO):
    def __init__(self, body, headers=None):
        if not isinstance(body, bytes):
            body = json.dumps(body).encode("utf-8")
        super().__init__(body)
        self.headers = headers or {}


def fake_open(pairs, *, on_url=None):
    """按 URL 片段返回假响应；用于替换 BilibiliAccountClient._open。"""
    def open_impl(url, with_cookies=True):
        if on_url:
            on_url(url, with_cookies)
        for fragment, response in pairs:
            if fragment in url:
                return FakeResponse(response[0], response[1] if len(response) > 1 else None)
        raise AssertionError(f"未预期的请求：{url}")
    return open_impl


def netscape_file(path: Path, cookies: list[str], *, header: str = "# Netscape HTTP Cookie File\n") -> Path:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(header + "".join(f"{line}\n" for line in cookies), encoding="utf-8")
    return path


class TempProjectMixin:
    def setUp(self):
        scratch = ROOT / "data" / "temp"
        scratch.mkdir(parents=True, exist_ok=True)
        self._tmp = tempfile.TemporaryDirectory(dir=str(scratch))
        self.addCleanup(self._tmp.cleanup)
        self.root = Path(self._tmp.name)
        self._root_patch = patch.object(ka, "PROJECT_ROOT", self.root)
        self._root_patch.start()
        self.addCleanup(self._root_patch.stop)
        self._env_patch = patch.dict(os.environ, {}, clear=False)
        self._env_patch.start()
        self.addCleanup(self._env_patch.stop)
        os.environ.pop(ka.ENV_COOKIE_PATH, None)
        # 默认禁止资料探测联网；需要联网的用例单独覆盖。
        self.profile_patch = patch.object(ka, "fetch_bilibili_profile", return_value=None)
        self.profile_patch.start()
        self.addCleanup(self.profile_patch.stop)


class AccountPathTests(TempProjectMixin, unittest.TestCase):
    def test_default_cookie_path_is_inside_project(self):
        path = ka.resolved_cookie_path()
        self.assertEqual(path, self.root / "data" / "settings" / "karaoke" / "bilibili_cookies.txt")
        self.assertTrue(path.resolve().is_relative_to(self.root.resolve()))

    def test_youtube_cookie_path_is_inside_project_and_independent(self):
        path = ka.resolved_cookie_path(ka.SOURCE_YOUTUBE)
        self.assertEqual(path, self.root / "data" / "settings" / "karaoke" / "youtube_cookies.txt")
        with patch.dict(os.environ, {ka.ENV_COOKIE_PATH: "data/settings/custom.txt"}):
            self.assertEqual(ka.resolved_cookie_path(), self.root / "data" / "settings" / "custom.txt")
            self.assertEqual(ka.resolved_cookie_path(ka.SOURCE_YOUTUBE), path)

    def test_outside_cookie_path_is_rejected(self):
        outside = self.root.parent / "outside-cookies.txt"
        with patch.dict(os.environ, {ka.ENV_COOKIE_PATH: str(outside)}):
            with self.assertRaises(ValueError):
                ka.resolved_cookie_path()
        with self.assertRaises(ValueError):
            ka.CookieStore(outside)

    def test_youtube_write_path_outside_project_is_rejected(self):
        outside = self.root.parent / "youtube-cookies.txt"
        with self.assertRaises(ValueError):
            ka.CookieStore(outside, platform=ka.SOURCE_YOUTUBE)

    def test_relative_override_stays_inside_project(self):
        with patch.dict(os.environ, {ka.ENV_COOKIE_PATH: "data/settings/custom.txt"}):
            path = ka.resolved_cookie_path()
        self.assertEqual(path, self.root / "data" / "settings" / "custom.txt")


class QrLoginTests(TempProjectMixin, unittest.TestCase):
    def setUp(self):
        super().setUp()
        self.store = ka.CookieStore()

    def test_qr_ticket_requests_generate_and_image_api(self):
        client = ka.BilibiliAccountClient(self.store)
        urls = []
        pairs = [
            ("qrcode/generate", ({"data": {"url": "https://bilibili.com/qr/abc", "qrcode_key": "key-1"}},)),
            ("qrserver.com", (b"\x89PNG\r\n\x1a\nfake", {"Content-Type": "image/png"})),
        ]
        with patch.object(client, "_open", side_effect=fake_open(pairs, on_url=lambda url, _: urls.append(url))):
            ticket = client.request_qr_ticket()
        self.assertEqual(ticket.login_url, "https://bilibili.com/qr/abc")
        self.assertEqual(ticket.qrcode_key, "key-1")
        self.assertTrue(ticket.image_bytes.startswith(b"\x89PNG"))
        self.assertTrue(any("qrcode/generate" in url for url in urls))
        self.assertTrue(any("qrserver.com" in url and "qr%2Fabc" in url for url in urls))
        payload = ticket.payload()
        self.assertEqual(payload["qrcodeKey"], "key-1")
        self.assertTrue(payload["imageDataUrl"].startswith("data:image/png;base64,"))

    def test_qr_ticket_rejects_invalid_payload(self):
        client = ka.BilibiliAccountClient(self.store)
        with patch.object(client, "_open", side_effect=fake_open([("qrcode/generate", ({"data": {}},))])):
            with self.assertRaises(RuntimeError):
                client.request_qr_ticket()

    def test_qr_image_failure_keeps_ticket(self):
        client = ka.BilibiliAccountClient(self.store)
        def failing(url, with_cookies=True):
            if "qrcode/generate" in url:
                return FakeResponse({"data": {"url": "https://bili.cn/q", "qrcode_key": "k"}})
            raise OSError("二维码图片服务不可用")
        with patch.object(client, "_open", side_effect=failing):
            ticket = client.request_qr_ticket()
        self.assertEqual(ticket.image_bytes, b"")
        self.assertEqual(ticket.payload()["imageDataUrl"], "")

    def test_status_codes_and_fallback_messages(self):
        self.assertEqual(ka._coerce_int(None, "", "abc", "86101"), 86101)
        self.assertIsNone(ka._coerce_int(None, "", "abc"))
        self.assertIn("未扫码", ka._fallback_message(86101))
        self.assertIn("已扫码", ka._fallback_message(86090))
        self.assertIn("过期", ka._fallback_message(86038))
        self.assertIn("未知", ka._fallback_message(12345))

        for code in (86101, 86090, 86038, 12345):
            client = ka.BilibiliAccountClient(self.store)
            pairs = [("qrcode/poll", ({"data": {"code": str(code), "message": ""}},))]
            with patch.object(client, "_open", side_effect=fake_open(pairs)):
                status = client.poll_login("key-1")
            self.assertEqual(status.code, code)
            self.assertFalse(status.success)
            self.assertTrue(status.message)
        self.assertFalse(self.store.path.exists())

        client = ka.BilibiliAccountClient(self.store)
        pairs = [("qrcode/poll", ({"code": 86038, "message": "顶层过期", "data": {}},))]
        with patch.object(client, "_open", side_effect=fake_open(pairs)):
            status = client.poll_login("key-1")
        self.assertEqual(status.code, 86038)
        self.assertEqual(status.message, "顶层过期")

    def test_poll_success_persists_cookies_from_headers_and_redirect(self):
        client = ka.BilibiliAccountClient(self.store)
        expires = int(time.time()) + 86400
        redirect = (
            "https://www.bilibili.com/?SESSDATA=sess-token&bili_jct=csrf-token"
            f"&DedeUserID=42&Expires={expires}"
        )
        pairs = [("qrcode/poll", ({
            "code": 0,
            "data": {"code": 0, "message": "登录成功", "url": redirect},
        }, {
            "Set-Cookie": [
                "SESSDATA=sess-token; Domain=.bilibili.com; Path=/; HttpOnly; Expires=Wed, 09 Jun 2099 10:18:14 GMT",
                "bili_jct=csrf-token; Domain=.bilibili.com; Path=/; Secure",
            ],
        }))]
        with patch.object(client, "_open", side_effect=fake_open(pairs)):
            status = client.poll_login("key-1")
        self.assertTrue(status.success)
        self.assertEqual(status.code, 0)
        path = self.store.path
        self.assertTrue(path.is_file())
        text = path.read_text(encoding="utf-8")
        self.assertIn("SESSDATA", text)
        self.assertIn("#HttpOnly_", text)
        self.assertTrue(ka.account_status().loggedIn)
        combined = ka.cookie_path_for_download()
        self.assertEqual(combined, str(self.root / "data" / "settings" / "karaoke" / "cookies.txt"))
        self.assertIn("SESSDATA", Path(combined).read_text(encoding="utf-8"))
        payload = ka.account_status_payload()
        self.assertTrue(payload["loggedIn"])
        self.assertFalse(payload["verified"])
        self.assertIn("未验证", payload["message"])
        self.assertEqual(payload["cookiePath"], combined)
        self.assertIn("youtube", payload)
        self.assertEqual(payload["youtube"]["status"], "未登录")

    def test_poll_pending_and_expired_do_not_write_cookie(self):
        for code in (86101, 86038):
            client = ka.BilibiliAccountClient(self.store)
            pairs = [("qrcode/poll", ({"data": {"code": code, "message": ""}},))]
            with patch.object(client, "_open", side_effect=fake_open(pairs)):
                status = client.poll_login("key-1")
            self.assertFalse(status.success)
            self.assertEqual(status.code, code)
            self.assertTrue(status.message)
            self.assertFalse(self.store.path.exists())

    def test_poll_success_without_sessdata_is_not_persisted(self):
        client = ka.BilibiliAccountClient(self.store)
        pairs = [("qrcode/poll", ({
            "data": {"code": 0, "url": "https://www.bilibili.com/?DedeUserID=42"},
        },))]
        with patch.object(client, "_open", side_effect=fake_open(pairs)):
            status = client.poll_login("key-1")
        self.assertFalse(status.success)
        self.assertEqual(status.code, -2)
        self.assertFalse(self.store.path.exists())

    def test_poll_requires_key(self):
        with self.assertRaises(ValueError):
            ka.poll_login("")

    def test_cookie_jar_roundtrip_keeps_domain_path_expiry_secure_and_httponly(self):
        client = ka.BilibiliAccountClient(self.store)
        expires = int(time.time()) + 3600
        client._set_cookie("SESSDATA", "roundtrip", expires=expires, secure=True, http_only=True)
        client._set_cookie("DedeUserID", "7", domain=".bilibili.com", path="/", expires=0, secure=False)
        self.store.save(client._jar)
        text = self.store.path.read_text(encoding="utf-8")
        self.assertIn("#HttpOnly_", text)
        self.assertIn(".bilibili.com\tTRUE\t/\tTRUE", text)
        self.assertIn(".bilibili.com\tTRUE\t/\tFALSE\t0\tDedeUserID\t7", text)
        loaded = ka.CookieStore().jar()
        values = {cookie.name: cookie for cookie in loaded}
        self.assertEqual(values["SESSDATA"].value, "roundtrip")
        self.assertEqual(values["SESSDATA"].expires, expires)
        self.assertTrue(values["SESSDATA"].secure)
        self.assertTrue(values["SESSDATA"].has_nonstandard_attr("HTTPOnly"))
        self.assertEqual(values["DedeUserID"].expires, 0)
        self.assertFalse(values["DedeUserID"].secure)
        self.assertTrue(ka.account_status().loggedIn)

    def test_account_status_handles_expired_and_missing_sessdata(self):
        netscape_file(self.store.path, [
            ".bilibili.com\tTRUE\t/\tTRUE\t1\tSESSDATA\told-token",
        ])
        status = ka.account_status()
        self.assertFalse(status.loggedIn)
        self.assertEqual(status.label, "登录已过期")
        netscape_file(self.store.path, [
            ".bilibili.com\tTRUE\t/\tTRUE\t0\tDedeUserID\t42",
        ])
        status = ka.account_status()
        self.assertFalse(status.loggedIn)
        self.assertEqual(status.label, "未登录")
        netscape_file(self.store.path, [
            ".bilibili.com\tTRUE\t/\tTRUE\t2147483647\tSESSDATA\tlong-token",
        ])
        self.assertTrue(ka.account_status().loggedIn)

    def test_profile_from_nav_api(self):
        client = ka.BilibiliAccountClient(self.store)
        pairs = [
            ("web-interface/nav", ({
                "data": {
                    "isLogin": True, "uname": "测试用户", "mid": 12345, "level": 5,
                    "face": "https://i0.hdslb.com/avatar.png",
                },
            },)),
            ("i0.hdslb.com", (b"\x89PNG\r\n\x1a\navatar",)),
        ]
        with patch.object(client, "_open", side_effect=fake_open(pairs)):
            profile = client.fetch_profile()
        self.assertIsNotNone(profile)
        self.assertEqual(profile.nickname, "测试用户")
        self.assertEqual(profile.uid, "12345")
        self.assertEqual(profile.level, 5)
        self.assertTrue(profile.as_dict()["avatarDataUrl"].startswith("data:image/png;base64,"))

    def test_account_status_payload_includes_profile(self):
        netscape_file(self.store.path, [
            f".bilibili.com\tTRUE\t/\tTRUE\t{int(time.time()) + 3600}\tSESSDATA\tprofile-token",
        ])
        profile = ka.AccountProfile("测试昵称", uid="42", level=6)
        with patch.object(ka, "fetch_bilibili_profile", return_value=profile):
            payload = ka.account_status_payload()
        self.assertEqual(payload["nickname"], "测试昵称")
        self.assertEqual(payload["avatarUrl"], "")
        self.assertTrue(payload["verified"])
        self.assertEqual(payload["profile"]["nickname"], "测试昵称")
        self.assertEqual(payload["profile"]["uid"], "42")
        self.assertEqual(payload["profile"]["level"], 6)

    def test_account_status_payload_unverified_when_nav_fails(self):
        netscape_file(self.store.path, [
            f".bilibili.com\tTRUE\t/\tTRUE\t{int(time.time()) + 3600}\tSESSDATA\tlocal-token",
        ])
        with patch.object(ka, "fetch_bilibili_profile", side_effect=OSError("nav 不可用")):
            payload = ka.account_status_payload()
        self.assertTrue(payload["loggedIn"])
        self.assertFalse(payload["verified"])
        self.assertEqual(payload["nickname"], "")
        self.assertIn("未验证", payload["message"])

    def test_logout_removes_cookie_file_and_combined_file(self):
        netscape_file(self.store.path, [
            ".bilibili.com\tTRUE\t/\tTRUE\t2147483647\tSESSDATA\ttoken",
        ])
        self.assertTrue(ka.cookie_path_for_download())
        self.assertTrue(ka.logout())
        self.assertFalse(ka.logout())
        self.assertFalse(ka.account_status().loggedIn)
        self.assertEqual(ka.cookie_path_for_download(), "")


class YouTubeAccountTests(TempProjectMixin, unittest.TestCase):
    def setUp(self):
        super().setUp()
        self.source = self.root / "data" / "temp" / "browser-cookies.txt"
        self.source.parent.mkdir(parents=True, exist_ok=True)

    def _source_file(self, *, auth: bool = True):
        lines = [
            ".youtube.com\tTRUE\t/\tTRUE\t2147483647\tSAPISID\tsapisid-value",
            ".youtube.com\tTRUE\t/\tTRUE\t0\tVISITOR_INFO1_LIVE\tvisitor-value",
            ".example.com\tTRUE\t/\tFALSE\t2147483647\tIRRELEVANT\tignored",
        ]
        if not auth:
            lines = lines[1:]
        return netscape_file(self.source, lines)

    def test_youtube_status_empty_and_import_file(self):
        self.assertEqual(ka.youtube_account_status().status, "未登录")
        target = ka.import_youtube_cookie_file(self._source_file())
        self.assertEqual(target, ka.resolved_cookie_path(ka.SOURCE_YOUTUBE))
        status = ka.youtube_account_status()
        self.assertEqual(status.status, "已导入，待验证")
        self.assertTrue(status.loggedIn)
        text = target.read_text(encoding="utf-8")
        self.assertIn("SAPISID", text)
        self.assertIn("VISITOR_INFO1_LIVE", text)
        self.assertNotIn("IRRELEVANT", text)
        self.assertEqual(ka.youtube_cookie_path_for_download(), str(target))

    def test_youtube_marker_does_not_claim_online_verification_and_combined_cookie_file(self):
        ka.import_youtube_cookie_file(self._source_file(), verified=True)
        # 存在性检测不做在线验证，即使有标记也明确标注待验证。
        self.assertEqual(ka.youtube_account_status().status, "已导入，待验证")
        self.assertIn("未进行在线账号验证", ka.youtube_account_status().message)
        netscape_file(ka.resolved_cookie_path(), [
            ".bilibili.com\tTRUE\t/\tTRUE\t2147483647\tSESSDATA\tbili-token",
        ])
        combined = Path(ka.cookie_path_for_download())
        text = combined.read_text(encoding="utf-8")
        self.assertIn("SESSDATA", text)
        self.assertIn("SAPISID", text)
        self.assertEqual(
            ka.cookie_path_for_download("https://www.youtube.com/watch?v=abc"),
            str(ka.resolved_cookie_path(ka.SOURCE_YOUTUBE)),
        )
        self.assertTrue(ka.youtube_logout_payload()["loggedOut"])
        self.assertEqual(ka.youtube_account_status().status, "未登录")
        self.assertNotIn("SAPISID", Path(ka.cookie_path_for_download()).read_text(encoding="utf-8"))

    def test_invalid_import_preserves_existing_cookie(self):
        target = ka.import_youtube_cookie_file(self._source_file())
        before = target.read_bytes()
        with self.assertRaises(ValueError):
            ka.import_youtube_cookie_file(self._source_file(auth=False))
        with self.assertRaises(ValueError):
            ka.import_youtube_cookie_file(self.source.with_name("missing.txt"))
        self.assertEqual(target.read_bytes(), before)

    def test_browser_import_rejects_unknown_browser_without_invoking_ytdlp(self):
        with self.assertRaises(ValueError):
            ka.youtube_import_browser_payload({"browser": "unknown-browser"})

    def test_browser_import_uses_cookies_from_browser_and_imports(self):
        source = self._source_file()

        class FakeJar:
            def save(self, filename, **_kwargs):
                shutil.copyfile(source, filename)

        class FakeYoutubeDL:
            def __init__(self, options):
                self.options = options
                self.cookiejar = FakeJar()

            def __enter__(self):
                return self

            def __exit__(self, *_args):
                return False

        fake_module = types.SimpleNamespace(YoutubeDL=FakeYoutubeDL)
        with patch.dict(sys.modules, {"yt_dlp": fake_module}):
            payload = ka.youtube_import_browser_payload({"browser": "firefox"})
        self.assertEqual(payload["status"], "已导入，待验证")
        self.assertIn("SAPISID", ka.resolved_cookie_path(ka.SOURCE_YOUTUBE).read_text(encoding="utf-8"))

    def test_import_file_payload_requires_path(self):
        with self.assertRaises(ValueError):
            ka.youtube_import_file_payload({})


if __name__ == "__main__":
    unittest.main()
