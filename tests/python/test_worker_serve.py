"""The resident `infer` loop that Studio keeps alive between files.

`worker.serve` reads one JSON request per stdin line. These tests drive it with an in-memory
stdin and stub out the command itself: importing the real `worker_models` (or anything below it)
would pull in Torch, which this suite must never need.
"""

from __future__ import annotations

import io
import json
import os
import sys
import types
import unittest
from unittest import mock

if __package__:
    from . import _bootstrap as _worker_test_bootstrap  # noqa: F401
else:
    import _bootstrap as _worker_test_bootstrap  # noqa: F401

import worker


def _catalog_stub() -> types.ModuleType:
    """A stand-in for `worker_models` whose caches record that they were cleared."""
    module = types.ModuleType("worker_models")
    for name in ("load_model_catalog", "_model_index", "_model_catalog_path"):
        setattr(module, name, mock.Mock(name=name))
    return module


def _request(request_id: str, command: str = "infer", payload: dict | None = None) -> str:
    return json.dumps({"requestId": request_id, "command": command, "payload": payload or {}})


class ServeLoopTests(unittest.TestCase):
    def _serve(self, lines: list[str], run_command=None, catalog=None):
        stdout_lines = "".join(f"{line}\n" for line in lines)
        catalog = catalog or _catalog_stub()
        run_command = run_command or mock.Mock(return_value=0)
        with mock.patch.object(worker.sys, "stdin", io.StringIO(stdout_lines)), \
             mock.patch.dict(sys.modules, {"worker_models": catalog}), \
             mock.patch.dict(os.environ, {"SOUNDFLOW_LOG_TRANSPORT": ""}), \
             mock.patch.object(worker, "run_command", run_command), \
             mock.patch.object(worker, "emit") as emit, \
             mock.patch.object(worker, "emit_error", return_value=1) as emit_error:
            code = worker.serve()
        return code, emit, emit_error, run_command, catalog

    @staticmethod
    def _events(emit) -> list[str]:
        return [call.args[0] for call in emit.call_args_list]

    def test_each_line_is_one_finished_request(self):
        run_command = mock.Mock(return_value=0)
        code, emit, emit_error, run_command, _catalog = self._serve(
            [
                _request("req-1", payload={"taskId": "t1", "input": "a.wav"}),
                _request("req-2", payload={"taskId": "t2", "input": "b.wav"}),
            ],
            run_command,
        )
        self.assertEqual(code, 0)
        emit_error.assert_not_called()
        finished = [call for call in emit.call_args_list if call.args[0] == "command_finished"]
        # The loop reports one finished command per line; task terminal events come from the command.
        self.assertEqual(len(finished), 2)
        self.assertEqual(run_command.call_count, 2)
        self.assertEqual(
            [call.args[1]["taskId"] for call in run_command.call_args_list], ["t1", "t2"]
        )
        self.assertEqual(self._events(emit), ["command_finished", "command_finished"])

    def test_each_finished_event_carries_the_request_id_it_answers(self):
        stdout = io.StringIO()
        with mock.patch.object(worker.sys, "stdout", stdout), \
             mock.patch.object(worker.sys, "stdin", io.StringIO(_request("req-a") + "\n" + _request("req-b") + "\n")), \
             mock.patch.dict(sys.modules, {"worker_models": _catalog_stub()}), \
             mock.patch.dict(os.environ, {"SOUNDFLOW_LOG_TRANSPORT": ""}), \
             mock.patch.object(worker, "run_command", mock.Mock(return_value=0)):
            self.assertEqual(worker.serve(), 0)
        # The real protocol writer ran, so the pairing asserted here is the one Studio parses.
        events = [json.loads(line) for line in stdout.getvalue().splitlines() if line.strip()]
        self.assertEqual([event["type"] for event in events], ["command_finished", "command_finished"])
        self.assertEqual([event["requestId"] for event in events], ["req-a", "req-b"])
        self.assertEqual([event["payload"]["code"] for event in events], [0, 0])

    def test_the_catalog_cache_is_cleared_before_every_request(self):
        _code, _emit, _errors, _run, catalog = self._serve(
            [_request("req-1"), _request("req-2"), _request("req-3")]
        )
        for name in ("load_model_catalog", "_model_index", "_model_catalog_path"):
            self.assertEqual(getattr(catalog, name).cache_clear.call_count, 3, name)

    def test_a_request_id_must_be_non_empty(self):
        for line in (
            json.dumps({"command": "infer", "payload": {}}),
            json.dumps({"requestId": "", "command": "infer", "payload": {}}),
            json.dumps({"requestId": "   ", "command": "infer", "payload": {}}),
            json.dumps({"requestId": 7, "command": "infer", "payload": {}}),
        ):
            code, emit, emit_error, run_command, _catalog = self._serve([line, _request("never")])
            self.assertNotEqual(code, 0, line)
            emit_error.assert_called_once()
            self.assertEqual(self._events(emit), ["command_finished"])
            run_command.assert_not_called()

    def test_malformed_json_ends_the_loop(self):
        code, emit, emit_error, run_command, _catalog = self._serve(["not json", _request("never")])
        self.assertNotEqual(code, 0)
        self.assertEqual(emit_error.call_args.args[0], "INVALID_REQUEST")
        self.assertEqual(self._events(emit), ["command_finished"])
        run_command.assert_not_called()

    def test_anything_but_infer_ends_the_loop(self):
        code, emit, emit_error, run_command, _catalog = self._serve(
            [_request("req-1", command="infer_workflow"), _request("never")]
        )
        self.assertNotEqual(code, 0)
        self.assertEqual(emit_error.call_args.args[0], "UNKNOWN_COMMAND")
        self.assertEqual(self._events(emit), ["command_finished"])
        run_command.assert_not_called()

    def test_a_cancelled_request_ends_the_process_without_serving_the_next_line(self):
        run_command = mock.Mock(side_effect=worker.TaskCancelled())
        code, emit, _errors, run_command, _catalog = self._serve(
            [_request("req-1"), _request("req-2")], run_command
        )
        self.assertEqual(code, worker.CANCELLED_EXIT_CODE)
        self.assertEqual(run_command.call_count, 1)
        # Studio owns the task_cancelled event; the loop must not report a finished command.
        self.assertEqual(self._events(emit), [])

    def test_an_unexpected_failure_ends_the_process_and_reports_the_error(self):
        run_command = mock.Mock(side_effect=RuntimeError("boom"))
        code, emit, emit_error, run_command, _catalog = self._serve(
            [_request("req-1"), _request("req-2")], run_command
        )
        self.assertNotEqual(code, 0)
        self.assertEqual(run_command.call_count, 1)
        self.assertEqual(emit_error.call_args.args[0], "UNKNOWN_ERROR")
        self.assertEqual(self._events(emit), [])

    def test_end_of_input_serves_nothing_and_exits_cleanly(self):
        code, emit, emit_error, run_command, _catalog = self._serve([])
        self.assertEqual(code, 0)
        emit.assert_not_called()
        emit_error.assert_not_called()
        run_command.assert_not_called()

    def test_blank_lines_are_skipped(self):
        code, emit, _errors, run_command, _catalog = self._serve(
            ["", "   ", _request("req-1")]
        )
        self.assertEqual(code, 0)
        self.assertEqual(run_command.call_count, 1)
        self.assertEqual(self._events(emit), ["command_finished"])

    def test_serve_asks_the_runtime_to_keep_the_model_loaded(self):
        with mock.patch.dict(
            os.environ, {"PYMSS_STUDIO_KEEP_MODEL": "0", "SOUNDFLOW_LOG_TRANSPORT": ""}
        ), \
             mock.patch.object(worker.sys, "stdout", io.StringIO()), \
             mock.patch.object(worker.sys, "stdin", io.StringIO(_request("req-1") + "\n")), \
             mock.patch.dict(sys.modules, {"worker_models": _catalog_stub()}), \
             mock.patch.object(worker, "run_command", mock.Mock(return_value=0)):
            self.assertEqual(worker.serve(), 0)
            # The resident loop is the owner of the loaded model for its whole lifetime.
            self.assertEqual(os.environ["PYMSS_STUDIO_KEEP_MODEL"], "1")

    def test_serve_is_reachable_from_the_command_line(self):
        with mock.patch.object(worker, "serve", return_value=17) as serve:
            self.assertEqual(worker.main(["worker.py", "serve"]), 17)
        serve.assert_called_once_with()


if __name__ == "__main__":
    unittest.main()
