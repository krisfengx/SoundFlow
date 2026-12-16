from __future__ import annotations

import contextlib
import io
import json
import tempfile
import unittest
from pathlib import Path
from unittest import mock

if __package__:
    from . import _bootstrap as _worker_test_bootstrap  # noqa: F401
else:
    import _bootstrap as _worker_test_bootstrap  # noqa: F401

import worker
import worker_cancel


class WorkerCancelTests(unittest.TestCase):
    def setUp(self):
        # The request path is process-global state; every test starts from "no request".
        worker_cancel.watch({})
        self.addCleanup(worker_cancel.watch, {})
        # Tests may use the system temporary directory: nothing here touches app data.
        self._temp = tempfile.TemporaryDirectory()
        self.addCleanup(self._temp.cleanup)
        self.request = Path(self._temp.name) / "cancel.request"

    def test_without_watch_nothing_is_cancelled(self):
        self.assertFalse(worker_cancel.cancellation_requested())
        worker_cancel.raise_if_cancelled()

    def test_missing_request_file_keeps_the_task_running(self):
        worker_cancel.watch({"cancelFile": str(self.request)})
        self.assertFalse(self.request.exists())
        self.assertFalse(worker_cancel.cancellation_requested())
        worker_cancel.raise_if_cancelled()

    def test_created_request_file_raises(self):
        worker_cancel.watch({"cancelFile": str(self.request)})
        self.request.write_bytes(b"")
        self.assertTrue(worker_cancel.cancellation_requested())
        with self.assertRaises(worker_cancel.TaskCancelled):
            worker_cancel.raise_if_cancelled()

    def test_payload_values_that_are_not_a_path_are_ignored(self):
        for payload in ({}, {"cancelFile": None}, {"cancelFile": ""}, {"cancelFile": 7}):
            worker_cancel.watch(payload)
            self.assertFalse(worker_cancel.cancellation_requested())

    def test_cancellable_passes_none_through(self):
        self.assertIsNone(worker_cancel.cancellable(None))

    def test_cancellable_checks_before_each_callback(self):
        calls = []
        worker_cancel.watch({"cancelFile": str(self.request)})
        checked = worker_cancel.cancellable(lambda value: calls.append(value) or value)

        self.assertEqual(checked(1), 1)

        self.request.write_bytes(b"")
        with self.assertRaises(worker_cancel.TaskCancelled):
            checked(2)
        self.assertEqual(calls, [1])

    def test_task_cancelled_escapes_except_exception(self):
        # Pipeline code catches Exception around every stage; a cancellation that became an
        # Exception would be swallowed and the model would keep the GPU busy.
        self.assertTrue(issubclass(worker_cancel.TaskCancelled, BaseException))
        self.assertFalse(issubclass(worker_cancel.TaskCancelled, Exception))
        with self.assertRaises(worker_cancel.TaskCancelled):
            try:
                raise worker_cancel.TaskCancelled()
            except Exception:  # noqa: BLE001
                self.fail("TaskCancelled was swallowed by 'except Exception'")

    def test_finish_device_work_skips_unloaded_torch(self):
        # No accelerator module is imported in tests, so this must be a no-op instead of a crash.
        worker_cancel.finish_device_work()


class WorkerEntryPointTests(unittest.TestCase):
    def test_cancelled_command_exits_quietly_with_the_cancel_code(self):
        payload = json.dumps({"taskId": "task-cancel"})
        stdout = io.StringIO()
        with mock.patch.object(worker, "watch_cancellation") as watched, \
             mock.patch.object(worker, "run_command", side_effect=worker.TaskCancelled), \
             contextlib.redirect_stdout(stdout):
            code = worker.main(["worker.py", "infer", "--payload", payload])

        self.assertEqual(code, worker.CANCELLED_EXIT_CODE)
        self.assertEqual(worker.CANCELLED_EXIT_CODE, 130)
        watched.assert_called_once()
        # Rust already treats the cancel request as the task's terminal state; a second
        # task_cancelled event from Python would be handled twice by the UI.
        self.assertEqual(stdout.getvalue(), "")


if __name__ == "__main__":
    unittest.main()
