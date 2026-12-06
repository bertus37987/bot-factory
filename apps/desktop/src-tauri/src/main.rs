#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use serde::Serialize;
use std::env;
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use tauri::{Manager, RunEvent, State};

const DEFAULT_DAEMON_URL: &str = "http://127.0.0.1:43111";

struct DaemonState {
    url: String,
    child: Mutex<Option<Child>>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct DaemonStatus {
    url: String,
    managed: bool,
    running: bool,
    pid: Option<u32>,
    platform: &'static str,
}

fn is_loopback_url(candidate: &str) -> bool {
    candidate.starts_with("http://127.0.0.1:")
        || candidate.starts_with("http://localhost:")
        || candidate.starts_with("http://[::1]:")
}

fn resolve_daemon_url() -> String {
    match env::var("BOT_FACTORY_DAEMON_URL") {
        Ok(val) if is_loopback_url(val.trim()) => val.trim().to_string(),
        _ => DEFAULT_DAEMON_URL.to_string(),
    }
}

fn spawn_local_daemon() -> Option<Child> {
    if env::var("BOT_FACTORY_EXTERNAL_DAEMON").ok().as_deref() == Some("1") {
        return None;
    }

    let mut cmd = Command::new("bun");
    cmd.args(["apps/daemon/src/index.ts"])
        .env("BOT_FACTORY_HOST", "127.0.0.1")
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());

    cmd.spawn().ok()
}

fn terminate_child(state: &DaemonState) {
    if let Ok(mut guard) = state.child.lock() {
        if let Some(mut child) = guard.take() {
            let _ = child.kill();
            let _ = child.wait();
        }
    }
}

#[tauri::command]
fn daemon_status(state: State<'_, DaemonState>) -> DaemonStatus {
    let mut running = false;
    let mut pid = None;
    let mut managed = false;

    if let Ok(mut guard) = state.child.lock() {
        if let Some(child) = guard.as_mut() {
            managed = true;
            match child.try_wait() {
                Ok(None) => {
                    running = true;
                    pid = Some(child.id());
                }
                _ => {
                    running = false;
                }
            }
        }
    }

    DaemonStatus {
        url: state.url.clone(),
        managed,
        running,
        pid,
        platform: std::env::consts::OS,
    }
}

#[tauri::command]
fn daemon_url(state: State<'_, DaemonState>) -> String {
    state.url.clone()
}

#[tauri::command]
fn stop_daemon(state: State<'_, DaemonState>) -> bool {
    terminate_child(&state);
    true
}

fn main() {
    let url = resolve_daemon_url();
    let child = spawn_local_daemon();

    let app = tauri::Builder::default()
        .manage(DaemonState {
            url,
            child: Mutex::new(child),
        })
        .invoke_handler(tauri::generate_handler![
            daemon_status,
            daemon_url,
            stop_daemon
        ])
        .build(tauri::generate_context!())
        .expect("failed to build Bot Factory Studio Tauri shell");

    app.run(|app_handle, event| {
        if matches!(event, RunEvent::Exit | RunEvent::ExitRequested { .. }) {
            if let Some(state) = app_handle.try_state::<DaemonState>() {
                terminate_child(&state);
            }
        }
    });
}
