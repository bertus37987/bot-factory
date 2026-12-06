#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use serde::Serialize;
use std::env;
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::sync::Mutex;
use tauri::{Manager, RunEvent, State};

const DEFAULT_DAEMON_PORT: u16 = 4310;
const DEFAULT_DAEMON_URL: &str = "http://127.0.0.1:4310";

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

/// Strictly validates `http://<loopback-host>:<port>` with zero userinfo (`@`),
/// path, query, fragment, or whitespace so crafted URLs like
/// `http://127.0.0.1:9@evil.example` are rejected.
fn is_loopback_url(candidate: &str) -> bool {
    let Some(rest) = candidate.strip_prefix("http://") else {
        return false;
    };
    if rest.is_empty()
        || rest.contains('@')
        || rest.contains('/')
        || rest.contains('?')
        || rest.contains('#')
        || rest.chars().any(char::is_whitespace)
    {
        return false;
    }

    let (host, port_str) = if let Some(after_v6) = rest.strip_prefix("[::1]:") {
        ("[::1]", after_v6)
    } else if let Some((h, p)) = rest.split_once(':') {
        (h, p)
    } else {
        return false;
    };

    if !matches!(host, "127.0.0.1" | "localhost" | "[::1]") {
        return false;
    }

    matches!(port_str.parse::<u16>(), Ok(port) if port > 0)
}

fn resolve_daemon_url() -> String {
    match env::var("BOT_FACTORY_DAEMON_URL") {
        Ok(val) if is_loopback_url(val.trim()) => val.trim().to_string(),
        _ => DEFAULT_DAEMON_URL.to_string(),
    }
}

fn resolve_repo_root() -> Option<PathBuf> {
    let cwd = env::current_dir().ok()?;
    for candidate in [cwd.clone(), cwd.join(".."), cwd.join("../..")] {
        if candidate.join("apps/daemon/src/index.ts").is_file() {
            return Some(candidate);
        }
    }
    None
}

fn spawn_local_daemon() -> Option<Child> {
    if env::var("BOT_FACTORY_EXTERNAL_DAEMON").ok().as_deref() == Some("1") {
        return None;
    }

    let repo_root = resolve_repo_root()?;
    let mut cmd = Command::new("bun");
    cmd.current_dir(repo_root)
        .args(["apps/daemon/src/index.ts"])
        .env("BOT_FACTORY_PORT", DEFAULT_DAEMON_PORT.to_string())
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
