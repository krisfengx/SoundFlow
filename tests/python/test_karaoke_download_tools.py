# -*- coding: utf-8 -*-
"""karaoke_download_tools 单测：代理探测、aria2c 查找、yt-dlp 版本、命名模板。"""
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "python"))

import karaoke_download_tools as tools
import worker_karaoke as karaoke


class DownloadToolsTests(unittest.TestCase):
    def test_proxy_system_from_env(self):
        with patch.dict("os.environ", {"HTTPS_PROXY": "http://127.0.0.1:7890"}, clear=False):
            info = tools.read_system_proxy()
        self.assertIsNotNone(info)
        self.assertEqual(info.url, "http://127.0.0.1:7890")
        self.assertEqual(info.source, "system")

    def test_proxy_auto_prefers_system(self):
        with patch.object(tools, "read_system_proxy", return_value=tools.ProxyInfo("http://proxy:1", "system")):
            with patch.object(tools, "scan_local_proxy_ports") as scan:
                info = tools.detect_proxy_auto()
        scan.assert_not_called()
        self.assertEqual(info.url, "http://proxy:1")

    def test_proxy_auto_scans_ports(self):
        with patch.object(tools, "read_system_proxy", return_value=None):
            with patch.object(tools, "scan_local_proxy_ports", return_value=[7890, 1080]):
                info = tools.detect_proxy_auto()
        self.assertEqual(info.url, "http://127.0.0.1:7890")
        self.assertEqual(info.source, "scan")

    def test_proxy_auto_none(self):
        with patch.object(tools, "read_system_proxy", return_value=None):
            with patch.object(tools, "scan_local_proxy_ports", return_value=[]):
                info = tools.detect_proxy_auto()
        self.assertIsNone(info)

    def test_resolve_proxy_modes(self):
        with patch.object(tools, "detect_proxy_auto", return_value=tools.ProxyInfo("http://auto:1", "scan")):
            self.assertEqual(tools.resolve_proxy("auto").url, "http://auto:1")
        self.assertEqual(tools.resolve_proxy("none"), None)
        self.assertEqual(tools.resolve_proxy("custom", "127.0.0.1:8888").url, "http://127.0.0.1:8888")

    def test_proxy_payload(self):
        self.assertEqual(
            tools.proxy_payload(tools.ProxyInfo("http://p:1", "system")),
            {"http": "http://p:1", "https": "http://p:1"},
        )
        self.assertEqual(tools.proxy_payload(None), {})

    def test_find_aria2c_from_configured_dir(self):
        import tempfile

        with tempfile.TemporaryDirectory() as tmp:
            name = "aria2c.exe" if tools.os.name == "nt" else "aria2c"
            fake = Path(tmp) / name
            fake.write_bytes(b"")
            with patch.object(tools.shutil, "which", return_value=None):
                found = tools.find_aria2c([tmp])
            self.assertEqual(found, str(fake))

    def test_aria2c_search_dirs_include_bundled_tools_folder(self):
        dirs = [str(path).replace("\\", "/") for path in tools.aria2c_search_dirs()]
        self.assertTrue(any(path.endswith("/.venv/tools/aria2") for path in dirs))
        self.assertTrue(any(path.endswith("/tools/aria2") for path in dirs))
        self.assertTrue(any(path.endswith("/build/vendor/aria2") for path in dirs))

    def test_aria2c_install_dir_prefers_venv_tools(self):
        first = str(tools.aria2c_install_dirs()[0]).replace("\\", "/")
        self.assertTrue(first.endswith("/.venv/tools/aria2"))

    def test_aria2c_args_contain_async_dns_false(self):
        self.assertIn("--async-dns=false", tools.ARIA2C_DOWNLOAD_ARGS)
        self.assertIn("--max-connection-per-server=16", tools.ARIA2C_DOWNLOAD_ARGS)

    def test_build_aria2c_args_follows_download_settings(self):
        args = tools.build_aria2c_args(timeout_sec=30, retries=5, connections=8)
        self.assertIn("--timeout=30", args)
        self.assertIn("--connect-timeout=30", args)
        self.assertIn("--max-tries=5", args)
        self.assertIn("--split=8", args)
        self.assertIn("--max-connection-per-server=8", args)

    def test_build_aria2c_args_clamps_out_of_range(self):
        args = tools.build_aria2c_args(timeout_sec=0, retries=999, connections=999)
        self.assertIn("--timeout=1", args)
        self.assertIn("--max-tries=20", args)
        self.assertIn("--split=32", args)

    def test_ytdlp_version_from_metadata(self):
        with patch("importlib.metadata.version", return_value="2026.12.06"):
            self.assertEqual(tools.ytdlp_version(), "2026.12.06")

    def test_ytdlp_version_missing(self):
        from importlib.metadata import PackageNotFoundError

        with patch("importlib.metadata.version", side_effect=PackageNotFoundError):
            with patch.dict(sys.modules, {"yt_dlp": None}):
                self.assertEqual(tools.ytdlp_version(), "")

    def test_update_ytdlp_installs_when_missing(self):
        class Proc:
            returncode = 0
            stdout = "Successfully installed yt-dlp-2026.12.06"
            stderr = ""

        with patch.object(tools, "ytdlp_version", side_effect=["", "2026.12.06"]):
            with patch.object(tools.subprocess, "run", return_value=Proc()) as run:
                version, _output = tools.update_ytdlp()
        self.assertEqual(version, "2026.12.06")
        self.assertIn("pip", run.call_args.args[0])
        self.assertIn("yt-dlp", run.call_args.args[0])

    def test_update_ytdlp_falls_back_to_pypi_when_mirror_has_no_package(self):
        class Failed:
            returncode = 1
            stdout = "ERROR: No matching distribution found for yt-dlp"
            stderr = ""

        class Success:
            returncode = 0
            stdout = "Successfully installed yt-dlp-2026.12.06"
            stderr = ""

        with patch.object(tools, "ytdlp_version", side_effect=["", "2026.12.06"]):
            with patch.object(tools.subprocess, "run", side_effect=[Failed(), Success()]) as run:
                version, _output = tools.update_ytdlp()
        self.assertEqual(version, "2026.12.06")
        self.assertEqual(run.call_count, 2)
        self.assertIn("https://pypi.org/simple", run.call_args_list[1].args[0])

    def test_update_ytdlp_uses_self_update_when_installed(self):
        class Proc:
            returncode = 0
            stdout = "Updating to version 2026.12.06"
            stderr = ""

        with patch.object(tools, "ytdlp_version", side_effect=["2026.11.01", "2026.11.01"]):
            with patch.object(tools.subprocess, "run", return_value=Proc()) as run:
                version, _output = tools.update_ytdlp()
        self.assertEqual(version, "2026.11.01")
        self.assertIn("yt_dlp", run.call_args.args[0])
        self.assertNotIn("pip", run.call_args.args[0])

    def test_update_ytdlp_falls_back_to_pypi_when_github_rate_limited(self):
        class RateLimited:
            returncode = 1
            stdout = "ERROR: Unable to obtain version info (HTTP Error 403: rate limit exceeded)"
            stderr = ""

        class Success:
            returncode = 0
            stdout = "Successfully installed yt-dlp-2026.12.06"
            stderr = ""

        with patch.object(tools, "ytdlp_version", side_effect=["2026.11.01", "2026.12.06"]):
            with patch.object(tools.subprocess, "run", side_effect=[RateLimited(), Success()]) as run:
                version, output = tools.update_ytdlp()
        self.assertEqual(version, "2026.12.06")
        self.assertEqual(run.call_count, 2)
        self.assertIn("yt_dlp", run.call_args_list[0].args[0])
        self.assertIn("pip", run.call_args_list[1].args[0])
        self.assertIn("rate limit", output)

    def test_parse_ytdlp_update_version(self):
        out = "yt-dlp (like youtube-dl)\nUpdating to version 2026.12.06\n"
        self.assertEqual(tools._parse_ytdlp_update_version(out), "2026.12.06")


class HiresNamingTests(unittest.TestCase):
    def test_fixed_single_and_multi(self):
        audio = Path("instrumental.flac")
        self.assertEqual(karaoke._hires_name("fixed", audio, 1, "video", total=1), "off_vocal.mp4")
        self.assertEqual(
            karaoke._hires_name("fixed", audio, 2, "video", total=2), "video_instrumental.mp4"
        )

    def test_video_name_mode(self):
        audio = Path("inst.wav")
        self.assertEqual(
            karaoke._hires_name("video_name", audio, 1, "晴天-周杰伦", total=1),
            "晴天-周杰伦_off.mp4",
        )

    def test_template_mode_single_and_multi(self):
        audio = Path("伴奏A.flac")
        self.assertEqual(
            karaoke._hires_name("template", audio, 1, "视频", total=1,
                                template="{video_name}_{audio_name}"),
            "视频_伴奏A.mp4",
        )
        self.assertEqual(
            karaoke._hires_name("template", audio, 2, "视频", total=2,
                                template="{video_name}_off"),
            "视频_off_伴奏A.mp4",
        )

    def test_template_sanitizes_invalid_chars(self):
        audio = Path("a:b.flac")
        self.assertEqual(karaoke._hires_name("video_name", audio, 1, "v?d", total=1), "v_d_off.mp4")

    def test_legacy_suffix(self):
        audio = Path("inst.wav")
        self.assertEqual(karaoke._hires_name("suffix", audio, 1, "video"), "inst_Hi-Res.mp4")


if __name__ == "__main__":
    unittest.main()
