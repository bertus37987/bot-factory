# Headless Native Desktop Computer Use & Rust/Tauri v2 Shell Architecture

## 1. Headless Native Desktop Computer Use (`agent-desktop`)

Bot Factory integrates native desktop testing and interaction through `apps/daemon/src/desktop/agentDesktopAdapter.ts`, targeting [vercel-labs/agent-desktop](https://github.com/vercel-labs/agent-desktop) across macOS and Windows.

### Isolation Model (No Heavy VM Overhead)

- **macOS (`macos_axuielement`):** Interacts with native app accessibility trees via `AXUIElement` headlessly without hijacking mouse or keyboard focus. Requires the operator to grant macOS Accessibility permission in System Settings.
- **Windows (`windows_uia`):** Interacts with native Windows applications through UI Automation (`UIA`) without requiring a hypervisor VM. Note that Windows session isolation still applies: elevated (`UAC`) windows or locked desktop sessions cannot be driven by an unprivileged user process.
- **Subprocess Isolation:** `AgentDesktopAdapter` discovers `agent-desktop` via `Bun.which("agent-desktop")` and spawns it directly with `Bun.spawn` (no shell interpolation), an allowlisted minimal environment (provider API keys and `BOT_FACTORY_TOKEN` are never passed), an 8-second execution timeout, 256 KB stdout/stderr caps, and `SecretScrubber` redaction on every response and audit entry.

### Fail-Closed Operator Consent

- Desktop Computer Use defaults to **disabled (`enabled: false`)** on every daemon startup.
- Calling `GET /api/desktop/snapshot` or `POST /api/desktop/action` without explicit consent returns `403 desktop_computer_use_consent_required`.
- Operators toggle consent explicitly in **Studio Settings -> Desktop & Tauri** (`POST /api/desktop/consent`) and can revoke it at any time.
- Actions are restricted to an explicit headless semantic allowlist matching the real `agent-desktop` v2 CLI (never passing `--headed`): `snapshot` (`-i --compact --max-depth 6`, recursively normalizing `ref_id` nodes into `actionableRefs`), `list_windows`, `click` (qualified `@<snapshot_id>:eN` ref), `type` (qualified `@ref` + max 1000 chars, no NUL bytes), and `press` (strict key combo regex + required `targetApp` since headless key press requires `--app`).
- When `agent-desktop` is not installed on `PATH`, status and snapshots honestly report `installed: false` / `simulated_unavailable`, and live actions return `503 agent_desktop_not_installed`. When installed inside a non-interactive Windows session where `EnumWindows` is restricted or stdout is not a valid `ok: true` envelope, snapshots honestly report `session_unavailable` with the structured `agent-desktop` diagnostic message.

### Low-FPS Desktop Surveillance Tile

- `GET /api/desktop/snapshot` returns both the typed OS accessibility tree (`DesktopAccessibilityNode`) and a 1-FPS Surveillance Grid SVG frame (`surveillanceFrameDataUrl`) suitable for rendering inside the Mini-Browser Surveillance Grid or Settings diagnostic view with minimal CPU/RAM overhead.

## 2. Typed Local Daemon Boundary & Rust/Tauri v2 Migration Path

The Bot Factory daemon exposes a strict loopback JSON-RPC / WebSocket + authenticated REST boundary on `127.0.0.1`. `apps/desktop/src-tauri/` provides the Tauri v2 native desktop shell scaffold:

1. **Stage 1 (Current — Tauri v2 Shell + Supervised TS Daemon):** `apps/desktop/src-tauri/src/main.rs` manages the native dark window (`#0B0D12`, macOS Overlay titlebar), enforces loopback-only CSP in `tauri.conf.json`, supervises the local daemon process, exposes typed IPC commands (`daemon_status`, `daemon_url`, `stop_daemon`), and terminates the managed daemon cleanly on exit.
2. **Stage 2 (Hot-Path Rust Porting):** Move CPU-heavy worktree diffing, SQLite FTS indexing, and multi-tile surveillance frame throttling into Rust commands/crates behind the identical loopback contract.
3. **Stage 3 (Native Multi-Webview Mini-Browser):** Upgrade in-app browser tabs and UI Variant Picker panes to native Tauri v2 multi-webview surfaces while retaining full parity with the web Studio client.
