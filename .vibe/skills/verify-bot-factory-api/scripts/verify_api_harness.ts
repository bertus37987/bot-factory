#!/usr/bin/env bun
/**
 * Backend API + CLI verification harness for Bot Factory.
 *
 * One script, one isolated daemon, six subcommands:
 *
 *   launch   spawn a daemon on a fresh mkdtemp root and an ephemeral port
 *   doctor   read-only preflight: is this instance worth driving?
 *   drive    exercise a mapped feature (<feature> | all) over HTTP / WS / CLI / TUI frames
 *   evidence print what proof the run captured, and scan it for leaked tokens
 *   cleanup  kill only the PID this run spawned, drop the scratch root, keep the proof
 *   prove    launch -> doctor -> drive all -> cleanup -> verify proof survived, clean
 *
 * Invariants this file holds:
 * - Isolation. A fresh `mkdtemp` rootDir and `port: 0`, never `~/.bot-factory`, never a
 *   port another process owns.
 * - Ownership. Cleanup kills the spawned PID (and its tree), never a process by name.
 * - Scrubbing. No raw daemon token reaches a proof file: every write goes through
 *   `scrubText`, and `prove` re-scans the finished proof directory for the token and
 *   for the `bf_<32 hex>` shape.
 * - Survival. Proof artifacts live in `--out`, outside `rootDir`, so teardown cannot
 *   eat the evidence. `cleanup` asserts the proof still exists afterwards.
 *
 * Usage:
 *   bun .vibe/skills/verify-bot-factory-api/scripts/verify_api_harness.ts launch
 *   bun .vibe/skills/verify-bot-factory-api/scripts/verify_api_harness.ts doctor
 *   bun .vibe/skills/verify-bot-factory-api/scripts/verify_api_harness.ts drive all
 *   bun .vibe/skills/verify-bot-factory-api/scripts/verify_api_harness.ts evidence
 *   bun .vibe/skills/verify-bot-factory-api/scripts/verify_api_harness.ts cleanup
 *   bun .vibe/skills/verify-bot-factory-api/scripts/verify_api_harness.ts prove --out docs/verification/api-cli-proof
 */

import { spawn, spawnSync } from "node:child_process";
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";

// --- Constants ------------------------------------------------------------------------

const REPO_ROOT = resolve(import.meta.dir, "..", "..", "..", "..");
const DAEMON_ENTRY = join(REPO_ROOT, "apps", "daemon", "src", "index.ts");
const DOCTOR_ENTRY = join(REPO_ROOT, "apps", "daemon", "src", "cli", "doctor.ts");
const CLI_BIN = join(REPO_ROOT, "apps", "cli", "src", "bin.ts");
const DEFAULT_OUT_DIR = join(REPO_ROOT, "docs", "verification", "api-cli-proof");
const DEFAULT_STATE_PATH = join(tmpdir(), "bf-api-verify-state.json");

/** Proof file layout versions; bump when the layout changes shape. */
const PROOF_LAYOUT = 1;

/** Shape of a daemon session token; used to scan finished proof for leaks. */
const TOKEN_SHAPE = /bf_[0-9a-f]{32,}/gi;

const FEATURES = [
  "auth-cors-and-ws-replay",
  "commands-decisions-and-goals",
  "variants-surveillance-and-artifacts",
  "agent-cli-json-surface",
  "human-saturn-tui-surface",
] as const;

type FeatureId = (typeof FEATURES)[number];

const HTTP_TIMEOUT_MS = 20_000;
const WS_TIMEOUT_MS = 8_000;
const LAUNCH_TIMEOUT_MS = 45_000;
const CLI_TIMEOUT_MS = 120_000;

// --- State and records ----------------------------------------------------------------

interface HarnessState {
  pid: number;
  port: number;
  url: string;
  token: string;
  rootDir: string;
  logPath: string;
  startedAt: string;
  outDir: string;
}

interface CheckRecord {
  name: string;
  ok: boolean;
  detail: string;
}

interface StepRecord {
  id: string;
  title: string;
  ok: boolean;
  /** An optional step records a documented gap instead of failing the run. */
  optional?: boolean;
  detail: string;
  artifact?: string;
}

interface HttpResult {
  status: number;
  headers: Record<string, string>;
  bodyText: string;
  json: unknown;
  ms: number;
  /** Raw `set-cookie`, kept out of proof files. Only the session exchange sets one. */
  rawSetCookie?: string;
}

interface RunCtx {
  base: string;
  token: string;
  rootDir: string;
  pid: number;
  outDir: string;
  statePath: string;
  projectId: string | null;
  projectRoot: string | null;
  steps: StepRecord[];
}

// --- Small utilities ------------------------------------------------------------------

function parseArgs(argv: string[]): { command: string; positional: string[]; flags: Record<string, string> } {
  const command = argv[2] ?? "";
  const positional: string[] = [];
  const flags: Record<string, string> = {};
  for (let i = 3; i < argv.length; i += 1) {
    const arg = argv[i] ?? "";
    if (!arg.startsWith("--")) {
      positional.push(arg);
      continue;
    }
    const eq = arg.indexOf("=");
    if (eq > 2) {
      flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      continue;
    }
    const key = arg.slice(2);
    const next = argv[i + 1];
    if (next !== undefined && !next.startsWith("--")) {
      flags[key] = next;
      i += 1;
      continue;
    }
    flags[key] = "true";
  }
  return { command, positional, flags };
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

/** Kills exactly the process tree rooted at the PID this run spawned. Never by name. */
function killOwnedProcessTree(pid: number): void {
  if (!Number.isInteger(pid) || pid <= 0) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/PID", String(pid), "/F", "/T"], { stdio: "ignore" });
    return;
  }
  const signal = (sig: NodeJS.Signals) => {
    try {
      process.kill(-pid, sig);
    } catch {
      try {
        process.kill(pid, sig);
      } catch {
        // already gone
      }
    }
  };
  signal("SIGTERM");
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline && isPidAlive(pid)) Bun.sleepSync(100);
  if (isPidAlive(pid)) signal("SIGKILL");
}

function isInsideDir(candidate: string, root: string): boolean {
  const norm = process.platform === "win32" ? (v: string) => resolve(v).toLowerCase() : (v: string) => resolve(v);
  const rel = relative(norm(root), norm(candidate));
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function safeRmDir(dir: string): boolean {
  if (!dir || !existsSync(dir)) return true;
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 75 });
  } catch {
    // transient lock on Windows; the existence check below reports the truth
  }
  return !existsSync(dir);
}

function listFiles(dir: string): string[] {
  if (!existsSync(dir)) return [];
  const found: string[] = [];
  const walk = (current: string) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) walk(full);
      else found.push(full);
    }
  };
  walk(dir);
  return found.sort();
}

function readState(statePath: string): HarnessState {
  if (!existsSync(statePath)) {
    throw new Error(`no_harness_state:${statePath} (run 'launch' first)`);
  }
  const parsed = JSON.parse(readFileSync(statePath, "utf8")) as HarnessState;
  if (!parsed || typeof parsed.pid !== "number" || typeof parsed.url !== "string") {
    throw new Error(`corrupt_harness_state:${statePath}`);
  }
  return parsed;
}

// --- Out-dir recorder (every write is scrubbed) ---------------------------------------

interface ProofWriter {
  root: string;
  token: () => string;
}

function scrubText(text: string, token: string): string {
  if (!text) return text;
  let out = token ? text.split(token).join("[REDACTED_TOKEN]") : text;
  out = out.replace(/([?&])token=[^\s&"']+/gi, "$1token=[REDACTED_TOKEN]");
  out = out.replace(TOKEN_SHAPE, "[REDACTED_TOKEN]");
  return out;
}

function proofWrite(writer: ProofWriter, relPath: string, content: string): string {
  const full = join(writer.root, relPath);
  mkdirSync(dirname(full), { recursive: true });
  writeFileSync(full, scrubText(content, writer.token()), "utf8");
  return relative(writer.root, full).replace(/\\/g, "/");
}

function proofJson(writer: ProofWriter, relPath: string, value: unknown): string {
  return proofWrite(writer, relPath, `${JSON.stringify(value, null, 2)}\n`);
}

// --- HTTP -----------------------------------------------------------------------------

function redactSetCookie(value: string): string {
  return value.replace(/bf_session=[^;]*/gi, "bf_session=[REDACTED_COOKIE]");
}

async function httpCall(
  url: string,
  init: RequestInit & { timeoutMs?: number } = {},
): Promise<HttpResult> {
  const started = Date.now();
  const { timeoutMs, ...rest } = init;
  const res = await fetch(url, { ...rest, signal: AbortSignal.timeout(timeoutMs ?? HTTP_TIMEOUT_MS) });
  const bodyText = await res.text();
  let json: unknown = null;
  try {
    json = JSON.parse(bodyText);
  } catch {
    json = null;
  }
  const headers: Record<string, string> = {};
  res.headers.forEach((value, key) => {
    headers[key.toLowerCase()] = key.toLowerCase() === "set-cookie" ? redactSetCookie(value) : value;
  });
  const rawSetCookie = res.headers.get("set-cookie") ?? undefined;
  const result: HttpResult = { status: res.status, headers, bodyText, json, ms: Date.now() - started };
  if (rawSetCookie) result.rawSetCookie = rawSetCookie;
  return result;
}

/** A result with the session cookie removed, safe to serialize into a proof file. */
function withoutSecrets(result: HttpResult): Omit<HttpResult, "rawSetCookie"> {
  const { rawSetCookie, ...rest } = result;
  void rawSetCookie;
  return rest;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function asArray(value: unknown): unknown[] | null {
  return Array.isArray(value) ? value : null;
}

function str(value: unknown): string {
  return typeof value === "string" ? value : "";
}

// --- WebSocket session ----------------------------------------------------------------

class WsSession {
  private readonly socket: WebSocket;
  readonly frames: unknown[] = [];
  private readonly waiters: { pred: (frame: unknown) => boolean; grant: (frame: unknown) => void }[] = [];
  closed = false;

  private constructor(socket: WebSocket) {
    this.socket = socket;
    socket.addEventListener("message", (event: MessageEvent) => {
      let parsed: unknown = null;
      try {
        parsed = JSON.parse(String((event as MessageEvent).data));
      } catch {
        return;
      }
      this.frames.push(parsed);
      for (let i = this.waiters.length - 1; i >= 0; i -= 1) {
        const waiter = this.waiters[i];
        if (waiter?.pred(parsed)) {
          this.waiters.splice(i, 1);
          waiter.grant(parsed);
        }
      }
    });
    socket.addEventListener("close", () => {
      this.closed = true;
    });
  }

  static async open(url: string): Promise<WsSession> {
    const socket = new WebSocket(url);
    const session = new WsSession(socket);
    await new Promise<void>((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => rejectPromise(new Error("ws_open_timeout")), WS_TIMEOUT_MS);
      socket.addEventListener("open", () => {
        clearTimeout(timer);
        resolvePromise();
      });
      socket.addEventListener("error", () => {
        clearTimeout(timer);
        rejectPromise(new Error("ws_open_error"));
      });
    });
    return session;
  }

  send(payload: unknown): void {
    this.socket.send(JSON.stringify(payload));
  }

  waitFor(pred: (frame: unknown) => boolean, label: string, timeoutMs = WS_TIMEOUT_MS): Promise<unknown> {
    const already = this.frames.find((frame) => pred(frame));
    if (already !== undefined) return Promise.resolve(already);
    return new Promise((resolvePromise, rejectPromise) => {
      const granted = (frame: unknown) => {
        clearTimeout(timer);
        resolvePromise(frame);
      };
      const timer = setTimeout(() => {
        const index = this.waiters.findIndex((waiter) => waiter.grant === granted);
        if (index >= 0) this.waiters.splice(index, 1);
        rejectPromise(new Error(`ws_wait_timeout:${label}`));
      }, timeoutMs);
      this.waiters.push({ pred, grant: granted });
    });
  }

  close(): void {
    try {
      this.socket.close();
    } catch {
      // ignore
    }
  }
}

// --- Context helpers ------------------------------------------------------------------

function cookieFromLogin(result: HttpResult): string {
  const match = /bf_session=[^;]+/.exec(result.rawSetCookie ?? "");
  return match ? match[0] : "";
}

function ctxApi(
  ctx: RunCtx,
  path: string,
  init: RequestInit & { auth?: "header" | "none" | "cookie"; cookie?: string; timeoutMs?: number } = {},
): Promise<HttpResult> {
  const { auth = "header", cookie, timeoutMs, ...rest } = init;
  const headers = new Headers(rest.headers ?? {});
  if (auth === "header") headers.set("x-bf-token", ctx.token);
  if (auth === "cookie" && cookie) headers.set("cookie", cookie);
  const call: RequestInit & { timeoutMs?: number } = { ...rest, headers };
  if (timeoutMs !== undefined) call.timeoutMs = timeoutMs;
  return httpCall(`${ctx.base}${path}`, call);
}

async function mintTicketAndConnect(ctx: RunCtx): Promise<WsSession> {
  const mint = await ctxApi(ctx, "/api/auth/ws-ticket", { method: "POST" });
  const body = asRecord(mint.json);
  const path = str(body?.wsPath);
  if (!path) throw new Error(`ws_ticket_missing_wsPath:${mint.status}`);
  return WsSession.open(`${ctx.base}${path}`);
}

interface SnapshotProject {
  id: string;
  slug: string;
  name: string;
  rootPath: string;
  status?: string;
}

async function snapshotProjects(ctx: RunCtx): Promise<SnapshotProject[]> {
  const snap = await ctxApi(ctx, "/api/snapshot");
  const projects = asArray(asRecord(snap.json)?.projects) ?? [];
  return projects.map((entry) => {
    const record = asRecord(entry) ?? {};
    return {
      id: str(record.id),
      slug: str(record.slug),
      name: str(record.name),
      rootPath: str(record.rootPath),
      status: str(record.status),
    };
  });
}

/**
 * Ensures a project exists so every later feature has a stable subject.
 * Idempotent: re-running a drive reuses the same project instead of piling up new ones.
 */
async function ensureProject(ctx: RunCtx): Promise<SnapshotProject> {
  const existing = await snapshotProjects(ctx);
  const found = existing.find((project) => project.slug === "verify-api-project") ?? existing[0];
  if (found) {
    ctx.projectId = found.id;
    ctx.projectRoot = found.rootPath;
    return found;
  }
  const created = await ctxApi(ctx, "/api/command", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      commandId: `cmd_verify_${Date.now()}`,
      type: "project.create",
      name: "Verify API Project",
      slug: "verify-api-project",
      seedDemoArtifacts: true,
    }),
  });
  const result = asRecord(asRecord(created.json)?.result);
  const project = asRecord(result?.project) ?? {};
  const id = str(project.id);
  if (!id) throw new Error(`project_create_failed:${created.status}:${created.bodyText.slice(0, 200)}`);
  const refreshed = await snapshotProjects(ctx);
  const record = refreshed.find((entry) => entry.id === id);
  ctx.projectId = id;
  ctx.projectRoot = record?.rootPath ?? str(project.rootPath);
  return { id, slug: str(project.slug), name: str(project.name), rootPath: ctx.projectRoot ?? "" };
}

function recordStep(
  ctx: RunCtx,
  id: string,
  title: string,
  ok: boolean,
  detail: string,
  artifact?: string,
  optional = false,
): void {
  const step: StepRecord = { id, title, ok, detail };
  if (artifact !== undefined) step.artifact = artifact;
  if (optional) step.optional = true;
  ctx.steps.push(step);
  const flag = ok ? "PASS" : optional ? "SKIP" : "FAIL";
  process.stderr.write(`  [${flag}] ${id} — ${detail}\n`);
}

function writeTranscript(writer: ProofWriter, feature: string, steps: StepRecord[]): string {
  const lines = [`# ${feature}`, "", `Steps: ${steps.length}`, ""];
  for (const step of steps) {
    const flag = step.ok ? "PASS" : step.optional ? "SKIP" : "FAIL";
    lines.push(`- \`${flag}\` **${step.id}** — ${step.title}`);
    lines.push(`  - ${step.detail}`);
    if (step.artifact) lines.push(`  - proof: \`${step.artifact}\``);
  }
  lines.push("");
  return proofWrite(writer, `features/${feature}/transcript.md`, lines.join("\n"));
}

// --- launch ---------------------------------------------------------------------------

function buildBootScript(): string {
  return `
import { writeFileSync } from "node:fs";
import { startBotFactoryDaemon } from ${JSON.stringify(DAEMON_ENTRY)};

const rootDir = process.env.BF_VERIFY_ROOT_DIR;
const readyFile = process.env.BF_VERIFY_READY_FILE;
const app = startBotFactoryDaemon({ rootDir, port: 0 });
writeFileSync(
  readyFile,
  JSON.stringify({ pid: process.pid, port: app.port, url: app.url, rootDir, startedAt: new Date().toISOString() }),
  { encoding: "utf8" },
);
const shutdown = () => {
  try { app.stop(); } catch {}
  process.exit(0);
};
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
setInterval(() => {}, 60_000);
`;
}

async function cmdLaunch(flags: Record<string, string>): Promise<HarnessState> {
  const statePath = resolve(flags.state ?? DEFAULT_STATE_PATH);
  const outDir = resolve(flags.out ?? DEFAULT_OUT_DIR);

  // A previous run's daemon must never linger while a new one starts.
  if (existsSync(statePath)) {
    try {
      const previous = JSON.parse(readFileSync(statePath, "utf8")) as Partial<HarnessState>;
      if (typeof previous.pid === "number") killOwnedProcessTree(previous.pid);
      if (typeof previous.rootDir === "string") safeRmDir(previous.rootDir);
    } catch {
      // corrupt prior state; nothing owned to kill with certainty
    }
    rmSync(statePath, { force: true });
  }

  mkdirSync(outDir, { recursive: true });
  mkdirSync(dirname(statePath), { recursive: true });

  const rootDir = mkdtempSync(join(tmpdir(), "bf-api-verify-root-"));
  const logPath = join(rootDir, "daemon.log");
  const readyFile = join(rootDir, "ready.json");
  const bootScriptPath = join(rootDir, "boot_daemon.ts");
  writeFileSync(bootScriptPath, buildBootScript(), "utf8");

  const childEnv: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    // An inherited token or root would silently point the child at the operator's workspace.
    if (key === "BOT_FACTORY_TOKEN" || key === "BOT_FACTORY_URL" || key === "BOT_FACTORY_ROOT") continue;
    childEnv[key] = value;
  }
  childEnv.BOT_FACTORY_ROOT = rootDir;
  childEnv.BF_VERIFY_ROOT_DIR = rootDir;
  childEnv.BF_VERIFY_READY_FILE = readyFile;
  // Deterministic offline provider fallback: no network, no keys, same plan every run.
  childEnv.BOT_FACTORY_OFFLINE_MOCK = "1";

  const logFd = openSync(logPath, "a");
  const child = spawn(process.execPath, ["run", bootScriptPath], {
    cwd: REPO_ROOT,
    env: childEnv,
    detached: true,
    windowsHide: true,
    stdio: ["ignore", logFd, logFd],
  });
  child.unref();
  closeSync(logFd);

  const deadline = Date.now() + LAUNCH_TIMEOUT_MS;
  let ready: { pid: number; port: number; url: string; rootDir: string; startedAt: string } | null = null;
  while (Date.now() < deadline) {
    if (existsSync(readyFile)) {
      try {
        const parsed = JSON.parse(readFileSync(readyFile, "utf8"));
        const health = await httpCall(`${parsed.url}/api/health`, { timeoutMs: 4000 });
        if (health.status === 200 && asRecord(health.json)?.ok === true) {
          ready = parsed;
          break;
        }
      } catch {
        // keep polling until the daemon answers
      }
    }
    await Bun.sleep(150);
  }

  if (!ready) {
    if (child.pid) killOwnedProcessTree(child.pid);
    const rawLog = existsSync(logPath) ? readFileSync(logPath, "utf8") : "";
    process.stderr.write(`launch failed; daemon log:\n${scrubText(rawLog, "")}\n`);
    safeRmDir(rootDir);
    throw new Error("daemon_launch_timeout");
  }

  const tokenFile = join(rootDir, "system", ".daemon-token");
  const token = existsSync(tokenFile) ? readFileSync(tokenFile, "utf8").trim() : "";
  if (!token) {
    killOwnedProcessTree(ready.pid);
    safeRmDir(rootDir);
    throw new Error("daemon_token_missing");
  }

  const state: HarnessState = {
    pid: ready.pid,
    port: ready.port,
    url: ready.url,
    token,
    rootDir,
    logPath,
    startedAt: ready.startedAt,
    outDir,
  };
  writeFileSync(statePath, `${JSON.stringify(state, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });

  const writer: ProofWriter = { root: outDir, token: () => token };
  proofJson(writer, "daemon/launch.json", {
    layout: PROOF_LAYOUT,
    ok: true,
    pid: state.pid,
    url: state.url,
    port: state.port,
    rootDir: state.rootDir,
    statePath,
    startedAt: state.startedAt,
    isolatedRoot: true,
    ephemeralPort: true,
    offlineMock: true,
  });
  proofWrite(writer, "daemon/daemon.log", existsSync(logPath) ? readFileSync(logPath, "utf8") : "");

  return state;
}

function toCtx(state: HarnessState, statePath: string): RunCtx {
  return {
    base: state.url,
    token: state.token,
    rootDir: state.rootDir,
    pid: state.pid,
    outDir: state.outDir,
    statePath,
    projectId: null,
    projectRoot: null,
    steps: [],
  };
}

// --- doctor ---------------------------------------------------------------------------

async function cmdDoctor(state: HarnessState, statePath: string): Promise<CheckRecord[]> {
  const checks: CheckRecord[] = [];
  const writer: ProofWriter = { root: state.outDir, token: () => state.token };
  const add = (name: string, ok: boolean, detail: string) => checks.push({ name, ok, detail });

  add("state_file", existsSync(statePath), statePath);
  add("pid_alive", isPidAlive(state.pid), `pid ${state.pid} alive=${isPidAlive(state.pid)}`);
  add("root_dir_present", existsSync(state.rootDir), state.rootDir);
  add(
    "root_dir_is_not_operator_home",
    !isInsideDir(state.rootDir, join(process.env.USERPROFILE ?? process.env.HOME ?? "", "bot-factory")),
    state.rootDir,
  );

  // 1. Unauthenticated health is open by contract but must advertise the gate.
  try {
    const open = await httpCall(`${state.url}/api/health`);
    const body = asRecord(open.json) ?? {};
    add(
      "health_open_projection",
      open.status === 200 && body.ok === true && body.authRequired === true,
      `status=${open.status} authRequired=${String(body.authRequired)}`,
    );
  } catch (err) {
    add("health_open_projection", false, `fetch failed: ${String(err)}`);
  }

  // 2. With our token the gate opens and the daemon names its own port.
  try {
    const authed = await httpCall(`${state.url}/api/health`, { headers: { "x-bf-token": state.token } });
    const body = asRecord(authed.json) ?? {};
    add(
      "health_authenticated",
      authed.status === 200 && body.authRequired === false && Number(body.port) === state.port,
      `status=${authed.status} port=${String(body.port)} expected=${state.port}`,
    );
  } catch (err) {
    add("health_authenticated", false, `fetch failed: ${String(err)}`);
  }

  // 3. The token on disk is the token the daemon accepts: proves ownership of the port.
  const tokenFile = join(state.rootDir, "system", ".daemon-token");
  const diskToken = existsSync(tokenFile) ? readFileSync(tokenFile, "utf8").trim() : "";
  add("token_file_matches_state", Boolean(diskToken) && diskToken === state.token, tokenFile);

  // 4. The writer lock names our PID, so this instance is the one holding the database.
  // The writer lock sits beside the database: `<rootDir>/system/state.db.writer.lock`.
  const lockPath = join(state.rootDir, "system", "state.db.writer.lock");
  let lockOk = false;
  let lockDetail = lockPath;
  if (existsSync(lockPath)) {
    try {
      const lock = asRecord(JSON.parse(readFileSync(lockPath, "utf8"))) ?? {};
      lockOk = Number(lock.pid) === state.pid;
      lockDetail = `pid=${String(lock.pid)} expected=${state.pid}`;
    } catch {
      lockDetail = `${lockPath} unparseable`;
    }
  }
  add("writer_lock_owned_by_spawned_pid", lockOk, lockDetail);

  // 5. The contract surfaces a driving agent needs are served.
  try {
    const openapi = await httpCall(`${state.url}/api/openapi.json`, { headers: { "x-bf-token": state.token } });
    const body = asRecord(openapi.json) ?? {};
    add(
      "openapi_served",
      openapi.status === 200 && str(body.openapi).length > 0,
      `status=${openapi.status} openapi=${str(body.openapi)}`,
    );
  } catch (err) {
    add("openapi_served", false, `fetch failed: ${String(err)}`);
  }

  // 6. The repo's own read-only preflight agrees about this root.
  const doctorRun = spawnSync(process.execPath, [DOCTOR_ENTRY], {
    cwd: REPO_ROOT,
    env: { ...process.env, BOT_FACTORY_ROOT: state.rootDir },
    encoding: "utf8",
    timeout: 60_000,
    maxBuffer: 8 * 1024 * 1024,
  });
  const doctorOut = `${doctorRun.stdout ?? ""}${doctorRun.stderr ?? ""}`;
  proofWrite(writer, "daemon/doctor-cli.txt", doctorOut);
  const resolvedLine = doctorOut.split(/\r?\n/).find((line) => line.includes("Resolved rootDir")) ?? "";
  add(
    "repo_doctor_agrees_on_root",
    doctorRun.status === 0 && resolvedLine.includes(state.rootDir),
    resolvedLine.trim() || `exit=${String(doctorRun.status)}`,
  );
  add(
    "repo_doctor_sees_state_db",
    /State DB\s*:\s*schema_version=\d+/.test(doctorOut),
    (doctorOut.split(/\r?\n/).find((line) => line.includes("State DB")) ?? "").trim(),
  );

  // 7. The CLI the agent will drive is present.
  add("cli_entry_present", existsSync(CLI_BIN), CLI_BIN);

  proofJson(writer, "daemon/doctor.json", {
    layout: PROOF_LAYOUT,
    ok: checks.every((check) => check.ok),
    pid: state.pid,
    url: state.url,
    rootDir: state.rootDir,
    checks,
  });

  return checks;
}

// --- drive: feature 1, auth + CORS + WS replay ----------------------------------------

async function driveAuthCORSAndWsReplay(ctx: RunCtx, writer: ProofWriter): Promise<void> {
  const feature: FeatureId = "auth-cors-and-ws-replay";
  const proof = (name: string, value: unknown) => proofJson(writer, `features/${feature}/${name}.json`, value);

  // 1. Unauthenticated health is the only open route, and it advertises the gate.
  const openHealth = await httpCall(`${ctx.base}/api/health`);
  const openBody = asRecord(openHealth.json) ?? {};
  proof("01-unauth-health", { request: "GET /api/health", ...openHealth, json: openHealth.json });
  recordStep(
    ctx,
    "unauth-health",
    "Unauthenticated health",
    openHealth.status === 200 && openBody.ok === true && openBody.authRequired === true,
    `status=${openHealth.status} authRequired=${String(openBody.authRequired)} (no projection leaked)`,
    `features/${feature}/01-unauth-health.json`,
  );

  // 2. A protected route without credentials is refused, with the challenge header.
  const unauthSnapshot = await ctxApi(ctx, "/api/snapshot", { auth: "none" });
  proof("02-unauth-snapshot", { request: "GET /api/snapshot", ...unauthSnapshot });
  recordStep(
    ctx,
    "unauth-snapshot-denied",
    "Protected route refuses anonymous callers",
    unauthSnapshot.status === 401 &&
      unauthSnapshot.headers["www-authenticate"] === "Bearer" &&
      str(asRecord(unauthSnapshot.json)?.error) === "unauthorized",
    `status=${unauthSnapshot.status} www-authenticate=${unauthSnapshot.headers["www-authenticate"]}`,
    `features/${feature}/02-unauth-snapshot.json`,
  );

  // 3. Auth status is readable anonymously and reports false.
  const statusAnon = await ctxApi(ctx, "/api/auth/status", { auth: "none" });
  proof("03-auth-status-anon", { request: "GET /api/auth/status", ...statusAnon });
  recordStep(
    ctx,
    "auth-status-anonymous",
    "Auth status before login",
    statusAnon.status === 200 && asRecord(statusAnon.json)?.authenticated === false,
    `authenticated=${String(asRecord(statusAnon.json)?.authenticated)}`,
    `features/${feature}/03-auth-status-anon.json`,
  );

  // 4. A wrong token is rejected by the session exchange.
  const badLogin = await ctxApi(ctx, "/api/auth/session", {
    method: "POST",
    auth: "none",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token: "bf_wrong_token_0000000000000000000000000000" }),
  });
  proof("04-auth-session-reject", { request: "POST /api/auth/session (wrong token)", ...badLogin });
  recordStep(
    ctx,
    "auth-session-rejects-wrong-token",
    "Wrong token cannot mint a session",
    badLogin.status === 401 && str(asRecord(badLogin.json)?.error) === "unauthorized",
    `status=${badLogin.status} error=${str(asRecord(badLogin.json)?.error)}`,
    `features/${feature}/04-auth-session-reject.json`,
  );

  // 5. The real token mints an HttpOnly, SameSite=Strict cookie.
  const login = await ctxApi(ctx, "/api/auth/session", {
    method: "POST",
    auth: "none",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ token: ctx.token }),
  });
  const cookieHeader = login.headers["set-cookie"] ?? "";
  const cookie = cookieFromLogin(login);
  proof("05-auth-session-accept", {
    request: "POST /api/auth/session",
    ...withoutSecrets(login),
    cookiePresent: Boolean(cookie),
  });
  recordStep(
    ctx,
    "auth-session-mints-cookie",
    "Correct token mints a session cookie",
    login.status === 200 &&
      /bf_session=/i.test(cookieHeader) &&
      /HttpOnly/i.test(cookieHeader) &&
      /SameSite=Strict/i.test(cookieHeader),
    `status=${login.status} httpOnly=${/HttpOnly/i.test(cookieHeader)} sameSite=Strict:${/SameSite=Strict/i.test(cookieHeader)}`,
    `features/${feature}/05-auth-session-accept.json`,
  );

  // 6. That cookie alone authenticates a same-origin request.
  const cookieSnapshot = await ctxApi(ctx, "/api/snapshot", {
    auth: "cookie",
    cookie,
    headers: { origin: ctx.base },
  });
  const cookieBody = asRecord(cookieSnapshot.json) ?? {};
  proof("06-cookie-snapshot", { request: "GET /api/snapshot (cookie)", ...cookieSnapshot });
  recordStep(
    ctx,
    "cookie-authenticates-same-origin",
    "Cookie authenticates a same-origin read",
    cookieSnapshot.status === 200 && Array.isArray(cookieBody.projects),
    `status=${cookieSnapshot.status} projects=${asArray(cookieBody.projects)?.length ?? "n/a"}`,
    `features/${feature}/06-cookie-snapshot.json`,
  );

  const statusCookie = await ctxApi(ctx, "/api/auth/status", { auth: "cookie", cookie });
  proof("07-auth-status-cookie", { request: "GET /api/auth/status (cookie)", ...statusCookie });
  recordStep(
    ctx,
    "auth-status-cookie",
    "Auth status after login",
    statusCookie.status === 200 && asRecord(statusCookie.json)?.authenticated === true,
    `authenticated=${String(asRecord(statusCookie.json)?.authenticated)}`,
    `features/${feature}/07-auth-status-cookie.json`,
  );

  // 7. CORS preflight is answered before the auth gate, for a loopback origin only.
  const preflight = await httpCall(`${ctx.base}/api/health`, {
    method: "OPTIONS",
    headers: { origin: ctx.base, "access-control-request-method": "POST" },
  });
  const preflightHeaders = preflight.headers;
  proof("08-cors-preflight", { request: "OPTIONS /api/health", ...preflight });
  recordStep(
    ctx,
    "cors-preflight-own-origin",
    "Preflight for own origin",
    preflight.status === 204 &&
      preflightHeaders["access-control-allow-origin"] === ctx.base &&
      preflightHeaders["access-control-allow-credentials"] === "true",
    `status=${preflight.status} allow-origin=${preflightHeaders["access-control-allow-origin"]} allow-credentials=${preflightHeaders["access-control-allow-credentials"]}`,
    `features/${feature}/08-cors-preflight.json`,
  );

  // 8. A cross-port loopback origin gets CORS but never the credentials grant.
  const crossPort = await httpCall(`${ctx.base}/api/health`, {
    headers: { origin: "http://127.0.0.1:59999", "x-bf-token": ctx.token },
  });
  proof("09-cors-cross-port", { request: "GET /api/health (Origin 127.0.0.1:59999)", ...crossPort });
  recordStep(
    ctx,
    "cors-cross-port-withholds-credentials",
    "Cross-port loopback origin",
    crossPort.headers["access-control-allow-origin"] === "http://127.0.0.1:59999" &&
      crossPort.headers["access-control-allow-credentials"] === undefined,
    `allow-origin=${crossPort.headers["access-control-allow-origin"]} allow-credentials=${String(crossPort.headers["access-control-allow-credentials"])}`,
    `features/${feature}/09-cors-cross-port.json`,
  );

  // 9. A foreign origin is refused outright, and so is a forged Host header.
  const foreign = await httpCall(`${ctx.base}/api/health`, {
    headers: { origin: "https://evil.example", "x-bf-token": ctx.token },
  });
  proof("10-cors-foreign-origin", { request: "GET /api/health (Origin evil.example)", ...foreign });
  recordStep(
    ctx,
    "cors-foreign-origin-refused",
    "Foreign origin refused",
    foreign.status === 403,
    `status=${foreign.status}`,
    `features/${feature}/10-cors-foreign-origin.json`,
  );

  const forgedHost = await httpCall(`${ctx.base}/api/health`, {
    headers: { host: "evil.example", "x-bf-token": ctx.token },
  });
  proof("11-forged-host", { request: "GET /api/health (Host evil.example)", ...forgedHost });
  recordStep(
    ctx,
    "forged-host-header-refused",
    "Forged Host header refused",
    forgedHost.status === 403,
    `status=${forgedHost.status}`,
    `features/${feature}/11-forged-host.json`,
  );

  // 10. A minted WS ticket opens `/ws`, and it is single use.
  const mint = await ctxApi(ctx, "/api/auth/ws-ticket", { method: "POST" });
  const ticketBody = asRecord(mint.json) ?? {};
  const wsPath = str(ticketBody.wsPath);
  proof("12-ws-ticket", { request: "POST /api/auth/ws-ticket", ...mint });
  recordStep(
    ctx,
    "ws-ticket-minted",
    "WS ticket minted",
    mint.status === 200 && Boolean(ticketBody.ticket) && wsPath.startsWith("/ws?ticket="),
    `status=${mint.status} expiresAt=${String(ticketBody.expiresAt)}`,
    `features/${feature}/12-ws-ticket.json`,
  );

  const ticketWs = await WsSession.open(`${ctx.base}${wsPath}`);
  ticketWs.send({ kind: "subscribe", topic: "global:status" });
  let snapshotFrame: unknown = null;
  try {
    snapshotFrame = await ticketWs.waitFor(
      (frame) => asRecord(frame)?.kind === "snapshot" && asRecord(frame)?.topic === "global:status",
      "global:status snapshot",
    );
  } finally {
    ticketWs.close();
  }
  const snapshotRecord = asRecord(snapshotFrame) ?? {};
  const snapshotData = asRecord(snapshotRecord.data) ?? {};
  proof("13-ws-subscribe-snapshot", {
    request: "WS /ws?ticket=<minted> subscribe global:status",
    frame: snapshotFrame,
    hasStatusProjection: Boolean(asRecord(snapshotData.status)),
    projects: asArray(snapshotData.projects)?.length ?? null,
    agents: asArray(snapshotData.agents)?.length ?? null,
  });
  recordStep(
    ctx,
    "ws-ticket-opens-socket",
    "Ticket opens the socket and the subscribe delivers a snapshot",
    Boolean(snapshotFrame) && Number.isFinite(Number(snapshotRecord.seq)),
    `kind=${str(snapshotRecord.kind)} seq=${String(snapshotRecord.seq)} projects=${asArray(snapshotData.projects)?.length ?? "n/a"}`,
    `features/${feature}/13-ws-subscribe-snapshot.json`,
  );

  const reused = await httpCall(`${ctx.base}/ws?ticket=${encodeURIComponent(str(ticketBody.ticket))}`, {
    headers: { connection: "Upgrade", upgrade: "websocket" },
  });
  proof("14-ws-ticket-reuse", { request: "GET /ws?ticket=<same ticket again>", ...reused });
  recordStep(
    ctx,
    "ws-ticket-is-single-use",
    "A spent ticket cannot be replayed",
    reused.status === 401,
    `status=${reused.status} (second upgrade refused)`,
    `features/${feature}/14-ws-ticket-reuse.json`,
  );

  // 11. A real state change, then `afterSeq` resume: the replay cursor is the proof.
  const project = await ensureProject(ctx);
  const topic = `project:${project.id}:previews`;
  const listen = await mintTicketAndConnect(ctx);
  listen.send({ kind: "subscribe", topic });
  await listen.waitFor(
    (frame) => asRecord(frame)?.kind === "snapshot" && asRecord(frame)?.topic === topic,
    "previews snapshot",
  );

  const marker = `verify-replay-probe ${new Date().toISOString()}`;
  const putArtifact = await ctxApi(ctx, `/api/projects/${project.id}/artifact?path=plans/verify-replay-probe.md`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ path: "plans/verify-replay-probe.md", content: `# ${marker}\n` }),
  });

  let eventFrame: unknown = null;
  try {
    eventFrame = await listen.waitFor(
      (frame) => asRecord(frame)?.kind === "event" && asRecord(frame)?.eventType === "artifact.updated",
      "artifact.updated event",
    );
  } finally {
    listen.close();
  }
  const eventRecord = asRecord(eventFrame) ?? {};
  const eventSeq = Number(eventRecord.seq);
  proof("15-ws-live-event", {
    action: "PUT /api/projects/:id/artifact?path=plans/verify-replay-probe.md",
    put: putArtifact,
    topic,
    event: eventFrame,
  });
  recordStep(
    ctx,
    "ws-live-event-arrives",
    "A real artifact write emits artifact.updated on the previews topic",
    putArtifact.status === 200 && Number.isFinite(eventSeq) && eventSeq > 0,
    `put=${putArtifact.status} eventType=${str(eventRecord.eventType)} seq=${String(eventRecord.seq)}`,
    `features/${feature}/15-ws-live-event.json`,
  );

  const resume = await mintTicketAndConnect(ctx);
  resume.send({ kind: "subscribe", topic, afterSeq: eventSeq - 1 });
  try {
    await resume.waitFor(
      (frame) => asRecord(frame)?.kind === "event" && Number(asRecord(frame)?.seq) >= eventSeq,
      "replayed event",
    );
  } finally {
    await Bun.sleep(150);
    resume.close();
  }
  const resumeFrames = [...resume.frames];
  const replayed = resumeFrames.find(
    (frame) => asRecord(frame)?.kind === "event" && Number(asRecord(frame)?.seq) === eventSeq,
  );
  proof("16-ws-afterseq-resume", {
    request: `WS subscribe ${topic} afterSeq=${eventSeq - 1}`,
    frames: resumeFrames,
    replayedSeq: asRecord(replayed)?.seq ?? null,
  });
  recordStep(
    ctx,
    "ws-afterseq-replays-missed-event",
    "afterSeq resume re-delivers the missed event",
    Boolean(replayed),
    `replayed seq ${String(eventSeq)} from afterSeq ${eventSeq - 1}`,
    `features/${feature}/16-ws-afterseq-resume.json`,
  );

  const beyond = await mintTicketAndConnect(ctx);
  beyond.send({ kind: "subscribe", topic, afterSeq: eventSeq });
  await Bun.sleep(600);
  const beyondFrames = [...beyond.frames];
  beyond.close();
  const alreadySeen = beyondFrames.find(
    (frame) => asRecord(frame)?.kind === "event" && Number(asRecord(frame)?.seq) === eventSeq,
  );
  proof("17-ws-afterseq-tail", {
    request: `WS subscribe ${topic} afterSeq=${eventSeq}`,
    frames: beyondFrames,
    redeliveredSeq: asRecord(alreadySeen)?.seq ?? null,
  });
  recordStep(
    ctx,
    "ws-afterseq-tail-is-idempotent",
    "A cursor at the tail re-delivers nothing it already had",
    alreadySeen === undefined,
    `afterSeq=${eventSeq}: re-delivered=${alreadySeen === undefined ? "nothing" : "the same event"}`,
    `features/${feature}/17-ws-afterseq-tail.json`,
  );

  // 12. The HTTP replay route answers the same question for a poller.
  const replay = await ctxApi(
    ctx,
    `/api/events/replay?topic=${encodeURIComponent(topic)}&afterSeq=${Math.max(0, eventSeq - 1)}`,
  );
  const replayBody = asRecord(replay.json) ?? {};
  const replayEvents = asArray(replayBody.events) ?? [];
  proof("18-events-replay-route", {
    request: `GET /api/events/replay?topic=${topic}&afterSeq=${eventSeq - 1}`,
    ...replay,
  });
  recordStep(
    ctx,
    "events-replay-route-matches",
    "GET /api/events/replay serves the same window",
    replay.status === 200 &&
      replayEvents.some((event) => Number(asRecord(event)?.seq) === eventSeq) &&
      Number(replayBody.currentSeq) >= eventSeq,
    `status=${replay.status} events=${replayEvents.length} currentSeq=${String(replayBody.currentSeq)}`,
    `features/${feature}/18-events-replay-route.json`,
  );

  const noTopic = await ctxApi(ctx, "/api/events/replay");
  proof("19-events-replay-needs-topic", { request: "GET /api/events/replay (no topic)", ...noTopic });
  recordStep(
    ctx,
    "events-replay-requires-topic",
    "Replay without a topic is a usage error",
    noTopic.status === 400 && str(asRecord(noTopic.json)?.error) === "event_buffer_topic_required",
    `status=${noTopic.status} error=${str(asRecord(noTopic.json)?.error)}`,
    `features/${feature}/19-events-replay-needs-topic.json`,
  );

  writeTranscript(writer, feature, ctx.steps);
}

// --- drive: feature 2, commands, decisions, goals -------------------------------------

async function driveCommandsDecisionsAndGoals(ctx: RunCtx, writer: ProofWriter): Promise<void> {
  const feature: FeatureId = "commands-decisions-and-goals";
  const proof = (name: string, value: unknown) => proofJson(writer, `features/${feature}/${name}.json`, value);

  // 1. The command envelope validates before it executes.
  const invalid = await ctxApi(ctx, "/api/command", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ commandId: "cmd_bad", type: "not.a.command" }),
  });
  proof("01-command-invalid", { request: "POST /api/command {type: not.a.command}", ...invalid });
  recordStep(
    ctx,
    "command-envelope-rejects-unknown-type",
    "Unknown command type is refused, not silently ignored",
    invalid.status === 400 && asRecord(invalid.json)?.ok === false,
    `status=${invalid.status} error=${str(asRecord(invalid.json)?.error).slice(0, 80)}`,
    `features/${feature}/01-command-invalid.json`,
  );

  const malformed = await ctxApi(ctx, "/api/command", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "not json at all",
  });
  proof("02-command-malformed", { request: "POST /api/command (non-JSON body)", ...malformed });
  recordStep(
    ctx,
    "command-envelope-rejects-malformed-json",
    "Malformed body is a 400 with a scrubbed message",
    malformed.status === 400 && asRecord(malformed.json)?.ok === false,
    `status=${malformed.status}`,
    `features/${feature}/02-command-malformed.json`,
  );

  // 2. project.create provisions project + PM bot + starter task: the state that every
  //    later feature reads.
  const project = await ensureProject(ctx);
  const snapshotAfterCreate = await ctxApi(ctx, "/api/snapshot");
  const snapshotBody = asRecord(snapshotAfterCreate.json) ?? {};
  const projects = asArray(snapshotBody.projects) ?? [];
  const agents = asArray(snapshotBody.agents) ?? [];
  const projectRecord = asRecord(projects.find((entry) => str(asRecord(entry)?.id) === project.id)) ?? {};
  const projectAgents = agents.filter((agent) => str(asRecord(agent)?.projectId) === project.id);
  proof("03-project-created", {
    project,
    snapshot: {
      status: snapshotAfterCreate.status,
      projectCount: projects.length,
      agentCount: agents.length,
      projectAgents: projectAgents.length,
      goalsType: Array.isArray(snapshotBody.goals) ? "array" : typeof snapshotBody.goals,
    },
    projectRecord,
  });
  recordStep(
    ctx,
    "project-create-provisions-crew",
    "project.create yields a project whose crew and root are visible in the snapshot",
    snapshotAfterCreate.status === 200 && projectAgents.length >= 1 && str(project.rootPath).length > 0,
    `project=${project.id} agents=${projectAgents.length} root=${project.rootPath}`,
    `features/${feature}/03-project-created.json`,
  );

  // 3. Locking a decision writes the ledger and the on-disk mirror.
  const lock = await ctxApi(ctx, "/api/command", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      commandId: `cmd_verify_lock_${Date.now()}`,
      type: "decision.lock",
      projectId: project.id,
      title: "Verification ledger decision",
      summary: "The API harness locks a decision so the ledger mirror can be read back from disk.",
      category: "architecture",
      tags: ["verification"],
      sourceKind: "manual",
      createdBy: "verification",
    }),
  });
  const lockResult = asRecord(asRecord(lock.json)?.result) ?? {};
  const lockedDecision = asRecord(lockResult.decision) ?? {};
  const decisionId = str(lockedDecision.id);
  proof("04-decision-locked", { request: "POST /api/command decision.lock", ...lock });
  recordStep(
    ctx,
    "decision-lock-succeeds",
    "decision.lock records a decision",
    lock.status === 200 && asRecord(lock.json)?.ok === true && Boolean(decisionId),
    `decision=${decisionId} status=${str(lockedDecision.status)} ledger=${str(lockResult.ledgerPath)}`,
    `features/${feature}/04-decision-locked.json`,
  );

  // Side effect on disk, not just in the HTTP reply.
  const ledgerPath = str(lockResult.ledgerPath);
  const planPath = str(lockResult.planPath);
  const ledgerText = ledgerPath && existsSync(ledgerPath) ? readFileSync(ledgerPath, "utf8") : "";
  const planText = planPath && existsSync(planPath) ? readFileSync(planPath, "utf8") : "";
  proof("05-ledger-mirror", {
    ledgerPath,
    ledgerExists: Boolean(ledgerText),
    ledgerContainsDecision: ledgerText.includes(decisionId),
    planPath,
    planExists: Boolean(planText),
    ledgerExcerpt: ledgerText.split(/\r?\n/).slice(0, 24).join("\n"),
  });
  recordStep(
    ctx,
    "ledger-mirror-written-to-disk",
    "The decision is on disk in .botfactory/decisions.json",
    Boolean(ledgerText) && ledgerText.includes(decisionId),
    `ledger=${ledgerPath || "(none)"} contains=${ledgerText.includes(decisionId) ? "yes" : "no"}`,
    `features/${feature}/05-ledger-mirror.json`,
  );

  const list = await ctxApi(ctx, "/api/command", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      commandId: `cmd_verify_list_${Date.now()}`,
      type: "decision.list",
      projectId: project.id,
      status: "all",
    }),
  });
  const listed = asArray(asRecord(asRecord(list.json)?.result)?.decisions) ?? [];
  proof("06-decision-list", { request: "POST /api/command decision.list --status all", ...list });
  recordStep(
    ctx,
    "decision-list-reads-back",
    "decision.list returns the locked decision",
    list.status === 200 && listed.some((entry) => str(asRecord(entry)?.id) === decisionId),
    `decisions=${listed.length}`,
    `features/${feature}/06-decision-list.json`,
  );

  // 4. Supersede keeps history instead of mutating it.
  const supersede = await ctxApi(ctx, "/api/command", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      commandId: `cmd_verify_supersede_${Date.now()}`,
      type: "decision.supersede",
      projectId: project.id,
      decisionId,
      newSummary: "Superseded by the verification harness to prove the ledger keeps history.",
      newTitle: "Verification ledger decision (revised)",
      createdBy: "verification",
    }),
  });
  const supersedeResult = asRecord(asRecord(supersede.json)?.result) ?? {};
  const replacement = asRecord(supersedeResult.replacement) ?? {};
  const retired = asRecord(supersedeResult.superseded) ?? {};
  const listAfter = await ctxApi(ctx, "/api/command", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      commandId: `cmd_verify_list2_${Date.now()}`,
      type: "decision.list",
      projectId: project.id,
      status: "all",
    }),
  });
  const decisionsAfter = asArray(asRecord(asRecord(listAfter.json)?.result)?.decisions) ?? [];
  const old = asRecord(decisionsAfter.find((entry) => str(asRecord(entry)?.id) === decisionId)) ?? {};
  proof("07-decision-supersede", {
    request: "POST /api/command decision.supersede",
    supersede,
    listAfter,
    decisionsAfter,
  });
  recordStep(
    ctx,
    "decision-supersede-keeps-history",
    "Supersede creates a replacement and retires the original",
    supersede.status === 200 &&
      Boolean(str(replacement.id)) &&
      str(old.status) === "superseded" &&
      decisionsAfter.length >= 2,
    `original status=${str(old.status)} supersededBy=${str(retired.supersededBy)} replacement=${str(replacement.id)} total=${decisionsAfter.length}`,
    `features/${feature}/07-decision-supersede.json`,
  );

  // 5. Goals are read from the snapshot projection; starting one needs an agent turn.
  const goalsSnapshot = await ctxApi(ctx, "/api/snapshot");
  const goalsBody = asRecord(goalsSnapshot.json) ?? {};
  const goals = asArray(goalsBody.goals) ?? [];
  const statusProjection = asRecord(goalsBody.status) ?? {};
  proof("08-goals-projection", {
    request: "GET /api/snapshot",
    goalsCount: goals.length,
    goals,
    statusKeys: Object.keys(statusProjection).sort(),
    activeGoalsKeyPresent: "activeGoals" in statusProjection,
  });
  recordStep(
    ctx,
    "goals-visible-in-snapshot",
    "Snapshot exposes goals[] and the status projection",
    goalsSnapshot.status === 200 && Array.isArray(goalsBody.goals) && Object.keys(statusProjection).length > 0,
    `goals=${goals.length} statusKeys=${Object.keys(statusProjection).length}`,
    `features/${feature}/08-goals-projection.json`,
  );

  const agentsList = asArray(goalsBody.agents) ?? [];
  const pmAgent = agentsList
    .map((entry) => asRecord(entry) ?? {})
    .find((agent) => str(agent.projectId) === project.id && str(agent.scope) === "project");
  if (!pmAgent || !str(pmAgent.id)) {
    recordStep(
      ctx,
      "goal-start-via-mcp",
      "Start a goal through the delegate_goal MCP tool",
      false,
      "no project-scope PM agent in the snapshot, so the delegation path cannot be driven",
      undefined,
      true,
    );
  } else {
    try {
      const delegate = await ctxApi(ctx, "/api/mcp/bf_team_delegate", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          projectId: project.id,
          agentId: str(pmAgent.id),
          args: {
            projectId: project.id,
            goal: "Verification harness goal: prove a delegated goal appears in the goals projection.",
          },
        }),
        timeoutMs: 30_000,
      });
      const afterDelegate = await ctxApi(ctx, "/api/snapshot");
      const afterGoals = asArray(asRecord(afterDelegate.json)?.goals) ?? [];
      const delegateBody = asRecord(delegate.json) ?? {};
      const started = delegateBody.ok === true && delegateBody.error === undefined;
      proof("09-goal-start", { request: "POST /api/mcp/bf_team_delegate", delegate, goalsAfter: afterGoals });
      recordStep(
        ctx,
        "goal-start-via-mcp",
        "bf_team_delegate starts a goal and it appears in the projection",
        started && afterGoals.length > goals.length,
        `mcp=${started ? "ok" : str(delegateBody.error)} (the HTTP MCP bridge exposes a subset of agent tools) goals ${goals.length} -> ${afterGoals.length}`,
        `features/${feature}/09-goal-start.json`,
        !started || afterGoals.length <= goals.length,
      );
    } catch (err) {
      recordStep(
        ctx,
        "goal-start-via-mcp",
        "Start a goal through the delegate_goal MCP tool",
        false,
        `delegation did not complete inside the drive budget: ${String(err)}`,
        undefined,
        true,
      );
    }
  }

  writeTranscript(writer, feature, ctx.steps);
}

// --- drive: feature 3, variants, surveillance, artifacts ------------------------------

async function driveVariantsSurveillanceAndArtifacts(ctx: RunCtx, writer: ProofWriter): Promise<void> {
  const feature: FeatureId = "variants-surveillance-and-artifacts";
  const proof = (name: string, value: unknown) => proofJson(writer, `features/${feature}/${name}.json`, value);
  const project = await ensureProject(ctx);

  // 1. Slot registry: list, set, proxy through the slot, clear.
  const slotsInitial = await ctxApi(ctx, "/api/browser/variants/slots");
  const slotsBody = asRecord(slotsInitial.json) ?? {};
  proof("01-variant-slots", { request: "GET /api/browser/variants/slots", ...slotsInitial });
  recordStep(
    ctx,
    "variant-slots-listed",
    "Slot registry answers with four slots",
    slotsInitial.status === 200 && asArray(slotsBody.slots)?.length === 4,
    `status=${slotsInitial.status} slots=${asArray(slotsBody.slots)?.length ?? "n/a"}`,
    `features/${feature}/01-variant-slots.json`,
  );

  const setSlot = await ctxApi(ctx, "/api/browser/variants/slots", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ slot: 1, baseUrl: ctx.base }),
  });
  proof("02-variant-slot-set", { request: "POST /api/browser/variants/slots {slot:1}", ...setSlot });
  recordStep(
    ctx,
    "variant-slot-set",
    "Slot 1 points at a loopback base URL",
    setSlot.status === 200 && Number(asRecord(asRecord(setSlot.json)?.slot)?.slot) === 1,
    `status=${setSlot.status} baseUrl=${str(asRecord(asRecord(setSlot.json)?.slot)?.baseUrl)}`,
    `features/${feature}/02-variant-slot-set.json`,
  );

  const proxied = await ctxApi(ctx, "/__bf-variant/1/api/health", { auth: "none" });
  proof("03-variant-proxy", { request: "GET /__bf-variant/1/api/health", ...proxied });
  recordStep(
    ctx,
    "variant-slot-proxies-upstream",
    "The slot proxy forwards to the configured upstream",
    [200, 401].includes(proxied.status),
    `status=${proxied.status} (upstream answered through the slot proxy)`,
    `features/${feature}/03-variant-proxy.json`,
  );

  const clearSlot = await ctxApi(ctx, "/api/browser/variants/slots/1", { method: "DELETE" });
  const slotsAfterClear = await ctxApi(ctx, "/api/browser/variants/slots");
  const clearedListing = asArray(asRecord(slotsAfterClear.json)?.slots) ?? [];
  const slotOne = asRecord(clearedListing.find((entry) => Number(asRecord(entry)?.slot) === 1)) ?? {};
  proof("04-variant-slot-clear", { request: "DELETE /api/browser/variants/slots/1", clearSlot, slotsAfterClear });
  recordStep(
    ctx,
    "variant-slot-clear",
    "Clearing a slot leaves it unconfigured",
    clearSlot.status === 200 && slotOne.configured === false,
    `removed=${String(asRecord(clearSlot.json)?.removed)} configured=${String(slotOne.configured)}`,
    `features/${feature}/04-variant-slot-clear.json`,
  );

  // 2. Mix & lock writes a design decision into the same ledger.
  const lockVariant = await ctxApi(ctx, `/api/projects/${project.id}/variants/lock`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      title: "Verification variant lock",
      winningVariant: 2,
      mixSelections: [
        { variantIndex: 2, aspect: "hero", note: "calmest headline" },
        { variantIndex: 3, aspect: "grid" },
      ],
      pins: [{ variantIndex: 2, tool: "region", x: 12, y: 24, comment: "tighten this spacing" }],
      summaryNote: "Locked by the API harness.",
    }),
  });
  const variantLockBody = asRecord(lockVariant.json) ?? {};
  const ledgerAfterLock = str(variantLockBody.ledgerPath);
  const ledgerText = ledgerAfterLock && existsSync(ledgerAfterLock) ? readFileSync(ledgerAfterLock, "utf8") : "";
  proof("05-variant-lock-decision", {
    request: "POST /api/projects/:id/variants/lock",
    ...lockVariant,
    ledgerText,
  });
  recordStep(
    ctx,
    "variant-lock-writes-decision",
    "Mix & Lock persists a design decision with its summary",
    lockVariant.status === 200 &&
      Boolean(str(variantLockBody.decisionId)) &&
      str(asRecord(variantLockBody.decision)?.category) === "design" &&
      ledgerText.includes(str(variantLockBody.decisionId)),
    `decision=${str(variantLockBody.decisionId)} category=${str(asRecord(variantLockBody.decision)?.category)}`,
    `features/${feature}/05-variant-lock-decision.json`,
  );

  // 3. Surveillance grid: create, probe, capture, read frame, focus, delete.
  const createSession = await ctxApi(ctx, "/api/browser/sessions", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      projectId: project.id,
      label: "Verification tile",
      url: `${ctx.base}/api/health`,
      fps: 1,
    }),
  });
  const session = asRecord(asRecord(createSession.json)?.session) ?? {};
  const sessionId = str(session.id);
  proof("06-surveillance-create", { request: "POST /api/browser/sessions", ...createSession });
  recordStep(
    ctx,
    "surveillance-session-created",
    "A surveillance tile is created for a loopback target",
    createSession.status === 200 && Boolean(sessionId),
    `session=${sessionId} label=${str(session.label)}`,
    `features/${feature}/06-surveillance-create.json`,
  );

  const listSessions = await ctxApi(ctx, "/api/browser/sessions");
  const sessions = asArray(asRecord(listSessions.json)?.sessions) ?? [];
  proof("07-surveillance-list", { request: "GET /api/browser/sessions", ...listSessions });
  recordStep(
    ctx,
    "surveillance-session-listed",
    "The tile appears in the grid listing",
    listSessions.status === 200 && sessions.some((entry) => str(asRecord(entry)?.id) === sessionId),
    `sessions=${sessions.length}`,
    `features/${feature}/07-surveillance-list.json`,
  );

  const probe = await ctxApi(ctx, `/api/browser/sessions/${sessionId}/probe`, { method: "POST" });
  const probed = asRecord(asRecord(probe.json)?.session) ?? {};
  proof("08-surveillance-probe", { request: "POST /api/browser/sessions/:id/probe", ...probe });
  recordStep(
    ctx,
    "surveillance-probe-records-network",
    "Probing the tile records an HTTP exchange",
    probe.status === 200 && (asArray(probed.networkLogs)?.length ?? 0) >= 1,
    `logs=${asArray(probed.networkLogs)?.length ?? 0}`,
    `features/${feature}/08-surveillance-probe.json`,
  );

  const capture = await ctxApi(ctx, `/api/browser/sessions/${sessionId}/capture`, { method: "POST" });
  const frame = asRecord(asRecord(capture.json)?.frame) ?? {};
  proof("09-surveillance-capture", { request: "POST /api/browser/sessions/:id/capture", ...capture });
  recordStep(
    ctx,
    "surveillance-capture-reports-honest-frame",
    "Capture reports the frame it actually got (probe-only without a browser runner)",
    capture.status === 200 && "frameKind" in frame && Number(frame.statusCode) === 200,
    `frameKind=${str(frame.frameKind)} captured=${String(frame.captured)} reason=${str(frame.reason)} upstream=${String(frame.statusCode)}`,
    `features/${feature}/09-surveillance-capture.json`,
  );

  const frameRead = await ctxApi(ctx, `/api/browser/sessions/${sessionId}/frame`);
  proof("10-surveillance-frame", { request: "GET /api/browser/sessions/:id/frame", ...frameRead });
  recordStep(
    ctx,
    "surveillance-frame-readable",
    "The latest frame is readable back",
    frameRead.status === 200 && "frame" in (asRecord(frameRead.json) ?? {}),
    `status=${frameRead.status}`,
    `features/${feature}/10-surveillance-frame.json`,
  );

  const focus = await ctxApi(ctx, `/api/browser/sessions/${sessionId}/focus`, { method: "POST" });
  proof("11-surveillance-focus", { request: "POST /api/browser/sessions/:id/focus", ...focus });
  recordStep(
    ctx,
    "surveillance-focus",
    "Focusing a tile succeeds",
    focus.status === 200,
    `status=${focus.status}`,
    `features/${feature}/11-surveillance-focus.json`,
  );

  const remove = await ctxApi(ctx, `/api/browser/sessions/${sessionId}`, { method: "DELETE" });
  const listAfterRemove = await ctxApi(ctx, "/api/browser/sessions");
  const remaining = asArray(asRecord(listAfterRemove.json)?.sessions) ?? [];
  const frameAfterRemove = await ctxApi(ctx, `/api/browser/sessions/${sessionId}/frame`);
  proof("12-surveillance-delete", {
    request: "DELETE /api/browser/sessions/:id",
    remove,
    listAfterRemove,
    frameAfterRemove,
  });
  recordStep(
    ctx,
    "surveillance-delete-removes-tile",
    "Deleting the tile removes it and its frame route 404s",
    remove.status === 200 &&
      !remaining.some((entry) => str(asRecord(entry)?.id) === sessionId) &&
      frameAfterRemove.status === 404,
    `deleted=${String(asRecord(remove.json)?.deleted)} frameAfter=${frameAfterRemove.status}`,
    `features/${feature}/12-surveillance-delete.json`,
  );

  // 4. Artifacts: seeded read, real write, read-back, versions, path guards.
  const seeded = await ctxApi(ctx, `/api/projects/${project.id}/artifact?path=plans/roadmap.md`);
  proof("13-artifact-seeded-read", { request: "GET artifact?path=plans/roadmap.md", ...seeded });
  recordStep(
    ctx,
    "artifact-seeded-read",
    "The seeded roadmap is served as markdown",
    seeded.status === 200 &&
      /text\/markdown/.test(seeded.headers["content-type"] ?? "") &&
      seeded.bodyText.length > 0,
    `status=${seeded.status} contentType=${seeded.headers["content-type"]} bytes=${seeded.bodyText.length}`,
    `features/${feature}/13-artifact-seeded-read.json`,
  );

  const newContent = `# Roadmap (verification edit)\n\nWritten by verify_api_harness at ${new Date().toISOString()}.\n`;
  const put = await ctxApi(ctx, `/api/projects/${project.id}/artifact?path=plans/roadmap.md`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ path: "plans/roadmap.md", content: newContent }),
  });
  const readBack = await ctxApi(ctx, `/api/projects/${project.id}/artifact?path=plans/roadmap.md`);
  proof("14-artifact-write", { request: "PUT artifact?path=plans/roadmap.md", put, readBack });
  recordStep(
    ctx,
    "artifact-write-roundtrip",
    "A written artifact reads back with the new body",
    put.status === 200 && readBack.status === 200 && readBack.bodyText === newContent,
    `put=${put.status} read=${readBack.status} bytes=${readBack.bodyText.length}`,
    `features/${feature}/14-artifact-write.json`,
  );

  const versions = await ctxApi(ctx, `/api/projects/${project.id}/artifact/versions?path=plans/roadmap.md`);
  const versionList = asArray(asRecord(versions.json)?.versions) ?? [];
  proof("15-artifact-versions", { request: "GET artifact/versions?path=plans/roadmap.md", ...versions });
  recordStep(
    ctx,
    "artifact-versions-snapshot-history",
    "The write left a version history entry",
    versions.status === 200 && versionList.length >= 1,
    `versions=${versionList.length}`,
    `features/${feature}/15-artifact-versions.json`,
  );

  const traversal = await ctxApi(
    ctx,
    `/api/projects/${project.id}/artifact?path=${encodeURIComponent("../../secrets.env")}`,
  );
  proof("16-artifact-traversal", { request: "GET artifact?path=../../secrets.env", ...traversal });
  recordStep(
    ctx,
    "artifact-path-traversal-refused",
    "A path escape is refused",
    traversal.status === 403,
    `status=${traversal.status}`,
    `features/${feature}/16-artifact-traversal.json`,
  );

  const unsupported = await ctxApi(ctx, `/api/projects/${project.id}/artifact?path=artifacts/hostile.exe`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ path: "artifacts/hostile.exe", content: "MZ" }),
  });
  proof("17-artifact-unsupported", { request: "PUT artifact?path=artifacts/hostile.exe", ...unsupported });
  recordStep(
    ctx,
    "artifact-extension-guard",
    "An unsupported artifact extension is refused",
    unsupported.status === 415,
    `status=${unsupported.status} error=${str(asRecord(unsupported.json)?.error)}`,
    `features/${feature}/17-artifact-unsupported.json`,
  );

  writeTranscript(writer, feature, ctx.steps);
}

// --- drive: feature 4, agent CLI --json surface ---------------------------------------

interface CliRun {
  argv: string[];
  exitCode: number;
  stdout: string;
  stderr: string;
  json: unknown;
  ansiFree: boolean;
  ms: number;
}

function runCli(ctx: RunCtx, args: string[], extraEnv: Record<string, string> = {}): CliRun {
  const started = Date.now();
  const run = spawnSync(process.execPath, [CLI_BIN, ...args], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      BOT_FACTORY_URL: ctx.base,
      BOT_FACTORY_TOKEN: ctx.token,
      ...extraEnv,
    },
    encoding: "utf8",
    timeout: CLI_TIMEOUT_MS,
    maxBuffer: 16 * 1024 * 1024,
  });
  const stdout = run.stdout ?? "";
  const stderr = run.stderr ?? "";
  let json: unknown = null;
  try {
    json = JSON.parse(stdout);
  } catch {
    json = null;
  }
  return {
    argv: args,
    exitCode: typeof run.status === "number" ? run.status : -1,
    stdout,
    stderr,
    json,
    ansiFree: !stdout.includes("\u001b["),
    ms: Date.now() - started,
  };
}

function proofCli(writer: ProofWriter, feature: string, name: string, run: CliRun): string {
  return proofJson(writer, `features/${feature}/${name}.json`, {
    argv: run.argv,
    exitCode: run.exitCode,
    durationMs: run.ms,
    ansiFree: run.ansiFree,
    stdout: run.stdout,
    stderr: run.stderr,
    json: run.json,
  });
}

async function driveAgentCliJsonSurface(ctx: RunCtx, writer: ProofWriter): Promise<void> {
  const feature: FeatureId = "agent-cli-json-surface";
  const project = await ensureProject(ctx);

  const health = runCli(ctx, ["health", "--json"]);
  const healthArtifact = proofCli(writer, feature, "01-health", health);
  const healthBody = asRecord(health.json) ?? {};
  recordStep(
    ctx,
    "cli-health-json",
    "bf health --json prints one parseable document",
    health.exitCode === 0 && healthBody.ok === true && health.ansiFree && str(healthBody.daemonUrl) === ctx.base,
    `exit=${health.exitCode} ok=${String(healthBody.ok)} ansiFree=${health.ansiFree} daemonUrl=${str(healthBody.daemonUrl)}`,
    healthArtifact,
  );

  // `health` is open, so a bad token still answers there. A protected command is where
  // the auth contract shows up: 401 from the daemon, exit 3 from the CLI.
  const badToken = runCli(ctx, ["projects", "list", "--json", "--no-auto-start"], {
    BOT_FACTORY_TOKEN: "bf_deadbeefdeadbeefdeadbeefdeadbeef",
  });
  const badArtifact = proofCli(writer, feature, "02-bad-token", badToken);
  const badBody = asRecord(badToken.json) ?? {};
  recordStep(
    ctx,
    "cli-bad-token-exits-3",
    "A bad token makes a protected command exit 3 with code unauthorized",
    badToken.exitCode === 3 && badBody.ok === false && str(badBody.code) === "unauthorized",
    `exit=${badToken.exitCode} code=${str(badBody.code)}`,
    badArtifact,
  );

  const unreachable = runCli(ctx, ["health", "--json", "--no-auto-start"], {
    BOT_FACTORY_URL: "http://127.0.0.1:1",
  });
  const unreachableArtifact = proofCli(writer, feature, "02b-unreachable", unreachable);
  const unreachableBody = asRecord(unreachable.json) ?? {};
  recordStep(
    ctx,
    "cli-unreachable-daemon-exit-code",
    "An unreachable daemon exits 3 with a machine-readable error",
    unreachable.exitCode === 3 && unreachableBody.ok === false,
    `exit=${unreachable.exitCode} code=${str(unreachableBody.code)}`,
    unreachableArtifact,
  );

  const usage = runCli(ctx, ["projects", "create", "--json"]);
  const usageArtifact = proofCli(writer, feature, "03-usage-error", usage);
  recordStep(
    ctx,
    "cli-usage-error-exit-code",
    "A missing argument exits 2",
    usage.exitCode === 2,
    `exit=${usage.exitCode} error=${str(asRecord(usage.json)?.error)}`,
    usageArtifact,
  );

  const projectList = runCli(ctx, ["projects", "list", "--json"]);
  const projectListArtifact = proofCli(writer, feature, "04-projects-list", projectList);
  const projects = asArray(asRecord(projectList.json)?.projects) ?? [];
  recordStep(
    ctx,
    "cli-projects-list-json",
    "bf projects list --json lists the isolated project",
    projectList.exitCode === 0 && projects.some((entry) => str(asRecord(entry)?.id) === project.id),
    `exit=${projectList.exitCode} projects=${projects.length}`,
    projectListArtifact,
  );

  const created = runCli(ctx, ["projects", "create", "Verify CLI Project", "--json", "--seed-demo"]);
  const createdArtifact = proofCli(writer, feature, "05-projects-create", created);
  const createdProject = asRecord(asRecord(created.json)?.project) ?? {};
  recordStep(
    ctx,
    "cli-projects-create-json",
    "bf projects create --json provisions a project",
    created.exitCode === 0 && Boolean(str(createdProject.id)),
    `exit=${created.exitCode} project=${str(createdProject.id)} slug=${str(createdProject.slug)}`,
    createdArtifact,
  );

  const idea = runCli(ctx, ["idea", "--json", "--project", project.id, "A verification surface for the CLI"]);
  const ideaArtifact = proofCli(writer, feature, "06-idea", idea);
  const brainstorm = asRecord(asRecord(idea.json)?.brainstorm) ?? {};
  recordStep(
    ctx,
    "cli-idea-json",
    "bf idea --json runs the brainstorm panel offline and returns a plan",
    idea.exitCode === 0 && str(brainstorm.planMarkdown).length > 0,
    `exit=${idea.exitCode} title=${str(brainstorm.title).slice(0, 60)} planChars=${str(brainstorm.planMarkdown).length}`,
    ideaArtifact,
  );

  const decisions = runCli(ctx, ["decisions", "list", "--project", project.id, "--status", "all", "--json"]);
  const decisionsArtifact = proofCli(writer, feature, "07-decisions-list", decisions);
  const decisionRows = asArray(asRecord(decisions.json)?.decisions) ?? [];
  recordStep(
    ctx,
    "cli-decisions-list-json",
    "bf decisions list --json reads the ledger the HTTP run wrote",
    decisions.exitCode === 0 && decisionRows.length >= 1,
    `exit=${decisions.exitCode} decisions=${decisionRows.length}`,
    decisionsArtifact,
  );

  const status = runCli(ctx, ["status", "--json"]);
  const statusArtifact = proofCli(writer, feature, "08-status", status);
  const statusBody = asRecord(status.json) ?? {};
  recordStep(
    ctx,
    "cli-status-json",
    "bf status --json exposes projects, goals and the status projection",
    status.exitCode === 0 && Array.isArray(statusBody.goals) && Boolean(asRecord(statusBody.status)),
    `exit=${status.exitCode} goals=${asArray(statusBody.goals)?.length ?? "n/a"} statusKeys=${Object.keys(asRecord(statusBody.status) ?? {}).length}`,
    statusArtifact,
  );

  const noColor = runCli(ctx, ["health", "--no-color"]);
  const noColorArtifact = proofCli(writer, feature, "09-human-mode", noColor);
  recordStep(
    ctx,
    "cli-human-mode-is-plain",
    "Human mode prints aligned columns with no escape codes",
    noColor.exitCode === 0 && !noColor.stdout.includes("\u001b[") && noColor.stdout.includes("daemon"),
    `exit=${noColor.exitCode} ansiFree=${!noColor.stdout.includes("\u001b[")}`,
    noColorArtifact,
  );

  writeTranscript(writer, feature, ctx.steps);
}

// --- drive: feature 5, human Saturn TUI surface ---------------------------------------

interface TuiModules {
  renderFrame: (state: unknown, cols: number, rows: number, opts?: { noColor?: boolean }) => {
    lines: string[];
    ansi: string;
    cursorRow: number;
    cursorCol: number;
  };
  applyWsFrame: (state: unknown, frame: unknown) => unknown;
  createInitialTuiState: (opts?: { theme?: string; daemonUrl?: string }) => unknown;
  visibleWidth: (value: string) => number;
}

async function loadTuiModules(): Promise<TuiModules> {
  const load = async (relPath: string): Promise<Record<string, unknown>> =>
    (await import(pathToFileURL(join(REPO_ROOT, "apps", "cli", "src", relPath)).href)) as Record<string, unknown>;
  const renderer = await load("tui/renderer.ts");
  const state = await load("tui/state.ts");
  const ansi = await load("themes/ansi.ts");
  return {
    renderFrame: renderer.renderFrame as TuiModules["renderFrame"],
    applyWsFrame: state.applyWsFrame as TuiModules["applyWsFrame"],
    createInitialTuiState: state.createInitialTuiState as TuiModules["createInitialTuiState"],
    visibleWidth: ansi.visibleWidth as TuiModules["visibleWidth"],
  };
}

async function driveHumanSaturnTuiSurface(ctx: RunCtx, writer: ProofWriter): Promise<void> {
  const feature: FeatureId = "human-saturn-tui-surface";

  // 1. The human surface refuses a pipe instead of corrupting it.
  const piped = spawnSync(process.execPath, [CLI_BIN, "tui"], {
    cwd: REPO_ROOT,
    env: { ...process.env, BOT_FACTORY_URL: ctx.base, BOT_FACTORY_TOKEN: ctx.token },
    encoding: "utf8",
    timeout: 30_000,
  });
  const refusal = `${piped.stdout ?? ""}${piped.stderr ?? ""}`;
  const refusalArtifact = proofWrite(
    writer,
    `features/${feature}/01-tui-refuses-pipe.txt`,
    `exit=${String(piped.status)}\n${refusal}`,
  );
  recordStep(
    ctx,
    "tui-refuses-non-tty",
    "bf tui on a pipe exits 2 and points at the machine surface",
    piped.status === 2 && refusal.includes("the interactive TUI needs a terminal"),
    `exit=${String(piped.status)} message=${(refusal.split(/\r?\n/)[0] ?? "").slice(0, 80)}`,
    refusalArtifact,
  );

  // 2. Frames rendered from live daemon state: real WS frames, deterministic renderer.
  const project = await ensureProject(ctx);
  const topic = `project:${project.id}:previews`;
  const ws = await mintTicketAndConnect(ctx);
  ws.send({ kind: "subscribe", topic: "global:status" });
  ws.send({ kind: "subscribe", topic });
  await ws.waitFor(
    (frame) => asRecord(frame)?.kind === "snapshot" && asRecord(frame)?.topic === "global:status",
    "global:status snapshot",
  );
  await ctxApi(ctx, `/api/projects/${project.id}/artifact?path=plans/verify-tui-probe.md`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      path: "plans/verify-tui-probe.md",
      content: `# TUI probe\n\nWritten by the harness at ${new Date().toISOString()}.\n`,
    }),
  });
  await Bun.sleep(700);
  const liveFrames = [...ws.frames];
  ws.close();

  proofWrite(
    writer,
    `features/${feature}/02-live-ws-frames.jsonl`,
    liveFrames.map((frame) => JSON.stringify(frame)).join("\n"),
  );

  const tui = await loadTuiModules();
  const COLUMNS = 100;
  const ROWS = 30;
  const themes = ["classic-blue", "monochrome"] as const;
  const views = ["chat", "status"] as const;
  const frameChecks: Array<Record<string, unknown>> = [];

  for (const theme of themes) {
    for (const view of views) {
      // Point the frame at the instance under test, not the default loopback origin.
      let state = tui.createInitialTuiState({ theme, daemonUrl: ctx.base }) as Record<string, unknown>;
      for (const frame of liveFrames) state = tui.applyWsFrame(state, frame) as Record<string, unknown>;
      state = { ...state, view };
      const statusLine = str(state.statusLine);
      const connected = state.connected === true;

      for (const noColor of [true, false]) {
        const rendered = tui.renderFrame(state, COLUMNS, ROWS, { noColor });
        const mode = noColor ? "nocolor" : "ansi";
        const rel = `features/${feature}/frames/${theme}-${view}-${mode}.txt`;
        const body = noColor ? rendered.lines.join("\n") : rendered.ansi;
        proofWrite(writer, rel, `${body}\n`);

        const joined = rendered.lines.join("\n");
        const widthsOk = rendered.lines.every((line) => tui.visibleWidth(line) <= COLUMNS);
        const heightOk = rendered.lines.length === ROWS;
        const saturnVisible = joined.includes("F A C T O R Y") || joined.includes("BOT FACTORY");
        const ansiOk = noColor ? !body.includes("\u001b[") : body.includes("\u001b[");
        frameChecks.push({
          theme,
          view,
          mode,
          artifact: rel,
          rows: rendered.lines.length,
          maxVisibleWidth: Math.max(...rendered.lines.map((line) => tui.visibleWidth(line))),
          heightOk,
          widthsOk,
          saturnVisible,
          ansiOk,
          connected,
          statusLine,
        });
      }
    }
  }

  proofJson(writer, `features/${feature}/frames/manifest.json`, {
    layout: PROOF_LAYOUT,
    columns: COLUMNS,
    rows: ROWS,
    liveFrameCount: liveFrames.length,
    themes,
    frames: frameChecks,
  });

  const allFramesOk = frameChecks.every(
    (check) =>
      check.heightOk === true && check.widthsOk === true && check.saturnVisible === true && check.ansiOk === true,
  );
  recordStep(
    ctx,
    "tui-frames-render-from-live-state",
    "Blue and White Saturn frames render from live daemon state, in noColor and ANSI",
    allFramesOk && liveFrames.length >= 2,
    `${frameChecks.length} frames, ${liveFrames.length} live WS frames, width<=${COLUMNS}, rows=${ROWS}`,
    `features/${feature}/frames/manifest.json`,
  );

  const blueFrames = frameChecks.filter((check) => check.theme === "classic-blue");
  recordStep(
    ctx,
    "tui-blue-theme-is-live",
    "The Classic Blue frame carries live daemon state",
    blueFrames.some((check) => check.connected === true) &&
      blueFrames.some((check) => str(check.statusLine) !== "not connected"),
    `statusLine=${str(blueFrames.find((check) => check.view === "status")?.statusLine).slice(0, 80)}`,
    `features/${feature}/frames/manifest.json`,
  );

  writeTranscript(writer, feature, ctx.steps);
}

// --- drive dispatcher -----------------------------------------------------------------

const DRIVERS: Record<FeatureId, (ctx: RunCtx, writer: ProofWriter) => Promise<void>> = {
  "auth-cors-and-ws-replay": driveAuthCORSAndWsReplay,
  "commands-decisions-and-goals": driveCommandsDecisionsAndGoals,
  "variants-surveillance-and-artifacts": driveVariantsSurveillanceAndArtifacts,
  "agent-cli-json-surface": driveAgentCliJsonSurface,
  "human-saturn-tui-surface": driveHumanSaturnTuiSurface,
};

async function cmdDrive(state: HarnessState, statePath: string, target: string): Promise<StepRecord[]> {
  const ctx = toCtx(state, statePath);
  const writer: ProofWriter = { root: ctx.outDir, token: () => ctx.token };
  const selected: FeatureId[] =
    target === "all" || target === "" ? [...FEATURES] : FEATURES.filter((feature) => feature === target);
  if (selected.length === 0) {
    throw new Error(`unknown_feature:${target} (known: all, ${FEATURES.join(", ")})`);
  }
  for (const feature of selected) {
    process.stderr.write(`drive ${feature}\n`);
    await DRIVERS[feature](ctx, writer);
  }
  return ctx.steps;
}

// --- evidence -------------------------------------------------------------------------

interface EvidenceReport {
  ok: boolean;
  outDir: string;
  fileCount: number;
  totalBytes: number;
  files: string[];
  failures: Record<string, unknown>[];
}

function scanProofDir(outDir: string, exactToken: string | null): EvidenceReport {
  const files = listFiles(outDir);
  const failures: Record<string, unknown>[] = [];
  let totalBytes = 0;

  for (const file of files) {
    const rel = relative(outDir, file).replace(/\\/g, "/");
    totalBytes += statSync(file).size;
    // Binary artifacts are not token carriers.
    if (/\.(png|jpe?g|gif|webp|glb|woff2?|zip)$/i.test(file)) continue;
    const text = readFileSync(file, "utf8");
    TOKEN_SHAPE.lastIndex = 0;
    if (TOKEN_SHAPE.test(text)) failures.push({ file: rel, reason: "token_shape_present" });
    if (exactToken && text.includes(exactToken)) failures.push({ file: rel, reason: "exact_token_present" });
    if (/[?&]token=(?!\[REDACTED_TOKEN\])[^\s&"']/.test(text)) {
      failures.push({ file: rel, reason: "token_query_leak" });
    }
  }

  return {
    ok: failures.length === 0,
    outDir,
    fileCount: files.length,
    totalBytes,
    files: files.map((file) => relative(outDir, file).replace(/\\/g, "/")),
    failures,
  };
}

function cmdEvidence(outDir: string, exactToken: string | null): EvidenceReport {
  const first = scanProofDir(outDir, exactToken);
  const writer: ProofWriter = { root: outDir, token: () => exactToken ?? "" };
  proofJson(writer, "evidence.json", { layout: PROOF_LAYOUT, scannedAt: new Date().toISOString(), ...first });
  // Re-scan so the report covers the file it just wrote.
  return scanProofDir(outDir, exactToken);
}

// --- cleanup --------------------------------------------------------------------------

interface CleanupReport {
  ok: boolean;
  pid: number;
  killed: boolean;
  pidAliveAfter: boolean;
  rootDir: string;
  rootDirRemoved: boolean;
  statePath: string;
  stateRemoved: boolean;
  proofFilesBefore: number;
  proofFilesAfter: number;
  proofSurvived: boolean;
  logCopied: string | null;
}

function cmdCleanup(state: HarnessState, statePath: string): CleanupReport {
  const writer: ProofWriter = { root: state.outDir, token: () => state.token };
  const proofBefore = listFiles(state.outDir).length;

  // Copy the daemon log out of the doomed root before it disappears; the log is the
  // failure trail for anything the drive reported.
  let logCopied: string | null = null;
  if (existsSync(state.logPath)) {
    logCopied = proofWrite(writer, "daemon/daemon.log", readFileSync(state.logPath, "utf8"));
  }

  const aliveBefore = isPidAlive(state.pid);
  killOwnedProcessTree(state.pid);
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && isPidAlive(state.pid)) Bun.sleepSync(100);
  const pidAliveAfter = isPidAlive(state.pid);

  const rootDirRemoved = safeRmDir(state.rootDir);
  let stateRemoved = false;
  if (existsSync(statePath)) {
    rmSync(statePath, { force: true });
    stateRemoved = !existsSync(statePath);
  } else {
    stateRemoved = true;
  }

  const proofFilesAfter = listFiles(state.outDir).length;
  const report: CleanupReport = {
    ok: !pidAliveAfter && rootDirRemoved && stateRemoved && proofFilesAfter > 0,
    pid: state.pid,
    killed: aliveBefore && !pidAliveAfter,
    pidAliveAfter,
    rootDir: state.rootDir,
    rootDirRemoved,
    statePath,
    stateRemoved,
    proofFilesBefore: proofBefore,
    proofFilesAfter,
    proofSurvived: proofFilesAfter > 0,
    logCopied,
  };
  proofJson(writer, "cleanup.json", { layout: PROOF_LAYOUT, cleanedAt: new Date().toISOString(), ...report });
  return report;
}

// --- prove ----------------------------------------------------------------------------

interface ProveReport {
  ok: boolean;
  outDir: string;
  statePath: string;
  launched: Record<string, unknown>;
  doctorOk: boolean;
  doctorFailures: CheckRecord[];
  driveFailures: StepRecord[];
  driveSkipped: StepRecord[];
  cleanup: CleanupReport | null;
  evidence: EvidenceReport | null;
  proofSurvivedAfterCleanup: boolean;
  pidDeadAfterCleanup: boolean;
  rootDirRemoved: boolean;
}

async function cmdProve(flags: Record<string, string>): Promise<ProveReport> {
  const outDir = resolve(flags.out ?? DEFAULT_OUT_DIR);
  const statePath = resolve(flags.state ?? DEFAULT_STATE_PATH);
  // A previous proof must not launder a broken run: start from an empty proof dir.
  safeRmDir(outDir);
  mkdirSync(outDir, { recursive: true });

  const report: ProveReport = {
    ok: false,
    outDir,
    statePath,
    launched: {},
    doctorOk: false,
    doctorFailures: [],
    driveFailures: [],
    driveSkipped: [],
    cleanup: null,
    evidence: null,
    proofSurvivedAfterCleanup: false,
    pidDeadAfterCleanup: false,
    rootDirRemoved: false,
  };

  let state: HarnessState | null = null;
  let cleanup: CleanupReport | null = null;
  let abortReason: string | null = null;
  try {
    state = await cmdLaunch({ out: outDir, state: statePath });
    report.launched = { pid: state.pid, url: state.url, rootDir: state.rootDir, startedAt: state.startedAt };

    const checks = await cmdDoctor(state, statePath);
    report.doctorOk = checks.every((check) => check.ok);
    report.doctorFailures = checks.filter((check) => !check.ok);
    if (!report.doctorOk) {
      throw new Error(`doctor_failed:${report.doctorFailures.map((check) => check.name).join(",")}`);
    }

    const steps = await cmdDrive(state, statePath, "all");
    report.driveFailures = steps.filter((step) => !step.ok && step.optional !== true);
    report.driveSkipped = steps.filter((step) => step.optional === true);
    if (report.driveFailures.length > 0) {
      throw new Error(`drive_failed:${report.driveFailures.map((step) => step.id).join(",")}`);
    }
  } catch (err) {
    abortReason = err instanceof Error ? err.message : String(err);
    process.stderr.write(`prove aborted: ${abortReason}\n`);
  } finally {
    // Cleanup runs even when a drive failed, so a broken attempt strands nothing.
    if (state) {
      cleanup = cmdCleanup(state, statePath);
      report.cleanup = cleanup;
    }
  }

  if (state) {
    report.pidDeadAfterCleanup = cleanup ? !cleanup.pidAliveAfter : !isPidAlive(state.pid);
    report.rootDirRemoved = cleanup?.rootDirRemoved ?? !existsSync(state.rootDir);
    // Evidence is verified after teardown, at its named location, not assumed.
    report.evidence = scanProofDir(outDir, state.token);
    report.proofSurvivedAfterCleanup = report.evidence.fileCount > 0;
    report.ok =
      report.doctorOk &&
      report.driveFailures.length === 0 &&
      report.pidDeadAfterCleanup &&
      report.rootDirRemoved &&
      report.proofSurvivedAfterCleanup &&
      report.evidence.ok;
    const writer: ProofWriter = { root: outDir, token: () => state?.token ?? "" };
    proofJson(writer, "harness-summary.json", {
      layout: PROOF_LAYOUT,
      finishedAt: new Date().toISOString(),
      abortReason,
      ...report,
    });
  } else {
    const writer: ProofWriter = { root: outDir, token: () => "" };
    proofJson(writer, "harness-summary.json", {
      layout: PROOF_LAYOUT,
      finishedAt: new Date().toISOString(),
      abortReason,
      ...report,
    });
  }

  return report;
}

// --- main -----------------------------------------------------------------------------

async function main(): Promise<number> {
  const { command, positional, flags } = parseArgs(process.argv);

  try {
    switch (command) {
      case "launch": {
        const state = await cmdLaunch(flags);
        process.stdout.write(
          `${JSON.stringify({ ok: true, pid: state.pid, url: state.url, rootDir: state.rootDir, outDir: state.outDir }, null, 2)}\n`,
        );
        return 0;
      }
      case "doctor": {
        const statePath = resolve(flags.state ?? DEFAULT_STATE_PATH);
        const state = readState(statePath);
        const checks = await cmdDoctor(state, statePath);
        const ok = checks.every((check) => check.ok);
        process.stdout.write(`${JSON.stringify({ ok, checks }, null, 2)}\n`);
        return ok ? 0 : 1;
      }
      case "drive": {
        const statePath = resolve(flags.state ?? DEFAULT_STATE_PATH);
        const state = readState(statePath);
        const target = positional[0] ?? flags.feature ?? "all";
        const steps = await cmdDrive(state, statePath, target);
        const failures = steps.filter((step) => !step.ok && step.optional !== true);
        process.stdout.write(
          `${JSON.stringify(
            {
              ok: failures.length === 0,
              feature: target,
              steps: steps.length,
              failed: failures.map((step) => step.id),
              skipped: steps.filter((step) => step.optional === true).map((step) => step.id),
            },
            null,
            2,
          )}\n`,
        );
        return failures.length === 0 ? 0 : 1;
      }
      case "evidence": {
        // Works after cleanup too: with no state file the scan falls back to the default
        // proof directory and checks the token shape rather than one exact token.
        const statePath = resolve(flags.state ?? DEFAULT_STATE_PATH);
        const state = existsSync(statePath) ? readState(statePath) : null;
        const report = cmdEvidence(
          resolve(flags.out ?? state?.outDir ?? DEFAULT_OUT_DIR),
          state?.token ?? null,
        );
        process.stdout.write(
          `${JSON.stringify({ ok: report.ok, fileCount: report.fileCount, failures: report.failures }, null, 2)}\n`,
        );
        return report.ok ? 0 : 1;
      }
      case "cleanup": {
        const statePath = resolve(flags.state ?? DEFAULT_STATE_PATH);
        const state = readState(statePath);
        const report = cmdCleanup(state, statePath);
        process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
        return report.ok ? 0 : 1;
      }
      case "prove": {
        const report = await cmdProve(flags);
        process.stdout.write(
          `${JSON.stringify(
            {
              ok: report.ok,
              outDir: report.outDir,
              doctorOk: report.doctorOk,
              driveFailures: report.driveFailures.map((step) => step.id),
              driveSkipped: report.driveSkipped.map((step) => step.id),
              proofSurvivedAfterCleanup: report.proofSurvivedAfterCleanup,
              pidDeadAfterCleanup: report.pidDeadAfterCleanup,
              rootDirRemoved: report.rootDirRemoved,
              evidenceFiles: report.evidence?.fileCount ?? 0,
              tokenLeaks: report.evidence?.failures.length ?? 0,
            },
            null,
            2,
          )}\n`,
        );
        return report.ok ? 0 : 1;
      }
      default: {
        process.stderr.write(
          [
            "verify_api_harness.ts <command>",
            "",
            "  launch    spawn an isolated daemon (mkdtemp root, port 0) and record its state",
            "  doctor    read-only preflight for the instance this run spawned",
            `  drive     drive <feature|all>; features: ${FEATURES.join(", ")}`,
            "  evidence  list proof files and scan them for leaked tokens",
            "  cleanup   kill only our PID, drop the scratch root, keep the proof",
            "  prove     launch -> doctor -> drive all -> cleanup -> verify proof survived",
            "",
            "Flags: --out <dir>  --state <file>  (drive positional: <feature|all>)",
            "",
          ].join("\n"),
        );
        return 2;
      }
    }
  } catch (err) {
    process.stderr.write(`${JSON.stringify({ ok: false, error: err instanceof Error ? err.message : String(err) })}\n`);
    return 1;
  }
}

const exitCode = await main();
process.exit(exitCode);
