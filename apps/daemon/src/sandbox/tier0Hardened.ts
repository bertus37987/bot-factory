import { basename } from "node:path";
import { isPathStrictlyWithinRoot } from "../runtimes/nativeHttpRuntime";
import { attachManagedProcess, killProcessTreeSync, processGroupSpawnOptions } from "../runtimes/processTree";
import { buildSafeSpawnCommand } from "../runtimes/winSpawn";
import type { SandboxCapabilities, SandboxExecRequest, SandboxExecResult, SandboxProvider } from "./types";

const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_MAX_OUTPUT_CHARS = 64_000;

const SAFE_SANDBOX_ENV_KEYS = new Set([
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
  "LANG",
  "LC_ALL",
  "TERM",
  "COLORTERM",
  "FORCE_COLOR",
  "NO_COLOR",
  "CI",
  "TZ",
  "NODE_ENV",
  "BUN_INSTALL",
  "CARGO_HOME",
  "RUSTUP_HOME",
  "GOPATH",
  "GOROOT",
]);

const FORBIDDEN_SECRET_ENV_KEYS = new Set([
  "BOT_FACTORY_TOKEN",
  "BOT_FACTORY_SECRETS",
  "OPENAI_API_KEY",
  "ANTHROPIC_API_KEY",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "MISTRAL_API_KEY",
  "COHERE_API_KEY",
  "GROQ_API_KEY",
  "DEEPSEEK_API_KEY",
  "OPENROUTER_API_KEY",
  "XAI_API_KEY",
  "TOGETHER_API_KEY",
  "FIREWORKS_API_KEY",
  "PERPLEXITY_API_KEY",
  "REPLICATE_API_TOKEN",
  "HUGGINGFACE_API_KEY",
  "HF_TOKEN",
  "AZURE_OPENAI_API_KEY",
  "AWS_ACCESS_KEY_ID",
  "AWS_SECRET_ACCESS_KEY",
  "AWS_SESSION_TOKEN",
  "GITHUB_TOKEN",
  "GH_TOKEN",
  "NPM_TOKEN",
  "SLACK_BOT_TOKEN",
  "DATABASE_URL",
]);

const FORBIDDEN_SECRET_ENV_PATTERN =
  /(?:^|_)(?:API_KEY|SECRET|SECRET_KEY|PRIVATE_KEY|ACCESS_KEY|AUTH_TOKEN|BOT_FACTORY_TOKEN|PASSWORD|PASSWD|CREDENTIALS?)$/i;

export function isForbiddenSandboxEnvKey(key: string): boolean {
  const upper = key.trim().toUpperCase();
  if (!upper) return true;
  if (FORBIDDEN_SECRET_ENV_KEYS.has(upper)) return true;
  if (upper.startsWith("BOT_FACTORY_") && upper !== "BOT_FACTORY_CREDENTIAL_TOKEN" && upper !== "BOT_FACTORY_NETWORK_MODE") {
    return true;
  }
  return FORBIDDEN_SECRET_ENV_PATTERN.test(upper);
}

export function buildScrubbedSandboxEnv(
  requestEnv?: Record<string, string>,
  opts?: {
    networkMode?: "none" | "egress_proxy";
    egressProxyUrl?: string;
    credentialToken?: string;
    extraSafeKeys?: readonly string[];
  },
): Record<string, string> {
  const env: Record<string, string> = {};
  const extraAllowed = new Set((opts?.extraSafeKeys ?? []).map((k) => k.toUpperCase()));

  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    if (isForbiddenSandboxEnvKey(k)) continue;
    const upper = k.toUpperCase();
    if (SAFE_SANDBOX_ENV_KEYS.has(upper) || extraAllowed.has(upper)) {
      env[k] = v;
    }
  }

  if (requestEnv) {
    for (const [k, v] of Object.entries(requestEnv)) {
      if (typeof v !== "string") continue;
      if (isForbiddenSandboxEnvKey(k)) continue;
      env[k] = v;
    }
  }

  if (opts?.credentialToken) {
    env.BOT_FACTORY_CREDENTIAL_TOKEN = opts.credentialToken;
  }

  if (opts?.networkMode === "egress_proxy" && opts.egressProxyUrl) {
    env.BOT_FACTORY_NETWORK_MODE = "egress_proxy";
    env.HTTP_PROXY = opts.egressProxyUrl;
    env.HTTPS_PROXY = opts.egressProxyUrl;
    env.http_proxy = opts.egressProxyUrl;
    env.https_proxy = opts.egressProxyUrl;
    env.NO_PROXY = "127.0.0.1,localhost,::1";
    env.no_proxy = "127.0.0.1,localhost,::1";
  } else if (opts?.networkMode === "none") {
    env.BOT_FACTORY_NETWORK_MODE = "none";
  }

  return env;
}

export function resolveWorktreeBoundedCwd(cwd: string, worktreeRoot?: string): string {
  if (!worktreeRoot) return cwd;
  const check = isPathStrictlyWithinRoot(worktreeRoot, cwd);
  if (!check.ok) {
    throw new Error(`sandbox_cwd_outside_worktree: "${cwd}" escapes "${worktreeRoot}"`);
  }
  return check.absTarget;
}

export interface SpawnResolvedOptions {
  command: string;
  args?: string[];
  cwd: string;
  env: Record<string, string>;
  timeoutMs?: number;
  stdin?: string;
  maxOutputChars?: number;
  label?: string;
}

export interface SpawnResolvedOutput {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  durationMs: number;
}

export async function spawnResolvedCommand(opts: SpawnResolvedOptions): Promise<SpawnResolvedOutput> {
  const startedAt = Date.now();
  const args = opts.args ?? [];
  const timeoutMs =
    typeof opts.timeoutMs === "number" && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
      ? Math.trunc(opts.timeoutMs)
      : DEFAULT_TIMEOUT_MS;
  const maxOutputChars =
    typeof opts.maxOutputChars === "number" && Number.isFinite(opts.maxOutputChars) && opts.maxOutputChars > 0
      ? Math.trunc(opts.maxOutputChars)
      : DEFAULT_MAX_OUTPUT_CHARS;

  let safeCmd: ReturnType<typeof buildSafeSpawnCommand>;
  try {
    safeCmd = buildSafeSpawnCommand(opts.command, args);
  } catch (err) {
    return {
      exitCode: -1,
      stdout: "",
      stderr: err instanceof Error ? err.message : "unsafe_spawn_command",
      timedOut: false,
      durationMs: Date.now() - startedAt,
    };
  }

  const spawnOpts: Record<string, unknown> = {
    cwd: opts.cwd,
    env: opts.env,
    stdin: opts.stdin !== undefined ? new Blob([opts.stdin]) : "ignore",
    stdout: "pipe",
    stderr: "pipe",
    ...processGroupSpawnOptions(),
  };
  if (safeCmd.windowsVerbatimArguments) {
    spawnOpts.windowsVerbatimArguments = true;
  }

  let proc: ReturnType<typeof Bun.spawn>;
  try {
    proc = Bun.spawn(safeCmd.argv, spawnOpts as Parameters<typeof Bun.spawn>[1]);
  } catch (err) {
    return {
      exitCode: -1,
      stdout: "",
      stderr: err instanceof Error ? err.message : "spawn_failed",
      timedOut: false,
      durationMs: Date.now() - startedAt,
    };
  }

  attachManagedProcess(proc, opts.label ?? `sandbox:${basename(opts.command)}`, {
    exeHint: basename(safeCmd.argv[0] ?? opts.command),
  });

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    killProcessTreeSync(proc);
  }, timeoutMs);

  try {
    const [exitCode, stdoutRaw, stderrRaw] = await Promise.all([
      proc.exited,
      proc.stdout && typeof proc.stdout !== "number" ? new Response(proc.stdout).text() : Promise.resolve(""),
      proc.stderr && typeof proc.stderr !== "number" ? new Response(proc.stderr).text() : Promise.resolve(""),
    ]);

    const stdout = stdoutRaw.slice(0, maxOutputChars);
    const stderr = stderrRaw.slice(0, maxOutputChars);
    return {
      exitCode: timedOut ? -1 : exitCode,
      stdout,
      stderr: timedOut ? `${stderr}\nsandbox_exec_timeout_${timeoutMs}ms`.trim() : stderr,
      timedOut,
      durationMs: Date.now() - startedAt,
    };
  } finally {
    clearTimeout(timer);
  }
}

export interface Tier0HardenedOptions {
  worktreeRoot?: string;
  egressProxyUrl?: string;
  defaultTimeoutMs?: number;
}

/**
 * Tier 0 Hardened Host Process Sandbox:
 * - Resolves commands & Windows `.cmd`/`.bat` shims safely via `winSpawn.ts`
 * - Enforces Win32 Job Object / POSIX process-group cleanup via `processTree.ts`
 * - Scrubs all raw API keys, `BOT_FACTORY_TOKEN`, and secret env vars
 * - Enforces `isPathStrictlyWithinRoot` boundary when `worktreeRoot` is given
 */
export class Tier0HardenedSandboxProvider implements SandboxProvider {
  public readonly tier = "tier0_hardened" as const;
  public readonly name = "Tier 0 Hardened Process Sandbox";

  constructor(private readonly options?: Tier0HardenedOptions) {}

  public async probe(): Promise<SandboxCapabilities> {
    return {
      tier: this.tier,
      available: true,
      supportsNetworkIsolation: false,
      supportsFilesystemIsolation: Boolean(this.options?.worktreeRoot),
      supportsProcessTreeKill: true,
      supportedNetworkModes: ["none", "egress_proxy"],
      details: {
        platform: process.platform,
        winJobObjectEnabled: process.platform === "win32",
        worktreeRootBound: Boolean(this.options?.worktreeRoot),
      },
    };
  }

  public async exec(req: SandboxExecRequest): Promise<SandboxExecResult> {
    const worktreeRoot = req.worktreeRoot ?? this.options?.worktreeRoot;
    const boundedCwd = resolveWorktreeBoundedCwd(req.cwd, worktreeRoot);
    const env = buildScrubbedSandboxEnv(req.env, {
      networkMode: req.networkMode ?? "none",
      egressProxyUrl: req.egressProxyUrl ?? this.options?.egressProxyUrl,
      credentialToken: req.credentialToken,
    });

    const result = await spawnResolvedCommand({
      command: req.command,
      args: req.args,
      cwd: boundedCwd,
      env,
      timeoutMs: req.timeoutMs ?? this.options?.defaultTimeoutMs,
      stdin: req.stdin,
      maxOutputChars: req.maxOutputChars,
      label: req.label ?? `tier0:${basename(req.command)}`,
    });

    return {
      ...result,
      tier: this.tier,
    };
  }
}
