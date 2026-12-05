//! Intentio Terminal.

pub mod pty;
mod settings;
pub mod ssh;
mod tabs;

use std::sync::Arc;

use tauri::{AppHandle, Manager, State};
use tauri_plugin_window_state::{AppHandleExt, StateFlags};

/// Milliseconds since the epoch.
pub fn now_millis() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub struct AppState {
    sessions: Arc<pty::Sessions>,
}

#[tauri::command]
fn spawn_shell(
    app: AppHandle,
    state: State<'_, AppState>,
    id: String,
    cwd: Option<String>,
    rows: u16,
    cols: u16,
) -> Result<pty::Spawned, String> {
    pty::spawn(app, state.sessions.clone(), id, cwd, rows, cols)
}

#[tauri::command]
fn write_shell(state: State<'_, AppState>, id: String, data: String) -> Result<(), String> {
    pty::write(&state.sessions, &id, &data)
}

#[tauri::command]
fn resize_shell(state: State<'_, AppState>, id: String, rows: u16, cols: u16) -> Result<(), String> {
    pty::resize(&state.sessions, &id, rows, cols)
}

#[tauri::command]
fn close_shell(state: State<'_, AppState>, id: String) {
    pty::close(&state.sessions, &id);
}

/// What every tab is doing: at a prompt, running something, or running
/// something that has gone quiet.
#[tauri::command]
fn tab_activity(state: State<'_, AppState>) -> Vec<pty::TabActivity> {
    let activity = pty::activity(&state.sessions);
    // Also put it where the MCP server can see it. The app is the only thing
    // that knows this - it comes from reading our own ptys - so an agent
    // asking which session is stuck has nowhere else to look.
    if let Some(home) = std::env::var_os("HOME") {
        let path = std::path::PathBuf::from(home).join(".intentio").join("terminal-activity.json");
        if let Some(dir) = path.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        if let Ok(json) = serde_json::to_string_pretty(&serde_json::json!({
            "at": now_millis(),
            "tabs": activity,
        })) {
            let _ = std::fs::write(path, json);
        }
    }
    activity
}

/// Where a tab is working now, for its caption and for restoring it.
#[tauri::command]
fn shell_cwd(state: State<'_, AppState>, id: String) -> Option<String> {
    pty::working_directory(&state.sessions, &id)
}

/// A short caption for a directory.
#[tauri::command]
fn directory_label(cwd: String) -> String {
    tabs::label_for(&cwd)
}

/// What a tab is running, or nothing when it is sitting at a prompt.
#[tauri::command]
fn foreground_command(state: State<'_, AppState>, id: String) -> Option<String> {
    pty::foreground_command(&state.sessions, &id)
}

/// Whether sessions can be kept running, which needs tmux on the machine.
#[tauri::command]
fn tmux_available() -> Option<String> {
    settings::tmux_path()
}

/// Put an image from the clipboard on disk, and say where.
///
/// A terminal carries bytes, so an image pasted into one has to become a path
/// before anything can be done with it - which is also exactly what a program
/// running in the tab wants: Claude Code reads an image by being given
/// somewhere to find it, the same as it does for a file dropped on the window.
///
/// Written beside the rest of this machine's state rather than into a system
/// temporary directory, because the program reading it may do so minutes
/// later and a temporary directory is not a promise anybody keeps. Old ones
/// are cleared out here: a week is long enough to go back to a screenshot and
/// short enough that the folder is not an archive nobody asked for.
#[tauri::command]
fn save_clipboard_image(data: String, extension: String) -> Result<String, String> {
    use base64::Engine;
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(data.as_bytes())
        .map_err(|err| format!("the clipboard image did not arrive whole: {err}"))?;
    if bytes.is_empty() {
        return Err("there was no image on the clipboard".into());
    }

    let home = std::env::var_os("HOME").ok_or("no home directory")?;
    let dir = std::path::PathBuf::from(home).join(".intentio").join("clipboard");
    std::fs::create_dir_all(&dir).map_err(|err| err.to_string())?;
    sweep(&dir);

    // Only the extensions an image actually arrives as, so a crafted type
    // cannot name the file something else entirely.
    let extension = match extension.trim().to_ascii_lowercase().as_str() {
        "jpg" | "jpeg" => "jpg",
        "gif" => "gif",
        "webp" => "webp",
        "tiff" | "tif" => "tiff",
        _ => "png",
    };
    let path = dir.join(format!("paste-{}.{extension}", now_millis()));
    std::fs::write(&path, bytes).map_err(|err| err.to_string())?;
    Ok(path.to_string_lossy().to_string())
}

/// Throw away pasted images older than a week.
fn sweep(dir: &std::path::Path) {
    const A_WEEK: u64 = 7 * 24 * 60 * 60;
    let Ok(entries) = std::fs::read_dir(dir) else { return };
    for entry in entries.flatten() {
        let old = entry
            .metadata()
            .and_then(|meta| meta.modified())
            .ok()
            .and_then(|at| at.elapsed().ok())
            .is_some_and(|since| since.as_secs() > A_WEEK);
        if old {
            let _ = std::fs::remove_file(entry.path());
        }
    }
}

/// Write what the frontend knows about itself, for diagnosing a rendering
/// problem that cannot be screenshotted from here.
///
/// A file rather than a console line: the console of a packaged app is not
/// somewhere anybody can look, and "it says something in devtools" is not a
/// report somebody should have to relay.
#[tauri::command]
fn record_diagnostics(report: serde_json::Value) {
    let Some(home) = std::env::var_os("HOME") else { return };
    let dir = std::path::PathBuf::from(home).join(".intentio");
    let _ = std::fs::create_dir_all(&dir);

    // The latest report on its own, for reading by eye.
    let _ = std::fs::write(
        dir.join("terminal-diagnostics.json"),
        serde_json::to_string_pretty(&report).unwrap_or_default(),
    );

    // And a line appended to a log, because the interesting reports are the
    // ones that something else overwrote: a lost GPU context is followed by a
    // resize a second later, and the record of the loss was the one that
    // mattered. One JSON object per line, newest last.
    use std::io::Write as _;
    if let Ok(mut file) = std::fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(dir.join("terminal-diagnostics.log"))
    {
        let stamped = serde_json::json!({
            "at": std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_secs())
                .unwrap_or_default(),
            "report": report,
        });
        let _ = writeln!(file, "{}", serde_json::to_string(&stamped).unwrap_or_default());
    }
}

#[tauri::command]
fn terminal_settings() -> settings::Settings {
    settings::read()
}

#[tauri::command]
fn set_terminal_settings(next: settings::Settings) -> Result<(), String> {
    settings::write(&next).map_err(|err| err.to_string())
}

/// Shells on this machine, plus the one currently in use.
#[tauri::command]
fn shells() -> Vec<String> {
    let mut found = settings::available_shells();
    let current = pty::default_shell();
    if !found.contains(&current) {
        found.insert(0, current);
    }
    found
}

/// Hosts from the ssh config and known_hosts, for the picker.
#[tauri::command]
fn ssh_hosts() -> Vec<ssh::Host> {
    ssh::hosts()
}

#[tauri::command]
fn saved_session() -> tabs::Session {
    tabs::read()
}

#[tauri::command]
fn save_session(session: tabs::Session) -> Result<(), String> {
    tabs::write(&session).map_err(|err| err.to_string())
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        // Size, position and whether it was maximised, restored next time.
        //
        // The plugin rather than a few lines of our own, because the part that
        // is easy to get wrong is not saving the numbers: it is a window that
        // was on a second monitor which is no longer there, and would come back
        // somewhere nobody can reach it.
        .plugin(tauri_plugin_window_state::Builder::default().build())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_opener::init())
        .manage(AppState { sessions: Arc::new(pty::Sessions::default()) })
        .invoke_handler(tauri::generate_handler![
            spawn_shell,
            write_shell,
            resize_shell,
            close_shell,
            shell_cwd,
            tab_activity,
            directory_label,
            foreground_command,
            tmux_available,
            save_clipboard_image,
            record_diagnostics,
            terminal_settings,
            set_terminal_settings,
            shells,
            ssh_hosts,
            saved_session,
            save_session,
        ])
        .setup(|app| {
            // Save the geometry as it changes, not only on a clean exit.
            //
            // The plugin writes on shutdown, which covers quitting properly and
            // nothing else: a crash, a force quit, or a machine going down
            // takes the layout with it. Writing on move and resize costs a few
            // hundred bytes now and again and means the window comes back where
            // it was however the app ended.
            let handle = app.handle().clone();
            if let Some(window) = app.get_webview_window("main") {
                window.on_window_event(move |event| {
                    if matches!(
                        event,
                        tauri::WindowEvent::Moved(_) | tauri::WindowEvent::Resized(_)
                    ) {
                        let _ = handle.save_window_state(StateFlags::all());
                    }
                });
            }
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
