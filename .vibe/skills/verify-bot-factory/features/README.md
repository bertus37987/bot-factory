# Bot Factory v2.5 Feature Verification Index

Each playbook defines the exact user-visible flow, preconditions, browser/API actions, and pass criteria for one vertical slice of Bot Factory v2.5.

| Playbook | Surface Covered | Automated Backing Tests |
|---|---|---|
| [main-chat-and-onboarding.md](main-chat-and-onboarding.md) | First-run onboarding wizard, Main Chat, `/idea` -> Choice Cards, Guided Design Sprint, theme toggle | `tests/ui_e2e.test.ts`, `tests/p11_onboarding_telemetry_idea_chips.test.ts`, `tests/v25_runtime_depth_gaps.test.ts` |
| [decision-ledger-and-conflicts.md](decision-ledger-and-conflicts.md) | SQLite Decision Ledger, `.botfactory/decisions.json` mirror, Decision Fidelity Gate, Conflict Resolution | `tests/p4_decision_ledger.test.ts`, `tests/p5_decision_fidelity_conflicts.test.ts` |
| [mini-browser-and-variants.md](mini-browser-and-variants.md) | In-App Mini-Browser, 3D/PDF/Video/HTTP 206 Range, versioned artifact snapshots, Variant A/B/C locking, Interactive PTY Terminal | `tests/p16_media_viewers_inline_artifacts.test.ts`, `tests/p12_variants_surveillance_terminal.test.ts`, `tests/v25_runtime_depth_gaps.test.ts` |
| [codemode-and-teams.md](codemode-and-teams.md) | CodeMode VM sandbox (`bf_code_execute`), multi-team orchestration, Cross-Family Independent Verifier, Merge Authority (`pm` / `review_team` / `single_bot` / `manual`) | `tests/p13_codemode_tracing_teams.test.ts`, `tests/p15_merge_authority_and_self_review.test.ts`, `tests/phase3_verifier_isolation.test.ts`, `tests/trust_gate_task_status.test.ts` |
| [desktop-and-governance.md](desktop-and-governance.md) | Consent-gated `agent-desktop` + MCP tools, `browser-use` loopback probe, Boundary Tracer, SQLite backup & FTS5 corruption recovery | `tests/p14_desktop_use_and_tauri_shell.test.ts`, `tests/p13_codemode_tracing_teams.test.ts`, `tests/db_backup_integrity.test.ts`, `tests/fts_corruption_recovery.test.ts` |

## Sibling map: pick the right skill first

This directory verifies the **Studio UI in a real browser** against an isolated daemon. The
backend has its own map, and a change usually needs only one of them:

- Change touches React components, layout, drawer, composer, previews as a user sees them →
  drive this map with [`../SKILL.md`](../SKILL.md) (`verify_harness.ts`, headless Chromium).
- Change touches daemon routes, auth/CORS, the WebSocket event buffer or `afterSeq` replay, the
  decision ledger, variant slots, surveillance tiles, artifacts, `apps/cli` commands, or the TUI
  renderer → use the API map
  ([`verify-bot-factory-api/features/README.md`](../../verify-bot-factory-api/features/README.md))
  driven by [`verify-bot-factory-api/SKILL.md`](../../verify-bot-factory-api/SKILL.md):
  `verify_api_harness.ts`, HTTP + WS + `bf --json` + TUI frames.

A change that touches both (the Studio calls the route it changes) needs both maps, and the API
map is the one that proves the route contract independently of the UI.

## Maintaining this map

Run `/maintain-verification-skill` for this skill and for `verify-bot-factory-api`. Both maps
follow the same contract: each feature file carries the four H2 sections `Sub-features`,
`How to get to it (user POV)`, `Driving it with <harness>`, and `Gotchas`. A playbook whose
headings drifted from that contract is doc drift to fix during the pass, not a second format to
keep. Never edit product code during a pass: fix the map, or report the regression.
