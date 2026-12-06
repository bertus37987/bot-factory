# Bot Factory Studio v2.6: Design System

The canonical visual standard for every screen in this repo. Read this before touching UI.

Exact token values, paste-ready CSS and every verified contrast figure live in
`C:\Users\willy\scratch\taste_extract\UNIFIED_TASTE_SPEC.md`. This file holds the reasoning and
the rules. Where the two disagree, the spec wins on values and this file wins on intent.

```
Design read:  a dense agent-orchestration workbench for builders who keep it open all day,
              with a warm-obsidian, machined, monochrome-plus-ember language,
              leaning toward hand-authored CSS variables + Geist + a real CSS spring
Dials:        DESIGN_VARIANCE 4   MOTION_INTENSITY 3   VISUAL_DENSITY 8
```

Density 8 is what makes mono chrome read as machinery instead of as decoration. Motion 3 is what
keeps a tool you stare at for eight hours calm. Variance 4 rejects the centred hero and the three
equal cards in favour of the workbench split.

---

## 1. The premise

Bot Factory is not a landing page and not a dashboard. It is a workbench where a person supervises
several agents at once. That single fact decides everything below.

Four measured references set the standard. Nothing here is invented taste:

| Source | What it gives | What it does not |
| --- | --- | --- |
| Raycast | the atmospheric canvas, the 4-step OKLab surface ladder, bipolar grain, `--spring-1` as a real damped spring, specular inset stacks, ember used as a label and never as a fill | Inter, Instrument Serif, panels above 12px radius, hover that lifts |
| Grok Bot | warm near-black ground, two chat lanes with no tails, the floating pill composer, the white pill that dims on hover, bot proposes and human approves | its violet legacy tokens, pure white panels, a second accent |
| OpenBot | teammates as people, squircle identity blobs, one-line previews, the unread corner badge, the mono micro-label ladder, blur-in entry, one paper band per view | its violet hero accent, Inter, the metallic price bevel |
| Cursor | the hairline workbench split, mono chrome for machinery, state groups with counts, the 4px dot for live state only, colour-only hover at 150ms | cool zinc greys, pure black fills, a box with both a border and a shadow |

Two worlds share one grammar. **Main Agent** is airy editorial density: the conversation is the
page. **Bots** is compact workbench density: group chat and artifacts. Same tokens, same radii, same
icon craft, different `--density-*` values. The grammar never splits, only the rhythm.

**The anti-slop thesis:** hierarchy comes from ink level, surface luminance and one hairline.
Colour is spent only on who is speaking and on live state. A screen is finished when removing
anything would lose information, not when adding anything would fill space.

---

## 2. Surfaces

Warm obsidian is the default (`[data-theme="vanta"]`). Warm paper is the alternative
(`[data-theme="light"]`), built for parity rather than as an inversion. Inverting a dark ladder
channel by channel produces washed grey, which is why both themes were authored independently and
then checked against the same contrast floors.

### The dark ladder, four steps

| Token | Value | OKLab L | Job |
| --- | --- | --- | --- |
| `--bg-canvas` | `#0c0c0d` | 0.1548 | page, stream, workbench ground |
| `--bg-surface` | `#131211` | 0.1830 | rail, drawer, panel, composer well |
| `--bg-surface-subtle` | `#181716` | 0.2054 | card, bubble, diff header |
| `--bg-elevated` | `#201f1d` | 0.2396 | modal, popover, inset well, chip |

Four steps roughly 0.025 L apart. That spacing is why the ladder reads as depth instead of as four
unrelated darks. Keep the deltas if you ever re-derive the hexes.

Every step is warm: red is the highest channel in all four. `#0b0b10`, the value this system
replaces, has blue five above red, which is the cool tint that makes a dark UI look like a default
theme rather than a designed one.

### The light ladder, four steps

| Token | Value | OKLab L | Job |
| --- | --- | --- | --- |
| `--bg-canvas` | `#f8f7f5` | 0.9763 | page |
| `--bg-surface` | `#f2f1ee` | 0.9581 | rail, drawer, panel |
| `--bg-surface-subtle` | `#eae8e4` | 0.9314 | card, bubble |
| `--bg-elevated` | `#ffffff` | 1.0000 | modal, popover, chip |

Warm paper, not white. `#f8f7f5` against `#ffffff` elevated is the 1.07 step that makes an elevated
surface read as lifted without any shadow at all.

### Rules

- **A surface separates with a fill step or a hairline, never both.** A card that has a border and a
  shadow is the most common way a panel gets ugly, and it is banned.
- **Hairlines are alpha white, never a grey.** `rgba(255, 255, 255, 0.06)` inside a panel,
  `0.10` between panels, `0.18` to divide hard. In light mode they are alpha near-black at
  `0.06 / 0.12 / 0.22`.
- **`--border-control` is the only border that means something is interactive.** Dark is
  `rgba(255, 255, 255, 0.36)`, light is `#7d7869`. Both clear 3.28:1 and 3.60:1 at worst, so an
  input edge is discoverable on every surface (WCAG 1.4.11).
- **Shadows are for things that float.** Modal, popover, toast, a window over imagery. Three tokens
  exist and no component invents a fourth.
- **Glass belongs to chrome that floats over content.** Rail, header, popover, modal. Never a
  scrolling column, and blur never above 24px.
- **No pure `#000000` and no plain grey.** The darkest value in the system is `#0c0c0d`.

---

## 3. Colour

### Zero violet

Not one violet, purple, indigo, plum or lavender value ships. The current `--canvas-ambient` dark
gradients carry `rgba(122, 112, 164, ...)` and `rgba(74, 104, 148, ...)`, and
`--bubble-artist-accent` carries `#c084fc`. All three are leftovers and all three are replaced.

Violet is the single most common way this aesthetic gets copied wrong. Raycast's own bloom drifts
plum in its dim falloff, and 66% of its low-luminance chromatic pixels have blue above red. The warm
body is worth keeping; the cool tip is not.

### Four inks

`--ink-primary`, `--ink-secondary`, `--ink-muted`, `--ink-faint`, and nothing else. Every one clears
AA on every surface in its theme:

| Ink | Dark | Worst dark ratio | Light | Worst light ratio |
| --- | --- | --- | --- | --- |
| primary | `#f7f6f4` | 15.25 | `#1a1917` | 14.36 |
| secondary | `#c4c1bc` | 9.18 | `#3a3730` | 9.70 |
| muted | `#a5a29d` | 6.47 | `#524e47` | 6.76 |
| faint | `#8f8c87` | 4.92 | `#66625b` | 4.96 |

This is deliberately stricter than the references. Raycast's third ink measures 3.75:1 and therefore
labels nothing; Cursor's faint ink is 40% alpha. Here the faintest ink still carries AA body text, so
a placeholder, a timestamp and a disabled caption are all legible without a judgement call.

Hierarchy is ink level, size and weight. Never a fourth grey invented at the component layer.

### The one accent: ember

`--accent-orange` is `#e05324` dark and `#b8431a` light. It is a dot, a 2px rule, a badge ring, a
focus ring, a 12px label. It is never a large fill and never a call to action.

The pairing rule that makes it safe:

- Ember as a **fill carrying dark ink** `#111112` measures 4.88:1. Allowed.
- Ember as a **fill carrying white** measures 3.87:1 and is **banned**. This is the pair everyone
  reaches for. When white text must sit on ember, use the light value `#b8431a`, which measures
  5.45:1.
- Ember as **text** is allowed on canvas, surface and subtle. On `--bg-elevated` it measures 4.26:1,
  so there it is a ring or a dot only, or 18px-plus.

### The primary action is monochrome

The rule that separates this system from generated work: **`.btn.accent` renders a monochrome
pill.** Light fill with near-black ink in dark mode, near-black fill with off-white ink in light
mode, and it **dims on hover** rather than brightening. Grok, OpenBot and Raycast all do this, and
it is the most transferable idea in the four sheets.

| State | Dark | Light |
| --- | --- | --- |
| rest | `#111112` on `#f2f2f2`, 16.86:1 | `#f6f6f5` on `#141414`, 17.04:1 |
| hover | `#111112` on `#e2e2e2`, 14.57:1 | `#f6f6f5` on `#262626`, 13.99:1 |
| active | `#111112` on `#d8d8d8`, 13.24:1 | `#f6f6f5` on `#333333`, 11.68:1 |

One primary action per view. Two CTAs with the same intent on one screen is a defect, not a choice.
Secondary is a hairline pill on the ground. Tertiary is text that gains ink and moves nothing.

### Role identity, seven hues, zero violet

| Role | Dark | Light | Reads as |
| --- | --- | --- | --- |
| Orchestrator | `#e8b45a` | `#8a5a10` | warm amber |
| Team Lead | `#c9764a` | `#8c3f18` | burnt copper |
| Builder | `#5cc8d8` | `#0f6172` | crisp cyan |
| Artist | `#ff6363` | `#a8221c` | warm coral, with `#e0453a` for a deeper fill |
| Research | `#2dd4bf` | `#0f6b60` | teal patina |
| Verifier | `#9aa3ad` | `#3f4650` | slate titanium, with `#34d399` for a pass |
| Cub | `#c9c3b8` | `#5a544a` | warm silver |

Every hue clears 4.5:1 on all four surfaces of its theme (worst case: Team Lead 4.84 dark,
Orchestrator 4.83 light). A role label may therefore be set in its own hue at any size, on any
surface, without a contrast argument.

A role bubble is an 8% tint of its hue over `--bg-surface`, carrying `--ink-primary` text. All seven
measure 13.6:1 or better.

**The human lane is the one light pill in a dark room.** `--bubble-user-bg: #f2f2f2` with `#111112`
ink in dark mode, inverted in light. That is Grok's move and it is the best one on its page: you can
find your own messages from across the room.

### Status

Four states, all warm or cool-neutral, all clearing 4.5:1 on their own 12% tint: active cyan 7.73 /
5.25, success emerald 7.94 / 4.88, warning amber 7.98 / 5.14, danger coral 5.54 / 5.24 (dark /
light). The light warning ink is `#7d5108` because `#8a5a10` measured 4.47. Do not brighten it back.

Status colour appears on a pill, a verdict, a live dot or a ring. It never fills a panel.

---

## 4. Typography

One grotesque plus one mono. No serif, no second display family, no Inter.

```css
--font-sans: "Geist Variable", "Geist", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
--font-mono: "JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
```

Both are already installed (`@fontsource-variable/geist`, `@fontsource/jetbrains-mono`) and bundled
locally with `font-display: swap`. No CDN, no Google Fonts link. `main.tsx` must import the Geist
and JetBrains Mono faces and stop importing `@fontsource/inter`; the Inter dependency may stay
unused.

Geist is the right swap for all four references: OpenBot and Grok both swap to it, Cursor already
uses it, and it is near-Inter in metrics so nothing re-wraps while no longer being the AI default.

### Scale

| Token | Size / line | Tracking | Weight | Job |
| --- | --- | --- | --- | --- |
| `--text-hero` | 44 / 1.12 | -0.028em | 500 | empty-state hero, one per view at most |
| `--text-display` | 30 / 1.12 | -0.028em | 500 | section display |
| `--text-xl` | 22 / 1.28 | -0.018em | 500 | panel headline, paper-band headline |
| `--text-lg` | 17 / 1.28 | -0.018em | 500 | card title |
| `--text-prose` | 15 / 1.62 | 0 | 400 | conversation prose, capped at 62ch |
| `--text-base` | 14 / 1.55 | 0 | 400 | default body, list rows |
| `--text-sm` | 13 / 1.4 | 0 | 500 | UI label, button, chip |
| `--text-xs` | 12 / 1.4 | 0 | 400 | meta, timestamp, subline |
| `--text-2xs` | 10 / 1.0 | +0.10em, uppercase | 600 | mono micro-label only |

The signature is the pair: a 500-weight display with tight negative tracking, and a 10px mono label
at 600 with `+0.10em`, uppercase. Heavy display weights and default tracking kill it. OpenBot's
display is 500 at -0.040em, Grok's is 500 at -0.005em, Cursor's headings never gain weight at all.
-0.028em is the honest middle for a workbench that runs 22px headings rather than 66px ones.

### Rules

- **No heading above weight 500.** 600 exists for the 10px mono micro-label and nothing else. A
  bold lead line is the tell that a heading was set by default rather than by decision.
- **Small text gains positive tracking, large text gains negative.** 10px sits at +0.10em, 14px at
  0, 30px and up at -0.028em. Getting this backwards is what makes a type scale look assembled.
- **Mono is for machinery.** Window titles, row labels, timings, counters, paths, commands, stage
  lines, micro-labels. Prose is never mono.
- **`font-variant-numeric: tabular-nums` on every number that can change.** Counters, timers,
  timestamps, diffs, token counts. Proportional digits make a live counter jitter.
- **Prose is capped at 62ch** and set at `--ink-secondary`, never at primary. Only a lead line gets
  full ink.
- **The mono micro-label appears at most once per panel** and is not a caption for something the
  reader can already see. No section numbering, no `01 / 04` on rows, no version stamps.

---

## 5. The atmospheric canvas

The single most identifying thing about this system, and the cheapest to get wrong.

Raycast's taste is a split: a cool, near-black ground with a warm light source on it. That split is
carried onto a warm ground here, because the four references are three-to-one warm and because a
cool dark UI reads as a default theme.

```css
--canvas-ambient:
  radial-gradient(1100px 720px at 18% -14%, rgba(215, 42, 42, 0.10), transparent 62%),
  radial-gradient(900px 620px at 88% 4%, rgba(224, 83, 36, 0.07), transparent 66%),
  radial-gradient(760px 560px at 62% 116%, rgba(215, 201, 175, 0.05), transparent 64%),
  #0c0c0d;
```

Three sources: Raycast's measured ember `#d72a2a`, this system's ember `#e05324`, and Raycast's
measured amber `#d7c9af`. No violet anywhere in the falloff.

**The last item must be the canvas hex.** `background: var(--canvas-ambient)` then computes a real
`background-color` plus real `radial-gradient` layers, which is exactly what the source test and the
e2e assertion both read.

**The bloom is static.** Raycast's ambient does not drift, and inventing a slow pan to make it feel
alive is the wrong instinct. The render is the animation.

**Grain is a fixed, pointer-events-none pseudo-element**, opacity 0.035, `mix-blend-mode: overlay`,
140px turbulence tile. In light mode 0.022 with `multiply`, because noise is more visible on paper
and because the noise is bipolar: it darkens as well as lightens, so it must blend rather than
overlay as white specks.

Acceptance target, sampled on a 16x16 patch of empty ground: **mean 8.3, sd 1.5, at least one pixel
at or below 6 and one at or above 11.** Tune opacity until a patch lands there. That one check is
the difference between atmospheric and flat grey.

**`--spring-1` is a real damped spring**, not a bezier: 4.28% overshoot at 40% of the timeline, first
trough at 80%, damping ratio 0.7081, settled by 400ms, equivalent to
`{ stiffness: 773, damping: 39.4, mass: 1 }`. Use it for fills, shadows and surface transitions. It
is the reason a panel feels machined rather than merely animated.

---

## 6. Layout: the workbench split

- **Header is 52px and one line.** No huge agency bar. The project name, the view, the theme toggle,
  the inbox trigger. Nothing wraps.
- **Icon rail is 56px**, glass over the shell, one icon per world, tooltips as accessible names.
- **Side drawer is 248px.** Rows are 44px, two lines maximum, and the row never grows to explain
  itself.
- **Section rhythm is 96 to 112px of vertical air.** Panels carry a hairline and no shadow. Copy
  column about 30%, product panel about 65%, gap 16 to 24px.
- **Headings sit left above their panel.** A centred hero is banned at variance 4. The one permitted
  exception is a paper band, and only one per view.
- **The hairline split is the layout device.** Header, rail, drawer and panel edges are separated by
  one hairline each. Not a box per row, not a card per section.
- **Grid over flex maths.** Never a percentage-width flex row. Mobile collapse is explicit below
  768px in the same component, never assumed.
- **`min-h-[100dvh]`, never `h-screen`.**
- **Density is a token, not a rewrite.** `--density-row-h`, `--density-text`, `--density-pad-*` move
  between Main Agent and Bots. One grammar, two rhythms.

The workbench split has a second shape and it is Cursor's: an **agent state sidebar** of 320px whose
group labels are mono 11px at 55% with the count right-aligned on the same line (`IN REVIEW 3`),
whose rows are 44 to 56px with a 13px title and a 12px live-action subline (`Reading docs`,
`Generating plan`), and whose active row is `--bg-active` at `--radius-lg` with a hairline ring. The
row never explains itself; the subline is the status.

---

## 7. Conversation: the calm teammate

Bot Factory's core surface, and where Grok and OpenBot do their best work. The measure of success is
that a transcript of six agents reads calmly.

- **Two lanes, no tails.** Agent lane left, bubble `--bubble-<role>-bg`, text at 13 to 14px, name
  and timestamp above the bubble. Human lane right, the one light pill, no avatar. No borders on
  bubbles, no gradients, no shadows.
- **The handoff line is the best idea in the four references and it stays.** Centred, 13px,
  `--ink-muted`, with a 1px hairline either side, reading `Atlas handed the task to Forge`.
  Delegation becomes narrative in the transcript instead of a metadata list.
- **Stage lines are mono 12px at `--ink-faint`**, with a 4px dot only while the state is live
  (`Thought 3s`, `Reading 3 files, 1 search`). The dot is the one place a decorative dot is earned.
- **The composer is one floating pill**: `--bg-surface-subtle`, `--radius-pill`, a
  `--border-control` ring at rest, placeholder at `--ink-faint`, two 24px chips bottom-left for mode
  and model, and a filled monochrome circular send. Never a coloured send button.
- **The bot proposes, the human approves.** Under a drafted artifact, one row of two pills: approve
  as the monochrome primary, edit as a hairline ghost. That row is the whole trust story and it sits
  inside the message, not in a toolbar.
- **Teammate rows are people, not channels.** A 40px squircle identity mark at `--radius-control`,
  never a circle, never a letter, never a photo. Name at 13/500 primary, role tag at 12/500 on
  `--bg-elevated`, timestamp at 12 muted right-aligned, one line of the last message at 13 muted and
  truncated. The unread count is an 18px circle on the avatar's bottom-right corner and it is the
  only badge in the row.
- **A tool result is a card**, `--radius-card`, hairline ring, a table whose rules are single
  hairlines at 6%, verdict marks in the status hues, and a segmented footer where the active segment
  is `--bg-elevated`.
- **Thinking orbs, not spinners.** A 20px inline dotted orb beside a live speaker, 64px on the empty
  state, a static 8px ring when idle. State-gated and paused offscreen.
- **Celestial avatars.** The squircle blob with a visor rig and orbit ring, `data-celestial` carrying
  the archetype, one role hue each. Base blocks carry no `animation` and no `will-change`; motion
  arrives only under `[data-status="working"]`, `[data-status="waiting"]` or `:hover`.
- **Do not delete the `.bear-*` rules from `app.css`.** The bear portrait assets are gone and
  `p9` bans the PNGs, but `ui_p8` still asserts the `.bear-eye-group`, `.bear-eye-glance`,
  `.bear-shades-gleam` and `.bear-avatar-wrap` blocks exist with no animation and a reduced-motion
  override. Deleting them fails P8 with nothing in the error pointing at avatars. This is the single
  most likely accidental break in a redesign.
- **Typing indicator** is a pill of three 1.2s dots, opacity 0.35 to 1 with a 3px rise, staggered.
  Measured, keep the 1.2s and the 3px.

---

## 8. Motion

Cursor is right that motion is status, not entrance. In a tool you use daily, entrance animation is a
tax paid on every single view.

| Job | Value |
| --- | --- |
| hover, focus, colour | 150ms, `--ease-state` `cubic-bezier(0.4, 0, 0.2, 1)` |
| press | `transform: scale(0.97)`, 150ms |
| enter, at most one per view | 8px rise plus fade, 360ms, `--ease-enter` |
| fill, shadow, surface | 360ms with `--spring-1` |
| popover, sheet, drawer | transform plus opacity, 360ms, `--ease-enter` |
| thinking orb | 3200ms breath, `--ease-organic`, state-gated |

Rules:

- **Hover changes colour only.** No translate, no lift, no scale. Raycast's rest and hovered captures
  are geometrically identical, and that restraint is the interaction taste.
- **Animate `transform` and `opacity` only.** Never `top`, `left`, `width`, `height`.
- **Nothing idles.** An avatar, orb or indicator animates only under a state attribute or hover.
- **Never `window.addEventListener("scroll", ...)`.** `useScroll`, `ScrollTrigger`,
  `IntersectionObserver` or CSS scroll-driven animations only.
- **Never `scale(0)`.** Start at `scale(0.95)` with `opacity: 0`.
- **`prefers-reduced-motion` is mandatory** and must degrade to the end state, not to an invisible
  start state. The celestial reduced-motion block is the final block in `app.css`; append, and never
  insert above it.

---

## 9. States

Every interactive surface carries all of them. A screen with only its success state is unfinished.

- **Hover:** colour only, 150ms. Gate behind `@media (hover: hover) and (pointer: fine)`.
- **Press:** `scale(0.97)` plus a fill step. Never a colour step alone on a large surface.
- **Focus:** `--focus-ring`, a 2px canvas ring plus a 3.5px ember ring. Visible on keyboard, absent
  on click, never removed.
- **Disabled:** `opacity: 0.45` and no pointer events. Do not invent a separate disabled palette.
- **Loading:** a skeleton shaped like the final layout. No circular spinner, no shimmer across a
  scrolling container.
- **Empty:** composed and actionable, with the hero orb at 64px and one primary action. Never a bare
  centred sentence.
- **Error:** inline next to the field, contextual in a panel, toast only for transient failures.
  Label above the input, error below it, helper text in markup. Placeholder is never a label.

---

## 10. Bans

Each has a grep in the spec's checks section.

- **Zero violet**, in any form, including a violet tint inside a gradient.
- **Zero em-dashes and zero en-dashes.** Hyphen only.
- **No pure `#000000`**, and no plain grey outside the four inks.
- **No box with both a border and a shadow.**
- **No glass on a scrolling container**, and blur never above 24px.
- **No ember CTA**, no ember panel fill, no ember text on an elevated surface.
- **No heading above weight 500.** No serif. No Inter. No second display family.
- **No radius outside the eight tokens.**
- **No hover that moves.**
- **No decorative dot**, no version stamp, no locale strip, no scroll cue, no section numbering, no
  emoji.
- **No wrapped CTA.** No duplicate CTA intent on one page.
- **No hand-rolled SVG icon paths.** One icon family per project.
- **No div-based fake screenshots.** A real component, a real image, or nothing.

---

## 11. Verification

The system ships with its arithmetic checked. Every figure in this document was computed from WCAG
2.x relative luminance with three scripts in `C:\Users\willy\scratch\taste_extract`, all ending
`FAILURES: none`:

- `verify_contrast.mjs`: the four inks against the four surfaces in both themes, the control border,
  the CTA pills, the ember pairs and the role hues.
- `verify_contrast2.mjs`: the per-role bubble tints, the status inks on their own tints, and the
  human lane.
- `verify_contract.mjs`: replays `ui_p7` and `ui_p8`'s own extraction and parsing logic against the
  CSS blocks in the spec, so the contract is proven drop-in rather than claimed to be.

Re-run all three after editing any hex.

The load-bearing results:

- Every dark ink against every dark surface: worst pair **4.92:1**, and dark ink luminance is
  strictly monotonic (0.9222 > 0.5351 > 0.3627 > 0.2635) as `ui_p7` requires.
- Every light ink against every light surface: worst pair **4.96:1**.
- `--border-control` against all four surfaces in each theme: worst **3.28:1** dark, **3.60:1** light.
- Primary pill, all three states, both themes: worst **11.68:1**.
- Every role hue, all four surfaces: worst **4.84:1**.
- Status inks on their own tints: worst **4.88:1**.
- Ember fill with dark ink 4.88:1; ember fill with white 3.87:1 and banned.

### Two e2e literals that this design changes

`tests/ui_e2e_playwright.py` pins two computed canvases by literal string. Both encode the old
cool/violet palette and cannot survive this system:

| Line | Currently asserts | Must become |
| --- | --- | --- |
| `@85-87`, `@104-106` | `rgb(11, 11, 16)` | `rgb(12, 12, 13)` |
| `@99-101` | `rgb(255, 255, 255)` | `rgb(248, 247, 245)` |

`#0b0b10` is the old Dark Glass charcoal whose blue channel sits five above its red, which is the
cool tint this system exists to remove. `#ffffff` as the light canvas is banned by every reference
and destroys the warm paper parity. Update those two literals; nothing else in the suite depends on
them.

Two pre-existing gaps worth knowing, neither caused by this system. `--status-error-ink` is
referenced in components but was never defined; alias it to `--status-danger-ink`. `--bear-accent` is
referenced inside bear-era selectors but never defined; point it at `--role-orchestrator` rather than
deleting the selector, because `ui_p8` still requires those blocks to exist.

```bash
cd C:\Users\willy\Documents\bot-factory-gh
bun test tests/ui_p7_dark_glass_foundation.test.ts tests/ui_p8_radii_motion_perf.test.ts
python tests/ui_e2e_playwright.py   # after the two literals above are updated
```

---

## 12. What a finished screen looks like

One glance test, in order:

1. The ground is warm black with a faint crimson-amber light, and there is grain in it.
2. Nothing is violet.
3. Text hierarchy is four ink levels, and no fifth grey appeared.
4. Exactly one monochrome pill is the loudest action on screen.
5. Colour appears only on identity marks, live dots and verdicts.
6. Panels are separated by hairlines and fill steps, not by boxes with borders and shadows.
7. Numbers are tabular mono, and the mono labels are 10px uppercase at 600.
8. Hovering anything changes colour and nothing else.
9. At most one thing entered with animation.
10. Remove any element on screen and you lose information.
