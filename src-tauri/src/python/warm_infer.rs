//! One `infer` worker process that survives between files.
//!
//! Every file used to cost a fresh interpreter, a fresh Torch import and a fresh model-directory
//! scan. `python/worker.py serve` reads one JSON request per stdin line, so the process can serve
//! the next file straight away. Everything else keeps the one-shot worker: the batch form, the
//! workflows and lyrics need a process layout this loop does not implement, and runtime or plugin
//! maintenance has to replace the very environment a resident process holds loaded.
//!
//! Invariants that keep reuse safe:
//!
//! * one request in flight at a time, so the stdin protocol is never interleaved;
//! * every request is registered exactly like a one-shot worker (task registry, cancellation file,
//!   runtime/application leases, terminal events, session log), so cancellation and the UI cannot
//!   tell the two apart;
//! * any doubt about the process (identity mismatch, crash, protocol violation, a failed write)
//!   ends the resident session and every later request falls back to the one-shot path.
//!
//! Lock order: `ACTIVE` -> `IN_FLIGHT` -> `AppState` registries. No path takes `ACTIVE` while
//! holding `IN_FLIGHT`, and no path takes `IN_FLIGHT` while holding a registry lock.

use std::collections::HashSet;
use std::io::Write;
use std::path::{Path, PathBuf};
use std::process::{ChildStderr, ChildStdin, ChildStdout, Command, ExitStatus, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex, MutexGuard, OnceLock};
use std::time::{Duration, Instant};

use serde_json::Value;
use tauri::{AppHandle, Emitter, Manager};

use crate::error::{AppError, AppResult};
use crate::python::protocol::WorkerEnvelope;
use crate::session_log;
use crate::state::{AppState, SharedChild};

use super::worker::{
    acquire_application_operation, acquire_runtime_access, attach_cancel_request,
    build_worker_command, cancel_request_path, emit_batch_stderr, emit_task_error_to_all,
    forward_python_terminal_log, is_background_terminal_event, is_rocm_offload_arch_diagnostic,
    kill_process_tree, log_worker_event_with_scope, log_worker_parse_error, mark_task_terminal,
    native_worker_failure, read_lossy_lines, release_cancel_request, take_cancelled_tasks,
    RUNTIME_ACCESS,
};

/// The worker sub-command that turns `worker.py` into the resident request loop.
const SERVE_COMMAND: &str = "serve";
/// The only command this module serves. Everything else stays one-shot.
const INFER_COMMAND: &str = "infer";
/// Opt-out switch, so a broken environment can always get the one-shot path back.
const ENABLE_ENV: &str = "SOUNDFLOW_WARM_INFER";
/// A resident process idles between files. Ten minutes is longer than any pause between two files
/// of one job, and short enough that a forgotten window does not pin a model in VRAM.
const IDLE_TIMEOUT: Duration = Duration::from_secs(600);
/// How often the idle reaper looks at the parked process.
const REAP_INTERVAL: Duration = Duration::from_secs(60);
/// The app-exit handler kills every child registered in `state.tasks`. An idle resident has no
/// request of its own, so it parks under this key to stay inside that sweep.
const IDLE_REGISTRY_KEY: &str = "__warm_infer_resident__";
/// Environment entries that describe which runtime and which model root a process serves. Two
/// requests that disagree on any of them cannot share a process.
const IDENTITY_ENV: &[&str] = &[
    "PYTHONPATH",
    "PYMSS_MODEL_DIR",
    "PYMSS_USER_MODELS",
    "SOUNDFLOW_DATA_ROOT",
    "SOUNDFLOW_RUNTIME_ENVS_DIR",
    "SOUNDFLOW_ACTIVE_RUNTIME_FILE",
];
/// Commands that need the runtime, the model directory or the accelerator to themselves. An idle
/// resident is retired before they start, so it never holds what they are about to replace.
const RETIRES_RESIDENT: &[&str] = &[
    "install_runtime",
    "activate_runtime",
    "delete_runtime",
    "update_runtime_core",
    "migrate_runtime_envs",
    "manage_plugin",
    "manage_optional_package",
    "infer_workflow",
    "run_operation",
    "lyrics",
    "lyrics_model_download",
    "download_model",
    "delete_model",
    "delete_tool_model",
    "cleanup_model_residual_files",
    "import_custom_model",
    "relink_custom_model",
    "remap_custom_model_paths",
    "debug_catalog_reset",
    "debug_catalog_save",
];

/// A resident process that `infer` may reuse, prepared from the same primes as a one-shot worker.
pub(crate) struct ResidentSlot {
    command: Command,
    identity: String,
}

struct Resident {
    generation: u64,
    child: SharedChild,
    stdin: ChildStdin,
    pid: u32,
    identity: String,
    last_used: Instant,
    /// Set before we end the process ourselves, so its exit is not counted as a crash.
    stopping: Arc<AtomicBool>,
}

/// Per-request bookkeeping shared between the stdin writer, the stdout reader and the cleanup
/// thread. `bool` flags are atomic so the cancellation watchdog never waits on a lock we hold.
#[derive(Clone)]
struct Request {
    generation: u64,
    request_id: String,
    task_id: String,
    task_ids: Vec<String>,
    operation_id: String,
    cancel_path: PathBuf,
    /// This request reached its end (last terminal event, `command_finished` or process exit).
    done: Arc<AtomicBool>,
    /// The process is back at its read loop, so the next request may be written to its stdin.
    iteration_complete: Arc<AtomicBool>,
    terminal: Arc<Mutex<HashSet<String>>>,
    code: Arc<Mutex<Option<i64>>>,
    exit: Arc<Mutex<Option<String>>>,
    /// The last terminal event is withheld from the UI until this request has been unregistered.
    deferred: Arc<Mutex<Option<WorkerEnvelope>>>,
}

static ACTIVE: Mutex<Option<Resident>> = Mutex::new(None);
static IN_FLIGHT: Mutex<Option<Request>> = Mutex::new(None);
/// Wakes the cleanup thread when the request reaches its end, instead of polling.
static WAKE: Mutex<Option<Sender<()>>> = Mutex::new(None);
/// Set when a resident process died in a way we did not ask for: this session stops reusing
/// processes, because something in the environment is clearly wrong.
static SESSION_DISABLED: AtomicBool = AtomicBool::new(false);
static GENERATION: AtomicU64 = AtomicU64::new(0);
static REAPER: OnceLock<()> = OnceLock::new();

fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex.lock().unwrap_or_else(|error| error.into_inner())
}

fn session_disabled() -> bool {
    SESSION_DISABLED.load(Ordering::Acquire)
}

fn disable_session() {
    SESSION_DISABLED.store(true, Ordering::Release);
}

fn in_flight_active() -> bool {
    lock(&IN_FLIGHT).is_some()
}

/// `SOUNDFLOW_WARM_INFER=0|false|off|no` restores the one-shot behaviour.
fn warm_disabled(raw: Option<&str>) -> bool {
    matches!(
        raw.map(|value| value.trim().to_ascii_lowercase()).as_deref(),
        Some("0" | "false" | "off" | "no")
    )
}

/// Only a single-file `infer` is served from the resident process. The batch form carries a
/// `tasks` array and drives its own per-file lifecycle, which the resident loop must not mix
/// with its request framing.
fn is_resident_request(command: &str, payload: &Value) -> bool {
    command == INFER_COMMAND
        && payload.is_object()
        && !matches!(payload.get("tasks"), Some(Value::Array(_)))
}

/// The accelerator selection a process is bound to: a resident process must never serve a file
/// that asks for another device, because the model is already placed.
fn device_signature(payload: &Value) -> String {
    let device = payload
        .get("device")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|value| !value.is_empty())
        .unwrap_or("auto");
    let ids = match payload.get("deviceIds") {
        None | Some(Value::Null) => String::new(),
        Some(value) => value.to_string(),
    };
    format!("{device}|{ids}")
}

/// Everything that decides whether a process spawned earlier can serve this request: the
/// interpreter, the worker script, the runtime overlay, the model root and the device selection.
fn identity_from_command(command: &Command, devices: &str) -> String {
    let mut parts = vec![
        format!("program={}", command.get_program().to_string_lossy()),
        format!(
            "args={}",
            command
                .get_args()
                .map(|argument| argument.to_string_lossy().into_owned())
                .collect::<Vec<_>>()
                .join(" ")
        ),
    ];
    for key in IDENTITY_ENV {
        let value = command
            .get_envs()
            .find(|(name, _)| *name == std::ffi::OsStr::new(key))
            .and_then(|(_, value)| value)
            .map(|value| value.to_string_lossy().into_owned())
            .unwrap_or_default();
        parts.push(format!("{key}={value}"));
    }
    parts.push(format!("devices={devices}"));
    parts.join("\n")
}

fn retires_resident(command: &str) -> bool {
    RETIRES_RESIDENT.contains(&command)
}

/// Decides whether this request may use the resident process, and prepares the exact command line
/// it would run under. `None` means "use the one-shot path", never "fail the task".
pub(crate) fn eligible(app: &AppHandle, command: &str, payload: &Value) -> Option<ResidentSlot> {
    if !is_resident_request(command, payload) {
        return None;
    }
    if warm_disabled(std::env::var(ENABLE_ENV).ok().as_deref()) || session_disabled() {
        return None;
    }
    // The resident process is spawned exactly like a one-shot worker, only with `serve` as the
    // command, so the environment Studio resolves here is the environment it will run in. A
    // missing runtime makes this fail, which is exactly when the caller must keep the old path.
    let command_line = build_worker_command(app, SERVE_COMMAND, None, None, "").ok()?;
    let identity = identity_from_command(&command_line, &device_signature(payload));
    Some(ResidentSlot {
        command: command_line,
        identity,
    })
}

/// Retires a parked resident process before a command that needs its resources. A request that is
/// still running is never disturbed: that would turn someone else's running file into an error.
pub(crate) fn retire_idle(command: &str) -> bool {
    // Turning the switch off mid-session must also give the memory back.
    let opted_out = warm_disabled(std::env::var(ENABLE_ENV).ok().as_deref());
    if !(retires_resident(command) || opted_out) || in_flight_active() {
        return false;
    }
    shutdown();
    true
}

/// Ends the resident session: the parked process is killed, and a request that is still in flight
/// is finished with an error by the cleanup thread. The next request starts a fresh process.
pub(crate) fn shutdown() {
    let resident = { lock(&ACTIVE).take() };
    if let Some(request) = lock(&IN_FLIGHT).take() {
        if let Ok(mut exit) = request.exit.lock() {
            *exit = Some("resident worker was stopped".to_string());
        }
        request.done.store(true, Ordering::Release);
        request.iteration_complete.store(true, Ordering::Release);
    }
    signal_request_end();
    if let Some(resident) = resident {
        stop_resident(resident);
    }
}

/// Whether the request that owns `task_id` has reached its end. A task with no request in flight
/// is finished by definition, so a watchdog can never wait on a task that has already left.
pub(crate) fn request_finished(task_id: &str) -> bool {
    let slot = lock(&IN_FLIGHT);
    match slot.as_ref() {
        None => true,
        Some(request) => {
            !request.task_ids.iter().any(|id| id == task_id) || request.done.load(Ordering::Acquire)
        }
    }
}

/// Runs one `infer` request on the resident process. Returns `false` when the resident path could
/// not be used and the caller must fall back to the one-shot worker; nothing is registered in that
/// case.
pub(crate) fn try_spawn(
    app: &AppHandle,
    state: &AppState,
    task_id: String,
    payload: Value,
    operation_id: String,
    slot: ResidentSlot,
) -> bool {
    let task_ids = vec![task_id.clone()];
    // The one-shot path rejects a duplicate id before spawning; do the same, and never interleave
    // two requests on one stdin.
    if task_registered(state, &task_ids) || in_flight_active() {
        return false;
    }
    // The same two leases a one-shot worker holds for its whole life. Held per request: while the
    // process sits idle between files it must not block a runtime or plugin update, which is also
    // why those commands retire it explicitly. A refusal here (RUNTIME_BUSY) falls through to the
    // one-shot path, which reports the same error to the caller.
    let application_access = match acquire_application_operation() {
        Ok(access) => access,
        Err(_) => return false,
    };
    let runtime_access = match acquire_runtime_access(&RUNTIME_ACCESS, INFER_COMMAND) {
        Ok(access) => access,
        Err(_) => return false,
    };
    let cancel_path = match cancel_request_path(app, &operation_id) {
        Ok(path) => path,
        Err(_) => return false,
    };
    let mut payload = payload;
    // Inference workers poll a request file between chunks; naming it up front lets a cancel
    // reach the running file without killing GPU work that is still in flight.
    if attach_cancel_request(&mut payload, &cancel_path).is_err() {
        return false;
    }
    let mut request = Request {
        generation: 0,
        request_id: operation_id.clone(),
        task_id: task_id.clone(),
        task_ids: task_ids.clone(),
        operation_id,
        cancel_path: cancel_path.clone(),
        done: Arc::new(AtomicBool::new(false)),
        iteration_complete: Arc::new(AtomicBool::new(false)),
        terminal: Arc::new(Mutex::new(HashSet::new())),
        code: Arc::new(Mutex::new(None)),
        exit: Arc::new(Mutex::new(None)),
        deferred: Arc::new(Mutex::new(None)),
    };
    let (wake_sender, wake_receiver) = mpsc::channel();
    let child;
    {
        let mut active = lock(&ACTIVE);
        let resident = match resident_for(&mut active, app, state, slot) {
            Ok(resident) => resident,
            Err(error) => {
                session_log::append(
                    app,
                    "DEBUG",
                    "worker.resident.unavailable",
                    vec![("reason", error.to_string())],
                );
                return false;
            }
        };
        request.generation = resident.generation;
        if !register(state, &task_ids, &resident.child, &cancel_path) {
            return false;
        }
        *lock(&IN_FLIGHT) = Some(request.clone());
        *lock(&WAKE) = Some(wake_sender);
        // Registered before the write, so the first event of this request already has a home.
        if let Err(error) = write_request(&mut resident.stdin, &request.request_id, &payload) {
            // A closed pipe means the process is already gone; the reader thread reports the exit
            // and the task still receives its terminal error.
            session_log::append(
                app,
                "DEBUG",
                "worker.resident.write_failed",
                vec![("reason", error.to_string())],
            );
        }
        resident.last_used = Instant::now();
        child = Arc::clone(&resident.child);
    }
    let started_at = Instant::now();
    let cleanup_app = app.clone();
    std::thread::spawn(move || {
        loop {
            if request.iteration_complete.load(Ordering::Acquire) {
                break;
            }
            match wake_receiver.recv_timeout(Duration::from_millis(500)) {
                Ok(()) | Err(RecvTimeoutError::Disconnected) => {
                    if request.iteration_complete.load(Ordering::Acquire) {
                        break;
                    }
                }
                Err(RecvTimeoutError::Timeout) => {
                    // Safety net: a reader thread that never signals must not hold the leases.
                    if process_exited(&child) {
                        break;
                    }
                }
            }
        }
        finish_request(&cleanup_app, &request, &child, started_at);
        // Released only after the task is fully unregistered, exactly like the one-shot path.
        drop(runtime_access);
        drop(application_access);
    });
    true
}

/// Returns the resident process that matches `slot`, starting one when nothing reusable is parked.
fn resident_for<'a>(
    active: &'a mut Option<Resident>,
    app: &AppHandle,
    state: &AppState,
    slot: ResidentSlot,
) -> AppResult<&'a mut Resident> {
    let reusable = active.as_ref().is_some_and(|resident| {
        resident.identity == slot.identity
            && resident.last_used.elapsed() < IDLE_TIMEOUT
            && !process_exited(&resident.child)
    });
    if !reusable {
        if let Some(previous) = active.take() {
            // A parked process with another identity (runtime switch, model root change) or an
            // expired one is retired before the next file starts.
            stop_resident(previous);
        }
        let generation = GENERATION.fetch_add(1, Ordering::AcqRel) + 1;
        *active = Some(start(app, slot, generation)?);
    }
    let resident = active.as_mut().expect("resident is present");
    // While idle the process parks under a sentinel key; this request registers the real task ids.
    if let Ok(mut tasks) = state.tasks.lock() {
        tasks.remove(IDLE_REGISTRY_KEY);
    }
    Ok(resident)
}

fn start(app: &AppHandle, slot: ResidentSlot, generation: u64) -> AppResult<Resident> {
    let mut command = slot.command;
    command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    session_log::append(
        app,
        "DEBUG",
        "worker.spawn",
        vec![
            ("command", SERVE_COMMAND.to_string()),
            ("resident", "true".to_string()),
        ],
    );
    let mut child = command
        .spawn()
        .map_err(|error| AppError::Worker(format!("unable to start the resident inference worker: {error}")))?;
    let pid = child.id();
    let (Some(stdin), Some(stdout), Some(stderr)) =
        (child.stdin.take(), child.stdout.take(), child.stderr.take())
    else {
        kill_process_tree(pid);
        let _ = child.kill();
        let _ = child.wait();
        return Err(AppError::Worker(
            "missing resident inference worker pipes".into(),
        ));
    };
    let shared: SharedChild = Arc::new(Mutex::new(child));
    let stopping = Arc::new(AtomicBool::new(false));
    spawn_stderr_reader(app.clone(), stderr);
    spawn_stdout_reader(
        app.clone(),
        stdout,
        Arc::clone(&shared),
        generation,
        Arc::clone(&stopping),
    );
    start_idle_reaper(app.clone());
    Ok(Resident {
        generation,
        child: shared,
        stdin,
        pid,
        identity: slot.identity,
        last_used: Instant::now(),
        stopping,
    })
}

fn stop_resident(resident: Resident) {
    resident.stopping.store(true, Ordering::Release);
    // End the tree first: the reader thread may be blocked in wait() holding the child lock, and
    // only returns once the process is gone.
    kill_process_tree(resident.pid);
    if let Ok(mut child) = resident.child.try_lock() {
        let _ = child.kill();
        let _ = child.wait();
    }
    // Dropping the resident closes the stdin pipe as well.
}

fn spawn_stderr_reader(app: AppHandle, stderr: ChildStderr) {
    std::thread::spawn(move || {
        read_lossy_lines(stderr, |line| {
            if forward_python_terminal_log(&app, &line) {
                return;
            }
            emit_batch_stderr(&app, &current_task_ids(), line);
        });
    });
}

fn spawn_stdout_reader(
    app: AppHandle,
    stdout: ChildStdout,
    child: SharedChild,
    generation: u64,
    stopping: Arc<AtomicBool>,
) {
    std::thread::spawn(move || {
        read_lossy_lines(stdout, |line| handle_line(&app, &line, generation));
        handle_process_exit(&app, generation, &child, &stopping);
    });
}

fn handle_line(app: &AppHandle, line: &str, generation: u64) {
    if line.trim().is_empty() {
        return;
    }
    let mut envelope = match serde_json::from_str::<WorkerEnvelope>(line) {
        Ok(envelope) => envelope,
        Err(error) => {
            if is_rocm_offload_arch_diagnostic(line) {
                // The ROCm SDK launcher writes these diagnostics to stdout while a model loads.
                emit_batch_stderr(app, &current_task_ids(), line.to_string());
            } else {
                let request = current_request(generation);
                let task_id = request.as_ref().map(|request| request.task_id.clone());
                let operation_id = request
                    .as_ref()
                    .map(|request| request.operation_id.clone())
                    .unwrap_or_default();
                log_worker_parse_error(
                    app,
                    INFER_COMMAND,
                    task_id.as_deref(),
                    &operation_id,
                    &error,
                    line,
                );
            }
            return;
        }
    };
    let Some(request) = current_request(generation) else {
        // Output that arrives while the process is idle belongs to no task: it stays in the
        // session log and never reaches the UI.
        log_worker_event_with_scope(app, INFER_COMMAND, &mut envelope, None, None);
        return;
    };
    if !addresses_request(&envelope, &request) {
        // A late event of the previous request, or a protocol frame for another id.
        log_worker_event_with_scope(
            app,
            INFER_COMMAND,
            &mut envelope,
            Some(&request.operation_id),
            Some(&request.task_id),
        );
        return;
    }
    if envelope.event_type == "command_finished" {
        if let Ok(mut code) = request.code.lock() {
            *code = envelope.payload.get("code").and_then(Value::as_i64);
        }
        log_worker_event_with_scope(
            app,
            INFER_COMMAND,
            &mut envelope,
            Some(&request.operation_id),
            Some(&request.task_id),
        );
        // The loop is back at its read position, so the next request may be written now.
        request.iteration_complete.store(true, Ordering::Release);
        request.done.store(true, Ordering::Release);
        signal_request_end();
        return;
    }
    let terminal = is_background_terminal_event(INFER_COMMAND, envelope.event_type.as_str());
    log_worker_event_with_scope(
        app,
        INFER_COMMAND,
        &mut envelope,
        Some(&request.operation_id),
        Some(&request.task_id),
    );
    if terminal && remember_terminal(app, &request, &envelope) {
        // Hand the last terminal event to the cleanup thread: the frontend queues the next file
        // the moment it sees it, and the process must be reusable (and unregistered) by then.
        if let Ok(mut deferred) = request.deferred.lock() {
            if deferred.is_none() {
                *deferred = Some(envelope);
            }
        }
        request.done.store(true, Ordering::Release);
        signal_request_end();
        return;
    }
    let _ = app.emit("pymss://worker-event", &envelope);
}

fn addresses_request(envelope: &WorkerEnvelope, request: &Request) -> bool {
    if envelope.request_id.as_deref() == Some(request.request_id.as_str()) {
        return true;
    }
    if envelope
        .task_id
        .as_deref()
        .is_some_and(|id| request.task_ids.iter().any(|registered| registered == id))
    {
        return true;
    }
    // A protocol-level failure is reported without either id; it belongs to the request in flight.
    envelope.event_type == "error" && envelope.request_id.is_none() && envelope.task_id.is_none()
}

/// Records a terminal event and reports whether every task of the request has one now.
fn remember_terminal(app: &AppHandle, request: &Request, envelope: &WorkerEnvelope) -> bool {
    let mut covered: Vec<String> = Vec::new();
    match envelope.task_id.as_deref() {
        Some(task_id) => {
            if request.task_ids.iter().any(|registered| registered == task_id) {
                covered.push(task_id.to_string());
            }
        }
        // A request-scoped error (no task id) is the terminal state of every task it covers.
        None if envelope.event_type == "error" => covered.extend(request.task_ids.iter().cloned()),
        None => {}
    }
    let mut terminal = match request.terminal.lock() {
        Ok(terminal) => terminal,
        Err(error) => error.into_inner(),
    };
    for task_id in covered {
        terminal.insert(task_id);
    }
    let complete = request
        .task_ids
        .iter()
        .all(|task_id| terminal.contains(task_id));
    drop(terminal);
    if let Some(task_id) = envelope
        .task_id
        .as_deref()
        .filter(|id| request.task_ids.iter().any(|registered| registered == id))
    {
        mark_task_terminal(app, task_id);
    }
    complete
}

fn handle_process_exit(
    app: &AppHandle,
    generation: u64,
    child: &SharedChild,
    stopping: &AtomicBool,
) {
    let status = child.lock().ok().and_then(|mut child| child.wait().ok());
    let request = current_request(generation);
    if let Some(request) = &request {
        let description = describe_exit(status.as_ref());
        if let Ok(mut exit) = request.exit.lock() {
            *exit = Some(description);
        }
        request.iteration_complete.store(true, Ordering::Release);
        request.done.store(true, Ordering::Release);
        signal_request_end();
    }
    let owned = {
        let mut active = lock(&ACTIVE);
        match active.as_ref() {
            Some(resident) if resident.generation == generation => active.take().is_some(),
            _ => false,
        }
    };
    let status_text = status
        .as_ref()
        .map(|status| status.to_string())
        .unwrap_or_else(|| "missing".to_string());
    session_log::append(
        app,
        "INFO",
        "worker.exit",
        vec![
            ("command", INFER_COMMAND.to_string()),
            ("resident", "true".to_string()),
            ("owned", owned.to_string()),
            ("status", status_text.clone()),
        ],
    );
    let cancelled = request
        .as_ref()
        .is_some_and(|request| request.cancel_path.exists())
        || status.as_ref().and_then(ExitStatus::code) == Some(130);
    let unexpected = !stopping.load(Ordering::Acquire) && !cancelled;
    if unexpected && status.as_ref().is_some_and(|status| !status.success()) {
        // Unexpected death: do not hand the next file to another process that may die the same way.
        disable_session();
        session_log::append(
            app,
            "WARN",
            "worker.resident.disabled",
            vec![("status", status_text)],
        );
    }
}

fn describe_exit(status: Option<&ExitStatus>) -> String {
    match status {
        Some(status) => native_worker_failure(status.code())
            .unwrap_or_else(|| format!("resident worker exited with {status}")),
        None => "resident worker exited unexpectedly".to_string(),
    }
}

/// Writes the request line and hands the terminal event to the UI once the task is unregistered.
fn finish_request(app: &AppHandle, request: &Request, child: &SharedChild, started_at: Instant) {
    let state = app.state::<AppState>();
    let exit = lock(&request.exit).clone();
    let code = *lock(&request.code);
    let deferred = lock(&request.deferred).take();
    let mut terminal = lock(&request.terminal).clone();
    // Registration handled everywhere else in Studio treats a cancellation as a terminal state the
    // UI already knows about; drain it here for the exit log and the missing-terminal check.
    let cancelled = take_cancelled_tasks(&state.cancelled_tasks, &request.task_ids);
    let was_cancelled = !cancelled.is_empty();
    terminal.extend(cancelled.iter().cloned());

    // Release the stdin slot before the terminal event, so a queued next file can reuse the
    // process instead of starting a second one.
    {
        let mut slot = lock(&IN_FLIGHT);
        if slot
            .as_ref()
            .is_some_and(|current| current.generation == request.generation)
        {
            *slot = None;
        }
    }
    if let Some(envelope) = deferred {
        let _ = app.emit("pymss://worker-event", &envelope);
    }
    let missing: Vec<String> = request
        .task_ids
        .iter()
        .filter(|task_id| !terminal.contains(*task_id))
        .cloned()
        .collect();
    if !missing.is_empty() {
        let message = exit.clone().unwrap_or_else(|| match code {
            Some(code) if code != 0 => format!("resident worker reported code {code}"),
            _ => "resident worker exited without a result".to_string(),
        });
        emit_task_error_to_all(app, &missing, message);
    }
    release_cancel_request(&state, &request.task_ids, &request.cancel_path);
    if let Ok(mut tasks) = state.tasks.lock() {
        for task_id in &request.task_ids {
            if tasks
                .get(task_id)
                .is_some_and(|registered| Arc::ptr_eq(registered, child))
            {
                tasks.remove(task_id);
            }
        }
    }
    if let Ok(mut resident_tasks) = state.resident_tasks.lock() {
        for task_id in &request.task_ids {
            resident_tasks.remove(task_id);
        }
    }
    if let Ok(mut terminal_tasks) = state.terminal_tasks.lock() {
        for task_id in &request.task_ids {
            terminal_tasks.remove(task_id);
        }
    }
    // The process stays parked only if it is still alive; a dead one already left the slot.
    park(&state, request.generation);
    let status = exit.unwrap_or_else(|| match code {
        Some(code) => format!("code {code}"),
        None => "missing".to_string(),
    });
    session_log::append(
        app,
        "INFO",
        "worker.exit",
        vec![
            ("command", INFER_COMMAND.to_string()),
            ("operationId", request.operation_id.clone()),
            ("taskId", request.task_id.clone()),
            ("resident", "true".to_string()),
            ("cancelled", was_cancelled.to_string()),
            ("status", status),
            (
                "durationMs",
                started_at.elapsed().as_millis().to_string(),
            ),
        ],
    );
}

fn park(state: &AppState, generation: u64) {
    let active = lock(&ACTIVE);
    let Some(resident) = active
        .as_ref()
        .filter(|resident| resident.generation == generation)
    else {
        return;
    };
    // A request that started while this one finished has already registered its own ids; the
    // sentinel would then be mistaken for a linked child of that task by the cancel path.
    if in_flight_active() {
        return;
    }
    if let Ok(mut tasks) = state.tasks.lock() {
        tasks.insert(IDLE_REGISTRY_KEY.to_string(), Arc::clone(&resident.child));
    }
}

fn register(
    state: &AppState,
    task_ids: &[String],
    child: &SharedChild,
    cancel_path: &Path,
) -> bool {
    match state.tasks.lock() {
        Ok(mut tasks) => {
            for task_id in task_ids {
                tasks.insert(task_id.clone(), Arc::clone(child));
            }
        }
        Err(_) => return false,
    }
    if let Ok(mut requests) = state.cancel_requests.lock() {
        for task_id in task_ids {
            requests.insert(task_id.clone(), cancel_path.to_path_buf());
        }
    }
    if let Ok(mut resident_tasks) = state.resident_tasks.lock() {
        for task_id in task_ids {
            resident_tasks.insert(task_id.clone());
        }
    }
    true
}

fn task_registered(state: &AppState, task_ids: &[String]) -> bool {
    state
        .tasks
        .lock()
        .map(|tasks| task_ids.iter().any(|task_id| tasks.contains_key(task_id)))
        .unwrap_or(true)
}

fn current_request(generation: u64) -> Option<Request> {
    lock(&IN_FLIGHT)
        .as_ref()
        .filter(|request| request.generation == generation)
        .cloned()
}

fn current_task_ids() -> Vec<String> {
    lock(&IN_FLIGHT)
        .as_ref()
        .map(|request| request.task_ids.clone())
        .unwrap_or_default()
}

fn signal_request_end() {
    // The sender stays armed: a request signals twice (last terminal event, then
    // `command_finished`) and the cleanup thread must wake for the second one as well.
    if let Some(sender) = lock(&WAKE).as_ref() {
        let _ = sender.send(());
    }
}

fn process_exited(child: &SharedChild) -> bool {
    match child.try_lock() {
        Ok(mut child) => child
            .try_wait()
            .map(|status| status.is_some())
            .unwrap_or(true),
        // The reader thread holds the child while it reaps the process; it is on its way out.
        Err(_) => false,
    }
}

fn request_line(request_id: &str, payload: &Value) -> String {
    serde_json::json!({
        "requestId": request_id,
        "command": INFER_COMMAND,
        "payload": payload,
    })
    .to_string()
}

fn write_request(stdin: &mut ChildStdin, request_id: &str, payload: &Value) -> std::io::Result<()> {
    // One line per request: the resident loop reads exactly one JSON object per line.
    stdin.write_all(request_line(request_id, payload).as_bytes())?;
    stdin.write_all(b"\n")?;
    stdin.flush()
}

/// Retires a parked process that has been idle past [`IDLE_TIMEOUT`]. Started once per process;
/// it never touches a request that is in flight.
fn start_idle_reaper(app: AppHandle) {
    REAPER.get_or_init(move || {
        std::thread::spawn(move || loop {
            std::thread::sleep(REAP_INTERVAL);
            if in_flight_active() {
                continue;
            }
            let expired = lock(&ACTIVE)
                .as_ref()
                .is_some_and(|resident| resident.last_used.elapsed() >= IDLE_TIMEOUT);
            if expired {
                shutdown();
                session_log::append(
                    &app,
                    "DEBUG",
                    "worker.resident.idle_retired",
                    vec![],
                );
            }
        });
    });
}

#[cfg(test)]
mod tests {
    use super::{device_signature, identity_from_command, is_resident_request, request_line, warm_disabled};
    use serde_json::json;
    use std::process::Command;

    #[test]
    fn only_single_file_infer_requests_use_the_resident_process() {
        assert!(is_resident_request("infer", &json!({})));
        assert!(is_resident_request("infer", &json!({"input": "a.wav"})));
        // The batch form carries its own per-file lifecycle.
        assert!(!is_resident_request("infer", &json!({"tasks": []})));
        assert!(!is_resident_request("infer", &json!({"tasks": [{"taskId": "a"}]})));
        for command in ["infer_workflow", "lyrics", "audio_tools", "install_runtime"] {
            assert!(!is_resident_request(command, &json!({})), "{command}");
        }
        assert!(!is_resident_request("infer", &json!([])));
    }

    #[test]
    fn the_opt_out_switch_only_reads_zero_like_values() {
        assert!(!warm_disabled(None));
        assert!(!warm_disabled(Some("")));
        assert!(!warm_disabled(Some("1")));
        for value in ["0", " false ", "OFF", "No", "FALSE"] {
            assert!(warm_disabled(Some(value)), "{value}");
        }
    }

    #[test]
    fn identity_covers_interpreter_worker_runtime_model_root_and_device() {
        let build = |overlay: &str, devices: &str| {
            let mut command = Command::new("python");
            command
                .arg("worker.py")
                .arg("serve")
                .env("PYTHONPATH", overlay)
                .env("PYMSS_MODEL_DIR", "models");
            identity_from_command(&command, devices)
        };
        assert_eq!(build("one", "cuda|[0]"), build("one", "cuda|[0]"));
        // A different runtime overlay loads different modules.
        assert_ne!(build("one", "cuda|[0]"), build("two", "cuda|[0]"));
        // A different device selection places the model differently.
        assert_ne!(build("one", "cuda|[0]"), build("one", "cpu|"));
        let zero: Command = Command::new("python");
        assert_ne!(identity_from_command(&zero, ""), build("one", ""));
        let mut same_as_zero = Command::new("python");
        same_as_zero.env("PYTHONPATH", "").env("PYMSS_MODEL_DIR", "");
        assert_eq!(identity_from_command(&zero, ""), identity_from_command(&same_as_zero, ""));
    }

    #[test]
    fn device_signature_separates_device_names_and_ids() {
        assert_eq!(device_signature(&json!({})), "auto|");
        assert_ne!(device_signature(&json!({"device": "cuda"})), device_signature(&json!({})));
        assert_ne!(
            device_signature(&json!({"device": "cuda", "deviceIds": [0]})),
            device_signature(&json!({"device": "cuda", "deviceIds": [1]}))
        );
        assert_eq!(
            device_signature(&json!({"device": "cuda", "deviceIds": null})),
            device_signature(&json!({"device": "cuda"}))
        );
    }

    #[test]
    fn a_request_is_exactly_one_line_of_json() {
        let line = request_line("op-1", &json!({"input": "a\nb.wav", "note": "line\r\nbreak"}));
        assert!(!line.contains('\n'));
        assert!(!line.contains('\r'));
        let parsed: serde_json::Value = serde_json::from_str(&line).unwrap();
        assert_eq!(parsed["requestId"], "op-1");
        assert_eq!(parsed["command"], "infer");
        assert_eq!(parsed["payload"]["input"], "a\nb.wav");
    }
}
