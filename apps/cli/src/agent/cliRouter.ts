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
 */

import { readFileSync } from "node:fs";
import {
  BotFactoryApiError,
  RpcCommandSchema,
  newId,
  type BoundaryTraceRecord,
  type RpcCommandInput,
  type SubscriptionTopic,
} from "@bot-factory/shared";
import { type DaemonConnection, resolveDaemonConnection } from "../daemon/connection";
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
const MAX_STREAM_TIMEOUT_MS = 3_600_000;
/** Events retained in `--json --stream`; NDJSON stream length is unbounded. */
const MAX_COLLECTED_EVENTS = 500;
/** Budget for a WS topic snapshot (board reads travel over the socket; there is no HTTP route). */
const TOPIC_SNAPSHOT_TIMEOUT_MS = 8_000;
/** Budget for the socket to reach `open` before a command is sent. */
const WS_OPEN_TIMEOUT_MS = 4_000;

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
      io.stdout.write(`${text}\n`);
    },
    document(payload) {
      const indent = json && !ndjson ? 2 : 0;
      io.stdout.write(`${JSON.stringify(payload, null, indent)}\n`);
    },
    note(text) {
      if (options.quiet) return;
      io.stderr.write(`${text}\n`);
    },
    error(text) {
      io.stderr.write(`${text}\n`);
    },
    style(text, kind) {
      if (!color) return text;
      if (kind === "header") return `${ANSI_BOLD}${accent}${text}${ANSI_RESET}`;
      if (kind === "dim") return `${ANSI_DIM}${text}${ANSI_RESET}`;
      return `${accent}${text}${ANSI_RESET}`;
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
}

const GLOBAL_VALUE_FLAGS = new Set(["daemon", "token", "theme"]);
const GLOBAL_BOOL_FLAGS = new Set(["json", "ndjson", "quiet", "no-color", "no-auto-start"]);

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
      if (name === "daemon") options.daemonUrl = trimmed;
      else if (name === "token") options.token = trimmed;
      else {
        if (!THEME_IDS.includes(trimmed as ThemeId)) {
          // The value is not echoed: a token-shaped argument must never land in a log.
          errors.push(`invalid_theme:${THEME_IDS.join("|")}`);
          continue;
        }
        options.theme = trimmed as ThemeId;
      }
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

  if (options.daemonUrl) {
    try {
      const parsed = new URL(options.daemonUrl);
      if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new Error("scheme");
    } catch {
      // The value may embed credentials in userinfo, so the message names the flag only.
      errors.push("invalid_daemon_url:--daemon");
    }
  }

  return { options, rest, help, version, errors };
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
  connect(): Promise<DaemonConnection>;
  command(type: string, payload: Record<string, unknown>): Promise<unknown>;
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
}

interface CommandSpec {
  path: readonly string[];
  usage: string;
  summary: string;
  flags?: readonly FlagSpec[];
  run(ctx: CommandContext): Promise<CommandOutcome>;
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
      errors.push(`unknown_flag:--${name}`);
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
 */
async function readTopicSnapshot(conn: DaemonConnection, topic: SubscriptionTopic): Promise<unknown> {
  const box: { resolve: ((value: unknown) => void) | null } = { resolve: null };
  const settled = new Promise<unknown>((resolve) => {
    box.resolve = resolve;
  });

  const ws = await conn.client.connectWs({
    topics: [topic],
    onMessage: (message) => {
      if (message.kind === "snapshot") box.resolve?.(message.data);
    },
  });

  const timer = setTimeout(() => box.resolve?.(null), TOPIC_SNAPSHOT_TIMEOUT_MS);
  try {
    const data = await settled;
    if (data === null || data === undefined) throw new CliConnectionError(`topic_snapshot_timeout:${topic}`);
    return data;
  } finally {
    clearTimeout(timer);
    ws.close();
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
  throw new CliConnectionError(`ws_not_open:${conn.url}`);
}

// --- Shared command helpers -----------------------------------------------------------

function requireProject(ctx: CommandContext): string {
  return ctx.req("project");
}

async function fetchSnapshot(ctx: CommandContext): Promise<Record<string, unknown>> {
  const conn = await ctx.connect();
  return asRecord(await conn.client.getSnapshot());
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
      const health = asRecord(await conn.client.health());
      const status = asRecord(health.status);
      return {
        data: { ...health, daemonUrl: conn.url },
        human: [
          `daemon    ${conn.url}`,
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
      const catalog = asRecord(await conn.client.getEndpoints());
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
      const document = asRecord(await conn.client.getOpenApi());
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
      const response = asRecord(await conn.client.getProfile(ctx.flags.refresh === true));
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
      const quotas = asArray(asRecord(await conn.client.getQuotas(ctx.value("provider"))).quotas);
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
      const response = asRecord(await conn.client.getTraces({ projectId: ctx.value("project"), boundary, limit }));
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
      { name: "timeout", value: true, hint: "ms", help: "stream deadline (default 120000)" },
    ],
    usage: "chat send <message> [--project <id>] [--stream] [--timeout <ms>]",
    summary: "Send a message to the orchestrator; --stream follows the turn.",
    async run(ctx) {
      const message = ctx.text(0);
      if (!message) throw new CliUsageError("missing_argument:<message>");
      const projectId = ctx.value("project");
      if (ctx.flags.stream === true) {
        const timeoutMs = parsePositiveInt(
          ctx.value("timeout"),
          "timeout",
          DEFAULT_STREAM_TIMEOUT_MS,
          MAX_STREAM_TIMEOUT_MS,
        );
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
      const response = asRecord(await conn.client.listDecisions(requireProject(ctx), status));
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
      const response = asRecord(await conn.client.listChoiceCards(requireProject(ctx), filter));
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
        asRecord(await conn.client.listCheckpoints(requireProject(ctx), ctx.value("agent"))).checkpoints,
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
      const diff = asRecord(await conn.client.getDiff(requireProject(ctx), ctx.value("agent")));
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
      const files = asArray(asRecord(await conn.client.listFiles(requireProject(ctx), ctx.value("agent"))).files);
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
      const file = asRecord(await conn.client.readFile(requireProject(ctx), path, ctx.value("agent")));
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
      const keys = asArray(asRecord(await conn.client.listSecrets()).keys);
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
    usage: "secrets set <key> <value>",
    summary: "Write a secret to the daemon secrets file.",
    async run(ctx) {
      const key = ctx.arg(0, "key");
      const value = ctx.arg(1, "value");
      const conn = await ctx.connect();
      const result = asRecord(await conn.client.setSecret(key, value));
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
      const result = asRecord(await conn.client.deleteSecret(key));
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
      const result = asRecord(await conn.client.testSecret(provider));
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
      const slots = asArray(asRecord(await conn.client.getVariantSlots()).slots);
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
      const result = asRecord(await conn.client.setVariantSlot(slot, url));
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
      // `BotFactoryClient` has no slot delete; the daemon route is DELETE /api/browser/variants/slots/{slot}.
      const response = await fetch(`${conn.url}/api/browser/variants/slots/${encodeURIComponent(slot)}`, {
        method: "DELETE",
        headers: conn.token ? { authorization: `Bearer ${conn.token}`, "x-bf-token": conn.token } : {},
      });
      const payload = asRecord(await response.json().catch(() => ({})));
      if (!response.ok) {
        throw new CliFailure(
          str(payload.error) || `http_${response.status}`,
          `clear-slot failed (${response.status})`,
        );
      }
      return { data: payload, human: [`cleared   slot ${slot} (removed=${bool(payload.removed)})`] };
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

function globalFlagLines(): string[] {
  return [
    "Global flags (accepted before or after the command):",
    "  --json               one JSON document on stdout, never ANSI",
    "  --ndjson             one JSON object per line, never ANSI",
    "  --quiet              suppress informational stderr",
    "  --no-color           disable ANSI colour",
    "  --daemon <url>       daemon origin (default http://127.0.0.1:4310)",
    "  --token <token>      token (else BOT_FACTORY_TOKEN, else system/.daemon-token)",
    "  --no-auto-start      never spawn a local daemon",
    `  --theme <id>         ${THEME_IDS.join("|")}`,
    "  -h, --help           help for this command",
    "  -v, --version        version",
    "",
    "Exit codes: 0 ok, 1 domain/API error, 2 usage error, 3 daemon connection/auth error.",
  ];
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
    if (out.json || out.ndjson) out.document({ ok: true, version: CLI_VERSION, commands: listedCommands() });
    else printHuman(rootHelp(), out);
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
      if (out.json || out.ndjson) out.document({ ok: true, commands: members });
      else printHuman(groupHelp([commandWord]), out);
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
    if (out.json || out.ndjson) out.document({ ok: true, usage: `bf ${command.usage}`, summary: command.summary });
    else printHuman(commandHelp(command), out);
    return 0;
  }

  const parsedArgs = parseCommandArgs(remaining, command.flags ?? []);

  let cachedConnection: Promise<DaemonConnection> | null = null;
  const connect = (): Promise<DaemonConnection> => {
    cachedConnection ??= (async () => {
      const connection = await resolveDaemonConnection({
        ...(parsed.options.daemonUrl ? { daemonUrl: parsed.options.daemonUrl } : {}),
        ...(parsed.options.token ? { token: parsed.options.token } : {}),
        autoStart: parsed.options.autoStart,
      });
      try {
        await connection.client.health();
      } catch {
        throw new CliConnectionError(`no healthy daemon at ${connection.url}`);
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
    connect,
    async command(type, payload) {
      const connection = await connect();
      const response = await connection.client.executeCommand({
        ...payload,
        type,
      } as unknown as RpcCommandInput);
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
    if (out.json || out.ndjson) out.document(wrapSuccess(outcome.data));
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
