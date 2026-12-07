# Commands, decisions and goals

Everything the daemon can do is a typed command. `POST /api/command` validates the payload
against the command schema and executes it, so an agent gets one envelope for provisioning,
decisions, tasks, bots and memory. Decisions are canon: locking one writes the SQLite ledger
*and* mirrors it to `<project>/.botfactory/decisions.json`, superseding one retires the
original instead of editing it, and goals are the autonomous-loop objects surfaced in the
`goals` projection a client reads to see what the crew is working toward.

## Sub-features

- `command-envelope` — unknown `type` and malformed JSON are `400` with a scrubbed message,
  never a silent no-op.
- `project-create` — `project.create` provisions the workspace, the PM bot and a starter task,
  and seeds `plans/roadmap.md` plus the preview artifacts.
- `snapshot` — `GET /api/snapshot` returns `status`, `projects`, `agents`, `goals` and
  `providers` in one read.
- `decision-lock` — `decision.lock` records the decision, returns `decision`, `ledgerPath`,
  `planPath`.
- `decision-mirror` — the same decision appears in `.botfactory/decisions.json` on disk.
- `decision-list` — `decision.list` with `status: locked | superseded | all`.
- `decision-supersede` — `decision.supersede` returns `{ superseded, replacement }`, retires
  the original with `supersededBy`, and keeps both rows.
- `goals-projection` — `goals[]` on the snapshot plus `activeGoals` on the status projection.

## How to get to it (user POV)

- The Studio's `ProjectModal` creates a project; the same lands as `project.create`.
- The Decision Ledger studio, and Mix & Lock, both lock decisions.
- `bf projects create <name> --json`, `bf decisions lock|list|supersede`, `bf status --json`
  and `bf cmd <type> <payload>` reach the same commands from a terminal.
- The Main Agent spawns a project PM and starts goals in-process; the goals sector of the
  Studio status strip renders the projection those goals land in.

## Driving it with verify_api_harness.ts

Preconditions:

- `doctor` passes for an instance this run launched.
- No project with slug `verify-api-project` exists yet (the harness creates it if absent, and
  reuses it if present).

```bash
H=.vibe/skills/verify-bot-factory-api/scripts/verify_api_harness.ts
bun $H launch --out docs/verification/api-cli-proof
bun $H doctor
bun $H drive commands-decisions-and-goals
bun $H cleanup
```

- **Bad type.** `POST /api/command` with `{ commandId, type: "not.a.command" }`. Expect `400`
  and `{ ok: false, error: <zod message> }`.
- **Bad body.** `POST /api/command` with a non-JSON body. Expect `400`, `ok: false`.
- **Provision.** `POST /api/command` with
  `{ type: "project.create", name: "Verify API Project", slug: "verify-api-project", seedDemoArtifacts: true }`.
  Expect `ok: true`, `result.project.id`, a `projectManager`, a `starterTask`, and a
  `rootPath`. Then `GET /api/snapshot`: the project appears, at least one agent has that
  `projectId`, and `goals` is an array.
- **Lock.** `POST /api/command` with
  `{ type: "decision.lock", projectId, title, summary, category: "architecture", sourceKind: "manual", createdBy: "verification" }`.
  Expect `result.decision.id` (e.g. `DEC-001`) and `result.ledgerPath`.
- **Side effect.** Read `result.ledgerPath` from disk and require the decision ID inside it.
  `result.planPath` should also exist.
- **List.** `POST /api/command` with `{ type: "decision.list", projectId, status: "all" }`.
  Expect the locked ID in `result.decisions`.
- **Supersede.** `POST /api/command` with
  `{ type: "decision.supersede", projectId, decisionId, newSummary, newTitle }`. Expect
  `result.superseded.status === "superseded"`, `result.superseded.supersededBy` pointing at
  `result.replacement.id`, and `decision.list` returning both rows.
- **Goals read.** `GET /api/snapshot`: `goals` is an array and `status` carries the projection
  keys (`runningBots`, `waitingReviews`, `inboxNotices`, `pendingPermissionsCount`, …).
- **Goals write.** `POST /api/mcp/bf_team_delegate` with `{ projectId, agentId, args: { projectId, goal } }`.
  The HTTP MCP bridge does not expose that tool, so expect
  `{ error: "unknown_mcp_tool:bf_team_delegate" }` and re-read `goals` unchanged. This step is
  recorded as a SKIP with that reason; see Gotchas.

## Gotchas

- `POST /api/command` always answers `200`-shaped JSON: validation failures come back as
  `{ ok: false, error }` with status `400`, while a thrown domain error is also `400`. Branch on
  `ok`, not on the status alone.
- `decision.list` defaults to `locked`. A superseded row only shows up with
  `status: "superseded"` or `"all"` — the harness uses `"all"`.
- `decision.supersede` returns `{ superseded, replacement }`. There is no `decision` key; reading
  `result.decision` yields `undefined` and looks like a failure. `ledgerPath`/`planPath` are
  relative to the project root, so resolve them before opening the file.
- `project.create` runs `git init -b main` in the isolated root. Without `git` on `PATH` it
  fails with a git error, not a project error.
- The `goals` write path has **no HTTP route**. `bf_team_delegate` exists as an in-process agent
  tool and is not bridged through `/api/mcp/*`, which only serves the subset in
  `engine.handleMcpToolCall` (`bf_task_*`, `bf_subagent_*`, `bf_memory_search`, `bf_codemode_eval`,
  `bf_debate_post`, `bf_handoff_write`, `bf_desktop_*`, …). Do not conclude the autonomy loop is
  broken from a `200 { error: "unknown_mcp_tool" }`.
- MCP tool errors arrive with HTTP `200` and an `error` body. A green status code is not a
  successful tool call.
- `status.activeGoals` only appears when at least one goal is active; its absence on a fresh
  instance is correct, not drift.
