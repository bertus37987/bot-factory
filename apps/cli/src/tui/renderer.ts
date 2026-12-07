import { bg, moveTo, padEndAnsi, RESET, stripAnsi, style, truncateAnsi, visibleWidth, wrapText } from "../themes/ansi";
import { getTheme } from "../themes/palettes";
import { getCelestialGlyph, renderHeaderMark, renderSaturnBanner } from "../themes/saturnArt";
import type {
  BotSummary,
  DecisionSummary,
  InlineDiffFile,
  QuotaSummary,
  StreamChoiceCard,
  StreamEntry,
  ThemePalette,
  ToolCallItem,
  TuiState,
  TuiView,
} from "../types";
import { getAutocompleteSuggestions } from "./state";

/**
 * Alternate-screen frame renderer.
 *
 * The whole frame is described as rows of styled segments, laid out on plain
 * text widths first and colourised afterwards, so the visible geometry never
 * depends on the theme. Three invariants hold for every call:
 *
 * 1. `lines.length === Math.max(6, rows)`.
 * 2. `visibleWidth(line) <= cols` for every line, so the terminal never wraps.
 * 3. Every row is painted edge to edge in `palette.bg`, except for the ANSI-16
 *    and `noColor` themes where the terminal's own background shines through.
 *
 * Surfaces stay reduced: single `─` hairlines and `│` accent bars only. No
 * nested borders, no box drawing beyond the one-cell rules.
 */

const MIN_ROWS = 6;
const HEADER_ROWS = 2;
const AC_LIMIT = 4;
const DIFF_LINE_LIMIT = 60;
const TOOL_DETAIL_LIMIT = 12;
const BODY_INDENT = 2;

const PROMPT_GLYPH = "❯";
const PROMPT_WIDTH = 2;
const HAIRLINE = "─";
const BAR = "│";
const TAB_LABELS: { view: TuiView; label: string; short: string }[] = [
  { view: "chat", label: "Chat", short: "Chat" },
  { view: "bots", label: "Bots", short: "Bots" },
  { view: "tasks", label: "Tasks", short: "Tasks" },
  { view: "decisions", label: "Decisions", short: "Dec" },
  { view: "status", label: "Status", short: "Stat" },
];

// --- Segment model -----------------------------------------------------------

interface Attr {
  color?: string;
  bold?: boolean;
  dim?: boolean;
  underline?: boolean;
}

interface Seg {
  text: string;
  color?: string;
  bold?: boolean;
  dim?: boolean;
  underline?: boolean;
}

type Row = Seg[];

interface Ctx {
  palette: ThemePalette;
  noColor: boolean;
  cols: number;
  paintBg: boolean;
  tick: number;
  busy: boolean;
}

const raw = (text: string): Seg => ({ text });

function ink(text: string, attr: Attr = {}): Seg {
  return { text, ...attr };
}

const spaces = (count: number): Seg => ({ text: " ".repeat(Math.max(0, count)) });

function rowWidth(row: Row): number {
  let width = 0;
  for (const piece of row) width += visibleWidth(piece.text);
  return width;
}

function paintSeg(ctx: Ctx, piece: Seg): string {
  if (piece.text.length === 0) return "";
  if (!piece.color && !piece.bold && !piece.dim && !piece.underline) return piece.text;
  return style(
    piece.text,
    { fg: piece.color, bold: piece.bold, dim: piece.dim, underline: piece.underline },
    ctx.palette,
    ctx.noColor,
  );
}

/** Joins segments, clips to `width`, pads to `width`, then paints the row bg. */
function paintRow(ctx: Ctx, row: Row, width: number): string {
  let content = "";
  for (const piece of row) content += paintSeg(ctx, piece);
  const clipped = truncateAnsi(content, width);
  const padded = padEndAnsi(clipped, width);
  if (!ctx.paintBg) return padded;
  const bgOpen = bg(ctx.palette.bg, ctx.palette.useAnsi16, ctx.noColor);
  if (bgOpen.length === 0) return padded;
  return `${bgOpen}${padded.split(RESET).join(RESET + bgOpen)}${RESET}`;
}

// --- Text helpers ------------------------------------------------------------

/** Code points that occupy two cells, mirroring the ANSI module's width model. */
function isWideCode(code: number): boolean {
  if (code >= 0x1100 && code <= 0x115f) return true;
  if (code >= 0x2e80 && code <= 0xa4cf) return true;
  if (code >= 0xac00 && code <= 0xd7a3) return true;
  if (code >= 0xf900 && code <= 0xfaff) return true;
  if (code >= 0xfe30 && code <= 0xfe6f) return true;
  if (code >= 0xff00 && code <= 0xff60) return true;
  if (code >= 0x1f300 && code <= 0x1faff) return true;
  return false;
}

/** Cell width of raw input text, used for cursor arithmetic only. */
function cellWidth(text: string): number {
  let width = 0;
  for (const char of text) width += isWideCode(char.codePointAt(0) ?? 0) ? 2 : 1;
  return width;
}

/** Strips escape sequences and control characters from untrusted text. */
function sanitize(text: string, multiLine = false): string {
  const plain = stripAnsi(text ?? "");
  let out = "";
  for (const char of plain) {
    const code = char.codePointAt(0) ?? 0;
    if (char === "\t") {
      out += "  ";
      continue;
    }
    if (char === "\n") {
      out += multiLine ? "\n" : " ";
      continue;
    }
    if (code < 0x20 || code === 0x7f) continue;
    out += char;
  }
  return out;
}

/** Clips plain text to `width` cells, ending with an ellipsis when cut. */
function clipPlain(text: string, width: number): string {
  if (width <= 0) return "";
  if (cellWidth(text) <= width) return text;
  let out = "";
  let used = 0;
  for (const char of text) {
    const size = isWideCode(char.codePointAt(0) ?? 0) ? 2 : 1;
    if (used + size > width - 1) break;
    out += char;
    used += size;
  }
  return `${out}…`;
}

/** A fixed-width table cell: clipped text plus the padding to fill `width`. */
function cell(text: string, width: number, attr: Attr = {}): Seg {
  const clipped = clipPlain(text, width);
  return ink(padEndAnsi(clipped, width), attr);
}

function formatTime(ts: number): string {
  if (!Number.isFinite(ts) || ts <= 0) return "";
  const date = new Date(ts);
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms < 0) return "0ms";
  if (ms < 1000) return `${Math.round(ms)}ms`;
  return `${(ms / 1000).toFixed(1)}s`;
}

function statusColor(status: string, palette: ThemePalette): string {
  const value = (status ?? "").toLowerCase();
  if (/fail|error|block|stop|reject|cancel/.test(value)) return palette.danger;
  if (/wait|pending|queue|review|hold|pause|idle/.test(value)) return palette.warning;
  if (/run|active|work|progress|busy|start|open/.test(value)) return palette.accentBright;
  if (/done|complete|pass|merged|success|locked|answered/.test(value)) return palette.success;
  return palette.fgDim;
}

function roleColor(entry: StreamEntry, palette: ThemePalette): string {
  if (entry.role === "user") return palette.fg;
  if (entry.role === "system") return palette.warning;
  if (entry.role === "milestone") return palette.success;
  return palette.accent;
}

// --- Frame scaffolding -------------------------------------------------------

/** Pads or crops `rows` to exactly `height` rows. */
function fitRows(rows: Row[], height: number, align: "top" | "bottom" | "center"): Row[] {
  const target = Math.max(0, height);
  if (rows.length > target) {
    if (align === "bottom") return rows.slice(rows.length - target);
    if (align === "center") {
      const from = Math.floor((rows.length - target) / 2);
      return rows.slice(from, from + target);
    }
    return rows.slice(0, target);
  }
  if (rows.length === target) return rows;
  const blanks: Row[] = [];
  for (let index = rows.length; index < target; index += 1) blanks.push([]);
  if (align === "bottom") return [...blanks, ...rows];
  if (align === "center") {
    const before = Math.floor((target - rows.length) / 2);
    const after = target - rows.length - before;
    const lead: Row[] = [];
    const trail: Row[] = [];
    for (let index = 0; index < before; index += 1) lead.push([]);
    for (let index = 0; index < after; index += 1) trail.push([]);
    return [...lead, ...rows, ...trail];
  }
  return [...rows, ...blanks];
}

function hairlineRow(ctx: Ctx, color: string): Row {
  return [ink(HAIRLINE.repeat(ctx.cols), { color })];
}

// --- Header strip ------------------------------------------------------------

interface HeaderConfig {
  project: boolean;
  tabs: "full" | "compact" | "numeric";
  badge: boolean;
  connText: boolean;
}

const HEADER_CONFIGS: HeaderConfig[] = [
  { project: true, tabs: "full", badge: true, connText: true },
  { project: true, tabs: "compact", badge: true, connText: true },
  { project: false, tabs: "compact", badge: true, connText: true },
  { project: false, tabs: "compact", badge: false, connText: true },
  { project: false, tabs: "compact", badge: false, connText: false },
  { project: false, tabs: "numeric", badge: false, connText: false },
];

function tabSegments(state: TuiState, ctx: Ctx, density: HeaderConfig["tabs"]): Seg[] {
  const out: Seg[] = [];
  TAB_LABELS.forEach((tab, index) => {
    const active = tab.view === state.view;
    const color = active ? ctx.palette.accentBright : ctx.palette.fgDim;
    if (density === "numeric") {
      // Narrow fallback: only the active view stays bracketed, others are bare
      // numbers, which keeps the strip inside 11 cells.
      if (index > 0) out.push(spaces(1));
      out.push(ink(active ? `[${index + 1}]` : `${index + 1}`, { color, bold: active }));
      return;
    }
    if (index > 0) out.push(spaces(density === "compact" ? 1 : 2));
    out.push(ink(`[${index + 1}]`, { color, bold: active }));
    if (density === "compact") {
      out.push(ink(tab.short, { color, bold: active }));
      return;
    }
    out.push(ink(" "));
    out.push(ink(tab.label, { color, bold: active }));
  });
  return out;
}

function buildHeaderRow(state: TuiState, ctx: Ctx, config: HeaderConfig): Row {
  const { palette } = ctx;
  const left: Seg[] = [
    raw(renderHeaderMark(palette, ctx.tick, ctx.busy, ctx.noColor)),
    ink(" "),
    ink("BOT FACTORY", { color: palette.fg, bold: true }),
  ];
  if (config.project) {
    left.push(spaces(2), ink("·", { color: palette.border }), ink(" "));
    left.push(
      ink(clipPlain(state.projectId ? state.projectName : "no project", 24), {
        color: state.projectId ? palette.fgMuted : palette.fgDim,
      }),
    );
  }
  left.push(spaces(3), ...tabSegments(state, ctx, config.tabs));

  const right: Seg[] = [];
  if (config.badge) right.push(ink(palette.id, { color: palette.fgDim }), spaces(2));
  right.push(
    ink(state.connected ? "●" : "○", { color: state.connected ? palette.success : palette.danger }),
  );
  if (config.connText) {
    right.push(ink(` ${state.connected ? "live" : "offline"}`, {
      color: state.connected ? palette.success : palette.danger,
      dim: !state.connected,
    }));
  }

  const gap = ctx.cols - rowWidth(left) - rowWidth(right);
  const row: Row = [...left];
  if (gap > 0) row.push(spaces(gap));
  else row.push(spaces(1));
  row.push(...right);
  return row;
}

function headerRows(state: TuiState, ctx: Ctx): Row[] {
  let chosen = HEADER_CONFIGS[HEADER_CONFIGS.length - 1];
  for (const config of HEADER_CONFIGS) {
    if (rowWidth(buildHeaderRow(state, ctx, config)) <= ctx.cols) {
      chosen = config;
      break;
    }
  }
  return [buildHeaderRow(state, ctx, chosen), hairlineRow(ctx, ctx.palette.border)];
}

// --- Chat stream -------------------------------------------------------------

function toolRows(tool: ToolCallItem, ctx: Ctx): Row[] {
  const { palette } = ctx;
  const rows: Row[] = [];
  const glyph = tool.collapsed ? "▸" : "▾";
  const statusLabel = tool.status === "done" ? "done" : tool.status;
  const head: Row = [
    ink(BAR, { color: palette.accent }),
    ink(" "),
    ink(glyph, { color: palette.accentBright }),
    ink(" "),
    ink(tool.name, { color: palette.fg, bold: true }),
  ];
  if (tool.target) {
    head.push(spaces(2), ink(clipPlain(sanitize(tool.target), Math.max(8, ctx.cols - 44)), { color: palette.fgDim }));
  }
  if (typeof tool.durationMs === "number") {
    head.push(spaces(2), ink(`(${formatDuration(tool.durationMs)})`, { color: palette.fgDim }));
  }
  head.push(spaces(2), ink(`[${statusLabel}]`, { color: statusColor(tool.status, palette) }));
  rows.push(head);
  if (tool.collapsed) return rows;

  const bodyWidth = Math.max(8, ctx.cols - BODY_INDENT - 4);
  const summary = sanitize(tool.summary, true).trim();
  if (summary.length > 0) {
    for (const line of wrapText(summary, bodyWidth)) {
      rows.push([ink(BAR, { color: palette.border }), spaces(3), ink(line, { color: palette.fgMuted })]);
    }
  }
  const detail = sanitize(tool.detail, true).split("\n").filter((line) => line.trim().length > 0);
  for (const line of detail.slice(0, TOOL_DETAIL_LIMIT)) {
    rows.push([ink(BAR, { color: palette.border }), spaces(3), ink(clipPlain(line.trimEnd(), bodyWidth), { color: palette.fgDim })]);
  }
  if (detail.length > TOOL_DETAIL_LIMIT) {
    rows.push([
      ink(BAR, { color: palette.border }),
      spaces(3),
      ink(`… ${detail.length - TOOL_DETAIL_LIMIT} more lines`, { color: palette.fgDim, dim: true }),
    ]);
  }
  return rows;
}

function diffLineRows(patch: string, ctx: Ctx): Row[] {
  const { palette } = ctx;
  const rows: Row[] = [];
  const lines = patch.split(/\r?\n/).filter((line, index, all) => line.length > 0 || index < all.length - 1);
  for (const line of lines.slice(0, DIFF_LINE_LIMIT)) {
    const color = line.startsWith("@@")
      ? palette.diffHunk
      : line.startsWith("+") && !line.startsWith("+++")
        ? palette.diffAdd
        : line.startsWith("-") && !line.startsWith("---")
          ? palette.diffDel
          : palette.fgDim;
    rows.push([ink(BAR, { color: palette.border }), spaces(3), ink(line.trimEnd(), { color })]);
  }
  if (lines.length > DIFF_LINE_LIMIT) {
    rows.push([
      ink(BAR, { color: palette.border }),
      spaces(3),
      ink(`… ${lines.length - DIFF_LINE_LIMIT} more patch lines · Ctrl+O to collapse`, { color: palette.fgDim, dim: true }),
    ]);
  }
  return rows;
}

function diffRows(file: InlineDiffFile, ctx: Ctx): Row[] {
  const { palette } = ctx;
  const head: Row = [
    ink(BAR, { color: palette.accent }),
    ink(" "),
    ink(file.collapsed ? "▸" : "▾", { color: palette.accentBright }),
    ink(" "),
    ink(clipPlain(sanitize(file.path), Math.max(10, ctx.cols - 30)), { color: palette.fg }),
    spaces(2),
    ink(`+${file.additions}`, { color: palette.diffAdd }),
    ink(" "),
    ink(`-${file.deletions}`, { color: palette.diffDel }),
  ];
  if (file.status && file.status !== "modified") {
    head.push(spaces(2), ink(sanitize(file.status), { color: palette.fgDim }));
  }
  const rows: Row[] = [head];
  if (!file.collapsed) rows.push(...diffLineRows(file.patch, ctx));
  return rows;
}

function choiceCardRows(card: StreamChoiceCard, ctx: Ctx): Row[] {
  const { palette } = ctx;
  const rows: Row[] = [];
  const accent = card.status === "open" ? palette.accentBright : palette.fgDim;
  rows.push([
    ink(BAR, { color: accent }),
    ink(" "),
    ink(card.title, { color: palette.fg, bold: true }),
    spaces(2),
    ink(card.multiSelect ? "multi-select" : "single choice", { color: palette.fgDim }),
  ]);
  const prompt = sanitize(card.prompt, true).trim();
  if (prompt.length > 0) {
    for (const line of wrapText(prompt, Math.max(8, ctx.cols - 6))) {
      rows.push([ink(BAR, { color: palette.border }), spaces(3), ink(line, { color: palette.fgMuted })]);
    }
  }
  card.options.slice(0, 9).forEach((option, index) => {
    const chosen = card.selectedOptionIds.includes(option.id);
    rows.push([
      ink(BAR, { color: palette.border }),
      spaces(1),
      ink(`[${index + 1}]`, { color: chosen ? palette.success : palette.accent, bold: chosen }),
      ink(" "),
      ink(sanitize(option.label), { color: chosen ? palette.success : palette.fg }),
      ...(option.recommended ? [spaces(1), ink("recommended", { color: palette.warning, dim: true })] : []),
    ]);
    if (option.description) {
      const width = Math.max(8, ctx.cols - 10);
      for (const line of wrapText(sanitize(option.description, true), width)) {
        rows.push([ink(BAR, { color: palette.border }), spaces(6), ink(line, { color: palette.fgDim })]);
      }
    }
  });
  if (card.status === "open") {
    rows.push([
      ink(BAR, { color: palette.border }),
      spaces(3),
      ink("Press 1-9 to lock choice", { color: palette.accentBright }),
    ]);
  } else {
    rows.push([
      ink(BAR, { color: palette.border }),
      spaces(3),
      ink(card.status === "answered" ? "choice locked" : "choice dismissed", {
        color: card.status === "answered" ? palette.success : palette.fgDim,
      }),
    ]);
  }
  return rows;
}

function chatEntryRows(entry: StreamEntry, ctx: Ctx): Row[] {
  const { palette } = ctx;
  const rows: Row[] = [];
  const barColor = roleColor(entry, palette);
  const bar = ink(BAR, { color: barColor });
  const head: Row = [bar, ink(" "), ink(sanitize(entry.author) || "agent", {
    color: entry.role === "user" ? palette.fg : palette.accentBright,
    bold: true,
  })];
  const stamp = formatTime(entry.ts);
  if (stamp.length > 0) head.push(spaces(2), ink("·", { color: palette.border }), ink(" "), ink(stamp, { color: palette.fgDim }));
  if (entry.botRole) head.push(spaces(2), ink("·", { color: palette.border }), ink(" "), ink(entry.botRole, { color: palette.fgDim }));
  rows.push(head);

  const bodyWidth = Math.max(8, ctx.cols - BODY_INDENT - 2);
  // A choice card renders its own prompt, so the entry body would repeat it.
  const text = entry.choiceCard ? "" : sanitize(entry.text, true).replace(/[ \t]+$/gm, "");
  const bodyLines = text.trim().length > 0 ? wrapText(text, bodyWidth) : [];
  for (const line of bodyLines) {
    rows.push([bar, ink(" "), ink(line, { color: entry.role === "system" ? palette.fgMuted : palette.fg, dim: entry.role === "system" })]);
  }

  for (const tool of entry.tools ?? []) rows.push(...toolRows(tool, ctx));
  for (const file of entry.diffs ?? []) rows.push(...diffRows(file, ctx));
  if (entry.choiceCard) rows.push(...choiceCardRows(entry.choiceCard, ctx));
  if (bodyLines.length === 0 && (entry.tools?.length ?? 0) === 0 && (entry.diffs?.length ?? 0) === 0 && !entry.choiceCard) {
    rows.push([bar]);
  }
  rows.push([]);
  return rows;
}

function starterRows(ctx: Ctx): Row[] {
  const { palette } = ctx;
  const starters: { key: string; text: string }[] = [
    { key: "/idea", text: "describe a feature and let the Main Agent plan it" },
    { key: "/bots", text: "watch the crew work in parallel" },
    { key: "/theme", text: "cycle through the five palettes" },
  ];
  const keyWidth = Math.max(...starters.map((item) => item.key.length));
  const widest = Math.max(...starters.map((item) => keyWidth + 3 + item.text.length));
  const indent = Math.max(0, Math.floor((ctx.cols - 2 - widest) / 2));
  const rows: Row[] = starters.map((item) => [
    spaces(indent + 2),
    ink(padEndAnsi(item.key, keyWidth), { color: palette.accentBright, bold: true }),
    spaces(3),
    ink(clipPlain(item.text, Math.max(8, ctx.cols - indent - keyWidth - 8)), { color: palette.fgDim }),
  ]);
  return rows;
}

function bannerRows(ctx: Ctx, height: number): Row[] {
  const art = renderSaturnBanner(ctx.cols, ctx.palette, ctx.tick, ctx.noColor).map((line) => [raw(line)]);
  const rows: Row[] = [...art, [], ...starterRows(ctx)];
  return fitRows(rows, height, "center");
}

function streamRows(state: TuiState, ctx: Ctx, height: number): Row[] {
  if (state.stream.length === 0) return bannerRows(ctx, height);
  const offset = Math.max(0, Math.floor(state.scrollOffset) || 0);
  const indicator = offset > 0 ? 1 : 0;
  const viewHeight = Math.max(1, height - indicator);
  const want = offset + viewHeight;

  // At the tail the layout stops as soon as the window is covered, so a long
  // session never lays out its whole history on every frame. Once scrolled, the
  // full history is laid out because the indicator counts the hidden lines and
  // that count has to be exact.
  const full = offset > 0;
  const blocks: Row[][] = [];
  let collected = 0;
  for (let index = state.stream.length - 1; index >= 0; index -= 1) {
    const block = chatEntryRows(state.stream[index], ctx);
    blocks.push(block);
    collected += block.length;
    if (!full && collected >= want + 1) break;
  }
  const chrono: Row[] = [];
  for (let index = blocks.length - 1; index >= 0; index -= 1) chrono.push(...blocks[index]);

  const end = Math.max(0, chrono.length - offset);
  const start = Math.max(0, end - viewHeight);
  const visible = chrono.slice(start, end);
  const rows = fitRows(visible, viewHeight, "bottom");
  if (indicator === 1) {
    const above = Math.max(0, start);
    rows.push([
      spaces(2),
      ink("↑", { color: ctx.palette.accentBright }),
      ink(` ${above} line${above === 1 ? "" : "s"} above latest · End to jump`, {
        color: ctx.palette.fgDim,
        dim: true,
      }),
    ]);
  }
  return fitRows(rows, height, "bottom");
}

// --- List views --------------------------------------------------------------

function viewHeader(ctx: Ctx, title: string, detail: string): Row[] {
  const { palette } = ctx;
  return [
    [ink(title.toUpperCase(), { color: palette.fg, bold: true }), spaces(2), ink(detail, { color: palette.fgDim })],
    hairlineRow(ctx, palette.border),
  ];
}

function emptyRow(ctx: Ctx, message: string): Row[] {
  return [[ink(message, { color: ctx.palette.fgDim, dim: true })]];
}

function botsRows(state: TuiState, ctx: Ctx): Row[] {
  const { palette } = ctx;
  const working = state.bots.filter((bot) => /run|work|busy|active/i.test(bot.status)).length;
  const rows = viewHeader(ctx, "crew", `${state.bots.length} bots · ${working} working`);
  if (state.bots.length === 0) return [...rows, ...emptyRow(ctx, "no bots registered yet · spawn one from the Studio or the bot.spawn command")];

  const showModel = ctx.cols >= 88;
  const showBranch = ctx.cols >= 104;
  const showRole = ctx.cols >= 68;
  const nameWidth = showBranch ? 18 : showModel ? 22 : 26;
  const roleWidth = 12;
  const statusWidth = 11;
  const modelWidth = 16;

  rows.push([
    spaces(5),
    ink(padEndAnsi("HANDLE", nameWidth), { color: palette.fgDim }),
    ...(showRole ? [ink(padEndAnsi("ROLE", roleWidth), { color: palette.fgDim })] : []),
    ink(padEndAnsi("STATUS", statusWidth), { color: palette.fgDim }),
    ...(showModel ? [ink(padEndAnsi("MODEL", modelWidth), { color: palette.fgDim })] : []),
    ...(showBranch ? [ink("BRANCH", { color: palette.fgDim })] : []),
  ]);

  state.bots.forEach((bot, index) => {
    rows.push(botRow(bot, index === state.selectedIndex, ctx, { showModel, showBranch, showRole, nameWidth, roleWidth, statusWidth, modelWidth }));
  });
  return rows;
}

function botRow(
  bot: BotSummary,
  selected: boolean,
  ctx: Ctx,
  layout: { showModel: boolean; showBranch: boolean; showRole: boolean; nameWidth: number; roleWidth: number; statusWidth: number; modelWidth: number },
): Row {
  const { palette } = ctx;
  const glyph = getCelestialGlyph(bot.role, bot.status, ctx.tick);
  const row: Row = [
    ink(selected ? "▸" : " ", { color: palette.accentBright }),
    ink(padEndAnsi(glyph.symbol, 4), { color: palette.saturnRing }),
    cell(sanitize(bot.name), layout.nameWidth, { color: palette.fg, bold: selected }),
    ...(layout.showRole ? [cell(sanitize(bot.role), layout.roleWidth, { color: palette.fgMuted })] : []),
    cell(sanitize(bot.status), layout.statusWidth, { color: statusColor(bot.status, palette) }),
    ...(layout.showModel ? [cell(bot.model ? sanitize(bot.model) : "—", layout.modelWidth, { color: palette.fgDim })] : []),
    ...(layout.showBranch ? [ink(clipPlain(bot.branch ?? "—", Math.max(6, ctx.cols - rowWidthOf(layout))), { color: palette.fgDim })] : []),
  ];
  return row;
}

function rowWidthOf(layout: { showModel: boolean; showBranch: boolean; showRole: boolean; nameWidth: number; roleWidth: number; statusWidth: number; modelWidth: number }): number {
  const base = 5 + layout.nameWidth + layout.statusWidth;
  const withRole = layout.showRole ? layout.roleWidth : 0;
  const withModel = layout.showModel ? layout.modelWidth : 0;
  return base + withRole + withModel + (layout.showBranch ? 16 : 0);
}

function tasksRows(state: TuiState, ctx: Ctx): Row[] {
  const { palette } = ctx;
  const open = state.tasks.filter((task) => !/done|complete|merged|pass/i.test(task.status)).length;
  const rows = viewHeader(ctx, "tasks", `${state.tasks.length} tasks · ${open} open`);
  if (state.tasks.length === 0) return [...rows, ...emptyRow(ctx, "no tasks on the board yet")];

  const showBot = ctx.cols >= 84;
  const botName = (id: string | null | undefined): string => {
    if (!id) return "@unassigned";
    const match = state.bots.find((bot) => bot.id === id);
    return match ? `@${match.name}` : "@bot";
  };

  state.tasks.forEach((task, index) => {
    const titleWidth = Math.max(12, ctx.cols - 30 - (showBot ? 16 : 0));
    rows.push([
      ink(index === state.selectedIndex ? "▸" : " ", { color: palette.accentBright }),
      ink(priorityLabel(task.priority), { color: priorityColor(task.priority, palette), bold: true }),
      ink(" "),
      cell(sanitize(task.status), 13, { color: statusColor(task.status, palette) }),
      ink(" "),
      cell(sanitize(task.title), titleWidth, { color: palette.fg }),
      ...(showBot ? [ink(clipPlain(sanitize(botName(task.assignedAgentId)), 15), { color: palette.fgDim })] : []),
    ]);
  });
  return rows;
}

function priorityColor(priority: number, palette: ThemePalette): string {
  if (priority <= 1) return palette.danger;
  if (priority === 2) return palette.warning;
  if (priority === 3) return palette.accentBright;
  return palette.fgDim;
}

function priorityLabel(priority: number): string {
  const value = Number.isFinite(priority) ? Math.round(priority) : 0;
  if (value < 1 || value > 5) return "P-";
  return `P${value}`;
}

function decisionsRows(state: TuiState, ctx: Ctx): Row[] {
  const { palette } = ctx;
  const locked = state.decisions.filter((decision) => /lock|approv|active|final/i.test(decision.status)).length;
  const rows = viewHeader(ctx, "decision ledger", `${state.decisions.length} decisions · ${locked} locked`);
  if (state.decisions.length === 0) {
    return [...rows, ...emptyRow(ctx, "no decisions recorded yet · /idea opens the first choice flow")];
  }

  state.decisions.forEach((decision, index) => {
    const code = decisionCode(decision, index);
    rows.push([
      ink(code, { color: palette.accentBright, bold: true }),
      ink("  "),
      cell(sanitize(decision.category), 16, { color: palette.fgMuted }),
      ink(" "),
      ink(`[${decision.status}]`, { color: statusColor(decision.status, palette) }),
      ink(" "),
      ink(clipPlain(sanitize(decision.title), Math.max(10, ctx.cols - 42)), { color: palette.fg, bold: true }),
    ]);
    const summary = sanitize(decision.summary).trim();
    if (summary.length > 0) {
      for (const line of wrapText(summary, Math.max(8, ctx.cols - 10))) {
        rows.push([ink("  "), ink(BAR, { color: palette.border }), ink(" "), ink(line, { color: palette.fgDim })]);
      }
    }
    rows.push([]);
  });
  return rows;
}

function decisionCode(decision: DecisionSummary, index: number): string {
  const match = /^DEC-(\d+)/i.exec(decision.id);
  if (match) return `DEC-${match[1].padStart(3, "0")}`;
  return `DEC-${String(index + 1).padStart(3, "0")}`;
}

function quotaRows(quota: QuotaSummary, ctx: Ctx): Row {
  const { palette } = ctx;
  const barWidth = Math.min(24, Math.max(8, ctx.cols - 44));
  const row: Row = [ink(padEndAnsi(clipPlain(sanitize(quota.provider), 14), 16), { color: palette.fgMuted })];
  if (!quota.exposed) {
    row.push(ink("not exposed", { color: palette.fgDim, dim: true }), spaces(2), ink(clipPlain(quota.statusLabel, 28), { color: palette.fgDim }));
    return row;
  }
  if (typeof quota.remainingPercent !== "number" || !Number.isFinite(quota.remainingPercent)) {
    row.push(ink("not reported", { color: palette.fgDim, dim: true }), spaces(2), ink(clipPlain(quota.statusLabel, 28), { color: palette.fgDim }));
    return row;
  }
  const percent = Math.max(0, Math.min(100, Math.round(quota.remainingPercent)));
  const filled = Math.round((percent / 100) * barWidth);
  const color = percent <= 10 ? palette.danger : percent <= 30 ? palette.warning : palette.success;
  row.push(ink("█".repeat(filled), { color }), ink("░".repeat(Math.max(0, barWidth - filled)), { color: palette.border }));
  row.push(spaces(2), ink(`${percent}% left`, { color }));
  if (quota.stale) row.push(spaces(2), ink("stale", { color: palette.warning, dim: true }));
  return row;
}

function statusRows(state: TuiState, ctx: Ctx): Row[] {
  const { palette } = ctx;
  const rows = viewHeader(ctx, "system", state.statusLine);

  const field = (label: string, value: Seg[]): Row => [
    ink(padEndAnsi(label, 12), { color: palette.fgDim }),
    ...value,
  ];

  rows.push(field("daemon", [
    ink(state.daemonUrl, { color: palette.fg }),
    spaces(2),
    ink(state.connected ? "● connected" : "○ offline", { color: state.connected ? palette.success : palette.danger }),
  ]));
  rows.push(field("project", [ink(state.projectId ? state.projectName : "none selected", { color: palette.fgMuted })]));
  rows.push(field("view", [ink(state.view, { color: palette.fgMuted }), spaces(2), ink(`${state.stream.length} stream items`, { color: palette.fgDim })]));

  const swatchColors = [
    palette.bg,
    palette.bgSubtle,
    palette.bgActive,
    palette.fg,
    palette.fgMuted,
    palette.accent,
    palette.accentBright,
    palette.success,
    palette.warning,
    palette.danger,
  ];
  const swatches: Seg[] = [];
  swatchColors.forEach((color) => {
    swatches.push(ink("██", { color }), ink(" "));
  });
  rows.push(field("theme", [
    ink(palette.label, { color: palette.fg }),
    spaces(2),
    ink(palette.id, { color: palette.fgDim }),
    spaces(2),
    ink(palette.useAnsi16 ? "ansi-16" : "truecolor", { color: palette.fgDim }),
  ]));
  rows.push(field("swatches", swatches));
  rows.push(field("palette", [ink(clipPlain(palette.description, Math.max(10, ctx.cols - 14)), { color: palette.fgDim })]));
  rows.push(hairlineRow(ctx, palette.border));
  rows.push([ink("QUOTAS", { color: palette.fg, bold: true })]);
  if (state.quotas.length === 0) {
    rows.push(...emptyRow(ctx, "no provider telemetry reported yet"));
  } else {
    for (const quota of state.quotas) rows.push(quotaRows(quota, ctx));
  }
  return rows;
}

// --- Help overlay ------------------------------------------------------------

const HELP_ENTRIES: { keys: string; action: string }[] = [
  { keys: "Enter", action: "send the composer" },
  { keys: "Tab", action: "complete a slash command or @bot" },
  { keys: "1-9", action: "lock a choice card option" },
  { keys: "Ctrl+O", action: "expand tool calls and diffs" },
  { keys: "Ctrl+T", action: "cycle the theme" },
  { keys: "Ctrl+1-5", action: "switch view" },
  { keys: "PgUp/PgDn", action: "scroll the stream" },
  { keys: "Ctrl+L", action: "repaint the screen" },
  { keys: "Ctrl+C", action: "quit and restore the terminal" },
];

function helpRows(ctx: Ctx, height: number): Row[] {
  const { palette } = ctx;
  const keyWidth = Math.max(...HELP_ENTRIES.map((entry) => entry.keys.length));
  const blockWidth = Math.min(ctx.cols - 4, Math.max(keyWidth + 3 + 30, 44));
  const indent = Math.max(0, Math.floor((ctx.cols - blockWidth) / 2));
  const rows: Row[] = [
    [spaces(indent), ink("KEYBOARD SHORTCUTS", { color: palette.fg, bold: true })],
    [spaces(indent), ink(HAIRLINE.repeat(blockWidth), { color: palette.border })],
    [],
  ];
  for (const entry of HELP_ENTRIES) {
    rows.push([
      spaces(indent),
      ink(padEndAnsi(entry.keys, keyWidth + 3), { color: palette.accentBright }),
      ink(clipPlain(entry.action, Math.max(8, blockWidth - keyWidth - 3)), { color: palette.fgMuted }),
    ]);
  }
  rows.push([], [spaces(indent), ink("Esc or /help to close", { color: palette.fgDim, dim: true })]);
  return fitRows(rows, height, "top");
}

// --- Composer ----------------------------------------------------------------

interface ComposerBlock {
  rows: Row[];
  promptIndex: number;
  cursorCol: number;
}

function autocompleteRows(state: TuiState, ctx: Ctx, count: number): Row[] {
  const { palette } = ctx;
  const suggestions = getAutocompleteSuggestions(state).slice(0, count);
  return suggestions.map((suggestion) => {
    const value = clipPlain(suggestion.value, 16);
    return [
      ink("  "),
      ink(padEndAnsi(value, 16), { color: palette.accentBright }),
      ink(" "),
      ink(clipPlain(suggestion.description, Math.max(10, ctx.cols - 22)), { color: palette.fgDim }),
    ];
  });
}

/** Keeps the caret inside the composer by scrolling the text window. */
function windowComposer(text: string, cursor: number, available: number): { text: string; marker: boolean; caret: number } {
  const before = text.slice(0, cursor);
  const beforeWidth = cellWidth(before);
  if (beforeWidth <= available) return { text, marker: false, caret: beforeWidth };

  let start = cursor;
  let width = 0;
  while (start > 0) {
    const previous = start - 1;
    const code = text.charCodeAt(previous);
    const step = code >= 0xdc00 && code <= 0xdfff && previous >= 1 ? 2 : 1;
    const from = previous - step + 1;
    const char = text.slice(from, start);
    const size = isWideCode(char.codePointAt(0) ?? 0) ? 2 : 1;
    if (width + size > Math.max(1, available - 1)) break;
    width += size;
    start = from;
  }
  return { text: text.slice(start), marker: start > 0, caret: width };
}

function composerBlock(state: TuiState, ctx: Ctx, acCount: number, hintRows: number): ComposerBlock {
  const { palette } = ctx;
  const rows: Row[] = [];
  if (acCount > 0) rows.push(...autocompleteRows(state, ctx, acCount));

  const active = ctx.busy || state.composer.length > 0;
  rows.push(hairlineRow(ctx, active ? palette.accent : palette.borderStrong));

  const promptIndex = rows.length;
  const cursor = Math.max(0, Math.min(Math.floor(state.cursor) || 0, state.composer.length));
  const available = Math.max(1, ctx.cols - PROMPT_WIDTH - 1);
  const win = windowComposer(state.composer, cursor, available);
  const promptRow: Row = [ink(`${PROMPT_GLYPH} `, { color: palette.accentBright, bold: true })];
  if (state.composer.length === 0) {
    promptRow.push(ink(clipPlain("Message Main Agent, /idea, /theme, @bot...", available), { color: palette.fgDim }));
  } else {
    if (win.marker) promptRow.push(ink("…", { color: palette.fgDim }));
    promptRow.push(ink(win.text, { color: palette.fg }));
  }
  rows.push(promptRow);
  const cursorCol = PROMPT_WIDTH + (win.marker ? 1 : 0) + win.caret + 1;

  if (hintRows > 0) {
    rows.push([
      ink("  "),
      ink(clipPlain("Ctrl+T theme · Ctrl+O tools/diffs · PgUp/Dn scroll · Ctrl+1-5 views · Ctrl+C quit", Math.max(8, ctx.cols - 2)), {
        color: palette.fgDim,
        dim: true,
      }),
    ]);
  }
  return { rows, promptIndex, cursorCol };
}

// --- Middle region dispatch --------------------------------------------------

function middleRows(state: TuiState, ctx: Ctx, height: number): Row[] {
  if (state.showHelp) return helpRows(ctx, height);

  if (state.view === "chat") return streamRows(state, ctx, height);

  const offset = Math.max(0, Math.floor(state.scrollOffset) || 0);
  const body =
    state.view === "bots"
      ? botsRows(state, ctx)
      : state.view === "tasks"
        ? tasksRows(state, ctx)
        : state.view === "decisions"
          ? decisionsRows(state, ctx)
          : statusRows(state, ctx);
  const visible = offset > 0 ? body.slice(0, Math.max(0, body.length - offset)) : body;
  return fitRows(visible, height, "top");
}

// --- Public entry point ------------------------------------------------------

export interface RenderFrameOptions {
  noColor?: boolean;
}

export interface RenderFrameResult {
  lines: string[];
  cursorRow: number;
  cursorCol: number;
  ansi: string;
}

/**
 * Lays out one whole alternate-screen frame. Pure: the same state, size and
 * options always produce the same bytes.
 */
export function renderFrame(
  state: TuiState,
  cols: number,
  rows: number,
  opts: RenderFrameOptions = {},
): RenderFrameResult {
  const width = Math.max(1, Math.floor(Number.isFinite(cols) ? cols : 80));
  const total = Math.max(MIN_ROWS, Math.floor(Number.isFinite(rows) ? rows : 24));
  const palette = getTheme(state.theme);
  const noColor = opts.noColor === true;
  const ctx: Ctx = {
    palette,
    noColor,
    cols: width,
    paintBg: !noColor && !palette.useAnsi16,
    tick: Math.max(0, Math.floor(state.frameTick) || 0),
    busy: state.busy === true,
  };

  const suggestions = getAutocompleteSuggestions(state);
  let acCount = Math.min(AC_LIMIT, suggestions.length);
  let hintRows = 1;
  const middleHeight = (): number => total - HEADER_ROWS - acCount - 2 - hintRows;
  while (middleHeight() < 1 && acCount > 0) acCount -= 1;
  while (middleHeight() < 1 && hintRows > 0) hintRows -= 1;
  const middle = Math.max(1, middleHeight());

  const header = headerRows(state, ctx);
  const body = middleRows(state, ctx, middle);
  const composer = composerBlock(state, ctx, acCount, hintRows);

  const rowsOut: Row[] = [...header, ...body, ...composer.rows];
  const painted = rowsOut.map((row) => paintRow(ctx, row, width));

  // Belt and braces: keep the frame exactly `total` rows even if a section
  // misprices itself, so the runtime never has to reconcile the height.
  while (painted.length < total) painted.push(paintRow(ctx, [], width));
  if (painted.length > total) {
    const overflow = painted.length - total;
    painted.splice(HEADER_ROWS + Math.max(0, middle - overflow), overflow);
  }

  const cursorRow = HEADER_ROWS + middle + composer.promptIndex + 1;
  const cursorCol = Math.max(1, Math.min(composer.cursorCol, width));
  let ansi = RESET;
  for (let index = 0; index < painted.length; index += 1) {
    ansi += moveTo(index + 1, 1) + painted[index];
  }
  ansi += moveTo(cursorRow, cursorCol);

  return { lines: painted, cursorRow, cursorCol, ansi };
}
