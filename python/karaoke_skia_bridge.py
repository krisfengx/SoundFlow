"""Python client for the SoundFlow Karaoke Skia sidecar.

The sidecar speaks one compact JSON object per line on stdin/stdout. This
module owns process lifetime, request correlation (``id``), timeouts and a
lightweight heartbeat. It has no third-party dependencies and never starts a
process unless ``start()`` is called explicitly.
"""
from __future__ import annotations

import base64
import collections
import json
import os
from pathlib import Path
import queue
import subprocess
import threading
import time
from typing import Any

REPO_ROOT = Path(__file__).resolve().parents[1]
DEFAULT_SIDECAR = Path(
    os.environ.get(
        "KAROKE_SKIA_SIDECAR",
        str(REPO_ROOT / ".venv/cache/skia-deps/native/windows-x64-raster/karaoke_skia_sidecar.exe"),
    )
)


class KaraokeSkiaError(RuntimeError):
    """Sidecar startup, transport or protocol failure."""


def encode_command(command: dict[str, Any]) -> str:
    """Serialize one request line (newline included)."""
    return json.dumps(command, ensure_ascii=False, separators=(",", ":")) + "\n"


def decode_line(line: str | bytes) -> dict[str, Any]:
    """Parse one response line; non-object responses are rejected."""
    if isinstance(line, bytes):
        line = line.decode("utf-8", errors="replace")
    value = json.loads(line)
    if not isinstance(value, dict):
        raise KaraokeSkiaError("sidecar response is not a JSON object")
    return value


class KaraokeSkiaBridge:
    """Synchronous JSON-line client with an asynchronous stdout reader."""

    def __init__(
        self,
        executable: str | Path | None = None,
        *,
        timeout: float = 10.0,
        heartbeat_interval: float = 2.0,
        stderr: int | None = subprocess.DEVNULL,
    ) -> None:
        self.executable = Path(executable or DEFAULT_SIDECAR)
        self.timeout = float(timeout)
        self.heartbeat_interval = float(heartbeat_interval)
        self.stderr = stderr
        self.process: subprocess.Popen[bytes] | None = None
        self._reader: threading.Thread | None = None
        self._heartbeat: threading.Thread | None = None
        self._pending: dict[str, queue.Queue[dict[str, Any]]] = {}
        self._events: collections.deque[dict[str, Any]] = collections.deque(maxlen=128)
        self._lock = threading.Lock()
        self._alive = threading.Event()
        self._stop = threading.Event()
        self._counter = 0
        self._transport_error: str | None = None

    @property
    def running(self) -> bool:
        return self._alive.is_set() and self.process is not None and self.process.poll() is None

    def start(self, *, timeout: float | None = None) -> dict[str, Any]:
        """Launch the sidecar and wait for its ``ready`` event."""
        if self.running:
            raise KaraokeSkiaError("sidecar is already running")
        if not self.executable.exists():
            raise KaraokeSkiaError(f"sidecar executable not found: {self.executable}")
        try:
            self.process = subprocess.Popen(
                [str(self.executable)],
                stdin=subprocess.PIPE,
                stdout=subprocess.PIPE,
                stderr=self.stderr,
                bufsize=0,
            )
        except OSError as error:
            raise KaraokeSkiaError(f"cannot start sidecar: {error}") from error
        self._stop.clear()
        self._alive.set()
        self._transport_error = None
        with self._lock:
            self._events.clear()
            self._pending.clear()
        self._reader = threading.Thread(target=self._read_loop, name="karaoke-skia-reader", daemon=True)
        self._reader.start()
        if self.heartbeat_interval > 0:
            self._heartbeat = threading.Thread(
                target=self._heartbeat_loop, name="karaoke-skia-heartbeat", daemon=True)
            self._heartbeat.start()
        return self._wait_for_event("ready", self.timeout if timeout is None else timeout)

    def call(self, command: str, *, timeout: float | None = None, **params: Any) -> dict[str, Any]:
        """Send one command and wait for the correlated response."""
        if not self.running or self.process is None or self.process.stdin is None:
            raise KaraokeSkiaError("sidecar is not running")
        self._counter += 1
        request_id = f"s{self._counter}"
        payload: dict[str, Any] = {"id": request_id, "cmd": command}
        payload.update(params)
        reply_queue: queue.Queue[dict[str, Any]] = queue.Queue(maxsize=1)
        with self._lock:
            self._pending[request_id] = reply_queue
        deadline = time.monotonic() + (self.timeout if timeout is None else timeout)
        try:
            self.process.stdin.write(encode_command(payload).encode("utf-8"))
            self.process.stdin.flush()
        except (BrokenPipeError, OSError) as error:
            with self._lock:
                self._pending.pop(request_id, None)
            raise KaraokeSkiaError(f"sidecar stdin write failed: {error}") from error
        while True:
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                with self._lock:
                    self._pending.pop(request_id, None)
                raise KaraokeSkiaError(f"sidecar command timed out: {command}")
            try:
                response = reply_queue.get(timeout=min(remaining, 0.05))
            except queue.Empty:
                if self.process.poll() is not None or self._transport_error:
                    with self._lock:
                        self._pending.pop(request_id, None)
                    raise KaraokeSkiaError(
                        self._transport_error or f"sidecar exited with code {self.process.returncode}")
                continue
            if response.get("ok") is False:
                raise KaraokeSkiaError(str(response.get("error") or "sidecar reported an error"))
            return response

    def backend_info(self) -> dict[str, Any]:
        return self.call("backend_info")

    def configure(
        self,
        width: int,
        height: int,
        lines: list[dict[str, Any]],
        **params: Any,
    ) -> dict[str, Any]:
        return self.call("configure", width=width, height=height, lines=lines, **params)

    def render_frame(
        self,
        time_ms: int,
        *,
        pixels: bool = False,
        timeout: float | None = None,
    ) -> dict[str, Any]:
        return self.call("render_frame", timeout=timeout,
                         time_ms=int(time_ms), pixels="base64" if pixels else "none")

    def render_rgba(self, time_ms: int, *, timeout: float | None = None) -> tuple[bytes, int, int]:
        """Return raw straight-RGBA bytes plus (width, height)."""
        reply = self.render_frame(time_ms, pixels=True, timeout=timeout)
        encoded = reply.get("pixels_base64")
        if not isinstance(encoded, str):
            raise KaraokeSkiaError("sidecar did not return pixels_base64")
        width, height = int(reply.get("width", 0)), int(reply.get("height", 0))
        if width <= 0 or height <= 0:
            raise KaraokeSkiaError("sidecar returned an invalid frame size")
        data = base64.b64decode(encoded, validate=True)
        if len(data) != width * height * 4:
            raise KaraokeSkiaError("sidecar returned a truncated frame")
        return data, width, height

    def ping(self) -> dict[str, Any]:
        return self.call("ping", timeout=min(self.timeout, 5.0))

    def shutdown(self, *, timeout: float | None = None) -> dict[str, Any]:
        if not self.running:
            return {"ok": True, "event": "shutdown", "skipped": True}
        try:
            return self.call("shutdown", timeout=timeout or min(self.timeout, 5.0))
        finally:
            self.close()

    def close(self, *, wait: float = 3.0) -> None:
        """Stop helper threads and terminate the process if needed."""
        self._stop.set()
        self._alive.clear()
        process = self.process
        self.process = None
        if process is not None and process.stdin is not None:
            try:
                process.stdin.close()
            except OSError:
                pass
        if process is not None and process.poll() is None:
            try:
                process.wait(timeout=wait)
            except subprocess.TimeoutExpired:
                process.terminate()
                try:
                    process.wait(timeout=wait)
                except subprocess.TimeoutExpired:
                    process.kill()
                    process.wait(timeout=wait)
        if process is not None and process.stdout is not None:
            try:
                process.stdout.close()
            except OSError:
                pass
        for thread in (self._reader, self._heartbeat):
            if thread and thread.is_alive() and thread is not threading.current_thread():
                thread.join(timeout=1.0)
        with self._lock:
            for pending in self._pending.values():
                pending.put({"ok": False, "event": "error", "error": "sidecar closed"})
            self._pending.clear()

    def __enter__(self) -> "KaraokeSkiaBridge":
        self.start()
        return self

    def __exit__(self, *_exc: object) -> None:
        self.close()

    def _wait_for_event(self, event: str, timeout: float) -> dict[str, Any]:
        deadline = time.monotonic() + timeout
        while True:
            with self._lock:
                for item in self._events:
                    if item.get("event") == event:
                        return item
                events = list(self._events)
                error = self._transport_error
            if error:
                raise KaraokeSkiaError(error)
            for item in events:
                if item.get("ok") is False:
                    raise KaraokeSkiaError(str(item.get("error") or "sidecar startup failed"))
            if self.process is not None and self.process.poll() is not None:
                raise KaraokeSkiaError(f"sidecar exited with code {self.process.returncode}")
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                raise KaraokeSkiaError(f"timed out waiting for sidecar event: {event}")
            time.sleep(min(remaining, 0.02))

    def _read_loop(self) -> None:
        process = self.process
        if process is None or process.stdout is None:
            return
        try:
            for raw in process.stdout:
                if not raw.strip():
                    continue
                try:
                    message = decode_line(raw)
                except (ValueError, KaraokeSkiaError) as error:
                    self._fail(f"invalid sidecar response: {error}")
                    return
                request_id = message.get("id")
                with self._lock:
                    pending = self._pending.pop(str(request_id), None) if request_id is not None else None
                    if request_id is None:
                        self._events.append(message)
                if pending is not None:
                    pending.put(message)
        except (OSError, ValueError) as error:
            self._fail(f"sidecar stdout closed: {error}")
            return
        self._fail("sidecar stdout closed")

    def _heartbeat_loop(self) -> None:
        while not self._stop.wait(self.heartbeat_interval):
            if not self.running:
                return
            try:
                self.ping()
            except KaraokeSkiaError:
                return

    def _fail(self, message: str) -> None:
        self._transport_error = message
        self._alive.clear()
        with self._lock:
            for pending in self._pending.values():
                pending.put({"ok": False, "event": "error", "error": message})
