# Bot-Factory — Style Contract (single source of truth)

> **Status:** Authoritative for the implemented Wave 1–2 design system on branch
> `feat/vanta-omarchy-unified`. Every value below is read from the live code:
> `apps/web/src/styles/tokens.css`, `apps/web/src/styles/partials/*.css`,
> `apps/web/src/bots/BotsInbox.css`, `apps/web/src/bots/TeamsView.tsx`, and
> `apps/web/scripts/style-contract.mjs`. If this file and the code ever disagree,
> the code wins — fix this file, do not invent a third value.
>
> **Enforcement:** `npm run check:style` in `apps/web` (runs
> `scripts/style-contract.mjs`; exit 1 on any off-contract type step, radius,
> motion duration, hex literal, or undefined `var()` outside the token layer).
> Legacy spec docs that contradict this contract are marked SUPERSEDED at the
> top of each file — do not implement from them.

## 1. Themes & surfaces

Two themes via `[data-theme]` on the root: `vanta` (dark, default) and `light`.
The toggle lives in Settings as "Dunkel | Hell" (`studio/SettingsView.tsx`).

Five-step surface ramp (`tokens.css`):

| Token | Dark (`vanta`) | Light | Role |
| --- | --- | --- | --- |
| `--bg-canvas` | `#171717` | `#ffffff` | app background |
| `--bg-surface` | `#1a1a1a` | `#fafafa` | panels |
| `--bg-surface-subtle` / `--bg-block` | `#1b1b1b` | `#f5f5f5` | blocks inside surfaces |
| `--bg-thread` | `#212121` | `#f2f2f2` | chat thread |
| `--bg-elevated` / `--bg-pill` | `#242424` / `#242424` | `#ffffff` / `#efefef` | raised elements, pills |

Plus state overlays `--bg-hover` (5% ink), `--bg-active` (8% ink),
`--bg-overlay`, and studio aliases `--studio-panel` / `--studio-message` /
`--studio-outgoing` (dark `#1a1a1a` / `#212121` / `#242424`; light
`#fafafa` / `#f2f2f2` / `#f5f5f5`).

Ink scale `--ink-primary/secondary/muted/faint`: dark `#ededed` / `#a9a9a9` /
`#8b8b8b` / `#6f6f6f`; light `#171717` / `#525252` / `#737373` / `#a3a3a3`.
Hairlines `--border-subtle/hairline/strong`: dark `#232323` / `#2b2b2b` /
`#3a3a3a`; light `#ececec` / `#e6e6e6` / `#d4d4d4`.

Semantic status (both themes): `--accent-vermilion #ef4444`,
`--accent-amber #f59e0b`, `--accent-mint #22c55e`, each with `-soft`/`-border`
variants, plus `--status-success/warning/danger/active-*` sets. The
`--accent-cobalt*` and `--accent-orange*` aliases map to neutral ink/white —
zero chromatic accent.

Primary CTA (one per surface): `--action-primary-bg/hover/active/fg` — dark
`#ededed` / `#ffffff` / `#d4d4d4` with ink `#171717` (the single white button on
a dark surface); light `#171717` / `#000000` / `#404040` with ink `#ffffff`
(inverted).

## 2. Typography

Root: `html { font-size: 100% }` (`styles/partials/base.css:29-31`) — 16px, so
the rem tokens land on exact px. Six type steps only (`tokens.css`):

| Token | Value | px | Use |
| --- | --- | --- | --- |
| `--text-2xs` | `0.6875rem` | 11px | section label, meta |
| `--text-xs` | `0.75rem` | 12px | time, tool meta, speaker name |
| `--text-sm` | `0.8125rem` | 13px | preview, secondary cell, task line |
| `--text-base` | `0.875rem` | 14px | message text |
| `--text-prose` / `--text-lg` | `0.9375rem` | 15px | surface title, header |
| `--text-xl` / `--text-title` | `1.375rem` | 22px | surface heading |

(`--text-lg` and `--text-title` are aliases of `--text-prose` and `--text-xl`.)
Leading: `--leading-tight 1.25`, `--leading-snug 1.4`, `--leading-normal 1.5`,
`--leading-message` / `--leading-prose 1.6`. Weights `--weight-regular/medium/semibold`
= 400/500/600. Tracking `--tracking-tight/snug/normal/wide` =
`-0.02em / -0.01em / 0em / 0.02em`. Fonts: `--font-sans` (and display/editorial
aliases) = Inter, `--font-mono` = Geist Mono. Message measure
`--measure-prose: 68ch`. No other `font-size` may ship — the gate fails any px
value outside the six steps.

## 3. Motion inventory

Durations (`tokens.css`): `--duration-instant 0ms`,
`--duration-hover` / `--duration-fast 90ms`, `--duration-base 150ms`,
`--duration-slow 220ms`, `--duration-dots 1350ms`. Eases: `--ease-out-quiet
cubic-bezier(0.22, 1, 0.36, 1)`, `--ease-organic cubic-bezier(0.37, 0, 0.63, 1)`.

Six permitted motions — everything else is static:

1. Hover (color / background / border) — 90ms (`--duration-hover` / `--duration-fast`)
2. Press / focus / popover pop-in — 150ms (`--duration-base`)
3. Surface transitions (drawer slide, panel width) — 150/220ms
4. Message / card enter — 220ms (`--duration-slow`)
5. Working dots (busy indicator only, never at rest) — 1350ms (`--duration-dots`)
6. Loading animations (names matching spin / shimmer / dots / pulse-aura) — exempt in the gate

The gate (`style-contract.mjs`) fails any other transition/animation duration.
`prefers-reduced-motion: reduce`: `tokens.css` collapses fast/base/slow to
`0.01ms` and stops the orb breathing; `base.css`, `responsive.css`,
`BotsInbox.css`, `TodoBoardView.css`, `seals.css` additionally set
`animation: none` on decorative elements and `scroll-behavior: auto` on `html`.

## 4. Radii

`--radius-xs 8px`, `--radius-sm 10px`, `--radius-md 12px`, `--radius-lg 14px`,
`--radius-pill 999px`. The gate fails any other `border-radius: Npx` literal and
any raw `999px`/`9999px` spelling outside the token layer.

## 5. Surface rules (chat & teams)

- **One primary CTA per surface** (`--action-primary-*`); every other action is
  a ghost or text button.
- **No own-message bubble**: `.chat-user-prose` (`main-chat.css`) paints
  `background: none; border: none; padding: 0`, max-width 78%; the clock sits in
  the 11px meta row above the text (`.chat-turn-meta.human`). Assistant text is
  likewise flat (`.chat-prose-assistant`).
- **Composer ≤ 54px, one row**: `.pc-card` (`composer.css`) has
  `min-height: 54px` in a single grid row (`+` | input | send); measured 54px at
  1512/1024/390px in both themes.
- **Team bar 32px, borderless**: `.chat-team-bar` (`main-chat.css`) —
  `height: 32px; background: none; border: 0`.
- **Tool log collapsed with duration, max 3 lines collapsed**:
  `bots/TeamsView.tsx` renders the latest step as one `teams-log-line` (or a
  `<details className="teams-log">` summary with `+N` more); every step carries
  its per-step duration from `TimelineItem.durationMs`.
- **Inline "needs you" with deadline**: an escalation renders inline in the bot
  row as `braucht dich` + countdown (`Frist HH:MM` title, elapsed time, or
  `abgelaufen`) with `Ablehnen` (ghost) and `Freigeben` (primary) — no modal, no
  floating pill.
- **German UI copy** across chat/teams surfaces (e.g. `Nachricht an das Team…`,
  `Team öffnen`, `Hauptagent arbeitet…`, `4 Dateien geändert · +62 −48 · 1,2 s`,
  `ruht`, `arbeitet`).
- **Contrast ≥ 4.5:1** for text (Wave 1 measured 72 checks, 0 failures); status
  colors appear only as dots/badges.
- Spacing scale (4px base): `--space-1…10` = 4/8/12/16/20/24/32/40px; density via
  `[data-density="airy"|"compact"]`.
- Focus: `box-shadow: var(--focus-ring)`; elevation `--shadow-popover` /
  `--shadow-modal`; z-scale `--z-base/sticky/popover/modal/toast` = 0/10/30/50/60.

## 6. Open questions

- Boards (`TodoBoardView.css`) still carried sub-11px sizes and English copy at
  the time of writing — Wave 3 Bug Fixer scope; this contract applies there
  unchanged once fixed. Owner: Bug Fixer.
- Dark-only vs. keeping the light theme was left vetoable by the user; both
  themes are currently implemented and mirrored in `tokens.css`. Owner: user.
