# -*- coding: utf-8 -*-
"""``.yurika`` 工程持久化单测：全量本地临时目录，不启动 GUI 或 worker。"""
import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "python"))

import karaoke_project as kp


def sample_project(name="测试工程"):
    return {
        "version": kp.SCHEMA_VERSION,
        "name": name,
        "track": {
            "id": "track",
            "name": name,
            "lines": [{
                "id": "L1",
                "chars": [
                    {"char": "你", "start": 0, "end": 300, "role": "T1"},
                    {"char": "好", "start": 300, "end": 800, "role": "T1", "ruby": "hǎo"},
                ],
                "start": 0,
                "end": 800,
                "page": 1,
                "row": 0,
            }],
            "roles": [{"id": "T1", "name": "主唱", "color": "#ffffff"}],
        },
        "style": {"fontFamily": "sans-serif", "fontSize": 72, "primary": "#ffffff"},
        "background": {"type": "color", "value": "#000000"},
        "roles": [{"id": "T1", "name": "主唱", "color": "#ffffff"}],
        "timeline": {"fps": 60, "width": 1920, "height": 1080},
    }


class KaraokeProjectTests(unittest.TestCase):
    def setUp(self):
        root = ROOT / "data" / "temp"
        root.mkdir(parents=True, exist_ok=True)
        self._tmp = tempfile.TemporaryDirectory(dir=str(root))
        self.addCleanup(self._tmp.cleanup)
        self.root = Path(self._tmp.name)
        self._env = patch.dict(os.environ, {"SOUNDFLOW_DATA_ROOT": str(self.root)})
        self._env.start()
        self.addCleanup(self._env.stop)

    def test_save_load_roundtrip_preserves_unicode_timeline(self):
        project = sample_project("光のない街")
        saved = kp.save_project(kp.project_path(project["name"]), project)
        loaded = kp.load_project(kp.project_path(project["name"]))
        self.assertEqual(loaded, saved)
        self.assertEqual(loaded["track"]["lines"][0]["chars"][1]["ruby"], "hǎo")
        self.assertEqual(loaded["timeline"], {"fps": 60, "width": 1920, "height": 1080})
        self.assertIn("updatedAt", loaded)

    def test_save_writes_only_inside_dataroot(self):
        target = kp.save_project("demo.yurika", sample_project())
        path = kp.projects_dir() / "demo.yurika"
        self.assertTrue(path.is_file())
        self.assertEqual(json.loads(path.read_text(encoding="utf-8"))["name"], target["name"])
        self.assertTrue(path.resolve().is_relative_to(self.root.resolve()))

    def test_schema_validation_rejects_missing_and_bad_fields(self):
        bad = sample_project()
        del bad["track"]
        with self.assertRaises(kp.ProjectError):
            kp.save_project("bad.yurika", bad)
        bad = sample_project()
        bad["version"] = 99
        with self.assertRaises(kp.ProjectError):
            kp.validate_project(bad)
        bad = sample_project()
        bad["background"]["type"] = "mystery"
        with self.assertRaises(kp.ProjectError):
            kp.validate_project(bad)
        bad = sample_project()
        bad["timeline"]["fps"] = 0
        with self.assertRaises(kp.ProjectError):
            kp.validate_project(bad)
        bad = sample_project()
        bad["track"]["lines"][0]["chars"][0]["end"] = float("inf")
        with self.assertRaises(kp.ProjectError):
            kp.validate_project(bad)

    def test_load_rejects_broken_json(self):
        path = kp.projects_dir() / "broken.yurika"
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text('{"version": 1,', encoding="utf-8")
        with self.assertRaises(kp.ProjectError):
            kp.load_project(path)

    def test_load_rejects_nan_constant(self):
        path = kp.projects_dir() / "nan.yurika"
        path.parent.mkdir(parents=True, exist_ok=True)
        raw = json.dumps(sample_project()).replace('"fps": 60', '"fps": NaN')
        path.write_text(raw, encoding="utf-8")
        with self.assertRaises(kp.ProjectError):
            kp.load_project(path)

    def test_path_traversal_outside_root_is_rejected(self):
        with self.assertRaises(kp.ProjectError):
            kp.save_project("../outside.yurika", sample_project())
        with self.assertRaises(kp.ProjectError):
            kp.load_project(self.root.parent / "outside.yurika")
        with self.assertRaises(kp.ProjectError):
            kp.resolve_project_path(kp.projects_dir() / ".." / "escape.yurika")

    def test_extension_is_enforced(self):
        with self.assertRaises(kp.ProjectError):
            kp.save_project("demo.json", sample_project())

    def test_auto_backup_rotates_recent_copies(self):
        target = kp.project_path("rotate.yurika")
        kp.save_project(target, sample_project())
        backups = [kp.auto_backup(target, sample_project(), keep=2) for _ in range(4)]
        self.assertEqual(len(backups), 4)
        files = sorted(kp.backups_dir().glob("rotate.*.yurika"))
        self.assertEqual(len(files), 2)
        self.assertEqual(files[-1].read_text(encoding="utf-8").strip().endswith("}"), True)
        self.assertEqual(json.loads(files[-1].read_text(encoding="utf-8"))["name"], "测试工程")

    def test_auto_backup_rejects_outside_path(self):
        with self.assertRaises(kp.ProjectError):
            kp.auto_backup("../outside.yurika", sample_project())

    def test_list_projects_sorted_and_marks_invalid(self):
        kp.save_project("a.yurika", sample_project("A"))
        kp.save_project("b.yurika", sample_project("B"))
        bad = kp.projects_dir() / "broken.yurika"
        bad.write_text("not json", encoding="utf-8")
        items = kp.list_projects()
        self.assertEqual(len(items), 3)
        self.assertEqual({item["name"] for item in items if item["valid"]}, {"A", "B"})
        self.assertTrue(any(not item["valid"] for item in items))
        self.assertGreaterEqual(items[0]["mtime"], items[-1]["mtime"])

    def test_failed_atomic_write_leaves_no_temporary_file(self):
        with patch.object(kp.os, "replace", side_effect=OSError("disk full")):
            with self.assertRaises(OSError):
                kp.save_project("atomic.yurika", sample_project())
        leftovers = list(kp.projects_dir().glob(".*.tmp"))
        self.assertEqual(leftovers, [])

    def test_unsafe_name_is_sanitized(self):
        name = kp.safe_project_name('  光/:none?*"<>.yurika  ')
        self.assertTrue(name.endswith(kp.PROJECT_EXTENSION))
        self.assertNotIn("/", name)
        self.assertNotIn(":", name)
        self.assertEqual(kp.safe_project_name("   "), "untitled.yurika")


if __name__ == "__main__":
    unittest.main()
