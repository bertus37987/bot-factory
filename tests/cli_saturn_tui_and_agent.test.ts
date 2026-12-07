import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CliWritable, CliIo } from "../apps/cli/src/agent/cliRouter";
import { runAgentCli } from "../apps/cli/src/agent/cliRouter";
import { fg, padEndAnsi, stripAnsi, style, truncateAnsi, visibleWidth, wrapText } from "../apps/cli/src/themes/ansi";
import { DEFAULT_THEME_ID, THEMES, THEME_ORDER, getTheme, isThemeId, nextTheme } from "../apps/cli/src/themes/palettes";
import {
  ORBITAL_SPINNER,
  SATURN_BADGE,
  SATURN_BADGE_FRAMES,
  getCelestialGlyph,
  renderHeaderMark,
  renderSaturnBanner,
} from "../apps/cli/src/themes/saturnArt";
import { parseTerminalInput } from "../apps/cli/src/tui/input";
import { renderFrame } from "../apps/cli/src/tui/renderer";
import { redactDaemonUrl } from "../apps/cli/src/daemon/connection";
import {
  appendStreamEntry,
  applyComposerKey,
  applyWsFrame,
  buildSidebarItems,
  createInitialTuiState,
  selectChoiceOption,
  setWorkspaceDiffs,
  toggleDiffFile,
  toggleToolCall,
} from "../apps/cli/src/tui/state";
import type { StreamEntry, ThemeId, TuiState, TuiView } from "../apps/cli/src/types";
import { startBotFactoryDaemon, type BotFactoryApp } from "../apps/daemon/src/index";

setDefaultTimeout(60_000);

/* -------------------------------------------------------------------------- */
/* Harness                                                                     */
/* -------------------------------------------------------------------------- */

const ESC = "\u001b";
/** Built from a string so the pattern itself carries no literal control character. */
const ESCAPE_RE = new RegExp(`${ESC}\\[`);
const VIEWS: TuiView[] = ["chat", "bots", "tasks", "decisions", "status"];

let prevOfflineMock: string | undefined;

interface CapturedIo {
  io: Partial<CliIo>;
  out: () => string;
  err: () => string;
}

/** Captures the CLI's streams in-memory; no `isTTY`, so colour stays off exactly like a pipe. */
function captureIo(): CapturedIo {
  let out = "";
  let err = "";
  const stdout: CliWritable = {
    write: (chunk: string) => {
      out += chunk;
    },
  };
  const stderr: CliWritable = {
    write: (chunk: string) => {
      err += chunk;
    },
  };
  return { io: { stdout, stderr }, out: () => out, err: () => err };
}

/** Parses a `--json` payload, asserting the contract that machine output is pure JSON. */
function parseJsonDocument(raw: string): Record<string, unknown> {
  expect(ESCAPE_RE.test(raw)).toBe(false);
  const parsed: unknown = JSON.parse(raw);
  expect(parsed && typeof parsed === "object" && !Array.isArray(parsed)).toBe(true);
  return parsed as Record<string, unknown>;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

/* -------------------------------------------------------------------------- */
/* Colour helpers                                                              */
/* -------------------------------------------------------------------------- */

interface Hsl {
  hue: number;
  saturation: number;
  lightness: number;
}

/** Minimal sRGB -> HSL so "no violet anywhere" is a computed claim, not a hex blocklist. */
function toHsl(hex: string): Hsl | null {
  const body = hex.trim().replace(/^#/, "");
  if (!/^[0-9a-fA-F]{6}$/.test(body)) return null;
  const r = Number.parseInt(body.slice(0, 2), 16) / 255;
  const g = Number.parseInt(body.slice(2, 4), 16) / 255;
  const b = Number.parseInt(body.slice(4, 6), 16) / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const lightness = (max + min) / 2;
  const delta = max - min;
  const saturation = delta === 0 ? 0 : delta / (1 - Math.abs(2 * lightness - 1));
  if (delta === 0) return { hue: 0, saturation, lightness };
  const raw = max === r ? ((g - b) / delta) % 6 : max === g ? (b - r) / delta + 2 : (r - g) / delta + 4;
  const hue = (raw * 60 + 360) % 360;
  return { hue, saturation, lightness };
}

/** Every `#rrggbb` value a palette declares, keyed by its field name. */
function paletteHexColors(theme: (typeof THEMES)[ThemeId]): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  for (const [key, value] of Object.entries(theme)) {
    if (typeof value === "string" && /^#[0-9a-fA-F]{6}$/.test(value)) out.push([key, value]);
  }
  return out;
}

/* -------------------------------------------------------------------------- */
/* 1. Themes — Human Aggressive White / Classic Blue + four alternates          */
/* -------------------------------------------------------------------------- */

describe("CLI themes: Classic Blue flagship plus four alternates", () => {
  it("rotates exactly five themes and defaults to classic-blue", () => {
    expect(THEME_ORDER).toEqual(["classic-blue", "catppuccin", "tokyo-night", "monochrome", "terminal"]);
    expect(DEFAULT_THEME_ID).toBe("classic-blue");
    expect(getTheme().id).toBe("classic-blue");
    expect(getTheme(undefined).id).toBe("classic-blue");

    const seen: ThemeId[] = [DEFAULT_THEME_ID];
    let cursor: ThemeId = DEFAULT_THEME_ID;
    for (let step = 0; step < THEME_ORDER.length; step += 1) {
      cursor = nextTheme(cursor);
      seen.push(cursor);
    }
    // One full cycle visits every theme in order and wraps back to the flagship.
    expect(seen).toEqual([...THEME_ORDER, "classic-blue"]);
    expect(isThemeId("catppuccin")).toBe(true);
    expect(isThemeId("dracula")).toBe(false);
    // An unknown id must never leave the TUI colourless: it falls back to the flagship.
    expect(getTheme("dracula").id).toBe("classic-blue");
    expect(getTheme(null).id).toBe("classic-blue");
  });

  it("classic-blue is aggressive white on cobalt with zero violet in any channel", () => {
    const palette = THEMES["classic-blue"];
    expect(palette.useAnsi16).toBe(false);
    expect(palette.fg).toBe("#FFFFFF");
    expect(palette.starBright).toBe("#FFFFFF");
    expect(palette.accentFg).toBe("#FFFFFF");
    expect(palette.accent).toBe("#2563EB");
    expect(palette.borderStrong).toBe("#2563EB");

    const violets = paletteHexColors(palette).filter(([, hex]) => {
      const hsl = toHsl(hex);
      if (!hsl) return false;
      // Violet/purple band with real chroma: low-chroma navy backgrounds are not violet.
      return hsl.saturation >= 0.35 && hsl.hue >= 250 && hsl.hue <= 305;
    });
    expect(violets).toEqual([]);
    expect(palette.description.toLowerCase()).toContain("zero purple");
  });

  it("the four alternates keep their documented identity and stay violet-free", () => {
    const catppuccin = THEMES.catppuccin;
    expect(catppuccin.useAnsi16).toBe(false);
    expect(catppuccin.bg).toBe("#1e1e2e");
    expect(catppuccin.accent).toBe("#89b4fa");
    expect(catppuccin.label).toContain("Catppuccin");

    const tokyo = THEMES["tokyo-night"];
    expect(tokyo.useAnsi16).toBe(false);
    expect(tokyo.bg).toBe("#1a1b26");
    expect(tokyo.accent).toBe("#7aa2f7");
    expect(tokyo.success).toBe("#9ece6a");

    const mono = THEMES.monochrome;
    expect(mono.useAnsi16).toBe(false);
    expect(mono.fg).toBe("#ffffff");
    expect(mono.accent).toBe("#ffffff");
    // Monochrome means monochrome: every ink is a gray (r == g == b).
    const monoInks = paletteHexColors(mono).filter(([key]) => !["bg", "bgSubtle", "bgActive"].includes(key));
    expect(monoInks.length).toBeGreaterThan(0);
    for (const [, hex] of monoInks) {
      const body = hex.slice(1).toLowerCase();
      expect(body.slice(0, 2)).toBe(body.slice(2, 4));
      expect(body.slice(2, 4)).toBe(body.slice(4, 6));
    }

    for (const id of THEME_ORDER) {
      const palette = THEMES[id];
      expect(palette.id).toBe(id);
      expect(palette.label.length).toBeGreaterThan(0);
      expect(palette.description.length).toBeGreaterThan(0);
      if (palette.useAnsi16) continue;
      const violets = paletteHexColors(palette).filter(([, hex]) => {
        const hsl = toHsl(hex);
        return Boolean(hsl && hsl.saturation >= 0.35 && hsl.hue >= 250 && hsl.hue <= 305);
      });
      expect({ id, violets }).toEqual({ id, violets: [] });
    }
  });

  it("terminal theme uses ANSI-16 names, never truecolor hex", () => {
    const terminal = THEMES.terminal;
    expect(terminal.useAnsi16).toBe(true);
    const hexValues = paletteHexColors(terminal);
    expect(hexValues).toEqual([]);
    expect(terminal.fg).toBe("default");
    expect(terminal.bg).toBe("default");
    expect(terminal.accent).toBe("blue");
    expect(terminal.success).toBe("green");
    expect(terminal.danger).toBe("red");
  });

  it("ANSI helpers translate palettes, measure wide glyphs, and honour noColor", () => {
    expect(fg("#2563EB")).toBe("\u001b[38;2;37;99;235m");
    expect(fg("blue", true)).toBe("\u001b[34m");
    expect(fg("#2563EB", false, true)).toBe("");
    expect(fg("default", true)).toBe("\u001b[39m");

    const deep = "\u001b[34m";
    expect(stripAnsi(`${deep}red\u001b[0m`)).toBe("red");
    expect(visibleWidth(`${deep}bold\u001b[0m`)).toBe(4);
    // Braille/box glyphs are one cell; CJK is two, so width is not `.length`.
    expect(visibleWidth("日本")).toBe(4);
    expect(visibleWidth(SATURN_BADGE)).toBe(5);

    const truncated = truncateAnsi(`${deep}abcdefghij\u001b[0m`, 5);
    expect(visibleWidth(truncated)).toBe(5);
    expect(stripAnsi(truncated)).toBe("abcde");

    expect(visibleWidth(padEndAnsi("ab", 5))).toBe(5);
    expect(wrapText("alpha beta gamma delta", 10)).toEqual(["alpha beta", "gamma", "delta"]);
    for (const line of wrapText("one two three four five six seven eight", 7)) {
      expect(visibleWidth(line)).toBeLessThanOrEqual(7);
    }

    expect(style("x", { fg: "#FFFFFF", bold: true })).toBe("\u001b[1m\u001b[38;2;255;255;255mx\u001b[0m");
  });
});

/* -------------------------------------------------------------------------- */
/* 2. Saturn banner + celestial glyphs                                          */
/* -------------------------------------------------------------------------- */

describe("Saturn banner and celestial emblems stay aligned at every width", () => {
  it("renders exact-width rows at 120, 88, 60 and 40 columns", () => {
    const palette = THEMES["classic-blue"];
    const expectations: Array<{ width: number; rows: number }> = [
      { width: 120, rows: 13 },
      { width: 88, rows: 13 },
      { width: 60, rows: 11 },
      { width: 40, rows: 4 },
    ];

    for (const { width, rows } of expectations) {
      const plain = renderSaturnBanner(width, palette, 0, true);
      expect({ width, rows: plain.length }).toEqual({ width, rows });
      for (const line of plain) {
        expect(visibleWidth(line)).toBe(width);
        expect(ESCAPE_RE.test(line)).toBe(false);
      }

      // Coloured output is byte-different but cell-identical: ANSI never shifts the layout.
      const coloured = renderSaturnBanner(width, palette, 7, false);
      expect(coloured).toHaveLength(rows);
      expect(coloured.some((line) => ESCAPE_RE.test(line))).toBe(true);
      for (const line of coloured) expect(visibleWidth(line)).toBe(width);
    }
  });

  it("is deterministic per (width, tick) and never overflows degenerate widths", () => {
    const palette = THEMES["classic-blue"];
    expect(renderSaturnBanner(88, palette, 3, true)).toEqual(renderSaturnBanner(88, palette, 3, true));
    expect(renderSaturnBanner(88, palette, 3, true)).not.toEqual(renderSaturnBanner(88, palette, 9, true));

    for (const width of [1, 2, 20, 44, 59, 60, 87, 88, 200]) {
      for (const line of renderSaturnBanner(width, palette, 0, true)) {
        expect(visibleWidth(line)).toBe(width);
      }
    }
    // A non-finite width degrades to the 80-column default instead of throwing.
    expect(renderSaturnBanner(Number.NaN, palette, 0, true).length).toBeGreaterThan(0);
    // The banner carries the product name at usable widths (letter-spaced in the hero layout).
    expect(renderSaturnBanner(88, palette, 0, true).join("\n").replace(/\s+/g, "")).toContain("BOTFACTORY");
  });

  it("status-bar mark is a calm static badge when idle and animates when working", () => {
    const palette = THEMES["classic-blue"];
    expect(SATURN_BADGE).toBe("-(@)-");
    for (const frame of SATURN_BADGE_FRAMES) expect(visibleWidth(frame)).toBe(5);
    expect(new Set(ORBITAL_SPINNER).size).toBe(ORBITAL_SPINNER.length);
    for (const glyph of ORBITAL_SPINNER) expect(visibleWidth(glyph)).toBe(1);

    expect(renderHeaderMark(palette, 0, false, true)).toBe("-(@)-");
    expect(renderHeaderMark(palette, 1, false, true)).toBe("-(@)-");
    expect(renderHeaderMark(palette, 5, false, true)).toBe("-(@)-");
    const busy = renderHeaderMark(palette, 0, true, true);
    expect(busy).toContain(SATURN_BADGE_FRAMES[0] ?? "");
    expect(busy).toContain(ORBITAL_SPINNER[0] ?? "");
    expect(renderHeaderMark(palette, 1, true, true)).not.toBe(busy);
    expect(ESCAPE_RE.test(renderHeaderMark(palette, 2, true, false))).toBe(true);
  });

  it("maps every celestial role, and only 'working' animates", () => {
    const roles: Array<{ role: string; body: string; label: string; idle: string; busy: string }> = [
      { role: "orchestrator", body: "SUN", label: "ORCHESTRATOR", idle: "(*)", busy: "(+)" },
      { role: "designer", body: "EARTH", label: "DESIGNER", idle: "(e)", busy: "(o)" },
      { role: "builder", body: "MARS", label: "BUILDER", idle: "(m)", busy: "(>)" },
      { role: "team-lead", body: "JUPITER", label: "TEAM LEAD", idle: "(=)", busy: "(-)" },
      { role: "research", body: "SATURN", label: "RESEARCH", idle: "(@)", busy: "(o)" },
      { role: "subagent", body: "MOON", label: "SUBAGENT", idle: "(c)", busy: "(u)" },
      { role: "verifier", body: "METEORITE", label: "VERIFIER", idle: "/*", busy: "*/" },
    ];

    for (const entry of roles) {
      const idleStates = ["idle", "queued", "paused", ""].map((status) => getCelestialGlyph(entry.role, status, 0));
      for (const glyph of idleStates) {
        expect(glyph.body).toBe(entry.body);
        expect(glyph.label).toBe(entry.label);
        expect(glyph.symbol).toBe(entry.idle);
      }
      // Visual Calm: an idle leader ticks forever without flickering.
      for (let tick = 0; tick <= 40; tick += 1) {
        expect(getCelestialGlyph(entry.role, "idle", tick).symbol).toBe(entry.idle);
      }
      // Working animates on a slow two-frame cadence (6 ticks per frame).
      expect(getCelestialGlyph(entry.role, "working", 0).symbol).toBe(entry.idle);
      expect(getCelestialGlyph(entry.role, "working", 6).symbol).toBe(entry.busy);
      expect(getCelestialGlyph(entry.role, "working", 12).symbol).toBe(entry.idle);
      expect(getCelestialGlyph(entry.role, "working", 18).symbol).toBe(entry.busy);
      for (const alias of ["running", "busy"]) {
        expect(getCelestialGlyph(entry.role, alias, 6).symbol).toBe(entry.busy);
      }
      // Emblems stay inline-safe in tight layouts.
      expect(visibleWidth(entry.idle)).toBeLessThanOrEqual(3);
      expect(visibleWidth(entry.busy)).toBeLessThanOrEqual(3);
    }

    // Aliases fold onto the same body, and unknown roles degrade to a neutral star.
    expect(getCelestialGlyph("Mars", "idle", 0).body).toBe("MARS");
    expect(getCelestialGlyph(" team lead ", "idle", 0).body).toBe("JUPITER");
    expect(getCelestialGlyph("verifier", "idle", 0).body).toBe("METEORITE");
    const fallback = getCelestialGlyph("astronaut", "working", 0);
    expect(fallback.body).toBe("STAR");
    expect(fallback.label).toBe("AGENT");
    expect(fallback.symbol).toBe("(·)");
    expect(getCelestialGlyph("", "idle", 0).body).toBe("STAR");
  });
});

/* -------------------------------------------------------------------------- */
/* 3. Frame invariants across all five views                                   */
/* -------------------------------------------------------------------------- */

/** A realistic stream: collapsed tool call, collapsed diff, an open choice card. */
function populatedState(theme: ThemeId = "classic-blue"): TuiState {
  let state = createInitialTuiState({ theme });
  const streamEntries: StreamEntry[] = [
    {
      id: "entry-assistant",
      ts: Date.now(),
      role: "assistant",
      author: "Saturn",
      text: "Surveying the workspace before the refactor.",
      tools: [
        {
          id: "tool-1",
          name: "bash",
          target: "bun test tests",
          status: "done",
          durationMs: 1_400,
          summary: "All suites green",
          detail: "stdout line 1\nstdout line 2",
          collapsed: true,
        },
      ],
      diffs: [
        {
          path: "apps/cli/src/bin.ts",
          status: "modified",
          additions: 3,
          deletions: 1,
          patch: "@@ -1,3 +1,3 @@\n-old line\n+new line",
          collapsed: true,
        },
      ],
    },
    {
      id: "entry-choice",
      ts: Date.now(),
      role: "system",
      author: "Writer",
      text: "",
      choiceCard: {
        id: "card-1",
        title: "Pick a direction",
        prompt: "Which surface should the CLI ship first?",
        status: "open",
        multiSelect: false,
        options: [
          { id: "opt-tui", label: "Saturn TUI", recommended: true },
          { id: "opt-json", label: "Agent JSON" },
        ],
        selectedOptionIds: [],
      },
    },
  ];
  for (const entry of streamEntries) state = appendStreamEntry(state, entry);
  return {
    ...state,
    composer: "/idea build a CLI",
    cursor: "/idea build a CLI".length,
    connected: true,
    projectName: "CLI Lab",
    bots: [{ id: "agent-1", name: "Saturn", role: "orchestrator", status: "working", model: "provider/model" }],
    tasks: [{ id: "task-1", title: "Wire apps/cli", status: "ready", priority: 1 }],
    decisions: [{ id: "DEC-001", title: "Agents branch on exit codes", summary: "s", category: "architecture", status: "locked" }],
    quotas: [{ provider: "local", exposed: true, statusLabel: "ok", remainingPercent: 72 }],
  };
}

describe("renderFrame invariants across chat, bots, tasks, decisions and status", () => {
  it("emits exactly `rows` lines and never exceeds `cols` cells in any view", () => {
    const sizes: Array<{ cols: number; rows: number }> = [
      { cols: 120, rows: 40 },
      { cols: 96, rows: 30 },
      { cols: 60, rows: 20 },
      { cols: 40, rows: 12 },
      { cols: 24, rows: 6 },
    ];

    for (const view of VIEWS) {
      for (const { cols, rows } of sizes) {
        const state = { ...populatedState(), view };
        const frame = renderFrame(state, cols, rows, { noColor: true });
        expect({ view, cols, rows, lines: frame.lines.length }).toEqual({ view, cols, rows, lines: rows });
        for (const line of frame.lines) {
          expect(visibleWidth(line)).toBeLessThanOrEqual(cols);
          expect(ESCAPE_RE.test(line)).toBe(false);
        }
        // The caret always lands inside the frame on a real line.
        expect(frame.cursorRow).toBeGreaterThanOrEqual(1);
        expect(frame.cursorRow).toBeLessThanOrEqual(frame.lines.length);
        expect(frame.cursorCol).toBeGreaterThanOrEqual(1);
        expect(frame.cursorCol).toBeLessThanOrEqual(cols);
        // The alternate-screen paint covers every row exactly once, then parks the caret.
        expect(frame.ansi).toContain("\u001b[1;1H");
        expect(ESCAPE_RE.test(frame.ansi)).toBe(true);
      }
    }
  });

  it("paints full-width colour frames, and `noColor` strips every escape", () => {
    for (const theme of THEME_ORDER) {
      for (const view of VIEWS) {
        const state = { ...populatedState(theme), view };
        const coloured = renderFrame(state, 100, 28, {});
        const plain = renderFrame(state, 100, 28, { noColor: true });
        expect(plain.lines.join("")).not.toMatch(ESCAPE_RE);
        // `noColor` removes every SGR (colour/weight) code; cursor positioning still has to be
        // emittable, so it is stripped here before asserting the rest is clean.
        const positioningOnly = new RegExp(`${ESC}\\[\\d+;\\d+H`, "g");
        const resetOnly = new RegExp(`${ESC}\\[0m`, "g");
        expect(plain.ansi.replace(positioningOnly, "").replace(resetOnly, "")).not.toMatch(ESCAPE_RE);
        expect(coloured.lines.join("")).toMatch(ESCAPE_RE);
        expect(plain.lines).toHaveLength(28);
        expect(coloured.lines).toHaveLength(28);
        // Coloured rows pad to the full width with background painting; plain rows clip to it.
        for (const line of coloured.lines) expect(visibleWidth(line)).toBe(100);
        for (const line of plain.lines) expect(visibleWidth(line)).toBeLessThanOrEqual(100);
        // The same state renders identically twice: the renderer is pure.
        expect(renderFrame(state, 100, 28, { noColor: true }).lines).toEqual(plain.lines);
      }
    }
  });

  it("collapses tool calls to ▸ and toggles cleanly to ▾ detail", () => {
    const base = { ...populatedState(), view: "chat" as TuiView };
    const collapsed = renderFrame(base, 100, 32, { noColor: true }).lines.join("\n");
    expect(collapsed).toContain("▸ bash");
    expect(collapsed).toContain("bun test tests");
    expect(collapsed).toContain("[done]");
    expect(collapsed).not.toContain("stdout line 1");
    expect(collapsed).not.toContain("All suites green");

    const expandedState = toggleToolCall(base, "entry-assistant", "tool-1");
    const expanded = renderFrame(expandedState, 100, 32, { noColor: true }).lines.join("\n");
    expect(expanded).toContain("▾ bash");
    expect(expanded).toContain("All suites green");
    expect(expanded).toContain("stdout line 1");
    expect(expanded).toContain("stdout line 2");

    // Toggling back returns the exact collapsed frame: the reducer is reversible.
    const recollapsed = toggleToolCall(expandedState, "entry-assistant", "tool-1");
    expect(renderFrame(recollapsed, 100, 32, { noColor: true }).lines).toEqual(renderFrame(base, 100, 32, { noColor: true }).lines);

    // Expansion must not break the layout budget.
    for (const line of renderFrame(expandedState, 60, 24, { noColor: true }).lines) {
      expect(visibleWidth(line)).toBeLessThanOrEqual(60);
    }
  });

  it("renders inline diffs with +, - and @@ markers", () => {
    const base = { ...populatedState(), view: "chat" as TuiView };
    const collapsed = renderFrame(base, 110, 32, { noColor: true }).lines.join("\n");
    expect(collapsed).toContain("▸ apps/cli/src/bin.ts");
    expect(collapsed).toContain("+3");
    expect(collapsed).toContain("-1");
    expect(collapsed).not.toContain("@@");

    const expandedState = toggleDiffFile(base, "entry-assistant", "apps/cli/src/bin.ts");
    const expandedLines = renderFrame(expandedState, 110, 34, { noColor: true }).lines;
    const expanded = expandedLines.join("\n");
    expect(expanded).toContain("▾ apps/cli/src/bin.ts");
    expect(expanded).toContain("@@ -1,3 +1,3 @@");
    expect(expanded).toContain("-old line");
    expect(expanded).toContain("+new line");
    for (const line of expandedLines) expect(visibleWidth(line)).toBeLessThanOrEqual(110);
  });

  it("numbers ChoiceCard options 1-9 and locks the picked one", () => {
    const base = { ...populatedState(), view: "chat" as TuiView };
    const frame = renderFrame(base, 100, 34, { noColor: true }).lines.join("\n");
    expect(frame).toContain("Pick a direction");
    expect(frame).toContain("Which surface should the CLI ship first?");
    expect(frame).toContain("[1] Saturn TUI");
    expect(frame).toContain("[2] Agent JSON");
    expect(frame).toContain("recommended");
    expect(frame).toContain("Press 1-9 to lock choice");
    expect(frame).toContain("single choice");

    const picked = selectChoiceOption(base, 2);
    expect(picked).not.toBeNull();
    const action = picked?.action;
    if (action?.type !== "choice-selected") throw new Error("expected_choice_selected_action");
    expect(action.type).toBe("choice-selected");
    expect(action.card.selectedOptionIds).toEqual(["opt-json"]);
    expect(action.card.status).toBe("answered");
    expect(action.option.id).toBe("opt-json");

    const answered = renderFrame(picked?.state ?? base, 100, 34, { noColor: true }).lines.join("\n");
    expect(answered).toContain("choice locked");
    expect(answered).not.toContain("Press 1-9 to lock choice");

    // Out-of-range digits are ignored rather than resolving to a phantom option.
    expect(selectChoiceOption(base, 3)).toBeNull();
    expect(selectChoiceOption(base, 0)).toBeNull();
  });

  it("pins the composer to the bottom and parks the caret after the typed text", () => {
    for (const view of VIEWS) {
      const state = { ...populatedState(), view, composer: "hello", cursor: 5 };
      const frame = renderFrame(state, 90, 24, { noColor: true });

      const promptRowIndex = frame.cursorRow - 1;
      expect(frame.lines[promptRowIndex] ?? "").toContain("to: #main  ▸ hello");
      // One hint row sits below the prompt, so the composer block is the frame's tail.
      expect(frame.cursorRow).toBe(frame.lines.length - 1);
      expect(frame.cursorCol).toBe(20); // " to: #main  ▸ " (14) + "hello" (5) + 1
      expect(frame.lines[frame.cursorRow] ?? "").toContain("Ctrl+T theme");

      // Empty composer shows the placeholder and keeps the caret at the start.
      const empty = renderFrame({ ...state, composer: "", cursor: 0 }, 90, 24, { noColor: true });
      expect(empty.lines[empty.cursorRow - 1] ?? "").toContain("Message Main Agent");
      expect(empty.cursorCol).toBe(15);

      // A long composer scrolls inside the window instead of overflowing the row.
      const long = renderFrame({ ...state, composer: "x".repeat(300), cursor: 300 }, 40, 12, { noColor: true });
      for (const line of long.lines) expect(visibleWidth(line)).toBeLessThanOrEqual(40);
      expect(long.cursorCol).toBeLessThanOrEqual(40);
    }
  });

  it("renders every view's own content, not a shared placeholder", () => {
    const state = populatedState();
    const bots = renderFrame({ ...state, view: "bots" }, 120, 28, { noColor: true }).lines.join("\n");
    const tasks = renderFrame({ ...state, view: "tasks" }, 120, 28, { noColor: true }).lines.join("\n");
    const decisions = renderFrame({ ...state, view: "decisions" }, 120, 28, { noColor: true }).lines.join("\n");
    const status = renderFrame({ ...state, view: "status" }, 120, 28, { noColor: true }).lines.join("\n");
    const chat = renderFrame({ ...state, view: "chat" }, 120, 28, { noColor: true }).lines.join("\n");

    expect(bots).toContain("Saturn");
    expect(tasks).toContain("Wire apps/cli");
    expect(decisions).toContain("Agents branch on exit codes");
    expect(status).toContain("classic-blue");
    expect(chat).toContain("Surveying the workspace");
    // Proto-06 sidebar surfaces Saturn-9 + numbered channels across all views at >= 92 cols.
    for (const frame of [bots, tasks, decisions, status, chat]) {
      expect(frame).toContain("SATURN-9");
      expect(frame).toContain("[1] #main");
      expect(frame).toContain("[2] #team");
    }
  });
});

/* -------------------------------------------------------------------------- */
/* 4. Terminal input parser                                                    */
/* -------------------------------------------------------------------------- */

describe("parseTerminalInput decodes the real byte streams a terminal sends", () => {
  it("keeps UTF-8 multi-byte characters intact", () => {
    expect(parseTerminalInput(Buffer.from("ü", "utf8"))).toEqual([{ raw: "ü", name: "char", char: "ü" }]);
    expect(parseTerminalInput(Buffer.from("Grüße", "utf8")).map((key) => key.char).join("")).toBe("Grüße");
    expect(parseTerminalInput(Buffer.from("naïve café", "utf8")).map((key) => key.char).join("")).toBe("naïve café");
    // Surrogate pairs survive as one event each.
    const emoji = parseTerminalInput(Buffer.from("🚀", "utf8"));
    expect(emoji).toHaveLength(1);
    expect(emoji[0]?.name).toBe("char");
    expect(parseTerminalInput(Buffer.from("a👍b", "utf8")).map((key) => key.char).join("")).toBe("a👍b");
  });

  it("decodes arrows, Home/End, Delete, PageUp and PageDown", () => {
    expect(parseTerminalInput("\u001b[A").map((key) => key.name)).toEqual(["up"]);
    expect(parseTerminalInput("\u001b[B").map((key) => key.name)).toEqual(["down"]);
    expect(parseTerminalInput("\u001b[C").map((key) => key.name)).toEqual(["right"]);
    expect(parseTerminalInput("\u001b[D").map((key) => key.name)).toEqual(["left"]);
    expect(parseTerminalInput("\u001b[H").map((key) => key.name)).toEqual(["home"]);
    expect(parseTerminalInput("\u001b[F").map((key) => key.name)).toEqual(["end"]);
    expect(parseTerminalInput("\u001b[3~").map((key) => key.name)).toEqual(["delete"]);
    expect(parseTerminalInput("\u001b[5~").map((key) => key.name)).toEqual(["pageup"]);
    expect(parseTerminalInput("\u001b[6~").map((key) => key.name)).toEqual(["pagedown"]);
    // A split chunk of several sequences decodes in order, and a plain space stays a space.
    expect(parseTerminalInput("\u001b[A \u001b[6~").map((key) => key.name)).toEqual(["up", "char", "pagedown"]);
  });

  it("decodes SGR mouse wheel reports", () => {
    expect(parseTerminalInput("\u001b[<64;12;30M").map((key) => key.name)).toEqual(["wheel-up"]);
    expect(parseTerminalInput("\u001b[<65;12;30M").map((key) => key.name)).toEqual(["wheel-down"]);
    // Button-1 click is not a scroll: consumed, never typed into the composer.
    expect(parseTerminalInput("\u001b[<0;12;30M").map((key) => key.name)).toEqual(["unknown"]);
    expect(parseTerminalInput("\u001b[<64;1;1M\u001b[<65;1;1M").map((key) => key.name)).toEqual(["wheel-up", "wheel-down"]);
  });

  it("collects bracketed paste as one literal insertion", () => {
    const pasted = parseTerminalInput("\u001b[200~hello ü\nworld\u001b[201~");
    expect(pasted).toHaveLength(1);
    expect(pasted[0]?.name).toBe("paste");
    expect(pasted[0]?.char).toBe("hello ü\nworld");
    // An unterminated paste keeps the visible text instead of dropping it.
    const partial = parseTerminalInput("\u001b[200~partial text");
    expect(partial).toHaveLength(1);
    expect(partial[0]?.name).toBe("paste");
    expect(partial[0]?.char).toBe("partial text");
  });

  it("maps Ctrl+T and Ctrl+1..Ctrl+5 to the documented shortcuts", () => {
    expect(parseTerminalInput("\u0014").map((key) => key.name)).toEqual(["ctrl-t"]);
    expect(parseTerminalInput("\u001b[49;5u").map((key) => key.name)).toEqual(["ctrl-1"]);
    expect(parseTerminalInput("\u001b[50;5u").map((key) => key.name)).toEqual(["ctrl-2"]);
    expect(parseTerminalInput("\u001b[51;5u").map((key) => key.name)).toEqual(["ctrl-3"]);
    expect(parseTerminalInput("\u001b[52;5u").map((key) => key.name)).toEqual(["ctrl-4"]);
    expect(parseTerminalInput("\u001b[53;5u").map((key) => key.name)).toEqual(["ctrl-5"]);
    // Enter/Tab/Backspace/Escape still decode alongside them.
    expect(parseTerminalInput("\r\t\u007f\u001b").map((key) => key.name)).toEqual([
      "enter",
      "tab",
      "backspace",
      "escape",
    ]);
  });
});

/* -------------------------------------------------------------------------- */
/* 5. Agent CLI against a live, isolated daemon                                */
/* -------------------------------------------------------------------------- */

describe("runAgentCli against a real ephemeral daemon", () => {
  let app: BotFactoryApp;
  let token: string;
  let rootDir: string;
  let projectId: string;
  let decisionId: string;

  const globals = (): string[] => ["--daemon", app.url, "--token", token];

  async function run(args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
    const captured = captureIo();
    const code = await runAgentCli(args, captured.io);
    return { code, stdout: captured.out(), stderr: captured.err() };
  }

  // The daemon is booted once for the whole suite and deliberately kept out of the `afterEach`
  // cleanup lists: every shared assertion below depends on the same live process and token.
  beforeAll(() => {
    prevOfflineMock = process.env.BOT_FACTORY_OFFLINE_MOCK;
    process.env.BOT_FACTORY_OFFLINE_MOCK = "1";
    rootDir = mkdtempSync(join(tmpdir(), "bf-cli-live-"));
    app = startBotFactoryDaemon({ rootDir, port: 0 });
    token = readFileSync(join(rootDir, "system", ".daemon-token"), "utf8").trim();
    expect(token.length).toBeGreaterThan(0);
    expect(app.url.startsWith("http://127.0.0.1:")).toBe(true);
  });

  afterAll(() => {
    app.stop();
    try {
      rmSync(rootDir, { recursive: true, force: true });
    } catch {
      // Windows handle release delay; the temp dir is disposable.
    }
    if (prevOfflineMock === undefined) delete process.env.BOT_FACTORY_OFFLINE_MOCK;
    else process.env.BOT_FACTORY_OFFLINE_MOCK = prevOfflineMock;
    prevOfflineMock = undefined;
  });

  it("health --json reports the live daemon, in pure JSON", async () => {
    const { code, stdout, stderr } = await run(["health", "--json", ...globals()]);
    expect(code).toBe(0);
    expect(stdout).not.toMatch(ESCAPE_RE);
    expect(stderr).not.toMatch(ESCAPE_RE);
    const doc = parseJsonDocument(stdout);
    expect(doc.ok).toBe(true);
    expect(doc.daemonUrl).toBe(app.url);
    expect(doc.authRequired).toBe(false);
    // Machine mode prints exactly one document.
    expect(stdout.trim().split("\n").length).toBeGreaterThan(1);
    expect(stdout.trim().endsWith("}")).toBe(true);
  });

  it("health --ndjson prints one compact object per line", async () => {
    const { code, stdout } = await run(["health", "--ndjson", ...globals()]);
    expect(code).toBe(0);
    expect(stdout).not.toMatch(ESCAPE_RE);
    const lines = stdout.trim().split("\n");
    expect(lines).toHaveLength(1);
    const doc: unknown = JSON.parse(lines[0] ?? "");
    expect(asRecord(doc).ok).toBe(true);
    // NDJSON is compact: no pretty-print indentation.
    expect(lines[0]?.startsWith("{")).toBe(true);
  });

  it("endpoints --json exposes the route and command catalog", async () => {
    const { code, stdout } = await run(["endpoints", "--json", ...globals()]);
    expect(code).toBe(0);
    const doc = parseJsonDocument(stdout);
    const routes = asArray(doc.routes);
    const counts = asRecord(doc.counts);
    expect(routes.length).toBeGreaterThan(10);
    expect(Number(counts.routes)).toBeGreaterThan(0);
    expect(Number(counts.commands)).toBeGreaterThan(0);
    expect(Number(counts.topics)).toBeGreaterThan(0);
    const paths = routes.map((route) => String(asRecord(route).path ?? ""));
    expect(paths).toContain("/api/health");
    expect(paths).toContain("/api/openapi.json");
  });

  it("projects create --json provisions a project, then projects list --json finds it", async () => {
    const created = await run(["projects", "create", "CLI Live Project", "--json", ...globals()]);
    expect(created.code).toBe(0);
    const createdDoc = parseJsonDocument(created.stdout);
    expect(createdDoc.ok).toBe(true);
    const project = asRecord(createdDoc.project);
    projectId = String(project.id ?? "");
    expect(projectId.startsWith("prj_")).toBe(true);
    expect(project.name).toBe("CLI Live Project");
    expect(String(asRecord(createdDoc.projectManager).id ?? "").length).toBeGreaterThan(0);
    expect(String(asRecord(createdDoc.starterTask).id ?? "").length).toBeGreaterThan(0);

    const listed = await run(["projects", "list", "--json", ...globals()]);
    expect(listed.code).toBe(0);
    const listedDoc = parseJsonDocument(listed.stdout);
    const ids = asArray(listedDoc.projects).map((entry) => String(asRecord(entry).id ?? ""));
    expect(ids).toContain(projectId);
  });

  it("idea --json runs the brainstorm panel and returns a choice card", async () => {
    const { code, stdout } = await run([
      "idea",
      "Design an agent-usable terminal cockpit",
      "--project",
      projectId,
      "--json",
      ...globals(),
    ]);
    expect(code).toBe(0);
    const doc = parseJsonDocument(stdout);
    const brainstorm = asRecord(doc.brainstorm);
    expect(String(brainstorm.title ?? "").length).toBeGreaterThan(0);
    const card = asRecord(doc.choiceCard);
    expect(String(card.id ?? "").length).toBeGreaterThan(0);
    expect(Array.isArray(card.options)).toBe(true);
    expect((card.options as unknown[]).length).toBeGreaterThanOrEqual(2);
    expect(card.status).toBe("open");
  });

  it("choices list --json lists the open card created by /idea", async () => {
    const { code, stdout, stderr } = await run(["choices", "list", "--project", projectId, "--json", ...globals()]);
    expect(code).toBe(0);
    expect(stdout).not.toMatch(ESCAPE_RE);
    expect(stderr).not.toMatch(ESCAPE_RE);
    const doc = parseJsonDocument(stdout);
    const cards = asArray(doc.cards);
    expect(cards.length).toBeGreaterThanOrEqual(1);
    for (const entry of cards) expect(asRecord(entry).status).toBe("open");
  });

  it("decisions lock --json writes the ledger, decisions list --json reads it back", async () => {
    const locked = await run([
      "decisions",
      "lock",
      "Agents branch on exit codes",
      "--project",
      projectId,
      "--summary",
      "0 ok, 1 domain error, 2 usage, 3 unreachable.",
      "--category",
      "architecture",
      "--json",
      ...globals(),
    ]);
    expect(locked.code).toBe(0);
    const lockedDoc = parseJsonDocument(locked.stdout);
    const decision = asRecord(lockedDoc.decision);
    decisionId = String(decision.id ?? "");
    expect(decisionId).toMatch(/^DEC-\d{3,}$/);
    expect(decision.title).toBe("Agents branch on exit codes");
    expect(decision.status).toBe("locked");
    expect(decision.category).toBe("architecture");

    const listed = await run(["decisions", "list", "--project", projectId, "--json", ...globals()]);
    expect(listed.code).toBe(0);
    const listedDoc = parseJsonDocument(listed.stdout);
    const ids = asArray(listedDoc.decisions).map((entry) => String(asRecord(entry).id ?? ""));
    expect(ids).toContain(decisionId);
    expect(String(listedDoc.ledgerPath ?? "")).toContain("decisions.json");
  });

  it("cmd decision.list --json reaches any RPC type through the validated path", async () => {
    const { code, stdout, stderr } = await run([
      "cmd",
      "decision.list",
      JSON.stringify({ projectId }),
      "--json",
      ...globals(),
    ]);
    expect(code).toBe(0);
    expect(stdout).not.toMatch(ESCAPE_RE);
    expect(stderr).not.toMatch(ESCAPE_RE);
    const doc = parseJsonDocument(stdout);
    // `decision.list` returns the ledger payload straight from the shared RPC.
    const decisions = asArray(doc.decisions);
    expect(decisions.map((entry) => String(asRecord(entry).id ?? ""))).toContain(decisionId);
  });

  it("human mode stays quiet, aligned and free of ANSI when piped", async () => {
    const { code, stdout } = await run(["health", ...globals()]);
    expect(code).toBe(0);
    expect(stdout).not.toMatch(ESCAPE_RE);
    expect(stdout).toContain("daemon");
    expect(stdout).toContain(app.url);
    expect(stdout).toContain("auth");

    const endpoints = await run(["endpoints", ...globals()]);
    expect(endpoints.code).toBe(0);
    expect(endpoints.stdout).toContain("/api/health");
    // The human table uses a single dashed rule and no box drawing.
    expect(endpoints.stdout).toContain("method");
    expect(endpoints.stdout).toContain("------");
    expect(endpoints.stdout).not.toContain("┌");
    expect(endpoints.stdout).not.toContain("│");
  });

  it("rejects invalid arguments with exit code 2", async () => {
    const missingSummary = await run(["decisions", "lock", "No summary", "--project", projectId, "--json", ...globals()]);
    expect(missingSummary.code).toBe(2);
    const missingDoc = parseJsonDocument(missingSummary.stdout);
    expect(missingDoc.ok).toBe(false);
    expect(String(missingDoc.error)).toContain("missing_required:--summary");

    const badTheme = await run(["health", "--theme", "dracula", "--json", ...globals()]);
    expect(badTheme.code).toBe(2);
    expect(String(parseJsonDocument(badTheme.stdout).error)).toContain("invalid_theme");

    const unknownFlag = await run(["health", "--nope", "--json", ...globals()]);
    expect(unknownFlag.code).toBe(2);
    expect(String(parseJsonDocument(unknownFlag.stdout).error)).toContain("unknown_flag:--nope");

    const unknownCommand = await run(["frobnicate", "--json", ...globals()]);
    expect(unknownCommand.code).toBe(2);
    expect(String(parseJsonDocument(unknownCommand.stdout).error)).toContain("unknown_command");

    const badPayload = await run(["cmd", "decision.list", "{not-json", "--json", ...globals()]);
    expect(badPayload.code).toBe(2);
    expect(String(parseJsonDocument(badPayload.stdout).error)).toContain("invalid_json_payload");

    // Usage errors never leak ANSI, and human mode points at the right usage line.
    const humanUsage = await run(["decisions", "lock", "No summary", "--project", projectId, ...globals()]);
    expect(humanUsage.code).toBe(2);
    expect(humanUsage.stderr).not.toMatch(ESCAPE_RE);
    expect(humanUsage.stderr).toContain("hint: bf decisions lock");
  });

  it("fails with exit code 3 when the daemon is unreachable and auto-start is off", async () => {
    const { code, stdout, stderr } = await run([
      "health",
      "--json",
      "--daemon",
      "http://127.0.0.1:1",
      "--no-auto-start",
    ]);
    expect(code).toBe(3);
    expect(stdout).not.toMatch(ESCAPE_RE);
    expect(stderr).not.toMatch(ESCAPE_RE);
    const doc = parseJsonDocument(stdout);
    expect(doc.ok).toBe(false);
    expect(doc.code).toBe("daemon_unreachable");

    const human = await run(["health", "--daemon", "http://127.0.0.1:1", "--no-auto-start"]);
    expect(human.code).toBe(3);
    expect(human.stderr).not.toMatch(ESCAPE_RE);
    expect(human.stderr).toContain("error:");
  });

  it("rejects a wrong token with exit code 3 and never echoes the secret", async () => {
    const wrong = "bf_wrong_token_value_for_test";
    // `/api/health` answers unauthenticated on purpose, so an authenticated route is the probe.
    const { code, stdout, stderr } = await run(["endpoints", "--json", "--daemon", app.url, "--token", wrong]);
    expect(code).toBe(3);
    const doc = parseJsonDocument(stdout);
    expect(doc.ok).toBe(false);
    expect(doc.code).toBe("unauthorized");
    expect(`${stdout}${stderr}`).not.toContain(wrong);
    expect(`${stdout}${stderr}`).not.toContain(token);
  });

  it("--version and --help stay machine-readable under --json", async () => {
    const version = await run(["--version", "--json"]);
    expect(version.code).toBe(0);
    expect(parseJsonDocument(version.stdout).version).toBe("0.1.0");

    const help = await run(["decisions", "lock", "--help", "--json"]);
    expect(help.code).toBe(0);
    const helpDoc = parseJsonDocument(help.stdout);
    expect(String(helpDoc.usage)).toContain("decisions lock");

    const root = await run(["--json"]);
    expect(root.code).toBe(0);
    const rootDoc = parseJsonDocument(root.stdout);
    expect(asArray(rootDoc.commands)).toContain("health");
    expect(asArray(rootDoc.commands)).toContain("choices list");
  });

  it("never drops a leading t/T in the composer and toggles collapsibles on Ctrl+O", () => {
    let state = appendStreamEntry(createInitialTuiState(), {
      id: "entry_tool",
      role: "assistant",
      author: "Bot",
      text: "Checked status",
      ts: 1000,
      tools: [
        {
          id: "tc_1",
          name: "bf_task_list",
          status: "done",
          summary: "listed tasks",
          detail: "[]",
          collapsed: true,
        },
      ],
    });

    for (const ch of "thanks for the fix") {
      state = applyComposerKey(state, { raw: ch, name: "char", char: ch }).state;
    }
    expect(state.composer).toBe("thanks for the fix");

    // Clear composer and test uppercase leading 'T'
    state = applyComposerKey(state, { raw: "\x15", name: "ctrl-u" }).state;
    for (const ch of "Talk to me") {
      state = applyComposerKey(state, { raw: ch, name: "char", char: ch }).state;
    }
    expect(state.composer).toBe("Talk to me");

    // Ctrl+O parses from 0x0f and expands/collapses the latest tool call
    const parsed = parseTerminalInput("\x0f");
    expect(parsed[0]?.name).toBe("ctrl-o");
    state = applyComposerKey(state, parsed[0]!).state;
    expect(state.stream[0]?.tools?.[0]?.collapsed).toBe(false);
    state = applyComposerKey(state, parsed[0]!).state;
    expect(state.stream[0]?.tools?.[0]?.collapsed).toBe(true);
  });

  it("accepts --daemon alongside --daemon-url before `tui` in bin entrypoint", () => {
    const proc = Bun.spawnSync(["bun", "run", "apps/cli/src/bin.ts", "--daemon", "http://127.0.0.1:1", "tui"], {
      cwd: join(import.meta.dir, ".."),
      stdout: "pipe",
      stderr: "pipe",
    });
    const stderr = proc.stderr.toString("utf8");
    // In non-TTY mode, `tui` must reach the TUI refusal (not unknown_command:tui) and show valid examples.
    expect(proc.exitCode).toBe(2);
    expect(stderr).toContain("needs a terminal");
    expect(stderr).toContain("bf tasks list --json");
  });

  it("drives Proto-06 sidebar navigation, team switching, direct bot DMs, code review, and streaming bot deltas", () => {
    let state: TuiState = {
      ...populatedState("classic-blue"),
      projects: [
        { id: "prj_1", slug: "orbital", name: "Orbital Engine", status: "active" },
        { id: "prj_2", slug: "gateway", name: "Gateway CLI", status: "active" },
      ],
      projectId: "prj_1",
      projectName: "Orbital Engine",
      bots: [
        { id: "bot_sol", name: "Sol-Prime", role: "Main Agent", status: "working", model: "deepseek-v4.1" },
        { id: "bot_ares", name: "Ares-Sys", role: "Systems & Git", status: "working", model: "deepseek-v4.1" },
      ],
      composer: "",
      cursor: 0,
    };
    state = setWorkspaceDiffs(state, [
      {
        path: "apps/daemon/src/orchestration/mergeAuthority.ts",
        status: "modified",
        additions: 3,
        deletions: 1,
        patch: "@@ -82,4 +82,4 @@\n-if (typeof pmApprovedAt !== 'number') {\n+if (typeof pmApprovedAt !== 'number' || !Number.isFinite(pmApprovedAt)) {",
      },
    ]);

    const items = buildSidebarItems(state);
    expect(items.find((i) => i.slot === 1)?.target).toEqual({ kind: "main" });
    expect(items.find((i) => i.slot === 2)?.target).toEqual({ kind: "team" });
    expect(items.find((i) => i.slot === 4)?.target).toEqual({ kind: "bot", botId: "bot_ares", botName: "Ares-Sys" });
    expect(items.find((i) => i.slot === 5)?.target).toEqual({ kind: "diff", path: "apps/daemon/src/orchestration/mergeAuthority.ts" });

    // Alt+4 jumps straight into direct DM with @Ares-Sys
    const dmRes = applyComposerKey(state, parseTerminalInput("\x1b4")[0]!);
    expect(dmRes.action).toEqual({ type: "channel-changed", channel: { kind: "bot", botId: "bot_ares", botName: "Ares-Sys" } });
    state = dmRes.state;
    const dmFrame = renderFrame(state, 120, 36, { noColor: true }).lines.join("\n");
    expect(dmFrame).toContain("to: @Ares-Sys");
    expect(dmFrame).toContain("PM-synced");

    // Live token streaming via timeline.delta lands in botStreams
    state = applyWsFrame(state, { kind: "event", topic: "bot:bot_ares:timeline", eventType: "timeline.delta", data: { text: "Checking " } });
    state = applyWsFrame(state, { kind: "event", topic: "bot:bot_ares:timeline", eventType: "timeline.delta", data: { text: "merge gate..." } });
    expect(state.botStreams.bot_ares?.[0]?.text).toBe("Checking merge gate...");

    // Submitting in @Ares-Sys channel emits send-bot-dm
    for (const ch of "check retry cap") {
      state = applyComposerKey(state, { raw: ch, name: "char", char: ch }).state;
    }
    const submitDm = applyComposerKey(state, { raw: "\r", name: "enter" });
    expect(submitDm.action).toEqual({ type: "send-bot-dm", botId: "bot_ares", botName: "Ares-Sys", text: "check retry cap" });
    state = submitDm.state;

    // Alt+5 jumps straight into Code Review diff view, and 'a' emits review approve action
    const diffRes = applyComposerKey(state, parseTerminalInput("\x1b5")[0]!);
    expect(diffRes.state.view).toBe("review");
    const reviewFrame = renderFrame(diffRes.state, 120, 36, { noColor: true }).lines.join("\n");
    expect(reviewFrame).toContain("mergeAuthority.ts");
    expect(reviewFrame).toContain("Number.isFinite");
    const approveRes = applyComposerKey(diffRes.state, { raw: "a", name: "char", char: "a" });
    expect(approveRes.action).toEqual({
      type: "review-action",
      action: "approve",
      path: "apps/daemon/src/orchestration/mergeAuthority.ts",
    });

    // Alt+Right switches active project/team to Gateway CLI
    const swRes = applyComposerKey(state, { raw: "\x1b[1;3C", name: "right", alt: true });
    expect(swRes.action).toEqual({ type: "project-switched", projectId: "prj_2", projectName: "Gateway CLI" });
    expect(swRes.state.projectName).toBe("Gateway CLI");

    // Ctrl+B toggles sidebar visibility cleanly
    const hideRes = applyComposerKey(state, parseTerminalInput("\x02")[0]!);
    expect(hideRes.state.sidebarVisible).toBe(false);
    const fullWidth = renderFrame(hideRes.state, 120, 36, { noColor: true }).lines.join("\n");
    expect(fullWidth).not.toContain("SATURN-9");
  });

  it("anchors CSI regexes across coalesced chunks, redacts URL userinfo, supports bf watch and structured --help --json", async () => {
    // Coalesced arrow + SGR wheel in a single chunk must NOT corrupt into literal text
    expect(parseTerminalInput("\x1b[A\x1b[<64;10;5M").map((k) => k.name)).toEqual(["up", "wheel-up"]);
    expect(parseTerminalInput("\x1b[Z\x1b[49;5u").map((k) => k.name)).toEqual(["shift-tab", "ctrl-1"]);

    // Userinfo credentials are stripped from normalized/error URLs
    expect(redactDaemonUrl("http://admin:SuperSecret123@127.0.0.1:4310/")).toBe("http://127.0.0.1:4310");
    const leakedProbe = await run([
      "health",
      "--json",
      "--no-auto-start",
      "--daemon",
      "http://admin:SuperSecret123@127.0.0.1:1",
    ]);
    expect(leakedProbe.code).toBe(3);
    expect(`${leakedProbe.stdout}${leakedProbe.stderr}`).not.toContain("SuperSecret123");

    // Structured --help --json exposes flags and exitCodes
    const helpRes = await run(["tasks", "create", "--help", "--json"]);
    expect(helpRes.code).toBe(0);
    const helpDoc = parseJsonDocument(helpRes.stdout);
    expect(Array.isArray(helpDoc.flags)).toBe(true);
    expect(helpDoc.exitCodes).toBeDefined();

    // `bf watch global:status --limit 1 --json` streams live snapshots cleanly
    const watchRes = await run(["watch", "global:status", "--limit", "1", "--timeout", "3000", "--json", ...globals()]);
    expect(watchRes.code).toBe(0);
    expect(watchRes.stdout).not.toMatch(ESCAPE_RE);
    const frames = JSON.parse(watchRes.stdout);
    expect(Array.isArray(frames)).toBe(true);
    expect(frames.length).toBeGreaterThanOrEqual(1);

    // PV3 regression: terminal write/resize/delete require --project and exit 2 when omitted
    const missingProj = await run(["terminal", "write", "pty_1", "echo hi", "--json", ...globals()]);
    expect(missingProj.code).toBe(2);
    expect(String(parseJsonDocument(missingProj.stdout).error)).toContain("missing_required:--project");

    // PV4 regression: malicious OSC-52 clipboard write, OSC title set, and CSI clear-screen in diffs are stripped
    const evilPatch = [
      "@@ -1,2 +1,2 @@",
      `-\u001b]52;c;cHduZWQ=\u0007old`,
      `+\u001b]0;HACKED\u0007\u001b[2Jnew`,
    ].join("\n");
    let evilState = appendStreamEntry(populatedState("classic-blue"), {
      id: "evil-entry",
      ts: Date.now(),
      role: "assistant",
      author: "Bot",
      text: "Check diff",
      diffs: [{ path: "evil\u001b]0;title\u0007.ts", status: "modified", additions: 1, deletions: 1, patch: evilPatch, collapsed: false }],
    });
    evilState = setWorkspaceDiffs(evilState, [
      { path: "evil\u001b]0;title\u0007.ts", status: "modified", additions: 1, deletions: 1, patch: evilPatch },
    ]);
    evilState = { ...evilState, statusLine: "ok \u001b]52;c;ZGF0YQ==\u0007", view: "review" };
    const reviewRendered = renderFrame(evilState, 120, 36, { noColor: false }).ansi;
    expect(reviewRendered).not.toContain("\u001b]52;");
    expect(reviewRendered).not.toContain("\u001b]0;");
    expect(reviewRendered).not.toContain("\u001b[2J");
    const chatRendered = renderFrame({ ...evilState, view: "chat" }, 120, 36, { noColor: false }).ansi;
    expect(chatRendered).not.toContain("\u001b]52;");
    expect(chatRendered).not.toContain("\u001b]0;");
    expect(chatRendered).not.toContain("\u001b[2J");
  });
});
