# Wave 6 — Unified Architecture (Persistent Bots, Multi-Team Engagements, ACP Parity, Traceability) + Monochrome SaaS UI

> **NOTE — visual-language values superseded.** The UI line in this plan ("dark-first `#09090b`, pure-white light mode") predates Waves 1–2. Current source of truth: [../STYLE_CONTRACT.md](../STYLE_CONTRACT.md) — surface ramp `#171717`–`#242424` (+ light counterparts), root font 100% (16px), type steps 22/15/14/13/12/11px, motion 90/150/220ms, radii 8/10/12/14/pill — enforced by `npm run check:style` in `apps/web`. The architecture decisions in this plan are unaffected.

Branch: `feat/vanta-omarchy-unified` · Base: `620ef25` (Waves 0–5)

## Vision

- One **Main Agent**: live manager with strong memory, talks to the user, still a normal agent (native HTTP or any ACP/CLI harness). Handles very simple tasks itself, hands multi-step / multi-role work to **Bot Teams**.
- **Bot Teams** (projects): any number of bots, always with a **Project Manager** in direct two-way contact with the Main Agent. Teams persist after a project and are reusable with a fresh context.
- **Each bot** has its own memory, skills, tools, purpose, and grows from Main Agent / PM / user / cross-team feedback.
- **Team task boards**: PM defines/completes tasks; other bots can complete their tasks and request new ones.
- **Two independent teams** can work on one project (one team checks the other).
- Bots work via ACP. Traceability everywhere and used for improvement.
- **Never make an agent worse than its bare harness.**

## Locked decisions (grill-me Q1–Q5)

1. **3-entity split:** Persistent Bot Identities (`bot_profiles`) → Persistent Bot Teams (`crews`) → Project Team Engagements (`project_engagements`), each engagement with its own PM, fresh session context, worktree lane and Team Task Board.
2. **Unified role-scoped MCP bridge:** Main Agent (`global`), Team PM (`project`) and peers receive their `bf_*` tools on native HTTP **and** ACP/CLI harnesses. Native harness tools are never removed.
3. **Autonomous self-evolution** of bots (memory, directives, skills) guarded by `skillScanner`, versioned snapshots, trace-based regression guard and 1-click rollback.
4. **Collaborative team board** (peer `task.request` / `task.complete`, PM `task.triage_request`) + **main-coordinated blind cross-team audit**.
5. **UI:** World 2 gets Multi-Team switcher, Roster & Crews, Cross-Team Audit, Trace Waterfall and a 4-tab `BotProfileDrawer`. Visual language replaced by a Vercel × Linear black-and-white SaaS system (dark-first `#09090b`, pure-white light mode, Inter + Geist Mono).

## Zero-degradation invariants

1. ACP/CLI harness-native tools are never stripped; Bot-Factory adds tools alongside.
2. `BotProfileRecord.allowedTools` defaults to `undefined` = unrestricted; narrowing only when explicitly set and non-empty.
3. `BOT_MEMORY.md` is capped (4000 chars); dynamic skills / recalled memory go into per-turn `ephemeralContext`, preserving the frozen-prefix SHA-256.
4. Evolution is evidence-grounded (feedback + HTIR traces), scanner-gated, snapshotted and reversible; regressions are flagged.

## Status matrix

### Implemented (Waves 0–5, commits `251e203` … `620ef25`)
- Windows hardening, schema v6 control plane, Cordis kernel, cost ledger, durable escalations, scheduler, fenced leases, 4-tier crews/quick lane.
- Streamed-CDP preview, agent-browser, `data-bf-src` click-to-edit, multi-image visual verifier.
- `ToolRegistry`, read-only `bf_codemode_query`, `bf-skill` v1 registry/scanner/matcher/forge, Skill Studio.
- `SandboxProvider` tiers, egress proxy, credential broker, Telegram signed callbacks, Tailscale Serve trust, `/m` mobile PWA, Tauri v2 shell scaffold, dreaming worker, canary harness.

### Implemented in Wave 6 (this commit)
- **Schema v7:** `project_engagements`, `bot_profile_skills`, `bot_feedback`, `bot_evolution_history`, `cross_team_audits`; `tasks`/`agents`/`team_goals` engagement columns; `completed` task status; `htir_spans` profile/engagement/evolution columns; idempotent "Primary Team" backfill for existing projects.
- **`TraceService`** (HTIR): linked `agent.turn` → `mcp.*` spans, profile metrics (pass rate, retries, tool error rate, latency, cost), pruning.
- **Per-bot memory:** `BotMemoryService` (`bots/<profileId>/BOT_MEMORY.md` + `bot:<profileId>` L2 namespace), per-bot skill prioritisation, `bot.new_context` (fresh session, memory preserved).
- **`BotEvolutionService`:** task-completion + feedback driven evolution, hostile-feedback rejection, regression guard, rollback.
- **Unified ACP/CLI/native MCP bridge:** `--scope global|project|peer|sidekick|verifier`; Main/PM/peer tool sets (`bf_profile_*`, `bf_crew_*`, `bf_team_assign`, `bf_team_cross_check`, `bf_bot_feedback`, `bf_bot_new_context`, `bf_ask_main_agent`, `bf_task_request`, `bf_task_complete`, `bf_task_triage_request`, `bf_bot_memory_*`); opt-in `allowedTools` enforcement.
- **Multi-team engagements:** `engagement.assign/list/complete/cross_check`; blind cross-team audit (builder diff/handoffs only, no private chat); fix-task + cross-team feedback dispatch.
- **HTTP APIs:** profiles, memory, metrics, evolution, crews, engagements, audits, traces.
- **UI:** monochrome SaaS theme (dark + pure-white light), 240px collapsible sidebar, Roster & Crews, Multi-Team switcher, peer-task triage, Cross-Team Audit panel, Trace Waterfall, 4-tab `BotProfileDrawer`, monochrome `/m` PWA.
- **Verification:** `bun run check` green — typecheck, biome (205 files), `build:web`, `bun test tests` 135 pass / 0 fail.

### Known open items
- **Light-mode contrast defect** (browser audit): `.w6-engagement-pill` / `.w6-deck-pill-btn` (Team Operations Deck, `apps/web/src/bots/BotsInbox.css`) render dark text on mid-grey in `data-theme="light"`. Needs a light-theme override.
- Footer chip still reads `Field: Vanta` in light mode (`App.tsx`).
- `apps/desktop/src-tauri` not compiled locally (no `cargo`/`rustc`).
- Several roster/trace/audit views only exercised with empty state in the live audit (zero bots/crews seeded); logic is covered by `tests/wave6_unified_teams_acp_traces.test.ts`.
