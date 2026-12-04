//! 163MusicLyrics integration.
//!
//! The lyrics workspace ships the upstream avalonia app unmodified, so every
//! feature and every pixel matches upstream by construction. This module only
//! answers "where is it", keeps its per-user data inside the app data root, and
//! seeds the handful of settings that should follow SoundFlow.

use crate::error::{AppError, AppResult};
use crate::storage;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Child, Command};
use std::sync::Mutex;
use tauri::{AppHandle, Manager};

/// Upstream folder name inside `vendor/` (dev) or the bundled resources.
const APP_DIR: &str = "163MusicLyrics";
const APP_EXE: &str = "MusicLyricApp.exe";
/// The module ships with the Windows packages only.
const PAYLOAD_RID: &str = "win-x64";
const SETTINGS_FILE: &str = "MusicLyricAppSetting.json";

static RUNNING: Mutex<Option<Child>> = Mutex::new(None);

#[derive(Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct LyricsAppStatus {
    /// The bundled executable was found and is a file.
    available: bool,
    /// The process we spawned is still alive.
    running: bool,
    pid: Option<u32>,
    exe_path: Option<String>,
    exe_source: String,
    /// Version resource of the bundled executable, e.g. `8.1.0`.
    ///
    /// Read from the payload itself instead of a checked-in constant so replacing
    /// `vendor/163MusicLyrics/` with a newer upstream build stays truthful.
    version: Option<String>,
    data_dir: String,
    settings_path: String,
    /// Bytes of the executable, used by the page to show the payload size.
    size_bytes: u64,
}

#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct LyricsAppLaunchRequest {
    /// `zh-CN` / `en` from SoundFlow; mapped to the upstream language tag.
    locale: Option<String>,
    /// `light` / `dark` / `system`.
    theme_mode: Option<String>,
    /// Folder the upstream app should preselect when saving lyrics.
    output_dir: Option<String>,
    /// Rewrite the save folder even when the user already picked one.
    sync_output_dir: Option<bool>,
}

/// Candidate locations in lookup order.
///
/// Bases cover the shapes we ship on Windows plus the dev checkout:
/// - `resource` — NSIS installs (`_up_/vendor/...` after bundling)
/// - `resource/resources` — bundles that nest a `resources/` folder
/// - `exe_dir` — portable packages with sibling folders (`python/`, `vendor/`)
/// - `repo` — dev checkouts (`<repo>/vendor/163MusicLyrics`)
///
/// Under each base the payload may sit in `vendor/163MusicLyrics/<rid>` (current),
/// or flat in `163MusicLyrics` (layout used before per-runtime payloads).
fn exe_candidates_in(
    resource: Option<&Path>,
    exe_dir: &Path,
    repo: &Path,
    rid: &str,
) -> Vec<(PathBuf, &'static str)> {
    let mut bases: Vec<(PathBuf, &'static str)> = Vec::new();
    if let Some(resource) = resource {
        bases.push((resource.to_path_buf(), "bundled"));
        bases.push((resource.join("resources"), "bundled"));
        bases.push((resource.join("_up_").join("vendor"), "bundled"));
    }
    bases.push((exe_dir.join("vendor"), "portable"));
    bases.push((exe_dir.to_path_buf(), "portable"));
    bases.push((repo.join("vendor"), "dev"));

    let mut candidates = Vec::new();
    for (base, source) in bases {
        candidates.push((base.join(APP_DIR).join(rid).join(APP_EXE), source));
        candidates.push((base.join(APP_DIR).join(APP_EXE), source));
    }
    candidates
}

fn repo_root() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .parent()
        .map(Path::to_path_buf)
        .unwrap_or_default()
}

fn exe_candidates(app: &AppHandle) -> Vec<(PathBuf, &'static str)> {
    let resource = app.path().resource_dir().ok();
    let exe_dir = std::env::current_exe()
        .ok()
        .and_then(|path| path.parent().map(Path::to_path_buf))
        .unwrap_or_default();
    exe_candidates_in(resource.as_deref(), &exe_dir, &repo_root(), PAYLOAD_RID)
}

fn resolve_exe(app: &AppHandle) -> Option<(PathBuf, &'static str)> {
    exe_candidates(app)
        .into_iter()
        .find(|(path, _)| path.is_file())
}

fn data_dir(app: &AppHandle) -> AppResult<PathBuf> {
    let root = storage::data_root_dir(app)?;
    let dir = root.join("lyrics-app");
    if !dir.is_dir() {
        fs::create_dir_all(&dir)
            .map_err(|error| AppError::Worker(format!("创建歌词数据目录失败: {error}")))?;
    }
    Ok(dir)
}

fn upstream_language(locale: Option<&str>) -> &'static str {
    match locale.unwrap_or_default() {
        value if value.to_ascii_lowercase().starts_with("zh") => "zh-CN",
        _ => "en-US",
    }
}

fn upstream_theme(theme_mode: Option<&str>) -> u8 {
    match theme_mode.unwrap_or("system") {
        "light" => 1,
        "dark" => 2,
        _ => 0,
    }
}

/// Merge the SoundFlow-side values into the upstream settings file.
///
/// The upstream app owns the schema; unknown keys written by newer versions are
/// preserved, and only fields we deliberately follow are touched.
fn seed_settings(path: &Path, request: &LyricsAppLaunchRequest, cache_dir: &Path) -> AppResult<()> {
    let mut root: Value = if path.is_file() {
        let text = fs::read_to_string(path)
            .map_err(|error| AppError::Worker(format!("读取歌词设置失败: {error}")))?;
        serde_json::from_str(text.trim_start_matches('\u{feff}')).unwrap_or_else(|_| json!({}))
    } else {
        json!({})
    };
    if !root.is_object() {
        root = json!({});
    }
    let object = root.as_object_mut().expect("object checked above");

    let config = object
        .entry("Config".to_string())
        .or_insert_with(|| json!({}));
    if let Some(config) = config.as_object_mut() {
        config.insert("Language".into(), json!(upstream_language(request.locale.as_deref())));
        config.insert("ThemeMode".into(), json!(upstream_theme(request.theme_mode.as_deref())));
        // The host owns updates; upstream's own check hits api.github.com and shows a
        // modal error when that endpoint is rate limited.
        config.insert("AutoCheckUpdate".into(), json!(false));
        let cache = config
            .get("SearchCacheFolderPath")
            .and_then(Value::as_str)
            .unwrap_or_default();
        if cache.trim().is_empty() {
            config.insert(
                "SearchCacheFolderPath".into(),
                json!(cache_dir.to_string_lossy()),
            );
        }
        let wants_sync = request.sync_output_dir.unwrap_or(true);
        let current = config
            .get("LastSaveFolderPath")
            .and_then(Value::as_str)
            .unwrap_or_default()
            .trim()
            .to_string();
        if let Some(output) = request.output_dir.as_deref().map(str::trim).filter(|value| !value.is_empty()) {
            if wants_sync || current.is_empty() {
                config.insert("LastSaveFolderPath".into(), json!(output));
            }
        }
    }
    object
        .entry("Param".to_string())
        .or_insert_with(|| json!({}));

    let body = serde_json::to_vec(&root)
        .map_err(|error| AppError::Worker(format!("序列化歌词设置失败: {error}")))?;
    fs::write(path, body).map_err(|error| AppError::Worker(format!("写入歌词设置失败: {error}")))
}

fn status_payload(app: &AppHandle, exe: Option<(PathBuf, &'static str)>) -> AppResult<LyricsAppStatus> {
    let data = data_dir(app)?;
    let settings_path = data.join(SETTINGS_FILE);
    let size_bytes = exe
        .as_ref()
        .and_then(|(path, _)| fs::metadata(path).ok())
        .map(|meta| meta.len())
        .unwrap_or(0);
    let version = exe.as_ref().and_then(|(path, _)| exe_version(path));
    Ok(LyricsAppStatus {
        available: exe.is_some(),
        running: is_running(),
        pid: current_pid(),
        exe_path: exe.as_ref().map(|(path, _)| path.to_string_lossy().to_string()),
        exe_source: exe
            .as_ref()
            .map(|(_, source)| (*source).to_string())
            .unwrap_or_else(|| "missing".to_string()),
        version,
        data_dir: data.to_string_lossy().to_string(),
        settings_path: settings_path.to_string_lossy().to_string(),
        size_bytes,
    })
}

/// `major.minor.patch` from the payload's version resource, if it carries one.
///
/// The page used to hard-code the upstream version, which silently went stale the
/// moment the payload was updated. Reading the executable keeps the fact next to
/// the artifact it describes, including after a manual `vendor/163MusicLyrics` swap.
#[cfg(windows)]
fn exe_version(path: &Path) -> Option<String> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::{
        GetFileVersionInfoSizeW, GetFileVersionInfoW, VerQueryValueW,
    };

    let wide: Vec<u16> = path.as_os_str().encode_wide().chain(std::iter::once(0)).collect();
    let mut handle = 0u32;
    // SAFETY: `wide` is NUL-terminated and outlives the call.
    let size = unsafe { GetFileVersionInfoSizeW(wide.as_ptr(), &mut handle) };
    if size == 0 {
        return None;
    }
    let mut block = vec![0u8; size as usize];
    // SAFETY: `block` has exactly the size the previous call reported.
    let loaded = unsafe { GetFileVersionInfoW(wide.as_ptr(), 0, size, block.as_mut_ptr().cast()) };
    if loaded == 0 {
        return None;
    }
    let mut fixed: *mut core::ffi::c_void = std::ptr::null_mut();
    let mut fixed_len = 0u32;
    let root = [b'\\' as u16, 0];
    // SAFETY: both buffers are valid for the duration of the call.
    let queried =
        unsafe { VerQueryValueW(block.as_ptr().cast(), root.as_ptr(), &mut fixed, &mut fixed_len) };
    // VS_FIXEDFILEINFO is 13 DWORDs; a shorter block cannot hold a version.
    if queried == 0 || fixed.is_null() || fixed_len < 52 {
        return None;
    }
    // SAFETY: the API reported at least 52 readable bytes at `fixed`.
    let fields = unsafe { std::slice::from_raw_parts(fixed as *const u32, 13) };
    if fields[0] != 0xFEEF_04BD {
        return None;
    }
    let major = fields[2] >> 16;
    let minor = fields[2] & 0xFFFF;
    let patch = fields[3] >> 16;
    Some(format!("{major}.{minor}.{patch}"))
}

#[cfg(not(windows))]
fn exe_version(_path: &Path) -> Option<String> {
    None
}

#[cfg(all(windows, test))]
mod version_tests {
    use super::exe_version;

    /// Guards the `VS_FIXEDFILEINFO` offsets against the payload we actually ship.
    #[test]
    fn reads_version_resource_of_bundled_payload() {
        let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../vendor/163MusicLyrics/win-x64/MusicLyricApp.exe");
        if !path.is_file() {
            return;
        }
        let version = exe_version(&path).expect("payload carries a version resource");
        let parts: Vec<&str> = version.split('.').collect();
        assert_eq!(parts.len(), 3, "expected major.minor.patch, got {version}");
        assert!(parts.iter().all(|part| part.parse::<u32>().is_ok()), "got {version}");
        assert!(parts[0].parse::<u32>().unwrap() >= 8, "got {version}");
    }
}

fn is_running() -> bool {
    let mut guard = RUNNING.lock().expect("lyrics process lock");
    match guard.as_mut() {
        Some(child) => !matches!(child.try_wait(), Ok(Some(_))),
        None => false,
    }
}

fn current_pid() -> Option<u32> {
    RUNNING.lock().expect("lyrics process lock").as_ref().map(Child::id)
}

#[tauri::command]
pub fn lyrics_app_status(app: AppHandle) -> AppResult<LyricsAppStatus> {
    let exe = resolve_exe(&app);
    status_payload(&app, exe)
}

#[tauri::command]
pub fn lyrics_app_launch(
    app: AppHandle,
    request: Option<LyricsAppLaunchRequest>,
) -> AppResult<LyricsAppStatus> {
    let request = request.unwrap_or_default();
    let exe = resolve_exe(&app).ok_or_else(|| {
        AppError::Worker(
            "未找到 163MusicLyrics 程序（vendor/163MusicLyrics/MusicLyricApp.exe）".to_string(),
        )
    })?;
    let data = data_dir(&app)?;
    let settings_path = data.join(SETTINGS_FILE);
    seed_settings(&settings_path, &request, &data.join("cache"))?;

    if is_running() {
        if let Some(pid) = current_pid() {
            focus_process_window(pid);
        }
        return status_payload(&app, Some(exe));
    }

    let mut command = Command::new(&exe.0);
    command
        .current_dir(exe.0.parent().unwrap_or(Path::new(".")))
        .env("MUSICLYRICAPP_DATA_DIR", &data);
    let child = command
        .spawn()
        .map_err(|error| AppError::Worker(format!("启动 163MusicLyrics 失败: {error}")))?;
    *RUNNING.lock().expect("lyrics process lock") = Some(child);
    status_payload(&app, Some(exe))
}

#[tauri::command]
pub fn lyrics_app_close(app: AppHandle) -> AppResult<LyricsAppStatus> {
    let pid = current_pid();
    if let Some(pid) = pid {
        close_process_window(pid);
        std::thread::sleep(std::time::Duration::from_millis(400));
        if !is_running() {
            *RUNNING.lock().expect("lyrics process lock") = None;
        }
    }
    let exe = resolve_exe(&app);
    status_payload(&app, exe)
}

#[cfg(windows)]
mod win {
    use windows_sys::Win32::Foundation::{HWND, LPARAM};
    use windows_sys::Win32::UI::WindowsAndMessaging::{
        EnumWindows, GetWindowThreadProcessId, IsWindowVisible, PostMessageW, SetForegroundWindow,
        ShowWindow, SW_RESTORE, WM_CLOSE,
    };

    struct Search {
        pid: u32,
        found: HWND,
    }

    unsafe extern "system" fn visit(window: HWND, param: LPARAM) -> i32 {
        let search = &mut *(param as *mut Search);
        let mut pid = 0u32;
        GetWindowThreadProcessId(window, &mut pid);
        if pid == search.pid && IsWindowVisible(window) != 0 {
            // The app owns a single top-level window, so the first visible one wins.
            search.found = window;
            return 0;
        }
        1
    }

    fn find(pid: u32) -> Option<HWND> {
        let mut search = Search { pid, found: std::ptr::null_mut() };
        unsafe {
            EnumWindows(Some(visit), &mut search as *mut Search as LPARAM);
        }
        (!search.found.is_null()).then_some(search.found)
    }

    pub fn focus(pid: u32) {
        if let Some(window) = find(pid) {
            unsafe {
                ShowWindow(window, SW_RESTORE);
                SetForegroundWindow(window);
            }
        }
    }

    pub fn close(pid: u32) {
        if let Some(window) = find(pid) {
            unsafe {
                PostMessageW(window, WM_CLOSE, 0, 0);
            }
        }
    }
}

#[cfg(windows)]
fn focus_process_window(pid: u32) {
    win::focus(pid);
}

#[cfg(windows)]
fn close_process_window(pid: u32) {
    win::close(pid);
}

#[cfg(not(windows))]
fn focus_process_window(_pid: u32) {}

#[cfg(not(windows))]
fn close_process_window(_pid: u32) {}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;

    fn request(locale: &str, theme: &str, output: &str, sync: bool) -> LyricsAppLaunchRequest {
        LyricsAppLaunchRequest {
            locale: Some(locale.to_string()),
            theme_mode: Some(theme.to_string()),
            output_dir: Some(output.to_string()),
            sync_output_dir: Some(sync),
        }
    }

    #[test]
    fn creates_settings_when_missing() {
        let dir = std::env::temp_dir().join(format!("lyrics-seed-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join(SETTINGS_FILE);
        seed_settings(&path, &request("zh-CN", "dark", "D:/out", true), &dir.join("cache")).unwrap();

        let value: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        assert_eq!(value["Config"]["Language"], "zh-CN");
        assert_eq!(value["Config"]["ThemeMode"], 2);
        assert_eq!(value["Config"]["AutoCheckUpdate"], false);
        assert_eq!(value["Config"]["LastSaveFolderPath"], "D:/out");
        assert_eq!(
            value["Config"]["SearchCacheFolderPath"].as_str().unwrap(),
            dir.join("cache").to_string_lossy()
        );
        assert!(value["Param"].is_object());
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn keeps_existing_save_folder_without_sync_and_preserves_unknown_keys() {
        let dir = std::env::temp_dir().join(format!("lyrics-seed-keep-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join(SETTINGS_FILE);
        fs::write(
            &path,
            r#"{"Config":{"LastSaveFolderPath":"E:/mine","SearchCacheFolderPath":"E:/cache","FutureKey":7},"Param":{"Encoding":1},"Extra":{"x":1}}"#,
        )
        .unwrap();

        seed_settings(&path, &request("en", "light", "D:/out", false), &dir.join("cache")).unwrap();

        let value: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        assert_eq!(value["Config"]["LastSaveFolderPath"], "E:/mine");
        assert_eq!(value["Config"]["SearchCacheFolderPath"], "E:/cache");
        assert_eq!(value["Config"]["FutureKey"], 7);
        assert_eq!(value["Param"]["Encoding"], 1);
        assert_eq!(value["Extra"]["x"], 1);
        assert_eq!(value["Config"]["Language"], "en-US");
        assert_eq!(value["Config"]["ThemeMode"], 1);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn sync_overrides_existing_save_folder() {
        let dir = std::env::temp_dir().join(format!("lyrics-seed-sync-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let path = dir.join(SETTINGS_FILE);
        fs::write(&path, r#"{"Config":{"LastSaveFolderPath":"E:/mine"}}"#).unwrap();

        seed_settings(&path, &request("zh-CN", "system", "D:/out", true), &dir.join("cache")).unwrap();

        let value: Value = serde_json::from_slice(&fs::read(&path).unwrap()).unwrap();
        assert_eq!(value["Config"]["LastSaveFolderPath"], "D:/out");
        assert_eq!(value["Config"]["ThemeMode"], 0);
        let _ = fs::remove_dir_all(&dir);
    }
}

#[cfg(test)]
mod layout_tests {
    use super::*;

    fn touch(path: &Path) {
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, b"x").unwrap();
    }

    #[test]
    fn finds_payload_in_bundled_resources_layout() {
        let root = std::env::temp_dir().join(format!("lyrics-layout-a-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let resource = root.join("resource");
        touch(&resource.join("resources").join(APP_DIR).join("win-x64").join(APP_EXE));
        let found = exe_candidates_in(Some(&resource), &root.join("exe"), &root.join("repo"), "win-x64")
            .into_iter()
            .find(|(path, _)| path.is_file())
            .map(|(path, source)| (path, source));
        assert!(found.is_some());
        assert_eq!(found.unwrap().1, "bundled");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn finds_payload_in_up_vendor_layout() {
        let root = std::env::temp_dir().join(format!("lyrics-layout-b-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let resource = root.join("resource");
        touch(&resource.join("_up_").join("vendor").join(APP_DIR).join("win-x64").join(APP_EXE));
        let found = exe_candidates_in(Some(&resource), &root.join("exe"), &root.join("repo"), "win-x64")
            .into_iter()
            .find(|(path, _)| path.is_file())
            .expect("payload should resolve");
        assert_eq!(found.1, "bundled");
        assert!(found.0.to_string_lossy().contains("_up_"));
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn finds_payload_in_portable_package_layout() {
        let root = std::env::temp_dir().join(format!("lyrics-layout-d-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let resource = root.join("resource");
        let exe_dir = root.join("stage");
        touch(&exe_dir.join("vendor").join(APP_DIR).join("win-x64").join(APP_EXE));
        let found = exe_candidates_in(Some(&resource), &exe_dir, &root.join("repo"), "win-x64")
            .into_iter()
            .find(|(path, _)| path.is_file())
            .expect("portable payload should resolve");
        assert_eq!(found.1, "portable");
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn falls_back_to_dev_vendor_and_reports_missing() {
        let root = std::env::temp_dir().join(format!("lyrics-layout-c-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        let repo = root.join("repo");
        let resource = root.join("resource");
        fs::create_dir_all(&resource).unwrap();
        assert!(exe_candidates_in(Some(&resource), &root.join("exe"), &repo, "win-x64")
            .into_iter()
            .find(|(path, _)| path.is_file())
            .is_none());

        touch(&repo.join("vendor").join(APP_DIR).join("win-x64").join(APP_EXE));
        let found = exe_candidates_in(Some(&resource), &root.join("exe"), &repo, "win-x64")
            .into_iter()
            .find(|(path, _)| path.is_file())
            .expect("dev payload should resolve");
        assert_eq!(found.1, "dev");
        let _ = fs::remove_dir_all(&root);
    }
}
