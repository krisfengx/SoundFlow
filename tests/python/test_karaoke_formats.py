# -*- coding: utf-8 -*-
"""P1 命令构造与 UtaTen 解析 mock 测试：不执行任何 ffmpeg/网络请求。"""
from __future__ import annotations

import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "python"))

import karaoke_formats as kf  # noqa: E402
from lyrics import provider_utaten as utaten  # noqa: E402
from lyrics.search_contract import Candidate, LyricProvider, SearchError  # noqa: E402


class AudioCommandTests(unittest.TestCase):
    def test_concat_list_and_command_are_mock_only(self):
        with tempfile.TemporaryDirectory() as folder:
            listing = Path(folder) / "concat.txt"
            with patch("karaoke_formats.subprocess", create=True) as subprocess:
                kf.write_concat_list(listing, [Path(folder) / "a.wav", Path(folder) / "b.wav"])
                command = kf.build_audio_concat_command("ffmpeg", listing, Path(folder) / "out.wav")
                subprocess.run.assert_not_called()
            self.assertTrue(listing.read_text(encoding="utf-8").startswith("file '"))
            self.assertEqual(command[-1], str(Path(folder) / "out.wav"))
        self.assertIn("-f", command)
        self.assertIn("concat", command)
        self.assertIn("-safe", command)
        self.assertIn("0", command)

    def test_silence_removal_uses_db_threshold(self):
        command = kf.build_silence_removal_command(
            "ffmpeg", "in.wav", "out.wav", threshold_db=-42, min_silence_s=0.4
        )
        self.assertEqual(command.count("-af"), 1)
        self.assertIn("start_threshold=-42dB", command[command.index("-af") + 1])
        self.assertIn("stop_periods=-1", command[command.index("-af") + 1])
        self.assertEqual(command[-2], "pcm_s16le")

    def test_crossfade_and_tempo_filters(self):
        command = kf.build_crossfade_command(
            "ffmpeg", ["a.wav", "b.wav"], "out.wav",
            crossfade_s=0.25, fade_out_s=0.5, duration_s=8,
        )
        graph = command[command.index("-filter_complex") + 1]
        self.assertIn("acrossfade=d=0.250000", graph)
        self.assertIn("afade=t=out:st=7.500000", graph)
        self.assertEqual(command[command.index("-map") + 1], "[out]")
        self.assertIn("rubberband=tempo=1.0500", kf.tempo_filter(1.05, "rubberband"))
        self.assertIn("asetrate=48000*0.9000,aresample=48000", kf.tempo_filter(0.9, "asetrate"))
        self.assertEqual(
            kf.tempo_filter(3, "atempo"),
            "atempo=2.0000,atempo=1.5000",
        )


class TransparentExportTests(unittest.TestCase):
    def test_png_sequence_uses_rgba(self):
        command = kf.build_transparent_png_command("ffmpeg", "in.mp4", "frame_%05d.png", fps=24)
        self.assertEqual(command[command.index("-vf") + 1], "fps=24,format=rgba")
        self.assertEqual(command[command.index("-c:v") + 1], "png")
        self.assertEqual(command[command.index("-pix_fmt") + 1], "rgba")
        self.assertEqual(command[-1], "frame_%05d.png")

    def test_mov_prores4444_and_qtrle(self):
        prores = kf.build_transparent_mov_command("ffmpeg", "frame_%05d.png", "out.mov")
        self.assertEqual(prores[prores.index("-c:v") + 1], "prores_ks")
        self.assertEqual(prores[prores.index("-profile:v") + 1], "4444")
        self.assertEqual(prores[prores.index("-pix_fmt") + 1], "yuva444p10le")
        qtrle = kf.build_transparent_mov_command("ffmpeg", "frame_%05d.png", "out.mov", codec="qtrle")
        self.assertEqual(qtrle[qtrle.index("-c:v") + 1], "qtrle")
        self.assertEqual(qtrle[qtrle.index("-pix_fmt") + 1], "argb")


class HiresMkvTests(unittest.TestCase):
    def test_tracks_and_attachments_are_preserved(self):
        command = kf.build_hires_mkv_command(
            "ffmpeg", "video.mkv", "hires.mkv",
            audios=["audio.flac"], subtitles=["sub.ass"],
            attachments=["font.ttf", "cover.png"],
            languages={"s:0": "chi"},
        )
        maps = [command[index + 1] for index, item in enumerate(command) if item == "-map"]
        self.assertIn("0:v:0", maps)
        self.assertIn("1:a:0?", maps)
        self.assertIn("0:s?", maps)
        self.assertIn("2:s:0?", maps)
        self.assertEqual(command[command.index("-c:v") + 1], "copy")
        self.assertEqual(command[command.index("-c:a") + 1], "flac")
        self.assertEqual(command[command.index("-c:s") + 1], "copy")
        self.assertIn("-attach", command)
        self.assertIn("mimetype=font/ttf", command)
        self.assertIn("mimetype=image/png", command)
        self.assertIn("language=chi", command)
        self.assertEqual(command[-1], "hires.mkv")
        self.assertEqual(kf.attachment_mimetype("unknown.bin"), "application/octet-stream")


class UtaTenProviderTests(unittest.TestCase):
    SEARCH_HTML = """
    <html><body>
      <a href="/lyric/abc123/">千本桜</a>
      <a href="/artist/7859/">黒うさP feat. 初音ミク</a>
      <a href="/lyric/def456/">别的歌</a>
      <a href="/artist/42/">歌手乙</a>
    </body></html>
    """

    LYRIC_HTML = """
    <html><body>
      <h1>千本桜 歌詞</h1>
      <div class="lyricBody">
        <p><ruby>大<rt>おお</rt></ruby>胆な</p><br>
        <p>第二段</p>
      </div>
    </body></html>
    """

    def test_protocol_and_search_parse(self):
        provider = utaten.build_provider()
        self.assertIsInstance(provider, LyricProvider)
        self.assertEqual(provider.key, "utaten")
        self.assertEqual(provider.label, "UtaTen")
        candidates = utaten.parse_search_html(self.SEARCH_HTML, 10)
        self.assertEqual([item.name for item in candidates], ["千本桜", "别的歌"])
        self.assertEqual(candidates[0].track_id, "abc123")
        self.assertEqual(candidates[0].artist, "黒うさP feat. 初音ミク")
        self.assertEqual(candidates[0].provider, "utaten")

    def test_lyric_parse_with_ruby_and_placeholder_timestamps(self):
        lines, ruby = utaten.parse_lyric_html(self.LYRIC_HTML)
        self.assertEqual(lines, ["大胆な", "第二段"])
        self.assertEqual(ruby, {"大": "おお"})
        text = utaten.lyrics_text_from_page(self.LYRIC_HTML)
        self.assertIn("@ruby 大=おお", text)
        self.assertIn("[00:00.00]大胆な", text)
        self.assertIn("[00:00.10]第二段", text)

    def test_fetch_and_network_failure(self):
        provider = utaten.UtaTenProvider()
        candidate = Candidate("utaten", "abc123", "千本桜", ref={"url": "https://utaten.com/lyric/abc123/"})
        with patch.object(utaten, "_http_html", return_value=self.LYRIC_HTML) as mocked:
            result = provider.fetch(candidate)
            mocked.assert_called_once_with("https://utaten.com/lyric/abc123/")
        self.assertEqual(result.provider, "utaten")
        self.assertIn("大胆な", result.lyrics_text)
        with patch.object(utaten, "_http_html", side_effect=SearchError("请求失败")):
            with self.assertRaises(SearchError):
                provider.search("千本桜", 10)
        with patch.object(utaten, "_http_html", return_value="<html></html>"):
            with self.assertRaises(SearchError):
                provider.fetch(candidate)


if __name__ == "__main__":
    unittest.main()
