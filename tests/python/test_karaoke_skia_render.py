from __future__ import annotations

import base64
import struct
import tempfile
import unittest
from pathlib import Path
from unittest import mock

if __package__:
    from . import _bootstrap as _worker_test_bootstrap
else:
    import _bootstrap as _worker_test_bootstrap  # noqa: F401

import karaoke_skia_render as render_module
from karaoke_skia_render import (
    KaraokeSkiaRenderError,
    map_track_to_lines,
    render_frames,
    render_frames_to_png,
    resolve_sidecar_path,
    write_rgba_png,
)


class FakeBridge:
    def __init__(self, executable: Path, *, fail_on: str | None = None) -> None:
        self.executable = executable
        self.fail_on = fail_on
        self.calls: list[tuple[str, tuple, dict]] = []
        self.width = 0
        self.height = 0

    def _record(self, name: str, *args, **kwargs):
        self.calls.append((name, args, kwargs))
        if self.fail_on == name:
            raise RuntimeError(f"fake {name} failure")

    def start(self):
        return self._record("start")

    def backend_info(self):
        return {"api": "raster", "backend": "skia", "hardware": False}

    def configure(self, width, height, lines, **kwargs):
        self.width, self.height = width, height
        return self._record("configure", width, height, lines, **kwargs)

    def render_rgba(self, time_ms):
        self._record("render_rgba", time_ms)
        return b"\x11\x22\x33\x44" * (self.width * self.height), self.width, self.height

    def shutdown(self):
        return self._record("shutdown")


class KaraokeSkiaRenderTests(unittest.TestCase):
    def setUp(self) -> None:
        self._temp = tempfile.TemporaryDirectory()
        self.addCleanup(self._temp.cleanup)
        self.root = Path(self._temp.name)
        self.sidecar = self.root / "karaoke_skia_sidecar.exe"
        self.sidecar.write_bytes(b"stub")
        self.font = self.root / "font.ttf"
        self.font.write_bytes(b"font-bytes")
        self.bridges: list[FakeBridge] = []
        self.track = {
            "id": "t1",
            "name": "测试轨道",
            "roles": [{"id": "T1", "color": "#ff8fb1", "beforeColor": "#8c8c96"}],
            "lines": [{
                "id": "l1", "page": 1, "row": 0, "start": 1000, "end": 3000,
                "chars": [
                    {"char": "H", "start": 1000, "end": 1500, "role": "T1"},
                    {"char": "你", "start": 1500, "end": 3000, "role": "T1"},
                ],
            }],
        }
        self.style = {"fontSize": 48, "primary": "#ffffff", "secondary": "#999999"}

    def factory(self, fail_on: str | None = None):
        def create(executable: Path) -> FakeBridge:
            bridge = FakeBridge(executable, fail_on=fail_on)
            self.bridges.append(bridge)
            return bridge
        return create

    def common(self, **overrides):
        options = dict(
            track=self.track, style=self.style, times=[1000, 2000], width=2, height=2,
            font_path=self.font, sidecar_path=self.sidecar, bridge_factory=self.factory(),
        )
        options.update(overrides)
        return options

    def test_resolve_sidecar_path_accepts_explicit_file(self) -> None:
        self.assertEqual(resolve_sidecar_path(self.sidecar), self.sidecar)

    def test_resolve_sidecar_path_missing_reports_chinese_error(self) -> None:
        with self.assertRaisesRegex(KaraokeSkiaRenderError, "未找到原生 Skia 渲染侧车"):
            resolve_sidecar_path(self.root / "missing.exe")

    def test_map_track_to_lines_cells_and_unicode(self) -> None:
        degraded: list[str] = []
        lines = map_track_to_lines(self.track, self.style, 320, 180, degraded=degraded)
        self.assertEqual(len(lines), 1)
        line = lines[0]
        # 中文按 codepoint 直接传给侧车，不再降级为 ?。
        self.assertEqual([cell["ch"] for cell in line["cells"]], ["H", "你"])
        self.assertEqual(line["cells"][0]["start_ms"], 1000)
        self.assertEqual(line["cells"][1]["end_ms"], 3000)
        self.assertEqual(degraded, [])
        self.assertEqual(line["center_x"], 160)
        self.assertEqual(line["bottom_y"], 162)
        self.assertEqual(line["before_argb"], "FF8C8C96")
        self.assertEqual(line["after_argb"], "FFFF8FB1")

    def test_ascii_cell_char_rejects_only_invalid_codepoints(self) -> None:
        from karaoke_skia_render import ascii_cell_char

        self.assertEqual(ascii_cell_char("你"), "你")
        self.assertEqual(ascii_cell_char("あ"), "あ")
        self.assertEqual(ascii_cell_char("한"), "한")
        self.assertEqual(ascii_cell_char("\n"), "?")
        self.assertEqual(ascii_cell_char("\x7f"), "?")

    def test_discover_cjk_font_prefers_extra_and_is_readonly(self) -> None:
        with mock.patch.object(render_module, "CJK_FONT_CANDIDATES", (str(self.font),)):
            self.assertEqual(render_module.discover_cjk_font(), str(self.font))
        self.assertTrue(self.font.exists())  # 探测不修改候选文件

    def test_map_track_to_lines_text_fallback(self) -> None:
        track = {"lines": [{"start": 0, "end": 500, "text": "OK"}]}
        lines = map_track_to_lines(track, self.style, 100, 100)
        self.assertEqual([cell["ch"] for cell in lines[0]["cells"]], ["O", "K"])
        self.assertEqual(lines[0]["cells"][0]["end_ms"], 500)
        self.assertEqual(lines[0]["before_argb"], "FFFFFFFF")

    def test_map_track_to_lines_empty_track_raises(self) -> None:
        with self.assertRaisesRegex(KaraokeSkiaRenderError, "字幕轨道为空"):
            map_track_to_lines({"lines": []}, self.style, 320, 180)
        with self.assertRaisesRegex(KaraokeSkiaRenderError, "没有可渲染字符"):
            map_track_to_lines({"lines": [{"chars": []}]}, self.style, 320, 180)

    def test_render_frames_calls_start_configure_render_shutdown_in_order(self) -> None:
        frames = render_frames(**self.common())
        self.assertEqual(len(frames), 2)
        self.assertTrue(all(len(frame) == 2 * 2 * 4 for frame in frames))
        bridge = self.bridges[0]
        self.assertEqual([call[0] for call in bridge.calls],
                         ["start", "configure", "render_rgba", "render_rgba", "shutdown"])
        configure = bridge.calls[1]
        self.assertEqual(configure[1][:2], (2, 2))
        self.assertEqual(configure[2], {"font_path": str(self.font)})
        self.assertEqual([call[1][0] for call in bridge.calls if call[0] == "render_rgba"], [1000, 2000])

    def test_render_frames_forwards_font_base64(self) -> None:
        encoded = base64.b64encode(b"font-bytes").decode("ascii")
        render_frames(**self.common(font_path=None, font_base64=encoded))
        self.assertEqual(self.bridges[0].calls[1][2]["font_base64"], encoded)

    def test_render_frames_shutdown_after_render_exception(self) -> None:
        with self.assertRaisesRegex(RuntimeError, "fake render_rgba failure"):
            render_frames(**self.common(bridge_factory=self.factory("render_rgba")))
        self.assertEqual(self.bridges[0].calls[-1][0], "shutdown")

    def test_render_frames_shutdown_after_configure_exception(self) -> None:
        bridge_factory = self.factory("configure")
        with self.assertRaisesRegex(RuntimeError, "fake configure failure"):
            render_frames(**self.common(bridge_factory=bridge_factory))
        self.assertEqual(self.bridges[0].calls[-1][0], "shutdown")

    def test_render_frames_rejects_inconsistent_frame_length(self) -> None:
        class BadBridge(FakeBridge):
            def render_rgba(self, time_ms):
                self._record("render_rgba", time_ms)
                return b"\x00" * 4, 8, 8

        def factory(executable: Path) -> BadBridge:
            bridge = BadBridge(executable)
            self.bridges.append(bridge)  # type: ignore[arg-type]
            return bridge

        with self.assertRaisesRegex(KaraokeSkiaRenderError, "帧尺寸/长度不一致"):
            render_frames(**self.common(bridge_factory=factory))
        self.assertEqual(self.bridges[0].calls[-1][0], "shutdown")  # type: ignore[index]

    def test_render_frames_validates_inputs_before_starting_sidecar(self) -> None:
        with self.assertRaisesRegex(KaraokeSkiaRenderError, "没有可渲染的时间点"):
            render_frames(**self.common(times=[]))
        with self.assertRaisesRegex(KaraokeSkiaRenderError, "字体"):
            # 探测不到字体时必须报可展示的中文错误（模拟系统无 CJK 字体）。
            with mock.patch.object(render_module, "discover_cjk_font", return_value=""):
                render_frames(**self.common(font_path=None))
        with self.assertRaisesRegex(KaraokeSkiaRenderError, "尺寸超出"):
            render_frames(**self.common(width=0))
        self.assertEqual(self.bridges, [])

    def test_render_frames_auto_discovers_font_when_missing(self) -> None:
        # 未显式给字体时自动探测系统 CJK 字体，并把 font_path 传给侧车。
        with mock.patch.object(render_module, "discover_cjk_font", return_value=str(self.font)):
            frames = render_frames(**self.common(font_path=None))
        self.assertEqual(len(frames), 2)
        self.assertEqual(self.bridges[0].calls[1][2], {"font_path": str(self.font)})

    def test_write_rgba_png_uses_standard_library_and_valid_header(self) -> None:
        target = self.root / "frame.png"
        result = write_rgba_png(target, b"\xff\x00\x00\xff" * 4, 2, 2)
        payload = result.read_bytes()
        self.assertEqual(payload[:8], b"\x89PNG\r\n\x1a\n")
        width, height, depth, color_type = struct.unpack(">IIBB", payload[16:26])
        self.assertEqual((width, height, depth, color_type), (2, 2, 8, 6))
        self.assertTrue(payload.endswith(b"\x00\x00\x00\x00IEND\xaeB`\x82"))

    def test_render_frames_to_png_writes_project_frames(self) -> None:
        with mock.patch.object(render_module, "REPO_ROOT", self.root):
            paths = render_frames_to_png(
                **self.common(out_dir=self.root / "data/temp/karaoke_frames/task", start_index=7))
        self.assertEqual([Path(path).name for path in paths],
                         ["frame_000007.png", "frame_000008.png"])
        self.assertTrue(all(Path(path).is_file() for path in paths))

    def test_render_frames_to_png_rejects_outside_project(self) -> None:
        with mock.patch.object(render_module, "REPO_ROOT", self.root):
            with self.assertRaisesRegex(KaraokeSkiaRenderError, "必须位于项目内"):
                render_frames_to_png(**self.common(out_dir=self.root.parent / "outside"))


if __name__ == "__main__":
    unittest.main()
