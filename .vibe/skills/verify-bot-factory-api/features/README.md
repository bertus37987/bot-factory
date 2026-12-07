# Bot Factory API + CLI verification map

This directory is the maintained source for verifying the backend surface of Bot Factory: the
loopback HTTP API, the WebSocket topic stream with its replay cursor, the agent-facing `bf`
CLI, and the human TUI renderer. Read the index before driving, then use the matching feature
file as the recipe. The browser Studio has its own map in
[`../../verify-bot-factory/features/`](../../verify-bot-factory/features/README.md).

## Baseline preconditions

- Launch an isolated daemon with
  `bun .vibe/skills/verify-bot-factory-api/scripts/verify_api_harness.ts launch --out <proof dir>`.
  It uses a `mkdtemp` root and `port: 0`, so two runs coexist.
- Run `doctor` and require a pass before the first drive, and again after anything surprising.
- Treat the state file (`bf-api-verify-state.json` in the OS temp directory) as the only source of truth for
  `pid`, `url`, `token`, `rootDir`. Never guess the port, never reuse the operator's daemon.
- Drive with `x-bf-token: <token>` (or `Authorization: Bearer`), or mint the `bf_session`
  cookie through `POST /api/auth/session`. `GET`/`POST /api/health` and `GET /api/auth/status`
  are the only unauthenticated routes.
- The daemon runs with `BOT_FACTORY_OFFLINE_MOCK=1`: provider calls take the deterministic
  offline path, so `bf idea` and project provisioning need no keys and no network.
- Every drive creates its own project (`slug: verify-api-project`) and reuses it, so the map
  is safe to re-run.

## Driving conventions

- Start each recipe from the baseline state unless its preconditions say otherwise.
- Prefer the real route, the real `bf` subcommand, and the real renderer over anything the
  daemon exposes only for tests.
- Every command is literal. Keep paths, ports and flags exactly as written.
- HTTP via the harness `--feature` drives, or `curl` with the token header. CLI via
  `bun apps/cli/src/bin.ts <command> --json` with `BOT_FACTORY_URL` and `BOT_FACTORY_TOKEN`
  set from state — never `--token` on the command line, which would put it in `ps`.
- Each feature's steps share the running instance; do not delete state another step owns.

## Proof and skip reporting

- Capture the action and the resulting state, not only the status code.
- HTTP proof is the request line, status, headers, and parsed body — plus the on-disk side
  effect where one exists.
- WS proof is the frame (`kind`, `topic`, `eventType`, `seq`) and the cursor that produced it.
- CLI proof is argv, exit code, stdout, stderr, and that `--json` output parses with no ANSI.
- TUI proof is the rendered frame plus the measured height/width/colour invariants.
- Never let a daemon token reach a proof file; `evidence` scans for it and fails the run.
- Report an unreachable path with the route attempted and the unmet prerequisite, and record
  it as a SKIP with a reason — never as a pass through a different path.

## Feature entry contract

Each file starts with an H1 and one paragraph of user-visible behaviour, then exactly four H2
sections in this order: `Sub-features`, `How to get to it (user POV)`,
`Driving it with verify_api_harness.ts`, `Gotchas`.

## Features

- [Auth, CORS and WS replay](./auth-cors-and-ws-replay.md) — 401 challenge, session cookie,
  per-origin CORS, single-use WS tickets, `afterSeq` resume, `GET /api/events/replay`.
- [Commands, decisions and goals](./commands-decisions-and-goals.md) — `/api/command`
  validation, `project.create`, the decision ledger and its `.botfactory/decisions.json`
  mirror, supersede history, the goals projection.
- [Variants, surveillance and artifacts](./variants-surveillance-and-artifacts.md) — variant
  slot registry and `/__bf-variant/<slot>` proxy, Mix & Lock decisions, surveillance tile
  lifecycle, artifact read/write/versions with path guards.
- [Agent CLI JSON surface](./agent-cli-json-surface.md) — `bf health|projects|idea|decisions|
  status --json`, exit codes `0/1/2/3`, ANSI-free machine output.
- [Human Saturn TUI surface](./human-saturn-tui-surface.md) — `bf tui` on a pipe, Classic Blue
  and Monochrome Saturn frames from live state in `noColor` and ANSI.

Maintained per `/maintain-verification-skill`: source-read each file, re-drive each feature
live, fix drift in the map, report product regressions instead of documenting around them.
