# -*- coding: utf-8 -*-
"""导出格式清单：KRC 已移除，增强 LRC 与均摊逐行版必须同时产出。"""
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "python"))

from lyrics.schema import Line, Lyrics, Word
from worker_lyrics import _export_side_files


def _lyrics() -> Lyrics:
    return Lyrics(
        version=1, language="zh", source="test", alignment_model="x",
        lines=[Line(id="L1", text="测试", start=0, end=2000,
                    words=[Word("测", 0, 1000, 0.9), Word("试", 1000, 2000, 0.9)])],
    )


class ExportFormatTests(unittest.TestCase):
    def test_enhanced_lrc_and_even_line_only_variants(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            result = _export_side_files(
                _lyrics(), root, "demo",
                {"evenSpread": True, "exportLyrics": True, "exportTtml": True,
                 "exportSrt": True, "exportPlayer": True},
                "task-1",
            )
            expected = [
                "demo.lrc", "demo.enhanced.lrc", "demo.ttml", "demo.srt",
                "demo.player.html", "demo.lyric.player.html",
                "demo.even.lyrics.json", "demo.even.ass", "demo.even.player.html",
                "demo.even.lyric.ass", "demo.even.lyric.player.html",
            ]
            for name in expected:
                with self.subTest(name=name):
                    self.assertTrue((root / name).is_file(), f"missing {name}")

    def test_krc_is_not_exported(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            result = _export_side_files(_lyrics(), root, "demo", {}, "task-1")
            self.assertFalse((root / "demo.krc").exists())
            self.assertNotIn("krc", result)

    def test_enhanced_lrc_has_word_level_tags(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            _export_side_files(_lyrics(), root, "demo", {}, "task-1")
            plain = (root / "demo.lrc").read_text(encoding="utf-8")
            enhanced = (root / "demo.enhanced.lrc").read_text(encoding="utf-8")
            self.assertEqual(plain, "[00:00.00]测试\n")
            self.assertIn("<00:00.00>测", enhanced)
            self.assertIn("<00:01.00>试", enhanced)
            self.assertNotIn("<", plain)


if __name__ == "__main__":
    unittest.main()
