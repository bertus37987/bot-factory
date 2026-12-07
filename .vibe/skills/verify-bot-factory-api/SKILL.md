---
name: verify-bot-factory-api
description: Live backend verification for Bot Factory — isolated loopback daemon, Doctor preflight, real HTTP API + WebSocket `afterSeq` replay, the agent-facing `bf --json` CLI, and the Blue/White Saturn TUI frames, with durable proof artifacts and zero-orphan teardown. Use whenever a change touches `apps/daemon` routes, auth/CORS, the event ring buffer, the decision ledger, variant slots, surveillance tiles, artifacts, `apps/cli` commands or the TUI renderer.
---

# Verify the Bot Factory API and CLI

This skill drives the backend the way a client drives it: one isolated daemon, real HTTP
requests, a real WebSocket with a replay cursor, the real `bf` CLI in machine mode, and the
real TUI renderer fed by live frames. It exists because a passing unit test says nothing
about whether a route authenticates, whether `afterSeq` actually resumes, or whether the
CLI's exit codes still mean what an agent branches on.

Use the sibling [`verify-bot-factory`](../verify-bot-factory/SKILL.md) skill for the browser
UI. This skill never opens a browser.

## Launch

Prerequisites: Bun `>= 1.2`, `git` on `PATH` (`project.create` initialises a managed repo),
and an installed dependency tree (`bun install`).

```bash
bun .vibe/skills/verify-bot-factory-api/scripts/verify_api_harness.ts launch \
  --out docs/verification/api-cli-proof
```

`launch` does four things and nothing else:

1. Cleans up any daemon a previous harness state file still refers to, so two runs never
   race over one port.
2. Creates a fresh `mkdtemp` root — `…/bf-api-verify-root-XXXXXX` — and boots the daemon
   with `startBotFactoryDaemon({ rootDir, port: 0 })`. Never `~/.bot-factory`, never a fixed
   port.
3. Waits for `GET /api/health` to answer `{ ok: true }` before returning, and reads the token
   the daemon wrote to `<rootDir>/system/.daemon-token`.
4. Writes the run state to `bf-api-verify-state.json` in the OS temp directory (mode `0600`) with `pid`, `port`,
   `url`, `token`, `rootDir`, `logPath`, and copies `daemon/launch.json` + `daemon/daemon.log`
   into `--out`.

The child runs with `BOT_FACTORY_OFFLINE_MOCK=1` and with any inherited `BOT_FACTORY_ROOT`,
`BOT_FACTORY_URL` or `BOT_FACTORY_TOKEN` stripped, so provider calls fall back to the
deterministic offline path and the instance can never point at your workspace.

Ready means usable: `/api/health` answering is not enough on its own, which is why `doctor`
also checks that the daemon holds the database writer lock, that the OpenAPI document is
served, and that the repo's own preflight agrees about the root. Install happens once here;
each `bf` and TUI invocation is a short-lived process started against this instance, not a
second server.

## Doctor

```bash
bun .vibe/skills/verify-bot-factory-api/scripts/verify_api_harness.ts doctor
```

Read-only. Run it before the first drive, and again after any drive that behaved oddly.
Every check must pass; a failing check names what to fix:

| Check | What it proves |
|---|---|
| `state_file`, `pid_alive`, `root_dir_present` | the instance this run spawned is still the one on disk |
| `root_dir_is_not_operator_home` | isolation held; the root is not under `~/bot-factory` |
| `health_open_projection` | unauthenticated `/api/health` answers `{ ok, authRequired: true }` and leaks no projection |
| `health_authenticated` | the token opens the gate and the daemon reports **the port we bound** |
| `token_file_matches_state` | the token in `<rootDir>/system/.daemon-token` is the one in state — nobody else's instance |
| `writer_lock_owned_by_spawned_pid` | `<rootDir>/system/state.db.writer.lock` names our PID, so we hold the DB |
| `openapi_served` | `/api/openapi.json` responds, so contract surfaces are loaded |
| `repo_doctor_agrees_on_root`, `repo_doctor_sees_state_db` | `bun apps/daemon/src/cli/doctor.ts` with `BOT_FACTORY_ROOT` resolves this root and reads a schema version |
| `cli_entry_present` | `apps/cli/src/bin.ts` exists, so the CLI half of the drive is possible |

Never drive an instance `doctor` has not blessed since it last did something surprising.

## Drive

```bash
# one feature
bun .vibe/skills/verify-bot-factory-api/scripts/verify_api_harness.ts drive auth-cors-and-ws-replay
# the whole map
bun .vibe/skills/verify-bot-factory-api/scripts/verify_api_harness.ts drive all
```

One long-lived daemon, driven serially; each CLI and TUI invocation is its own short-lived
process against it. The features and their exact steps live in
[`features/README.md`](features/README.md):

- [`auth-cors-and-ws-replay`](features/auth-cors-and-ws-replay.md) — health projection, 401 +
  `www-authenticate`, `/api/auth/session` cookie minting, CORS per origin, single-use WS
  tickets, `afterSeq` resume, `GET /api/events/replay`.
- [`commands-decisions-and-goals`](features/commands-decisions-and-goals.md) — `/api/command`
  envelope, `project.create`, `decision.lock/list/supersede`, the on-disk ledger mirror, the
  goals projection.
- [`variants-surveillance-and-artifacts`](features/variants-surveillance-and-artifacts.md) —
  variant slot registry and proxy, Mix & Lock decisions, surveillance tile lifecycle,
  artifact read/write/versions and their path guards.
- [`agent-cli-json-surface`](features/agent-cli-json-surface.md) — `bf health|projects|idea|
  decisions|status --json`, and the exit-code contract (`0/1/2/3`).
- [`human-saturn-tui-surface`](features/human-saturn-tui-surface.md) — `bf tui` refusing a
  pipe, and Classic Blue / Monochrome Saturn frames in `noColor` and ANSI.

Two things to be careful with while driving:

- A drive creates its subject itself (`ensureProject`) and reuses it, so re-running a feature
  does not pile up projects. Do not seed state by hand; the harness owns it.
- Feature drives share the instance. Deleting something another step needs (the project, the
  surveillance tile) is done inside the same feature that created it.

## Evidence

Every write lands in `--out` (default `docs/verification/api-cli-proof`), never inside
`rootDir`, so teardown cannot eat the proof:

```
harness-summary.json                 # ok, doctor, per-step failures, cleanup + evidence rollup
evidence.json                        # proof inventory + token-leak scan (evidence subcommand)
daemon/launch.json daemon/doctor.json daemon/doctor-cli.txt daemon/daemon.log
features/<feature>/NN-<step>.json    # request, status, headers, body, and the assertion detail
features/<feature>/transcript.md     # PASS/SKIP/FAIL per step, with the proof file for each
features/human-saturn-tui-surface/frames/<theme>-<view>-<mode>.txt
```

Proof standards for this repo:

- **Real user paths only.** `/api/command` and the routes the daemon actually serves, `bf`
  through `apps/cli/src/bin.ts`, frames through the real `renderFrame`. No internal setters,
  no test-only endpoints, no hand-written fixtures.
- **Capture the action and the resulting state.** A decision is proven by `decision.lock`
  *and* a `decision.list` that returns it *and* `.botfactory/decisions.json` on disk holding
  its ID. An artifact write is proven by the `PUT`, a fresh `GET` returning the new body, and
  `artifact/versions` showing history.
- **Verify side effects, not just replies.** Files (`plans/roadmap.md`,
  `.botfactory/decisions.json`), the WS event `artifact.updated` at a real `seq`, the writer
  lock PID, and the frame's own `frameKind`/`statusCode` all count. `200 OK` alone does not.
- **Report what the software really did.** Surveillance `capture` returns
  `frameKind: probe_only` without a browser runner; the step asserts *that* honest answer
  rather than pretending a pixel frame exists.
- **A gap is a SKIP with a reason, never a silent pass.** The one current skip is
  `goal-start-via-mcp`: `/api/mcp/*` does not bridge `bf_team_delegate`, so a goal cannot be
  started over HTTP. The harness records the MCP error verbatim.
- **Scrubbed.** Nothing written carries the daemon token: every write passes through
  `scrubText`, `?token=…` becomes `?token=[REDACTED_TOKEN]`, and `set-cookie` is reduced to
  `bf_session=[REDACTED_COOKIE]`. `prove` re-scans the finished directory for the exact token,
  for the `bf_<32 hex>` shape, and for an unredacted `token=` query.
- **Survives teardown.** The proof directory is outside `rootDir` and is checked after
  cleanup, not assumed.

Inspect it any time, including after teardown:

```bash
bun .vibe/skills/verify-bot-factory-api/scripts/verify_api_harness.ts evidence \
  --out docs/verification/api-cli-proof
```

## Cleanup

```bash
bun .vibe/skills/verify-bot-factory-api/scripts/verify_api_harness.ts cleanup
```

`cleanup` kills **only the PID recorded in the harness state**, and its process tree:
`taskkill /PID <pid> /F /T` on Windows, `SIGTERM` to the child's process group then `SIGKILL`
on POSIX. It never matches on a process name and never touches an instance it did not spawn —
an operator daemon on 4310 survives this run untouched.

Then it:

- copies the daemon log into `daemon/daemon.log` **before** deleting the scratch root, so the
  failure trail survives;
- removes `rootDir` and the state file;
- confirms the PID is dead, the root is gone, and the proof directory still has files, and
  records all of it in `cleanup.json`;
- **never** deletes `--out`. A cleanup that eats the proof fails the run.

Run cleanup after every failed iteration too — a broken attempt must not strand a process or
a port. When a step fails, read its `NN-*.json` and `daemon/daemon.log` first, then fix the
harness or the code and re-drive; cleanup between attempts is not optional.

## Helpers

One script, six subcommands. Flags: `--out <dir>`, `--state <file>`; `drive` takes a
positional `<feature|all>`.

```bash
H=.vibe/skills/verify-bot-factory-api/scripts/verify_api_harness.ts

bun $H launch                                              # spawn isolated daemon, record state
bun $H doctor                                              # read-only preflight; exit 1 on any failure
bun $H drive all                                           # every mapped feature
bun $H drive commands-decisions-and-goals                  # one feature
bun $H evidence --out docs/verification/api-cli-proof      # inventory + token-leak scan
bun $H cleanup                                             # kill our PID, drop scratch, keep proof
bun $H prove --out docs/verification/api-cli-proof         # the whole run, end to end
```

`prove` is the one to run before handing work over: it wipes the proof directory, launches,
doctors, drives all five features, cleans up, and then verifies — from disk — that the proof
survived, that the PID is dead, that the root is gone, and that no token leaked. It exits
non-zero and prints `abortReason` when any of that fails. `prove` runs cleanup even when a
drive throws, so a broken attempt leaves nothing behind.

Keep this map honest as the app changes with `/maintain-verification-skill`: it reads each
feature file against source and re-drives every feature live. Never edit product code during a
maintenance pass — either the map drifted (fix the map) or the app regressed (report it).
