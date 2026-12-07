import type { ThemePalette } from "../types";

/**
 * Zero-dependency ANSI terminal primitives: escape constants, truecolor and
 * ANSI-16 color emission, styled spans, and width-aware string helpers.
 *
 * Every helper honours `NO_COLOR` (or an explicit `noColor` flag) by returning
 * plain text with no escape sequences.
 */

export const ALT_SCREEN_ENTER = "\x1b[?1049h";
export const ALT_SCREEN_EXIT = "\x1b[?1049l";
export const CURSOR_HIDE = "\x1b[?25l";
export const CURSOR_SHOW = "\x1b[?25h";
export const MOUSE_ON = "\x1b[?1000h\x1b[?1006h";
export const MOUSE_OFF = "\x1b[?1000l\x1b[?1006l";
export const PASTE_ON = "\x1b[?2004h";
export const PASTE_OFF = "\x1b[?2004l";
export const CLEAR_SCREEN = "\x1b[2J\x1b[H";
export const RESET = "\x1b[0m";

const ESC = "\x1b";

export interface StyleOptions {
  fg?: string;
  bg?: string;
  bold?: boolean;
  dim?: boolean;
  italic?: boolean;
  underline?: boolean;
  inverse?: boolean;
}

/** SGR foreground codes for ANSI-16 color names; backgrounds derive from these. */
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

function normalizeColorName(color: string): string {
  return color.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function ansi16Code(color: string): number | undefined {
  return ANSI16_CODES[normalizeColorName(color)];
}

function parseHex(color: string): [number, number, number] | null {
  const value = color.trim().replace(/^#/, "");
  if (value.length === 3) {
    const r = Number.parseInt(value[0] + value[0], 16);
    const g = Number.parseInt(value[1] + value[1], 16);
    const b = Number.parseInt(value[2] + value[2], 16);
    return [r, g, b];
  }
  if (value.length === 6) {
    const r = Number.parseInt(value.slice(0, 2), 16);
    const g = Number.parseInt(value.slice(2, 4), 16);
    const b = Number.parseInt(value.slice(4, 6), 16);
    return [r, g, b];
  }
  return null;
}

/** True when color must be suppressed: explicit flag or a set `NO_COLOR`. */
function colorDisabled(noColor?: boolean): boolean {
  if (noColor === true) return true;
  if (typeof process === "undefined") return true;
  const env = process.env;
  if (!env) return false;
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== "") return true;
  return false;
}

/** Foreground SGR for a `#RRGGBB` value or an ANSI-16 color name. */
export function fg(color: string, useAnsi16?: boolean, noColor?: boolean): string {
  if (!color || colorDisabled(noColor)) return "";
  const hex = parseHex(color);
  if (hex && !useAnsi16) return `\x1b[38;2;${hex[0]};${hex[1]};${hex[2]}m`;
  const code = ansi16Code(color);
  if (code !== undefined) return `\x1b[${code}m`;
  if (hex) return `\x1b[38;2;${hex[0]};${hex[1]};${hex[2]}m`;
  return "";
}

/** Background SGR for a `#RRGGBB` value or an ANSI-16 color name. */
export function bg(color: string, useAnsi16?: boolean, noColor?: boolean): string {
  if (!color || colorDisabled(noColor)) return "";
  const hex = parseHex(color);
  if (hex && !useAnsi16) return `\x1b[48;2;${hex[0]};${hex[1]};${hex[2]}m`;
  const code = ansi16Code(color);
  if (code === undefined) return hex ? `\x1b[48;2;${hex[0]};${hex[1]};${hex[2]}m` : "";
  if (code === 39) return "\x1b[49m";
  if (code >= 30 && code <= 37) return `\x1b[${code + 10}m`;
  if (code >= 90 && code <= 97) return `\x1b[${code + 10}m`;
  return "";
}

/** Wraps `text` in the requested attributes plus a trailing reset. */
export function style(
  text: string,
  options: StyleOptions = {},
  palette?: ThemePalette,
  noColor?: boolean,
): string {
  if (!text) return "";
  if (colorDisabled(noColor)) return text;
  const useAnsi16 = palette?.useAnsi16 === true;
  let prefix = "";
  if (options.bold) prefix += "\x1b[1m";
  if (options.dim) prefix += "\x1b[2m";
  if (options.italic) prefix += "\x1b[3m";
  if (options.underline) prefix += "\x1b[4m";
  if (options.inverse) prefix += "\x1b[7m";
  prefix += options.fg ? fg(options.fg, useAnsi16, noColor) : "";
  prefix += options.bg ? bg(options.bg, useAnsi16, noColor) : "";
  if (!prefix) return text;
  return `${prefix}${text}${RESET}`;
}

/**
 * Length of the escape sequence starting at `index` (an ESC byte). Handles CSI,
 * OSC (BEL or ST terminated), charset designators and two-byte escapes.
 */
function escapeLength(text: string, index: number): number {
  const next = text[index + 1];
  if (next === undefined) return 1;
  if (next === "[") {
    let cursor = index + 2;
    while (cursor < text.length) {
      const code = text.charCodeAt(cursor);
      if (code >= 0x40 && code <= 0x7e) return cursor - index + 1;
      cursor += 1;
    }
    return text.length - index;
  }
  if (next === "]") {
    let cursor = index + 2;
    while (cursor < text.length) {
      const code = text.charCodeAt(cursor);
      if (code === 0x07) return cursor - index + 1;
      if (code === 0x1b && text[cursor + 1] === "\\") return cursor - index + 2;
      cursor += 1;
    }
    return text.length - index;
  }
  if (next === "(" || next === ")" || next === "#" || next === "%") {
    return Math.min(3, text.length - index);
  }
  return 2;
}

export function stripAnsi(s: string): string {
  if (!s || s.indexOf(ESC) < 0) return s;
  let out = "";
  let index = 0;
  while (index < s.length) {
    if (s[index] === ESC) {
      index += escapeLength(s, index);
      continue;
    }
    out += s[index];
    index += 1;
  }
  return out;
}

function isZeroWidth(code: number): boolean {
  if (code === 0) return true;
  if (code < 0x20 || code === 0x7f) return true;
  if (code >= 0x0300 && code <= 0x036f) return true;
  if (code >= 0x1ab0 && code <= 0x1aff) return true;
  if (code >= 0x1dc0 && code <= 0x1dff) return true;
  if (code >= 0x200b && code <= 0x200f) return true;
  if (code >= 0x2060 && code <= 0x2064) return true;
  if (code >= 0x20d0 && code <= 0x20f0) return true;
  if (code >= 0xfe00 && code <= 0xfe0f) return true;
  if (code === 0xfeff) return true;
  return false;
}

const NARROW_MISC_SYMBOLS = new Set([0x2605, 0x2606, 0x2713, 0x2714, 0x2717, 0x2718]);

function isWide(code: number): boolean {
  if (NARROW_MISC_SYMBOLS.has(code)) return false;
  if (code >= 0x1100 && code <= 0x115f) return true;
  if (code >= 0x2600 && code <= 0x27bf) return true;
  if (code >= 0x2e80 && code <= 0x303e) return true;
  if (code >= 0x3041 && code <= 0x33ff) return true;
  if (code >= 0x3400 && code <= 0x4dbf) return true;
  if (code >= 0x4e00 && code <= 0x9fff) return true;
  if (code >= 0xa000 && code <= 0xa4cf) return true;
  if (code >= 0xa960 && code <= 0xa97f) return true;
  if (code >= 0xac00 && code <= 0xd7a3) return true;
  if (code >= 0xf900 && code <= 0xfaff) return true;
  if (code >= 0xfe10 && code <= 0xfe19) return true;
  if (code >= 0xfe30 && code <= 0xfe6f) return true;
  if (code >= 0xff00 && code <= 0xff60) return true;
  if (code >= 0xffe0 && code <= 0xffe6) return true;
  if (code >= 0x1f300 && code <= 0x1f64f) return true;
  if (code >= 0x1f680 && code <= 0x1f6ff) return true;
  if (code >= 0x1f900 && code <= 0x1f9ff) return true;
  if (code >= 0x1fa70 && code <= 0x1faff) return true;
  if (code >= 0x20000 && code <= 0x3fffd) return true;
  return false;
}

function charWidth(code: number): number {
  if (isZeroWidth(code)) return 0;
  return isWide(code) ? 2 : 1;
}

/** Terminal columns occupied by `s`, ignoring escape sequences. */
export function visibleWidth(s: string): number {
  const plain = stripAnsi(s);
  let width = 0;
  for (const char of plain) {
    width += charWidth(char.codePointAt(0) ?? 0);
  }
  return width;
}

/** Drops everything past `maxCols` visible columns, never splitting an escape. */
export function truncateAnsi(s: string, maxCols: number): string {
  if (!s || maxCols <= 0) return "";
  if (visibleWidth(s) <= maxCols) return s;
  let out = "";
  let width = 0;
  let styled = false;
  let index = 0;
  while (index < s.length) {
    if (s[index] === ESC) {
      const length = escapeLength(s, index);
      out += s.slice(index, index + length);
      styled = true;
      index += length;
      continue;
    }
    const code = s.codePointAt(index) ?? 0;
    const size = code > 0xffff ? 2 : 1;
    const next = charWidth(code);
    if (width + next > maxCols) break;
    out += s.slice(index, index + size);
    width += next;
    index += size;
  }
  return styled ? `${out}${RESET}` : out;
}

/** Splits `s` at `maxCols` visible columns: `[fits, remainder]`. */
function splitByWidth(s: string, maxCols: number): [string, string] {
  let width = 0;
  let index = 0;
  while (index < s.length) {
    if (s[index] === ESC) {
      index += escapeLength(s, index);
      continue;
    }
    const code = s.codePointAt(index) ?? 0;
    const size = code > 0xffff ? 2 : 1;
    const next = charWidth(code);
    if (width > 0 && width + next > maxCols) break;
    width += next;
    index += size;
  }
  return [s.slice(0, index), s.slice(index)];
}

/** Right-pads `s` with spaces until it occupies `width` visible columns. */
export function padEndAnsi(s: string, width: number): string {
  const current = visibleWidth(s);
  if (current >= width) return s;
  return s + " ".repeat(width - current);
}

function wrapLine(line: string, width: number, indent: string): string[] {
  const lines: string[] = [];
  let indentText = indent;
  let indentWidth = visibleWidth(indentText);
  if (indentWidth >= width) {
    indentText = "";
    indentWidth = 0;
  }
  let current = indentText;
  let currentWidth = indentWidth;
  let started = false;
  const sep = () => (currentWidth > indentWidth ? 1 : 0);
  const flush = () => {
    lines.push(current.replace(/\s+$/, ""));
    current = indentText;
    currentWidth = indentWidth;
    started = false;
  };

  let index = 0;
  while (index < line.length) {
    if (line[index] === ESC) {
      const length = escapeLength(line, index);
      current += line.slice(index, index + length);
      index += length;
      continue;
    }
    const code = line.charCodeAt(index);
    if (code === 0x20 || code === 0x09) {
      let cursor = index;
      while (cursor < line.length) {
        const next = line.charCodeAt(cursor);
        if (next !== 0x20 && next !== 0x09) break;
        cursor += 1;
      }
      index = cursor;
      continue;
    }
    let cursor = index;
    while (cursor < line.length) {
      const next = line.charCodeAt(cursor);
      if (next === 0x20 || next === 0x09) break;
      if (line[cursor] === ESC) break;
      cursor += 1;
    }
    let remaining = line.slice(index, cursor);
    index = cursor;

    while (remaining.length > 0) {
      const wordWidth = visibleWidth(remaining);
      const gap = sep();
      const available = width - currentWidth - gap;
      if (wordWidth <= available) {
        current += (gap === 1 ? " " : "") + remaining;
        currentWidth += gap + wordWidth;
        started = true;
        remaining = "";
        break;
      }
      if (started && wordWidth <= width - indentWidth) {
        flush();
        continue;
      }
      if (available <= 0 && started) {
        flush();
        continue;
      }
      const limit = Math.max(1, available <= 0 ? width - currentWidth : available);
      const [head, tail] = splitByWidth(remaining, limit);
      current += (gap === 1 ? " " : "") + head;
      currentWidth += gap + visibleWidth(head);
      remaining = tail;
      started = true;
      if (remaining.length > 0) flush();
    }
  }
  lines.push(current.replace(/\s+$/, ""));
  return lines;
}

/**
 * Word-wraps `text` to `maxWidth` columns. Explicit newlines are kept, leading
 * indentation is preserved (and repeated on continuation lines), words longer
 * than the width are hard-split, and ANSI sequences pass through untouched.
 */
export function wrapText(text: string, maxWidth: number): string[] {
  const width = Math.max(1, Math.floor(maxWidth));
  const lines: string[] = [];
  for (const rawLine of (text ?? "").split(/\r?\n/)) {
    const indentMatch = /^[ \t]*/.exec(rawLine);
    const indent = indentMatch ? indentMatch[0] : "";
    const body = rawLine.slice(indent.length);
    if (body.length === 0) {
      lines.push("");
      continue;
    }
    for (const wrapped of wrapLine(body, width, indent)) {
      lines.push(wrapped);
    }
  }
  return lines;
}

/** 1-based cursor positioning. */
export function moveTo(row: number, col: number): string {
  const r = Math.max(1, Math.floor(row));
  const c = Math.max(1, Math.floor(col));
  return `\x1b[${r};${c}H`;
}
