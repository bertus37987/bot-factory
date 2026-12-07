import type { ThemePalette } from "../types";

/**
 * Saturn hero banner, header mark and celestial emblems for the Bot Factory TUI.
 *
 * Every glyph in this module is a single terminal cell (ASCII, `·` or Braille),
 * so alignment holds on Windows Terminal, PowerShell, iTerm2, Ghostty and Linux
 * terminals alike. Widths are measured on plain text and ANSI is applied per
 * segment after the layout is fixed, which keeps `line.length` == `width` for
 * `noColor` output and the visible width == `width` always.
 */

/* -------------------------------------------------------------------------- */
/* ANSI foundation (self-contained: no dependency on ./ansi)                    */
/* -------------------------------------------------------------------------- */

const ESC = "\u001b[";
const RESET = `${ESC}0m`;

const ANSI16_CODES: Record<string, number> = {
  black: 30,
  red: 31,
  green: 32,
  yellow: 33,
  blue: 34,
  magenta: 35,
  cyan: 36,
  white: 37,
  default: 39,
  gray: 90,
  grey: 90,
  brightblack: 90,
  brightred: 91,
  brightgreen: 92,
  brightyellow: 93,
  brightblue: 94,
  brightmagenta: 95,
  brightcyan: 96,
  brightwhite: 97,
};

function normalizeColorName(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function parseHexColor(value: string): [number, number, number] | null {
  const hex = value.trim().replace(/^#/, "");
  const expand = (part: string): number => Number.parseInt(part, 16);
  if (hex.length === 3) {
    const r = expand(`${hex[0]}${hex[0]}`);
    const g = expand(`${hex[1]}${hex[1]}`);
    const b = expand(`${hex[2]}${hex[2]}`);
    return Number.isNaN(r + g + b) ? null : [r, g, b];
  }
  if (hex.length === 6) {
    const r = expand(hex.slice(0, 2));
    const g = expand(hex.slice(2, 4));
    const b = expand(hex.slice(4, 6));
    return Number.isNaN(r + g + b) ? null : [r, g, b];
  }
  return null;
}

/** Foreground escape for a palette color, or "" when it cannot be resolved. */
function fgEscape(color: string | undefined, palette: ThemePalette): string {
  if (!color) return "";
  const raw = color.trim();
  if (!raw) return "";
  if (/^\d+$/.test(raw)) return `${ESC}${raw}m`;
  if (palette.useAnsi16) {
    const code = ANSI16_CODES[normalizeColorName(raw)];
    return code === undefined ? "" : `${ESC}${code}m`;
  }
  const rgb = parseHexColor(raw);
  if (rgb) return `${ESC}38;2;${rgb[0]};${rgb[1]};${rgb[2]}m`;
  const code = ANSI16_CODES[normalizeColorName(raw)];
  return code === undefined ? "" : `${ESC}${code}m`;
}

/* -------------------------------------------------------------------------- */
/* Canvas                                                                      */
/* -------------------------------------------------------------------------- */

const LAYER = {
  none: 0,
  starDim: 1,
  starBright: 2,
  body: 3,
  ring: 4,
  ringBright: 5,
  title: 6,
  subtitle: 7,
  hint: 8,
} as const;

type Layer = (typeof LAYER)[keyof typeof LAYER];

interface Canvas {
  w: number;
  h: number;
  ch: string[];
  layer: Layer[];
}

function createCanvas(w: number, h: number): Canvas {
  const size = Math.max(1, w * h);
  return {
    w,
    h,
    ch: new Array<string>(size).fill(" "),
    layer: new Array<Layer>(size).fill(LAYER.none),
  };
}

function setCell(canvas: Canvas, x: number, y: number, glyph: string, layer: Layer): void {
  const xi = x | 0;
  const yi = y | 0;
  if (xi < 0 || yi < 0 || xi >= canvas.w || yi >= canvas.h) return;
  const i = yi * canvas.w + xi;
  canvas.ch[i] = glyph;
  canvas.layer[i] = layer;
}

function layerColor(layer: Layer, palette: ThemePalette): string {
  switch (layer) {
    case LAYER.starDim:
      return palette.starDim;
    case LAYER.starBright:
      return palette.starBright;
    case LAYER.body:
      return palette.saturnBody;
    case LAYER.ring:
      return palette.saturnRing;
    case LAYER.ringBright:
      return palette.accentBright;
    case LAYER.title:
      return palette.fg;
    case LAYER.subtitle:
      return palette.fgMuted;
    case LAYER.hint:
      return palette.fgDim;
    default:
      return "";
  }
}

/** Paints one canvas row to an exact-width string, grouping equal-color runs. */
function paintRow(canvas: Canvas, y: number, palette: ThemePalette, noColor: boolean): string {
  const rowWidth = canvas.w;
  let last = -1;
  for (let x = rowWidth - 1; x >= 0; x--) {
    if (canvas.ch[y * rowWidth + x] !== " ") {
      last = x;
      break;
    }
  }
  if (last < 0) return " ".repeat(rowWidth);

  let out = "";
  if (noColor) {
    for (let x = 0; x <= last; x++) out += canvas.ch[y * rowWidth + x];
  } else {
    let current: number | null = null;
    for (let x = 0; x <= last; x++) {
      const i = y * rowWidth + x;
      const layer = canvas.layer[i];
      if (layer !== current) {
        current = layer;
        const code = fgEscape(layerColor(layer, palette), palette);
        out += code.length > 0 ? code : RESET;
      }
      out += canvas.ch[i];
    }
    out += RESET;
  }
  const visible = last + 1;
  return visible >= rowWidth ? out : out + " ".repeat(rowWidth - visible);
}

/* -------------------------------------------------------------------------- */
/* Starfield                                                                   */
/* -------------------------------------------------------------------------- */

const STAR_GLYPHS = [".", "·", "+", "*"];

function hash2(x: number, y: number): number {
  let h = (Math.imul(x, 374761393) + Math.imul(y, 668265263)) | 0;
  h = (h ^ (h >>> 13)) | 0;
  h = Math.imul(h, 1274126177);
  return (h ^ (h >>> 16)) >>> 0;
}

interface StarField {
  /** Stars are suppressed inside this ellipse so none land in the rings. */
  clear: { cx: number; cy: number; rx: number; ry: number } | null;
}

/** Deterministic starfield with a slow twinkle phase driven by `tick`. */
function drawStars(canvas: Canvas, tick: number, perMille: number, field: StarField): void {
  const beat = Math.floor(Math.max(0, tick) / 3);
  const clear = field.clear;
  for (let y = 0; y < canvas.h; y++) {
    for (let x = 0; x < canvas.w; x++) {
      const index = y * canvas.w + x;
      if (canvas.ch[index] !== " ") continue;
      if (clear) {
        const dx = (x - clear.cx) / Math.max(1, clear.rx);
        const dy = (y - clear.cy) / Math.max(1, clear.ry);
        if (dx * dx + dy * dy <= 1) continue;
      }
      const h = hash2(x + 1, y + 7);
      if (h % 1000 >= perMille) continue;
      // Even galaxy: a star never touches one already painted to its left or
      // above, which is what removes the two- and three-cell clumps.
      if (x > 0 && canvas.ch[index - 1] !== " ") continue;
      if (y > 0 && canvas.ch[index - canvas.w] !== " ") continue;
      const tone = h % 4;
      const phase = (h >>> 9) % 17;
      const bright = (beat + phase) % 17 < 3;
      const glyph = bright ? STAR_GLYPHS[Math.min(3, tone + 1)] : STAR_GLYPHS[tone];
      setCell(canvas, x, y, glyph, bright ? LAYER.starBright : LAYER.starDim);
    }
  }
}

/* -------------------------------------------------------------------------- */
/* Saturn                                                                      */
/* -------------------------------------------------------------------------- */

interface SaturnSpec {
  cx: number;
  cy: number;
  /** Planet radius in cells, horizontally. */
  rx: number;
  /** Planet radius in cells, vertically (roughly 0.46 * rx keeps it round). */
  ry: number;
  /** Ring-plane roll in radians; a small negative value tilts the rings up-right. */
  rotation: number;
  /** Vertical squash of the ring plane (≈ sin of the tilt). */
  squash: number;
  /** Ring sampling density; higher is crisper and slower. */
  steps?: number;
  /** Ring strokes to draw, each as a multiple of `rx`. */
  rings?: RingBand[];
}

/**
 * Planet shading. Deliberately disjoint from the ring stroke glyphs so the
 * sphere never reads as ring line-work when the terminal has no color.
 */
const BODY_RAMP = ["#", "%", "@"];

function drawPlanet(canvas: Canvas, spec: SaturnSpec): void {
  const { cx, cy, rx, ry } = spec;
  const lightX = -0.55;
  const lightY = -0.5;
  const lightZ = 0.67;
  const yFrom = Math.max(0, Math.floor(cy - ry - 1));
  const yTo = Math.min(canvas.h - 1, Math.ceil(cy + ry + 1));
  const xFrom = Math.max(0, Math.floor(cx - rx - 1));
  const xTo = Math.min(canvas.w - 1, Math.ceil(cx + rx + 1));

  for (let y = yFrom; y <= yTo; y++) {
    for (let x = xFrom; x <= xTo; x++) {
      const dx = (x - cx) / rx;
      const dy = (y - cy) / ry;
      const d2 = dx * dx + dy * dy;
      if (d2 > 1) continue;
      const nz = Math.sqrt(Math.max(0, 1 - d2));
      const raw = dx * lightX + dy * lightY + nz * lightZ;
      // Darken the limb slightly so the sphere keeps a crisp readable edge.
      const lum = raw * (1 - 0.3 * d2 * d2);
      const t = Math.min(1, Math.max(0, (lum + 1) / 2));
      const index = Math.min(BODY_RAMP.length - 1, Math.floor(t * BODY_RAMP.length));
      setCell(canvas, x, y, BODY_RAMP[index], LAYER.body);
    }
  }
}

/**
 * Stroke glyph for a ring tangent, so the tilted ellipse reads as one smooth
 * curve. Flat at the top and bottom of the sweep, oblique on the shoulders and
 * round at the extremes; never a detached vertical bar.
 */
const STROKE_GLYPHS = ["-", "/", "(", "\\", "-", "/", ")", "\\"];

const OCTANT = Math.PI / 4;

interface RingBand {
  /** Inner stroke radius, as a multiple of the planet's horizontal radius. */
  inner: number;
  /** Outer stroke radius; the band is filled solid between `inner` and `outer`. */
  outer: number;
}

/**
 * One ring per band: the near half is painted in `accentBright` and the far half
 * in the darker `saturnRing`, so the two arcs read as one ring wrapping the ball
 * instead of two parallel rules.
 */
const HERO_RINGS: RingBand[] = [{ inner: 1.66, outer: 1.73 }];

/** A hair wider below hero width so the arc survives at 60 columns. */
const COMPACT_RINGS: RingBand[] = [{ inner: 1.68, outer: 1.75 }];

/** Radial samples across a band; one cell of gap needs no more than this. */
const BAND_SAMPLES: number = 2;

/**
 * Draws one half of the ring system. The far half is painted before the planet
 * and the near half after, so the near rings pass in front of the sphere.
 *
 * Projection: the ring plane is squashed vertically (the tilt of the plane) and
 * then rolled in screen space (the tilt of the ellipse), which is what makes the
 * rings read as a diagonal ellipse rather than a horizontal rule.
 */
function drawRingPass(canvas: Canvas, spec: SaturnSpec, front: boolean): void {
  const { cx, cy, rx, squash } = spec;
  const steps = spec.steps ?? 860;
  const cosR = Math.cos(spec.rotation);
  const sinR = Math.sin(spec.rotation);

  for (const band of spec.rings ?? HERO_RINGS) {
    // The ring is one continuous stroke: the half in front of the sphere burns
    // bright, the half behind it stays a darker steel so depth survives no-color.
    const layer = front ? LAYER.ringBright : LAYER.ring;
    for (let sample = 0; sample < BAND_SAMPLES; sample += 1) {
      const t = BAND_SAMPLES === 1 ? 0 : sample / (BAND_SAMPLES - 1);
      const radius = rx * (band.inner + (band.outer - band.inner) * t);
      for (let i = 0; i < steps; i += 1) {
        const theta = (i / steps) * Math.PI * 2;
        const cosT = Math.cos(theta);
        const sinT = Math.sin(theta);
        // The near half is fixed in the ring plane, so rolling never swaps it.
        if (sinT > 0 !== front) continue;

        // Squash first: the vertical compression of the tilted ring plane.
        const flatX = radius * cosT;
        const flatY = radius * sinT * squash;
        // Then roll the whole ellipse in screen space.
        const screenX = flatX * cosR - flatY * sinR;
        const screenY = flatX * sinR + flatY * cosR;

        // Tangent of the same transform, used to pick the stroke glyph.
        const dFlatX = -radius * sinT;
        const dFlatY = radius * cosT * squash;
        const tangentX = dFlatX * cosR - dFlatY * sinR;
        const tangentY = dFlatX * sinR + dFlatY * cosR;
        const octant = ((Math.round(Math.atan2(tangentY, tangentX) / OCTANT) % 8) + 8) % 8;
        setCell(canvas, Math.round(cx + screenX), Math.round(cy + screenY), STROKE_GLYPHS[octant], layer);
      }
    }
  }
}

function drawSaturn(canvas: Canvas, spec: SaturnSpec): void {
  drawRingPass(canvas, spec, false);
  drawPlanet(canvas, spec);
  drawRingPass(canvas, spec, true);
}

/* -------------------------------------------------------------------------- */
/* Text                                                                        */
/* -------------------------------------------------------------------------- */

interface TextLine {
  text: string;
  layer: Layer;
}

function fit(text: string, maxCols: number): string {
  if (maxCols <= 0) return "";
  return text.length <= maxCols ? text : text.slice(0, maxCols).trimEnd();
}

function drawText(canvas: Canvas, text: string, x: number, y: number, layer: Layer): void {
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === " ") continue;
    setCell(canvas, x + i, y, ch, layer);
  }
}

function maxTextWidth(lines: TextLine[]): number {
  let max = 0;
  for (const line of lines) max = Math.max(max, line.text.length);
  return max;
}

const TITLE_COMPACT = "BOT FACTORY";
const TITLE_SPACED = "B O T   F A C T O R Y";
const SUBTITLE_ONE = "MULTI-AGENT ORCHESTRATION // SPACE CONTROL PLANE";
const SUBTITLE_A = "MULTI-AGENT ORCHESTRATION";
const SUBTITLE_B = "// SPACE CONTROL PLANE";
const SUBTITLE_TINY_A = "MULTI-AGENT";
const SUBTITLE_TINY_B = "ORCHESTRATION";
const HINT_FULL = "> bf  ·  ?: help  ·  ctrl-c: quit";
const HINT_MID = "> bf  ·  ?: help";
const HINT_TINY = "> bf";

function heroText(budget: number): TextLine[] {
  const title = budget >= TITLE_SPACED.length ? TITLE_SPACED : TITLE_COMPACT;
  const ruleWidth = Math.min(budget, Math.max(title.length, 12));
  const lines: TextLine[] = [
    { text: title, layer: LAYER.title },
    { text: "-".repeat(ruleWidth), layer: LAYER.ring },
  ];
  if (budget >= SUBTITLE_ONE.length) {
    lines.push({ text: SUBTITLE_ONE, layer: LAYER.subtitle });
  } else if (budget >= SUBTITLE_A.length) {
    lines.push({ text: SUBTITLE_A, layer: LAYER.subtitle });
    lines.push({ text: SUBTITLE_B, layer: LAYER.subtitle });
  } else if (budget >= SUBTITLE_TINY_B.length) {
    lines.push({ text: SUBTITLE_TINY_A, layer: LAYER.subtitle });
    lines.push({ text: SUBTITLE_TINY_B, layer: LAYER.subtitle });
  }
  const hint = budget >= HINT_FULL.length ? HINT_FULL : budget >= HINT_MID.length ? HINT_MID : HINT_TINY;
  lines.push({ text: "", layer: LAYER.none });
  lines.push({ text: hint, layer: LAYER.hint });
  return lines.map((line) => ({ text: fit(line.text, budget), layer: line.layer }));
}

function compactText(budget: number): TextLine[] {
  const lines: TextLine[] = [{ text: fit(TITLE_COMPACT, budget), layer: LAYER.title }];
  if (budget >= SUBTITLE_A.length) {
    lines.push({ text: SUBTITLE_A, layer: LAYER.subtitle });
    lines.push({ text: SUBTITLE_B, layer: LAYER.subtitle });
  } else if (budget >= SUBTITLE_TINY_B.length) {
    lines.push({ text: SUBTITLE_TINY_A, layer: LAYER.subtitle });
    lines.push({ text: SUBTITLE_TINY_B, layer: LAYER.subtitle });
  }
  lines.push({ text: "", layer: LAYER.none });
  lines.push({ text: fit(HINT_MID, budget), layer: LAYER.hint });
  return lines;
}

function renderTextBlock(canvas: Canvas, lines: TextLine[], x: number): void {
  const top = Math.max(0, Math.floor((canvas.h - lines.length) / 2));
  const span = maxTextWidth(lines);
  lines.forEach((line, i) => {
    // Clear the full text column so a star never lands inside a word.
    for (let dx = 0; dx < span; dx++) setCell(canvas, x + dx, top + i, " ", LAYER.none);
    drawText(canvas, line.text, x, top + i, line.layer);
  });
}

/* -------------------------------------------------------------------------- */
/* Public banner                                                               */
/* -------------------------------------------------------------------------- */

const HERO_ART_W = 38;
const HERO_ART_H = 13;
const COMPACT_ART_W = 30;
const COMPACT_ART_H = 11;
const ART_GAP = 3;

function heroBanner(w: number, palette: ThemePalette, tick: number, noColor: boolean): string[] {
  const textBudget = Math.max(10, w - HERO_ART_W - ART_GAP - 4);
  const lines = heroText(textBudget);
  const textW = maxTextWidth(lines);
  const totalW = HERO_ART_W + ART_GAP + textW;
  const x0 = Math.max(0, Math.floor((w - totalW) / 2));
  const cx = x0 + Math.floor(HERO_ART_W / 2);
  const cy = Math.floor(HERO_ART_H / 2);
  const canvas = createCanvas(w, HERO_ART_H);
  drawStars(canvas, tick, 44, {
    clear: { cx, cy, rx: 15, ry: 5.4 },
  });
  drawSaturn(canvas, { cx, cy, rx: 8.6, ry: 4.2, rotation: -0.12, squash: 0.34, steps: 900 });
  renderTextBlock(canvas, lines, x0 + HERO_ART_W + ART_GAP);
  const out: string[] = [];
  for (let y = 0; y < canvas.h; y++) out.push(paintRow(canvas, y, palette, noColor));
  return out;
}

function compactBanner(w: number, palette: ThemePalette, tick: number, noColor: boolean): string[] {
  const textBudget = Math.max(8, w - COMPACT_ART_W - ART_GAP - 3);
  const lines = compactText(textBudget);
  const textW = maxTextWidth(lines);
  const totalW = COMPACT_ART_W + ART_GAP + textW;
  const x0 = Math.max(0, Math.floor((w - totalW) / 2));
  const cx = x0 + Math.floor(COMPACT_ART_W / 2);
  const cy = Math.floor(COMPACT_ART_H / 2);
  const canvas = createCanvas(w, COMPACT_ART_H);
  drawStars(canvas, tick, 36, {
    clear: { cx, cy, rx: 12.2, ry: 4.4 },
  });
  drawSaturn(canvas, {
    cx,
    cy,
    rx: 6.9,
    ry: 3.3,
    rotation: -0.12,
    squash: 0.34,
    steps: 620,
    rings: COMPACT_RINGS,
  });
  renderTextBlock(canvas, lines, x0 + COMPACT_ART_W + ART_GAP);
  const out: string[] = [];
  for (let y = 0; y < canvas.h; y++) out.push(paintRow(canvas, y, palette, noColor));
  return out;
}

/** Two-row miniature Saturn mark: ring line through the planet, near arc below. */
const MINIMAL_ROWS: { text: string; offset: number }[] = [
  { text: ".-(@)-.", offset: 0 },
  { text: "'-'", offset: 2 },
];
const MINIMAL_BLOCK_W = Math.max(...MINIMAL_ROWS.map((row) => row.text.length + row.offset));

function minimalBanner(w: number, palette: ThemePalette, noColor: boolean): string[] {
  const twoRow = w >= MINIMAL_BLOCK_W + 4;
  const artRows = twoRow ? MINIMAL_ROWS : MINIMAL_ROWS.slice(0, 1);
  const artX = Math.max(0, Math.floor((w - MINIMAL_BLOCK_W) / 2));
  const title = fit(TITLE_COMPACT, w - 2);
  const showTitle = w >= title.length + 2;
  const showHint = w >= HINT_TINY.length + 2;
  const height = artRows.length + (showTitle ? 1 : 0) + (showHint ? 1 : 0);
  const canvas = createCanvas(w, height);
  // No starfield at this size: stray stars next to a 11-cell title read as typos.
  let y = 0;
  for (const row of artRows) {
    const text = fit(row.text, Math.max(1, w - artX - row.offset));
    for (let i = 0; i < text.length; i++) {
      const ch = text[i];
      if (ch === " ") continue;
      setCell(canvas, artX + row.offset + i, y, ch, ch === "@" ? LAYER.body : LAYER.ring);
    }
    y++;
  }
  if (showTitle) {
    const x = Math.max(0, Math.floor((w - title.length) / 2));
    drawText(canvas, title, x, y, LAYER.title);
    y++;
  }
  if (showHint) {
    const x = Math.max(0, Math.floor((w - HINT_TINY.length) / 2));
    drawText(canvas, fit(HINT_TINY, w), x, y, LAYER.hint);
  }
  const out: string[] = [];
  for (let row = 0; row < canvas.h; row++) out.push(paintRow(canvas, row, palette, noColor));
  return out;
}

/**
 * Renders the Saturn hero banner for the current terminal width.
 * Breakpoints: `>= 88` hero Saturn + galaxy field, `60..87` compact Saturn,
 * below 60 a minimal two-row mark. Output rows are always exactly `width` cells
 * of visible text and never overflow.
 */
export function renderSaturnBanner(
  width: number,
  palette: ThemePalette,
  tick: number,
  noColor = false,
): string[] {
  const w = Number.isFinite(width) ? Math.max(1, Math.floor(width)) : 80;
  const t = Number.isFinite(tick) ? Math.max(0, Math.floor(tick)) : 0;
  if (w >= 88) return heroBanner(w, palette, t, noColor);
  if (w >= 60) return compactBanner(w, palette, t, noColor);
  return minimalBanner(w, palette, noColor);
}

/* -------------------------------------------------------------------------- */
/* Header mark                                                                 */
/* -------------------------------------------------------------------------- */

/** Static inline Saturn mark for the hairline status bar. */
export const SATURN_BADGE = "-(@)-";

/** Ring frames used while the agent is busy; all frames are five cells wide. */
export const SATURN_BADGE_FRAMES = ["-(@)-", "~(@)~", "=(@)=", "~(@)~"];

/** Braille orbital spinner, one cell per frame. */
export const ORBITAL_SPINNER = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];

/**
 * Compact status-bar mark: a static `-(@)-` when idle, and a rotating ring
 * glyph plus Braille spinner while busy.
 */
export function renderHeaderMark(
  palette: ThemePalette,
  tick: number,
  busy: boolean,
  noColor = false,
): string {
  const t = Number.isFinite(tick) ? Math.max(0, Math.floor(tick)) : 0;
  const badge = busy ? SATURN_BADGE_FRAMES[t % SATURN_BADGE_FRAMES.length] : SATURN_BADGE;
  const spinner = ORBITAL_SPINNER[t % ORBITAL_SPINNER.length];
  if (noColor) return busy ? `${spinner} ${badge}` : badge;

  const bodyCode = fgEscape(palette.saturnBody, palette);
  const ringCode = fgEscape(palette.saturnRing, palette);
  let out = "";
  if (busy) out += `${fgEscape(palette.starBright, palette)}${spinner}${RESET} `;
  for (let i = 0; i < badge.length; i++) {
    // `-(@)-`: index 2 is the planet, the rest are orbital rings.
    out += i === 2 ? bodyCode : ringCode;
    out += badge[i];
    out += RESET;
  }
  return out;
}

/* -------------------------------------------------------------------------- */
/* Celestial emblems                                                           */
/* -------------------------------------------------------------------------- */

export interface CelestialGlyph {
  /** One- to three-cell emblem, safe to inline in any layout. */
  symbol: string;
  /** Celestial body name, upper case. */
  body: string;
  /** Bot Factory role label, upper case. */
  label: string;
}

type CelestialKey = "sun" | "earth" | "mars" | "jupiter" | "saturn" | "moon" | "meteorite";

interface CelestialEntry {
  idle: string;
  busy: string;
  body: string;
  label: string;
}

const CELESTIAL: Record<CelestialKey, CelestialEntry> = {
  sun: { idle: "(*)", busy: "(+)", body: "SUN", label: "ORCHESTRATOR" },
  earth: { idle: "(e)", busy: "(o)", body: "EARTH", label: "DESIGNER" },
  mars: { idle: "(m)", busy: "(>)", body: "MARS", label: "BUILDER" },
  jupiter: { idle: "(=)", busy: "(-)", body: "JUPITER", label: "TEAM LEAD" },
  saturn: { idle: "(@)", busy: "(o)", body: "SATURN", label: "RESEARCH" },
  moon: { idle: "(c)", busy: "(u)", body: "MOON", label: "SUBAGENT" },
  meteorite: { idle: "/*", busy: "*/", body: "METEORITE", label: "VERIFIER" },
};

const ROLE_ALIASES: Record<string, CelestialKey> = {
  sun: "sun",
  orchestrator: "sun",
  main: "sun",
  manager: "sun",
  pm: "sun",
  "main-agent": "sun",
  earth: "earth",
  designer: "earth",
  design: "earth",
  ui: "earth",
  ux: "earth",
  frontend: "earth",
  product: "earth",
  mars: "mars",
  builder: "mars",
  developer: "mars",
  engineer: "mars",
  coder: "mars",
  systems: "mars",
  system: "mars",
  git: "mars",
  backend: "mars",
  infra: "mars",
  jupiter: "jupiter",
  lead: "jupiter",
  "team-lead": "jupiter",
  "teamlead": "jupiter",
  saturn: "saturn",
  research: "saturn",
  researcher: "saturn",
  scout: "saturn",
  moon: "moon",
  subagent: "moon",
  sidekick: "moon",
  helper: "moon",
  meteorite: "meteorite",
  verifier: "meteorite",
  fixer: "meteorite",
  critic: "meteorite",
  bug: "meteorite",
  qa: "meteorite",
  test: "meteorite",
  review: "meteorite",
  reviewer: "meteorite",
  security: "meteorite",
  audit: "meteorite",
};

function resolveCelestial(role: string): CelestialKey | null {
  const raw = (role ?? "").trim().toLowerCase();
  if (!raw) return null;
  const direct = ROLE_ALIASES[raw];
  if (direct) return direct;
  const squashed = raw.replace(/[\s_]+/g, "-");
  const squashedHit = ROLE_ALIASES[squashed];
  if (squashedHit) return squashedHit;
  const collapsed = raw.replace(/[^a-z0-9]/g, "");
  for (const [alias, key] of Object.entries(ROLE_ALIASES)) {
    if (alias.replace(/[^a-z0-9]/g, "") === collapsed) return key;
  }
  // Compound handles resolve on their first recognisable token, so
  // `backend-api`, `ui/ux` and `qa-security` land on a body instead of a star.
  for (const token of raw.split(/[^a-z0-9]+/)) {
    if (!token) continue;
    const hit = ROLE_ALIASES[token];
    if (hit) return hit;
  }
  return null;
}

const FALLBACK_GLYPH: CelestialGlyph = { symbol: "(·)", body: "STAR", label: "AGENT" };

/**
 * Maps a Bot Factory celestial role to its ASCII emblem. Static when idle so the
 * interface stays calm; only `working` swaps in the motion frame.
 */
export function getCelestialGlyph(
  role: string,
  status: string,
  tick: number,
): CelestialGlyph {
  const key = resolveCelestial(role);
  if (key === null) return { ...FALLBACK_GLYPH };
  const entry = CELESTIAL[key];
  const state = (status ?? "").trim().toLowerCase();
  const working = state === "working" || state === "busy" || state === "running";
  const t = Number.isFinite(tick) ? Math.max(0, Math.floor(tick)) : 0;
  // Two-frame alternation at a slow cadence keeps motion subtle.
  const frame = Math.floor(t / 6) % 2;
  const symbol = working && frame === 1 ? entry.busy : entry.idle;
  return { symbol, body: entry.body, label: entry.label };
}

/* -------------------------------------------------------------------------- */
/* Sidebar emblem                                                              */
/* -------------------------------------------------------------------------- */

/**
 * Every glyph in the sidebar emblem measures one cell (`·`, `●`, `≈`, `*` and
 * ASCII), so each row is exactly `width` cells and the sidebar's vertical
 * hairline never drifts by a column. Wide marks such as `★` are deliberately
 * absent: on Windows Terminal they would shift the rule one cell left.
 */
type SidebarLayer = "none" | "body" | "ring" | "ringBright" | "title" | "subtitle" | "hint" | "starDim" | "starBright";

interface SidebarRun {
  text: string;
  layer: SidebarLayer;
}

const SIDEBAR_BODY: SidebarRun[][] = [
  [
    { text: "  ", layer: "none" },
    { text: ".---.", layer: "ring" },
    { text: "   ", layer: "none" },
    { text: "SATURN-9", layer: "title" },
    { text: " ", layer: "none" },
    { text: "+", layer: "starBright" },
  ],
  [
    { text: "(", layer: "ring" },
    { text: "  ", layer: "none" },
    { text: "●", layer: "body" },
    { text: "  ", layer: "none" },
    { text: ")", layer: "ring" },
    { text: "--==≈", layer: "ringBright" },
    { text: " ", layer: "none" },
    { text: "ORBITAL CLI", layer: "subtitle" },
  ],
  [
    { text: "  ", layer: "none" },
    { text: "'---'", layer: "ring" },
    { text: "   ", layer: "none" },
    { text: "≈", layer: "ringBright" },
    { text: "  ", layer: "none" },
    { text: "*", layer: "starBright" },
    { text: " · v2.5", layer: "hint" },
  ],
];

/** Star specks under the emblem; four frames so the field twinkles slowly. */
const SIDEBAR_SPECKLES = [
  "  ·      .     +      ·",
  " ·    .      +      ·  ",
  "   .       ·       +   ",
  "  ·     +      .    ·  ",
];

function sidebarLayerColor(layer: SidebarLayer, palette: ThemePalette): string {
  switch (layer) {
    case "body":
      return palette.saturnBody;
    case "ring":
      return palette.saturnRing;
    case "ringBright":
      return palette.accentBright;
    case "title":
      return palette.fg;
    case "subtitle":
      return palette.fgMuted;
    case "hint":
      return palette.fgDim;
    case "starDim":
      return palette.starDim;
    case "starBright":
      return palette.starBright;
    default:
      return "";
  }
}

function speckleRuns(pattern: string): SidebarRun[] {
  const runs: SidebarRun[] = [];
  for (const glyph of pattern) {
    const layer: SidebarLayer =
      glyph === "+" || glyph === "*" ? "starBright" : glyph === "." || glyph === "·" ? "starDim" : "none";
    runs.push({ text: glyph, layer });
  }
  return runs;
}

/** Paints one emblem row to exactly `width` cells, grouping equal-layer runs. */
function paintSidebarRow(runs: SidebarRun[], width: number, palette: ThemePalette, noColor: boolean): string {
  const cells: { glyph: string; layer: SidebarLayer }[] = [];
  for (const run of runs) {
    for (const glyph of run.text) cells.push({ glyph, layer: glyph === " " ? "none" : run.layer });
  }
  while (cells.length < width) cells.push({ glyph: " ", layer: "none" });
  const row = cells.slice(0, width);

  if (noColor) return row.map((cell) => cell.glyph).join("");

  let out = "";
  let current: SidebarLayer | null = null;
  for (const cell of row) {
    if (cell.layer !== current) {
      current = cell.layer;
      const bold = current === "title" ? "\u001b[1m" : "";
      const code = fgEscape(sidebarLayerColor(current, palette), palette);
      out += bold.length > 0 || code.length > 0 ? `${bold}${code}` : RESET;
    }
    out += cell.glyph;
  }
  return `${out}${RESET}`;
}

/**
 * Four-row sidebar emblem for the Proto-06 layout: a tilted mini Saturn with
 * `SATURN-9 +` / `ORBITAL CLI` / `v2.5` and a twinkling star field beneath.
 * Returns exactly four rows of exactly `width` visible cells each.
 */
export function renderSidebarSaturn(
  width: number,
  palette: ThemePalette,
  tick: number,
  noColor = false,
): string[] {
  const w = Number.isFinite(width) ? Math.max(1, Math.floor(width)) : 32;
  const t = Number.isFinite(tick) ? Math.max(0, Math.floor(tick)) : 0;
  const speckle = SIDEBAR_SPECKLES[Math.floor(t / 6) % SIDEBAR_SPECKLES.length] ?? SIDEBAR_SPECKLES[0] ?? "";
  const rows: SidebarRun[][] = [...SIDEBAR_BODY, speckleRuns(speckle)];
  return rows.map((runs) => paintSidebarRow(runs, w, palette, noColor));
}
