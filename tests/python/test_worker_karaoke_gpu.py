# -*- coding: utf-8 -*-
"""subtitle_export_gpu 单测：PNG 序列命令、编码器映射/回退、音轨、输出边界、帧目录所有权。"""
import sys
import tempfile
import unittest
from contextlib import ExitStack
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "python"))

import worker_cancel
import worker_karaoke as karaoke


class _Proc:
    def __init__(self, returncode=0, stdout="", stderr=""):
        self.returncode = returncode
        self.stdout = stdout
        self.stderr = stderr


class GpuExportTests(unittest.TestCase):
    def setUp(self):
        worker_cancel.watch({})

    def _frames(self, count=3, extra=()):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        directory = Path(tmp.name) / "karaoke_frames" / "task_1"
        directory.mkdir(parents=True)
        for index in range(count):
            (directory / f"frame_{index:06d}.png").write_bytes(b"\x89PNG\r\n\x1a\n")
        for name in extra:
            (directory / name).write_bytes(b"\x89PNG\r\n\x1a\n")
        return directory

    def _run_gpu(self, payload, *, encoder_stdout="", fail_first_encode=False, temp_root=None):
        calls, events = [], []

        def fake_run(cmd, **kwargs):
            calls.append((list(cmd), kwargs))
            if "-encoders" in cmd:
                return _Proc(stdout=encoder_stdout)
            if fail_first_encode and len(calls) == 2:
                return _Proc(returncode=1, stderr="hardware encoder init failed")
            return _Proc()

        with ExitStack() as stack:
            stack.enter_context(patch.object(karaoke, "_require_tool", return_value="ffmpeg"))
            stack.enter_context(patch.object(karaoke, "_run", side_effect=fake_run))
            stack.enter_context(patch.object(
                karaoke, "emit", side_effect=lambda *a, **kw: events.append((a, kw))
            ))
            if temp_root is not None:
                stack.enter_context(patch.object(
                    karaoke, "_gpu_app_temp_root", return_value=temp_root
                ))
            code = karaoke.cmd_karaoke({
                "action": "subtitle_export_gpu", "taskId": "gpu1", **payload,
            })
        return code, calls, events

    @staticmethod
    def _encode_commands(calls):
        return [cmd for cmd, _ in calls if "-encoders" not in cmd]

    def test_action_registered(self):
        self.assertIn("subtitle_export_gpu", karaoke._ACTIONS)

    def test_png_sequence_input_and_project_output(self):
        frames = self._frames(4)
        outside = Path.home() / "soundflow-gpu-outside-test"
        code, calls, events = self._run_gpu({
            "framesDir": str(frames), "fps": 25, "outDir": str(outside),
            "encoder": "cpu", "codec": "h264", "crf": 21, "preset": "fast",
        })
        self.assertEqual(code, 0)
        self.assertEqual(len(calls), 2)  # -encoders 探测 + 一次合成
        cmd = self._encode_commands(calls)[0]
        self.assertEqual(cmd[cmd.index("-framerate") + 1], "25")
        self.assertEqual(cmd[cmd.index("-start_number") + 1], "0")
        self.assertIn(str(frames / "frame_%06d.png"), cmd)
        self.assertEqual(cmd[cmd.index("-crf") + 1], "21")
        self.assertEqual(cmd[cmd.index("-preset") + 1], "fast")
        self.assertEqual(cmd[cmd.index("-c:v") + 1], "libx264")
        output = Path(cmd[-1])
        self.assertEqual(output.name, "subtitle_export_gpu.mp4")
        self.assertEqual(output.parent, (karaoke.OUTPUT_ROOT / "subtitles_gpu").resolve())
        self.assertTrue(output.is_relative_to(karaoke.PROJECT_ROOT.resolve()))
        self.assertFalse(outside.exists())
        done = events[-1][0][1]
        self.assertEqual(done, {
            "path": str(output), "encoder": "cpu", "codec": "h264",
            "backend": "gpu", "frames": 4, "fps": 25,
        })

    def test_hardware_encoder_mappings(self):
        expectations = (
            ("nvenc", "h264", "h264_nvenc"),
            ("qsv", "h264", "h264_qsv"),
            ("amf", "h264", "h264_amf"),
            ("videotoolbox", "h264", "h264_videotoolbox"),
            ("nvenc", "hevc", "hevc_nvenc"),
        )
        for mode, codec, expected in expectations:
            with self.subTest(mode=mode, codec=codec):
                frames = self._frames(2)
                code, calls, events = self._run_gpu({
                    "framesDir": str(frames), "fps": 30, "outDir": "gpu-export",
                    "encoder": mode, "codec": codec,
                }, encoder_stdout=f" V....D {expected}\n V....D libx264\n")
                self.assertEqual(code, 0)
                cmd = self._encode_commands(calls)[0]
                self.assertEqual(cmd[cmd.index("-c:v") + 1], expected)
                if codec == "hevc":
                    self.assertEqual(cmd[cmd.index("-tag:v") + 1], "hvc1")
                self.assertEqual(events[-1][0][1]["encoder"], mode)
                self.assertEqual(events[-1][0][1]["backend"], "gpu")
                self.assertNotIn("libass", cmd)

    def test_auto_selects_available_hardware(self):
        frames = self._frames(2)
        code, calls, events = self._run_gpu({
            "framesDir": str(frames), "fps": 30, "outDir": "gpu-auto",
            "encoder": "auto", "codec": "h264",
        }, encoder_stdout=" V....D h264_qsv\n V....D libx264\n")
        self.assertEqual(code, 0)
        cmd = self._encode_commands(calls)[0]
        self.assertEqual(cmd[cmd.index("-c:v") + 1], "h264_qsv")
        self.assertEqual(events[-1][0][1]["encoder"], "qsv")

    def test_hardware_unavailable_falls_back_to_cpu(self):
        for codec, cpu in (("h264", "libx264"), ("hevc", "libx265")):
            with self.subTest(codec=codec):
                frames = self._frames(2)
                code, calls, events = self._run_gpu({
                    "framesDir": str(frames), "fps": 30, "outDir": "gpu-fallback",
                    "encoder": "nvenc", "codec": codec,
                }, encoder_stdout=" V....D libx264\n V....D libx265\n")
                self.assertEqual(code, 0)
                cmd = self._encode_commands(calls)[0]
                self.assertEqual(cmd[cmd.index("-c:v") + 1], cpu)
                stages = [event[0][1]["message"] for event in events
                          if event[0][0] == "task_stage"]
                self.assertTrue(any("回退" in message and "CPU" in message for message in stages))
                done = events[-1][0][1]
                self.assertEqual(done["encoder"], "cpu")
                self.assertEqual(done["backend"], "gpu")  # 帧仍是 GPU 渲染的
                self.assertNotIn("libass", cmd)

    def test_hardware_runtime_failure_retries_cpu(self):
        frames = self._frames(2)
        code, calls, events = self._run_gpu({
            "framesDir": str(frames), "fps": 30, "outDir": "gpu-retry",
            "encoder": "nvenc", "codec": "h264",
        }, encoder_stdout=" V....D h264_nvenc\n V....D libx264\n", fail_first_encode=True)
        self.assertEqual(code, 0)
        commands = self._encode_commands(calls)
        self.assertEqual(len(commands), 2)
        self.assertEqual(commands[0][commands[0].index("-c:v") + 1], "h264_nvenc")
        self.assertEqual(commands[1][commands[1].index("-c:v") + 1], "libx264")
        stages = [event[0][1]["message"] for event in events if event[0][0] == "task_stage"]
        self.assertTrue(any("编码失败" in message and "回退" in message for message in stages))
        self.assertEqual(events[-1][0][1]["encoder"], "cpu")

    def test_audio_tracks_optional(self):
        frames = self._frames(2)
        code, calls, _ = self._run_gpu({
            "framesDir": str(frames), "fps": 30, "outDir": "gpu-silent",
            "encoder": "cpu", "codec": "h264",
        })
        cmd = self._encode_commands(calls)[0]
        self.assertEqual(cmd.count("-i"), 1)
        self.assertNotIn("1:a:0", cmd)
        self.assertNotIn("-c:a", cmd)

        code, calls, _ = self._run_gpu({
            "framesDir": str(frames), "fps": 30, "outDir": "gpu-audio",
            "encoder": "cpu", "codec": "h264",
            "audioPath": "vocal.wav", "backgroundAudioPath": "inst.wav",
        })
        self.assertEqual(code, 0)
        cmd = self._encode_commands(calls)[0]
        self.assertEqual(cmd.count("-i"), 3)
        self.assertEqual(cmd[cmd.index("-i") + 1], str(frames / "frame_%06d.png"))
        self.assertIn("vocal.wav", cmd)
        self.assertIn("inst.wav", cmd)
        self.assertIn("1:a:0", cmd)
        self.assertIn("2:a:0", cmd)
        self.assertEqual(cmd[cmd.index("-c:a") + 1], "aac")
        self.assertIn("-shortest", cmd)

    def test_relative_frames_dir_resolves_under_app_temp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        safe_id = "gpu_1_ab12"
        frames = root / "karaoke_frames" / safe_id
        frames.mkdir(parents=True)
        for index in range(2):
            (frames / f"frame_{index:06d}.png").write_bytes(b"\x89PNG\r\n\x1a\n")
        code, calls, events = self._run_gpu({
            "framesDir": f"karaoke_frames/{safe_id}",
            "framesTaskId": safe_id, "frameDirName": f"karaoke_frames/{safe_id}",
            "fps": 30, "outDir": "gpu-relative", "encoder": "cpu", "codec": "h264",
        }, temp_root=root)
        self.assertEqual(code, 0)
        cmd = self._encode_commands(calls)[0]
        self.assertIn(str(frames / "frame_%06d.png"), cmd)
        self.assertEqual(events[-1][0][1]["frames"], 2)

    def test_frames_task_id_used_when_worker_task_id_differs(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        root = Path(tmp.name)
        safe_id = "gpu_2_cd34"
        frames = root / "karaoke_frames" / safe_id
        frames.mkdir(parents=True)
        (frames / "frame_000000.png").write_bytes(b"\x89PNG\r\n\x1a\n")
        code, calls, events = self._run_gpu({
            "framesDir": "", "framesTaskId": safe_id,
            "frameDirName": f"karaoke_frames/{safe_id}",
            "fps": 30, "outDir": "gpu-frames-id", "encoder": "cpu", "codec": "h264",
        }, temp_root=root)
        self.assertEqual(code, 0)
        self.assertIn(str(frames / "frame_%06d.png"), self._encode_commands(calls)[0])
        self.assertEqual(events[-1][0][1]["frames"], 1)
        self.assertEqual(karaoke._gpu_safe_task_id("../evil/.."), ".._evil_..")

    def test_frame_gap_counts_contiguous_sequence(self):
        frames = self._frames(2, extra=("frame_000003.png",))
        code, _, events = self._run_gpu({
            "framesDir": str(frames), "fps": 24, "outDir": "gpu-gap",
            "encoder": "cpu", "codec": "h264",
        })
        self.assertEqual(code, 0)
        self.assertEqual(events[-1][0][1]["frames"], 2)

    def test_python_never_deletes_frame_dir(self):
        for keep in (True, False):
            with self.subTest(keepFrames=keep):
                frames = self._frames(3)
                code, _, _ = self._run_gpu({
                    "framesDir": str(frames), "fps": 30, "outDir": "gpu-keep",
                    "encoder": "cpu", "codec": "h264", "keepFrames": keep,
                })
                self.assertEqual(code, 0)
                self.assertTrue(frames.is_dir())
                self.assertEqual(len(list(frames.glob("frame_*.png"))), 3)

    def test_missing_ffmpeg_reports_chinese_error(self):
        frames = self._frames(1)
        errors = []
        with patch.object(karaoke.shutil, "which", return_value=None), \
             patch.object(karaoke, "emit_error",
                          side_effect=lambda *a, **kw: errors.append(a) or 1):
            code = karaoke.cmd_karaoke({
                "action": "subtitle_export_gpu", "taskId": "gpu-err",
                "framesDir": str(frames), "outDir": "gpu-err",
            })
        self.assertEqual(code, 1)
        self.assertEqual(errors[-1][0], "KARAOKE_FAILED")
        self.assertIn("ffmpeg", errors[-1][1])
        self.assertIn("未找到", errors[-1][1])


    def test_safe_output_dir_project_relative_outputs_not_duplicated(self):
        expected = (karaoke.PROJECT_ROOT / "data" / "outputs" / "gpu_e2e").resolve()
        for raw in ("data/outputs/gpu_e2e", "./data/outputs/gpu_e2e"):
            with self.subTest(raw=raw):
                result = karaoke._safe_output_dir(raw, "subtitles_gpu")
                self.assertEqual(result, expected)
                self.assertEqual(result.name, "gpu_e2e")

    def test_safe_output_dir_plain_relative_keeps_output_root(self):
        result = karaoke._safe_output_dir("subtitles_gpu", "subtitles_gpu")
        expected = (karaoke.OUTPUT_ROOT / "subtitles_gpu").resolve()
        self.assertEqual(result, expected)
        self.assertEqual(result.name, "subtitles_gpu")


class NativeExportTests(unittest.TestCase):
    """subtitle_export_native：侧车帧渲染 → ffmpeg 合成（不真启动侧车/GPU）。"""

    def setUp(self):
        worker_cancel.watch({})

    def test_action_registered(self):
        self.assertIn("subtitle_export_native", karaoke._ACTIONS)

    def test_native_export_pipeline(self):
        calls, events = [], []

        def fake_run(cmd, **kwargs):
            calls.append((list(cmd), kwargs))
            return _Proc()

        def fake_render(track, style, times, width, height, **kwargs):
            out = Path(kwargs["out_dir"])
            out.mkdir(parents=True, exist_ok=True)
            for index in range(len(times)):
                (out / f"frame_{index:06d}.png").write_bytes(b"png")
            return [str(out / f"frame_{i:06d}.png") for i in range(len(times))]

        with ExitStack() as stack:
            stack.enter_context(patch.object(karaoke, "_require_tool", return_value="ffmpeg"))
            stack.enter_context(patch.object(karaoke, "_run", side_effect=fake_run))
            stack.enter_context(patch.object(karaoke, "emit", side_effect=lambda *a, **kw: events.append((a, kw))))
            stack.enter_context(patch.dict(sys.modules, {"karaoke_skia_render": _NativeRenderModule(fake_render)}))
            code = karaoke.cmd_karaoke({
                "action": "subtitle_export_native", "taskId": "native1",
                "times": [0, 1000, 2000], "width": 640, "height": 360, "fps": 30,
                "track": {"lines": []}, "style": {}, "outDir": "native-e2e",
                "audioPath": "data/audio.wav", "codec": "h264", "encoder": "cpu",
            })
        self.assertEqual(code, 0)
        encode_cmds = [cmd for cmd, _ in calls if "-encoders" not in cmd]
        self.assertTrue(any("frame_%06d.png" in " ".join(cmd) for cmd in encode_cmds))
        self.assertTrue(any("karaoke_native_frames" in " ".join(cmd) for cmd in encode_cmds))
        done = next((a[1] for a, _ in events if a[0] == "task_done"), {})
        self.assertEqual(done.get("backend"), "skia-native")
        self.assertEqual(done.get("frames"), 3)
        self.assertFalse(done.get("hardware"))

    def test_native_export_missing_times_errors(self):
        errors = []
        with patch.object(karaoke, "_require_tool", return_value="ffmpeg"), \
             patch.object(karaoke, "emit_error", side_effect=lambda *a, **kw: errors.append(a) or 1):
            code = karaoke.cmd_karaoke({
                "action": "subtitle_export_native", "taskId": "native-err", "times": [],
            })
        self.assertEqual(code, 1)
        self.assertIn("times", errors[-1][1])


class _NativeRenderModule:
    """最小 karaoke_skia_render 桩：render_frames_to_png + discover_cjk_font。"""

    def __init__(self, render_fn):
        self.render_frames_to_png = render_fn
        self.discover_cjk_font = lambda: "C:/Windows/Fonts/simhei.ttf"
        self.KaraokeSkiaRenderError = RuntimeError


if __name__ == "__main__":
    unittest.main()
