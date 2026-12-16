from __future__ import annotations

import base64
import json
import queue
import sys
import tempfile
import threading
import unittest
from pathlib import Path
from unittest import mock

if __package__:
    from . import _bootstrap as _worker_test_bootstrap
else:
    import _bootstrap as _worker_test_bootstrap

import karaoke_skia_bridge as bridge_module
from karaoke_skia_bridge import KaraokeSkiaBridge, KaraokeSkiaError


class FakeStdout:
    def __init__(self) -> None:
        self._lines: queue.Queue[bytes | None] = queue.Queue()

    def push(self, value: dict) -> None:
        self._lines.put((json.dumps(value, ensure_ascii=False) + "\n").encode("utf-8"))

    def close(self) -> None:
        self._lines.put(None)

    def __iter__(self):
        while True:
            line = self._lines.get()
            if line is None:
                return
            yield line


class FakeStdin:
    def __init__(self, stdout: FakeStdout, responder) -> None:
        self._stdout = stdout
        self._responder = responder
        self.written: list[dict] = []

    def write(self, payload: bytes) -> None:
        line = payload.decode("utf-8")
        request = json.loads(line)
        self.written.append(request)
        response = self._responder(request)
        if response is not None:
            self._stdout.push(response)

    def flush(self) -> None:
        return None

    def close(self) -> None:
        self._stdout.close()


class FakeProcess:
    def __init__(self, responder) -> None:
        self.stdout = FakeStdout()
        self.stdin = FakeStdin(self.stdout, responder)
        self.returncode: int | None = None
        self.terminated = False
        self.killed = False
        self.stdout.push({
            "ok": True, "event": "ready", "backend": "skia",
            "execution_targets": ["raster"], "fingerprint": "test",
        })

    def poll(self) -> int | None:
        return self.returncode

    def wait(self, timeout: float | None = None) -> int:
        if self.returncode is None:
            self.returncode = 0
        return self.returncode

    def terminate(self) -> None:
        self.terminated = True
        self.returncode = 1

    def kill(self) -> None:
        self.killed = True
        self.returncode = 1


class KaraokeSkiaBridgeTests(unittest.TestCase):
    def setUp(self) -> None:
        self._temp = tempfile.TemporaryDirectory()
        self.executable = Path(self._temp.name) / "sidecar.exe"
        self.executable.write_bytes(b"stub")
        self.processes: list[FakeProcess] = []

        def responder(request: dict) -> dict | None:
            response = {"ok": True, "event": request["cmd"] + "_done", "id": request["id"]}
            if request["cmd"] == "backend_info":
                response.update({"backend": "skia", "api": "raster"})
            elif request["cmd"] == "render_frame":
                response.update({
                    "event": "frame", "width": 1, "height": 1,
                    "pixels_base64": base64.b64encode(b"\x01\x02\x03\x04").decode("ascii"),
                })
            return response

        self.responder = responder

        def popen(command, **_kwargs):
            process = FakeProcess(responder)
            self.processes.append(process)
            return process

        self.popen_patch = mock.patch.object(bridge_module.subprocess, "Popen", side_effect=popen)
        self.popen_patch.start()
        self.addCleanup(self.popen_patch.stop)
        self.addCleanup(self._temp.cleanup)

    def make_bridge(self) -> KaraokeSkiaBridge:
        return KaraokeSkiaBridge(self.executable, timeout=2.0, heartbeat_interval=0)

    def test_protocol_lines_are_compact_and_round_trip(self) -> None:
        line = bridge_module.encode_command({"cmd": "ping", "text": "汉字", "id": "s1"})
        self.assertEqual(line, '{"cmd":"ping","text":"汉字","id":"s1"}\n')
        self.assertEqual(bridge_module.decode_line(line), {
            "cmd": "ping", "text": "汉字", "id": "s1"})
        with self.assertRaises(bridge_module.json.JSONDecodeError):
            bridge_module.decode_line("not json")

    def test_start_backend_info_and_correlated_events(self) -> None:
        bridge = self.make_bridge()
        ready = bridge.start()
        self.assertEqual(ready["backend"], "skia")
        process = self.processes[0]
        # An unsolicited event must not be mistaken for a command response.
        process.stdout.push({"ok": True, "event": "notification", "id": "foreign"})
        info = bridge.backend_info()
        self.assertEqual(info["api"], "raster")
        self.assertEqual(info["event"], "backend_info_done")
        self.assertEqual(process.stdin.written[-1]["cmd"], "backend_info")
        bridge.close()

    def test_configure_and_render_rgba(self) -> None:
        bridge = self.make_bridge()
        bridge.start()
        lines = [{"text": "HELLO", "font_path": "font.ttf", "start_ms": 0, "end_ms": 1000}]
        bridge.configure(640, 360, lines)
        sent = self.processes[0].stdin.written[-1]
        self.assertEqual(sent["width"], 640)
        self.assertEqual(sent["height"], 360)
        self.assertEqual(sent["lines"], lines)
        pixels, width, height = bridge.render_rgba(500)
        self.assertEqual((pixels, width, height), (b"\x01\x02\x03\x04", 1, 1))
        self.assertEqual(self.processes[0].stdin.written[-1]["pixels"], "base64")
        bridge.close()

    def test_error_response_raises(self) -> None:
        def responder(request: dict) -> dict | None:
            return {"ok": False, "event": "error", "id": request["id"], "error": "bad scene"}
        self.responder = responder
        bridge = self.make_bridge()
        with mock.patch.object(bridge_module.subprocess, "Popen", side_effect=lambda *a, **k: FakeProcess(responder)):
            bridge.start()
            with self.assertRaisesRegex(KaraokeSkiaError, "bad scene"):
                bridge.call("configure")
            bridge.close()

    def test_missing_response_times_out(self) -> None:
        def responder(_request: dict) -> dict | None:
            return None
        bridge = KaraokeSkiaBridge(self.executable, timeout=0.2, heartbeat_interval=0)
        with mock.patch.object(bridge_module.subprocess, "Popen", side_effect=lambda *a, **k: FakeProcess(responder)):
            bridge.start()
            with self.assertRaisesRegex(KaraokeSkiaError, "timed out"):
                bridge.call("render_frame")
            bridge.close()

    def test_shutdown_stops_process(self) -> None:
        def responder(request: dict) -> dict | None:
            return {"ok": True, "event": "shutdown", "id": request["id"]}
        with mock.patch.object(bridge_module.subprocess, "Popen", side_effect=lambda *a, **k: FakeProcess(responder)):
            bridge = KaraokeSkiaBridge(self.executable, timeout=2.0, heartbeat_interval=0)
            bridge.start()
            reply = bridge.shutdown()
            self.assertEqual(reply["event"], "shutdown")
            self.assertFalse(bridge.running)

    def test_missing_executable_reports_error(self) -> None:
        bridge = KaraokeSkiaBridge(self.executable.parent / "missing.exe")
        with self.assertRaisesRegex(KaraokeSkiaError, "not found"):
            bridge.start()


if __name__ == "__main__":
    unittest.main()
