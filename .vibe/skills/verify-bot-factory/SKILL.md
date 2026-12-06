---
name: verify-bot-factory
description: End-to-end live behavior verification for Bot Factory v2.5 Studio (isolated loopback daemon, doctor healthcheck, real headless Chromium feature driving, surviving evidence artifacts, and guaranteed zero-orphan cleanup).
---

# Verify Bot Factory v2.5

Use this skill whenever a change touches Bot Factory daemon APIs, WebSocket streams, SQLite persistence, orchestration, or the React Studio UI. Never declare UI or runtime behavior working from unit tests alone; drive the built app in a real browser against an isolated daemon instance and inspect surviving evidence.

## Prerequisites
- Bun `>= 1.2` (`bun --version`)
- Built web assets in `apps/web/dist/index.html` (`bun run build:web`)
- Python 3 with Playwright Chromium (`python -c "import playwright.sync_api"`)

## 1. Launch (Isolated Ephemeral Daemon)
Always launch an isolated daemon backed by a fresh temp data root (`rootDir`) on an ephemeral loopback port (`port: 0`). Never point verification at a live user workspace (`~/.bot-factory`).

```powershell
bun .vibe/skills/verify-bot-factory/scripts/verify_harness.ts launch --state "$env:TEMP\bf-verify-state.json"
```

The command writes a JSON state record (`pid`, `port`, `url`, `token`, `rootDir`, `logPath`) and exits `0` only after `GET /api/health` returns `{ ok: true }`.

## 2. Doctor (Pre-Flight Healthcheck)
Run `doctor` before driving any UI flow. It verifies the state file, daemon PID liveness, `/api/health`, `/api/system/profile` (`firstRun` flag), `/api/browser/runtime-status`, built `apps/web/dist/index.html`, and Python Playwright Chromium readiness.

```powershell
bun .vibe/skills/verify-bot-factory/scripts/verify_harness.ts doctor --state "$env:TEMP\bf-verify-state.json"
```

If `doctor` exits non-zero, fix the reported check before continuing.

## 3. Drive (Real Browser Feature Flows)
Drive the built Studio in headless Chromium against the running daemon. Store evidence in an `--evidence` directory **outside** `rootDir` so screenshots and run logs survive teardown.

Supported built-in scenarios:
- `onboarding`: Authenticates via cookie redirect (`/?token=...` -> `/`), clicks `[data-testid="first-run-setup-btn"]`, verifies the 3-step Guided First-Run Onboarding Wizard modal (Hardware -> Provider Keys -> Merge Authority) completes and closes cleanly, toggles theme (`vanta` <-> `light`), opens the In-App Mini-Browser, and confirms zero `pageerror` / console errors.
- `theme-and-browser`: Captures Studio before/after screenshots across theme toggle (`vanta` <-> `light`) and In-App Mini-Browser drawer visibility with zero runtime errors.
- `smoke`: Runs the full `onboarding` + theme toggle + Mini-Browser visibility flow in one pass.

```powershell
bun .vibe/skills/verify-bot-factory/scripts/verify_harness.ts drive --state "$env:TEMP\bf-verify-state.json" --feature onboarding --evidence "$env:TEMP\bf-verify-evidence"
```

## 4. Evidence (Durable Proof Outside Temp Root)
Every `drive` run writes:
- `<evidence>/<feature>-before.png` and `<evidence>/<feature>-after.png`
- `<evidence>/<feature>-report.json` (URL scrubbed of daemon token, console errors, page errors, DOM assertions, timings)

Inspect the saved PNGs and report JSON after teardown to confirm visual layout and zero runtime exceptions.

## 5. Cleanup (Zero-Orphan Teardown)
Always run `cleanup` in a `finally` block (even on drive failure). It terminates the daemon process tree (`taskkill /F /T` on Windows, `SIGTERM` -> `SIGKILL` on POSIX), confirms the PID is dead, deletes `rootDir` and the state JSON, and leaves `--evidence` untouched.

```powershell
bun .vibe/skills/verify-bot-factory/scripts/verify_harness.ts cleanup --state "$env:TEMP\bf-verify-state.json" --evidence "$env:TEMP\bf-verify-evidence"
```

## 6. Feature Verification Playbooks
See `features/README.md` for the complete index of feature verification scripts and acceptance criteria:
- `features/main-chat-and-onboarding.md`
- `features/decision-ledger-and-conflicts.md`
- `features/mini-browser-and-variants.md`
- `features/codemode-and-teams.md`
- `features/desktop-and-governance.md`
