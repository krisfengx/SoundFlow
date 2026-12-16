# -*- coding: utf-8 -*-
"""P0 功能单测：真实波形峰值、互相关对齐、align_export 参数落地、下载选项透传。全部 mock，不跑重活。"""
import array
import json
import math
import random
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "python"))

import karaoke_project
import worker_audio
import worker_cancel
import worker_karaoke as karaoke
from lyrics import audio_alignment


class _Proc:
    def __init__(self, returncode=0, stdout="", stderr="", raw=None):
        self.returncode = returncode
        self.stdout = raw if raw is not None else stdout
        self.stderr = stderr


class AlignTests(unittest.TestCase):
    def setUp(self):
        worker_cancel.watch({})

    def _wave_audio(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        video, audio = Path(tmp.name) / "v.mp4", Path(tmp.name) / "a.wav"
        video.write_bytes(b"x")
        audio.write_bytes(b"x")
        return str(video), str(audio)

    @staticmethod
    def _noise(length):
        rng = random.Random(20261206)
        return [rng.random() for _ in range(length)]

    def test_new_actions_registered(self):
        self.assertIn("align_auto", karaoke._ACTIONS)
        self.assertIn("waveform_peaks", karaoke._ACTIONS)

    def test_correlation_matches_upstream_metric_contract(self):
        # 上游口径：80 峰值/秒（12.5ms/step），原始点积 + 次峰排除。
        base = self._noise(420)
        result = audio_alignment.find_offset_ms(base[:-8], base[8:], hop_ms=12.5, search_ms=6000)
        self.assertEqual(result["offsetMs"], 100)
        self.assertEqual(result["mediaOffsetMs"], -100)
        self.assertEqual(result["searchRangeMs"], 6000)
        self.assertGreater(result["score"], result["secondScore"])
        self.assertGreater(result["confidence"], 0)
        self.assertGreater(result["overlapMs"], 0)

    def test_correlation_pure_python_fallback(self):
        base = self._noise(420)

        def no_numpy(*args, **kwargs):
            raise ImportError("numpy missing")

        with patch.object(audio_alignment, "_correlation_scores_numpy", side_effect=no_numpy):
            result = audio_alignment.find_offset_ms(base[:-8], base[8:], hop_ms=12.5, search_ms=6000)
        self.assertEqual(result["offsetMs"], 100)
        self.assertGreater(result["score"], result["secondScore"])

    def test_decode_mono_pcm_uses_s16le_8k_from_ffmpeg(self):
        values = array.array("h", [100, -200, 3000, -400])
        commands = []

        def fake_run(cmd, **kwargs):
            commands.append(cmd)
            return _Proc(raw=values.tobytes())

        with patch.object(audio_alignment.subprocess, "run", side_effect=fake_run):
            pcm = audio_alignment.decode_mono_pcm("song.mp4", "ffmpeg")
        self.assertEqual(list(pcm), list(values))
        self.assertIn("-f", commands[0])
        self.assertEqual(commands[0][commands[0].index("-f") + 1], "s16le")
        self.assertEqual(commands[0][commands[0].index("-ar") + 1], "8000")
        self.assertIn("pipe:1", commands[0])

    def test_align_offset_ms_detects_delayed_audio_and_view_start(self):
        """合成 s16le：音频比视频晚 0.5s；offsetMs 应是施加到音频的 -500ms。"""
        # 峰值包络必须有起伏且不能周期重复（否则视图切片后会出现滞后整数周期的伪峰）。
        seconds, rate, delay_samples = 8, 8000, 4000
        noise = array.array("h", (
            int(20000 * (0.55 + 0.45 * math.sin(2 * math.pi * (0.6 * index / rate + 0.02 * (index / rate) ** 2)))
                * math.sin(2 * math.pi * 440 * index / rate))
            for index in range(seconds * rate)
        ))
        silent = array.array("h", [0]) * delay_samples
        pcm_by_path = {
            "v.mp4": noise.tobytes(),
            "a.wav": (silent + noise).tobytes()[:len(noise.tobytes())],
        }

        def fake_run(cmd, **kwargs):
            path = next(item for item in cmd if item in pcm_by_path)
            return _Proc(raw=pcm_by_path[path])

        with patch.object(audio_alignment.subprocess, "run", side_effect=fake_run):
            result = audio_alignment.align_offset_ms(
                "v.mp4", "a.wav", "ffmpeg", search_ms=6000, start_ms=0,
            )
            # 从 1s 起搜索仍应找到同一相对偏移。
            sliced = audio_alignment.align_offset_ms(
                "v.mp4", "a.wav", "ffmpeg", search_ms=6000, start_ms=1000,
            )
        self.assertAlmostEqual(result["offsetMs"], -delay_samples * 1000 / rate, delta=25)
        self.assertAlmostEqual(sliced["offsetMs"], -delay_samples * 1000 / rate, delta=25)
        self.assertEqual(sliced["viewStartMs"], 1000)

    def test_align_auto_dispatch_emits_real_offset(self):
        video, audio = self._wave_audio()
        done = []
        aligned = {
            "offsetMs": -1230, "mediaOffsetMs": 1230, "confidence": 0.87,
            "searchRangeMs": 6000, "score": 0.91, "secondScore": 0.12,
            "overlapMs": 420000, "searchSeconds": 6.0, "viewStartMs": 1500,
        }
        with patch.object(karaoke, "_require_tool", return_value="ffmpeg"), \
             patch.object(audio_alignment, "align_offset_ms", return_value=dict(aligned)), \
             patch.object(karaoke, "emit", side_effect=lambda *a, **kw: done.append((a, kw))):
            code = karaoke.cmd_karaoke({
                "action": "align_auto", "taskId": "a1", "video": video, "audio": audio,
            })
        self.assertEqual(code, 0)
        payload = done[-1][0][1]
        self.assertEqual(payload["offsetMs"], -1230)
        self.assertEqual(payload["confidence"], 0.87)
        self.assertEqual(payload["searchRangeMs"], 6000)
        self.assertEqual(payload["mediaOffsetMs"], 1230)
        self.assertEqual(payload["score"], 0.91)
        self.assertEqual(payload["secondScore"], 0.12)
        self.assertEqual(payload["overlapMs"], 420000)
        self.assertEqual(payload["viewStartMs"], 1500)
        self.assertEqual(payload["results"][0]["offsetMs"], -1230)

    def test_waveform_uses_worker_peaks(self):
        video, audio = self._wave_audio()
        done = []

        def fake_cmd(_payload):
            worker_audio.emit("waveform_peaks", {
                "peaks": [0.11, 0.42, 0.77], "duration": 1.5,
            })

        with patch.object(karaoke, "_require_tool", return_value="ffmpeg"), \
             patch.object(karaoke, "_decode_align_wav"), \
             patch.object(worker_audio, "cmd_waveform_peaks", side_effect=fake_cmd), \
             patch.object(karaoke, "emit", side_effect=lambda *a, **kw: done.append((a, kw))):
            code = karaoke.cmd_karaoke({
                "action": "waveform_peaks", "taskId": "w1", "video": video, "audio": audio,
            })
        self.assertEqual(code, 0)
        payload = done[-1][0][1]
        self.assertEqual(payload["videoPeaks"], [0.11, 0.42, 0.77])
        self.assertEqual(payload["results"][1]["source"], "worker")

    def test_waveform_falls_back_to_real_wav_peaks(self):
        video, audio = self._wave_audio()
        done = []

        def broken(_payload):
            raise RuntimeError("numpy missing")

        with patch.object(karaoke, "_require_tool", return_value="ffmpeg"), \
             patch.object(karaoke, "_decode_align_wav"), \
             patch.object(karaoke, "_waveform_simple_wav_peaks",
                          side_effect=lambda *_: ([0.3, 0.9], 2400)), \
             patch.object(worker_audio, "cmd_waveform_peaks", side_effect=broken), \
             patch.object(karaoke, "emit", side_effect=lambda *a, **kw: done.append((a, kw))):
            code = karaoke.cmd_karaoke({
                "action": "waveform_peaks", "taskId": "w2", "video": video, "audio": audio,
            })
        self.assertEqual(code, 0)
        payload = done[-1][0][1]
        self.assertEqual(payload["audioPeaks"], [0.3, 0.9])
        self.assertEqual(payload["audioDurationMs"], 2400)
        self.assertEqual(payload["results"][0]["source"], "fallback")

    def test_export_honours_reencode_keepaudio_cut_and_target(self):
        video, audio = self._wave_audio()
        commands = []
        with patch.object(karaoke, "_require_tool", return_value="ffmpeg"), \
             patch.object(karaoke, "_probe_duration_ms", side_effect=[100000, 110000]), \
             patch.object(karaoke, "_probe_has_audio", return_value=True), \
             patch.object(karaoke, "_resolve_align_encoder",
                          return_value=("h264_nvenc", ["-c:v", "h264_nvenc"], "nvenc")), \
             patch.object(karaoke, "_run", side_effect=lambda cmd, **kw: commands.append(cmd) or _Proc()), \
             patch.object(karaoke, "emit", side_effect=lambda *a, **kw: None):
            code = karaoke.cmd_karaoke({
                "action": "align_export", "taskId": "e1", "video": video, "audio": audio,
                "offsetMs": 1000, "leadFill": "black", "tailMode": "none",
                "encoder": "hardware", "outDir": "align-test", "alignTarget": "subtitle",
                "cutPointMs": 2500, "reencode1080p60": True, "keepAudio": True,
            })
        self.assertEqual(code, 0)
        cmd = commands[-1]
        self.assertIn("-c:v", cmd)
        self.assertEqual(cmd[cmd.index("-c:v") + 1], "h264_nvenc")
        self.assertNotIn("hardware", cmd)
        self.assertIn("-t", cmd)
        self.assertEqual(cmd[cmd.index("-t") + 1], "2.5")
        self.assertIn("[va]", cmd[cmd.index("-filter_complex") + 1])
        self.assertNotIn("-shortest", cmd)
        # 对齐字幕视频时偏移作用在视频轨：offsetMs=1000 → 视频片头补 1s 黑场。
        self.assertIn("tpad=start_duration=1", cmd[cmd.index("-filter_complex") + 1])

    def test_export_subtitle_negative_offset_trims_video_head(self):
        video, audio = self._wave_audio()
        commands = []
        with patch.object(karaoke, "_require_tool", return_value="ffmpeg"), \
             patch.object(karaoke, "_probe_duration_ms", side_effect=[100000, 110000]), \
             patch.object(karaoke, "_probe_has_audio", return_value=False), \
             patch.object(karaoke, "_resolve_align_encoder",
                          return_value=("libx264", ["-c:v", "libx264"], "cpu")), \
             patch.object(karaoke, "_run", side_effect=lambda cmd, **kw: commands.append(cmd) or _Proc()), \
             patch.object(karaoke, "emit", side_effect=lambda *a, **kw: None):
            code = karaoke.cmd_karaoke({
                "action": "align_export", "taskId": "e3", "video": video, "audio": audio,
                "offsetMs": -4893, "leadFill": "crop", "alignTarget": "subtitle",
                "reencode1080p60": True,
            })
        self.assertEqual(code, 0)
        filters = commands[-1][commands[-1].index("-filter_complex") + 1]
        # 视频提前 → 裁掉多余片头，不补画面
        self.assertIn("trim=start=4.893", filters)
        self.assertNotIn("tpad=start_duration", filters)

    def test_align_command_moves_audio_track_for_vocals_target(self):
        video, audio = self._wave_audio()
        cmd = karaoke._build_align_command(
            video, audio, "out.mp4", 800, True, "none", "libx264", "ffmpeg",
            100000, 110000, "black", reencode=True, align_target="vocals",
        )
        filters = cmd[cmd.index("-filter_complex") + 1]
        self.assertIn("adelay=800|800", filters)
        self.assertNotIn("tpad=start_duration", filters)

    def test_export_vocals_target_writes_wav(self):
        video, audio = self._wave_audio()
        commands = []
        done = []
        with patch.object(karaoke, "_require_tool", return_value="ffmpeg"), \
             patch.object(karaoke, "_probe_has_audio", return_value=True), \
             patch.object(karaoke, "_run", side_effect=lambda cmd, **kw: commands.append(cmd) or _Proc()), \
             patch.object(karaoke, "emit", side_effect=lambda *a, **kw: done.append((a, kw))):
            code = karaoke.cmd_karaoke({
                "action": "align_export", "taskId": "e5", "video": video, "audio": audio,
                "offsetMs": -1200, "alignTarget": "vocals", "outDir": "align-test",
            })
        self.assertEqual(code, 0)
        cmd = commands[-1]
        self.assertIn("-c:a", cmd)
        self.assertEqual(cmd[cmd.index("-c:a") + 1], "pcm_s16le")
        self.assertIn("atrim=start=1.2", cmd[cmd.index("-af") + 1])
        self.assertTrue(cmd[-1].endswith(".wav"))
        self.assertEqual(done[-1][0][1]["kind"], "wav")

    def test_export_vocals_positive_offset_pads_silence(self):
        video, audio = self._wave_audio()
        commands = []
        with patch.object(karaoke, "_require_tool", return_value="ffmpeg"), \
             patch.object(karaoke, "_probe_has_audio", return_value=True), \
             patch.object(karaoke, "_run", side_effect=lambda cmd, **kw: commands.append(cmd) or _Proc()), \
             patch.object(karaoke, "emit", side_effect=lambda *a, **kw: None):
            code = karaoke.cmd_karaoke({
                "action": "align_export", "taskId": "e6", "video": video, "audio": audio,
                "offsetMs": 2400, "alignTarget": "vocals", "outDir": "align-test",
                "nameTemplate": "{audio_name}_synced",
            })
        self.assertEqual(code, 0)
        cmd = commands[-1]
        self.assertIn("adelay=2400|2400", cmd[cmd.index("-af") + 1])
        self.assertTrue(cmd[-1].endswith("a_synced.wav"))

    def test_export_stream_copy_moves_timestamps(self):
        video, audio = self._wave_audio()
        commands = []
        with patch.object(karaoke, "_require_tool", return_value="ffmpeg"), \
             patch.object(karaoke, "_probe_duration_ms", side_effect=[100000, 110000]), \
             patch.object(karaoke, "_resolve_align_encoder",
                          return_value=("libx264", ["-c:v", "libx264"], "cpu")), \
             patch.object(karaoke, "_run", side_effect=lambda cmd, **kw: commands.append(cmd) or _Proc()), \
             patch.object(karaoke, "emit", side_effect=lambda *a, **kw: None):
            code = karaoke.cmd_karaoke({
                "action": "align_export", "taskId": "e2", "video": video, "audio": audio,
                "offsetMs": -750, "alignTarget": "subtitle", "reencode1080p60": False,
            })
        self.assertEqual(code, 0)
        cmd = commands[-1]
        self.assertEqual(cmd[cmd.index("-c:v") + 1], "copy")
        self.assertIn("-itsoffset", cmd)
        self.assertEqual(cmd[cmd.index("-itsoffset") + 1], "-0.75")
        self.assertNotIn("-filter_complex", cmd)

    def test_hardware_encoder_maps_to_real_name_and_falls_back(self):
        with patch.object(karaoke, "_gpu_available_encoders", return_value={"h264_nvenc", "libx264"}):
            name, options, mode = karaoke._resolve_align_encoder("ffmpeg", "hardware", "enc1")
        self.assertEqual(name, "h264_nvenc")
        self.assertEqual(options[:2], ["-c:v", "h264_nvenc"])
        self.assertEqual(mode, "nvenc")
        stages = []
        with patch.object(karaoke, "_gpu_available_encoders", return_value={"libx264"}), \
             patch.object(karaoke, "_stage", side_effect=lambda *a, **kw: stages.append(a)):
            name, _, mode = karaoke._resolve_align_encoder("ffmpeg", "hardware", "enc2")
        self.assertEqual(name, "libx264")
        self.assertEqual(mode, "cpu")
        self.assertTrue(any("回退" in item[2] for item in stages))

    def test_project_actions_registered_and_dispatched(self):
        actions = {"karaoke_project_save", "karaoke_project_load", "karaoke_project_list"}
        self.assertTrue(actions.issubset(karaoke._ACTIONS))
        sample = {"version": 1, "name": "示例工程"}
        project_path = Path("data/editor-projects/karaoke/demo.yurika")
        done = []
        with patch.object(karaoke_project, "project_path", return_value=project_path), \
             patch.object(karaoke_project, "save_project", return_value=sample) as save, \
             patch.object(karaoke, "emit", side_effect=lambda *a, **kw: done.append((a, kw))):
            code = karaoke.cmd_karaoke({
                "action": "karaoke_project_save", "taskId": "p1",
                "name": "demo", "project": json.dumps(sample), "backup": True,
            })
        self.assertEqual(code, 0)
        self.assertTrue(save.called)
        self.assertTrue(save.call_args.kwargs["backup"])
        self.assertEqual(done[-1][0][1]["path"], str(project_path))

        done.clear()
        with patch.object(karaoke_project, "project_path", return_value=project_path), \
             patch.object(karaoke_project, "load_project", return_value=sample), \
             patch.object(karaoke, "emit", side_effect=lambda *a, **kw: done.append((a, kw))):
            code = karaoke.cmd_karaoke({
                "action": "karaoke_project_load", "taskId": "p2", "name": "demo",
            })
        self.assertEqual(code, 0)
        self.assertEqual(done[-1][0][1]["project"], sample)

        done.clear()
        with patch.object(karaoke_project, "list_projects", return_value=[{"name": "demo"}]), \
             patch.object(karaoke, "emit", side_effect=lambda *a, **kw: done.append((a, kw))):
            code = karaoke.cmd_karaoke({"action": "karaoke_project_list", "taskId": "p3"})
        self.assertEqual(code, 0)
        self.assertEqual(done[-1][0][1]["projects"][0]["name"], "demo")

    def test_audio_merge_dispatch_builds_real_ffmpeg_chain(self):
        _, audio = self._wave_audio()
        commands = []
        done = []
        with patch.object(karaoke, "_require_tool", side_effect=lambda name: name), \
             patch.object(karaoke, "_safe_output_dir",
                          return_value=karaoke.OUTPUT_ROOT / "audio_merge_test"), \
             patch.object(karaoke, "_run",
                          side_effect=lambda cmd, **kw: commands.append(cmd) or _Proc(stdout="1.0")), \
             patch.object(karaoke, "emit", side_effect=lambda *a, **kw: done.append((a, kw))):
            code = karaoke.cmd_karaoke({
                "action": "audio_merge", "taskId": "m1",
                "segments": [{"path": audio, "gainDb": 2}],
                "options": {"removeSilence": True, "crossfadeMs": 0, "rate": 1},
                "fadeInMs": 100, "fadeOutMs": 200,
                "outputDir": "audio_merge_test", "outputName": "merged", "outputFormat": "wav",
            })
        self.assertEqual(code, 0)
        joined = [" ".join(cmd) for cmd in commands]
        self.assertTrue(any("silenceremove" in text for text in joined))
        self.assertTrue(any("volume=2dB" in text for text in joined))
        self.assertTrue(any("-f concat" in text for text in joined))
        self.assertTrue(any("afade=t=in" in text for text in joined))
        self.assertTrue(any("afade=t=out" in text for text in joined))
        self.assertTrue(done[-1][0][1]["path"].endswith("merged.wav"))

    def test_audio_merge_butt_gap_and_joint_fade(self):
        _, audio = self._wave_audio()
        commands = []
        done = []
        with patch.object(karaoke, "_require_tool", side_effect=lambda name: name), \
             patch.object(karaoke, "_safe_output_dir",
                          return_value=karaoke.OUTPUT_ROOT / "audio_merge_test"), \
             patch.object(karaoke, "_probe_duration_ms", return_value=1000), \
             patch.object(karaoke, "_run",
                          side_effect=lambda cmd, **kw: commands.append(cmd) or _Proc(stdout="1.0")), \
             patch.object(karaoke, "emit", side_effect=lambda *a, **kw: done.append((a, kw))):
            code = karaoke.cmd_karaoke({
                "action": "audio_merge", "taskId": "m3",
                "segments": [{"path": audio}, {"path": audio}],
                "options": {"removeSilence": False},
                "spliceMode": "butt", "jointFadeMs": 30, "gapMs": 50,
                "headFade": True, "tailFade": True,
                "outputDir": "audio_merge_test", "outputName": "merged", "outputFormat": "wav",
            })
        self.assertEqual(code, 0)
        joined = [" ".join(cmd) for cmd in commands]
        self.assertTrue(any("apad=pad_dur=0.05" in text for text in joined))
        self.assertTrue(any("afade=t=in" in text for text in joined))
        self.assertTrue(any("afade=t=out" in text for text in joined))
        self.assertTrue(any("-f concat" in text for text in joined))

    def test_audio_merge_crossfade_uses_joint_fade(self):
        _, audio = self._wave_audio()
        commands = []
        with patch.object(karaoke, "_require_tool", side_effect=lambda name: name), \
             patch.object(karaoke, "_safe_output_dir",
                          return_value=karaoke.OUTPUT_ROOT / "audio_merge_test"), \
             patch.object(karaoke, "_probe_duration_ms", return_value=1000), \
             patch.object(karaoke, "_run",
                          side_effect=lambda cmd, **kw: commands.append(cmd) or _Proc(stdout="1.0")), \
             patch.object(karaoke, "emit", side_effect=lambda *a, **kw: None):
            code = karaoke.cmd_karaoke({
                "action": "audio_merge", "taskId": "m4",
                "segments": [{"path": audio}, {"path": audio}],
                "options": {"removeSilence": False},
                "spliceMode": "crossfade", "jointFadeMs": 800,
                "outputDir": "audio_merge_test", "outputName": "merged", "outputFormat": "wav",
            })
        self.assertEqual(code, 0)
        joined = [" ".join(cmd) for cmd in commands]
        self.assertTrue(any("acrossfade=d=0.8" in text for text in joined))

    def test_audio_merge_detect_reports_silence_ranges(self):
        _, audio = self._wave_audio()
        done = []
        stderr = "silence_start: 0.5\nsilence_end: 1.5\nsilence_start: 3\nsilence_end: 4\n"
        with patch.object(karaoke, "_require_tool", side_effect=lambda name: name), \
             patch.object(karaoke, "_run", return_value=_Proc(stderr=stderr)), \
             patch.object(karaoke, "emit", side_effect=lambda *a, **kw: done.append((a, kw))):
            code = karaoke.cmd_karaoke({
                "action": "audio_merge_detect", "taskId": "m5",
                "segments": [{"path": audio}],
                "thresholdDb": -40, "minSilenceMs": 100,
            })
        self.assertEqual(code, 0)
        payload = done[-1][0][1]
        self.assertEqual(payload["total"], 2)
        self.assertEqual(payload["segments"][0]["ranges"][0], {"startMs": 500, "endMs": 1500})

    def test_audio_merge_rejects_invalid_segment(self):
        errors = []
        with patch.object(karaoke, "emit_error",
                          side_effect=lambda *a, **kw: errors.append(a) or 1):
            code = karaoke.cmd_karaoke({
                "action": "audio_merge", "taskId": "m2", "segments": [{"path": "missing.wav"}],
            })
        self.assertEqual(code, 1)
        self.assertIn("不存在", errors[-1][1])

    def test_download_merge_and_thumbnail_options(self):
        class FakeYDL:
            instances = []

            def __init__(self, opts):
                self.opts = opts
                self.__class__.instances.append(self)

            def __enter__(self):
                return self

            def __exit__(self, *args):
                return False

            def extract_info(self, _url, download=False):
                return {"requested_downloads": [{"filepath": str(self.path)}]}

        done = []
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            target = root / "video.mp4"
            target.write_bytes(b"x")
            (root / "video.jpg").write_bytes(b"thumb")
            FakeYDL.path = target
            fake_module = type("M", (), {"YoutubeDL": FakeYDL})()
            with patch.object(karaoke, "_load_ytdlp", return_value=fake_module), \
                 patch.object(karaoke, "_safe_output_dir", return_value=root), \
                 patch.object(karaoke, "emit", side_effect=lambda *a, **kw: done.append((a, kw))):
                code = karaoke.cmd_karaoke({
                    "action": "download_start", "taskId": "d1", "url": "https://example.com/v",
                    "format": "bestvideo+bestaudio/best", "autoMerge": False,
                    "downloadCover": True, "fileName": "video",
                })
        self.assertEqual(code, 0)
        opts = FakeYDL.instances[-1].opts
        self.assertTrue(opts["writethumbnail"])
        self.assertNotIn("merge_output_format", opts)
        self.assertEqual(opts["format"], "best")
        self.assertEqual(done[-1][0][1]["thumbnail"], str(root / "video.jpg"))


class AlignPreviewAudioTests(unittest.TestCase):
    """试听预览音频：命令构造、缓存键、落盘分支。"""

    def setUp(self):
        worker_cancel.watch({})

    def test_preview_command_applies_offset_to_target_track(self):
        cmd = karaoke._build_preview_command("v.mp4", "a.wav", "out.wav", 1500, "subtitle", "ffmpeg")
        graph = cmd[cmd.index("-filter_complex") + 1]
        # 对齐字幕视频：视频轨延后 1.5s，音源轨不动
        self.assertIn("adelay=1500|1500[pv]", graph)
        self.assertIn("[1:a:0]asetpts=PTS-STARTPTS[pa]", graph)
        self.assertIn("amix=inputs=2", graph)
        self.assertIn("normalize=0", graph)
        self.assertEqual(cmd[cmd.index("-map") + 1], "[out]")
        self.assertIn("pcm_s16le", cmd)

    def test_preview_command_trims_negative_offset(self):
        cmd = karaoke._build_preview_command("v.mp4", "a.wav", "out.wav", -1200, "vocals", "ffmpeg")
        graph = cmd[cmd.index("-filter_complex") + 1]
        # 对齐原唱音源：音源轨裁掉开头 1.2s，视频轨不动
        self.assertIn("atrim=start=1.2", graph)
        self.assertNotIn("adelay", graph)

    def test_preview_command_single_side(self):
        cmd = karaoke._build_preview_command(
            "v.mp4", "a.wav", "out.wav", 0, "subtitle", "ffmpeg",
            video_audio=False, audio_audio=True,
        )
        self.assertEqual(cmd.count("-i"), 1)
        self.assertIn("a.wav", cmd)
        self.assertEqual(cmd[cmd.index("-map") + 1], "[pa]")
        with self.assertRaises(RuntimeError):
            karaoke._build_preview_command(
                "v.mp4", "a.wav", "out.wav", 0, "subtitle", "ffmpeg",
                video_audio=False, audio_audio=False,
            )

    def test_cache_key_tracks_offset_target_and_file_stat(self):
        with tempfile.TemporaryDirectory() as tmp:
            video, audio = Path(tmp) / "v.mp4", Path(tmp) / "a.wav"
            video.write_bytes(b"x")
            audio.write_bytes(b"y")
            base = karaoke._preview_cache_key(str(video), str(audio), 0, "subtitle")
            self.assertEqual(base, karaoke._preview_cache_key(str(video), str(audio), 0, "subtitle"))
            self.assertNotEqual(base, karaoke._preview_cache_key(str(video), str(audio), 500, "subtitle"))
            self.assertNotEqual(base, karaoke._preview_cache_key(str(video), str(audio), 0, "vocals"))
            # 文件内容变了（mtime/大小变）要换键，避免播到旧音频
            video.write_bytes(b"xxxx")
            self.assertNotEqual(base, karaoke._preview_cache_key(str(video), str(audio), 0, "subtitle"))

    def test_preview_reuses_cached_file(self):
        done = []
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            video, audio = root / "v.mp4", root / "a.wav"
            video.write_bytes(b"x")
            audio.write_bytes(b"y")
            cache = root / "cache"
            cache.mkdir()
            key = karaoke._preview_cache_key(str(video), str(audio), 0, "subtitle")
            (cache / f"{key}.wav").write_bytes(b"0" * 100)
            with patch.object(karaoke, "_require_tool", return_value="ffmpeg"), \
                 patch.object(karaoke, "_probe_has_audio", return_value=True), \
                 patch.object(karaoke, "_preview_cache_dir", return_value=cache), \
                 patch.object(karaoke, "_run") as run, \
                 patch.object(karaoke, "emit", side_effect=lambda *a, **kw: done.append((a, kw))):
                code = karaoke.cmd_karaoke({
                    "action": "align_preview_audio", "taskId": "p1",
                    "video": str(video), "audio": str(audio),
                    "offsetMs": 0, "alignTarget": "subtitle",
                })
        self.assertEqual(code, 0)
        run.assert_not_called()
        payload = done[-1][0][1]
        self.assertTrue(payload["cached"])
        self.assertTrue(payload["path"].endswith(".wav"))

    def test_preview_builds_file_when_cache_missing(self):
        done = []
        calls = []

        def fake_run(cmd, timeout=None):
            calls.append(cmd)
            Path(cmd[-1]).write_bytes(b"RIFF" + b"0" * 200)
            return _Proc()

        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            video, audio = root / "v.mp4", root / "a.wav"
            video.write_bytes(b"x")
            audio.write_bytes(b"y")
            cache = root / "cache"
            cache.mkdir()
            with patch.object(karaoke, "_require_tool", return_value="ffmpeg"), \
                 patch.object(karaoke, "_probe_has_audio", return_value=True), \
                 patch.object(karaoke, "_preview_cache_dir", return_value=cache), \
                 patch.object(karaoke, "_run", side_effect=fake_run), \
                 patch.object(karaoke, "emit", side_effect=lambda *a, **kw: done.append((a, kw))):
                code = karaoke.cmd_karaoke({
                    "action": "align_preview_audio", "taskId": "p2",
                    "video": str(video), "audio": str(audio),
                    "offsetMs": 700, "alignTarget": "vocals",
                })
            self.assertEqual(code, 0)
            self.assertEqual(len(calls), 1)
            payload = done[-1][0][1]
            self.assertFalse(payload["cached"])
            # 落在缓存目录里，且文件名就是缓存键
            self.assertEqual(Path(payload["path"]).parent, cache)
            self.assertTrue(Path(payload["path"]).exists())

    def test_preview_rejects_when_no_audio_at_all(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            video, audio = root / "v.mp4", root / "a.wav"
            video.write_bytes(b"x")
            audio.write_bytes(b"y")
            errors = []
            with patch.object(karaoke, "_require_tool", return_value="ffmpeg"), \
                 patch.object(karaoke, "_probe_has_audio", return_value=False), \
                 patch.object(karaoke, "_preview_cache_dir", return_value=root), \
                 patch.object(karaoke, "_run") as run, \
                 patch.object(karaoke, "emit_error",
                              side_effect=lambda *a, **kw: errors.append(a[1] if len(a) > 1 else "") or 1):
                code = karaoke.cmd_karaoke({
                    "action": "align_preview_audio", "taskId": "p3",
                    "video": str(video), "audio": str(audio),
                })
        self.assertEqual(code, 1)
        run.assert_not_called()
        self.assertTrue(errors and "音频流" in errors[-1], errors)


if __name__ == "__main__":
    unittest.main()
