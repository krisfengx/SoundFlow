# -*- coding: utf-8 -*-
"""B 档字幕导出单测：编码器、分段、进度、看门狗、取消与错误路径。

全部 ffmpeg 调用均通过注入的 runner / popen fake 完成，不启动真实子进程。
"""
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "python"))

import karaoke_export as ke
import worker_cancel
import worker_karaoke as karaoke


class Completed:
    def __init__(self, stdout="", stderr="", returncode=0):
        self.stdout = stdout
        self.stderr = stderr
        self.returncode = returncode


class FakeProcess:
    def __init__(self, lines=(), code=0):
        self.stdout = list(lines)
        self.stderr = []
        self._code = code
        self.terminated = False
        self.killed = False

    def poll(self):
        return self._code

    def wait(self, timeout=None):
        return self._code

    def terminate(self):
        self.terminated = True
        self._code = -15

    def kill(self):
        self.killed = True
        self._code = -9


def encoder_runner(names):
    def run(cmd):
        return Completed(stdout="\n".join(f" V....D {name}  encoder" for name in names))
    return run


class KaraokeExportTests(unittest.TestCase):
    def setUp(self):
        worker_cancel.watch({})
        root = Path(karaoke.PROJECT_ROOT) / "data" / "temp"
        root.mkdir(parents=True, exist_ok=True)
        self._tmp = tempfile.TemporaryDirectory(dir=str(root))
        self.addCleanup(self._tmp.cleanup)
        self.tmp = Path(self._tmp.name)

    # -- 编码器映射与回退 ----------------------------------------------
    def test_encoder_mapping_auto_and_fallback(self):
        plan = ke.select_encoder(
            "ffmpeg", "auto", "h264",
            runner=encoder_runner(["libx264", "h264_qsv", "h264_nvenc"]),
        )
        self.assertEqual(plan.mode, "nvenc")
        self.assertEqual(plan.ffmpeg_name, "h264_nvenc")
        self.assertTrue(plan.hardware)
        options = ke.build_encoder_options(plan, 23, "medium", "h264", 30)
        self.assertIn("-b:v", options)
        self.assertNotIn("-crf", options)

        stages = []
        plan = ke.select_encoder(
            "ffmpeg", "auto", "hevc", runner=encoder_runner(["libx265"]),
            on_stage=lambda name, message: stages.append(name),
        )
        self.assertEqual(plan.mode, "cpu")
        self.assertEqual(plan.ffmpeg_name, "libx265")
        self.assertIn("encoder_fallback", stages)

        plan = ke.select_encoder(
            "ffmpeg", "nvenc", "h264", runner=encoder_runner(["libx264"]),
            on_stage=lambda name, message: stages.append(name),
        )
        self.assertEqual(plan.mode, "cpu")
        self.assertIn("libx264", plan.ffmpeg_name)

        plan = ke.select_encoder(
            "ffmpeg", "videotoolbox", "hevc",
            runner=encoder_runner(["libx265", "hevc_videotoolbox"]),
        )
        options = ke.build_encoder_options(plan, 18, "slow", "hevc", 60)
        self.assertEqual(plan.ffmpeg_name, "hevc_videotoolbox")
        self.assertIn("hvc1", options)

    def test_cpu_preset_and_bitrate_scale(self):
        plan = ke._plan_for_mode("cpu", "h264")
        options = ke.build_encoder_options(plan, 26, "veryfast", "h264", 30)
        self.assertEqual(options[options.index("-preset") + 1], "veryfast")
        self.assertEqual(options[options.index("-crf") + 1], "26")
        self.assertGreater(ke.estimate_bitrate_mbps(18, 60), ke.estimate_bitrate_mbps(28, 30))

    # -- 分段数与合并命令 ----------------------------------------------
    def test_chunk_plan_and_build_command(self):
        chunks = ke.plan_chunks(121, 4)
        self.assertEqual(len(chunks), 4)
        self.assertEqual([end - start for start, end in chunks], [31, 30, 30, 30])
        self.assertEqual(chunks[-1][1], 121)

        ass = self.tmp / "sub.ass"
        cmd = ke.build_chunk_command(
            "ffmpeg", "bg.mp4", ass, "chunk.mp4", 31, 61, 30,
            ["-c:v", "libx264", "-crf", "23"],
        )
        self.assertEqual(cmd[cmd.index("-progress") + 1], "pipe:1")
        self.assertIn("-copyts", cmd)
        self.assertTrue(any(f"ass={ke.escape_ass_filter_path(ass)}" in part for part in cmd))
        self.assertTrue(any("trim=start=1.033333:end=2.033333" in part for part in cmd))
        self.assertEqual(cmd[-1], "chunk.mp4")

    def test_range_ms_and_seconds_alias(self):
        self.assertEqual(ke.resolve_export_range({"startMs": 1000, "endMs": 2000}, 5000, 30),
                         (30, 60, 1000))
        self.assertEqual(ke.resolve_export_range({"start": 1.0, "end": 2.0}, 5000, 30),
                         (30, 60, 1000))

    def test_concat_command_and_list(self):
        list_path = self.tmp / "concat.txt"
        ke.write_concat_list(list_path, [self.tmp / "a.mp4", self.tmp / "b.mp4"])
        self.assertEqual(list_path.read_text(encoding="utf-8").count("file '"), 2)

        cmd = ke.build_concat_command("ffmpeg", list_path, "silent.wav", "out.mp4")
        self.assertEqual(cmd[cmd.index("-f") + 1], "concat")
        self.assertEqual(cmd[cmd.index("-c:v") + 1], "copy")
        self.assertEqual(cmd.count("-i"), 2)
        self.assertEqual(cmd[-1], "out.mp4")

    # -- 进度与 ETA ----------------------------------------------------
    def test_progress_parse_and_eta(self):
        self.assertEqual(ke.parse_progress_line("frame=12"), ("frame", "12"))
        self.assertIsNone(ke.parse_progress_line("warning=1"))
        self.assertEqual(ke.parse_out_time_ms("333333"), 333)
        self.assertEqual(ke.estimate_eta_seconds(30, 120, 10.0, 0.0), 30.0)
        self.assertEqual(ke.estimate_eta_seconds(30, 120, 10.0, 6.0), 15.0)
        self.assertEqual(ke.estimate_eta_seconds(120, 120, 10.0), 0.0)

        clock = [0.0]
        tracker = ke.ProgressTracker([(0, 30), (30, 60)], 30, clock=lambda: clock[0])
        tracker.observe(0, "frame", "15", now=5.0)
        tracker.observe(1, "fps", "20", now=5.0)
        clock[0] = 10.0
        stats = tracker.snapshot()
        self.assertEqual(stats["frame"], 15)
        self.assertEqual(stats["percent"], 25.0)
        self.assertEqual(stats["chunk"], 1)
        self.assertEqual(stats["chunks"], 2)
        self.assertAlmostEqual(stats["etaSeconds"], 2.2, places=1)

    def test_watchdog_uses_last_progress_not_total_time(self):
        self.assertIsNone(ke.watchdog_reason(200, 0, 0, progress_seen=False))
        self.assertEqual(ke.watchdog_reason(310, 0, 0, progress_seen=False), "startup_stall")
        self.assertIsNone(ke.watchdog_reason(200, 0, 90, progress_seen=True))
        self.assertEqual(ke.watchdog_reason(200, 0, 70, progress_seen=True), "progress_stall")

    def test_render_chunks_aggregates_frames(self):
        now = [0.0]

        def fake_sleep(_seconds):
            now[0] += 0.05

        processes = [
            FakeProcess(["frame=10\n", "fps=30\n", "out_time_ms=333333\n", "progress=end\n"]),
            FakeProcess(["frame=10\n", "fps=30\n", "progress=end\n"]),
        ]
        iterator = iter(processes)
        snapshots = []
        result = ke.render_chunks(
            commands=[["ffmpeg", "a"], ["ffmpeg", "b"]],
            chunks=[(0, 10), (10, 20)], fps=30,
            is_cancelled=lambda: False,
            on_progress=lambda stats: snapshots.append(stats),
            clock=lambda: now[0], sleep=fake_sleep,
            popen=lambda cmd: next(iterator),
        )
        self.assertTrue(result.ok)
        self.assertEqual(result.frames, 20)
        self.assertEqual(snapshots[-1]["frame"], 20)
        self.assertEqual(snapshots[-1]["percent"], 100.0)

    # -- 导出编排：回退、取消、错误 ------------------------------------
    def _export_kwargs(self, **overrides):
        ass = self.tmp / "sub.ass"
        ass.write_text("[Script Info]\n", encoding="utf-8")
        data = dict(
            ffmpeg="ffmpeg", ass_path=ass, background="",
            output=self.tmp / "out.mp4", temp_root=self.tmp,
            task_id="t-export", duration_ms=1000, fps=30,
            encoder="cpu", codec="h264", crf=23, preset="medium",
            workers=2, backend="ass", runner=encoder_runner(["libx264"]),
            clock=lambda: 0.0, sleep=lambda _seconds: None,
        )
        data.update(overrides)
        return data

    def test_export_video_auto_fallback_and_concat(self):
        calls = []

        def runner(cmd):
            calls.append(list(cmd))
            return encoder_runner(["libx264"])(cmd)

        iterator = iter([
            FakeProcess(["frame=15\n", "fps=30\n"]),
            FakeProcess(["frame=15\n", "fps=30\n"]),
        ])
        result = ke.export_video(
            **self._export_kwargs(
                encoder="auto", runner=runner, popen=lambda cmd: next(iterator),
                on_stage=lambda name, message: None,
            )
        )
        self.assertEqual(result["encoder"], "cpu")
        self.assertEqual(result["chunks"], 2)
        self.assertEqual(result["frames"], 30)
        self.assertEqual(result["durationMs"], 1000)
        self.assertEqual(
            set(result),
            {"path", "encoder", "codec", "backend", "frames", "durationMs", "chunks"},
        )
        concat = [call for call in calls if "concat" in call]
        self.assertEqual(len(concat), 1)
        self.assertEqual(concat[0][concat[0].index("-c:v") + 1], "copy")

    def test_export_video_hardware_failure_retries_cpu(self):
        stages = []
        calls = []

        def runner(cmd):
            calls.append(list(cmd))
            return encoder_runner(["libx264", "h264_nvenc"])(cmd)

        iterator = iter([
            FakeProcess(["frame=1\n"], code=1),
            FakeProcess(["frame=1\n"], code=1),
            FakeProcess(["frame=15\n", "fps=30\n"]),
            FakeProcess(["frame=15\n", "fps=30\n"]),
        ])
        result = ke.export_video(
            **self._export_kwargs(
                encoder="nvenc", runner=runner, popen=lambda cmd: next(iterator),
                on_stage=lambda name, message: stages.append(name),
            )
        )
        self.assertIn("encoder_fallback", stages)
        self.assertEqual(result["encoder"], "cpu")

    def _cancel_during_render(self):
        state = {"calls": 0}

        def is_cancelled():
            state["calls"] += 1
            return state["calls"] > 1

        return is_cancelled

    def test_cancel_cleans_intermediates(self):
        iterator = iter([FakeProcess([]), FakeProcess([])])
        with self.assertRaises(worker_cancel.TaskCancelled):
            ke.export_video(
                **self._export_kwargs(
                    popen=lambda cmd: next(iterator),
                    is_cancelled=self._cancel_during_render(),
                )
            )
        self.assertEqual(list((self.tmp / "karaoke-export").iterdir()), [])

    def test_cancel_keeps_intermediates_when_requested(self):
        iterator = iter([FakeProcess([]), FakeProcess([])])
        with self.assertRaises(worker_cancel.TaskCancelled):
            ke.export_video(
                **self._export_kwargs(
                    popen=lambda cmd: next(iterator),
                    is_cancelled=self._cancel_during_render(),
                    keep_intermediates=True,
                )
            )
        self.assertTrue(any((self.tmp / "karaoke-export").iterdir()))

    def test_no_ffmpeg_reports_chinese_error(self):
        errors = []
        with patch.object(karaoke.shutil, "which", return_value=None):
            with patch.object(
                karaoke, "emit_error",
                side_effect=lambda *args, **kwargs: errors.append(args) or 1,
            ):
                code = karaoke.cmd_karaoke({
                    "action": "subtitle_export_v2", "taskId": "t-noffmpeg",
                    "lrcText": "[00:01.00]你好", "outDir": str(self.tmp),
                })
        self.assertEqual(code, 1)
        self.assertEqual(errors[-1][0], "KARAOKE_FAILED")
        self.assertIn("ffmpeg", errors[-1][1])

    def test_action_contract_progress_and_done(self):
        captured = {}

        def fake_export(**kwargs):
            captured.update(kwargs)
            return {
                "path": str(kwargs["output"]), "encoder": "cpu", "codec": "h264",
                "backend": "ass", "frames": 30, "durationMs": 1000, "chunks": 2,
            }

        events = []
        with patch.object(karaoke.shutil, "which", return_value="ffmpeg"):
            with patch.object(karaoke, "TEMP_ROOT", self.tmp):
                with patch.object(ke, "export_video", side_effect=fake_export):
                    with patch.object(
                        karaoke, "emit",
                        side_effect=lambda *args, **kwargs: events.append((args, kwargs)),
                    ):
                        code = karaoke.cmd_karaoke({
                            "action": "subtitle_export_v2", "taskId": "t-v2",
                            "lrcText": "[00:01.00]你好", "outDir": str(self.tmp),
                            "encoder": "auto", "codec": "h264", "backend": "gpu",
                            "workers": 2, "fps": 30, "crf": 20,
                        })
        self.assertEqual(code, 0)
        self.assertEqual(captured["workers"], 2)
        self.assertEqual(captured["backend"], "gpu")
        done = [item for item in events if item[0][0] == "task_done"][-1]
        self.assertEqual(
            set(done[0][1]),
            {"path", "encoder", "codec", "backend", "frames", "durationMs", "chunks"},
        )
        progress = [item for item in events if item[0][0] == "task_progress"]
        self.assertTrue(progress)
        self.assertTrue(all("etaSeconds" in item[0][1] and "chunk" in item[0][1]
                            and "chunks" in item[0][1] for item in progress))


if __name__ == "__main__":
    unittest.main()
