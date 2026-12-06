# PROGRAM — Spec Conformance Delivery State

**Mission:** implement 100% of the Bot Factory v2.5 product spec plus the operator's dark-glass UI
direction, in small triple-checked steps. Rules live in [`../AGENTS.md`](../AGENTS.md) §0.

**This file is the resume point.** It is updated whenever a phase boundary is crossed. Any turn may
end here without leaving `main` broken.

---

## How to pause and resume

**Pause.** Finish the current PR or abandon it (do not merge half a concern). Ensure `git status` is
clean on a pushed branch. Update the Status table below. No other state is needed — every phase is
independently restartable.

**Resume.** Read this file, then `AGENTS.md` §0, then re-run the gate:

```bash
bun run typecheck && bun run lint && BOT_FACTORY_SKIP_PLAYWRIGHT=1 bun test tests
```

Gate must be green before starting new work. If it is not, that is the first task.

**Never** carry an uncommitted working tree across a pause.

---

## Ground truth at programme start

Measured 2026-12-05 on `main` @ `1e2a7f3`, clean tree, idle machine:

| Check | Result |
|---|---|
| `bun run typecheck` | exit 0 |
| `bun run lint` | exit 0, **422 warnings / 0 errors** (advisory only; formatter+assist disabled) |
| `bun test tests` | **53 pass, 1 skip, 0 fail**, 26 s |
| `bun run build:web` | exit 0 |

Load caveat: the suite goes red under machine load because **no test file sets a timeout**
(0 `setDefaultTimeout` across 10 files). That is a real defect, not a flake.

Conformance baseline from the two audit waves (see `bot-factory-audit/`): 9.6% of spec requirements
implemented as written, 39.8% absent, 19.2% divergent. Effort to spec-complete ≈ 186 person-days.

---

## Status

Legend: `DONE` shipped and merged · `PR` open · `WIP` in flight · `NEXT` queued · `BLOCKED` needs an
operator decision · `—` not started.

| Phase | Scope | Status | Evidence / PR |
|---|---|---|---|
| **P0** | Trust gate: agents cannot certify their own task status | `PR` | #5 |
| **P1** | Trust gate: suite reliable under load (`setDefaultTimeout` in 10 test files) | `NEXT` | — |
| **P2** | Verifier hardening: last-match line-anchored VERDICT, fenced untrusted evidence, sanitised check PATH, force `needs_human` on same-family review | `NEXT` | — |
| **P3** | Five P0 defects: master token to Main Agent; NTFS `::$DATA` and 8.3 denylist bypasses; FTS corruption quarantine; DB backup + `integrity_check` | `NEXT` | — |
| **P4** | Decision Ledger: `decisions` table, `.botfactory/decisions.json`, `Plan.md` projection, IDs, brief injection, git-dirtiness exemption | `BLOCKED` | Q2 |
| **P5** | Decision Fidelity Check in PR review + Conflict Cards | `BLOCKED` | Q2 |
| **P6** | Cost-safety: one approval gate covering the five spawn entry points | `BLOCKED` | Q1 |
| **P7** | UI foundation: borders → canvas → elevation → ink ladder (atomic), then glass | `NEXT` | — |
| **P8** | Radius scale, typography system, motion discipline (idle gating) | `NEXT` | — |
| **P9** | Celestial avatars: body assets, hardware kit, eye/visor state machine | `BLOCKED` | Q4 |
| **P10** | Chat surface: choice cards, sandboxed widget runtime, snapshot freeze | `BLOCKED` | Q5 |
| **P11** | Mini-browser: variant routes, feedback toolbar, terminal | `BLOCKED` | Q6 |
| **P12** | Browser/CDP session plane + surveillance grid | `BLOCKED` | Q6 |
| **P13** | Autonomous merge enablement | `BLOCKED` | Q3 |
| **P14** | Desktop shell (Tauri) + packaging | `BLOCKED` | Q7 |

Build order rationale: P0–P3 establish a trustworthy gate. Paying for feature work on top of a
verifier that can be forged is the expensive mistake. P7–P8 are atomic and unblock every screen.

---

## Operator decisions

Recorded in [`.botfactory/decisions.json`](../.botfactory/decisions.json). Open ones block the phases
listed above. Locked ones are binding canon.

---

## Verification procedure (required for every phase)

1. **Code:** `bun run typecheck`, `bun x biome check <changed>`, targeted `bun test <file>`.
2. **Behaviour:** a test that fails without the change. Falsification run against pre-fix revision.
3. **Runtime (UI/feature phases only):** drive the real app.
   - Browser: `agent-browser` / `browser-use` against `bun run dev:daemon:isolated` +
     `bun run dev:web`, or the single-origin daemon at `http://127.0.0.1:4310/?token=<token>`.
   - Native: `agent-desktop` / `agent-desktop-windows` for desktop flows.
   - Record the route taken, expected result, and evidence location.
4. **Review:** PR reviewed by multiple subagents on the three model families in `AGENTS.md` §0.4.
   Extra, not counted in the 3x loop.

---

## Known traps (from the audits — do not re-learn these)

- `.env` is readable through `ENV~1` and `.env::$DATA`. Do not trust a basename string compare.
- `HubConfigSchema` silently strips unknown keys while `config.update` reports success. A "saved"
  setting may not exist. Verify by reading the persisted config, not the RPC response.
- The verifier prompt carries bot-authored diffs and check output unfenced. Anything added there is
  injectable.
- `bf_task_update` was agent-writable for gate statuses until PR #5. Do not reintroduce.
- The preview iframe omits `allow-same-origin`, so DOM refs, console access and variant comparison
  are impossible by construction. Any plan needing them changes the sandbox or uses CDP.
- `agent-desktop` provides no isolation on Windows, and Tauri multi-webview is `unstable`-gated with
  known Windows deadlocks. Both are phases, not afternoons.
