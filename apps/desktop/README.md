# Bot Factory Studio — Rust / Tauri v2 Desktop Shell (Stage-1 Scaffold)

This crate scaffolds the Tauri v2 native desktop shell for macOS and Windows supervising the local loopback JSON-RPC / WebSocket daemon (`127.0.0.1:4310`).

## Prerequisites

- Rust toolchain (`rustup`, `cargo >= 1.77`)
- Tauri v2 CLI (`cargo install tauri-cli --version "^2"`)
- Bun (`>= 1.2`) and built web bundle (`bun run build:web`)

## Development

```bash
# Option A: let Tauri spawn the local daemon automatically on 127.0.0.1:4310
bun run --cwd apps/desktop tauri:dev

# Option B: attach to an already-running local loopback daemon
BOT_FACTORY_EXTERNAL_DAEMON=1 BOT_FACTORY_DAEMON_URL=http://127.0.0.1:4310 bun run --cwd apps/desktop tauri:dev
```

## Security & Lifecycle Notes

- **Strict Loopback URL Parsing:** `is_loopback_url` validates `http://<loopback-host>:<port>` strictly (rejecting `@` userinfo, paths, queries, fragments, and invalid ports) and falls back to `http://127.0.0.1:4310`. The Tauri CSP restricts `default-src`, `connect-src`, and `frame-src` to `'self'` and loopback origins.
- **Graceful Daemon Shutdown:** `RunEvent::Exit` and `RunEvent::ExitRequested` terminate and reap the managed daemon child process on clean app exit.
- **Stage-1 Scaffold Scope:** Bundling (`bundle.active: false`), app icons, compiled sidecar binaries, and Tauri-origin API proxying for packaged builds are tracked for Stage 2 in [docs/architecture/desktop-use-and-tauri.md](../../docs/architecture/desktop-use-and-tauri.md).
