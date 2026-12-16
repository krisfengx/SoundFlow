//! System notifications for finished task batches.
//!
//! Windows only. A WinRT toast needs an AppUserModelID that Windows associates with the app, so
//! the identifier from `tauri.conf.json` is registered under the current user's classes. That
//! keeps development and portable builds working without an installer shortcut, and
//! `installer/soundflow.iss` writes the same key for installed builds.
//!
//! The toast itself is raised through PowerShell/WinRT: pulling in a COM or WinRT binding only for
//! two lines of text would add a dependency that has to be maintained for every Tauri upgrade.
//! Text never reaches the command line — it travels in environment variables, and the XML is built
//! from `CreateTextNode`, so no escaping is required.

use crate::error::{AppError, AppResult};
use std::process::{Command, Stdio};
#[cfg(windows)]
use std::os::windows::process::CommandExt;
use tauri::AppHandle;

/// Toast text is clamped so a pathological error message cannot produce a wall of text.
const TITLE_MAX_CHARS: usize = 120;
const BODY_MAX_CHARS: usize = 240;

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x08000000;

/// Reads the two toast strings and the app identity inside the script.
#[cfg(windows)]
const TOAST_SCRIPT: &str = r#"
$ErrorActionPreference = 'Stop'
[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType=WindowsRuntime] > $null
[Windows.Data.Xml.Dom.XmlDocument, Windows.Data.Xml.Dom.XmlDocument, ContentType=WindowsRuntime] > $null
$xml = New-Object Windows.Data.Xml.Dom.XmlDocument
$xml.LoadXml('<toast><visual><binding template="ToastGeneric"><text></text><text></text></binding></visual></toast>')
$nodes = $xml.GetElementsByTagName('text')
$nodes.Item(0).AppendChild($xml.CreateTextNode($env:SOUNDFLOW_TOAST_TITLE)) > $null
$nodes.Item(1).AppendChild($xml.CreateTextNode($env:SOUNDFLOW_TOAST_BODY)) > $null
$toast = New-Object Windows.UI.Notifications.ToastNotification $xml
[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($env:SOUNDFLOW_TOAST_APP_ID).Show($toast)
"#;

/// Whether this build can raise system notifications at all.
pub(crate) fn supported() -> bool {
    cfg!(windows)
}

/// Collapses control characters and clamps the length of one toast line.
///
/// Newlines become spaces: the toast template renders a single paragraph per text node, and an
/// error message copied from a traceback is a single message, not a document.
pub(crate) fn toast_text(value: &str, max_chars: usize) -> String {
    let mut out = String::new();
    for ch in value.chars() {
        if ch == '\u{0}' {
            continue;
        }
        let mapped = if ch.is_control() { ' ' } else { ch };
        if out.chars().count() >= max_chars {
            break;
        }
        out.push(mapped);
    }
    let trimmed = out.split_whitespace().collect::<Vec<_>>().join(" ");
    if value.trim().is_empty() {
        return String::new();
    }
    if trimmed.is_empty() {
        // A line made only of control characters still needs something to show.
        return "?".into();
    }
    trimmed
}

/// Environment variables handed to the toast script, in a stable order for the tests.
pub(crate) fn toast_environment(app_id: &str, title: &str, body: &str) -> [(&'static str, String); 3] {
    [
        ("SOUNDFLOW_TOAST_APP_ID", app_id.trim().to_string()),
        ("SOUNDFLOW_TOAST_TITLE", toast_text(title, TITLE_MAX_CHARS)),
        ("SOUNDFLOW_TOAST_BODY", toast_text(body, BODY_MAX_CHARS)),
    ]
}

#[tauri::command]
pub async fn task_notification_supported() -> bool {
    supported()
}

#[tauri::command]
pub async fn notify_task_result(app: AppHandle, title: String, body: String) -> AppResult<bool> {
    if !supported() {
        return Ok(false);
    }
    let app_id = app.config().identifier.clone();
    if app_id.trim().is_empty() {
        return Ok(false);
    }
    let env = toast_environment(&app_id, &title, &body);
    if env[2].1.trim().is_empty() {
        // A toast with no text is not informative; the caller still has its in-app reminder.
        return Ok(false);
    }
    let display = app.package_info().name.clone();
    tauri::async_runtime::spawn_blocking(move || raise_toast(&app_id, &display, env))
        .await
        .map_err(|error| AppError::Worker(format!("toast task failed: {error}")))?
}

#[cfg(windows)]
fn raise_toast(app_id: &str, display_name: &str, env: [(&'static str, String); 3]) -> AppResult<bool> {
    let app_user_model_id = format!("Software\\Classes\\AppUserModelId\\{app_id}");
    // `reg.exe` keeps this dependency-free; a failure here is logged and the toast is still tried,
    // because a shortcut registered by the installer carries the same identity.
    let registered = Command::new("reg")
        .args([
            "add",
            &format!("HKCU\\{app_user_model_id}"),
            "/v",
            "DisplayName",
            "/t",
            "REG_SZ",
            "/d",
            display_name,
            "/f",
        ])
        .creation_flags(CREATE_NO_WINDOW)
        .output();
    if let Ok(output) = &registered {
        if !output.status.success() {
            eprintln!(
                "soundflow: app identity registration failed: {}",
                String::from_utf8_lossy(&output.stderr).trim()
            );
        }
    }

    let mut command = Command::new("powershell.exe");
    command
        .args(["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-Command", TOAST_SCRIPT])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::piped())
        .creation_flags(CREATE_NO_WINDOW);
    for (key, value) in env {
        command.env(key, value);
    }
    let output = match command.output() {
        Ok(output) => output,
        Err(error) => {
            eprintln!("soundflow: toast could not be started: {error}");
            return Ok(false);
        }
    };
    if output.status.success() {
        return Ok(true);
    }
    let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
    if !stderr.is_empty() {
        // WinRT failures (notifications disabled, identity not registered) are expected on some
        // machines; they must not surface as a task error.
        eprintln!("soundflow: toast failed: {stderr}");
    }
    Ok(false)
}

#[cfg(not(windows))]
fn raise_toast(_app_id: &str, _display_name: &str, _env: [(&'static str, String); 3]) -> AppResult<bool> {
    Ok(false)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn toast_text_collapses_control_characters_and_blank_lines() {
        assert_eq!(toast_text("a\nb\r\nc", 40), "a b c");
        assert_eq!(toast_text("  padded  ", 40), "padded");
        assert_eq!(toast_text("\u{7}bell", 40), "bell");
        assert_eq!(toast_text("", 40), "");
        assert_eq!(toast_text("   \n ", 40), "");
    }

    #[test]
    fn toast_text_clamps_by_characters_not_bytes() {
        let text = toast_text("分离完成分离完成分离完成", 4);
        assert_eq!(text.chars().count(), 4);
        assert_eq!(text, "分离完成");
    }

    #[test]
    fn toast_environment_carries_the_identity_and_clamped_text() {
        let env = toast_environment(" studio.soundflow.desktop ", "完成", "3 个任务完成");
        assert_eq!(env[0].0, "SOUNDFLOW_TOAST_APP_ID");
        assert_eq!(env[0].1, "studio.soundflow.desktop");
        assert_eq!(env[1].1, "完成");
        assert_eq!(env[2].1, "3 个任务完成");
    }

    #[cfg(windows)]
    #[test]
    fn the_script_reads_text_from_the_environment_only() {
        // Regression guard: text must never be interpolated into PowerShell source.
        assert!(TOAST_SCRIPT.contains("$env:SOUNDFLOW_TOAST_TITLE"));
        assert!(!TOAST_SCRIPT.contains("{}"));
    }
}
