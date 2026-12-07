# Human Saturn TUI surface

`bf tui` is the operator's terminal console: an alternate-screen frame with a Saturn banner, the
stream, the bot roster, the task board, the decision ledger and the system status, in five
themes led by Classic Blue ("aggressive white on deep space navy"). The frame is laid out on
plain text widths and colourised afterwards, so the same state renders at a fixed geometry with
or without colour — which is what makes it verifiable without a human at the keyboard.

## Sub-features

- `tui-tty-guard` — on a pipe, `bf tui` exits `2` and prints how to get machine output instead
  of writing escape sequences into the pipe.
- `tui-banner` — the Saturn hero banner, header mark and celestial glyphs.
- `tui-themes` — `classic-blue`, `catppuccin`, `tokyo-night`, `monochrome`, `terminal`;
  `ctrl-t` cycles, `/theme [name]` sets.
- `tui-views` — Chat, Bots, Tasks, Decisions, Status tabs (`ctrl-1`…`ctrl-5`, or
  `/chat`, `/bots`, `/tasks`, `/decisions`, `/status`).
- `tui-live-state` — `global:status`, `chat:meta`, `project:<id>:board` and
  `project:<id>:previews` frames update the status line, bot list, tasks and decisions.
- `tui-nocolor` — with `--no-color` (or `NO_COLOR`) the frame is pure text and every line's
  visible width fits the terminal.
- `tui-ansi` — with colour, the frame is styled but the visible geometry is unchanged.

## How to get to it (user POV)

- `bf` with no arguments, or `bf tui`, in a real terminal.
- `bf tui --theme classic-blue`, `bf --theme monochrome tui`, or press `ctrl-t` inside the app.
- `bf tui --no-color` for a monochrome session; `NO_COLOR=1 bf tui` does the same.
- Inside the app: `/help` for the keybinding overlay, `/idea <prompt>`, `/diff`, `/quotas`,
  `ctrl-c` (or `/quit`) to leave and restore the terminal.

## Driving it with verify_api_harness.ts

Preconditions:

- `doctor` passes for an instance this run launched.
- For the frame half, the harness imports the real modules from `apps/cli/src`
  (`tui/renderer.ts`, `tui/state.ts`, `themes/ansi.ts`) — there is no separate TUI build.
- A project exists (`ensureProject`), so `global:status` and `project:<id>:previews` carry data.

```bash
H=.vibe/skills/verify-bot-factory-api/scripts/verify_api_harness.ts
bun $H launch --out docs/verification/api-cli-proof
bun $H doctor
bun $H drive human-saturn-tui-surface
bun $H cleanup
```

- **The guard.** `bf tui` with piped stdin/stdout (`spawnSync`, no TTY). Expect exit `2` and
  stderr containing `the interactive TUI needs a terminal on stdin and stdout`.
- **Live frames.** Mint a WS ticket, subscribe to `global:status` and
  `project:<id>:previews`, `PUT` a small `plans/verify-tui-probe.md` artifact, collect the raw
  frames for ~700 ms, and write them to `features/human-saturn-tui-surface/02-live-ws-frames.jsonl`.
- **Render.** For each theme in `classic-blue`, `monochrome` and each view in `chat`, `status`:
  `createInitialTuiState({ theme })`, feed every captured frame through `applyWsFrame`, set
  `view`, then `renderFrame(state, 100, 30, { noColor })` twice — `noColor: true` and
  `noColor: false`.
- **Assert the contract.** Per frame: `lines.length === 30`; `visibleWidth(line) <= 100` for
  every line; the banner text (`F A C T O R Y` at 100 columns) is present; the `noColor` render
  has no `\u001b[` while the ANSI render has it; the state is `connected` and the status line is
  no longer `not connected` once the live snapshot is applied.
- **Read the frames.** `features/human-saturn-tui-surface/frames/<theme>-<view>-<mode>.txt`,
  with `frames/manifest.json` recording rows, max visible width, and every boolean above.

## Gotchas

- The TUI refuses a non-TTY before touching the terminal, so a piped run tells you nothing about
  the layout. Frame proof comes from `renderFrame`, which is pure: same state, size and options
  produce the same bytes.
- `renderFrame` is the only renderer. Do not screenshot a terminal emulator and call it
  evidence; the ANSI file plus the measured geometry is stronger and diffable.
- Visible width must be measured with `visibleWidth` from `themes/ansi.ts` — `line.length` counts
  escape bytes and reports a false overflow.
- The banner is state-dependent: at 100 columns with an empty stream you get the hero banner;
  once the stream has entries the banner is replaced by them. `saturnVisible` fails for the wrong
  reason if a drive appends chat before rendering.
- Theme cycling wraps in `THEME_ORDER`; `--theme` accepts only the five IDs
  (`classic-blue`, `catppuccin`, `tokyo-night`, `monochrome`, `terminal`). An unknown name is
  ignored, leaving the default.
- `NO_COLOR` in the environment forces `--no-color`, so an ANSI assertion fails in a shell that
  exports it. Clear it for the styled capture.
- The live frames are only as good as what the daemon published: a fresh instance publishes a
  `snapshot` with `seq: 0` and no bots, which renders correctly but proves less. Create the
  project and write one artifact first.
- The TUI holds the alternate screen and raw mode. Never drive it in a loop that leaves a
  terminal in raw mode; the harness spawns it only for the guard check and never with a TTY.
