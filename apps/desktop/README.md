# Bot Factory Studio — Rust / Tauri v2 Desktop Shell

This crate packages the Bot Factory Studio web UI (`apps/web/dist`) inside a native macOS and Windows Tauri v2 shell while supervising the local loopback JSON-RPC / WebSocket daemon (`127.0.0.1`).

## Prerequisites

- Rust toolchain (`rustup`, `cargo >= 1.77`)
- Tauri v2 CLI (`cargo install tauri-cli --version "^2"`)
- Bun (`>= 1.2`) and built web bundle (`bun run build:web`)

## Development

```bash
# Option A: let Tauri spawn the local daemon automatically
bun run --cwd apps/desktop tauri:dev

# Option B: attach to an already-running local loopback daemon
BOT_FACTORY_EXTERNAL_DAEMON=1 BOT_FACTORY_DAEMON_URL=http://127.0.0.1:43111 bun run --cwd apps/desktop tauri:dev
```

## Security & Lifecycle Guarantees

- **Loopback-Only Boundary:** `resolve_daemon_url` rejects non-loopback URLs and falls back to `http://127.0.0.1:43111`. The Tauri CSP restricts `connect-src`, `default-src`, and `frame-src` to `'self'` and loopback origins.
- **No Orphan Daemon Processes:** `RunEvent::Exit` and `RunEvent::ExitRequested` terminate and reap the managed daemon child process before exiting.
- **Incremental Rust Migration Path:** See [docs/architecture/desktop-use-and-tauri.md](../../docs/architecture/desktop-use-and-tauri.md).
