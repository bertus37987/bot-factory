import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:net";
import { basename, isAbsolute, join, resolve } from "node:path";
import type { PreviewSessionStatus, ProjectRecord } from "@bot-factory/shared";
import { newId } from "@bot-factory/shared";
import type { SecretScrubber } from "../config";
import { isPathStrictlyWithinRoot } from "../runtimes/nativeHttpRuntime";
import { attachManagedProcess, killProcessTreeSync, processGroupSpawnOptions } from "../runtimes/processTree";
import { buildSafeSpawnCommand } from "../runtimes/winSpawn";

export const PREVIEW_PORT_MIN = 14100;
export const PREVIEW_PORT_MAX = 14999;
const MAX_LOG_LINES = 1000;
const DEFAULT_HEALTH_TIMEOUT_MS = 10_000;

export interface PreviewLogEntry {
  cursor: number;
  stream: "stdout" | "stderr" | "system";
  line: string;
  ts: number;
}

export interface PreviewLogsResult {
  cursor: number;
  lines: PreviewLogEntry[];
}

export interface StartPreviewOptions {
  command?: string;
  url?: string;
  port?: number;
  cwd?: string;
  mode?: "embed" | "stream";
  readyTimeoutMs?: number;
}

interface ManagedPreviewSession {
  sessionId: string;
  projectId: string;
  url: string;
  port: number | null;
  cwd: string;
  mode: "embed" | "stream";
  running: boolean;
  pid: number | null;
  proc: ReturnType<typeof Bun.spawn> | null;
  logs: PreviewLogEntry[];
  logsCursor: number;
  disposed: boolean;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

const SAFE_PREVIEW_ENV_KEYS = new Set([
  "PATH",
  "PATHEXT",
  "HOME",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "TEMP",
  "TMP",
  "TMPDIR",
  "SYSTEMROOT",
  "WINDIR",
  "COMSPEC",
  "APPDATA",
  "LOCALAPPDATA",
  "PROGRAMFILES",
  "PROGRAMFILES(X86)",
  "PROGRAMDATA",
  "OS",
  "PROCESSOR_ARCHITECTURE",
  "NUMBER_OF_PROCESSORS",
  "USER",
  "USERNAME",
  "LANG",
  "LC_ALL",
  "TERM",
  "NODE_ENV",
  "BUN_INSTALL",
  "FORCE_COLOR",
  "NO_COLOR",
]);

/**
 * Validate that a preview URL uses http/https and strictly targets loopback.
 */
export function validateLoopbackUrl(rawUrl: string): URL {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new Error("invalid_preview_url: empty URL");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`invalid_preview_url: ${trimmed}`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`invalid_preview_url_protocol: ${parsed.protocol}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error("invalid_preview_url: credentials not allowed");
  }
  const host = parsed.hostname.toLowerCase();
  if (!LOOPBACK_HOSTS.has(host)) {
    throw new Error(`non_loopback_preview_url_blocked: ${parsed.hostname}`);
  }
  return parsed;
}

export function isLoopbackUrl(rawUrl: string): boolean {
  try {
    validateLoopbackUrl(rawUrl);
    return true;
  } catch {
    return false;
  }
}

function buildSafePreviewEnv(port: number | null): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {
    HOST: "127.0.0.1",
    BROWSER: "none",
  };
  if (port !== null) {
    env.PORT = String(port);
  }
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    const upper = k.toUpperCase();
    if (upper === "BOT_FACTORY_TOKEN") continue;
    if (SAFE_PREVIEW_ENV_KEYS.has(upper)) {
      env[k] = v;
    }
  }
  return env;
}

function parseCommandTokens(cmd: string): string[] | null {
  const tokens: string[] = [];
  let cur = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i];
    if (ch === undefined) continue;
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else if (ch === "\\" && quote === '"' && i + 1 < cmd.length && (cmd[i + 1] === '"' || cmd[i + 1] === "\\")) {
        cur += cmd[i + 1] ?? "";
        i += 1;
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/[|&;<>`$()\r\n]/.test(ch)) {
      return null;
    }
    if (/\s/.test(ch)) {
      if (cur.length > 0) {
        tokens.push(cur);
        cur = "";
      }
      continue;
    }
    cur += ch;
  }
  if (quote !== null) return null;
  if (cur.length > 0) tokens.push(cur);
  return tokens.length > 0 ? tokens : null;
}

function hashPortOffset(key: string): number {
  let hash = 2166136261;
  for (let i = 0; i < key.length; i++) {
    hash ^= key.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  const span = PREVIEW_PORT_MAX - PREVIEW_PORT_MIN + 1;
  return PREVIEW_PORT_MIN + ((hash >>> 0) % span);
}

async function isPortFreeOnLoopback(port: number): Promise<boolean> {
  return await new Promise<boolean>((resolvePort) => {
    const srv = createServer();
    srv.unref();
    srv.once("error", () => {
      resolvePort(false);
    });
    srv.listen(port, "127.0.0.1", () => {
      srv.close(() => resolvePort(true));
    });
  });
}

function detectPackageScriptCommand(cwd: string): { tokens: string[]; scriptName: string; scriptBody: string } | null {
  const pkgPath = join(cwd, "package.json");
  if (!existsSync(pkgPath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(pkgPath, "utf8")) as { scripts?: Record<string, unknown> };
    const scripts = parsed.scripts;
    if (!scripts || typeof scripts !== "object") return null;

    for (const candidate of ["dev", "preview", "start"]) {
      const val = scripts[candidate];
      if (typeof val !== "string" || !val.trim()) continue;
      if (existsSync(join(cwd, "bun.lock")) || existsSync(join(cwd, "bun.lockb"))) {
        return { tokens: ["bun", "run", candidate], scriptName: candidate, scriptBody: val };
      }
      if (existsSync(join(cwd, "pnpm-lock.yaml"))) {
        return { tokens: ["pnpm", "run", candidate], scriptName: candidate, scriptBody: val };
      }
      if (existsSync(join(cwd, "yarn.lock"))) {
        return { tokens: ["yarn", candidate], scriptName: candidate, scriptBody: val };
      }
      const pm = Bun.which("npm") ? "npm" : "bun";
      return { tokens: [pm, "run", candidate], scriptName: candidate, scriptBody: val };
    }
    return null;
  } catch {
    return null;
  }
}

function shouldInjectViteFlags(tokens: string[], scriptBody?: string): boolean {
  const joined = tokens.join(" ").toLowerCase();
  const bodyLower = (scriptBody ?? "").toLowerCase();
  if (joined.includes("vite") || bodyLower.includes("vite")) {
    return true;
  }
  const cmdBase = basename(tokens[0] ?? "").toLowerCase();
  if (
    (cmdBase === "npm" || cmdBase === "pnpm" || cmdBase === "bun" || cmdBase === "yarn") &&
    (tokens.includes("dev") || tokens.includes("preview"))
  ) {
    return !scriptBody || bodyLower.includes("vite");
  }
  return false;
}

function injectPortAndHostFlags(tokens: string[], port: number, scriptBody?: string): string[] {
  if (!shouldInjectViteFlags(tokens, scriptBody)) {
    return tokens;
  }
  const out = [...tokens];
  const hasPort = out.some((t) => t === "--port" || t.startsWith("--port="));
  const hasHost = out.some((t) => t === "--host" || t.startsWith("--host="));
  const hasStrict = out.includes("--strictPort");
  const extra: string[] = [];
  if (!hasPort) extra.push("--port", String(port));
  if (!hasHost) extra.push("--host", "127.0.0.1");
  if (!hasStrict) extra.push("--strictPort");
  if (extra.length === 0) return out;

  const cmdBase = basename(out[0] ?? "").toLowerCase();
  if ((cmdBase === "npm" || cmdBase === "pnpm") && !out.includes("--")) {
    out.push("--");
  }
  return [...out, ...extra];
}

export function resolveSafePreviewCwd(project: ProjectRecord, requestedCwd?: string): string {
  if (!requestedCwd?.trim()) {
    if (project.repoPath && existsSync(project.repoPath)) return resolve(project.repoPath);
    return resolve(project.rootPath);
  }
  const trimmed = requestedCwd.trim();
  if (trimmed.includes("\0") || trimmed.startsWith("\\\\") || trimmed.startsWith("//")) {
    throw new Error("preview_cwd_traversal_blocked");
  }
  if (!isAbsolute(trimmed)) {
    const repoCheck = project.repoPath ? isPathStrictlyWithinRoot(project.repoPath, trimmed) : { ok: false, absTarget: "" };
    if (repoCheck.ok && existsSync(repoCheck.absTarget)) return repoCheck.absTarget;
    const rootCheck = isPathStrictlyWithinRoot(project.rootPath, trimmed);
    if (rootCheck.ok && existsSync(rootCheck.absTarget)) return rootCheck.absTarget;
    throw new Error("preview_cwd_traversal_blocked");
  }
  const inRoot = isPathStrictlyWithinRoot(project.rootPath, trimmed);
  if (inRoot.ok) return inRoot.absTarget;
  const inRepo = project.repoPath ? isPathStrictlyWithinRoot(project.repoPath, trimmed) : { ok: false, absTarget: "" };
  if (inRepo.ok) return inRepo.absTarget;
  throw new Error("preview_cwd_traversal_blocked");
}

/**
 * Supervises loopback-only (`127.0.0.1`) dev servers per project with
 * deterministic `14100-14999` port allocation, Win32 Job Object attachment,
 * bounded 1000-line log ring buffers, and deterministic cleanup on dispose.
 */
export class DevServerManager {
  private readonly sessions = new Map<string, ManagedPreviewSession>();
  private readonly allocatedPorts = new Set<number>();

  constructor(private readonly scrubber?: SecretScrubber) {}

  private scrub(text: string): string {
    return this.scrubber ? this.scrubber.scrub(text) : text;
  }

  private appendLog(session: ManagedPreviewSession, stream: PreviewLogEntry["stream"], rawLine: string): void {
    const clean = this.scrub(rawLine).replace(/\r+$/, "");
    if (!clean) return;
    session.logsCursor += 1;
    session.logs.push({
      cursor: session.logsCursor,
      stream,
      line: clean,
      ts: Date.now(),
    });
    if (session.logs.length > MAX_LOG_LINES) {
      session.logs.splice(0, session.logs.length - MAX_LOG_LINES);
    }
  }

  private pumpStreamLogs(
    session: ManagedPreviewSession,
    stream: ReadableStream<Uint8Array> | number | null | undefined,
    kind: "stdout" | "stderr",
  ): void {
    if (!stream || typeof stream === "number") return;
    const reader = stream.getReader();
    const decoder = new TextDecoder();
    let carry = "";
    void (async () => {
      try {
        while (!session.disposed) {
          const { value, done } = await reader.read();
          if (done) break;
          if (!value) continue;
          carry += decoder.decode(value, { stream: true });
          const parts = carry.split(/\n/);
          carry = parts.pop() ?? "";
          for (const line of parts) {
            this.appendLog(session, kind, line);
          }
        }
        carry += decoder.decode();
        if (carry.trim()) {
          this.appendLog(session, kind, carry);
        }
      } catch {
        // Stream closed during shutdown
      } finally {
        try {
          reader.releaseLock();
        } catch {
          // Ignore lock release failure
        }
      }
    })();
  }

  public async allocatePort(projectId: string, cwd: string, requestedPort?: number): Promise<number> {
    if (requestedPort !== undefined) {
      if (!Number.isInteger(requestedPort) || requestedPort < 1 || requestedPort > 65535) {
        throw new Error(`invalid_preview_port: ${requestedPort}`);
      }
      this.allocatedPorts.add(requestedPort);
      return requestedPort;
    }

    const span = PREVIEW_PORT_MAX - PREVIEW_PORT_MIN + 1;
    const startPort = hashPortOffset(`${projectId}:${resolve(cwd)}`);
    for (let offset = 0; offset < span; offset++) {
      const candidate = PREVIEW_PORT_MIN + ((startPort - PREVIEW_PORT_MIN + offset) % span);
      if (this.allocatedPorts.has(candidate)) continue;
      if (await isPortFreeOnLoopback(candidate)) {
        this.allocatedPorts.add(candidate);
        return candidate;
      }
    }
    throw new Error("no_free_preview_port_available");
  }

  public async probeHealth(url: string, timeoutMs = 1500): Promise<{ ok: boolean; status?: number; error?: string }> {
    let parsed: URL;
    try {
      parsed = validateLoopbackUrl(url);
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
    try {
      const res = await fetch(parsed.toString(), {
        method: "GET",
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
      });
      return { ok: res.status < 500, status: res.status };
    } catch (err) {
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  private async waitForHealth(session: ManagedPreviewSession, timeoutMs: number): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    while (!session.disposed && Date.now() < deadline) {
      if (session.proc && session.proc.exitCode !== null) {
        return false;
      }
      const probe = await this.probeHealth(session.url, 600);
      if (probe.ok) {
        return true;
      }
      await new Promise((r) => setTimeout(r, 150));
    }
    return false;
  }

  public async startPreview(project: ProjectRecord, opts: StartPreviewOptions = {}): Promise<PreviewSessionStatus> {
    // Stop any previous active session for this project first so ports and PIDs never leak.
    await this.stopPreview(project.id);

    const mode: "embed" | "stream" = opts.mode === "embed" ? "embed" : "stream";
    const cwd = resolveSafePreviewCwd(project, opts.cwd);

    // Case 1: Explicit loopback URL without a spawn command (external dev server attach)
    if (opts.url && !opts.command) {
      const parsedUrl = validateLoopbackUrl(opts.url);
      const inferredPort = parsedUrl.port
        ? Number.parseInt(parsedUrl.port, 10)
        : parsedUrl.protocol === "https:"
          ? 443
          : 80;
      const session: ManagedPreviewSession = {
        sessionId: newId("prv"),
        projectId: project.id,
        url: parsedUrl.toString(),
        port: Number.isFinite(inferredPort) ? inferredPort : null,
        cwd,
        mode,
        running: true,
        pid: null,
        proc: null,
        logs: [],
        logsCursor: 0,
        disposed: false,
      };
      this.sessions.set(project.id, session);
      const health = await this.probeHealth(session.url, 1000);
      this.appendLog(
        session,
        "system",
        health.ok
          ? `Attached loopback preview URL ${session.url} (HTTP ${health.status ?? 200})`
          : `Attached loopback preview URL ${session.url} (probe: ${health.error ?? `HTTP ${health.status ?? 0}`})`,
      );
      return this.toStatus(session);
    }

    // Case 2: Spawn command (explicit or auto-detected from package.json)
    let baseTokens: string[] | null = null;
    let scriptBody: string | undefined;
    let usesShellCommand = false;
    const rawCommand = opts.command?.trim() ?? "";

    if (rawCommand) {
      if (rawCommand.includes("\0")) {
        throw new Error("unsafe_preview_command_nul");
      }
      baseTokens = parseCommandTokens(rawCommand);
      if (!baseTokens) {
        usesShellCommand = true;
      }
    } else {
      const detected = detectPackageScriptCommand(cwd);
      if (!detected) {
        if (process.env.BOT_FACTORY_OFFLINE_MOCK === "1") {
          const mockPort = await this.allocatePort(project.id, cwd, opts.port);
          const mockUrl = opts.url ? validateLoopbackUrl(opts.url).toString() : `http://127.0.0.1:${mockPort}/`;
          const session: ManagedPreviewSession = {
            sessionId: newId("prv"),
            projectId: project.id,
            url: mockUrl,
            port: mockPort,
            cwd,
            mode,
            running: true,
            pid: null,
            proc: null,
            logs: [],
            logsCursor: 0,
            disposed: false,
          };
          this.sessions.set(project.id, session);
          this.appendLog(session, "system", `Offline mock preview session started at ${mockUrl}`);
          return this.toStatus(session);
        }
        throw new Error(`no_preview_command_or_url: no dev/preview/start script found in ${cwd}`);
      }
      baseTokens = detected.tokens;
      scriptBody = detected.scriptBody;
    }

    const allocatedPort = await this.allocatePort(project.id, cwd, opts.port);
    const targetUrl = opts.url ? validateLoopbackUrl(opts.url).toString() : `http://127.0.0.1:${allocatedPort}/`;

    let argv: string[];
    let usesCmdShell = false;
    let windowsVerbatimArguments = false;
    if (usesShellCommand) {
      argv =
        process.platform === "win32"
          ? ["cmd.exe", "/d", "/s", "/c", `"${rawCommand}"`]
          : ["/bin/sh", "-c", rawCommand];
      usesCmdShell = process.platform === "win32";
      windowsVerbatimArguments = process.platform === "win32";
    } else {
      const finalTokens = injectPortAndHostFlags(baseTokens ?? [], allocatedPort, scriptBody);
      const first = finalTokens[0];
      if (!first) {
        throw new Error("empty_preview_command");
      }
      const safe = buildSafeSpawnCommand(first, finalTokens.slice(1));
      argv = safe.argv;
      usesCmdShell = safe.usesCmdShell;
      windowsVerbatimArguments = Boolean(safe.windowsVerbatimArguments);
    }

    const session: ManagedPreviewSession = {
      sessionId: newId("prv"),
      projectId: project.id,
      url: targetUrl,
      port: allocatedPort,
      cwd,
      mode,
      running: true,
      pid: null,
      proc: null,
      logs: [],
      logsCursor: 0,
      disposed: false,
    };

    const spawnOpts: Record<string, unknown> = {
      cwd,
      env: buildSafePreviewEnv(allocatedPort),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      ...processGroupSpawnOptions(),
    };
    if (usesCmdShell && windowsVerbatimArguments) {
      spawnOpts.windowsVerbatimArguments = true;
    }

    let proc: ReturnType<typeof Bun.spawn>;
    try {
      proc = Bun.spawn(argv, spawnOpts as Parameters<typeof Bun.spawn>[1]);
    } catch (err) {
      this.allocatedPorts.delete(allocatedPort);
      throw new Error(`preview_spawn_failed: ${this.scrub(err instanceof Error ? err.message : String(err))}`);
    }

    session.proc = proc;
    session.pid = proc.pid ?? null;
    attachManagedProcess(proc, `preview:${project.id}`, {
      exeHint: basename(argv[0] ?? ""),
    });
    this.sessions.set(project.id, session);
    this.appendLog(session, "system", `Spawned preview server (${session.pid ?? "unknown"}) at ${session.url}`);

    this.pumpStreamLogs(session, proc.stdout, "stdout");
    this.pumpStreamLogs(session, proc.stderr, "stderr");

    void proc.exited.then((code) => {
      session.running = false;
      if (session.port !== null) {
        this.allocatedPorts.delete(session.port);
      }
      this.appendLog(session, "system", `Preview process exited with code ${code}`);
    });

    const readyTimeout = opts.readyTimeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS;
    if (readyTimeout > 0) {
      const healthy = await this.waitForHealth(session, readyTimeout);
      if (healthy) {
        this.appendLog(session, "system", `Health probe passed for ${session.url}`);
      } else if (session.proc.exitCode !== null) {
        session.running = false;
      } else {
        this.appendLog(session, "system", `Health probe timed out after ${readyTimeout}ms; server still running`);
      }
    }

    return this.toStatus(session);
  }

  public stopPreviewSync(projectId: string, sessionId?: string): PreviewSessionStatus | null {
    const session = this.sessions.get(projectId);
    if (!session) return null;
    if (sessionId && session.sessionId !== sessionId) {
      return this.toStatus(session);
    }
    session.disposed = true;
    session.running = false;
    if (session.proc) {
      try {
        killProcessTreeSync(session.proc);
      } catch {
        // Best-effort process-tree kill
      }
    }
    if (session.port !== null) {
      this.allocatedPorts.delete(session.port);
    }
    this.appendLog(session, "system", "Preview session stopped");
    return this.toStatus(session);
  }

  public async stopPreview(projectId: string, sessionId?: string): Promise<PreviewSessionStatus | null> {
    const session = this.sessions.get(projectId);
    if (!session) return null;
    if (sessionId && session.sessionId !== sessionId) {
      return this.toStatus(session);
    }
    const status = this.stopPreviewSync(projectId, sessionId);
    if (session.proc?.exited) {
      await Promise.race([session.proc.exited, new Promise((r) => setTimeout(r, 1000))]).catch(() => {});
    }
    return status;
  }

  public getStatus(projectId: string): PreviewSessionStatus | null {
    const session = this.sessions.get(projectId);
    return session ? this.toStatus(session) : null;
  }

  public getLogsSince(projectId: string, cursor = 0): PreviewLogsResult {
    const session = this.sessions.get(projectId);
    if (!session) {
      return { cursor: 0, lines: [] };
    }
    const minCursor = Number.isFinite(cursor) ? Math.max(0, Math.trunc(cursor)) : 0;
    return {
      cursor: session.logsCursor,
      lines: session.logs.filter((entry) => entry.cursor > minCursor),
    };
  }

  public getRegisteredPort(projectId: string): number | null {
    const session = this.sessions.get(projectId);
    if (!session?.running) return null;
    return session.port;
  }

  public getActiveUrl(projectId: string): string | null {
    const session = this.sessions.get(projectId);
    if (!session?.running) return null;
    return session.url;
  }

  public disposeSync(): void {
    for (const projectId of [...this.sessions.keys()]) {
      this.stopPreviewSync(projectId);
    }
  }

  public async dispose(): Promise<void> {
    await Promise.all([...this.sessions.keys()].map((projectId) => this.stopPreview(projectId)));
  }

  private toStatus(session: ManagedPreviewSession): PreviewSessionStatus {
    return {
      sessionId: session.sessionId,
      projectId: session.projectId,
      url: session.url,
      mode: session.mode,
      running: session.running,
      pid: session.pid,
      logsCursor: session.logsCursor,
    };
  }
}
