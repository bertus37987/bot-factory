/**
 * Non-interactive, agent-usable command router for the Bot Factory CLI.
 *
 * Design contract, in the order it matters:
 *
 * 1. **Deterministic exit codes.** `0` success, `1` domain/API error, `2` usage error,
 *    `3` daemon connection or auth failure. An agent branches on the code, never on prose.
 * 2. **Machine modes are total.** With `--json` every invocation prints exactly one JSON
 *    document to stdout, success or failure. With `--ndjson` it prints one compact object
 *    per line. Both modes contain zero ANSI escape codes, so output is safe to `JSON.parse`.
 * 3. **Human mode stays quiet.** Compact aligned columns, one dashed rule, no box drawing.
 * 4. **Global flags work anywhere.** `--json` after a subcommand means the same thing as
 *    before it; only flags the command itself declares are left for the command.
 * 5. **Every command is documented.** `--help` at any depth prints that command's usage.
 *
 * Coverage: every read route on `BotFactoryClient` gets a first-class command, and
 * `cmd <type> [payload]` reaches all RPC commands through the same validated path, so no
 * daemon capability is unreachable from an agent shell.
 *
 * Two safety rules hold everywhere:
 *
 * - No daemon URL is printed with its `user:pass@` userinfo; every message goes through
 *   `safeUrl`, so a URL that embeds credentials can never land in a log or a captured stream.
 * - A secret never has to travel through argv: `secrets set` reads from `--value-file` or
 *   `--stdin`, and a flag-shaped value after the key is reported as `[redacted]`.
 *
 * `watch <topic>` turns the socket into a bounded poll: it streams any of the seven topics as
 * NDJSON (one array under `--json`), honours `--after-seq` replay and `gap` frames, and exits 0
 * when `--limit` or `--timeout` is reached.
 */

import { readFileSync } from "node:fs";
import {
  BotFactoryApiError,
  RpcCommandSchema,
  newId,
  type BoundaryTraceRecord,
  type DesktopActionKind,
  type RpcCommandInput,
  type SubscriptionTopic,
} from "@bot-factory/shared";
import { type DaemonConnection, resolveDaemonConnection } from "../daemon/connection";
import { stripAnsi } from "../themes/ansi";
import type { CliGlobalOptions, ExitCode, ThemeId } from "../types";

/** Mirrors `apps/cli/package.json`; kept literal so `--version` never reads the filesystem. */
const CLI_VERSION = "0.1.0";

const THEME_IDS: readonly ThemeId[] = ["classic-blue", "catppuccin", "tokyo-night", "monochrome", "terminal"];

/** ANSI-16 accent per theme. Never emitted in `--json`/`--ndjson`/`--no-color`. */
const THEME_ACCENT: Record<ThemeId, string> = {
  "classic-blue": "\u001b[34m",
  catppuccin: "\u001b[35m",
  "tokyo-night": "\u001b[36m",
  monochrome: "\u001b[37m",
  terminal: "\u001b[34m",
};

const ANSI_RESET = "\u001b[0m";
const ANSI_BOLD = "\u001b[1m";
const ANSI_DIM = "\u001b[2m";

/** Default stream deadline; a meta turn can run long, but an agent needs an upper bound. */
const DEFAULT_STREAM_TIMEOUT_MS = 120_000;
/** Default deadline for one daemon call (`--timeout <ms>` applies to every request). */
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;
const MAX_REQUEST_TIMEOUT_MS = 3_600_000;
/** Events retained in `--json --stream`; NDJSON stream length is unbounded. */
const MAX_COLLECTED_EVENTS = 500;
/** `watch --limit` ceiling; also the `--json` collection cap when `--limit` is absent. */
const MAX_WATCH_FRAMES = 10_000;
/** Budget for a WS topic snapshot (board reads travel over the socket; there is no HTTP route). */
const TOPIC_SNAPSHOT_TIMEOUT_MS = 8_000;
/** Budget for the socket to reach `open` before a command is sent. */
const WS_OPEN_TIMEOUT_MS = 4_000;

/** Mirrors `SubscriptionTopic` in `@bot-factory/shared`, including its templated members. */
const SUBSCRIPTION_TOPIC_PATTERN =
  /^(?:global:(?:status|selfmod)|chat:meta|project:[^:]+:(?:board|previews|debates)|bot:[^:]+:timeline)$/;

/** The seven topic shapes `watch` accepts, for usage and error text. */
const WATCH_TOPICS: readonly string[] = [
  "global:status",
  "global:selfmod",
  "chat:meta",
  "project:<id>:board",
  "project:<id>:previews",
  "project:<id>:debates",
  "bot:<id>:timeline",
];

/** The CLI's exit-code contract, published by `--help --json` so agents need not read prose. */
const EXIT_CODES: Record<"0" | "1" | "2" | "3", string> = {
  "0": "ok",
  "1": "error",
  "2": "usage",
  "3": "auth_or_connection",
};

const BOUNDARY_KINDS: readonly BoundaryTraceRecord["boundary"][] = [
  "acp",
  "cli",
  "mcp",
  "git",
  "browser",
  "desktop",
  "handoff",
  "codemode",
  "team",
];

/** `DesktopActionKind` from the client SDK, listed so `--action` can validate locally. */
const DESKTOP_ACTIONS: readonly DesktopActionKind[] = ["snapshot", "list_windows", "click", "type", "press"];

// --- Errors ---------------------------------------------------------------------------

/** Bad arguments: unknown flag, missing value, wrong enum member. Exit code 2. */
class CliUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CliUsageError";
  }
}

/** Daemon unreachable, socket never opened, topic snapshot never arrived. Exit code 3. */
class CliConnectionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CliConnectionError";
  }
}

/** Domain failure the daemon itself would report. Exit code 1. */
class CliFailure extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "CliFailure";
    this.code = code;
  }
}

// --- Output ---------------------------------------------------------------------------

export interface CliWritable {
  write(chunk: string): void;
}

export interface CliIo {
  stdout: CliWritable;
  stderr: CliWritable;
}

type TableRender = { headers: string[]; rows: string[][]; note?: string };
type HumanRender = string[] | TableRender;

interface Output {
  stdout: CliWritable;
  stderr: CliWritable;
  json: boolean;
  ndjson: boolean;
  quiet: boolean;
  color: boolean;
  /** Writes one line to stdout. */
  line(text?: string): void;
  /** Writes a JSON document (`--json`) or one NDJSON line (`--ndjson`) to stdout. */
  document(payload: unknown): void;
  /** Informational stderr, suppressed by `--quiet`. */
  note(text: string): void;
  /** Error stderr. */
  error(text: string): void;
  style(text: string, kind: "header" | "dim" | "accent"): string;
}

/** Strips terminal escapes (OSC, CSI, C0/C1) from untrusted text while keeping printable lines and tabs. */
function sanitizeTerminalText(text: string): string {
  const plain = stripAnsi(text ?? "");
  let out = "";
  for (const ch of plain) {
    const code = ch.codePointAt(0) ?? 0;
    if (ch === "\n" || ch === "\t") {
      out += ch;
      continue;
    }
    if (code < 0x20 || code === 0x7f || (code >= 0x80 && code <= 0x9f)) continue;
    out += ch;
  }
  return out;
}

/** Keeps only safe SGR color codes (`\x1b[...m`) when TTY styling is enabled, stripping OSC/CSI attacks. */
function sanitizeStyledLine(text: string, allowSgr: boolean): string {
  if (!allowSgr) return sanitizeTerminalText(text);
  const SGR_RE = new RegExp(`${"\u001b"}\\[[0-9;]*m`, "g");
  const parts: string[] = [];
  let last = 0;
  for (const match of text.matchAll(SGR_RE)) {
    const idx = match.index ?? 0;
    if (idx > last) parts.push(sanitizeTerminalText(text.slice(last, idx)));
    parts.push(match[0]);
    last = idx + match[0].length;
  }
  if (last < text.length) parts.push(sanitizeTerminalText(text.slice(last)));
  return parts.join("");
}

function createOutput(options: CliGlobalOptions, io: CliIo): Output {
  const json = options.json;
  const ndjson = options.ndjson;
  const machine = json || ndjson;
  // Colour only when something renders it: a piped or captured stream gets plain text.
  const stdoutIsTty = (io.stdout as { isTTY?: boolean }).isTTY === true;
  const color = !machine && !options.noColor && stdoutIsTty;
  const accent = THEME_ACCENT[options.theme ?? "classic-blue"];

  return {
    stdout: io.stdout,
    stderr: io.stderr,
    json,
    ndjson,
    quiet: options.quiet,
    color,
    line(text = "") {
      io.stdout.write(`${machine ? text : sanitizeStyledLine(text, color)}\n`);
    },
    document(payload) {
      const indent = json && !ndjson ? 2 : 0;
      io.stdout.write(`${JSON.stringify(payload, null, indent)}\n`);
    },
    note(text) {
      if (options.quiet) return;
      io.stderr.write(`${sanitizeTerminalText(text)}\n`);
    },
    error(text) {
      io.stderr.write(`${sanitizeTerminalText(text)}\n`);
    },
    style(text, kind) {
      const safe = sanitizeTerminalText(text);
      if (!color) return safe;
      if (kind === "header") return `${ANSI_BOLD}${accent}${safe}${ANSI_RESET}`;
      if (kind === "dim") return `${ANSI_DIM}${safe}${ANSI_RESET}`;
      return `${accent}${safe}${ANSI_RESET}`;
    },
  };
}

/** Aligned columns with a single dashed rule. No box drawing. */
function renderTable(spec: TableRender, out: Output): string[] {
  const widths = spec.headers.map((header, index) => {
    const cellWidths = spec.rows.map((row) => (row[index] ?? "").length);
    return Math.max(header.length, ...cellWidths, 1);
  });
  const pad = (cell: string, index: number): string => {
    const width = widths[index] ?? 1;
    return cell.length >= width ? cell : cell + " ".repeat(width - cell.length);
  };

  const lines: string[] = [];
  lines.push(spec.headers.map((header, index) => out.style(pad(header, index), "header")).join("  ").trimEnd());
  lines.push(out.style(widths.map((width) => "-".repeat(width)).join("  "), "dim").trimEnd());
  if (spec.rows.length === 0) {
    lines.push(out.style("(none)", "dim"));
  } else {
    for (const row of spec.rows) {
      lines.push(spec.headers.map((_, index) => pad(row[index] ?? "", index)).join("  ").trimEnd());
    }
  }
  if (spec.note) lines.push(out.style(spec.note, "dim"));
  return lines;
}

function printHuman(human: HumanRender, out: Output): void {
  const lines = Array.isArray(human) ? human : renderTable(human, out);
  for (const text of lines) out.line(text);
}

// --- Defensive data access ------------------------------------------------------------

/**
 * A daemon URL with any `user:pass@` userinfo removed.
 *
 * A URL may legitimately carry credentials (`http://user:pass@host:4310`), and every message
 * this router prints can end up in a log, a transcript or a CI capture, so the userinfo is
 * stripped before the URL is formatted anywhere. The fallback path covers a string `new URL`
 * rejects: it still removes a `//user:pass@` prefix rather than giving up and echoing it.
 */
function safeUrl(raw: string): string {
  try {
    const parsed = new URL(raw);
    parsed.username = "";
    parsed.password = "";
    return parsed.toString().replace(/\/+$/, "");
  } catch {
    return raw.replace(/\/\/[^/@]*@/, "//");
  }
}

/**
 * Daemon payloads are typed at the client boundary, but an agent CLI must not crash on a
 * shape it did not expect: a renamed field degrades to a blank cell, never a stack trace.
 */
function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function str(value: unknown): string {
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean") return String(value);
  return "";
}

function num(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function bool(value: unknown): boolean {
  return value === true;
}

/** `key: value` lines for a flat object; nested values fall back to compact JSON. */
function kvLines(record: Record<string, unknown>): string[] {
  return Object.entries(record).map(([key, value]) => {
    if (value === null || value === undefined) return `${key.padEnd(12)} -`;
    if (typeof value === "object") {
      const compact = JSON.stringify(value);
      return `${key.padEnd(12)} ${compact.length > 120 ? `${compact.slice(0, 117)}...` : compact}`;
    }
    return `${key.padEnd(12)} ${String(value)}`;
  });
}

// --- Global argument parsing ----------------------------------------------------------

export interface ParsedGlobalArgs {
  options: CliGlobalOptions;
  /** argv with the global flags removed; the command parser owns what is left. */
  rest: string[];
  help: boolean;
  version: boolean;
  errors: string[];
  /** Effective per-request deadline, after `--timeout` and its default. */
  timeoutMs: number;
  /** True only when `--timeout` appeared, so a command can keep its own default. */
  timeoutGiven: boolean;
}

const GLOBAL_VALUE_FLAGS = new Set(["daemon", "daemon-url", "token", "theme", "timeout"]);
const GLOBAL_BOOL_FLAGS = new Set(["json", "ndjson", "quiet", "no-color", "no-auto-start"]);

function isHttpOrigin(value: string): boolean {
  try {
    const parsed = new URL(value);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

/**
 * Extracts global flags from anywhere in argv.
 *
 * Unknown `--flags` stay in `rest` on purpose: they belong to the command, and only the
 * command parser can name the right flag back to the caller.
 */
export function parseGlobalArgs(argv: string[]): ParsedGlobalArgs {
  const options: CliGlobalOptions = {
    json: false,
    ndjson: false,
    quiet: false,
    noColor: false,
    autoStart: true,
  };
  const rest: string[] = [];
  const errors: string[] = [];
  let help = false;
  let version = false;
  let timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS;
  let timeoutGiven = false;

  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index] ?? "";

    if (token === "--") {
      rest.push(...argv.slice(index));
      break;
    }

    if (token === "-h" || token === "--help") {
      help = true;
      continue;
    }
    if (token === "-v" || token === "--version") {
      version = true;
      continue;
    }

    if (!token.startsWith("--")) {
      rest.push(token);
      continue;
    }

    const body = token.slice(2);
    const equalsAt = body.indexOf("=");
    const name = equalsAt === -1 ? body : body.slice(0, equalsAt);
    const inlineValue = equalsAt === -1 ? undefined : body.slice(equalsAt + 1);

    if (GLOBAL_VALUE_FLAGS.has(name)) {
      let value = inlineValue;
      if (value === undefined) {
        const next = argv[index + 1];
        if (next === undefined || next.startsWith("--")) {
          errors.push(`missing_value:--${name}`);
          continue;
        }
        value = next;
        index += 1;
      }
      const trimmed = value.trim();
      if (!trimmed) {
        errors.push(`missing_value:--${name}`);
        continue;
      }
      if (name === "daemon" || name === "daemon-url") {
        if (!isHttpOrigin(trimmed)) {
          // The value may embed credentials in userinfo, so the message names the flag only.
          errors.push(`invalid_daemon_url:--${name}`);
          continue;
        }
        options.daemonUrl = trimmed;
        continue;
      }
      if (name === "token") {
        options.token = trimmed;
        continue;
      }
      if (name === "timeout") {
        const ms = Number(trimmed);
        if (!Number.isInteger(ms) || ms <= 0 || ms > MAX_REQUEST_TIMEOUT_MS) {
          errors.push(`invalid_value:--timeout:expected integer 1..${MAX_REQUEST_TIMEOUT_MS}`);
          continue;
        }
        timeoutMs = ms;
        timeoutGiven = true;
        continue;
      }
      if (!THEME_IDS.includes(trimmed as ThemeId)) {
        // The value is not echoed: a token-shaped argument must never land in a log.
        errors.push(`invalid_theme:${THEME_IDS.join("|")}`);
        continue;
      }
      options.theme = trimmed as ThemeId;
      continue;
    }

    if (GLOBAL_BOOL_FLAGS.has(name)) {
      if (inlineValue !== undefined && !["true", "1", "false", "0"].includes(inlineValue)) {
        errors.push(`invalid_flag_value:--${name}`);
        continue;
      }
      const enabled = inlineValue === undefined ? true : inlineValue === "true" || inlineValue === "1";
      if (name === "json") options.json = enabled;
      else if (name === "ndjson") options.ndjson = enabled;
      else if (name === "quiet") options.quiet = enabled;
      else if (name === "no-color") options.noColor = enabled;
      else options.autoStart = !enabled;
      continue;
    }

    rest.push(token);
  }

  return { options, rest, help, version, errors, timeoutMs, timeoutGiven };
}

// --- Command specification ------------------------------------------------------------

interface FlagSpec {
  name: string;
  /** Flags that take a value. Boolean flags omit it. */
  value?: boolean;
  required?: boolean;
  /** Closed set for `value` flags; anything else is a usage error. */
  values?: readonly string[];
  hint?: string;
  help: string;
}

interface CommandContext {
  values: Record<string, string>;
  flags: Record<string, boolean>;
  positional: string[];
  io: Output;
  options: CliGlobalOptions;
  /** Effective daemon deadline from `--timeout` (default 30000ms). */
  timeoutMs: number;
  /** True only when `--timeout` was given, so a command can keep its own default. */
  timeoutGiven: boolean;
  connect(): Promise<DaemonConnection>;
  command(type: string, payload: Record<string, unknown>): Promise<unknown>;
  /** A fresh deadline for one client call; `AbortSignal.timeout` never leaks a timer. */
  signal(): AbortSignal;
  /** Optional value flag. */
  value(name: string): string | undefined;
  /** Required value flag; throws a usage error when absent. */
  req(name: string): string;
  /** Required positional argument. */
  arg(index: number, label: string): string;
  /** Positional arguments from `index`, space-joined (message text). */
  text(index: number): string;
}

interface CommandOutcome {
  data: unknown;
  human: HumanRender;
  /** Print `data` verbatim instead of the `{ok:true,...}` envelope (`watch --json` arrays). */
  raw?: boolean;
}

interface CommandSpec {
  path: readonly string[];
  usage: string;
  summary: string;
  flags?: readonly FlagSpec[];
  run(ctx: CommandContext): Promise<CommandOutcome>;
  /**
   * Set for a command whose trailing tokens may be sensitive (`secrets set`). An unrecognised
   * `--flag` is then reported as `unknown_flag:[redacted]` instead of echoing a value-shaped
   * argument into stderr, a log, or an agent transcript.
   */
  redactUnknownFlags?: boolean;
}

const PROJECT_FLAG: FlagSpec = {
  name: "project",
  value: true,
  hint: "id",
  help: "project id (prj_...)",
};

function parseCommandArgs(
  tokens: string[],
  specs: readonly FlagSpec[],
  redactUnknownFlags = false,
): { values: Record<string, string>; flags: Record<string, boolean>; positional: string[]; errors: string[] } {
  const byName = new Map(specs.map((spec) => [spec.name, spec]));
  const values: Record<string, string> = {};
  const flags: Record<string, boolean> = {};
  const positional: string[] = [];
  const errors: string[] = [];

  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index] ?? "";

    if (token === "--") {
      positional.push(...tokens.slice(index + 1));
      break;
    }

    if (!token.startsWith("--")) {
      positional.push(token);
      continue;
    }

    const body = token.slice(2);
    const equalsAt = body.indexOf("=");
    const name = equalsAt === -1 ? body : body.slice(0, equalsAt);
    const inlineValue = equalsAt === -1 ? undefined : body.slice(equalsAt + 1);
    const spec = byName.get(name);
    if (!spec) {
      errors.push(redactUnknownFlags ? "unknown_flag:[redacted]" : `unknown_flag:--${name}`);
      continue;
    }

    if (!spec.value) {
      if (inlineValue !== undefined) {
        if (!["true", "1", "false", "0"].includes(inlineValue)) {
          errors.push(`invalid_flag_value:--${name}`);
          continue;
        }
        flags[name] = inlineValue === "true" || inlineValue === "1";
      } else {
        flags[name] = true;
      }
      continue;
    }

    let value = inlineValue;
    if (value === undefined) {
      const next = tokens[index + 1];
      if (next === undefined) {
        errors.push(`missing_value:--${name}`);
        continue;
      }
      value = next;
      index += 1;
    }
    if (spec.values && !spec.values.includes(value)) {
      errors.push(`invalid_value:--${name}:${spec.values.join("|")}`);
      continue;
    }
    values[name] = value;
  }

  for (const spec of specs) {
    if (spec.required && !values[spec.name]) errors.push(`missing_required:--${spec.name}`);
  }

  return { values, flags, positional, errors };
}

// --- WebSocket helpers ----------------------------------------------------------------

async function sleep(ms: number): Promise<void> {
  await new Promise<void>((done) => {
    setTimeout(done, ms);
  });
}

/**
 * Reads the snapshot the daemon pushes on subscribe. Task/board projections only exist on
 * the socket, so this is the supported path for an agent to read a board over the CLI.
 *
 * The status callback is the fast-fail path: when the ticket is refused or the socket dies,
 * the client reports `reconnecting`/`closed` with the reason, and waiting out the full
 * snapshot budget would only turn a clear connection error into a timeout.
 */
async function readTopicSnapshot(conn: DaemonConnection, topic: SubscriptionTopic): Promise<unknown> {
  let settle: ((outcome: { value?: unknown; error?: Error }) => void) | null = null;
  // Resolve-only, never rejects: a rejected promise nobody awaited is an unhandled rejection
  // when the socket itself fails before the snapshot arrives.
  const settled = new Promise<{ value?: unknown; error?: Error }>((resolve) => {
    settle = resolve;
  });
  const finish = (outcome: { value?: unknown; error?: Error }): void => {
    const resolve = settle;
    settle = null;
    resolve?.(outcome);
  };

  const timer = setTimeout(
    () => finish({ error: new CliConnectionError(`topic_snapshot_timeout:${topic}`) }),
    TOPIC_SNAPSHOT_TIMEOUT_MS,
  );

  let ws: Awaited<ReturnType<DaemonConnection["client"]["connectWs"]>> | null = null;
  try {
    ws = await conn.client.connectWs({
      topics: [topic],
      onMessage: (message) => {
        if (message.kind === "snapshot") finish({ value: message.data });
      },
      onStatus: (status) => {
        if (status.state === "closed" || (status.state === "reconnecting" && status.error)) {
          finish({
            error: new CliConnectionError(
              `topic_snapshot_unavailable:${topic}:${status.error ?? status.state}`,
            ),
          });
        }
      },
    });
    const outcome = await settled;
    if (outcome.error) throw outcome.error;
    if (outcome.value === null || outcome.value === undefined) {
      throw new CliConnectionError(`topic_snapshot_empty:${topic}`);
    }
    return outcome.value;
  } finally {
    clearTimeout(timer);
    settle = null;
    ws?.close();
  }
}

async function waitForSocketOpen(conn: DaemonConnection, ws: { status(): { state: string } }): Promise<void> {
  const deadline = Date.now() + WS_OPEN_TIMEOUT_MS;
  while (Date.now() < deadline) {
    const state = ws.status().state;
    if (state === "open") return;
    if (state === "closed") break;
    await sleep(25);
  }
  throw new CliConnectionError(`ws_not_open:${safeUrl(conn.url)}`);
}

// --- Shared command helpers -----------------------------------------------------------

function requireProject(ctx: CommandContext): string {
  return ctx.req("project");
}

async function fetchSnapshot(ctx: CommandContext): Promise<Record<string, unknown>> {
  const conn = await ctx.connect();
  return asRecord(await conn.client.getSnapshot(ctx.signal()));
}

async function fetchBoard(ctx: CommandContext): Promise<Record<string, unknown>> {
  const conn = await ctx.connect();
  return asRecord(await readTopicSnapshot(conn, `project:${requireProject(ctx)}:board` as SubscriptionTopic));
}

function agentRows(list: unknown[]): string[][] {
  return list.map((entry) => {
    const agent = asRecord(entry);
    return [
      str(agent.id),
      str(agent.name),
      str(agent.scope),
      str(agent.status),
      `${str(agent.provider)}/${str(agent.model)}`,
    ];
  });
}

function taskRows(list: unknown[]): string[][] {
  return list.map((entry) => {
    const task = asRecord(entry);
    return [str(task.id), str(task.status), str(task.priority), str(task.assignedAgentId) || "-", str(task.title)];
  });
}

function decisionRows(list: unknown[]): string[][] {
  return list.map((entry) => {
    const decision = asRecord(entry);
    return [str(decision.id), str(decision.status), str(decision.category), str(decision.title)];
  });
}

function parsePositiveInt(raw: string | undefined, flag: string, fallback: number, max: number): number {
  if (raw === undefined) return fallback;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed <= 0 || parsed > max) {
    throw new CliUsageError(`invalid_value:--${flag}:expected integer 1..${max}`);
  }
  return parsed;
}

/** A positive integer that stays absent when the flag is omitted, so the daemon default wins. */
function parseOptionalInt(raw: string | undefined, flag: string, max: number): number | undefined {
  if (raw === undefined) return undefined;
  return parsePositiveInt(raw, flag, 1, max);
}

/** `--after-seq` accepts 0, which the daemon reads as "snapshot, no replay". */
function parseNonNegativeInt(raw: string | undefined, flag: string, max: number): number | undefined {
  if (raw === undefined) return undefined;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < 0 || parsed > max) {
    throw new CliUsageError(`invalid_value:--${flag}:expected integer 0..${max}`);
  }
  return parsed;
}

/** One line summarising a browser session's latest frame; the base64 image stays in `--json`. */
function browserFrameLines(session: Record<string, unknown>): string[] {
  const latest = asRecord(session.latestFrame);
  return [
    `session   ${str(session.id)} ${str(session.status)}`,
    `frame     ${bool(latest.captured) ? str(latest.frameKind) : "not captured"}${str(latest.reason) ? ` (${str(latest.reason)})` : ""}`,
    `http      ${str(latest.statusCode) || "-"} ${str(latest.contentType)} · ${num(latest.byteLength)} bytes`,
    `url       ${str(session.url)}`,
  ];
}

function validateSlot(raw: string): void {
  const slot = Number(raw);
  if (!Number.isInteger(slot) || slot < 1 || slot > 4) {
    throw new CliUsageError("invalid_value:<slot>:expected 1..4");
  }
}

/** `cmd` payload: inline JSON object, or `@path.json` for payloads too large to quote in a shell. */
function parseCommandPayload(raw: string): Record<string, unknown> {
  if (!raw) return {};
  if (raw.startsWith("@")) {
    const path = raw.slice(1);
    let text: string;
    try {
      text = readFileSync(path, "utf8");
    } catch {
      throw new CliUsageError(`unreadable_payload_file:${path}`);
    }
    return parseJsonObject(text);
  }
  return parseJsonObject(raw);
}

function parseJsonObject(text: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new CliUsageError("invalid_json_payload");
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new CliUsageError("invalid_json_payload:expected object");
  }
  return parsed as Record<string, unknown>;
}

/**
 * Reads the secret for `secrets set` from exactly one source.
 *
 * argv is the one place a secret should not be: it lands in shell history, `ps` output and
 * every transcript that quotes the command. `--value-file` and `--stdin` exist so an agent can
 * hand over a credential without it ever being spelled in a command line.
 */
function readSecretInput(ctx: CommandContext): string {
  const file = ctx.value("value-file");
  const useStdin = ctx.flags.stdin === true;
  const positional = ctx.positional[1];
  const chosen = [
    positional === undefined ? null : "value",
    file ? "value-file" : null,
    useStdin ? "stdin" : null,
  ].filter((source): source is string => source !== null);
  if (chosen.length === 0) {
    throw new CliUsageError("missing_secret_value:use <value>, --value-file <path> or --stdin");
  }
  if (chosen.length > 1) throw new CliUsageError(`conflicting_secret_sources:${chosen.join("|")}`);

  let raw: string;
  if (file) {
    try {
      raw = readFileSync(file, "utf8");
    } catch {
      throw new CliUsageError(`unreadable_value_file:${file}`);
    }
  } else if (useStdin) {
    try {
      raw = readFileSync(0, "utf8");
    } catch {
      throw new CliUsageError("unreadable_stdin:--stdin needs piped input");
    }
  } else {
    raw = positional ?? "";
  }

  // A shell redirect usually adds one trailing newline; a secret is written verbatim otherwise.
  const value = raw.replace(/[\r\n]+$/, "");
  if (!value) throw new CliUsageError("empty_secret_value");
  return value;
}

/**
 * `DELETE /api/browser/variants/slots/{slot}`.
 *
 * `BotFactoryClient` exposes no slot deleter, so this repeats the client's own transport shape
 * — its normalised base URL, auth headers, `accept`, and the caller's abort signal — rather
 * than a bare `fetch` that would bypass the timeout and the error taxonomy.
 */
async function deleteVariantSlot(
  conn: DaemonConnection,
  slot: string,
  signal: AbortSignal,
): Promise<Record<string, unknown>> {
  const headers: Record<string, string> = { accept: "application/json" };
  if (conn.token) {
    headers.authorization = `Bearer ${conn.token}`;
    headers["x-bf-token"] = conn.token;
  }
  const path = `/api/browser/variants/slots/${encodeURIComponent(slot)}`;
  const response = await fetch(`${conn.client.baseUrl}${path}`, {
    method: "DELETE",
    headers,
    credentials: "include",
    signal,
  });
  const text = await response.text();
  let parsed: unknown = {};
  if (text) {
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = {};
    }
  }
  if (!response.ok) {
    throw new BotFactoryApiError(`DELETE ${path} failed (${response.status})`, {
      status: response.status,
      code: str(asRecord(parsed).error) || `http_${response.status}`,
      body: parsed,
    });
  }
  return asRecord(parsed);
}

/**
 * Streams one WS topic as NDJSON (or collects the frames into one array for `--json`) until
 * `limit` frames arrive or the `--timeout` deadline passes, then returns normally.
 *
 * `connectWs` keeps its own `lastSeq` cursor per topic and cannot seed an initial `afterSeq`,
 * so this path opens the socket itself: one ticket, one `subscribe` frame carrying the caller's
 * cursor, and the server answers with replayed events, a `gap` frame, or a snapshot. Reconnect
 * logic is deliberately absent — `watch` is a bounded poll, not a daemon-side subscriber.
 */
async function watchTopic(
  ctx: CommandContext,
  topic: SubscriptionTopic,
  afterSeq: number | undefined,
  limit: number | undefined,
): Promise<{ frames: Record<string, unknown>[]; stoppedBy: "limit" | "timeout" }> {
  const conn = await ctx.connect();
  const collect = ctx.io.json;
  const cap = limit ?? (collect ? MAX_COLLECTED_EVENTS : undefined);
  const frames: Record<string, unknown>[] = [];

  const ticket = str(asRecord(await conn.client.createWsTicket(ctx.signal())).ticket);
  if (!ticket) throw new CliConnectionError(`ws_ticket_missing:${safeUrl(conn.url)}`);
  const socketUrl = `${conn.client.baseUrl.replace(/^http/i, "ws")}/ws?ticket=${encodeURIComponent(ticket)}`;

  let settle: ((reason: "limit" | "timeout" | "closed", detail?: string) => void) | null = null;
  const settled = new Promise<{ reason: "limit" | "timeout" | "closed"; detail?: string }>((resolve) => {
    settle = (reason, detail) => resolve({ reason, ...(detail === undefined ? {} : { detail }) });
  });
  const stop = (reason: "limit" | "timeout" | "closed", detail?: string): void => {
    const resolve = settle;
    settle = null;
    resolve?.(reason, detail);
  };

  const socket = new WebSocket(socketUrl);
  const deadline = setTimeout(() => stop("timeout"), ctx.timeoutMs);

  socket.addEventListener("open", () => {
    socket.send(JSON.stringify({ kind: "subscribe", topic, ...(afterSeq === undefined ? {} : { afterSeq }) }));
  });

  socket.addEventListener("message", (event: MessageEvent) => {
    // A frame that races the deadline belongs to nobody: the run has already been settled.
    if (!settle) return;
    const raw = typeof event.data === "string" ? event.data : String(event.data);
    let parsed: Record<string, unknown>;
    try {
      parsed = asRecord(JSON.parse(raw));
    } catch {
      return;
    }
    const kind = str(parsed.kind);
    if (kind === "pong") return;

    const frame: Record<string, unknown> = { type: kind || "unknown", topic: str(parsed.topic) || topic };
    if (parsed.seq !== undefined) frame.seq = parsed.seq;
    if (kind === "snapshot" || kind === "event") frame.data = parsed.data ?? null;
    if (kind === "event") frame.eventType = str(parsed.eventType);
    if (kind === "gap") {
      frame.fromSeq = parsed.fromSeq ?? null;
      frame.toSeq = parsed.toSeq ?? null;
    }
    if (kind === "ack") {
      frame.commandId = str(parsed.commandId);
      frame.ok = bool(parsed.ok);
      frame.error = str(parsed.error) || null;
      if (parsed.result !== undefined) frame.result = parsed.result;
    }

    frames.push(frame);
    if (!collect) ctx.io.line(JSON.stringify(frame));
    if (cap !== undefined && frames.length >= cap) stop("limit");
  });

  socket.addEventListener("close", () => stop("closed", "socket_closed"));
  socket.addEventListener("error", () => stop("closed", "socket_error"));

  try {
    const outcome = await settled;
    if (outcome.reason === "closed") {
      throw new CliConnectionError(`ws_closed:${topic}:${outcome.detail ?? "socket_closed"}`);
    }
    return { frames, stoppedBy: outcome.reason };
  } finally {
    clearTimeout(deadline);
    settle = null;
    try {
      socket.close();
    } catch {
      // Already closing; nothing to release.
    }
  }
}

/**
 * Streams one meta chat turn over `chat:meta` and settles when the assistant message lands.
 *
 * The socket is opened before the command is sent so the turn cannot finish while nothing
 * is listening; snapshots are skipped because they are history, not this turn.
 */
async function streamChatTurn(
  ctx: CommandContext,
  message: string,
  projectId: string | undefined,
  timeoutMs: number,
): Promise<CommandOutcome> {
  const conn = await ctx.connect();
  const machine = ctx.io.json || ctx.io.ndjson;
  const collected: unknown[] = [];
  const box: { settle: ((reason: "completed" | "timeout") => void) | null } = { settle: null };
  const settled = new Promise<"completed" | "timeout">((resolve) => {
    box.settle = resolve;
  });

  let finished = false;
  const record = (payload: Record<string, unknown>): void => {
    if (!machine) return;
    if (collected.length < MAX_COLLECTED_EVENTS) collected.push(payload);
    if (ctx.io.ndjson) ctx.io.document(payload);
  };

  const ws = await conn.client.connectWs({
    topics: ["chat:meta"],
    onMessage: (frame) => {
      if (finished) return;
      if (frame.kind === "snapshot") return;
      if (frame.kind === "event") {
        record({ type: "event", eventType: frame.eventType, seq: frame.seq, data: frame.data });
        const item = asRecord(frame.data);
        if (!machine) {
          if (frame.eventType === "chat.message") ctx.io.line(`${str(item.role) || "message"}> ${str(item.content)}`);
          else if (frame.eventType === "choice_card.created") ctx.io.line(`choice> ${str(item.title)}`);
        }
        if (frame.eventType === "chat.message" && str(item.role) === "assistant") box.settle?.("completed");
        return;
      }
      if (frame.kind === "gap") {
        record({ type: "gap", topic: frame.topic, fromSeq: frame.fromSeq, toSeq: frame.toSeq });
        return;
      }
      if (frame.kind === "ack") {
        record({ type: "ack", commandId: frame.commandId, ok: frame.ok, error: frame.error });
      }
    },
  });

  const timer = setTimeout(() => box.settle?.("timeout"), timeoutMs);
  try {
    await waitForSocketOpen(conn, ws);
    const result = asRecord(await ctx.command("chat.send", { text: message, ...(projectId ? { projectId } : {}) }));
    const reason = await settled;
    const timedOut = reason === "timeout";
    const messageId = str(result.messageId);
    if (timedOut) {
      throw new CliFailure("stream_timeout", `turn did not complete within ${timeoutMs}ms (messageId ${messageId})`);
    }
    // NDJSON callers already received every event on its own line; the trailer stays a summary.
    const data = ctx.io.ndjson
      ? { messageId, completed: true, timedOut: false, eventCount: collected.length }
      : { messageId, completed: true, timedOut: false, eventCount: collected.length, events: collected };
    return { data, human: [`messageId ${messageId}`, `completed after ${collected.length} event(s)`] };
  } finally {
    finished = true;
    clearTimeout(timer);
    ws.close();
  }
}

// --- Command table --------------------------------------------------------------------

const COMMANDS: readonly CommandSpec[] = [
  {
    path: ["health"],
    usage: "health",
    summary: "Probe the daemon and print its health projection.",
    async run(ctx) {
      const conn = await ctx.connect();
      const daemonUrl = safeUrl(conn.url);
      const health = asRecord(await conn.client.health(ctx.signal()));
      const status = asRecord(health.status);
      return {
        data: { ...health, daemonUrl },
        human: [
          `daemon    ${daemonUrl}`,
          `ok        ${bool(health.ok)}`,
          `auth      ${bool(health.authRequired) ? "required" : "open"}`,
          ...(Object.keys(status).length > 0
            ? [`running   ${num(status.runningBots)} bot(s), ${num(status.waitingReviews)} review(s)`]
            : []),
        ],
      };
    },
  },
  {
    path: ["status"],
    usage: "status",
    summary: "Daemon-wide status: projects, agents, goals, providers.",
    async run(ctx) {
      const snapshot = await fetchSnapshot(ctx);
      const status = asRecord(snapshot.status);
      const projects = asArray(snapshot.projects);
      return {
        data: snapshot,
        human: [
          `projects  ${num(status.activeProjects)} active`,
          `bots      ${num(status.runningBots)} running`,
          `reviews   ${num(status.waitingReviews)} waiting`,
          `inbox     ${asArray(status.inboxNotices).length} notice(s)`,
          "",
          ...renderTable(
            {
              headers: ["id", "name", "status"],
              rows: projects.map((entry) => {
                const project = asRecord(entry);
                return [str(project.id), str(project.name), str(project.status)];
              }),
            },
            ctx.io,
          ),
        ],
      };
    },
  },
  {
    path: ["endpoints"],
    usage: "endpoints",
    summary: "Route and command catalog (`GET /api/endpoints`).",
    async run(ctx) {
      const conn = await ctx.connect();
      const catalog = asRecord(await conn.client.getEndpoints(ctx.signal()));
      const routes = asArray(catalog.routes);
      const counts = asRecord(catalog.counts);
      return {
        data: catalog,
        human: [
          `api       ${str(catalog.apiVersion)} (openapi ${str(catalog.openapiVersion)})`,
          `routes    ${num(counts.routes)} total, ${num(counts.liveRoutes)} live`,
          `commands  ${num(counts.commands)} rpc types, ${num(counts.topics)} ws topics`,
          "",
          ...renderTable(
            {
              headers: ["method", "path", "status"],
              rows: routes.map((entry) => {
                const route = asRecord(entry);
                return [str(route.method), str(route.path), str(route.status)];
              }),
            },
            ctx.io,
          ),
        ],
      };
    },
  },
  {
    path: ["openapi"],
    usage: "openapi",
    summary: "Raw OpenAPI document (`GET /api/openapi.json`).",
    async run(ctx) {
      const conn = await ctx.connect();
      const document = asRecord(await conn.client.getOpenApi(ctx.signal()));
      const paths = Object.keys(asRecord(document.paths));
      return {
        data: document,
        human: [
          `openapi   ${str(document.openapi)}`,
          `title     ${str(asRecord(document.info).title)}`,
          `paths     ${paths.length}`,
        ],
      };
    },
  },
  {
    path: ["profile"],
    flags: [{ name: "refresh", help: "re-probe the machine instead of using the cached profile" }],
    usage: "profile [--refresh]",
    summary: "Machine profile: harnesses, providers, recommendations.",
    async run(ctx) {
      const conn = await ctx.connect();
      const response = asRecord(await conn.client.getProfile(ctx.flags.refresh === true, ctx.signal()));
      const profile = asRecord(response.profile);
      const host = asRecord(profile.host);
      const recommendations = asRecord(profile.recommendations);
      const harnessRows = renderTable(
        {
          headers: ["harness", "category", "installed"],
          rows: asArray(profile.harnesses).map((entry) => {
            const harness = asRecord(entry);
            return [str(harness.id), str(harness.category), bool(harness.installed) ? "yes" : "no"];
          }),
        },
        ctx.io,
      );
      const providerRows = renderTable(
        {
          headers: ["provider", "kind", "configured", "models"],
          rows: asArray(profile.providers).map((entry) => {
            const provider = asRecord(entry);
            return [
              str(provider.provider),
              str(provider.kind),
              bool(provider.configured) ? "yes" : "no",
              str(provider.modelCount),
            ];
          }),
        },
        ctx.io,
      );
      return {
        data: response,
        human: [
          `platform  ${str(host.platform)} ${str(host.arch)} · ${num(host.cpuCount)} cpu · ${num(host.totalRamGb)}GB`,
          `tier      ${str(recommendations.tier)} (${num(recommendations.maxConcurrentPeers)} peers, ${num(recommendations.maxSubagentsPerPeer)} subagents/bot)`,
          `firstRun  ${bool(response.firstRun)}`,
          "",
          ...harnessRows,
          "",
          ...providerRows,
        ],
      };
    },
  },
  {
    path: ["quotas"],
    flags: [{ name: "provider", value: true, hint: "name", help: "only this provider" }],
    usage: "quotas [--provider <name>]",
    summary: "Provider quota snapshots.",
    async run(ctx) {
      const conn = await ctx.connect();
      const quotas = asArray(asRecord(await conn.client.getQuotas(ctx.value("provider"), ctx.signal())).quotas);
      return {
        data: { quotas },
        human: renderTable(
          {
            headers: ["provider", "exposed", "status", "remaining", "stale"],
            rows: quotas.map((entry) => {
              const quota = asRecord(entry);
              const remaining = quota.requestsPercentRemaining ?? quota.tokensPercentRemaining;
              return [
                str(quota.provider),
                bool(quota.exposed) ? "yes" : "no",
                str(quota.statusLabel),
                typeof remaining === "number" ? `${Math.round(remaining)}%` : "-",
                bool(quota.stale) ? "yes" : "no",
              ];
            }),
          },
          ctx.io,
        ),
      };
    },
  },
  {
    path: ["traces"],
    flags: [
      { name: "project", value: true, hint: "id", help: "only this project" },
      {
        name: "boundary",
        value: true,
        values: BOUNDARY_KINDS,
        hint: "kind",
        help: `one of ${BOUNDARY_KINDS.join("|")}`,
      },
      { name: "limit", value: true, hint: "n", help: "max records (default 50)" },
    ],
    usage: "traces [--project <id>] [--boundary <kind>] [--limit <n>]",
    summary: "Boundary traces (acp, git, browser, desktop, ...).",
    async run(ctx) {
      const conn = await ctx.connect();
      const limit = parsePositiveInt(ctx.value("limit"), "limit", 50, 1_000);
      const boundary = ctx.value("boundary") as BoundaryTraceRecord["boundary"] | undefined;
      const response = asRecord(await conn.client.getTraces({ projectId: ctx.value("project"), boundary, limit }, ctx.signal()));
      const traces = asArray(response.traces);
      return {
        data: { traces },
        human: renderTable(
          {
            headers: ["boundary", "action", "status", "ms", "at"],
            rows: traces.map((entry) => {
              const trace = asRecord(entry);
              return [
                str(trace.boundary),
                str(trace.action),
                str(trace.status),
                str(trace.durationMs),
                str(trace.createdAt),
              ];
            }),
            note: `${traces.length} trace(s)`,
          },
          ctx.io,
        ),
      };
    },
  },
  {
    path: ["projects", "list"],
    usage: "projects list",
    summary: "List projects.",
    async run(ctx) {
      const snapshot = await fetchSnapshot(ctx);
      const projects = asArray(snapshot.projects);
      return {
        data: { projects },
        human: renderTable(
          {
            headers: ["id", "slug", "name", "status"],
            rows: projects.map((entry) => {
              const project = asRecord(entry);
              return [str(project.id), str(project.slug), str(project.name), str(project.status)];
            }),
          },
          ctx.io,
        ),
      };
    },
  },
  {
    path: ["projects", "create"],
    flags: [
      { name: "seed-demo", help: "seed demo artifacts (daemon default: on)" },
      { name: "slug", value: true, hint: "slug", help: "explicit slug instead of a slugified name" },
    ],
    usage: "projects create <name> [--seed-demo] [--slug <slug>]",
    summary: "Provision a project, its PM bot and a starter task.",
    async run(ctx) {
      const name = ctx.arg(0, "name");
      const payload: Record<string, unknown> = { name };
      if (ctx.flags["seed-demo"] === true) payload.seedDemoArtifacts = true;
      const slug = ctx.value("slug");
      if (slug) payload.slug = slug;
      const result = asRecord(await ctx.command("project.create", payload));
      const project = asRecord(result.project);
      const pm = asRecord(result.projectManager);
      const starter = asRecord(result.starterTask);
      return {
        data: result,
        human: [
          `project   ${str(project.id)} ${str(project.slug)}`,
          `root      ${str(project.rootPath)}`,
          `pm        ${str(pm.id)} ${str(pm.name)}`,
          `starter   ${str(starter.id)} ${str(starter.title)}`,
        ],
      };
    },
  },
  {
    path: ["projects", "archive"],
    usage: "projects archive <projectId>",
    summary: "Archive a project.",
    async run(ctx) {
      const projectId = ctx.arg(0, "projectId");
      const result = await ctx.command("project.archive", { projectId, status: "archived" });
      return { data: result, human: [`archived  ${projectId}`] };
    },
  },
  {
    path: ["chat", "send"],
    flags: [
      PROJECT_FLAG,
      { name: "stream", help: "subscribe to chat:meta and follow the turn to completion" },
    ],
    usage: "chat send <message> [--project <id>] [--stream] [--timeout <ms>]",
    summary: "Send a message to the orchestrator; --stream follows the turn.",
    async run(ctx) {
      const message = ctx.text(0);
      if (!message) throw new CliUsageError("missing_argument:<message>");
      const projectId = ctx.value("project");
      if (ctx.flags.stream === true) {
        // A stream is not a single request: without an explicit `--timeout` it keeps the long
        // turn budget instead of inheriting the per-request default.
        const timeoutMs = ctx.timeoutGiven ? ctx.timeoutMs : DEFAULT_STREAM_TIMEOUT_MS;
        return streamChatTurn(ctx, message, projectId, timeoutMs);
      }
      const result = asRecord(
        await ctx.command("chat.send", { text: message, ...(projectId ? { projectId } : {}) }),
      );
      return { data: result, human: [`sent      ${str(result.messageId)}`] };
    },
  },
  {
    path: ["idea"],
    flags: [PROJECT_FLAG],
    usage: "idea <prompt> [--project <id>]",
    summary: "Run the /idea specialist brainstorm panel.",
    async run(ctx) {
      const prompt = ctx.text(0);
      if (!prompt) throw new CliUsageError("missing_argument:<prompt>");
      const projectId = ctx.value("project");
      const result = asRecord(
        await ctx.command("idea.brainstorm", { prompt, ...(projectId ? { projectId } : {}) }),
      );
      const brainstorm = asRecord(result.brainstorm);
      const card = asRecord(result.choiceCard);
      return {
        data: result,
        human: [
          `title     ${str(brainstorm.title)}`,
          `draft     ${str(brainstorm.savedDraftPath) || "(not saved)"}`,
          `choice    ${str(card.id)}`,
          "",
          ...str(brainstorm.planMarkdown).split("\n"),
        ],
      };
    },
  },
  {
    path: ["bots", "list"],
    flags: [PROJECT_FLAG],
    usage: "bots list [--project <id>]",
    summary: "List agents, optionally scoped to one project.",
    async run(ctx) {
      const snapshot = await fetchSnapshot(ctx);
      const projectId = ctx.value("project");
      const agents = asArray(snapshot.agents).filter((entry) => {
        if (!projectId) return true;
        return str(asRecord(entry).projectId) === projectId;
      });
      return {
        data: { agents },
        human: renderTable(
          { headers: ["id", "name", "scope", "status", "model"], rows: agentRows(agents) },
          ctx.io,
        ),
      };
    },
  },
  {
    path: ["bots", "spawn"],
    flags: [
      { ...PROJECT_FLAG, required: true },
      { name: "role", value: true, hint: "label", help: "persona role, folded into the agent name" },
      {
        name: "scope",
        value: true,
        values: ["peer", "subagent"],
        hint: "scope",
        help: "peer (own worktree) or subagent (sidekick)",
      },
      { name: "provider", value: true, hint: "name", help: "explicit provider" },
      { name: "model", value: true, hint: "id", help: "explicit model" },
    ],
    usage: "bots spawn <name> --project <id> [--role <r>] [--scope peer|subagent]",
    summary: "Spawn a peer or subagent bot.",
    async run(ctx) {
      const name = ctx.arg(0, "name");
      const projectId = requireProject(ctx);
      const scope = ctx.value("scope") ?? "peer";
      const role = ctx.value("role");
      // The daemon derives a bot's persona role from its name, so the label belongs there.
      const payload: Record<string, unknown> = {
        projectId,
        name: role ? `${name} (${role})` : name,
        scope: scope === "subagent" ? "sidekick" : "peer",
      };
      const provider = ctx.value("provider");
      const model = ctx.value("model");
      if (provider) payload.provider = provider;
      if (model) payload.model = model;
      const result = asRecord(await ctx.command("bot.spawn", payload));
      const agent = asRecord(result.agent);
      return {
        data: result,
        human: [
          `agent     ${str(agent.id)} ${str(agent.name)}`,
          `scope     ${str(agent.scope)}`,
          `model     ${str(agent.provider)}/${str(agent.model)}`,
          `worktree  ${str(agent.worktreePath) || "-"}`,
        ],
      };
    },
  },
  {
    path: ["bots", "message"],
    flags: [{ ...PROJECT_FLAG, required: true }],
    usage: "bots message <agentId> <text> --project <id>",
    summary: "Send operator text to a bot.",
    async run(ctx) {
      const agentId = ctx.arg(0, "agentId");
      const text = ctx.text(1);
      if (!text) throw new CliUsageError("missing_argument:<text>");
      const result = await ctx.command("bot.message", {
        projectId: requireProject(ctx),
        agentId,
        message: text,
      });
      return { data: result, human: [`queued    ${agentId}`] };
    },
  },
  {
    path: ["bots", "pause"],
    usage: "bots pause <agentId>",
    summary: "Pause a bot.",
    async run(ctx) {
      const agentId = ctx.arg(0, "agentId");
      const result = await ctx.command("bot.pause", { agentId });
      return { data: result, human: [`paused    ${agentId}`] };
    },
  },
  {
    path: ["bots", "stop"],
    usage: "bots stop <agentId>",
    summary: "Hard-stop a bot.",
    async run(ctx) {
      const agentId = ctx.arg(0, "agentId");
      const result = await ctx.command("bot.stop", { agentId, initiatedBy: "user" });
      return { data: result, human: [`stopped   ${agentId}`] };
    },
  },
  {
    path: ["bots", "resume"],
    usage: "bots resume <agentId>",
    summary: "Resume a paused bot.",
    async run(ctx) {
      const agentId = ctx.arg(0, "agentId");
      const result = await ctx.command("bot.resume", { agentId });
      return { data: result, human: [`resumed   ${agentId}`] };
    },
  },
  {
    path: ["tasks", "list"],
    flags: [{ ...PROJECT_FLAG, required: true }],
    usage: "tasks list --project <id>",
    summary: "Read the task board for a project.",
    async run(ctx) {
      const board = await fetchBoard(ctx);
      const tasks = asArray(board.tasks);
      return {
        data: { tasks, project: board.project ?? null },
        human: renderTable(
          { headers: ["id", "status", "priority", "agent", "title"], rows: taskRows(tasks) },
          ctx.io,
        ),
      };
    },
  },
  {
    path: ["tasks", "create"],
    flags: [
      { ...PROJECT_FLAG, required: true },
      { name: "spec", value: true, hint: "md", help: "markdown spec for the task" },
      { name: "priority", value: true, hint: "1-5", help: "1 highest .. 5 lowest (default 3)" },
      { name: "depends-on", value: true, hint: "ids", help: "comma-separated task ids that must land first" },
    ],
    usage: "tasks create <title> --project <id> [--spec <md>] [--priority <1-5>] [--depends-on <ids>]",
    summary: "Create a task on the board.",
    async run(ctx) {
      const title = ctx.arg(0, "title");
      const priority = parsePositiveInt(ctx.value("priority"), "priority", 3, 5);
      const payload: Record<string, unknown> = {
        projectId: requireProject(ctx),
        title,
        specMd: ctx.value("spec") ?? "",
        priority,
      };
      const dependsOn = ctx.value("depends-on");
      if (dependsOn) {
        payload.dependsOn = dependsOn
          .split(",")
          .map((id) => id.trim())
          .filter(Boolean);
      }
      const result = asRecord(await ctx.command("task.create", payload));
      const task = asRecord(result.task);
      return {
        data: result,
        human: [`task      ${str(task.id)} [${str(task.status)}] ${str(task.title)}`],
      };
    },
  },
  {
    path: ["tasks", "dispatch"],
    flags: [
      { ...PROJECT_FLAG, required: true },
      { name: "agent", value: true, hint: "id", help: "dispatch to this bot instead of an idle peer" },
    ],
    usage: "tasks dispatch <taskId> --project <id> [--agent <id>]",
    summary: "Dispatch a task to a bot.",
    async run(ctx) {
      const taskId = ctx.arg(0, "taskId");
      const payload: Record<string, unknown> = { projectId: requireProject(ctx), taskId };
      const agentId = ctx.value("agent");
      if (agentId) payload.agentId = agentId;
      const result = await ctx.command("task.dispatch", payload);
      return { data: result, human: [`dispatched ${taskId}`] };
    },
  },
  {
    path: ["tasks", "verify"],
    flags: [{ ...PROJECT_FLAG, required: true }],
    usage: "tasks verify <taskId> --project <id>",
    summary: "Trigger independent verification for a task.",
    async run(ctx) {
      const taskId = ctx.arg(0, "taskId");
      const result = asRecord(await ctx.command("task.verify", { projectId: requireProject(ctx), taskId }));
      const report = asRecord(result.report);
      return {
        data: result,
        human: [
          `task      ${taskId}`,
          `verdict   ${str(report.verdict) || "(see --json)"}`,
          `verifier  ${str(report.verifierProvider)}/${str(report.verifierModel)}`,
        ],
      };
    },
  },
  {
    path: ["tasks", "merge"],
    flags: [
      { ...PROJECT_FLAG, required: true },
      {
        name: "strategy",
        value: true,
        values: ["squash", "merge_commit"],
        hint: "strategy",
        help: "default squash",
      },
    ],
    usage: "tasks merge <taskId> --project <id> [--strategy squash|merge_commit]",
    summary: "Merge a verified task branch.",
    async run(ctx) {
      const taskId = ctx.arg(0, "taskId");
      const strategy = (ctx.value("strategy") ?? "squash") as "squash" | "merge_commit";
      const result = await ctx.command("task.merge", { projectId: requireProject(ctx), taskId, strategy });
      return { data: result, human: [`merged    ${taskId}`] };
    },
  },
  {
    path: ["tasks", "approve-merge"],
    flags: [
      { ...PROJECT_FLAG, required: true },
      { name: "note", value: true, hint: "text", help: "note recorded with the approval" },
    ],
    usage: "tasks approve-merge <taskId> --project <id> [--note <text>]",
    summary: "PM approval for a merge under manual authority.",
    async run(ctx) {
      const taskId = ctx.arg(0, "taskId");
      const payload: Record<string, unknown> = {
        projectId: requireProject(ctx),
        taskId,
        approvedBy: "cli",
      };
      const note = ctx.value("note");
      if (note) payload.note = note;
      const result = await ctx.command("task.pm_approve_merge", payload);
      return { data: result, human: [`approved  ${taskId}`] };
    },
  },
  {
    path: ["decisions", "list"],
    flags: [
      { ...PROJECT_FLAG, required: true },
      {
        name: "status",
        value: true,
        values: ["locked", "superseded", "all"],
        hint: "status",
        help: "default locked",
      },
    ],
    usage: "decisions list --project <id> [--status locked|superseded|all]",
    summary: "List decisions from the ledger.",
    async run(ctx) {
      const conn = await ctx.connect();
      const status = (ctx.value("status") ?? "locked") as "locked" | "superseded" | "all";
      const response = asRecord(await conn.client.listDecisions(requireProject(ctx), status, ctx.signal()));
      const decisions = asArray(response.decisions);
      return {
        data: { decisions, ledgerPath: response.ledgerPath ?? null, planPath: response.planPath ?? null },
        human: renderTable(
          {
            headers: ["id", "status", "category", "title"],
            rows: decisionRows(decisions),
            ...(str(response.ledgerPath) ? { note: str(response.ledgerPath) } : {}),
          },
          ctx.io,
        ),
      };
    },
  },
  {
    path: ["decisions", "lock"],
    flags: [
      { ...PROJECT_FLAG, required: true },
      { name: "summary", value: true, required: true, hint: "text", help: "the decision as a sentence" },
      {
        name: "category",
        value: true,
        values: ["design", "architecture", "product", "security", "other"],
        hint: "category",
        help: "default: daemon default (general)",
      },
    ],
    usage: "decisions lock <title> --project <id> --summary <text> [--category <c>]",
    summary: "Lock a decision into the ledger.",
    async run(ctx) {
      const title = ctx.arg(0, "title");
      const payload: Record<string, unknown> = {
        projectId: requireProject(ctx),
        title,
        summary: ctx.req("summary"),
        sourceKind: "manual",
        createdBy: "cli",
      };
      const category = ctx.value("category");
      if (category) payload.category = category;
      const result = asRecord(await ctx.command("decision.lock", payload));
      const decision = asRecord(result.decision);
      return {
        data: result,
        human: [`locked    ${str(decision.id)} ${str(decision.title) || title}`],
      };
    },
  },
  {
    path: ["decisions", "supersede"],
    flags: [
      { ...PROJECT_FLAG, required: true },
      { name: "summary", value: true, required: true, hint: "text", help: "replacement summary" },
      { name: "title", value: true, hint: "text", help: "replacement title" },
    ],
    usage: "decisions supersede <decisionId> --project <id> --summary <text> [--title <text>]",
    summary: "Supersede a decision with a corrected one.",
    async run(ctx) {
      const decisionId = ctx.arg(0, "decisionId");
      const payload: Record<string, unknown> = {
        projectId: requireProject(ctx),
        decisionId,
        newSummary: ctx.req("summary"),
        createdBy: "cli",
      };
      const title = ctx.value("title");
      if (title) payload.newTitle = title;
      const result = asRecord(await ctx.command("decision.supersede", payload));
      const decision = asRecord(result.decision);
      return {
        data: result,
        human: [`superseded ${decisionId} -> ${str(decision.id) || "(new decision)"}`],
      };
    },
  },
  {
    path: ["choices", "list"],
    flags: [
      { ...PROJECT_FLAG, required: true },
      {
        name: "status",
        value: true,
        values: ["open", "answered", "all"],
        hint: "status",
        help: "default open",
      },
    ],
    usage: "choices list --project <id> [--status open|answered|all]",
    summary: "List choice cards awaiting or holding an answer.",
    async run(ctx) {
      const conn = await ctx.connect();
      const status = ctx.value("status") ?? "open";
      const filter = status === "all" ? undefined : (status as "open" | "answered");
      const response = asRecord(await conn.client.listChoiceCards(requireProject(ctx), filter, ctx.signal()));
      const cards = asArray(response.cards);
      return {
        data: { cards },
        human: renderTable(
          {
            headers: ["id", "status", "category", "title"],
            rows: cards.map((entry) => {
              const card = asRecord(entry);
              return [str(card.id), str(card.status), str(card.category), str(card.title)];
            }),
          },
          ctx.io,
        ),
      };
    },
  },
  {
    path: ["choices", "respond"],
    flags: [
      { name: "select", value: true, required: true, hint: "ids", help: "comma-separated option ids" },
      { name: "reply", value: true, hint: "text", help: "free-text reply stored with the answer" },
    ],
    usage: "choices respond <cardId> --select <id1,id2> [--reply <text>]",
    summary: "Answer a choice card.",
    async run(ctx) {
      const cardId = ctx.arg(0, "cardId");
      const selectedOptionIds = ctx
        .req("select")
        .split(",")
        .map((id) => id.trim())
        .filter(Boolean);
      if (selectedOptionIds.length === 0) throw new CliUsageError("invalid_value:--select:no option ids");
      const payload: Record<string, unknown> = { cardId, selectedOptionIds };
      const reply = ctx.value("reply");
      if (reply) payload.customReply = reply;
      const result = asRecord(await ctx.command("choice_card.respond", payload));
      const card = asRecord(result.card);
      return {
        data: result,
        human: [`answered  ${cardId} [${str(card.status) || "answered"}] ${selectedOptionIds.join(",")}`],
      };
    },
  },
  {
    path: ["checkpoints", "list"],
    flags: [PROJECT_FLAG, { name: "agent", value: true, hint: "id", help: "only this bot's checkpoints" }],
    usage: "checkpoints list --project <id> [--agent <id>]",
    summary: "List turn checkpoints.",
    async run(ctx) {
      const conn = await ctx.connect();
      const checkpoints = asArray(
        asRecord(await conn.client.listCheckpoints(requireProject(ctx), ctx.value("agent"), ctx.signal())).checkpoints,
      );
      return {
        data: { checkpoints },
        human: renderTable(
          {
            headers: ["id", "agent", "turn", "ref", "created"],
            rows: checkpoints.map((entry) => {
              const checkpoint = asRecord(entry);
              return [
                str(checkpoint.id),
                str(checkpoint.agentId),
                str(checkpoint.turnNum),
                str(checkpoint.refName),
                str(checkpoint.createdAt),
              ];
            }),
          },
          ctx.io,
        ),
      };
    },
  },
  {
    path: ["checkpoints", "rollback"],
    flags: [{ ...PROJECT_FLAG, required: true }],
    usage: "checkpoints rollback <checkpointId> --project <id>",
    summary: "Roll a worktree back to a checkpoint.",
    async run(ctx) {
      const checkpointId = ctx.arg(0, "checkpointId");
      const result = await ctx.command("checkpoint.rollback", {
        projectId: requireProject(ctx),
        checkpointId,
      });
      return { data: result, human: [`rolled back ${checkpointId}`] };
    },
  },
  {
    path: ["diff"],
    flags: [PROJECT_FLAG, { name: "agent", value: true, hint: "id", help: "that bot's worktree instead of the project repo" }],
    usage: "diff --project <id> [--agent <id>]",
    summary: "Working-tree diff for a project or bot worktree.",
    async run(ctx) {
      const conn = await ctx.connect();
      const diff = asRecord(await conn.client.getDiff(requireProject(ctx), ctx.value("agent"), ctx.signal()));
      const files = asArray(diff.files);
      return {
        data: diff,
        human: renderTable(
          {
            headers: ["status", "path", "+", "-"],
            rows: files.map((entry) => {
              const file = asRecord(entry);
              return [str(file.status), str(file.path), str(file.added), str(file.removed)];
            }),
            note: `${str(diff.branch)} · ${num(diff.filesChanged)} file(s) · +${num(diff.insertions)} -${num(diff.deletions)}`,
          },
          ctx.io,
        ),
      };
    },
  },
  {
    path: ["files", "list"],
    flags: [PROJECT_FLAG, { name: "agent", value: true, hint: "id", help: "that bot's worktree" }],
    usage: "files list --project <id> [--agent <id>]",
    summary: "List repo files.",
    async run(ctx) {
      const conn = await ctx.connect();
      const files = asArray(asRecord(await conn.client.listFiles(requireProject(ctx), ctx.value("agent"), ctx.signal())).files);
      return {
        data: { files },
        human: renderTable(
          {
            headers: ["path", "ext", "bytes"],
            rows: files.map((entry) => {
              const file = asRecord(entry);
              return [str(file.relativePath), str(file.ext), str(file.sizeBytes)];
            }),
          },
          ctx.io,
        ),
      };
    },
  },
  {
    path: ["files", "read"],
    flags: [PROJECT_FLAG, { name: "agent", value: true, hint: "id", help: "that bot's worktree" }],
    usage: "files read <path> --project <id> [--agent <id>]",
    summary: "Read one repo file through the daemon boundary.",
    async run(ctx) {
      const path = ctx.arg(0, "path");
      const conn = await ctx.connect();
      const file = asRecord(await conn.client.readFile(requireProject(ctx), path, ctx.value("agent"), ctx.signal()));
      const content = str(file.content);
      if (bool(file.truncated)) ctx.io.note(`note: content truncated (${num(file.sizeBytes)} bytes on disk)`);
      return { data: file, human: content.length > 0 ? content.split("\n") : ["(empty)"] };
    },
  },
  {
    path: ["secrets", "list"],
    usage: "secrets list",
    summary: "List secret keys and where each resolves from.",
    async run(ctx) {
      const conn = await ctx.connect();
      const keys = asArray(asRecord(await conn.client.listSecrets(ctx.signal())).keys);
      return {
        data: { keys },
        human: renderTable(
          {
            headers: ["key", "present", "source"],
            rows: keys.map((entry) => {
              const key = asRecord(entry);
              return [str(key.key), bool(key.present) ? "yes" : "no", str(key.source)];
            }),
          },
          ctx.io,
        ),
      };
    },
  },
  {
    path: ["secrets", "set"],
    flags: [
      { name: "value-file", value: true, hint: "path", help: "read the secret from a file (keeps it out of argv)" },
      { name: "stdin", help: "read the secret from stdin (keeps it out of argv and shell history)" },
    ],
    redactUnknownFlags: true,
    usage: "secrets set <key> [<value> | --value-file <path> | --stdin]",
    summary: "Write a secret to the daemon secrets file; prefer --value-file or --stdin.",
    async run(ctx) {
      const key = ctx.arg(0, "key");
      // Resolved before connecting: a bad source must fail as usage (2), never after a request.
      const value = readSecretInput(ctx);
      const conn = await ctx.connect();
      const result = asRecord(await conn.client.setSecret(key, value, ctx.signal()));
      return { data: result, human: [`set       ${key} (present=${bool(result.present)})`] };
    },
  },
  {
    path: ["secrets", "delete"],
    usage: "secrets delete <key>",
    summary: "Remove a secret.",
    async run(ctx) {
      const key = ctx.arg(0, "key");
      const conn = await ctx.connect();
      const result = asRecord(await conn.client.deleteSecret(key, ctx.signal()));
      return { data: result, human: [`deleted   ${key} (removed=${bool(result.removed)})`] };
    },
  },
  {
    path: ["secrets", "test"],
    usage: "secrets test <provider>",
    summary: "Test a provider credential.",
    async run(ctx) {
      const provider = ctx.arg(0, "provider");
      const conn = await ctx.connect();
      const result = asRecord(await conn.client.testSecret(provider, ctx.signal()));
      return {
        data: result,
        human: [`${bool(result.ok) ? "ok" : "failed"}      ${provider} ${str(result.detail)}`],
      };
    },
  },
  {
    path: ["variants", "slots"],
    usage: "variants slots",
    summary: "List the four variant preview slots.",
    async run(ctx) {
      const conn = await ctx.connect();
      const slots = asArray(asRecord(await conn.client.getVariantSlots(ctx.signal())).slots);
      return {
        data: { slots },
        human: renderTable(
          {
            headers: ["slot", "configured", "url"],
            rows: slots.map((entry) => {
              const slot = asRecord(entry);
              const configured = slot.configured === undefined ? Boolean(slot.url) : bool(slot.configured);
              return [str(slot.slot), configured ? "yes" : "no", str(slot.url) || "-"];
            }),
          },
          ctx.io,
        ),
      };
    },
  },
  {
    path: ["variants", "set-slot"],
    usage: "variants set-slot <1-4> <url>",
    summary: "Point a variant slot at a loopback preview URL.",
    async run(ctx) {
      const slot = ctx.arg(0, "slot");
      const url = ctx.arg(1, "url");
      validateSlot(slot);
      const conn = await ctx.connect();
      const result = asRecord(await conn.client.setVariantSlot(slot, url, ctx.signal()));
      return { data: result, human: [`slot ${slot}  ${str(asRecord(result.slot).url) || url}`] };
    },
  },
  {
    path: ["variants", "clear-slot"],
    usage: "variants clear-slot <1-4>",
    summary: "Clear a variant slot.",
    async run(ctx) {
      const slot = ctx.arg(0, "slot");
      validateSlot(slot);
      const conn = await ctx.connect();
      const payload = await deleteVariantSlot(conn, slot, ctx.signal());
      return { data: payload, human: [`cleared   slot ${slot} (removed=${bool(payload.removed)})`] };
    },
  },
  {
    path: ["watch"],
    flags: [
      { name: "after-seq", value: true, hint: "n", help: "replay events with seq > n instead of taking a snapshot" },
      { name: "limit", value: true, hint: "n", help: `stop after n frames (max ${MAX_WATCH_FRAMES})` },
    ],
    usage: "watch <topic> [--after-seq <n>] [--limit <n>] [--timeout <ms>] [--json|--ndjson]",
    summary: "Stream one WS topic as NDJSON until --limit or --timeout, then exit 0.",
    async run(ctx) {
      const topic = ctx.arg(0, "topic");
      if (!SUBSCRIPTION_TOPIC_PATTERN.test(topic)) {
        throw new CliUsageError(`invalid_value:<topic>:one of ${WATCH_TOPICS.join(" | ")}`);
      }
      const afterSeq = parseNonNegativeInt(ctx.value("after-seq"), "after-seq", Number.MAX_SAFE_INTEGER);
      const limit = parseOptionalInt(ctx.value("limit"), "limit", MAX_WATCH_FRAMES);
      const result = await watchTopic(ctx, topic as SubscriptionTopic, afterSeq, limit);
      const count = result.frames.length;
      // NDJSON callers already hold every frame; this trailer names why the stream stopped.
      ctx.io.note(`watch ${topic}: ${count} frame(s), stopped by ${result.stoppedBy}`);
      if (ctx.io.json) {
        // `--json` is the collecting mode: one array, printed verbatim, so `jq '.[].seq'` works.
        return { data: result.frames, raw: true, human: [] };
      }
      return { data: { topic, count, stoppedBy: result.stoppedBy }, human: [] };
    },
  },
  {
    path: ["config", "get"],
    usage: "config get",
    summary: "Daemon hub config (`GET /api/config`).",
    async run(ctx) {
      const conn = await ctx.connect();
      const response = asRecord(await conn.client.getConfig(ctx.signal()));
      const config = asRecord(response.config);
      const providers = Object.entries(asRecord(config.providers)).map(([name, entry]) => {
        const provider = asRecord(entry);
        return [name, str(provider.runtime), str(Object.keys(asRecord(provider.models)).length)];
      });
      return {
        data: response,
        human: [
          ...kvLines(asRecord(config.hub)),
          `routing     ${str(asRecord(config.routing).policy)}`,
          "",
          ...renderTable({ headers: ["provider", "runtime", "models"], rows: providers }, ctx.io),
        ],
      };
    },
  },
  {
    path: ["merge-authority", "get"],
    flags: [{ ...PROJECT_FLAG, required: true }],
    usage: "merge-authority get --project <id>",
    summary: "Merge authority policy for a project.",
    async run(ctx) {
      const conn = await ctx.connect();
      const response = asRecord(await conn.client.getMergeAuthority(requireProject(ctx), ctx.signal()));
      return { data: response, human: kvLines(asRecord(response.policy)) };
    },
  },
  {
    path: ["memory", "list"],
    flags: [
      PROJECT_FLAG,
      { name: "scope", value: true, hint: "namespace", help: "memory namespace (user, global, project, ...)" },
      { name: "query", value: true, hint: "text", help: "filter on fact text" },
      { name: "limit", value: true, hint: "n", help: "max facts (default 50)" },
    ],
    usage: "memory list [--project <id>] [--scope <namespace>] [--query <text>] [--limit <n>]",
    summary: "List memory facts.",
    async run(ctx) {
      const conn = await ctx.connect();
      const limit = parsePositiveInt(ctx.value("limit"), "limit", 50, 1_000);
      const response = asRecord(
        await conn.client.getMemoryFacts(
          {
            projectId: ctx.value("project"),
            namespace: ctx.value("scope"),
            query: ctx.value("query"),
            limit,
          },
          ctx.signal(),
        ),
      );
      const facts = asArray(response.facts);
      return {
        data: { facts, total: num(response.total) },
        human: renderTable(
          {
            headers: ["id", "scope", "entity", "kind", "fact"],
            rows: facts.map((entry) => {
              const fact = asRecord(entry);
              return [
                str(fact.id),
                str(fact.namespace),
                str(fact.entity),
                str(fact.kind),
                str(fact.factText),
              ];
            }),
            note: `${num(response.total)} fact(s)`,
          },
          ctx.io,
        ),
      };
    },
  },
  {
    path: ["artifacts", "versions"],
    flags: [{ ...PROJECT_FLAG, required: true }],
    usage: "artifacts versions <path> --project <id>",
    summary: "Version history of one artifact.",
    async run(ctx) {
      const path = ctx.arg(0, "path");
      const conn = await ctx.connect();
      const response = asRecord(await conn.client.getArtifactVersions(requireProject(ctx), path, ctx.signal()));
      const versions = asArray(response.versions);
      return {
        data: { relativePath: str(response.relativePath) || path, versions },
        human: renderTable(
          {
            headers: ["version", "seq", "bytes", "sha256", "label", "created"],
            rows: versions.map((entry) => {
              const version = asRecord(entry);
              return [
                str(version.versionId),
                str(version.seq),
                str(version.bytes),
                str(version.sha256).slice(0, 12),
                str(version.label),
                str(version.createdAt),
              ];
            }),
          },
          ctx.io,
        ),
      };
    },
  },
  {
    path: ["artifacts", "put"],
    flags: [
      { ...PROJECT_FLAG, required: true },
      { name: "content", value: true, hint: "text", help: "inline UTF-8 content" },
      { name: "file", value: true, hint: "path", help: "read the content from a local file" },
    ],
    usage: "artifacts put <path> --project <id>",
    summary: "Write an artifact from --content or --file, creating a version.",
    async run(ctx) {
      const path = ctx.arg(0, "path");
      const inline = ctx.value("content");
      const file = ctx.value("file");
      if (inline !== undefined && file !== undefined) {
        throw new CliUsageError("conflicting_content_sources:--content|--file");
      }
      let content: string;
      if (file !== undefined) {
        try {
          content = readFileSync(file, "utf8");
        } catch {
          throw new CliUsageError(`unreadable_content_file:${file}`);
        }
      } else if (inline !== undefined) {
        content = inline;
      } else {
        throw new CliUsageError("missing_artifact_content:--content|--file");
      }
      const conn = await ctx.connect();
      const response = asRecord(
        await conn.client.putArtifact(requireProject(ctx), { path, content, encoding: "utf8" }, ctx.signal()),
      );
      const version = asRecord(response.version);
      return {
        data: response,
        human: [
          `wrote     ${str(response.relativePath) || path} (${num(response.sizeBytes)} bytes)`,
          `version   ${str(version.versionId)} seq ${str(version.seq)}`,
        ],
      };
    },
  },
  {
    path: ["browser", "list"],
    usage: "browser list",
    summary: "List browser capture sessions.",
    async run(ctx) {
      const conn = await ctx.connect();
      const sessions = asArray(asRecord(await conn.client.listBrowserSessions(ctx.signal())).sessions);
      return {
        data: { sessions },
        human: renderTable(
          {
            headers: ["id", "status", "fps", "focused", "url"],
            rows: sessions.map((entry) => {
              const session = asRecord(entry);
              return [
                str(session.id),
                str(session.status),
                str(session.fps),
                bool(session.focused) ? "yes" : "no",
                str(session.url),
              ];
            }),
          },
          ctx.io,
        ),
      };
    },
  },
  {
    path: ["browser", "create"],
    flags: [
      { name: "url", value: true, required: true, hint: "url", help: "loopback page to capture" },
      PROJECT_FLAG,
      { name: "label", value: true, hint: "text", help: "display label" },
      { name: "fps", value: true, hint: "n", help: "capture frame rate (daemon default 2)" },
    ],
    usage: "browser create --url <url> [--project <id>] [--label <text>] [--fps <n>]",
    summary: "Open a browser capture session.",
    async run(ctx) {
      const conn = await ctx.connect();
      const projectId = ctx.value("project");
      const label = ctx.value("label");
      const fps = parseOptionalInt(ctx.value("fps"), "fps", 60);
      const response = asRecord(
        await conn.client.createBrowserSession(
          {
            url: ctx.req("url"),
            ...(projectId ? { projectId } : {}),
            ...(label ? { label } : {}),
            ...(fps === undefined ? {} : { fps }),
          },
          ctx.signal(),
        ),
      );
      const session = asRecord(response.session);
      return { data: response, human: [`session   ${str(session.id)} ${str(session.status)} ${str(session.url)}`] };
    },
  },
  {
    path: ["browser", "probe"],
    usage: "browser probe <sessionId>",
    summary: "Probe a session's page without capturing a frame.",
    async run(ctx) {
      const id = ctx.arg(0, "sessionId");
      const conn = await ctx.connect();
      const response = asRecord(await conn.client.probeBrowserSession(id, ctx.signal()));
      return { data: response, human: browserFrameLines(asRecord(response.session)) };
    },
  },
  {
    path: ["browser", "capture"],
    usage: "browser capture <sessionId>",
    summary: "Capture one frame from a session.",
    async run(ctx) {
      const id = ctx.arg(0, "sessionId");
      const conn = await ctx.connect();
      const response = asRecord(await conn.client.captureBrowserSession(id, ctx.signal()));
      return { data: response, human: browserFrameLines(asRecord(response.session)) };
    },
  },
  {
    path: ["browser", "delete"],
    usage: "browser delete <sessionId>",
    summary: "Close a browser capture session.",
    async run(ctx) {
      const id = ctx.arg(0, "sessionId");
      const conn = await ctx.connect();
      const response = asRecord(await conn.client.deleteBrowserSession(id, ctx.signal()));
      return { data: response, human: [`deleted   ${id} (deleted=${bool(response.deleted)})`] };
    },
  },
  {
    path: ["terminal", "list"],
    flags: [{ ...PROJECT_FLAG, required: true }],
    usage: "terminal list --project <id>",
    summary: "List PTY sessions for a project.",
    async run(ctx) {
      const conn = await ctx.connect();
      const sessions = asArray(
        asRecord(await conn.client.listTerminalSessions(requireProject(ctx), ctx.signal())).sessions,
      );
      return {
        data: { sessions },
        human: renderTable(
          {
            headers: ["id", "status", "pid", "cols", "rows", "seq", "shell"],
            rows: sessions.map((entry) => {
              const session = asRecord(entry);
              return [
                str(session.id),
                str(session.status),
                str(session.pid) || "-",
                str(session.cols),
                str(session.rows),
                str(session.seq),
                str(session.shell),
              ];
            }),
          },
          ctx.io,
        ),
      };
    },
  },
  {
    path: ["terminal", "create"],
    flags: [
      { ...PROJECT_FLAG, required: true },
      { name: "cwd", value: true, hint: "relpath", help: "working directory relative to the repo root" },
      { name: "cols", value: true, hint: "n", help: "terminal width (default 80)" },
      { name: "rows", value: true, hint: "n", help: "terminal height (default 24)" },
    ],
    usage: "terminal create --project <id> [--cwd <relpath>] [--cols <n>] [--rows <n>]",
    summary: "Open a PTY session inside a project.",
    async run(ctx) {
      const conn = await ctx.connect();
      const cwdRel = ctx.value("cwd");
      const cols = parseOptionalInt(ctx.value("cols"), "cols", 1_000);
      const rows = parseOptionalInt(ctx.value("rows"), "rows", 1_000);
      const response = asRecord(
        await conn.client.createTerminalSession(
          {
            projectId: requireProject(ctx),
            ...(cwdRel ? { cwdRel } : {}),
            ...(cols === undefined ? {} : { cols }),
            ...(rows === undefined ? {} : { rows }),
          },
          ctx.signal(),
        ),
      );
      const session = asRecord(response.session);
      return {
        data: response,
        human: [`session   ${str(session.id)} ${str(session.status)} pid ${str(session.pid) || "-"} ${str(session.cwd)}`],
      };
    },
  },
  {
    path: ["terminal", "write"],
    flags: [{ ...PROJECT_FLAG, required: true }],
    usage: "terminal write <sessionId> <data> --project <id>",
    summary: "Send keystrokes to a PTY session (`--` ends flag parsing).",
    async run(ctx) {
      const id = ctx.arg(0, "sessionId");
      const data = ctx.text(1);
      if (!data) throw new CliUsageError("missing_argument:<data>");
      const projectId = ctx.req("project");
      const conn = await ctx.connect();
      const response = asRecord(
        await conn.client.writeTerminal(id, data, projectId, ctx.signal()),
      );
      const session = asRecord(response.session);
      return { data: response, human: [`wrote     ${id} (seq ${str(session.seq)})`] };
    },
  },
  {
    path: ["terminal", "resize"],
    flags: [
      { ...PROJECT_FLAG, required: true },
      { name: "cols", value: true, required: true, hint: "n", help: "terminal width" },
      { name: "rows", value: true, required: true, hint: "n", help: "terminal height" },
    ],
    usage: "terminal resize <sessionId> --project <id> --cols <n> --rows <n>",
    summary: "Resize a PTY session.",
    async run(ctx) {
      const id = ctx.arg(0, "sessionId");
      const projectId = ctx.req("project");
      const conn = await ctx.connect();
      const cols = parsePositiveInt(ctx.req("cols"), "cols", 80, 1_000);
      const rows = parsePositiveInt(ctx.req("rows"), "rows", 24, 1_000);
      const response = asRecord(
        await conn.client.resizeTerminal(id, cols, rows, projectId, ctx.signal()),
      );
      return { data: response, human: [`resized   ${id} to ${cols}x${rows}`] };
    },
  },
  {
    path: ["terminal", "delete"],
    flags: [{ ...PROJECT_FLAG, required: true }],
    usage: "terminal delete <sessionId> --project <id>",
    summary: "Close a PTY session.",
    async run(ctx) {
      const id = ctx.arg(0, "sessionId");
      const projectId = ctx.req("project");
      const conn = await ctx.connect();
      const response = asRecord(
        await conn.client.deleteTerminalSession(id, projectId, ctx.signal()),
      );
      return { data: response, human: [`closed    ${id} (closed=${bool(response.closed)})`] };
    },
  },
  {
    path: ["desktop", "status"],
    usage: "desktop status",
    summary: "Desktop-use status: consent, backend, isolation, audit log.",
    async run(ctx) {
      const conn = await ctx.connect();
      const status = asRecord(await conn.client.getDesktopStatus(ctx.signal()));
      const consent = asRecord(status.consent);
      const agentDesktop = asRecord(status.agentDesktop);
      const isolation = asRecord(status.isolation);
      return {
        data: status,
        human: [
          `consent    ${bool(consent.enabled) ? "enabled" : "disabled"}${str(consent.reason) ? ` (${str(consent.reason)})` : ""}`,
          `platform   ${str(status.platform)} · ${str(status.accessibilityBackend)}`,
          `adapter    ${bool(agentDesktop.installed) ? "installed" : "missing"} ${str(agentDesktop.binaryPath)}`,
          `isolation  ${str(isolation.mode)} (vm ${bool(isolation.vmRequired) ? "required" : "not required"})`,
          `audit      ${asArray(status.auditLog).length} entr(ies)`,
        ],
      };
    },
  },
  {
    path: ["desktop", "consent"],
    flags: [{ name: "reason", value: true, hint: "text", help: "why consent was granted or revoked" }],
    usage: "desktop consent <on|off> [--reason <text>]",
    summary: "Grant or revoke desktop-use consent.",
    async run(ctx) {
      const state = ctx.arg(0, "state");
      if (state !== "on" && state !== "off") throw new CliUsageError("invalid_value:<state>:on|off");
      const conn = await ctx.connect();
      const response = asRecord(
        await conn.client.setDesktopConsent(state === "on", ctx.value("reason"), ctx.signal()),
      );
      const consent = asRecord(response.consent);
      return {
        data: response,
        human: [`consent    ${bool(consent.enabled) ? "enabled" : "disabled"}`],
      };
    },
  },
  {
    path: ["desktop", "snapshot"],
    flags: [{ name: "app", value: true, hint: "name", help: "target app instead of the focused window" }],
    usage: "desktop snapshot [--app <name>]",
    summary: "Accessibility snapshot of the desktop.",
    async run(ctx) {
      const conn = await ctx.connect();
      const response = asRecord(await conn.client.getDesktopSnapshot(ctx.value("app"), ctx.signal()));
      const snapshot = asRecord(response.snapshot);
      const refs = asArray(snapshot.actionableRefs);
      return {
        data: response,
        human: [
          `mode       ${str(snapshot.mode)} on ${str(snapshot.platform)}`,
          `captured   ${str(snapshot.capturedAt)} (budget ${num(snapshot.fpsBudget)} fps)`,
          `refs       ${refs.length} actionable`,
          `note       ${str(snapshot.note)}`,
        ],
      };
    },
  },
  {
    path: ["desktop", "action"],
    flags: [
      {
        name: "action",
        value: true,
        required: true,
        values: DESKTOP_ACTIONS,
        hint: "kind",
        help: `one of ${DESKTOP_ACTIONS.join("|")}`,
      },
      { name: "ref", value: true, hint: "ref", help: "element ref from `desktop snapshot`" },
      { name: "text", value: true, hint: "text", help: "text to type" },
      { name: "key", value: true, hint: "key", help: "key to press" },
      { name: "app", value: true, hint: "name", help: "target app" },
    ],
    usage: "desktop action --action <kind> [--ref <ref>] [--text <text>] [--key <key>] [--app <name>]",
    summary: "Run one desktop action (snapshot, list_windows, click, type, press).",
    async run(ctx) {
      const conn = await ctx.connect();
      const ref = ctx.value("ref");
      const text = ctx.value("text");
      const key = ctx.value("key");
      const targetApp = ctx.value("app");
      const response = asRecord(
        await conn.client.runDesktopAction(
          {
            action: ctx.req("action") as DesktopActionKind,
            ...(ref ? { ref } : {}),
            ...(text ? { text } : {}),
            ...(key ? { key } : {}),
            ...(targetApp ? { targetApp } : {}),
          },
          ctx.signal(),
        ),
      );
      return {
        data: response,
        human: [
          `${bool(response.ok) ? "ok" : "failed"}      ${str(response.action)} at ${str(response.executedAt)}`,
          str(response.output),
        ],
      };
    },
  },
  {
    path: ["templates", "list"],
    usage: "templates list",
    summary: "Team templates registered with the daemon.",
    async run(ctx) {
      const conn = await ctx.connect();
      const templates = asArray(asRecord(await conn.client.getTeamTemplates(ctx.signal())).templates);
      return {
        data: { templates },
        human: renderTable(
          {
            headers: ["id", "name", "roles", "builtin"],
            rows: templates.map((entry) => {
              const template = asRecord(entry);
              return [
                str(template.id),
                str(template.name),
                str(asArray(template.roles).length || asArray(template.members).length),
                bool(template.builtin) ? "yes" : "no",
              ];
            }),
          },
          ctx.io,
        ),
      };
    },
  },
  {
    path: ["self-reviews", "list"],
    flags: [{ ...PROJECT_FLAG, required: true }],
    usage: "self-reviews list --project <id>",
    summary: "Bot self-review records for a project.",
    async run(ctx) {
      const conn = await ctx.connect();
      const reviews = asArray(asRecord(await conn.client.listSelfReviews(requireProject(ctx), ctx.signal())).reviews);
      return {
        data: { reviews },
        human: renderTable(
          {
            headers: ["id", "agent", "status", "verdict", "created"],
            rows: reviews.map((entry) => {
              const review = asRecord(entry);
              return [
                str(review.id),
                str(review.agentId),
                str(review.status),
                str(review.verdict) || "-",
                str(review.createdAt),
              ];
            }),
          },
          ctx.io,
        ),
      };
    },
  },
  {
    path: ["cmd"],
    usage: "cmd <commandType> [jsonPayload]",
    summary: "Raw RPC pass-through to any RpcCommand type; payload may be JSON or @file.json.",
    async run(ctx) {
      const commandType = ctx.arg(0, "commandType");
      const raw = ctx.positional.slice(1).join(" ").trim();
      const payload = parseCommandPayload(raw);
      const candidate: Record<string, unknown> = { ...payload, type: commandType, commandId: newId("cmd") };
      const parsed = RpcCommandSchema.safeParse(candidate);
      if (!parsed.success) {
        const detail = parsed.error.issues
          .slice(0, 3)
          .map((issue) => `${issue.path.join(".") || "payload"}: ${issue.message}`)
          .join("; ");
        throw new CliUsageError(`invalid_command_payload:${commandType}: ${detail}`);
      }
      const result = asRecord(await ctx.command(commandType, parsed.data as unknown as Record<string, unknown>));
      return { data: result, human: kvLines(result) };
    },
  },
];

// --- Help -----------------------------------------------------------------------------

/**
 * The structured form of a flag, in `--help --json` and the root `--json` document.
 *
 * `takesValue` is spelled out because an agent must not infer it from the help prose, and
 * `values` is present only for a closed set, so an agent can enumerate legal inputs.
 */
interface FlagHelpJson {
  name: string;
  takesValue: boolean;
  required: boolean;
  values?: string[];
  help: string;
}

interface GlobalFlagSpec {
  name: string;
  /** Placeholder for the value, absent for a boolean flag. */
  hint?: string;
  values?: readonly string[];
  help: string;
}

/** Global flags, in help order. `--daemon` and `--daemon-url` are the same setting. */
const GLOBAL_FLAGS: readonly GlobalFlagSpec[] = [
  { name: "json", help: "one JSON document on stdout, never ANSI" },
  { name: "ndjson", help: "one JSON object per line, never ANSI" },
  { name: "quiet", help: "suppress informational stderr" },
  { name: "no-color", help: "disable ANSI colour" },
  { name: "daemon", hint: "url", help: "daemon origin (default http://127.0.0.1:4310)" },
  { name: "daemon-url", hint: "url", help: "alias of --daemon" },
  { name: "token", hint: "token", help: "token (else BOT_FACTORY_TOKEN, else system/.daemon-token)" },
  { name: "timeout", hint: "ms", help: `per-request deadline (default ${DEFAULT_REQUEST_TIMEOUT_MS})` },
  { name: "no-auto-start", help: "never spawn a local daemon" },
  { name: "theme", hint: "id", values: THEME_IDS, help: THEME_IDS.join("|") },
  { name: "help", help: "help for this command" },
  { name: "version", help: "version" },
];

function globalFlagLines(): string[] {
  const lines = ["Global flags (accepted before or after the command):"];
  const shapes = GLOBAL_FLAGS.map((flag) => (flag.hint ? `--${flag.name} <${flag.hint}>` : `--${flag.name}`));
  const width = Math.max(...shapes.map((shape) => shape.length), 1);
  GLOBAL_FLAGS.forEach((flag, index) => {
    lines.push(`  ${(shapes[index] ?? "").padEnd(width)}  ${flag.help}`);
  });
  lines.push(
    "  -h, --help           help for this command (alias of --help)",
    "",
    "Exit codes: 0 ok, 1 domain/API error, 2 usage error, 3 daemon connection/auth error.",
  );
  return lines;
}

function globalFlagsJson(): FlagHelpJson[] {
  return GLOBAL_FLAGS.map((flag) => ({
    name: flag.name,
    takesValue: flag.hint !== undefined,
    required: false,
    ...(flag.values ? { values: [...flag.values] } : {}),
    help: flag.help,
  }));
}

function commandFlagsJson(command: CommandSpec): FlagHelpJson[] {
  return (command.flags ?? []).map((flag) => ({
    name: flag.name,
    takesValue: flag.value === true,
    required: flag.required === true,
    ...(flag.values ? { values: [...flag.values] } : {}),
    help: flag.help,
  }));
}

/** The `--help --json` payload: everything an agent needs to build a call without prose. */
function commandHelpDocument(command: CommandSpec): Record<string, unknown> {
  return {
    ok: true,
    usage: `bf ${command.usage}`,
    summary: command.summary,
    flags: commandFlagsJson(command),
    globalFlags: globalFlagsJson(),
    exitCodes: EXIT_CODES,
  };
}

function rootHelp(): string[] {
  const lines = [`bot-factory agent CLI ${CLI_VERSION}`, "", "Usage: bf <command> [args] [flags]", "", "Commands:"];
  const heads = COMMANDS.map((command) => command.usage.split(" [")[0] ?? command.usage);
  const width = Math.max(...heads.map((head) => head.length), 1);
  COMMANDS.forEach((command, index) => {
    lines.push(`  ${(heads[index] ?? "").padEnd(width)}  ${command.summary}`);
  });
  lines.push("", ...globalFlagLines());
  return lines;
}

function commandHelp(command: CommandSpec): string[] {
  const lines = [`bf ${command.usage}`, "", command.summary];
  if (command.flags && command.flags.length > 0) {
    lines.push("", "Flags:");
    for (const flag of command.flags) {
      const shape = flag.value ? `--${flag.name} <${flag.hint ?? "value"}>` : `--${flag.name}`;
      const suffix = flag.required ? " (required)" : "";
      lines.push(`  ${shape.padEnd(28)} ${flag.help}${suffix}`);
    }
  }
  lines.push("", ...globalFlagLines());
  return lines;
}

function groupHelp(prefix: string[]): string[] {
  const members = COMMANDS.filter((command) => prefix.every((part, index) => command.path[index] === part));
  const lines = [`bf ${prefix.join(" ")} <subcommand>`, "", "Subcommands:"];
  const width = Math.max(...members.map((command) => command.path.join(" ").length), 1);
  for (const command of members) {
    lines.push(`  ${command.path.join(" ").padEnd(width)}  ${command.summary}`);
  }
  lines.push("", ...globalFlagLines());
  return lines;
}

function matchCommand(tokens: string[]): { command: CommandSpec; remaining: string[] } | null {
  let best: CommandSpec | null = null;
  for (const command of COMMANDS) {
    if (command.path.length > tokens.length) continue;
    if (!command.path.every((part, index) => tokens[index] === part)) continue;
    if (!best || command.path.length > best.path.length) best = command;
  }
  if (!best) return null;
  return { command: best, remaining: tokens.slice(best.path.length) };
}

// --- Entry point ----------------------------------------------------------------------

/** Maps any thrown value onto the CLI's three failure classes. */
function classifyError(error: unknown): { exit: ExitCode; code: string; message: string } {
  if (error instanceof CliUsageError) return { exit: 2, code: "usage", message: error.message };
  if (error instanceof CliConnectionError) return { exit: 3, code: "daemon_unreachable", message: error.message };
  if (error instanceof CliFailure) return { exit: 1, code: error.code, message: error.message };
  if (error instanceof BotFactoryApiError) {
    const authFailure = error.status === 401 || error.status === 403;
    return {
      exit: authFailure ? 3 : 1,
      code: authFailure ? "unauthorized" : error.code,
      message: error.message,
    };
  }
  // `AbortSignal.timeout` rejects with a DOMException named after the abort: a deadline miss is
  // a transport verdict, never a silent success or a domain error.
  if (error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError")) {
    return { exit: 3, code: "timeout", message: "request exceeded --timeout" };
  }
  const message = error instanceof Error ? error.message : String(error);
  if (/fetch failed|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|socket hang up|network|Unable to connect/i.test(message)) {
    return { exit: 3, code: "daemon_unreachable", message };
  }
  return { exit: 1, code: "error", message };
}

function wrapSuccess(data: unknown): Record<string, unknown> {
  if (data && typeof data === "object" && !Array.isArray(data)) {
    const record = data as Record<string, unknown>;
    return record.ok === undefined ? { ok: true, ...record } : record;
  }
  return { ok: true, data };
}

/**
 * Runs one CLI invocation.
 *
 * Returns the process exit code instead of setting `process.exitCode`, so a bin wrapper and
 * the tests can assert the same value.
 */
export async function runAgentCli(argv: string[], io: Partial<CliIo> = {}): Promise<ExitCode> {
  const parsed = parseGlobalArgs(argv);
  const out = createOutput(parsed.options, {
    stdout: io.stdout ?? process.stdout,
    stderr: io.stderr ?? process.stderr,
  });

  if (parsed.errors.length > 0) {
    const message = parsed.errors.join("; ");
    if (out.json || out.ndjson) out.document({ ok: false, code: "usage", error: message });
    else {
      out.error(`error: ${message}`);
      out.error("hint: bf --help");
    }
    return 2;
  }

  if (parsed.version) {
    // `--json` promises a parseable document for every invocation, `--version` included.
    if (out.json || out.ndjson) out.document({ ok: true, version: CLI_VERSION });
    else out.line(`bot-factory ${CLI_VERSION}`);
    return 0;
  }

  const listedCommands = (): string[] => COMMANDS.map((command) => command.path.join(" "));

  if (parsed.rest.length === 0) {
    if (out.json || out.ndjson) {
      out.document({
        ok: true,
        version: CLI_VERSION,
        commands: listedCommands(),
        flags: globalFlagsJson(),
        exitCodes: EXIT_CODES,
      });
    } else printHuman(rootHelp(), out);
    return 0;
  }

  const matched = matchCommand(parsed.rest);
  if (!matched) {
    const commandWord = parsed.rest[0] ?? "";
    const isGroup = COMMANDS.some((command) => command.path[0] === commandWord);
    if (parsed.help || isGroup) {
      const members = COMMANDS.filter((command) => command.path[0] === commandWord).map((command) =>
        command.path.join(" "),
      );
      if (out.json || out.ndjson) {
        out.document({
          ok: true,
          usage: `bf ${commandWord} <subcommand>`,
          commands: members,
          flags: globalFlagsJson(),
          exitCodes: EXIT_CODES,
        });
      } else printHuman(groupHelp([commandWord]), out);
      return 0;
    }
    const message = `unknown_command:${parsed.rest.slice(0, 2).join(" ")}`;
    if (out.json || out.ndjson) out.document({ ok: false, code: "usage", error: message });
    else {
      out.error(`error: ${message}`);
      printHuman(rootHelp(), out);
    }
    return 2;
  }

  const { command, remaining } = matched;
  if (parsed.help) {
    if (out.json || out.ndjson) out.document(commandHelpDocument(command));
    else printHuman(commandHelp(command), out);
    return 0;
  }

  const parsedArgs = parseCommandArgs(remaining, command.flags ?? [], command.redactUnknownFlags === true);

  let cachedConnection: Promise<DaemonConnection> | null = null;
  const connect = (): Promise<DaemonConnection> => {
    cachedConnection ??= (async () => {
      const connection = await resolveDaemonConnection({
        ...(parsed.options.daemonUrl ? { daemonUrl: parsed.options.daemonUrl } : {}),
        ...(parsed.options.token ? { token: parsed.options.token } : {}),
        autoStart: parsed.options.autoStart,
      });
      try {
        await connection.client.health(AbortSignal.timeout(parsed.timeoutMs));
      } catch (error) {
        // A 401/403 is an auth verdict, not a reachability one. Passing it through unchanged
        // lets `classifyError` report `unauthorized` (exit 3) instead of `daemon_unreachable`.
        if (error instanceof BotFactoryApiError && (error.status === 401 || error.status === 403)) {
          throw error;
        }
        throw new CliConnectionError(`no healthy daemon at ${safeUrl(connection.url)}`);
      }
      return connection;
    })();
    return cachedConnection;
  };

  const ctx: CommandContext = {
    values: parsedArgs.values,
    flags: parsedArgs.flags,
    positional: parsedArgs.positional,
    io: out,
    options: parsed.options,
    timeoutMs: parsed.timeoutMs,
    timeoutGiven: parsed.timeoutGiven,
    connect,
    signal() {
      return AbortSignal.timeout(parsed.timeoutMs);
    },
    async command(type, payload) {
      const connection = await connect();
      const response = await connection.client.executeCommand(
        {
          ...payload,
          type,
        } as unknown as RpcCommandInput,
        AbortSignal.timeout(parsed.timeoutMs),
      );
      return response.result;
    },
    value(name) {
      return parsedArgs.values[name];
    },
    req(name) {
      const value = parsedArgs.values[name];
      if (!value) throw new CliUsageError(`missing_required:--${name}`);
      return value;
    },
    arg(index, label) {
      const value = parsedArgs.positional[index];
      if (!value) throw new CliUsageError(`missing_argument:<${label}>`);
      return value;
    },
    text(index) {
      return parsedArgs.positional
        .slice(index)
        .join(" ")
        .trim();
    },
  };

  try {
    if (parsedArgs.errors.length > 0) throw new CliUsageError(parsedArgs.errors.join("; "));
    const outcome = await command.run(ctx);
    if (out.json || out.ndjson) out.document(outcome.raw === true ? outcome.data : wrapSuccess(outcome.data));
    else printHuman(outcome.human, out);
    return 0;
  } catch (error) {
    const classified = classifyError(error);
    if (out.json || out.ndjson) {
      out.document({ ok: false, code: classified.code, error: classified.message });
    } else {
      out.error(`error: ${classified.message}`);
      if (classified.exit === 2) out.error(`hint: bf ${command.usage}`);
    }
    return classified.exit;
  }
}
