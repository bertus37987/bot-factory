# T3 Bot Factory — Architecture & Acceptance Contract

**Version 1 · 2026-12-02 · Status: Approved 2026-12-02 — implementation active**

Branch: `feat/vanta-omarchy-unified`. Author of intent: the operator. Written by Scope Writer; built by Software Engineer and UI Designer.

This is the binding contract for the "T3 Code für Bots" wave. It fixes six decisions, names seven milestones, and states how each one is accepted. It does not track progress, does not write release notes, and does not authorize commits or pushes.

Superseded material: the open questions in `docs/plans/wave6-unified-architecture.md` §"Locked decisions" are answered here. That plan's architecture sections stay valid; its visual-language note stays as written. `docs/STYLE_CONTRACT.md` remains the single UI authority.

---

## 1. Problem

The baseline is real but incomplete: a read-only code audit on 2026-12-02 measured ~55 % of the target architecture as built. The foundation (project scaffolding, `bot_profiles`, crews, worktree-per-bot, staged self-mod) exists; the operator's own scenario — one project, 3 teams, 11 bots — fails on five structural gaps.

| # | Gap | Evidence in code |
| --- | --- | --- |
| G1 | Peer bots receive **no tools at all** on `native_http`; only `global` and `project` scopes get a tool set. | `apps/daemon/src/orchestration/engineTurnExecution.ts:681-715` |
| G2 | PM addressing is **"first match"** instead of `engagementId`; the group chat is per project, not per team. | `bf_team_delegate` / `steer.submit` / `bf_team_status` paths in `apps/daemon/src/orchestration/agentTools.ts` |
| G3 | Merges have **no serialization and no rebase-retry**; a conflicts aborts into a dead end. | `apps/daemon/src/git/worktrees.ts:1497-1560` |
| G4 | No **provider-instance isolation** (accounts share CLI config), no harness field on the bot profile, and per-task routing is dead code. | `apps/daemon/src/runtimes/router.ts:19,34` (`explicitOverride`, 0 callers), `apps/daemon/src/runtimes/cliStreamRuntime.ts:21` (`"claude" \| "codex"` only) |
| G5 | Skills are **not isolated** per bot, the tool allowlist only bites in the MCP bridge, there is no team memory namespace, and plugins are prompt markdown. | `apps/daemon/src/db/database.ts:912` (`bot_profile_skills`), `apps/daemon/src/phase3/selfMod.ts` |

**Riskiest assumption, tested first:** a peer bot running on a plain HTTP model, with the same role-scoped tool set as an ACP peer, produces a working change in its own worktree. If that is false, the 11-bot model collapses and every later milestone changes shape. Milestone 1 exists to falsify it early.

---

## 2. Locked decisions (D1–D6)

The operator's approval, verbatim:

```text
Setzte das Komplett Um, 1. Ja 2. Ja in team communcation, 3. Ja PM und bei  @ der bot 3. Orginal Harness sodass z.b antigravity nicht die user banned 5.  T3 standart ist gut, 6. Main agent ist wie ein normaler coding agent
```

(Reproduced exactly, including the duplicated "3." and the spacing.)

Approval covers the whole programme. The contract below is the binding reading of it.

### D1 — Worktree per Task/Run, per-project Merge Queue with rebase-retry

A git worktree is created **per task/run**, not per bot, and is removed automatically after a successful merge (failure paths keep it and record why). Merges are **serialized per project** through a queue that rebases the incoming branch onto the new base and retries. Escalation happens only on an unresolvable conflict, never on a queue wait.

*Consequence:* the current per-bot worktree (and the per-bot branch prefix) becomes a lifetime of one task. Two teams on one project no longer share a repository state by accident.

### D2 — Direct PM ↔ PM coordination inside the same project

Team Project Managers of the same project talk **directly**, in-team and cross-team, and every exchange is audit-logged. The Main Agent is not in that path. The Main Agent owns project creation, multi-team assignment (3 teams / 11 bots: UI, Backend, Research & Testing), and resolution of scope or architecture conflicts.

*Consequence:* PM↔PM is a first-class message route with a sender, receiver and audit row; escalations to the Main Agent stay for goal and architecture level conflicts only.

### D3 — Team group chat is picked up by that team's PM; `@BotName` wakes that bot directly

A plain message in a team group chat is picked up and **distributed by that team's Project Manager Bot**. An `@BotName` mention wakes and routes **directly to that bot**, while the Team PM stays in context (it sees the exchange and keeps the thread coherent).

*Consequence:* the mention no longer bypasses the PM invisibly; the PM is an observer with context, and distribution remains the PM's job for unmentioned messages.

### D4 — T3-Code original-harness Provider-Instance model (BYOS)

Bot Factory drives **strictly official local CLI harnesses and ACP protocols** — `claude`, `codex`, `gemini`, `opencode`, `antigravity`/ACP — with **account-isolated config directories**, so two bots on the same harness share nothing. It never uses unofficial token or cookie spoofing that risks an account ban. **Harness + provider instance live on `BotProfile`**; model and harness may be overridden per task via `explicitOverride`.

*Consequence:* "subscription per bot" is a credential-isolation problem, not a routing problem. A harness that is not officially drivable is out of scope, however convenient.

### D5 — T3 plugin standard

Extension means: **external MCP server registry** + **per-bot MCP bindings** + **true per-bot skill isolation** (`bot_profile_skills` + `disabledSkills`) + **one universal tool allowlist across all runtimes** + **staged, approval-gated agent tools** for Self-Mod and skill creation. No executable code plugin format.

*Consequence:* `allowedTools` is enforced identically on `native_http`, `cli_stream` and `acp_stdio`; plugin state is data in the database, not markdown in `system/plugins/`.

### D6 — Main Agent is a full coding agent and the global orchestrator

The Main Agent has file read/write/edit, search, git, and **sandboxed, approval-gated shell execution** — and it **never self-approves a risky command**. It also orchestrates across all projects, teams, bots and self-improvement, with four memory tiers: `global`, `project:<slug>`, `team:<engagementId>`, `bot:<profileId>`.

*Consequence:* the Main Agent is not a management-only bot with a `.md`-only write path; and its power is bounded by the approval gate, not by missing tools.

---

## 3. Target shape

### 3.1 Entities

| Entity | Change |
| --- | --- |
| `bot_profiles` | add `harness`, `provider_instance_id`; keep `allowed_tools_json` as the single allowlist |
| `provider_instances` (new) | one row per account: `harness`, `label`, config dir, health, last handshake |
| `project_engagements` | unchanged schema, becomes the addressing key everywhere (`engagementId`) |
| `bot_profile_skills` | unchanged, becomes the enforcement point (bound + `disabledSkills`) |
| `merge_queue` (new) | per-project FIFO: `project_id`, `engagement_id`, `branch`, `state`, `attempt`, `pre_merge_ref` |
| `escalations` | gains `kind`, `recommended_option`, `engagement_id` |
| `mcp_servers` (new) | external server registry; `bot_profile_mcp` binds a server to a bot |

Schema moves from v7 to v8, **additive only** (new tables and nullable columns); the daemon keeps its automatic `.pre-v8-*.bak` backup before migration.

### 3.2 Routing rules

1. Task dispatch resolves `(engagementId, botId)`; the profile's `harness` + `provider_instance_id` decide the runtime. `explicitOverride` wins for exactly one task.
2. Team group chat: no mention → that team's PM. Mention → the mentioned bot, PM notified and kept in context.
3. PM ↔ PM: allowed inside one project only; every message writes an audit row.
4. Cross-project bot-to-bot: not allowed (see §5).
5. Every dangerous operation resolves through the approval gate; no agent-originated approval path exists.

### 3.3 Worktree and merge lifecycle

```
dispatch(task, engagement) → worktree wt-<taskId> on bf/<engagement>/<task>
  → bot works, commits on its branch
  → enqueue(project merge_queue)                     # serialized per project
  → dequeue: rebase onto base, retry up to N times
      ok            → merge, delete worktree + branch, close task
      unresolved    → escalation kind=merge_conflict, keep worktree, keep refs/bot-factory/pre-merge/<sha>
```

Queue is per project and strictly serial; a second project never waits on the first.

### 3.4 Escalations

The only channel by which a bot or the Main Agent asks a human for anything. Kinds: `decision` (with a recommended option), `review_merge`, `permission`, `report`. Each item is actionable inline (approve, deny, snooze) in the team view and in the Needs-You inbox; "needs you" is a typed, settleable item, not a badge.

---

## 4. Milestones

Every milestone lists what is in, what a yes/no done-check measures, and what it explicitly does not do. The wave is done when all seven are green and §6 holds.

### M1 — Main Agent as coding agent, peer tools on every runtime

**In:** role-scoped tool set for `peer` scope on `native_http` (same bridge that already serves `global`/`project`); Main Agent tools for file read/write/edit, search, git (status, diff, branch — no push), and sandboxed shell exec via `ToolRegistry` and `apps/daemon/src/sandbox/`.

**Done-checks**
1. A `native_http` peer edits a file in its own worktree; the trace shows the tool call, the diff and the exit code.
2. The Main Agent runs `bun test tests` inside a project workspace through the sandbox; the trace records exit 0 and the captured output.
3. A destructive command (`rm -rf`, force-push, history rewrite) is refused without an approval record, and the refusal arrives as an escalation — not as a silent skip.
4. `bun run check` exits 0.

**Not in:** network egress from the sandbox beyond the existing proxy; any write outside the project workspace.

### M2 — Real multi-team addressing, team chat, PM ↔ PM

**In:** `engagementId` threaded through `bf_team_delegate`, `bf_team_status`, `steer.submit`, group chat, debate and the PM resolver; per-team group chat; direct PM↔PM route with audit rows.

**Done-checks**
1. Integration test: one project, three engagements, eleven bots — each delegation reaches the intended PM, asserted by agent id, and no call resolves a PM by "first match".
2. A plain message in the UI team chat is handled by the UI engagement's PM only; the Backend and Testing PMs receive nothing.
3. `@BotName` reaches that bot directly, and the team PM's context contains the exchange.
4. A UI-PM → Backend-PM handover persists with an audit row and is visible in the timeline.

**Not in:** cross-project PM messaging; automatic conflict arbitration between PMs (that escalates to the Main Agent per D2).

### M3 — Worktree per task, per-project merge queue with rebase-retry

**In:** worktree lifecycle per task/run with automatic cleanup; `merge_queue` table; serialized per-project dequeue; rebase-retry; typed conflict escalation.

**Done-checks**
1. Two parallel team worktrees of one project merge in FIFO order; the second rebases onto the new base and lands with no manual step.
2. After a successful merge the worktree directory and branch are gone; after a failure both survive and the escalation names the conflicting files.
3. A forced real conflict produces exactly one `merge_conflict` escalation, keeps `refs/bot-factory/pre-merge/<sha>`, and leaves the base repo clean (`git status --porcelain` empty, no `MERGE_HEAD`).
4. A concurrency test proves two merges of the same project never overlap; two projects do overlap.

**Not in:** automatic conflict resolution by a model; merging into protected or remote branches.

### M4 — BYOS: provider instances, bot harness, per-task override

**In:** `provider_instances` with isolated config dirs per account; `harness` + instance on `BotProfile`; stream adapters for the official CLIs (`claude`, `codex`, `gemini`, `opencode`) and ACP (`antigravity` and every ACP agent); `explicitOverride` wired with a real caller.

**Done-checks**
1. Two bots, same harness, two accounts: their config dirs differ, no session or credential file is shared, and both turn traces show harness, instance and model.
2. Each of the five harnesses completes one turn through its official CLI/ACP login; no token, cookie or session material is injected by Bot Factory (a repo check guards this).
3. One task with `explicitOverride` runs on the overridden harness and model while the bot's default stays unchanged afterwards.
4. A missing login produces a `permission` escalation, not a crash and not a fallback to spoofed credentials.

**Not in:** hosted/resold model access; a GUI for provider settings beyond instance CRUD; additional harnesses outside D4's list until §7 D-A is settled.

### M5 — Bot isolation: skills, allowlist, team memory

**In:** `allowedTools` enforced on all three runtimes; bound skills + `disabledSkills` honored per bot; memory namespaces `global`, `project:<slug>`, `team:<engagementId>`, `bot:<profileId>`.

**Done-checks**
1. Three tests, one per runtime: a non-allowed tool call is rejected and traced identically on `native_http`, `cli_stream`, `acp_stdio`.
2. A bot with skill A bound and skill B disabled receives A's context block and never B's; the global pool no longer leaks into its turn.
3. Recall is scope-isolated: a `team:<engagementId>` write is invisible to another engagement, `bot:<profileId>` invisible to other bots, `global` visible everywhere.
4. The frozen-prefix SHA-256 of the system prompt is unchanged by any of the above (existing invariant stays green).

**Not in:** per-bot skill marketplaces; skill authoring by peers (that is M6 and approval-gated).

### M6 — Plugins on the T3 standard, staged agent tools for Self-Mod and skills

**In:** `mcp_servers` registry + per-bot bindings; agent tools `bf_plugin_propose`, `bf_skill_propose`, `bf_selfmod_propose` that write a staged proposal, run the scanner, and require approval.

**Done-checks**
1. An external MCP server is enabled for one bot only; a second bot's tool list does not contain its tools.
2. The Main Agent proposes a config or skill change; the proposal is staged, scanned, hashed, and waits for approval; no agent path can approve or apply its own proposal (test asserts the denial).
3. Rollback restores the previous snapshot byte-for-byte (hash equality) after an applied change.
4. Plugin markdown is no longer the source of truth: a plugin with no registry row has no effect.

**Not in:** executable code plugins; third-party plugin distribution; unattended application of self-mod.

### M7 — Typed escalations ("needs you" that can be settled)

**In:** escalation kinds `decision` / `review_merge` / `permission` / `report` with recommended option and inline approve / deny / snooze in team view and Needs-You inbox.

**Done-checks**
1. An eleven-bot run produces escalations that each carry a kind and a recommended option; approve, deny and snooze all change state and are traceable.
2. A blocked bot's item arrives without a manual refresh, in the team view and the inbox, and disappears from both once settled.
3. A `review_merge` item shows the diff summary and merges through the queue on approve (M3 path), not by direct git.
4. Typed items never coexist with an untyped generic warning for the same event.

**Not in:** mobile push beyond the existing notifier; escalation routing to external chat tools.

---

## 5. Non-goals and frozen surfaces

**Not in this wave**
1. Cross-project bot ↔ bot communication.
2. Time- or webhook-triggered autonomous automations (cron, schedules, event automations).
3. Any unofficial harness access: token/cookie spoofing, scraped web sessions, ban-risking account sharing.
4. Automatic AI conflict resolution on merges.
5. Commits or pushes on `feat/vanta-omarchy-unified` — that gate stays closed until the operator opens it explicitly.
6. Progress tracking and release notes (Launch Coordinator).

**Frozen, must not break** — a regression in any of these fails the wave regardless of milestone state:
- Wave 1–5 UI against the three reference artboards, `docs/STYLE_CONTRACT.md`, `npm run check:style` green.
- 100 % German UI copy.
- `<PlanetAvatar />` with eyes as the bot avatar (`apps/web/src/components/PlanetAvatar.tsx`).
- Entry bundle ≤ 55 kB gzip (currently ~48 kB measured on the Wave 5B build).
- Frozen-prefix prompt SHA-256 invariance and the existing test suite (141 tests at wave start).

---

## 6. Risks

| Risk | Trigger | Response |
| --- | --- | --- |
| Tool parity slows HTTP turns | p95 `native_http` turn latency rises > 20 % against the pre-wave baseline | Narrow the peer set to read + edit + test first; drop a tool before dropping the milestone |
| Queue corrupts a repository | base repo dirty, or `MERGE_HEAD` present after a failed dequeue | Restore from `refs/bot-factory/pre-merge/<sha>`, mark the queue row failed, require approval to resume |
| CLI login or version drift (gemini, antigravity) | harness handshake fails twice in one run | Mark the instance unhealthy, escalate `permission`, try the next configured instance — never retry with spoofed credentials |
| Migration damages an existing database | any migration failure in tests or on a copy | Additive-only migration, automatic `.pre-v8-*.bak`, no destructive `ALTER`, stop and escalate |
| Team chat ambiguity with three engagements | resolver finds more than one PM candidate | Use the chat's engagement; if the chat is unscoped, ask once which team, and default to none |

---

## 7. Open decisions (small, non-blocking)

| # | Decision | Options | Decider | Until then |
| --- | --- | --- | --- | --- |
| D-A | Second-wave harness order after `claude` and `codex` | (a) gemini then opencode, antigravity via ACP · (b) opencode first · (c) all three in parallel | Operator | (a) |
| D-B | Where escalation items live | (a) team view and inbox · (b) inbox only | UI Designer, confirms with operator | (a) |
| D-C | `allowedTools` default during rollout | (a) unrestricted when unset, narrow per profile · (b) deny-by-default everywhere | Chief Software Planner | (a), per existing invariant |

None of these blocks M1. D-A must be settled before M4 done-check 2.

---

## 8. Acceptance of the wave

The wave is accepted when, in one recorded run:

1. One project carries three engagements and eleven bots, each bot with its own skills, memory scope and tools.
2. The Main Agent creates the project, assigns the three teams, and resolves one cross-team scope conflict; the three PMs settle one handover directly between themselves.
3. A plain team-chat message is distributed by that team's PM; one `@BotName` message reaches that bot with the PM in context.
4. Two teams merge through the queue in sequence, worktrees are cleaned up, and one genuinely conflicting change escalates as a typed item instead of stalling.
5. Two bots run on two isolated CLI accounts, and one task runs on an `explicitOverride`.
6. `bun run check` exits 0, `npm run check:style` is green, and the entry bundle is ≤ 55 kB gzip.

---

## 9. Change protocol

Any change to a locked decision is a new version of this document: one line per change with its reason, dated, and the affected milestone named. Silently adjusting a done-check to match shipped behaviour is not a change — it is a lost acceptance criterion.

---

**Not verified by the author:** current test count and bundle size were taken from the Wave 5B reports, not re-measured here; no code was run, built or changed while writing this document.
