# Agent CLI JSON surface

`bf` is the same daemon seen from a shell, designed for an agent rather than a person: with
`--json` every invocation prints exactly one JSON document, success or failure, with zero ANSI
escapes, and the process exit code carries the verdict (`0` success, `1` domain/API error, `2`
usage error, `3` daemon unreachable or unauthorized). An agent branches on the code and parses
the document; it never scrapes prose.

## Sub-features

- `cli-health` — `bf health --json` prints the health projection plus `daemonUrl`.
- `cli-status` — `bf status --json` prints the global snapshot: projects, agents, `goals`,
  status projection, providers.
- `cli-projects` — `bf projects list --json`, `bf projects create <name> --json [--seed-demo]`,
  `bf projects archive <id>`.
- `cli-idea` — `bf idea "<prompt>" --json [--project <id>]` runs the brainstorm panel and
  returns `brainstorm` + `choiceCard`.
- `cli-decisions` — `bf decisions list --project <id> --status locked|superseded|all --json`,
  `bf decisions lock <title> --summary <text>`, `bf decisions supersede <id> --summary <text>`.
- `cli-cmd` — `bf cmd <type> [payload]` reaches every other RPC command through the same
  validated path.
- `cli-exit-codes` — `3` on unauthorized / unreachable, `2` on a missing argument or unknown
  flag, `1` on a domain failure.
- `cli-human-mode` — the same commands without `--json` print aligned columns with no escape
  codes (`--no-color`, or `NO_COLOR` in the environment).

## How to get to it (user POV)

- `bf --help`, `bf <group> --help`, `bf <command> --help` — usage at any depth.
- `bf health --json`, `bf status --json`, `bf projects create "My App" --json`,
  `bf idea "notes app" --json`, `bf decisions list --project <id> --json`.
- Any shell an agent runs: `BOT_FACTORY_URL` and `BOT_FACTORY_TOKEN` in the environment, or
  `--daemon-url` / `--token` flags.

## Driving it with verify_api_harness.ts

Preconditions:

- `doctor` passes for an instance this run launched.
- Run every command with `BOT_FACTORY_URL` and `BOT_FACTORY_TOKEN` from the harness state, and
  `cwd` at the repo root. Do **not** pass `--token`; it lands in the process argv.
- A project exists (`ensureProject`). `bf idea` needs one only to attach the plan.

```bash
H=.vibe/skills/verify-bot-factory-api/scripts/verify_api_harness.ts
bun $H launch --out docs/verification/api-cli-proof
bun $H doctor
bun $H drive agent-cli-json-surface
bun $H cleanup
```

The harness runs each command as
`bun apps/cli/src/bin.ts <args> --json` and records argv, exit code, stdout, stderr.

- **Health.** `bf health --json`. Expect exit `0`, one parseable document, `ok: true`,
  `daemonUrl` equal to the instance URL, and no `\u001b[` anywhere in stdout.
- **Bad token.** `bf projects list --json --no-auto-start` with `BOT_FACTORY_TOKEN` set to a
  wrong value. Expect exit `3` and `code: "unauthorized"`.
- **Unreachable.** `bf health --json --no-auto-start` with `BOT_FACTORY_URL=http://127.0.0.1:1`.
  Expect exit `3` and `code: "daemon_unreachable"`.
- **Usage error.** `bf projects create --json` with no name. Expect exit `2`,
  `error: "missing_argument:<name>"`.
- **List.** `bf projects list --json`. Expect exit `0` and the isolated project's ID in
  `projects`.
- **Create.** `bf projects create "Verify CLI Project" --json --seed-demo`. Expect exit `0`,
  `project.id`, and a slugified `slug`.
- **Idea.** `bf idea --json --project <id> "a verification surface for the CLI"`. Expect exit
  `0`, a non-empty `brainstorm.planMarkdown`, and a `choiceCard`.
- **Decisions.** `bf decisions list --project <id> --status all --json`. Expect exit `0` and at
  least one decision — the ledger entries the HTTP drives wrote.
- **Status.** `bf status --json`. Expect exit `0`, `goals` as an array, and a `status` object.
- **Human mode.** `bf health --no-color`. Expect exit `0`, a `daemon` line, and no escape
  codes.

## Gotchas

- Global flags work before or after the subcommand (`bf --json health` == `bf health --json`).
  Only flags the command itself declares are left for the command, so passing `--json` twice is
  harmless and passing `--project` to a command that does not declare it is a usage error.
- A command that fails in machine mode prints `{ ok: false, code, error }` and exits non-zero.
  Do not read `ok: false` with exit `0` as a pass — assert both.
- Exit `3` covers two different situations: nothing healthy answered
  (`daemon_unreachable`), or the daemon answered `401`/`403` (`unauthorized`). Read `code`, not
  the number, when the distinction matters.
- `GET /api/health` is open, so a **wrong token still answers `health`**. Auth failures only
  surface on a protected command. Do not test the auth contract with `bf health`.
- `bf` auto-starts a daemon on the default loopback (`127.0.0.1:4310`) when nothing answers
  there. Always pin `BOT_FACTORY_URL` at the isolated instance, and add `--no-auto-start` on any
  deliberately-unreachable check, or the CLI will happily spawn a second daemon.
- Passing `--token` on the command line puts the secret in `ps` and in shell history. Prefer
  `BOT_FACTORY_TOKEN`.
- The CLI never prints the token, but the daemon's startup log does
  (`…/?token=<token>`). That log only lands in proof after `scrubText`, which is why `prove`
  re-scans the directory for the token shape.
- `--ndjson` exists for streaming commands (`chat send --stream`); `--json` on the same command
  collects a bounded window instead. Do not use `--json` to prove streaming completeness.
