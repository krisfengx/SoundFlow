# -*- coding: utf-8 -*-
"""karaoke worker 单测：分发、LRC 导入、Hi-Res 命令、错误路径。全部网络调用 mock。"""
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "python"))

import worker
import worker_cancel
import worker_karaoke as karaoke


class _FakeYDL:
    instances = []

    def __init__(self, opts):
        self.opts = opts
        self.__class__.instances.append(self)

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False

    def extract_info(self, url, download=False):
        return {
            "title": "示例歌曲", "extractor_key": "Bilibili", "duration": 42,
            "width": 1920, "height": 1080, "filesize_approx": 123456,
            "formats": [
                {"format_id": "3016", "ext": "mp4", "height": 1080, "fps": 30,
                 "vcodec": "avc1", "acodec": "none", "filesize": 1000},
                {"format_id": "30216", "ext": "mp4", "height": 720, "fps": 30,
                 "vcodec": "avc1", "acodec": "mp4a", "filesize_approx": 2000},
            ],
        }


class _FakeModule:
    YoutubeDL = _FakeYDL


class KaraokeTests(unittest.TestCase):
    def setUp(self):
        worker_cancel.watch({})

    def test_all_actions_registered(self):
        expected = {
            "download_parse", "download_start", "download_cancel", "align_probe",
            "align_export", "separate_start", "lyrics_search", "lyrics_fetch",
            "timing_ai", "timing_import", "subtitle_export", "hires_mux",
            "download_tools_probe", "download_tools_update", "proxy_detect",
            "update_sources_probe", "waveform_audio", "read_text_file",
        }
        self.assertTrue(expected.issubset(karaoke._ACTIONS.keys()))

    def test_read_text_file_action(self):
        import tempfile

        with tempfile.TemporaryDirectory() as tmp:
            path = Path(tmp) / "demo.lrc"
            path.write_text("\ufeff[00:01.00]测试", encoding="utf-8")
            events = []
            karaoke.emit = lambda kind, payload=None, **_: events.append((kind, payload or {}))
            code = karaoke._read_text_file({"path": str(path)}, "task-read")
            self.assertEqual(code, 0)
            done = [payload for kind, payload in events if kind == "task_done"]
            self.assertTrue(done)
            self.assertEqual(done[0]["text"], "[00:01.00]测试")
            self.assertEqual(done[0]["name"], "demo.lrc")

    def test_read_text_file_rejects_missing_path(self):
        with self.assertRaises(ValueError):
            karaoke._read_text_file({}, "task-read")

    def test_download_tools_probe_action(self):
        import karaoke_download_tools as tools

        done = []
        with patch.object(tools, "find_aria2c", return_value="/opt/aria2c"):
            with patch.object(tools, "ytdlp_version", return_value="2026.12.06"):
                with patch.object(karaoke, "emit", side_effect=lambda *a, **kw: done.append((a, kw))):
                    code = karaoke.cmd_karaoke({"action": "download_tools_probe", "taskId": "tp"})
        self.assertEqual(code, 0)
        payload = done[-1][0][1]
        self.assertTrue(payload["aria2cAvailable"])
        self.assertEqual(payload["ytdlpVersion"], "2026.12.06")
        self.assertTrue(payload["pythonPath"])
        self.assertTrue(payload["pythonVersion"])

    def test_download_tools_install_aria2_action_registered(self):
        self.assertIn("download_tools_install_aria2", karaoke._ACTIONS)

    def test_download_tools_update_action(self):
        import karaoke_download_tools as tools

        done = []
        with patch.object(tools, "update_ytdlp", return_value=("2026.12.06", "updated")):
            with patch.object(karaoke, "emit", side_effect=lambda *a, **kw: done.append((a, kw))):
                code = karaoke.cmd_karaoke({"action": "download_tools_update", "taskId": "tu"})
        self.assertEqual(code, 0)
        self.assertEqual(done[-1][0][1]["version"], "2026.12.06")

    def test_proxy_detect_action(self):
        import karaoke_download_tools as tools

        done = []
        with patch.object(tools, "resolve_proxy", return_value=tools.ProxyInfo("http://127.0.0.1:7890", "scan")):
            with patch.object(karaoke, "emit", side_effect=lambda *a, **kw: done.append((a, kw))):
                code = karaoke.cmd_karaoke({"action": "proxy_detect", "taskId": "pd", "mode": "auto"})
        self.assertEqual(code, 0)
        payload = done[-1][0][1]
        self.assertTrue(payload["detected"])
        self.assertEqual(payload["url"], "http://127.0.0.1:7890")
        self.assertEqual(payload["source"], "scan")

    def test_proxy_detect_no_proxy(self):
        import karaoke_download_tools as tools

        done = []
        with patch.object(tools, "resolve_proxy", return_value=None):
            with patch.object(karaoke, "emit", side_effect=lambda *a, **kw: done.append((a, kw))):
                karaoke.cmd_karaoke({"action": "proxy_detect", "taskId": "pd2", "mode": "none"})
        self.assertFalse(done[-1][0][1]["detected"])

    def test_update_sources_probe_action(self):
        done = []
        with patch.object(karaoke, "emit", side_effect=lambda *a, **kw: done.append((a, kw))):
            code = karaoke.cmd_karaoke({
                "action": "update_sources_probe", "taskId": "us",
                "sources": ["ghproxy-2", "github"],
            })
        self.assertEqual(code, 0)
        payload = done[-1][0][1]
        # 用户给定顺序优先（与前端 normalizeUpdateSourceOrder 同口径），未知项按默认顺序补齐。
        self.assertEqual(payload["sources"][0], "ghproxy-2")
        self.assertEqual(payload["sources"][1], "github")
        self.assertEqual(payload["primary"], "ghproxy-2")

    def test_dispatch_via_worker_and_emit(self):
        calls = []
        with patch.object(karaoke, "_ACTIONS", {"timing_import": lambda p, t: calls.append((p, t)) or 0}):
            with patch("worker_karaoke.cmd_karaoke", side_effect=karaoke.cmd_karaoke):
                self.assertEqual(worker.run_command("karaoke", {"action": "timing_import", "taskId": "t1"}), 0)
        self.assertEqual(calls[0][1], "t1")

    def test_unknown_action_emits_error(self):
        events = []
        with patch.object(karaoke, "emit_error", side_effect=lambda *a, **kw: events.append((a, kw)) or 1):
            self.assertEqual(karaoke.cmd_karaoke({"action": "nope", "taskId": "t2"}), 1)
        self.assertEqual(events[0][0][0], "KARAOKE_FAILED")

    def test_timing_import_lrc(self):
        lrc = ("[ti:示例]\n[00:01.00]第一行歌词\n"
               "[00:02.00]<00:02.00>逐<00:02.20>字<00:02.50>歌词\n")
        lines = karaoke._lyrics_lines(lrc)
        self.assertEqual(len(lines), 2)
        self.assertEqual(lines[0]["id"], "L0001")
        self.assertEqual(lines[0]["start"], 1000)
        self.assertEqual(lines[1]["words"][0], {"char": "逐", "start": 2000, "end": 2200})
        done = []
        with patch.object(karaoke, "emit", side_effect=lambda *a, **kw: done.append((a, kw))):
            self.assertEqual(karaoke.cmd_karaoke({"action": "timing_import", "taskId": "t3", "text": lrc}), 0)
        self.assertEqual(done[-1][0][0], "task_done")
        self.assertEqual(len(done[-1][0][1]["lines"]), 2)

    @staticmethod
    def _fake_lyrics_runner(recorder, lyrics_data):
        def fake(payload):
            recorder.append(payload)
            import worker_lyrics

            worker_lyrics.emit("lyrics_ready", {"lyrics": lyrics_data},
                               task_id=payload["taskId"])
            worker_lyrics.emit("task_done", {"files": []}, task_id=payload["taskId"])
            return 0
        return fake

    @staticmethod
    def _sample_lyrics():
        return {
            "version": 1, "lines": [{
                "id": "L1", "text": "你好", "start": 1000, "end": 3000,
                "words": [{"char": "你", "start": 1000, "end": 1500},
                          {"char": "好", "start": 1500, "end": 3000}],
            }],
        }

    def test_timing_ai_import_forward(self):
        import tempfile

        import worker_lyrics

        with tempfile.TemporaryDirectory() as tmp:
            audio = Path(tmp) / "song.wav"
            audio.write_bytes(b"x")
            old_tempdir = tempfile.tempdir
            recorder, done = [], []
            with patch.object(worker_lyrics, "cmd_lyrics",
                              side_effect=self._fake_lyrics_runner(recorder, self._sample_lyrics())):
                with patch.object(worker_lyrics, "emit", side_effect=lambda *a, **kw: None):
                    with patch.object(karaoke, "emit", side_effect=lambda *a, **kw: done.append((a, kw))):
                        code = karaoke.cmd_karaoke({
                            "action": "timing_ai", "taskId": "ai1", "audio": str(audio),
                            "text": "[00:01.00]你好", "model": "qwen", "language": "zh",
                        })
            self.assertEqual(code, 0)
            self.assertEqual(tempfile.tempdir, old_tempdir)
            forwarded = recorder[0]
            self.assertEqual(forwarded["action"], "asr")
            self.assertEqual(forwarded["lyricsSource"], "import")
            self.assertEqual(forwarded["engine"], "qwen")
            self.assertEqual(forwarded["modelSize"], "qwen3-asr")
            self.assertEqual(forwarded["lyricsFormat"], "lrc")
            payload = done[-1][0][1]
            self.assertEqual(payload["lines"][0]["words"][0]["char"], "你")
            self.assertEqual(payload["lines"][0]["start"], 1000)

    def test_timing_ai_whisper_forward(self):
        import tempfile

        import worker_lyrics

        with tempfile.TemporaryDirectory() as tmp:
            audio = Path(tmp) / "song.wav"
            audio.write_bytes(b"x")
            recorder, done = [], []
            with patch.object(worker_lyrics, "cmd_lyrics",
                              side_effect=self._fake_lyrics_runner(recorder, self._sample_lyrics())):
                with patch.object(worker_lyrics, "emit", side_effect=lambda *a, **kw: None):
                    with patch.object(karaoke, "emit", side_effect=lambda *a, **kw: done.append((a, kw))):
                        code = karaoke.cmd_karaoke({
                            "action": "timing_ai", "taskId": "ai2", "audio": str(audio),
                            "text": "", "model": "whisper",
                        })
            self.assertEqual(code, 0)
            self.assertEqual(recorder[0]["lyricsSource"], "auto")
            self.assertEqual(recorder[0]["modelSize"], "small")

    def test_timing_ai_model_error_is_reported(self):
        import tempfile

        import worker_lyrics

        def failing(payload):
            worker_lyrics.emit_error("LYRICS_MODEL_MISSING", "打轴模型尚未下载")
            return 1

        with tempfile.TemporaryDirectory() as tmp:
            audio = Path(tmp) / "song.wav"
            audio.write_bytes(b"x")
            errors = []
            with patch.object(worker_lyrics, "cmd_lyrics", side_effect=failing):
                with patch.object(worker_lyrics, "emit_error",
                                  side_effect=lambda *a, **kw: errors.append(a) or 1):
                    with patch.object(karaoke, "emit", side_effect=lambda *a, **kw: None):
                        code = karaoke.cmd_karaoke({
                            "action": "timing_ai", "taskId": "ai3", "audio": str(audio),
                            "text": "歌词", "model": "tifa",
                        })
            self.assertEqual(code, 1)
            self.assertEqual(errors[-1][1], "打轴模型尚未下载")

    def test_download_parse_mocked(self):
        done = []
        with patch.object(karaoke, "_load_ytdlp", return_value=_FakeModule()):
            with patch.object(karaoke, "emit", side_effect=lambda *a, **kw: done.append((a, kw))):
                code = karaoke.cmd_karaoke({
                    "action": "download_parse", "taskId": "t4",
                    "urls": ["https://example.com/v"],
                })
        self.assertEqual(code, 0)
        result = done[-1][0][1]["results"][0]
        self.assertEqual(result["title"], "示例歌曲")
        self.assertEqual(result["resolution"], "1920x1080")
        self.assertEqual(len(result["formats"]), 2)
        self.assertEqual(result["formats"][0]["key"], "3016")

    def test_hires_command_construction(self):
        cmd = karaoke._build_hires_command("v.mp4", "inst.wav", "out.mp4", "ffmpeg", False, 44100)
        self.assertEqual(cmd[0], "ffmpeg")
        self.assertIn("-sample_fmt", cmd)
        self.assertEqual(cmd[cmd.index("-sample_fmt") + 1], "s32")
        self.assertEqual(cmd[cmd.index("-c:a") + 1], "flac")
        self.assertEqual(cmd[cmd.index("-ac") + 1], "2")
        self.assertEqual(cmd[cmd.index("-ar") + 1], "48000")
        self.assertIn("+faststart", cmd)
        self.assertNotIn("0:a:0?", cmd)
        cmd48 = karaoke._build_hires_command("v.mp4", "i.wav", "o.mp4", "ffmpeg", True, 48000)
        self.assertIn("0:a:0?", cmd48)
        self.assertNotIn("-ar", cmd48)

    def test_align_lead_fill_white(self):
        # 偏移是目标轨道自身的位移：视频延后（+1000）时片头补画面。
        cmd = karaoke._build_align_command(
            "v.mp4", "a.wav", "out.mp4", 1000, True, "none", "libx264",
            "ffmpeg", 0, 0, "white",
        )
        self.assertTrue(any("start_mode=add:color=white" in part for part in cmd))
        self.assertIn("-shortest", cmd)

    def test_ffmpeg_options_crf(self):
        cmd = karaoke._with_ffmpeg_options(
            ["ffmpeg", "-c:v", "libx264", "-crf", "23", "out.mp4"],
            "h264_nvenc", 30, 26,
        )
        self.assertEqual(cmd[cmd.index("-crf") + 1], "26")
        self.assertEqual(cmd[cmd.index("-c:v") + 1], "h264_nvenc")
        self.assertEqual(cmd[cmd.index("-r") + 1], "30")

    def test_no_ffmpeg_error_path(self):
        errors = []
        with tempfile.TemporaryDirectory() as tmp:
            video, audio = Path(tmp) / "v.mp4", Path(tmp) / "a.wav"
            video.write_bytes(b"x")
            audio.write_bytes(b"x")
            with patch.object(karaoke.shutil, "which", return_value=None):
                with patch.object(karaoke, "emit_error", side_effect=lambda *a, **kw: errors.append(a) or 1):
                    code = karaoke.cmd_karaoke({
                        "action": "align_export", "taskId": "t5",
                        "video": str(video), "audio": str(audio), "outDir": "whatever",
                    })
        self.assertEqual(code, 1)
        self.assertEqual(errors[-1][0], "KARAOKE_FAILED")
        self.assertIn("ffmpeg", errors[-1][1])

    def test_separate_start_requires_model(self):
        errors = []
        with patch.object(karaoke, "emit_error", side_effect=lambda *a, **kw: errors.append(a) or 1):
            code = karaoke.cmd_karaoke({"action": "separate_start", "taskId": "t6", "input": "a.wav"})
        self.assertEqual(code, 1)
        self.assertIn("model", errors[-1][1])

    def test_separation_paths_detects_harmony_stem(self):
        captured = {"outputs": [
            {"stem": "vocals", "path": "/tmp/v.wav"},
            {"stem": "other", "path": "/tmp/o.wav"},
        ]}
        paths = karaoke._separation_paths(captured, Path("/tmp"))
        self.assertEqual(paths["vocals"], "/tmp/v.wav")
        self.assertEqual(paths["harmony"], "/tmp/o.wav")

    def test_separation_paths_no_fake_harmony(self):
        captured = {"outputs": [
            {"stem": "vocals", "path": "/tmp/v.wav"},
            {"stem": "instrumental", "path": "/tmp/i.wav"},
        ]}
        with tempfile.TemporaryDirectory() as tmp:
            paths = karaoke._separation_paths(captured, Path(tmp))
        self.assertEqual(paths["harmony"], "")

    def test_harmony_without_stem_errors_honestly(self):
        import types
        import tempfile

        errors = []
        with tempfile.TemporaryDirectory() as tmp:
            audio = Path(tmp) / "a.wav"
            audio.write_bytes(b"x")

            # worker_infer 依赖 yaml（bootstrap 环境没有），用最小桩替代。
            fake = types.ModuleType("worker_infer")
            fake.emit = lambda *a, **kw: None

            def fake_infer(payload):
                fake.emit("task_done", {
                    "outputs": [
                        {"stem": "vocals", "path": str(Path(tmp) / "vocals.wav")},
                        {"stem": "instrumental", "path": str(Path(tmp) / "inst.wav")},
                    ],
                }, task_id=payload["taskId"])
                return 0

            fake.cmd_infer = fake_infer
            with patch.dict(sys.modules, {"worker_infer": fake}):
                with patch.object(karaoke, "emit_error", side_effect=lambda *a, **kw: errors.append(a) or 1):
                    code = karaoke.cmd_karaoke({
                        "action": "separate_start", "taskId": "harm1", "model": "htdemucs",
                        "input": str(audio), "outDir": str(Path(tmp) / "out"), "tasks": ["harmony"],
                    })
        self.assertEqual(code, 1)
        self.assertIn("和声", errors[-1][1])
        self.assertIn("other/karaoke", errors[-1][1])

    def test_download_cancel_marker(self):
        with tempfile.TemporaryDirectory() as tmp:
            with patch.object(karaoke, "TEMP_ROOT", Path(tmp)):
                done = []
                with patch.object(karaoke, "emit", side_effect=lambda *a, **kw: done.append((a, kw))):
                    karaoke.cmd_karaoke({"action": "download_cancel", "taskId": "target", "id": "t7"})
                self.assertTrue(karaoke._cancel_marker("target").exists())
                self.assertTrue(done[-1][0][1]["cancelled"])

    def test_output_dir_outside_project_is_redirected(self):
        # dev-env 把 TMPDIR 指向项目内目录，所以显式构造一个项目外路径：
        # 不创建它，仅验证 _safe_output_dir 的回退与隔离语义。
        outside = Path.home() / "soundflow-outside-test"
        self.assertNotEqual(karaoke.PROJECT_ROOT, outside)
        self.assertFalse(outside.is_relative_to(karaoke.PROJECT_ROOT.resolve()))
        result = karaoke._safe_output_dir(outside, "outside-test")
        self.assertTrue(result.is_relative_to(karaoke.PROJECT_ROOT.resolve()))
        self.assertEqual(result, (karaoke.OUTPUT_ROOT / "outside-test").resolve())
        self.assertTrue(result.exists())
        self.assertFalse(outside.exists())


if __name__ == "__main__":
    unittest.main()
