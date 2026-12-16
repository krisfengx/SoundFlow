from __future__ import annotations

import argparse
import json
import os
import sys

from worker_cancel import (
    TaskCancelled,
    cancellation_requested,
    finish_device_work,
    watch as watch_cancellation,
)
from worker_protocol import bind_request_id, debug_log, emit, emit_error, load_payload, protocol_logging
from worker_proxy import ProxyConfigError, configure_process_proxy, load_proxy_config, parse_proxy_config

# Exit code Studio treats as "the task stopped because it was asked to", never as a crash.
CANCELLED_EXIT_CODE = 130


def parse_args(argv: list[str]) -> argparse.Namespace:
    parser = argparse.ArgumentParser(prog="soundflow-worker")
    parser.add_argument("command", nargs="?", default="health")
    parser.add_argument("--payload", help="JSON string or path to a JSON payload file")
    return parser.parse_args(argv[1:])


def run_command(command: str, payload: dict) -> int:
    if command == "runtime_info":
        from worker_bootstrap import cmd_runtime_info
        return cmd_runtime_info(payload)
    if command == "migrate_runtime_envs":
        from worker_bootstrap import cmd_migrate_runtime_envs
        return cmd_migrate_runtime_envs(payload)
    if command == "install_runtime":
        configure_process_proxy(load_proxy_config())
        from worker_bootstrap import cmd_install_runtime
        return cmd_install_runtime(payload)
    if command == "runtime_core_versions":
        configure_process_proxy(load_proxy_config())
        from worker_bootstrap import cmd_runtime_core_versions
        return cmd_runtime_core_versions(payload)
    if command == "update_runtime_core":
        configure_process_proxy(load_proxy_config())
        from worker_bootstrap import cmd_update_runtime_core
        return cmd_update_runtime_core(payload)
    if command == "plugin_marketplace":
        configure_process_proxy(load_proxy_config())
        from worker_plugins import cmd_plugin_marketplace
        return cmd_plugin_marketplace(payload)
    if command == "manage_plugin":
        configure_process_proxy(load_proxy_config())
        from worker_plugins import cmd_manage_plugin
        return cmd_manage_plugin(payload)
    if command == "plugin_source_info":
        from worker_plugins import cmd_plugin_source_info
        return cmd_plugin_source_info(payload)
    if command == "optional_package_status":
        from worker_optional_packages import cmd_optional_package_status
        return cmd_optional_package_status(payload)
    if command == "manage_optional_package":
        configure_process_proxy(load_proxy_config())
        from worker_optional_packages import cmd_manage_optional_package
        return cmd_manage_optional_package(payload)
    if command == "activate_runtime":
        from worker_bootstrap import cmd_activate_runtime
        return cmd_activate_runtime(payload)
    if command == "runtime_env_sizes":
        from worker_bootstrap import cmd_runtime_env_sizes
        return cmd_runtime_env_sizes(payload)
    if command == "delete_runtime":
        from worker_bootstrap import cmd_delete_runtime
        return cmd_delete_runtime(payload)
    if command == "network_diagnostics":
        # Uses the stored proxy settings itself; keep it before the generic else branch.
        from worker_network_diagnostics import cmd_network_diagnostics
        return cmd_network_diagnostics(payload)
    if command == "test_connection":
        configure_process_proxy(parse_proxy_config({
            "mode": payload.get("mode"),
            "url": payload.get("url"),
            "bypass": payload.get("bypass"),
        }))
    else:
        # Only non-runtime commands reach this: the runtime ones above have already
        # returned, having set up their own proxy when they need the network.
        configure_process_proxy(load_proxy_config())
    if command == "health":
        from worker_models import cmd_health
        return cmd_health()
    if command == "env_info":
        from worker_models import cmd_env_info
        return cmd_env_info()
    if command == "list_models":
        from worker_models import cmd_list_models
        return cmd_list_models(payload)
    if command == "debug_catalog_info":
        from worker_models import cmd_debug_catalog_info
        return cmd_debug_catalog_info(payload)
    if command == "debug_catalog_save":
        from worker_models import cmd_debug_catalog_save
        return cmd_debug_catalog_save(payload)
    if command == "debug_catalog_reset":
        from worker_models import cmd_debug_catalog_reset
        return cmd_debug_catalog_reset(payload)
    if command == "debug_model_config":
        from worker_models import cmd_debug_model_config
        return cmd_debug_model_config(payload)
    if command == "model_info":
        from worker_models import cmd_model_info
        return cmd_model_info(payload)
    if command == "delete_model":
        from worker_models import cmd_delete_model
        return cmd_delete_model(payload)
    if command == "inspect_custom_model":
        from worker_custom_models import cmd_inspect_custom_model
        return cmd_inspect_custom_model(payload)
    if command == "import_custom_model":
        from worker_custom_models import cmd_import_custom_model
        return cmd_import_custom_model(payload)
    if command == "unregister_custom_model":
        from worker_custom_models import cmd_unregister_custom_model
        return cmd_unregister_custom_model(payload)
    if command == "relink_custom_model":
        from worker_custom_models import cmd_relink_custom_model
        return cmd_relink_custom_model(payload)
    if command == "remap_custom_model_paths":
        from worker_custom_models import cmd_remap_custom_model_paths
        return cmd_remap_custom_model_paths(payload)
    if command == "model_storage_summary":
        from worker_models import cmd_model_storage_summary
        return cmd_model_storage_summary(payload)
    if command == "delete_tool_model":
        from worker_models import cmd_delete_tool_model
        return cmd_delete_tool_model(payload)
    if command == "cleanup_model_residual_files":
        from worker_models import cmd_cleanup_model_residual_files
        return cmd_cleanup_model_residual_files(payload)
    if command == "download_model":
        from worker_download import cmd_download_model
        return cmd_download_model(payload)
    if command == "test_connection":
        from worker_connection import cmd_test_connection
        return cmd_test_connection(payload)
    if command == "audio_metadata":
        from worker_audio import cmd_audio_metadata
        return cmd_audio_metadata(payload)
    if command == "waveform_peaks":
        from worker_audio import cmd_waveform_peaks
        return cmd_waveform_peaks(payload)
    if command == "export_editor_mix":
        from worker_audio import cmd_export_editor_mix
        return cmd_export_editor_mix(payload)
    if command == "infer":
        from worker_infer import cmd_infer
        return cmd_infer(payload)
    if command == "list_operations":
        from worker_operations import cmd_list_operations
        return cmd_list_operations(payload)
    if command == "describe_operation":
        from worker_operations import cmd_describe_operation
        return cmd_describe_operation(payload)
    if command == "run_operation":
        from worker_operations import cmd_run_operation
        return cmd_run_operation(payload)
    if command == "list_nodes":
        from worker_nodes import cmd_list_nodes
        return cmd_list_nodes(payload)
    if command == "infer_workflow":
        from worker_workflows import cmd_infer_workflow
        return cmd_infer_workflow(payload)
    if command == "lyrics":
        from worker_lyrics import cmd_lyrics
        return cmd_lyrics(payload)
    if command == "lyrics_model_status":
        from worker_lyrics_models import cmd_lyrics_model_status
        return cmd_lyrics_model_status(payload)
    if command == "lyrics_model_download":
        from worker_lyrics_models import cmd_lyrics_model_download
        return cmd_lyrics_model_download(payload)
    if command == "karaoke":
        from worker_karaoke import cmd_karaoke
        return cmd_karaoke(payload)
    return emit_error("UNKNOWN_COMMAND", f"Unknown command: {command}")


def _reset_catalog_caches() -> None:
    """Drop the cached model catalog so a resident process sees edits made by other commands.

    Studio keeps one `infer` worker alive between files. While it idles, other commands can add,
    import, relink or delete models, so the index this process resolved for the previous file may
    already describe a catalog that no longer exists. Re-reading it costs milliseconds; a stale
    entry costs an inference run.
    """
    try:
        from worker_models import _model_catalog_path, _model_index, load_model_catalog
    except Exception:
        # A broken environment is reported by the command that needs models, not here.
        return
    for cached in (load_model_catalog, _model_index, _model_catalog_path):
        clear = getattr(cached, "cache_clear", None)
        if callable(clear):
            clear()


def _run_infer(payload: dict) -> int:
    with protocol_logging("infer", task_id=payload.get("taskId"), job_id=payload.get("jobId")):
        return run_command("infer", payload)


def serve() -> int:
    """Serve `infer` requests from stdin and keep the process (and its imports) warm.

    One JSON object per line: ``{"requestId": ..., "command": "infer", "payload": {...}}``.
    The loop only reports ``command_finished`` so Studio can tell "this request is over" from
    "this process is gone"; the terminal task events still come from the command itself.
    """
    # What survives between files here is the interpreter, the imported runtime and whatever the
    # accelerator keeps initialised. The model weights do NOT: `cmd_infer` closes its separator in
    # `finally`, and nothing in this repository or the installed pymss reads this variable yet.
    # It is still set so that a kernel-side opt-in can pick it up without another change here.
    os.environ["PYMSS_STUDIO_KEEP_MODEL"] = "1"
    for line in sys.stdin:
        if not line.strip():
            continue
        try:
            message = json.loads(line)
            request_id = message.get("requestId") if isinstance(message, dict) else None
            if not isinstance(request_id, str) or not request_id.strip():
                raise ValueError("Missing inference request ID")
            raw_payload = message.get("payload")
            payload = raw_payload if isinstance(raw_payload, dict) else {}
            command = message.get("command")
        except (AttributeError, TypeError, ValueError) as exc:
            emit_error("INVALID_REQUEST", f"Malformed worker request: {exc}")
            emit("command_finished", {"code": 1})
            return 1
        _reset_catalog_caches()
        with bind_request_id(request_id):
            if command != "infer":
                emit_error("UNKNOWN_COMMAND", f"Unknown command: {command}")
                emit("command_finished", {"code": 1})
                return 1
            watch_cancellation(payload)
            try:
                code = _run_infer(payload)
            except TaskCancelled:
                # A request that was cancelled mid-chunk can leave the accelerator context in an
                # unknown state, and the model may still be part-way through queued work. Stop
                # serving instead of handing that state to the next file: Studio starts a fresh
                # resident process on the next request (which is also what a one-shot worker did).
                debug_log("worker.cancelled", command="infer")
                finish_device_work()
                return CANCELLED_EXIT_CODE
            except Exception as exc:
                import traceback

                debug_log("worker.exception", command="infer", error=str(exc))
                emit_error("UNKNOWN_ERROR", str(exc), traceback.format_exc())
                # Same reason: never keep serving from a process whose state we cannot trust.
                return 1
            if cancellation_requested():
                # Cancelled after the last progress report, while outputs were being written.
                finish_device_work()
                return CANCELLED_EXIT_CODE
            debug_log("worker.serve.finished", command="infer", code=code)
            emit("command_finished", {"code": code})
    # stdin closed: the parent is gone or is retiring this process.
    return 0


def main(argv: list[str]) -> int:
    if len(argv) > 1 and argv[1] == "serve":
        return serve()
    args = parse_args(argv)
    debug_log("worker.start", command=args.command)
    try:
        payload = load_payload(args.payload)
        watch_cancellation(payload)
        debug_log("worker.payload", command=args.command, hasPayload=bool(args.payload))
        with protocol_logging(
            args.command,
            task_id=payload.get("taskId"),
            job_id=payload.get("jobId"),
            batch=isinstance(payload.get("tasks"), list) and bool(payload["tasks"]),
        ):
            try:
                code = run_command(args.command, payload)
            except TaskCancelled:
                # Rust already records the cancel request as this task's terminal state and
                # notifies the UI, so exiting quietly here is the whole protocol: emitting a
                # task_cancelled event would make the frontend handle it twice.
                debug_log("worker.cancelled", command=args.command)
                finish_device_work()
                return CANCELLED_EXIT_CODE
        debug_log("worker.exit", command=args.command, code=code)
        return code
    except ProxyConfigError as exc:
        debug_log("worker.exception", command=args.command, error=str(exc))
        return emit_error(exc.code, str(exc))
    except Exception as exc:
        import traceback
        debug_log("worker.exception", command=args.command, error=str(exc), detail=traceback.format_exc())
        return emit_error("UNKNOWN_ERROR", str(exc), traceback.format_exc())


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
