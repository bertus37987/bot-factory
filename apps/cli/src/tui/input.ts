import type { KeyEvent } from "../types";

/**
 * Raw terminal input parser. Turns one stdin chunk into an ordered list of
 * `KeyEvent`s for the TUI reducer.
 *
 * The parser is intentionally stateless: a sequence split across two chunks
 * loses fidelity (the leading fragment becomes `unknown`), so the caller must
 * read whole chunks (`stdin.read()` / `setRawMode` reads) rather than slicing
 * them. Everything that Windows Terminal, PowerShell, macOS Terminal and a
 * plain Linux TTY can legitimately send for the keys the TUI needs is decoded.
 */

const ESC = "\x1b";

/** Most terminals answer `\x1b[?1002h`; 1000 is plain click/wheel reporting. */
export const ENABLE_MOUSE = "\x1b[?1000h\x1b[?1002h\x1b[?1006h";
export const DISABLE_MOUSE = "\x1b[?1006l\x1b[?1002l\x1b[?1000l";
export const ENABLE_BRACKETED_PASTE = "\x1b[?2004h";
export const DISABLE_BRACKETED_PASTE = "\x1b[?2004l";
export const ENTER_ALT_SCREEN = "\x1b[?1049h";
export const EXIT_ALT_SCREEN = "\x1b[?1049l";
export const HIDE_CURSOR = "\x1b[?25l";
export const SHOW_CURSOR = "\x1b[?25h";

interface Match {
  event: KeyEvent;
  length: number;
}

const WHEEL_UP_CODE = 64;
const WHEEL_DOWN_CODE = 65;

/**
 * CSI patterns are built from a constant instead of written as regex literals
 * because a literal control character in a pattern is a lint error here.
 *
 * Every pattern is anchored at `^`: they are matched against the remainder of the
 * chunk starting at the current sequence, so an unanchored pattern would match a
 * *later* sequence in the same chunk and decode it out of order. A lone up-arrow CSI
 * followed by an SGR mouse report must stay `[up, wheel-up]`, never `[wheel-up, ...]`.
 */
const CSI = "\x1b\\[";
const RE_SGR_MOUSE = new RegExp(`^${CSI}<(\\d+);(\\d+);(\\d+)([Mm])`);
const RE_CSI_U = new RegExp(`^${CSI}(\\d+)(?:;(\\d+)(?::(\\d+))?)?u`);
const RE_MODIFIED_ARROW = new RegExp(`^${CSI}1;(\\d+)([ABCD])`);
const RE_GENERIC_CSI = new RegExp(`^${CSI}[0-9;:?<=>]*[ -/]*[@-~]`);

export function parseTerminalInput(chunk: Buffer | string): KeyEvent[] {
  const text = decodeChunk(chunk);
  const events: KeyEvent[] = [];
  let index = 0;

  while (index < text.length) {
    const match = matchSequence(text, index);
    if (match) {
      events.push(match.event);
      index += match.length;
      continue;
    }
    // Printable: consume one code point so surrogate pairs (emoji) stay intact.
    const char = String.fromCodePoint(text.codePointAt(index) ?? 0);
    events.push({ raw: char, name: "char", char });
    index += char.length;
  }

  return events;
}

function decodeChunk(chunk: Buffer | string): string {
  if (typeof chunk === "string") return chunk;
  if (chunk instanceof Uint8Array) return new TextDecoder("utf-8").decode(chunk);
  return String(chunk);
}

function matchSequence(text: string, index: number): Match | null {
  const code = text.charCodeAt(index);

  if (code === 0x1b) return matchEscape(text, index);

  switch (code) {
    case 0x02:
      return key("ctrl-b", text, index, 1);
    case 0x03:
      return key("ctrl-c", text, index, 1);
    case 0x04:
      return key("ctrl-d", text, index, 1);
    case 0x0c:
      return key("ctrl-l", text, index, 1);
    case 0x0f:
      return key("ctrl-o", text, index, 1);
    case 0x14:
      return key("ctrl-t", text, index, 1);
    case 0x15:
      return key("ctrl-u", text, index, 1);
    case 0x17:
      return key("ctrl-w", text, index, 1);
    case 0x0d:
      // Windows sends CRLF for a single Enter; collapse it so one press is one submit.
      return key("enter", text, index, text[index + 1] === "\n" ? 2 : 1);
    case 0x0a:
      return key("enter", text, index, 1);
    case 0x09:
      return key("tab", text, index, 1);
    case 0x08:
    case 0x7f:
      return key("backspace", text, index, 1);
    default:
      break;
  }

  if (code < 0x20 || code === 0x00) return key("unknown", text, index, 1);
  return null;
}

function matchEscape(text: string, index: number): Match {
  const next = text[index + 1];

  if (next === undefined) return key("escape", text, index, 1);
  if (next === "[") return matchCsi(text, index);
  if (next === "O") return matchSs3(text, index);

  if (next === "]") {
    // OSC (window title, clipboard): consume to BEL or ST, emit nothing useful.
    const terminator = findOscTerminator(text, index + 2);
    const length = terminator ?? text.length - index;
    return key("unknown", text, index, length);
  }

  if (next === ESC) return key("escape", text, index, 1);

  // Alt+1..9: jump straight to numbered sidebar channel / bot / review file.
  if (next >= "1" && next <= "9") {
    const name = `alt-${next}` as KeyEvent["name"];
    return { event: { raw: text.slice(index, index + 2), name, alt: true }, length: 2 };
  }

  // Alt+T: cycle theme (matches Proto-06 footer shortcut alongside Ctrl+T).
  if (next === "t" || next === "T") {
    return { event: { raw: text.slice(index, index + 2), name: "alt-t", alt: true }, length: 2 };
  }

  if (next === "\r") return key("enter", text, index, 2);
  if (next === "\x7f" || next === "\x08") return key("backspace", text, index, 2);

  const char = String.fromCodePoint(text.codePointAt(index + 1) ?? 0);
  if (char.charCodeAt(0) < 0x20) return key("unknown", text, index, 1 + char.length);
  return { event: { raw: text.slice(index, index + 1 + char.length), name: "char", char, alt: true }, length: 1 + char.length };
}

/**
 * Mouse button id with the modifier bits (4 shift, 8 alt, 16 ctrl) and the
 * drag/motion bit (32) stripped, so `Shift+wheel-up` (68) still reads as 64.
 */
function sgrButton(raw: number): number {
  const code = raw & 0x7f;
  return (code & 0x03) | (code & 0x40);
}

function findOscTerminator(text: string, from: number): number | null {
  for (let cursor = from; cursor < text.length; cursor += 1) {
    const char = text[cursor];
    if (char === "\x07") return cursor - from + 3;
    if (char === ESC && text[cursor + 1] === "\\") return cursor - from + 4;
  }
  return null;
}

function matchCsi(text: string, index: number): Match {
  const rest = text.slice(index);

  // SGR mouse: \x1b[<b;x;yM (press/motion) or m (release). Wheel events are buttons 64/65.
  const sgr = RE_SGR_MOUSE.exec(rest);
  if (sgr) {
    const button = sgrButton(Number(sgr[1]));
    const length = sgr[0].length;
    if (button === WHEEL_UP_CODE) return key("wheel-up", text, index, length);
    if (button === WHEEL_DOWN_CODE) return key("wheel-down", text, index, length);
    return key("unknown", text, index, length);
  }

  // X10 mouse (\x1b[M + 3 bytes): report the wheel, ignore the rest.
  if (rest.startsWith("\x1b[M")) {
    if (rest.length < 6) return key("unknown", text, index, rest.length);
    const button = sgrButton(rest.charCodeAt(3) - 32);
    if (button === WHEEL_UP_CODE) return key("wheel-up", text, index, 6);
    if (button === WHEEL_DOWN_CODE) return key("wheel-down", text, index, 6);
    return key("unknown", text, index, 6);
  }

  // Bracketed paste: everything between the markers is one literal insertion.
  if (rest.startsWith("\x1b[200~")) {
    const end = rest.indexOf("\x1b[201~", "\x1b[200~".length);
    if (end === -1) {
      // Paste tail not seen yet: keep what we have rather than dropping the text.
      const inner = rest.slice("\x1b[200~".length);
      return { event: { raw: rest, name: "paste", char: inner }, length: rest.length };
    }
    const inner = rest.slice("\x1b[200~".length, end);
    const length = end + "\x1b[201~".length;
    return { event: { raw: rest.slice(0, length), name: "paste", char: inner }, length };
  }

  // CSI-u: \x1b[49;5u .. \x1b[53;5u are Ctrl+1..Ctrl+5 on kitty/WezTerm/Ghostty.
  const csiU = RE_CSI_U.exec(rest);
  if (csiU) {
    const codepoint = Number(csiU[1]);
    const modifier = Number(csiU[2] ?? 1);
    const length = csiU[0].length;
    if (modifier === 5 && codepoint >= 49 && codepoint <= 53) {
      return key(`ctrl-${codepoint - 48}` as KeyEvent["name"], text, index, length);
    }
    if (modifier === 3 && codepoint >= 49 && codepoint <= 57) {
      return { event: { raw: csiU[0], name: `alt-${codepoint - 48}` as KeyEvent["name"], alt: true }, length };
    }
    if (modifier === 3 && (codepoint === 116 || codepoint === 84)) {
      return { event: { raw: csiU[0], name: "alt-t", alt: true }, length };
    }
    return key("unknown", text, index, length);
  }

  const simple: Record<string, KeyEvent["name"]> = {
    "\x1b[A": "up",
    "\x1b[B": "down",
    "\x1b[C": "right",
    "\x1b[D": "left",
    "\x1b[H": "home",
    "\x1b[F": "end",
    "\x1b[Z": "shift-tab",
    "\x1b[1~": "home",
    "\x1b[4~": "end",
    "\x1b[7~": "home",
    "\x1b[8~": "end",
    "\x1b[3~": "delete",
    "\x1b[5~": "pageup",
    "\x1b[6~": "pagedown",
    "\x1b[2~": "unknown",
  };

  for (const sequence of Object.keys(simple)) {
    if (rest.startsWith(sequence)) {
      const name = simple[sequence] ?? "unknown";
      return key(name, text, index, sequence.length);
    }
  }

  // Modified arrows/spacers: \x1b[1;5A (Ctrl+Up) and friends keep their direction.
  const modified = RE_MODIFIED_ARROW.exec(rest);
  if (modified) {
    const modifier = Number(modified[1]);
    const direction = { A: "up", B: "down", C: "right", D: "left" }[modified[2] ?? ""] as KeyEvent["name"] | undefined;
    if (direction) {
      return {
        event: { raw: modified[0], name: direction, ctrl: modifier === 5, alt: modifier === 3, shift: modifier === 2 },
        length: modified[0].length,
      };
    }
  }

  // Any other complete CSI (function keys, device reports) is consumed, not typed.
  const generic = RE_GENERIC_CSI.exec(rest);
  if (generic) return key("unknown", text, index, generic[0].length);

  // Incomplete CSI at the end of the chunk.
  return key("unknown", text, index, Math.min(rest.length, 8));
}

function matchSs3(text: string, index: number): Match {
  const table: Record<string, KeyEvent["name"]> = {
    A: "up",
    B: "down",
    C: "right",
    D: "left",
    H: "home",
    F: "end",
  };
  const code = text[index + 2];
  if (code === undefined) return key("unknown", text, index, 2);
  const name = table[code];
  if (name) return key(name, text, index, 3);
  return key("unknown", text, index, 3);
}

function key(name: KeyEvent["name"], text: string, index: number, length: number): Match {
  const safeLength = Math.max(1, Math.min(length, text.length - index));
  return { event: { raw: text.slice(index, index + safeLength), name }, length: safeLength };
}
