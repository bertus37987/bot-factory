/**
 * Daemon connection resolution for the agent-facing CLI.
 *
 * An agent shell has no idea where the daemon is or which token it minted, so this
 * module answers three questions deterministically:
 *
 * 1. URL — explicit flag, then `BOT_FACTORY_URL`, then the loopback default.
 * 2. Token — explicit flag, then `BOT_FACTORY_TOKEN`, then the daemon's own
 *    `system/.daemon-token` file under a root it can actually find.
 * 3. Liveness — one `/api/health` probe with a hard timeout. When nothing answers on
 *    the default loopback origin, a local daemon may be spawned detached and polled
 *    until healthy, then the token is re-read because a first boot writes it.
 *
 * Invariants:
 * - No token ever reaches stdout, stderr or an exception message. Only paths and URLs
 *   are echoed.
 * - No URL userinfo either: `redactDaemonUrl` strips `user:password@` before a URL is
 *   returned or echoed, so a credential pasted into `--daemon` cannot leak.
 * - A spawned daemon that never answers health is killed, so a failed cold start
 *   cannot leave an orphan process behind.
 * - Nothing here throws. A failed spawn or probe degrades to `startedLocalDaemon: false`
 *   and leaves the caller to decide; only a real request can fail, and the CLI maps that.
 * - Auto-spawn only ever targets the default loopback origin. Pointing the CLI at a
 *   remote daemon must never start a second local one.
 */

import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { type BotFactoryClient, createBotFactoryClient } from "@bot-factory/shared";

/** Loopback origin the daemon binds by default. */
export const DEFAULT_DAEMON_URL = "http://127.0.0.1:4310";

/** `/api/health` probe budget. Long enough for a warm daemon, short enough to fail fast. */
const HEALTH_TIMEOUT_MS = 1_500;

/** Total budget for a spawned daemon to answer, including a cold `bun` start and schema migration. */
const AUTOSTART_TIMEOUT_MS = 8_000;

/** Probe interval while waiting on a spawned daemon. */
const AUTOSTART_POLL_MS = 250;

/** Grace before a detached child is treated as dead and its token re-read from disk. */
const AUTOSTART_SETTLE_MS = 600;

/** A daemon token file is a short random string; anything larger is not one. */
const TOKEN_MAX_BYTES = 4_096;

export interface DaemonConnectionOptions {
  /** Explicit origin, e.g. `http://127.0.0.1:4310`. */
  daemonUrl?: string;
  /** Explicit session token. Never logged. */
  token?: string;
  /** Defaults to true. `false` forbids spawning a local daemon. */
  autoStart?: boolean;
}

export interface DaemonConnection {
  url: string;
  /** Null when no token could be resolved; the daemon will reject authenticated routes. */
  token: string | null;
  client: BotFactoryClient;
  /** True only when this call spawned the daemon it is talking to. */
  startedLocalDaemon: boolean;
  /** Kills the daemon this call spawned. Absent when none was started. */
  stopLocalDaemon?: () => void;
}

interface TokenFile {
  token: string;
  path: string;
}

interface LocalDaemonLaunch {
  entryPath: string;
  /** Root the child must use. Null keeps the daemon's own default (`~/bot-factory`). */
  rootDir: string | null;
}

function firstNonEmpty(...values: Array<string | undefined | null>): string | undefined {
  for (const value of values) {
    const trimmed = value?.trim();
    if (trimmed) return trimmed;
  }
  return undefined;
}

/**
 * Removes `user:password@` from an authority without a full URL parse, so a value
 * that does not parse still cannot carry a secret out of this module.
 */
function stripUserinfoTextual(raw: string): string {
  const schemeEnd = raw.indexOf("://");
  const authorityStart = schemeEnd === -1 ? 0 : schemeEnd + 3;
  const pathStart = raw.indexOf("/", authorityStart);
  const authority = pathStart === -1 ? raw.slice(authorityStart) : raw.slice(authorityStart, pathStart);
  const at = authority.lastIndexOf("@");
  if (at === -1) return raw;
  const tail = pathStart === -1 ? "" : raw.slice(pathStart);
  return `${raw.slice(0, authorityStart)}${authority.slice(at + 1)}${tail}`;
}

/**
 * Returns a daemon URL that is safe to print.
 *
 * A URL may carry `https://user:password@host:port` userinfo; that value must never
 * reach stdout, stderr, a JSON payload or an exception message. The userinfo is
 * dropped entirely — authentication goes through the bearer token, never the URL.
 *
 * Both passes run on purpose: `new URL` handles percent-encoded userinfo, while the
 * textual pass also covers values that parse as something other than a URL (a bare
 * `user:pass@host:port` reads as the `user:` scheme) or do not parse at all.
 */
export function redactDaemonUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) return "";
  let withoutUserinfo = trimmed;
  try {
    const parsed = new URL(trimmed);
    if (parsed.username || parsed.password) {
      parsed.username = "";
      parsed.password = "";
      withoutUserinfo = parsed.toString();
    }
  } catch {
    // Not parseable: the textual pass below still removes any userinfo.
  }
  return stripUserinfoTextual(withoutUserinfo).replace(/\/+$/, "");
}

/** Strips userinfo, then a single trailing slash so URL joins stay predictable. */
function normalizeUrl(raw: string): string {
  return redactDaemonUrl(raw);
}

function readTokenFile(path: string): TokenFile | null {
  try {
    if (!existsSync(path)) return null;
    const raw = readFileSync(path, "utf8").trim();
    if (!raw || raw.length > TOKEN_MAX_BYTES) return null;
    return { token: raw, path };
  } catch {
    return null;
  }
}

/**
 * Walks up from this file looking for the repository that owns `apps/daemon`, so a
 * source checkout can be started even when the CLI runs through a symlinked bin.
 */
export function resolveRepoRoot(): string | null {
  let current = resolve(import.meta.dir);
  for (let depth = 0; depth < 8; depth += 1) {
    if (existsSync(join(current, "apps", "daemon", "src", "index.ts"))) return current;
    const parent = resolve(current, "..");
    if (parent === current) return null;
    current = parent;
  }
  return null;
}

/** Roots that may hold `system/.daemon-token`, most specific first. */
function candidateRoots(repoRoot: string | null): string[] {
  const roots: string[] = [];
  const envRoot = firstNonEmpty(process.env.BOT_FACTORY_ROOT);
  if (envRoot) roots.push(resolve(envRoot));
  roots.push(join(homedir(), "bot-factory"));
  if (repoRoot) roots.push(join(repoRoot, ".dev-runtime"));
  return [...new Set(roots)];
}

function discoverToken(repoRoot: string | null): TokenFile | null {
  for (const root of candidateRoots(repoRoot)) {
    const found = readTokenFile(join(root, "system", ".daemon-token"));
    if (found) return found;
  }
  return null;
}

/** True only for the default local origin, the single case where spawning is allowed. */
function isDefaultLocalUrl(url: string): boolean {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:") return false;
    const host = parsed.hostname;
    const isLoopback = host === "127.0.0.1" || host === "localhost" || host === "[::1]" || host === "::1";
    return isLoopback && parsed.port === "4310";
  } catch {
    return false;
  }
}

async function probeHealth(url: string, token: string | null): Promise<boolean> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), HEALTH_TIMEOUT_MS);
  try {
    const response = await fetch(`${url}/api/health`, {
      method: "GET",
      headers: token ? { authorization: `Bearer ${token}`, "x-bf-token": token } : {},
      signal: controller.signal,
    });
    return response.ok;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

async function sleep(ms: number): Promise<void> {
  await new Promise<void>((done) => {
    setTimeout(done, ms);
  });
}

async function waitForHealth(url: string, token: string | null, budgetMs: number): Promise<boolean> {
  const deadline = Date.now() + budgetMs;
  while (Date.now() < deadline) {
    if (await probeHealth(url, token)) return true;
    await sleep(AUTOSTART_POLL_MS);
  }
  return probeHealth(url, token);
}

/**
 * Picks the entry point to run. A root pointing at the repository's `.dev-runtime`
 * uses the isolated launcher, which pins `BOT_FACTORY_ROOT` itself; any other root
 * runs the plain daemon entry with that root exported.
 */
function resolveLaunch(repoRoot: string): LocalDaemonLaunch | null {
  const daemonEntry = join(repoRoot, "apps", "daemon", "src", "index.ts");
  const devEntry = join(repoRoot, "apps", "daemon", "src", "cli", "devIsolated.ts");
  const devRoot = join(repoRoot, ".dev-runtime");
  const envRoot = firstNonEmpty(process.env.BOT_FACTORY_ROOT);
  const wantsDevRoot = envRoot !== undefined && resolve(envRoot) === resolve(devRoot);

  if (wantsDevRoot && existsSync(devEntry)) return { entryPath: devEntry, rootDir: devRoot };
  if (existsSync(daemonEntry)) return { entryPath: daemonEntry, rootDir: envRoot ? resolve(envRoot) : null };
  if (existsSync(devEntry)) return { entryPath: devEntry, rootDir: devRoot };
  return null;
}

function spawnLocalDaemon(repoRoot: string, launch: LocalDaemonLaunch): ChildProcess | null {
  const bunBinary = /bun/i.test(process.execPath ?? "") ? process.execPath : "bun";
  try {
    const child = spawn(bunBinary, [launch.entryPath], {
      cwd: repoRoot,
      env: { ...process.env, ...(launch.rootDir ? { BOT_FACTORY_ROOT: launch.rootDir } : {}) },
      detached: true,
      stdio: "ignore",
      windowsHide: true,
    });
    // A failed spawn surfaces as an async error event; the health probe is the real verdict.
    child.on("error", () => {});
    child.unref();
    return child;
  } catch {
    return null;
  }
}

function stopChild(child: ChildProcess): void {
  try {
    child.kill();
  } catch {
    // Already gone; nothing to clean up.
  }
}

/**
 * Resolves the daemon this CLI should talk to, spawning a local one when allowed.
 *
 * The returned client is ready to use; callers get exit-code 3 semantics from a
 * transport failure rather than from anything this function reports.
 */
export async function resolveDaemonConnection(options: DaemonConnectionOptions = {}): Promise<DaemonConnection> {
  const url = normalizeUrl(firstNonEmpty(options.daemonUrl, process.env.BOT_FACTORY_URL) ?? DEFAULT_DAEMON_URL);
  const explicitToken = firstNonEmpty(options.token, process.env.BOT_FACTORY_TOKEN);
  const repoRoot = resolveRepoRoot();

  let token = explicitToken ?? discoverToken(repoRoot)?.token ?? null;
  let startedLocalDaemon = false;
  let child: ChildProcess | null = null;

  const healthy = await probeHealth(url, token);
  if (!healthy && options.autoStart !== false && isDefaultLocalUrl(url) && repoRoot) {
    const launch = resolveLaunch(repoRoot);
    if (launch) {
      child = spawnLocalDaemon(repoRoot, launch);
      if (child) {
        const cameUp = await waitForHealth(url, token, AUTOSTART_TIMEOUT_MS);
        if (cameUp) {
          startedLocalDaemon = true;
          // A first boot writes `.daemon-token` after the socket opens, so re-read it.
          if (!explicitToken) {
            await sleep(AUTOSTART_SETTLE_MS);
            const reread = discoverToken(repoRoot);
            if (reread) token = reread.token;
          }
        } else {
          // A detached child that never answered health is an orphan: kill it before
          // returning, otherwise a failed cold start leaks a daemon on the port.
          stopChild(child);
          child = null;
        }
      }
    }
  }

  const spawned = child;
  return {
    url,
    token,
    client: createBotFactoryClient({ baseUrl: url, ...(token ? { token } : {}) }),
    startedLocalDaemon,
    ...(startedLocalDaemon && spawned ? { stopLocalDaemon: () => stopChild(spawned) } : {}),
  };
}
