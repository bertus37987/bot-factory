# Feature: Desktop Computer Use, Browser-Use Bridge, Boundary Tracer & DB Resilience

## User-Visible Contract
1. `bf_desktop_snapshot` and `bf_desktop_action` (both HTTP and MCP bridge) fail closed with `desktop_computer_use_consent_required` until explicit operator consent is granted.
2. `GET /api/browser/runtime-status` detects local `browser-use` venv / CLI and Chrome CDP availability; all autonomous browser probes scrub secrets from URLs and errors on every exit path.
3. Git merge, Terminal CLI, Desktop, and Browser boundaries all emit scrubbed `BoundaryTraceRecord` events to the Boundary Tracer.
4. SQLite `StateDatabase` rotates `VACUUM INTO` backups, quarantines canonical corruption while letting FTS5-only corruption detach and rebuild without losing canonical writes.

## Verification Checks
1. Run `bun test tests/p14_desktop_use_and_tauri_shell.test.ts tests/p13_codemode_tracing_teams.test.ts tests/db_backup_integrity.test.ts tests/fts_corruption_recovery.test.ts tests/v25_runtime_depth_gaps.test.ts`.
