import { bg, moveTo, padEndAnsi, RESET, stripAnsi, style, truncateAnsi, visibleWidth, wrapText } from "../themes/ansi";
import { getTheme } from "../themes/palettes";
import { getCelestialGlyph, renderHeaderMark, renderSaturnBanner, renderSidebarSaturn } from "../themes/saturnArt";
import type {
  ActiveChannel,
  BotSummary,
  DecisionSummary,
  HandoffNote,
  InlineDiffFile,
  QuotaSummary,
  SidebarItem,
  StreamChoiceCard,
  StreamEntry,
  ThemePalette,
  ToolCallItem,
  TuiState,
  WorkspaceDiffFile,
} from "../types";
import {
  buildSidebarItems,
  getActiveStream,
  getAutocompleteSuggestions,
  getComposerTargetLabel,
  SLASH_COMMANDS,
} from "./state";

/**
 * Proto-06 frame renderer: numbered bot sidebar + Concept 04 stream.
 *
 * Layout, top to bottom:
 *
 * 1. A two-row strip header (brand and daemon slot, then the action and alert
 *    strip) over one full-width hairline. Ultra-short terminals keep row one
 *    and the hairline only.
 * 2. A two-column body: a 32-column numbered sidebar and the main pane, split
 *    by a single `│`. Below 92 columns (or when the sidebar is hidden) the
 *    pane takes the whole width.
 * 3. A pinned, addressed composer.
 *
 * Every frame is laid out on plain text widths first and colourised afterwards,
 * so geometry never depends on the theme. Three invariants hold on every call:
 *
 * 1. `lines.length` is exactly the requested row count.
 * 2. `visibleWidth(line) <= cols` for every line, so the terminal never wraps.
 * 3. Coloured rows pad to exactly `cols`; `noColor` rows carry no escapes.
 */
const MIN_ROWS = 6;
const COMPACT_ROWS = 14;
const SIDEBAR_W = 32;
const TWO_COLUMN_MIN = 92;
const AC_LIMIT = 4;
const DIFF_LINE_LIMIT = 60;
const TOOL_DETAIL_LIMIT = 12;
const BODY_INDENT = 2;
const HAIRLINE = "─";
const BAR = "│";

// --- Segment model -----------------------------------------------------------

interface Attr {
  color?: string;
  bg?: string;
  bold?: boolean;
  dim?: boolean;
  underline?: boolean;
  inverse?: boolean;
}

interface Seg {
  text: string;
  color?: string;
  bg?: string;
  bold?: boolean;
  dim?: boolean;
  underline?: boolean;
  inverse?: boolean;
}

type Row = Seg[];
/** A strip fragment: one logical unit that may be dropped whole when short. */
type Chunk = Seg[];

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

function plainText(row: Row): string {
  let out = "";
  for (const piece of row) out += piece.text;
  return out;
}

function paintSeg(ctx: Ctx, piece: Seg): string {
  if (piece.text.length === 0) return "";
  if (!piece.color && !piece.bg && !piece.bold && !piece.dim && !piece.underline && !piece.inverse) {
    return piece.text;
  }
  return style(
    piece.text,
    {
      fg: piece.color,
      bg: piece.bg,
      bold: piece.bold,
      dim: piece.dim,
      underline: piece.underline,
      inverse: piece.inverse,
    },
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

/** Clips plain text to `width` cells with no marker, measured cell by cell. */
function clip(text: string, width: number): string {
  if (width <= 0) return "";
  if (visibleWidth(text) <= width) return text;
  let out = "";
  let used = 0;
  for (const glyph of text) {
    const size = visibleWidth(glyph);
    if (used + size > width) break;
    out += glyph;
    used += size;
  }
  return out;
}

/** Clips plain text to `width` cells, ending with an ellipsis when cut. */
function clipPlain(text: string, width: number): string {
  if (width <= 0) return "";
  if (visibleWidth(text) <= width) return text;
  if (width === 1) return clip(text, 1);
  return `${clip(text, width - 1)}…`;
}

/** A fixed-width table cell: clipped text plus the padding to fill `width`. */
function cell(text: string, width: number, attr: Attr = {}): Seg {
  return ink(padEndAnsi(clipPlain(text, width), width), attr);
}

/** Right-aligns `text` inside `width` cells so numbers and timings line up. */
function rightCell(text: string, width: number): string {
  const clipped = clipPlain(text, width);
  return " ".repeat(Math.max(0, width - visibleWidth(clipped))) + clipped;
}

/** Clips or pads a row to exactly `width` cells, appending blank padding. */
function padSegs(row: Row, width: number): Row {
  const out: Row = [];
  let used = 0;
  for (const piece of row) {
    if (used >= width) break;
    let text = piece.text;
    if (used + visibleWidth(text) > width) text = clip(text, width - used);
    if (text.length > 0) out.push({ ...piece, text });
    used += visibleWidth(text);
  }
  if (used < width) out.push(spaces(width - used));
  return out;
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

/** `1 bot` / `3 bots`: counts never read as `1 bots`. */
function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? "" : "s"}`;
}

function basename(path: string): string {
  const parts = (path ?? "").split(/[\\/]/);
  return parts[parts.length - 1] ?? path;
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

// --- Derived state -----------------------------------------------------------

/** Fills the proto-06 fields when an older reducer state reaches the renderer. */
function normalize(state: TuiState): TuiState {
  return {
    ...state,
    activeChannel: state.activeChannel ?? { kind: "main" },
    projects: state.projects ?? [],
    unreadByBot: state.unreadByBot ?? {},
    unreadTeam: state.unreadTeam ?? 0,
    workspaceDiffs: state.workspaceDiffs ?? [],
    focus: state.focus ?? "composer",
    sidebarVisible: state.sidebarVisible !== false,
    sidebarIndex: state.sidebarIndex ?? 0,
    stream: state.stream ?? [],
    teamStream: state.teamStream ?? [],
    bots: state.bots ?? [],
    tasks: state.tasks ?? [],
    decisions: state.decisions ?? [],
    quotas: state.quotas ?? [],
  };
}

function projectIndex(state: TuiState): { index: number; total: number } | null {
  const total = state.projects.length;
  if (total === 0) return null;
  const found = state.projects.findIndex((project) => project.id === state.projectId);
  return { index: (found === -1 ? 0 : found) + 1, total };
}

function workingBots(state: TuiState): BotSummary[] {
  return state.bots.filter((bot) => /work|busy|run|active|progress/i.test(bot.status ?? ""));
}

function blockedBots(state: TuiState): BotSummary[] {
  return state.bots.filter((bot) => /block|fail|error|reject|cancel/i.test(bot.status ?? ""));
}

function unreadTotal(state: TuiState): number {
  let total = state.unreadTeam;
  for (const value of Object.values(state.unreadByBot)) {
    if (Number.isFinite(value)) total += value;
  }
  return Math.max(0, total);
}

function openChoices(state: TuiState): number {
  return getActiveStream(state).filter((entry) => entry.choiceCard?.status === "open").length;
}

/** `daemon ● 127.0.0.1:4310` never leaks credentials or a trailing path. */
function daemonEndpoint(url: string | undefined): string {
  const value = (url ?? "").trim();
  if (value.length === 0) return "unknown";
  const scheme = /^[a-z][a-z0-9+.-]*:\/\//i.exec(value);
  const rest = scheme ? value.slice(scheme[0].length) : value;
  const hostPort = (rest.split(/[/?#]/)[0] ?? "").replace(/^.*@/, "");
  return hostPort.length > 0 ? hostPort : "unknown";
}

function quotaHeadroom(state: TuiState): { provider: string; percent: number } | null {
  for (const quota of state.quotas) {
    if (!quota.exposed) continue;
    if (typeof quota.remainingPercent !== "number" || !Number.isFinite(quota.remainingPercent)) continue;
    return { provider: quota.provider, percent: Math.max(0, Math.min(100, Math.round(quota.remainingPercent))) };
  }
  return null;
}

function exposedQuotas(state: TuiState): QuotaSummary[] {
  return state.quotas.filter(
    (quota) => quota.exposed && typeof quota.remainingPercent === "number" && Number.isFinite(quota.remainingPercent),
  );
}

function meterSegs(percent: number, width: number, filled: string, empty: string): Seg[] {
  const cells = Math.max(0, Math.floor(width));
  const on = Math.round((Math.max(0, Math.min(100, percent)) / 100) * cells);
  return [ink("█".repeat(on), { color: filled }), ink("░".repeat(Math.max(0, cells - on)), { color: empty })];
}

function isActiveTarget(left: ActiveChannel, right: ActiveChannel): boolean {
  if (!left || !right || left.kind !== right.kind) return false;
  if (left.kind === "bot" && right.kind === "bot") return left.botId === right.botId;
  if (left.kind === "diff" && right.kind === "diff") return left.path === right.path;
  return true;
}

// --- Header strip ------------------------------------------------------------

function joinChunks(chunks: Chunk[], sep: string, separatorColor: string): Row {
  const out: Row = [];
  chunks.forEach((chunk, index) => {
    if (index > 0) out.push(ink(sep, { color: separatorColor }));
    out.push(...chunk);
  });
  return out;
}

/**
 * Lays a left cluster and a right cluster on one row. Segments drop whole, from
 * the tail first, so a label never gets sliced mid-word.
 */
function stripRow(ctx: Ctx, leftChunks: Chunk[], rightChunks: Chunk[], sep: string): Row {
  const left = leftChunks.filter((chunk) => chunk.length > 0);
  const right = rightChunks.filter((chunk) => chunk.length > 0);
  const separatorColor = ctx.palette.fgDim;
  const widthOf = (chunks: Chunk[]): number =>
    chunks.length === 0 ? 0 : rowWidth(joinChunks(chunks, sep, separatorColor));
  const fits = (): boolean =>
    widthOf(left) + widthOf(right) + (left.length > 0 && right.length > 0 ? 1 : 0) <= ctx.cols;
  while (!fits() && left.length > 1) left.pop();
  while (!fits() && right.length > 0) right.pop();
  const used = widthOf(left) + widthOf(right);
  const gap = Math.max(left.length > 0 && right.length > 0 ? 1 : 0, ctx.cols - used);
  return [...joinChunks(left, sep, separatorColor), spaces(gap), ...joinChunks(right, sep, separatorColor)];
}

function headerRow1(state: TuiState, ctx: Ctx): Row {
  const { palette } = ctx;
  const brand: Chunk = [
    raw(renderHeaderMark(palette, ctx.tick, ctx.busy, ctx.noColor)),
    spaces(1),
    ink("BOT FACTORY", { color: palette.fg, bold: true }),
  ];
  const project: Chunk = [
    ink("·", { color: palette.border }),
    spaces(1),
    ink(clipPlain(state.projectName || "no project", 28), {
      color: state.projectId ? palette.fgMuted : palette.fgDim,
    }),
  ];
  const team = projectIndex(state);
  const teamChunk: Chunk = team
    ? [
        ink("·", { color: palette.border }),
        spaces(1),
        ink("team ", { color: palette.fgDim }),
        ink(String(team.index), { color: palette.accentBright, bold: true }),
        ink(`/${team.total}`, { color: palette.fgDim }),
      ]
    : [];
  const working = workingBots(state).length;
  const botsChunk: Chunk = [
    ink("·", { color: palette.border }),
    spaces(1),
    ink(plural(state.bots.length, "bot"), { color: palette.fgDim }),
    ink(" · ", { color: palette.fgDim }),
    ink(`${working} working`, { color: palette.accentBright }),
  ];

  const endpoint = daemonEndpoint(state.daemonUrl);
  const daemonChunk: Chunk = state.connected
    ? [
        ink("daemon ", { color: palette.fgDim }),
        ink("●", { color: palette.success }),
        spaces(1),
        ink(endpoint, { color: palette.fg }),
      ]
    : [
        ink("daemon ", { color: palette.fgDim }),
        ink("○", { color: palette.danger }),
        spaces(1),
        ink("offline", { color: palette.danger }),
      ];
  const headroom = quotaHeadroom(state);
  const quotaChunk: Chunk = headroom
    ? [
        spaces(2),
        ink("quota ", { color: palette.fgDim }),
        ink("[", { color: palette.border }),
        ...meterSegs(headroom.percent, 6, palette.accentBright, palette.border),
        ink("]", { color: palette.border }),
        spaces(1),
        ink(`${headroom.percent}%`, { color: palette.fgDim }),
      ]
    : [];

  return stripRow(ctx, [brand, project, teamChunk, botsChunk], [daemonChunk, quotaChunk], " ");
}

function headerRow2(state: TuiState, ctx: Ctx): Row {
  const { palette } = ctx;
  const action = (key: string, label: string): Chunk => [
    ink(key, { color: palette.accentBright }),
    ink(` ${label}`, { color: palette.fgDim }),
  ];
  const left: Chunk[] = [
    action("Alt+1-9", "channel"),
    action("Tab", "sidebar"),
    action("j/k", "move"),
    action("Alt+←/→", "team"),
    action("Ctrl+B", "hide"),
  ];

  const unread = unreadTotal(state);
  const blocked = blockedBots(state).length;
  const choices = openChoices(state);
  const right: Chunk[] = [];
  if (unread > 0) right.push([ink(`${unread} unread`, { color: palette.fg })]);
  if (blocked > 0) right.push([ink(`${blocked} blocked`, { color: palette.danger })]);
  if (choices > 0) right.push([ink(`${choices} choice open`, { color: palette.accentBright })]);
  right.push([ink(palette.label, { color: palette.fgDim })]);

  return stripRow(ctx, left, right, "  ·  ");
}

function headerRows(state: TuiState, ctx: Ctx, compact: boolean): Row[] {
  const rows: Row[] = [headerRow1(state, ctx)];
  if (!compact) rows.push(headerRow2(state, ctx));
  rows.push(hairlineRow(ctx, ctx.palette.border));
  return rows;
}

// --- Sidebar -----------------------------------------------------------------

type DotTone = "working" | "done" | "blocked" | "none";

function statusDot(status: string | undefined): { glyph: string; tone: DotTone } {
  const value = (status ?? "").toLowerCase();
  if (/block|fail|error|reject|cancel/.test(value)) return { glyph: "!", tone: "blocked" };
  if (/done|complete|pass|verified|merged|success|locked/.test(value)) return { glyph: "✓", tone: "done" };
  if (/work|busy|run|active|progress/.test(value)) return { glyph: "●", tone: "working" };
  return { glyph: "", tone: "none" };
}

function dotColor(tone: DotTone, palette: ThemePalette): string {
  if (tone === "blocked") return palette.danger;
  if (tone === "done") return palette.success;
  return palette.accentBright;
}

/**
 * Slot label: `[3]`, or three blanks once the reducer stops numbering at nine —
 * those rows stay reachable with `j`/`k` but carry no Alt shortcut.
 */
function sidebarSlotLabel(item: SidebarItem): string {
  if (typeof item.slot === "number" && Number.isFinite(item.slot)) return `[${Math.max(1, Math.floor(item.slot))}]`;
  return "   ";
}

function sideRule(ctx: Ctx): Row {
  return [ink(HAIRLINE.repeat(SIDEBAR_W - 2), { color: ctx.palette.border }), spaces(2)];
}

function sideSection(ctx: Ctx, title: string, detail: Chunk): Row {
  const { palette } = ctx;
  return padSegs(
    [ink(title, { color: palette.fg }), ink(" · ", { color: palette.border }), ...detail],
    SIDEBAR_W,
  );
}

/**
 * Paints one selectable row: a full-width cobalt pill when it is the active
 * channel, a `bgActive` band with a `▸` when the keyboard cursor sits on it.
 */
const CURSOR_MARK = "▸ ";

function platedRow(segs: Row, width: number, selected: boolean, cursor: boolean, ctx: Ctx): Row {
  const { palette } = ctx;
  const contentWidth = Math.max(6, width - (cursor ? CURSOR_MARK.length : 0));
  // The pill drops the inner inks on purpose: the mockup reads as one solid bar.
  if (selected) {
    const row: Row = [];
    if (cursor) row.push(ink(CURSOR_MARK, { bg: palette.accent, color: palette.accentFg, bold: true }));
    row.push(ink(plainText(padSegs(segs, contentWidth)), { bg: palette.accent, color: palette.accentFg, bold: true }));
    return row;
  }
  if (cursor) {
    const row: Row = [ink(CURSOR_MARK, { color: palette.accentBright, bg: palette.bgActive })];
    for (const seg of padSegs(segs, contentWidth)) row.push({ ...seg, bg: palette.bgActive });
    return row;
  }
  return padSegs(segs, contentWidth);
}

function sidebarItemRow(state: TuiState, ctx: Ctx, items: SidebarItem[], item: SidebarItem, width: number): Row {
  const { palette } = ctx;
  const selected = isActiveTarget(state.activeChannel, item.target);
  const index = items.indexOf(item);
  const cursor = state.focus === "sidebar" && index >= 0 && state.sidebarIndex === index;
  const contentWidth = Math.max(6, width - (cursor ? CURSOR_MARK.length : 0));
  const number = sidebarSlotLabel(item);
  const segs: Row = [];

  const additions = Number.isFinite(item.additions) ? Math.max(0, Math.floor(item.additions as number)) : 0;
  const deletions = Number.isFinite(item.deletions) ? Math.max(0, Math.floor(item.deletions as number)) : 0;
  const addText = `+${additions}`;
  const delText = `-${deletions}`;
  const countsWidth = visibleWidth(addText) + 1 + visibleWidth(delText);
  const nameWidth = Math.max(6, contentWidth - visibleWidth(number) - 1 - countsWidth - 1);
  segs.push(ink(number, { color: palette.fgDim }), spaces(1));
  segs.push(cell(sanitize(item.label), nameWidth, { color: palette.fg, bold: selected }), spaces(1));
  segs.push(ink(addText, { color: palette.diffAdd }), spaces(1), ink(delText, { color: palette.diffDel }));

  return platedRow(segs, width, selected, cursor, ctx);
}

/** `[7] (*) Sol-Prime ●`: numbered channel or bot slot with its status dot. */
function channelItemRow(state: TuiState, ctx: Ctx, items: SidebarItem[], item: SidebarItem, width: number): Row {
  const { palette } = ctx;
  const selected = isActiveTarget(state.activeChannel, item.target);
  const index = items.indexOf(item);
  const cursor = state.focus === "sidebar" && index >= 0 && state.sidebarIndex === index;
  const contentWidth = Math.max(6, width - (cursor ? CURSOR_MARK.length : 0));
  const number = sidebarSlotLabel(item);
  const gel = statusDot(item.status);
  // The reducer hands badges pre-formatted (`[2]` for unread, `4 locked`).
  const badgeText = item.badge && item.badge.length > 0 ? ` ${item.badge}` : "";
  const glyph = item.botRole ? getCelestialGlyph(item.botRole, item.status ?? "", ctx.tick).symbol : "";
  const glyphWidth = glyph.length > 0 ? visibleWidth(glyph) + 1 : 0;
  const suffixWidth = visibleWidth(badgeText) + (gel.glyph ? 2 : 0);
  // Natural label width, so the badge and the status dot hug the handle.
  const labelWidth = Math.max(3, contentWidth - visibleWidth(number) - 1 - glyphWidth - suffixWidth);

  const segs: Row = [ink(number, { color: palette.fgDim }), spaces(1)];
  if (glyph.length > 0) segs.push(ink(glyph, { color: palette.saturnBody }), spaces(1));
  segs.push(ink(clipPlain(sanitize(item.label), labelWidth), { color: palette.fg, bold: selected }));
  if (badgeText) segs.push(ink(badgeText, { color: palette.accentBright }));
  if (gel.glyph) segs.push(ink(` ${gel.glyph}`, { color: dotColor(gel.tone, palette) }));

  return platedRow(segs, width, selected, cursor, ctx);
}

/** `DECISIONS · 4 locked` doubles as the section header and a numbered slot. */
function decisionItemRow(state: TuiState, ctx: Ctx, items: SidebarItem[], item: SidebarItem, width: number): Row {
  const { palette } = ctx;
  const selected = isActiveTarget(state.activeChannel, item.target);
  const index = items.indexOf(item);
  const cursor = state.focus === "sidebar" && index >= 0 && state.sidebarIndex === index;
  const contentWidth = Math.max(6, width - (cursor ? CURSOR_MARK.length : 0));
  const number = sidebarSlotLabel(item);
  const detail = item.badge && item.badge.length > 0 ? item.badge : "locked";
  const titleWidth = Math.max(4, contentWidth - visibleWidth(number) - 1 - 3 - visibleWidth(detail));

  const segs: Row = [
    ink(number, { color: palette.fgDim }),
    spaces(1),
    ink(clipPlain(sanitize(item.label || "DECISIONS"), titleWidth), { color: palette.fg, bold: true }),
    ink(" · ", { color: palette.border }),
    ink(clipPlain(detail, 12), { color: palette.accentBright }),
  ];
  return platedRow(segs, width, selected, cursor, ctx);
}

interface SidebarBlock {
  rows: Row[];
  /** Higher numbers are dropped first when the column runs out of room. */
  drop: number;
}

// Shed order: 1 is dropped first, so the Saturn emblem and the channel list are
// the last things standing on a short terminal.
const DROP_FOOTER_STARS = 1;
const DROP_FOOTER_VERSION = 2;
const DROP_QUOTA = 3;
const DROP_STATUS = 4;
const DROP_REVIEW = 5;
const DROP_HAIRLINE = 6;
const DROP_EMBLEM = 7;

function compactBrandRow(ctx: Ctx): Row {
  const { palette } = ctx;
  return padSegs(
    [
      raw(renderHeaderMark(palette, ctx.tick, ctx.busy, ctx.noColor)),
      spaces(1),
      ink("SATURN-9", { color: palette.fg, bold: true }),
      ink(" · ", { color: palette.border }),
      ink("v2.5", { color: palette.fgDim }),
    ],
    SIDEBAR_W,
  );
}

function sidebarBlocks(state: TuiState, ctx: Ctx): SidebarBlock[] {
  const { palette } = ctx;
  const items = buildSidebarItems(state);
  const channels = items.filter((item) => item.section === "channel");
  const files = items.filter((item) => item.section === "review" && item.target.kind === "diff");
  const decisions = items.filter((item) => item.section === "review" && item.target.kind === "decisions");
  const blocks: SidebarBlock[] = [];

  blocks.push({
    rows: renderSidebarSaturn(SIDEBAR_W, palette, ctx.tick, ctx.noColor).map((line) => [raw(line)]),
    drop: DROP_EMBLEM,
  });
  blocks.push({ rows: [sideRule(ctx)], drop: 0 });

  const team = projectIndex(state);
  const countText = team ? `${team.index}/${team.total}` : "";
  const teamCount = state.projects.length > 0 ? state.projects.length : 1;
  blocks.push({
    rows: [
      padSegs(
        [
          ink("◀ ", { color: palette.fgDim }),
          ink(clipPlain(state.projectName || "Bot Factory", SIDEBAR_W - 12), { color: palette.fg, bold: true }),
          ink(" ▶", { color: palette.fgDim }),
          ...(countText.length > 0 ? [spaces(2), ink(countText, { color: palette.fgDim })] : []),
        ],
        SIDEBAR_W,
      ),
      padSegs(
        [
          ink(`${teamCount} team${teamCount === 1 ? "" : "s"}`, { color: palette.fgDim }),
          ink(" · ", { color: palette.border }),
          ink("alt+←/→", { color: palette.accentBright }),
          ink(" switch", { color: palette.fgDim }),
        ],
        SIDEBAR_W,
      ),
    ],
    drop: 0,
  });
  blocks.push({ rows: [sideRule(ctx)], drop: DROP_HAIRLINE });

  const channelRows: Row[] = [sideSection(ctx, "CHANNELS", [ink("alt+1-9", { color: palette.fgDim })])];
  for (const item of channels) channelRows.push(channelItemRow(state, ctx, items, item, SIDEBAR_W));
  // An empty team still gets a Main slot so numbering never starts at two.
  if (channels.length === 0) {
    channelRows.push(
      padSegs([ink("[1]", { color: palette.fgDim }), spaces(1), ink("#main", { color: palette.fg, bold: true })], SIDEBAR_W),
    );
  }
  blocks.push({ rows: channelRows, drop: 0 });

  if (files.length > 0) {
    const rows: Row[] = [
      sideRule(ctx),
      sideSection(ctx, "CODE REVIEW", [ink(`${files.length} open`, { color: palette.fgDim })]),
    ];
    for (const item of files) rows.push(sidebarItemRow(state, ctx, items, item, SIDEBAR_W));
    blocks.push({ rows, drop: DROP_REVIEW });
  }

  if (decisions.length > 0) {
    const rows: Row[] = decisions.map((item) => decisionItemRow(state, ctx, items, item, SIDEBAR_W));
    blocks.push({ rows, drop: DROP_REVIEW });
  }

  const working = workingBots(state);
  if (working.length > 0) {
    const rows: Row[] = [
      sideRule(ctx),
      sideSection(ctx, "STATUS", [ink(`${working.length} working`, { color: palette.fgDim })]),
    ];
    for (const bot of working.slice(0, 3)) {
      rows.push(
        padSegs(
          [
            ink("●", { color: palette.accentBright }),
            spaces(1),
            ink(clipPlain(sanitize(bot.name), 12), { color: palette.fg, bold: true }),
            spaces(2),
            ink(clipPlain(sanitize(bot.status), 8), { color: palette.fgDim }),
          ],
          SIDEBAR_W,
        ),
      );
    }
    blocks.push({ rows, drop: DROP_STATUS });
  }

  const quotas = exposedQuotas(state);
  if (quotas.length > 0) {
    const rows: Row[] = [sideSection(ctx, "QUOTA", [ink("exposed", { color: palette.fgDim })])];
    for (const quota of quotas.slice(0, 3)) {
      const percent = Math.max(0, Math.min(100, Math.round(quota.remainingPercent as number)));
      const providerWidth = 13;
      const barWidth = Math.max(4, Math.min(9, SIDEBAR_W - providerWidth - 6));
      const filled = percent <= 10 ? palette.danger : percent <= 30 ? palette.warning : palette.success;
      rows.push(
        padSegs(
          [
            cell(sanitize(quota.provider), providerWidth, { color: palette.fgMuted }),
            spaces(1),
            ...meterSegs(percent, barWidth, filled, palette.border),
            spaces(1),
            ink(`${percent}%`, { color: palette.fgDim }),
          ],
          SIDEBAR_W,
        ),
      );
    }
    blocks.push({ rows, drop: DROP_QUOTA });
  } else if (state.quotas.length > 0) {
    blocks.push({
      rows: [sideSection(ctx, "QUOTA", [ink("not exposed", { color: palette.fgDim, dim: true })])],
      drop: DROP_QUOTA,
    });
  }

  blocks.push({
    rows: [sideRule(ctx), padSegs([ink("   ·      ·     *", { color: palette.starDim })], SIDEBAR_W)],
    drop: DROP_FOOTER_STARS,
  });
  blocks.push({
    rows: [
      padSegs(
        [
          ink("proto-06", { color: palette.fgDim }),
          ink(" · ", { color: palette.border }),
          ink("saturn ring", { color: palette.fgDim }),
          spaces(1),
          ink("v2.5", { color: palette.fgDim }),
        ],
        SIDEBAR_W,
      ),
    ],
    drop: DROP_FOOTER_VERSION,
  });

  return blocks;
}

/** Fits the sidebar blocks into `height` rows by dropping whole optional blocks. */
function sidebarRows(state: TuiState, ctx: Ctx, height: number): Row[] {
  const blocks = sidebarBlocks(state, ctx);
  const total = (list: SidebarBlock[]): number => list.reduce((sum, block) => sum + block.rows.length, 0);
  let kept = blocks.slice();
  const levels = [...new Set(blocks.map((block) => block.drop).filter((value) => value > 0))].sort((a, b) => a - b);
  for (const level of levels) {
    if (total(kept) <= height) break;
    kept = kept.filter((block) => block.drop !== level);
    if (level === DROP_EMBLEM) kept = [{ rows: [compactBrandRow(ctx)], drop: 0 }, ...kept];
  }
  let rows = kept.flatMap((block) => block.rows);
  if (rows.length > height) rows = rows.slice(0, height);
  while (rows.length < height) rows.push([]);
  return rows.map((row) => padSegs(row, SIDEBAR_W));
}

// --- Chat stream -------------------------------------------------------------

const TOOL_DURATION_WIDTH = 8;
const TOOL_STATUS_WIDTH = 8;
const TOOL_GUTTER = 2;

interface ToolLayout {
  nameWidth: number;
  targetWidth: number;
  durationWidth: number;
  statusWidth: number;
}

/** Column plan for one entry's tool calls: names, targets, timings all line up. */
function toolLayout(tools: ToolCallItem[], cols: number): ToolLayout {
  let nameWidth = 0;
  let targetWidth = 0;
  let statusWidth = TOOL_STATUS_WIDTH;
  for (const tool of tools) {
    nameWidth = Math.max(nameWidth, visibleWidth(sanitize(tool.name)));
    if (tool.target) targetWidth = Math.max(targetWidth, visibleWidth(sanitize(tool.target)));
    const label = tool.status === "done" ? "done" : tool.status;
    statusWidth = Math.max(statusWidth, visibleWidth(`[${label}]`));
  }
  nameWidth = Math.min(18, Math.max(8, nameWidth));
  statusWidth = Math.min(12, statusWidth);
  const fixed = 1 + 1 + 1 + 1 + nameWidth + TOOL_GUTTER * 4 + TOOL_DURATION_WIDTH + statusWidth;
  const budget = Math.max(10, cols - fixed);
  return {
    nameWidth,
    targetWidth: Math.min(28, Math.min(Math.max(10, targetWidth), budget)),
    durationWidth: TOOL_DURATION_WIDTH,
    statusWidth,
  };
}

function toolRows(tool: ToolCallItem, ctx: Ctx, layout: ToolLayout): Row[] {
  const { palette } = ctx;
  const rows: Row[] = [];
  const statusLabel = tool.status === "done" ? "done" : tool.status;
  rows.push([
    ink(BAR, { color: palette.accent }),
    ink(" "),
    ink(tool.collapsed ? "▸" : "▾", { color: palette.accentBright }),
    ink(" "),
    cell(sanitize(tool.name), layout.nameWidth, { color: palette.fg, bold: true }),
    spaces(TOOL_GUTTER),
    cell(tool.target ? sanitize(tool.target) : "", layout.targetWidth, { color: palette.fgDim }),
    spaces(TOOL_GUTTER),
    ink(
      rightCell(typeof tool.durationMs === "number" ? `(${formatDuration(tool.durationMs)})` : "", layout.durationWidth),
      { color: palette.fgDim },
    ),
    spaces(TOOL_GUTTER),
    ink(rightCell(`[${statusLabel}]`, layout.statusWidth), { color: statusColor(tool.status, palette) }),
  ]);
  if (tool.collapsed) return rows;

  const bodyWidth = Math.max(8, ctx.cols - BODY_INDENT - 4);
  const summary = sanitize(tool.summary, true).trim();
  if (summary.length > 0) {
    for (const line of wrapText(summary, bodyWidth)) {
      rows.push([ink(BAR, { color: palette.border }), spaces(3), ink(line, { color: palette.fgMuted })]);
    }
  }
  const detail = sanitize(tool.detail, true)
    .split("\n")
    .filter((line) => line.trim().length > 0);
  for (const line of detail.slice(0, TOOL_DETAIL_LIMIT)) {
    rows.push([
      ink(BAR, { color: palette.border }),
      spaces(3),
      ink(clip(line.trimEnd(), bodyWidth), { color: palette.fgDim }),
    ]);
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
  const lines = (patch ?? "").split(/\r?\n/).filter((line, index, all) => line.length > 0 || index < all.length - 1);
  for (const line of lines.slice(0, DIFF_LINE_LIMIT)) {
    const color = line.startsWith("@@")
      ? palette.diffHunk
      : line.startsWith("+") && !line.startsWith("+++")
        ? palette.diffAdd
        : line.startsWith("-") && !line.startsWith("---")
          ? palette.diffDel
          : palette.fgDim;
    rows.push([
      ink(BAR, { color: palette.border }),
      spaces(3),
      ink(clip(sanitize(line.trimEnd()), Math.max(8, ctx.cols - 4)), { color }),
    ]);
  }
  if (lines.length > DIFF_LINE_LIMIT) {
    rows.push([
      ink(BAR, { color: palette.border }),
      spaces(3),
      ink(`… ${lines.length - DIFF_LINE_LIMIT} more patch lines · Ctrl+O to collapse`, {
        color: palette.fgDim,
        dim: true,
      }),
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
    ink(sanitize(card.title) || "Decision", { color: palette.fg, bold: true }),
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
      // ASCII-safe marker: `★` occupies two cells on most terminals.
      ...(option.recommended ? [spaces(3), ink("recommended", { color: palette.accentBright })] : []),
    ]);
    if (option.description) {
      for (const line of wrapText(sanitize(option.description, true), Math.max(8, ctx.cols - 10))) {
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

/** Bot-to-bot handoff accordion: one summary row, then the indented dialogue. */
function handoffRows(note: HandoffNote, ctx: Ctx): Row[] {
  const { palette } = ctx;
  const rows: Row[] = [];
  const count = note.lines.length;
  const stamp = formatTime(note.ts);
  rows.push([
    ink(BAR, { color: palette.border }),
    ink(" "),
    ink(note.collapsed ? "▸" : "▾", { color: palette.accentBright }),
    ink(" "),
    ink(`@${sanitize(note.from)}`, { color: palette.accentBright, bold: true }),
    ink(" → ", { color: palette.fgDim }),
    ink(`@${sanitize(note.to)}`, { color: palette.accentBright, bold: true }),
    ink(`  (${count} message${count === 1 ? "" : "s"})`, { color: palette.fgDim }),
    spaces(2),
    ink("handoff", { color: palette.accentBright }),
    ...(stamp.length > 0 ? [ink(" · ", { color: palette.border }), ink(stamp, { color: palette.fgDim })] : []),
  ]);
  if (note.collapsed) return rows;

  const width = Math.max(8, ctx.cols - BODY_INDENT - 12);
  for (const line of note.lines) {
    const author = clipPlain(sanitize(line.author), 12);
    const indent = " ".repeat(visibleWidth(author));
    wrapText(sanitize(line.text, true), width).forEach((text, index) => {
      rows.push([
        ink(BAR, { color: palette.border }),
        ink("  "),
        ink(BAR, { color: palette.border }),
        spaces(1),
        ink(index === 0 ? author : indent, { color: palette.accentBright }),
        spaces(1),
        ink(text, { color: palette.fgMuted }),
      ]);
    });
  }
  return rows;
}

function chatEntryRows(entry: StreamEntry, ctx: Ctx): Row[] {
  const { palette } = ctx;
  const rows: Row[] = [];
  const bar = ink(BAR, { color: roleColor(entry, palette) });
  const stamp = formatTime(entry.ts);
  // A pure handoff entry speaks through its accordion, not through a name row.
  const handoffOnly =
    entry.handoff !== undefined &&
    sanitize(entry.text, true).trim().length === 0 &&
    (entry.tools?.length ?? 0) === 0 &&
    (entry.diffs?.length ?? 0) === 0 &&
    !entry.choiceCard;

  if (!handoffOnly) {
    const head: Row = [
      bar,
      ink(" "),
      ink(sanitize(entry.author) || "agent", {
        color: entry.role === "user" ? palette.fg : palette.accentBright,
        bold: true,
      }),
    ];
    if (stamp.length > 0) {
      head.push(spaces(2), ink("·", { color: palette.border }), ink(" "), ink(stamp, { color: palette.fgDim }));
    }
    if (entry.botRole) {
      head.push(spaces(2), ink("·", { color: palette.border }), ink(" "), ink(entry.botRole, { color: palette.fgDim }));
    }
    rows.push(head);
  }

  const bodyWidth = Math.max(8, ctx.cols - BODY_INDENT - 2);
  // A choice card renders its own prompt, so the entry body would repeat it.
  const text = entry.choiceCard ? "" : sanitize(entry.text, true).replace(/[ \t]+$/gm, "");
  const bodyLines = text.trim().length > 0 ? wrapText(text, bodyWidth) : [];
  for (const line of bodyLines) {
    rows.push([
      bar,
      ink(" "),
      ink(line, {
        color: entry.role === "system" ? palette.fgMuted : palette.fg,
        dim: entry.role === "system",
      }),
    ]);
  }

  if (entry.handoff) rows.push(...handoffRows(entry.handoff, ctx));
  const tools = entry.tools ?? [];
  const layout = toolLayout(tools, ctx.cols);
  for (const tool of tools) rows.push(...toolRows(tool, ctx, layout));
  for (const file of entry.diffs ?? []) rows.push(...diffRows(file, ctx));
  if (entry.choiceCard) rows.push(...choiceCardRows(entry.choiceCard, ctx));
  if (
    bodyLines.length === 0 &&
    (entry.tools?.length ?? 0) === 0 &&
    (entry.diffs?.length ?? 0) === 0 &&
    !entry.choiceCard &&
    !entry.handoff
  ) {
    rows.push([bar]);
  }
  rows.push([]);
  return rows;
}

function starterRows(ctx: Ctx): Row[] {
  const { palette } = ctx;
  const starters: { key: string; text: string }[] = [
    { key: "/idea", text: "describe a feature and let the Main Agent plan it" },
    { key: "/spawn", text: "grow the crew with a new bot" },
    { key: "/diff", text: "read the working tree inline" },
    { key: "/theme", text: "cycle the five palettes" },
  ];
  const keyWidth = Math.max(...starters.map((item) => item.key.length));
  return starters.map((item) => [
    spaces(2),
    ink(padEndAnsi(item.key, keyWidth), { color: palette.accentBright, bold: true }),
    spaces(3),
    ink(clipPlain(item.text, Math.max(8, ctx.cols - keyWidth - 8)), { color: palette.fgDim }),
  ]);
}

function heroRows(ctx: Ctx, height: number): Row[] {
  const art = renderSaturnBanner(ctx.cols, ctx.palette, ctx.tick, ctx.noColor).map((line) => [raw(line)]);
  const rows: Row[] = [...art, [], ...starterRows(ctx)];
  return fitRows(rows, height, "center");
}

/** Stream window with both scroll counters, each one exact. */
function chatStreamRows(entries: StreamEntry[], state: TuiState, ctx: Ctx, height: number): Row[] {
  const { palette } = ctx;
  const offset = Math.max(0, Math.floor(state.scrollOffset) || 0);

  const chrono: Row[] = [];
  for (const entry of entries) chrono.push(...chatEntryRows(entry, ctx));
  // Entries end with a spacer row; a one-row window should show ink, not the gap.
  while (chrono.length > 0 && rowWidth(chrono[chrono.length - 1] ?? []) === 0) chrono.pop();

  const end = Math.max(0, chrono.length - offset);
  const bottomIndicator = offset > 0 ? 1 : 0;
  // Reserve a row for the truncation counter, then release it when nothing is
  // hidden; a bigger window can only shrink `start`, so this settles in one pass.
  let viewHeight = Math.max(1, height - bottomIndicator - 1);
  let start = Math.max(0, end - viewHeight);
  if (start === 0) {
    viewHeight = Math.max(1, height - bottomIndicator);
    start = Math.max(0, end - viewHeight);
  }

  const rows: Row[] = [];
  if (start > 0) {
    rows.push([
      spaces(2),
      ink("↑", { color: palette.accentBright }),
      ink(` ${start} earlier line${start === 1 ? "" : "s"}`, { color: palette.fgDim, dim: true }),
    ]);
  }
  rows.push(...fitRows(chrono.slice(start, end), viewHeight, "bottom"));
  if (bottomIndicator === 1) {
    rows.push([
      spaces(2),
      ink("↑", { color: palette.accentBright }),
      ink(` ${start} line${start === 1 ? "" : "s"} above latest · End to jump`, { color: palette.fgDim, dim: true }),
    ]);
  }
  return fitRows(rows, height, "bottom");
}

/** One inline run of chunks, dropping whole fragments when the pane is narrow. */
function inlineStrip(ctx: Ctx, chunks: Chunk[], sep: string): Row {
  const kept = chunks.filter((chunk) => chunk.length > 0);
  const widthOf = (list: Chunk[]): number =>
    list.length === 0 ? 0 : rowWidth(joinChunks(list, sep, ctx.palette.border));
  while (kept.length > 1 && widthOf(kept) > ctx.cols) kept.pop();
  return joinChunks(kept, sep, ctx.palette.border);
}

/** Channel bar for a bot DM or the team room; `#main` needs none. */
function channelBar(state: TuiState, ctx: Ctx): Row[] {
  const { palette } = ctx;
  const channel = state.activeChannel;
  const sep = "  ·  ";
  if (channel.kind === "bot") {
    const bot = state.bots.find((candidate) => candidate.id === channel.botId);
    const glyph = getCelestialGlyph(bot?.role ?? "", bot?.status ?? "", ctx.tick).symbol;
    return [
      inlineStrip(
        ctx,
        [
          [
            ink(glyph, { color: palette.saturnBody }),
            spaces(1),
            ink(`@${sanitize(channel.botName) || "bot"}`, { color: palette.accentBright, bold: true }),
          ],
          [ink(sanitize(bot?.role ?? "agent"), { color: palette.fgMuted })],
          [ink(sanitize(bot?.model ?? "model pending"), { color: palette.fgDim })],
          [ink("PM-synced ", { color: palette.success }), ink("✓", { color: palette.success })],
        ],
        sep,
      ),
    ];
  }
  if (channel.kind === "team") {
    const chunks: Chunk[] = [
      [
        ink("#team", { color: palette.fg, bold: true }),
        ink(" · ", { color: palette.border }),
        ink("Shared Team Chat & Bot Negotiation", { color: palette.fgMuted }),
      ],
    ];
    if (state.unreadTeam > 0) chunks.push([ink(`${state.unreadTeam} unread`, { color: palette.accentBright })]);
    return [inlineStrip(ctx, chunks, sep)];
  }
  return [];
}

function chatPane(state: TuiState, ctx: Ctx, height: number): Row[] {
  const header = channelBar(state, ctx);
  const area = Math.max(1, height - header.length);
  const stream = getActiveStream(state);
  const body =
    stream.length === 0 && state.activeChannel.kind === "main"
      ? heroRows(ctx, area)
      : chatStreamRows(stream, state, ctx, area);
  return fitRows([...header, ...body], height, "top");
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

/**
 * Two-cell gutter between every column, so a clipped value never runs into the
 * next one (`Systems & G…  working` rather than `Systems & G…working`).
 */
const COL_GAP = 2;
const SYMBOL_WIDTH = 4;

interface BotLayout {
  showModel: boolean;
  showBranch: boolean;
  showRole: boolean;
  nameWidth: number;
  roleWidth: number;
  statusWidth: number;
  modelWidth: number;
  branchWidth: number;
  indent: number;
}

function botLayout(cols: number): BotLayout {
  const showBranch = cols >= 104;
  const showModel = cols >= 88;
  const showRole = cols >= 68;
  const roleWidth = 12;
  const statusWidth = 11;
  const modelWidth = 16;
  const branchWidth = 18;
  const indent = 1 + COL_GAP + SYMBOL_WIDTH + COL_GAP;
  const fixed =
    indent +
    (showRole ? COL_GAP + roleWidth : 0) +
    COL_GAP +
    statusWidth +
    (showModel ? COL_GAP + modelWidth : 0) +
    (showBranch ? COL_GAP + branchWidth : 0);
  const preferred = showBranch ? 18 : showModel ? 22 : 26;
  // Shrink the handle before anything is allowed to spill past the frame.
  const nameWidth = Math.max(10, Math.min(preferred, cols - fixed));
  return { showModel, showBranch, showRole, nameWidth, roleWidth, statusWidth, modelWidth, branchWidth, indent };
}

function botsRows(state: TuiState, ctx: Ctx): Row[] {
  const { palette } = ctx;
  const working = workingBots(state).length;
  const rows = viewHeader(ctx, "crew", `${plural(state.bots.length, "bot")} · ${working} working`);
  if (state.bots.length === 0) return [...rows, ...emptyRow(ctx, "no bots registered yet · spawn one with /spawn")];

  const layout = botLayout(ctx.cols);
  rows.push([
    spaces(layout.indent),
    cell("HANDLE", layout.nameWidth, { color: palette.fgDim }),
    ...(layout.showRole ? [spaces(COL_GAP), cell("ROLE", layout.roleWidth, { color: palette.fgDim })] : []),
    spaces(COL_GAP),
    cell("STATUS", layout.statusWidth, { color: palette.fgDim }),
    ...(layout.showModel ? [spaces(COL_GAP), cell("MODEL", layout.modelWidth, { color: palette.fgDim })] : []),
    ...(layout.showBranch ? [spaces(COL_GAP), cell("BRANCH", layout.branchWidth, { color: palette.fgDim })] : []),
  ]);

  state.bots.forEach((bot, index) => {
    rows.push(botRow(bot, index === state.selectedIndex, ctx, layout));
  });
  return rows;
}

function botRow(bot: BotSummary, selected: boolean, ctx: Ctx, layout: BotLayout): Row {
  const { palette } = ctx;
  const glyph = getCelestialGlyph(bot.role, bot.status, ctx.tick);
  const row: Row = [
    ink(selected ? "▸" : " ", { color: palette.accentBright }),
    spaces(COL_GAP),
    // The emblem is a symbol, not a ring: body ink keeps it readable at a glance.
    ink(padEndAnsi(glyph.symbol, SYMBOL_WIDTH), { color: palette.saturnBody }),
    spaces(COL_GAP),
    cell(sanitize(bot.name), layout.nameWidth, { color: palette.fg, bold: selected }),
  ];
  if (layout.showRole) {
    row.push(spaces(COL_GAP), cell(sanitize(bot.role), layout.roleWidth, { color: palette.fgMuted }));
  }
  row.push(spaces(COL_GAP), cell(sanitize(bot.status), layout.statusWidth, { color: statusColor(bot.status, palette) }));
  if (layout.showModel) {
    row.push(spaces(COL_GAP), cell(bot.model ? sanitize(bot.model) : "—", layout.modelWidth, { color: palette.fgDim }));
  }
  if (layout.showBranch) {
    row.push(spaces(COL_GAP), cell(bot.branch ?? "—", layout.branchWidth, { color: palette.fgDim }));
  }
  return row;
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

function tasksRows(state: TuiState, ctx: Ctx): Row[] {
  const { palette } = ctx;
  const open = state.tasks.filter((task) => !/done|complete|merged|pass/i.test(task.status)).length;
  const rows = viewHeader(ctx, "tasks", `${plural(state.tasks.length, "task")} · ${open} open`);
  if (state.tasks.length === 0) return [...rows, ...emptyRow(ctx, "no tasks on the board yet")];

  const showBot = ctx.cols >= 84;
  const botName = (id: string | null | undefined): string => {
    if (!id) return "@unassigned";
    const match = state.bots.find((bot) => bot.id === id);
    return match ? `@${match.name}` : "@bot";
  };

  const assigneeWidth = 15;
  state.tasks.forEach((task, index) => {
    const titleWidth = Math.max(12, ctx.cols - 20 - (showBot ? assigneeWidth + COL_GAP : 0));
    rows.push([
      ink(index === state.selectedIndex ? "▸" : " ", { color: palette.accentBright }),
      ink(priorityLabel(task.priority), { color: priorityColor(task.priority, palette), bold: true }),
      ink(" "),
      cell(sanitize(task.status), 13, { color: statusColor(task.status, palette) }),
      ink(" "),
      cell(sanitize(task.title), titleWidth, { color: palette.fg }),
      ...(showBot
        ? [spaces(COL_GAP), cell(sanitize(botName(task.assignedAgentId)), assigneeWidth, { color: palette.fgDim })]
        : []),
    ]);
  });
  return rows;
}

function decisionCode(decision: DecisionSummary, index: number): string {
  const match = /^DEC-(\d+)/i.exec(decision.id);
  if (match) return `DEC-${(match[1] ?? "").padStart(3, "0")}`;
  return `DEC-${String(index + 1).padStart(3, "0")}`;
}

function decisionsRows(state: TuiState, ctx: Ctx): Row[] {
  const { palette } = ctx;
  const locked = state.decisions.filter((decision) => /lock|approv|active|final/i.test(decision.status)).length;
  const rows = viewHeader(ctx, "decision ledger", `${plural(state.decisions.length, "decision")} · ${locked} locked`);
  if (state.decisions.length === 0) {
    return [...rows, ...emptyRow(ctx, "no decisions recorded yet · /idea opens the first choice flow")];
  }

  const codeWidth = 7;
  const categoryWidth = ctx.cols >= 78 ? 16 : ctx.cols >= 60 ? 12 : 9;
  const statusWidth = Math.min(
    12,
    Math.max(8, ...state.decisions.map((decision) => visibleWidth(`[${decision.status}]`))),
  );
  const titleWidth = Math.max(10, ctx.cols - codeWidth - 3 - categoryWidth - statusWidth - 1);

  state.decisions.forEach((decision, index) => {
    rows.push([
      ink(padEndAnsi(decisionCode(decision, index), codeWidth), { color: palette.accentBright, bold: true }),
      ink("  "),
      cell(sanitize(decision.category), categoryWidth, { color: palette.fgMuted }),
      ink(" "),
      cell(`[${decision.status}]`, statusWidth, { color: statusColor(decision.status, palette) }),
      ink(" "),
      cell(sanitize(decision.title), titleWidth, { color: palette.fg, bold: true }),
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

function quotaRows(quota: QuotaSummary, ctx: Ctx): Row {
  const { palette } = ctx;
  const barWidth = Math.min(24, Math.max(8, ctx.cols - 46));
  const noteWidth = Math.max(20, ctx.cols - 34);
  const row: Row = [ink(padEndAnsi(clipPlain(sanitize(quota.provider), 14), 16), { color: palette.fgMuted })];
  if (!quota.exposed) {
    row.push(
      ink("not exposed", { color: palette.fgDim, dim: true }),
      spaces(2),
      ink(clipPlain(quota.statusLabel, noteWidth), { color: palette.fgDim }),
    );
    return row;
  }
  if (typeof quota.remainingPercent !== "number" || !Number.isFinite(quota.remainingPercent)) {
    row.push(
      ink("not reported", { color: palette.fgDim, dim: true }),
      spaces(2),
      ink(clipPlain(quota.statusLabel, noteWidth), { color: palette.fgDim }),
    );
    return row;
  }
  const percent = Math.max(0, Math.min(100, Math.round(quota.remainingPercent)));
  const color = percent <= 10 ? palette.danger : percent <= 30 ? palette.warning : palette.success;
  row.push(...meterSegs(percent, barWidth, color, palette.border));
  row.push(spaces(2), ink(`${percent}% remaining`, { color }));
  if (quota.stale) row.push(spaces(2), ink("stale", { color: palette.warning, dim: true }));
  return row;
}

function statusRows(state: TuiState, ctx: Ctx): Row[] {
  const { palette } = ctx;
  const rows = viewHeader(ctx, "system", sanitize(state.statusLine));
  const field = (label: string, value: Seg[]): Row => [ink(padEndAnsi(label, 12), { color: palette.fgDim }), ...value];

  rows.push(
    field("daemon", [
      ink(sanitize(daemonEndpoint(state.daemonUrl)), { color: palette.fg }),
      spaces(2),
      ink(state.connected ? "● connected" : "○ offline", {
        color: state.connected ? palette.success : palette.danger,
      }),
    ]),
  );
  rows.push(field("project", [ink(state.projectId ? sanitize(state.projectName) : "none selected", { color: palette.fgMuted })]));
  rows.push(
    field("view", [
      ink(state.view, { color: palette.fgMuted }),
      spaces(2),
      ink(plural(state.stream.length, "stream item"), { color: palette.fgDim }),
    ]),
  );
  rows.push(
    field("crew", [
      ink(plural(state.bots.length, "bot"), { color: palette.fgMuted }),
      spaces(2),
      ink(`${workingBots(state).length} working`, { color: palette.accentBright }),
      spaces(2),
      ink(`${blockedBots(state).length} blocked`, { color: palette.danger }),
    ]),
  );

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
  rows.push(
    field("theme", [
      ink(palette.label, { color: palette.fg }),
      spaces(2),
      ink(palette.id, { color: palette.fgDim }),
      spaces(2),
      ink(palette.useAnsi16 ? "ansi-16" : "truecolor", { color: palette.fgDim }),
    ]),
  );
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

function listPane(state: TuiState, ctx: Ctx, height: number): Row[] {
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

// --- Code review pane --------------------------------------------------------

const DIFF_NUM_W = 4;
const DIFF_GUTTER_W = DIFF_NUM_W * 2 + 2;

type DiffKind = "add" | "del" | "context" | "hunk" | "meta";

interface ParsedDiffLine {
  kind: DiffKind;
  oldNo: number | null;
  newNo: number | null;
  text: string;
}

/** Reads a unified diff into numbered rows so both number columns stay truthful. */
function parsePatch(patch: string): ParsedDiffLine[] {
  const out: ParsedDiffLine[] = [];
  let oldNo = 0;
  let newNo = 0;
  for (const line of (patch ?? "").split(/\r?\n/)) {
    if (line.startsWith("@@")) {
      const match = /@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
      if (match) {
        oldNo = Number(match[1]);
        newNo = Number(match[2]);
      }
      out.push({ kind: "hunk", oldNo: null, newNo: null, text: line });
      continue;
    }
    if (line.startsWith("+++") || line.startsWith("---") || line.startsWith("diff ") || line.startsWith("index ")) {
      out.push({ kind: "meta", oldNo: null, newNo: null, text: line });
      continue;
    }
    if (line.startsWith("+")) {
      out.push({ kind: "add", oldNo: null, newNo: newNo > 0 ? newNo : null, text: line });
      newNo += 1;
      continue;
    }
    if (line.startsWith("-")) {
      out.push({ kind: "del", oldNo: oldNo > 0 ? oldNo : null, newNo: null, text: line });
      oldNo += 1;
      continue;
    }
    out.push({ kind: "context", oldNo: oldNo > 0 ? oldNo : null, newNo: newNo > 0 ? newNo : null, text: line });
    oldNo += 1;
    newNo += 1;
  }
  return out;
}

function diffNumberCell(value: number | null): string {
  if (value === null) return " ".repeat(DIFF_NUM_W);
  const text = String(value);
  return text.length >= DIFF_NUM_W ? text.slice(text.length - DIFF_NUM_W) : " ".repeat(DIFF_NUM_W - text.length) + text;
}

function reviewDiffRows(file: WorkspaceDiffFile, ctx: Ctx, height: number): Row[] {
  const { palette } = ctx;
  const lines = parsePatch(file.patch);
  const rows: Row[] = [];
  const limit = Math.max(0, Math.min(lines.length, height));
  for (const line of lines.slice(0, limit)) {
    const color =
      line.kind === "hunk"
        ? palette.diffHunk
        : line.kind === "add"
          ? palette.diffAdd
          : line.kind === "del"
            ? palette.diffDel
            : palette.fgDim;
    const text = clip(sanitize(line.text.trimEnd()), Math.max(4, ctx.cols - DIFF_GUTTER_W));
    if (line.kind === "hunk" || line.kind === "meta") {
      rows.push([ink(" ".repeat(DIFF_GUTTER_W)), ink(text, { color })]);
      continue;
    }
    rows.push([
      ink(diffNumberCell(line.oldNo), { color: palette.fgDim, dim: true }),
      ink(" "),
      ink(diffNumberCell(line.newNo), { color: palette.fgDim, dim: true }),
      ink(" "),
      ink(text, { color }),
    ]);
  }
  if (lines.length > limit && limit > 0) {
    rows.push([
      ink(" ".repeat(DIFF_GUTTER_W)),
      ink(`… ${lines.length - limit} more lines · Ctrl+O to collapse`, { color: palette.fgDim, dim: true }),
    ]);
  }
  return rows;
}

function reviewRows(state: TuiState, ctx: Ctx, height: number): Row[] {
  const { palette } = ctx;
  const files = state.workspaceDiffs;
  const activePath = state.activeChannel.kind === "diff" ? state.activeChannel.path : "";
  const file = files.find((candidate) => candidate.path === activePath) ?? files[0] ?? null;

  if (!file) {
    const rows = viewHeader(ctx, "review", "no workspace diff loaded");
    rows.push([ink("Run /diff to load the working tree, or Alt+1 to return to #main.", { color: palette.fgDim, dim: true })]);
    return fitRows(rows, height, "top");
  }

  const locked = state.decisions.filter((decision) => /lock|approv|active|final/i.test(decision.status)).length;
  const rows: Row[] = [
    stripRow(
      ctx,
      [
        [
          ink("REVIEW", { color: palette.fg, bold: true }),
          ink(" · ", { color: palette.border }),
          ink(clipPlain(sanitize(file.path), Math.max(10, ctx.cols - 36)), { color: palette.fg }),
        ],
        [
          ink("(", { color: palette.fgDim }),
          ink(`+${file.additions}`, { color: palette.diffAdd }),
          ink(" "),
          ink(`-${file.deletions}`, { color: palette.diffDel }),
          ink(")", { color: palette.fgDim }),
        ],
      ],
      [[ink(`${locked} locked decision${locked === 1 ? "" : "s"} active`, { color: palette.fgDim })]],
      "  ",
    ),
    hairlineRow(ctx, palette.border),
  ];

  if (files.length > 1) {
    const chunks: Chunk[] = files.slice(0, 4).map((candidate, index) => {
      const active = candidate.path === file.path;
      return [
        ink(`[${index + 1}]`, { color: active ? palette.accentBright : palette.fgDim }),
        ink(` ${sanitize(basename(candidate.path))}`, { color: active ? palette.fg : palette.fgMuted, bold: active }),
        ink(` +${candidate.additions}`, { color: palette.diffAdd }),
        ink(` -${candidate.deletions}`, { color: palette.diffDel }),
      ];
    });
    if (files.length > 4) chunks.push([ink(`+${files.length - 4} more`, { color: palette.fgDim, dim: true })]);
    rows.push(stripRow(ctx, chunks, [], "  "));
  }

  const actionRow: Row = stripRow(
    ctx,
    [
      [ink("[a]", { color: palette.accentBright, bold: true }), ink(" Approve & Merge", { color: palette.fg })],
      [ink("[r]", { color: palette.accentBright, bold: true }), ink(" Request changes", { color: palette.fgMuted })],
      [ink("[n/p]", { color: palette.accentBright, bold: true }), ink(" Next/Prev file", { color: palette.fgMuted })],
      [ink("[Alt+1]", { color: palette.accentBright, bold: true }), ink(" Back to #main", { color: palette.fgMuted })],
    ],
    [],
    "  ·  ",
  );

  const bodyHeight = Math.max(0, height - rows.length - 1);
  rows.push(...reviewDiffRows(file, ctx, bodyHeight));
  while (rows.length < height - 1) rows.push([]);
  rows.push(actionRow);
  return fitRows(rows, height, "top");
}

// --- Help overlay ------------------------------------------------------------

const HELP_ENTRIES: { keys: string; action: string }[] = [
  { keys: "Alt+1-9", action: "jump to a numbered channel" },
  { keys: "Tab", action: "move focus to the sidebar" },
  { keys: "j/k", action: "move the sidebar cursor" },
  { keys: "Alt+←/→", action: "switch team" },
  { keys: "Ctrl+B", action: "hide or show the sidebar" },
  { keys: "Ctrl+O", action: "expand tool calls and diffs" },
  { keys: "Ctrl+T", action: "cycle the theme" },
  { keys: "Ctrl+1-5", action: "switch view" },
  { keys: "1-9", action: "lock a choice option" },
  { keys: "PgUp/Dn", action: "scroll the stream" },
  { keys: "Ctrl+C", action: "quit and restore the terminal" },
];

const HELP_SLASH: { name: string; action: string }[] = [
  { name: "/idea", action: "send an idea to the Main Agent" },
  { name: "/project", action: "open a project on the daemon" },
  { name: "/spawn", action: "grow the crew with a new bot" },
  { name: "/stop", action: "stop the bot you address" },
  { name: "/task", action: "file a task on the board" },
  { name: "/dispatch", action: "broadcast work to the team" },
  { name: "/approve", action: "approve the open merge gate" },
  { name: "/decision", action: "lock a decision in the ledger" },
  { name: "/diff", action: "show the working-tree diff" },
  { name: "/theme", action: "cycle the palette" },
  { name: "/tools", action: "expand tool calls and diffs" },
  { name: "/help", action: "close this overlay" },
  { name: "/quit", action: "leave the TUI" },
];

function slashAction(entry: { name: string; action: string }): string {
  const known = SLASH_COMMANDS.find((command) => command.name === entry.name);
  return known ? known.description : entry.action;
}

function helpRows(ctx: Ctx, height: number): Row[] {
  const { palette } = ctx;
  const slashEntries = HELP_SLASH.map((entry) => ({ keys: entry.name, action: slashAction(entry) }));
  const everyEntry = [...HELP_ENTRIES, ...slashEntries];
  const keyWidth = Math.max(...everyEntry.map((entry) => visibleWidth(entry.keys)));
  const blockWidth = Math.max(1, Math.min(ctx.cols - 2, Math.max(keyWidth + 3 + 26, 44)));
  const indent = Math.max(0, Math.floor((ctx.cols - blockWidth) / 2));
  const actionWidth = Math.max(8, blockWidth - keyWidth - 3);
  const plate = { bg: palette.bgSubtle };
  const block = (segments: Seg[]): Row => [spaces(indent), ...segments];

  const rows: Row[] = [];
  const section = (title: string, list: { keys: string; action: string }[]): void => {
    rows.push(block([cell(title, blockWidth, { color: palette.fg, bold: true, ...plate })]));
    for (const entry of list) {
      rows.push(
        block([
          cell(padEndAnsi(entry.keys, keyWidth + 3), keyWidth + 3, { color: palette.accentBright, ...plate }),
          cell(entry.action, actionWidth, { color: palette.fgMuted, ...plate }),
        ]),
      );
    }
    rows.push(block([cell("", blockWidth, plate)]));
  };

  // Painted on `bgSubtle` so the overlay reads as a layer above the stream.
  section("KEYBOARD SHORTCUTS", HELP_ENTRIES);
  section("SLASH COMMANDS", slashEntries);
  rows.push(block([ink("Esc or /help to close", { color: palette.fgDim, dim: true })]));
  return fitRows(rows, height, "top");
}

// --- Composer ----------------------------------------------------------------

interface ComposerBlock {
  rows: Row[];
  promptIndex: number;
  cursorCol: number;
}

/** Lowest rank survives longest: `Ctrl+T theme` stays visible down to 80 cols. */
const FOOTER_HINTS: { key: string; label: string; rank: number }[] = [
  { key: "Alt+1-9", label: "channel", rank: 2 },
  { key: "Tab", label: "sidebar", rank: 3 },
  { key: "Ctrl+O", label: "tools/diffs", rank: 4 },
  { key: "1-9", label: "choice", rank: 5 },
  { key: "Ctrl+T", label: "theme", rank: 1 },
  { key: "Ctrl+B", label: "sidebar", rank: 6 },
  { key: "Ctrl+C", label: "quit", rank: 7 },
];
const FOOTER_SEP = " · ";
const THEME_HINT = " Ctrl+T theme";

function footerHintWidth(picked: Set<number>): number {
  return FOOTER_HINTS.filter((_, index) => picked.has(index))
    .map((hint) => `${hint.key} ${hint.label}`)
    .join(FOOTER_SEP).length;
}

/** Whole hints only: the footer drops a hint rather than clip one to `Ctr…`. */
function footerHintRow(ctx: Ctx): Row {
  const { palette } = ctx;
  const picked = new Set<number>();
  const byRank = FOOTER_HINTS.map((hint, index) => ({ index, rank: hint.rank })).sort((a, b) => a.rank - b.rank);
  for (const entry of byRank) {
    picked.add(entry.index);
    if (footerHintWidth(picked) > ctx.cols) picked.delete(entry.index);
  }
  const row: Row = [];
  const chosen = FOOTER_HINTS.map((hint, index) => ({ hint, index })).filter((entry) => picked.has(entry.index));
  chosen.forEach((entry, position) => {
    if (position > 0) row.push(ink(FOOTER_SEP, { color: palette.border }));
    row.push(ink(entry.hint.key, { color: palette.accentBright }), ink(` ${entry.hint.label}`, { color: palette.fgDim }));
  });
  return row;
}

function placeholderFor(state: TuiState): string {
  const channel = state.activeChannel;
  if (channel.kind === "diff") return `Comment on ${channel.path}...`;
  if (channel.kind === "bot") return `Message @${channel.botName} (PM synced)...`;
  if (channel.kind === "team") return "Message #team, /dispatch, @bot...";
  return "Message Main Agent, /idea, /spawn, @bot...";
}

function autocompleteRows(state: TuiState, ctx: Ctx, count: number): Row[] {
  const { palette } = ctx;
  const suggestions = getAutocompleteSuggestions(state).slice(0, count);
  return suggestions.map((suggestion) => [
    ink("  "),
    ink(padEndAnsi(clipPlain(suggestion.value, 16), 16), { color: palette.accentBright }),
    ink(" "),
    ink(clipPlain(suggestion.description, Math.max(10, ctx.cols - 22)), { color: palette.fgDim }),
  ]);
}

/** Keeps the caret inside the composer by scrolling the text window. */
function windowComposer(
  text: string,
  cursor: number,
  available: number,
): { text: string; marker: boolean; caret: number } {
  const beforeWidth = visibleWidth(text.slice(0, cursor));
  if (beforeWidth <= available) return { text, marker: false, caret: beforeWidth };

  let start = cursor;
  let width = 0;
  while (start > 0) {
    let size = 1;
    if (start >= 2) {
      const low = text.charCodeAt(start - 1);
      const high = text.charCodeAt(start - 2);
      if (low >= 0xdc00 && low <= 0xdfff && high >= 0xd800 && high <= 0xdbff) size = 2;
    }
    const glyph = text.slice(start - size, start);
    const cells = visibleWidth(glyph);
    if (width + cells > Math.max(1, available - 1)) break;
    width += cells;
    start -= size;
  }
  return { text: text.slice(start), marker: start > 0, caret: width };
}

/** Splits `text` at a cell offset: text before the caret, the glyph under it, the rest. */
function splitAtCell(text: string, cellTarget: number): { head: string; char: string; tail: string } {
  const glyphs = Array.from(text);
  let used = 0;
  let index = 0;
  while (index < glyphs.length) {
    const size = visibleWidth(glyphs[index] ?? "");
    if (used + size > cellTarget) break;
    used += size;
    index += 1;
  }
  if (index >= glyphs.length) return { head: text, char: " ", tail: "" };
  return {
    head: glyphs.slice(0, index).join(""),
    char: glyphs[index] ?? " ",
    tail: glyphs.slice(index + 1).join(""),
  };
}

function composerBlock(state: TuiState, ctx: Ctx, acCount: number, hintRows: number): ComposerBlock {
  const { palette } = ctx;
  const rows: Row[] = [];
  if (acCount > 0) rows.push(...autocompleteRows(state, ctx, acCount));

  const active = ctx.busy || state.composer.length > 0;
  // A distinct bright rule while you type, a quiet hairline when idle.
  rows.push(hairlineRow(ctx, active ? palette.accentBright : palette.border));
  const promptIndex = rows.length;

  const pillText = ` ${sanitize(getComposerTargetLabel(state))} `;
  const pillWidth = visibleWidth(pillText);
  const arrowText = " ▸ ";
  const arrowWidth = visibleWidth(arrowText);
  const themeHintWidth = visibleWidth(THEME_HINT);
  const reserve =
    ctx.cols >= 100 && ctx.cols - pillWidth - arrowWidth - themeHintWidth >= 16 ? themeHintWidth : 0;
  const available = Math.max(1, ctx.cols - pillWidth - arrowWidth - reserve);

  const cursor = Math.max(0, Math.min(Math.floor(state.cursor) || 0, state.composer.length));
  const caretSeg = (glyph: string, color: string): Seg => ink(glyph, { color, inverse: !ctx.noColor });
  const promptRow: Row = [
    ink(pillText, { bg: palette.accent, color: palette.accentFg, bold: true }),
    ink(arrowText, { color: palette.accentBright }),
  ];

  let marker = false;
  let caretCells = 0;
  let shownWidth = 0;
  if (state.composer.length > 0) {
    const window = windowComposer(state.composer, cursor, available);
    marker = window.marker;
    caretCells = window.caret;
    // The block caret always occupies one cell past the visible text.
    shownWidth = visibleWidth(window.text) + 1 + (marker ? 1 : 0);
    if (marker) promptRow.push(ink("…", { color: palette.fgDim }));
    const parts = splitAtCell(window.text, window.caret);
    promptRow.push(ink(parts.head, { color: palette.fg }), caretSeg(parts.char, palette.fg), ink(parts.tail, { color: palette.fg }));
  } else {
    const placeholder = clipPlain(sanitize(placeholderFor(state)), available);
    shownWidth = visibleWidth(placeholder) + 1;
    const parts = splitAtCell(placeholder, 0);
    promptRow.push(
      ink(parts.head, { color: palette.fgDim }),
      caretSeg(parts.char, palette.fgDim),
      ink(parts.tail, { color: palette.fgDim }),
    );
  }

  if (reserve > 0) {
    const gap = ctx.cols - pillWidth - arrowWidth - shownWidth - reserve;
    if (gap >= 1) promptRow.push(spaces(gap), ink(THEME_HINT, { color: palette.fgDim, dim: true }));
  }
  rows.push(promptRow);

  const cursorCol = Math.max(1, Math.min(ctx.cols, pillWidth + arrowWidth + (marker ? 1 : 0) + caretCells + 1));
  if (hintRows > 0) rows.push(footerHintRow(ctx));
  return { rows, promptIndex, cursorCol };
}

// --- Region dispatch ---------------------------------------------------------

function paneRegion(state: TuiState, ctx: Ctx, height: number): Row[] {
  if (state.showHelp) return helpRows(ctx, height);
  if (state.view === "review" || state.activeChannel.kind === "diff") return reviewRows(state, ctx, height);
  if (state.view === "chat") return chatPane(state, ctx, height);
  return listPane(state, ctx, height);
}

/** Composes the two-column body, or the single wide pane when the sidebar is off. */
function bodyRegion(state: TuiState, ctx: Ctx, height: number): Row[] {
  const twoColumn = state.sidebarVisible && ctx.cols >= TWO_COLUMN_MIN;
  const paneWidth = twoColumn ? ctx.cols - SIDEBAR_W - 1 : ctx.cols;
  const paneCtx: Ctx = { ...ctx, cols: paneWidth };
  const pane = fitRows(paneRegion(state, paneCtx, height), height, "top");

  if (!twoColumn) return pane.map((row) => padSegs(row, paneWidth));

  const side = sidebarRows(state, ctx, height);
  const separatorColor = state.focus === "sidebar" ? ctx.palette.accentBright : ctx.palette.border;
  const rows: Row[] = [];
  for (let index = 0; index < height; index += 1) {
    rows.push([
      ...padSegs(side[index] ?? [], SIDEBAR_W),
      ink(BAR, { color: separatorColor }),
      ...padSegs(pane[index] ?? [], paneWidth),
    ]);
  }
  return rows;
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
  const source = normalize(state);
  const palette = getTheme(source.theme);
  const noColor = opts.noColor === true;
  const ctx: Ctx = {
    palette,
    noColor,
    cols: width,
    paintBg: !noColor && !palette.useAnsi16,
    tick: Math.max(0, Math.floor(source.frameTick) || 0),
    busy: source.busy === true,
  };

  const compact = total < COMPACT_ROWS;
  const headerHeight = compact ? 2 : 3;
  const suggestions = getAutocompleteSuggestions(source);
  let acCount = Math.min(AC_LIMIT, suggestions.length);
  let hintRows = 1;
  const bodyHeight = (): number => total - headerHeight - acCount - 2 - hintRows;
  while (bodyHeight() < 1 && acCount > 0) acCount -= 1;
  while (bodyHeight() < 1 && hintRows > 0) hintRows -= 1;
  const body = Math.max(1, bodyHeight());

  const header = headerRows(source, ctx, compact);
  const middle = bodyRegion(source, ctx, body);
  const composer = composerBlock(source, ctx, acCount, hintRows);

  const rowsOut: Row[] = [...header, ...middle, ...composer.rows];
  const painted = rowsOut.map((row) => paintRow(ctx, row, width));

  // Belt and braces: keep the frame exactly `total` rows even if a section
  // misprices itself, so the runtime never has to reconcile the height.
  while (painted.length < total) painted.push(paintRow(ctx, [], width));
  if (painted.length > total) {
    const overflow = painted.length - total;
    painted.splice(headerHeight + Math.max(0, body - overflow), overflow);
  }

  const cursorRow = Math.max(1, Math.min(painted.length, headerHeight + body + acCount + 2));
  const cursorCol = Math.max(1, Math.min(composer.cursorCol, width));
  let ansi = RESET;
  for (let index = 0; index < painted.length; index += 1) {
    ansi += moveTo(index + 1, 1) + painted[index];
  }
  ansi += moveTo(cursorRow, cursorCol);

  return { lines: painted, cursorRow, cursorCol, ansi };
}
