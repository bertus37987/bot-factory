#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

use std::env;
use std::fs;
use std::path::PathBuf;
use tauri::{Manager, Url, WebviewUrl, WebviewWindowBuilder};

const DEFAULT_PORT: u16 = 4310;

fn home_dir() -> Option<PathBuf> {
    env::var_os("USERPROFILE")
        .or_else(|| env::var_os("HOME"))
        .map(PathBuf::from)
}

fn expand_home(raw: &str) -> PathBuf {
    let trimmed = raw.trim();
    if trimmed == "~" {
        return home_dir().unwrap_or_else(|| PathBuf::from("."));
    }
    if let Some(rest) = trimmed.strip_prefix("~/").or_else(|| trimmed.strip_prefix("~\\")) {
        if let Some(home) = home_dir() {
            return home.join(rest);
        }
    }
    PathBuf::from(trimmed)
}

fn resolve_bot_factory_root() -> PathBuf {
    if let Ok(root) = env::var("BOT_FACTORY_ROOT") {
        if !root.trim().is_empty() {
            return expand_home(&root);
        }
    }
    home_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join("bot-factory")
}

fn resolve_daemon_port(system_dir: &PathBuf) -> u16 {
    if let Ok(raw_port) = env::var("BOT_FACTORY_PORT") {
        if let Ok(port) = raw_port.trim().parse::<u16>() {
            if port > 0 {
                return port;
            }
        }
    }

    let config_path = system_dir.join("config.json");
    if let Ok(raw_config) = fs::read_to_string(config_path) {
        if let Ok(parsed) = serde_json::from_str::<serde_json::Value>(&raw_config) {
            if let Some(port_u64) = parsed
                .get("hub")
                .and_then(|hub| hub.get("port"))
                .and_then(|v| v.as_u64())
            {
                if let Ok(port) = u16::try_from(port_u64) {
                    if port > 0 {
                        return port;
                    }
                }
            }
        }
    }

    DEFAULT_PORT
}

fn resolve_daemon_token(system_dir: &PathBuf) -> Option<String> {
    if let Ok(token) = env::var("BOT_FACTORY_TOKEN") {
        let trimmed = token.trim().to_string();
        if !trimmed.is_empty() {
            return Some(trimmed);
        }
    }

    let token_path = system_dir.join(".daemon-token");
    fs::read_to_string(token_path)
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
}

fn percent_encode_query_value(input: &str) -> String {
    let mut out = String::with_capacity(input.len());
    for byte in input.bytes() {
        let is_unreserved = byte.is_ascii_alphanumeric()
            || matches!(byte, b'-' | b'_' | b'.' | b'~');
        if is_unreserved {
            out.push(byte as char);
        } else {
            out.push_str(&format!("%{:02X}", byte));
        }
    }
    out
}

fn resolve_studio_url() -> Url {
    let root_dir = resolve_bot_factory_root();
    let system_dir = root_dir.join("system");
    let port = resolve_daemon_port(&system_dir);
    let token = resolve_daemon_token(&system_dir);

    let url_str = match token {
        Some(tok) => format!(
            "http://127.0.0.1:{}/?token={}",
            port,
            percent_encode_query_value(&tok)
        ),
        None => format!("http://127.0.0.1:{}/", port),
    };

    Url::parse(&url_str)
        .unwrap_or_else(|_| Url::parse("http://127.0.0.1:4310/").expect("valid fallback URL"))
}

fn main() {
    let target_url = resolve_studio_url();

    tauri::Builder::default()
        .setup(move |app| {
            if let Some(main_window) = app.get_webview_window("main") {
                main_window.navigate(target_url.clone())?;
                let _ = main_window.set_focus();
            } else {
                WebviewWindowBuilder::new(
                    app,
                    "main",
                    WebviewUrl::External(target_url.clone()),
                )
                .title("Bot-Factory Studio")
                .inner_size(1440.0, 900.0)
                .min_inner_size(1024.0, 640.0)
                .resizable(true)
                .build()?;
            }
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("error while running Bot-Factory Studio");
}
