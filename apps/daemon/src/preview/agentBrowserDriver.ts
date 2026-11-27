import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import type { SecretScrubber } from "../config";
import { attachManagedProcess, killProcessTreeSync, processGroupSpawnOptions } from "../runtimes/processTree";
import { buildSafeSpawnCommand } from "../runtimes/winSpawn";
import { validateLoopbackUrl } from "./devServerManager";

export interface AgentBrowserCommandResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  data?: unknown;
  mocked?: boolean;
}

const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_OUTPUT_CHARS = 32_000;

const SAFE_ENV_KEYS = new Set([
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
  "LANG",
  "LC_ALL",
  "TERM",
  "PLAYWRIGHT_BROWSERS_PATH",
]);

function buildSafeCliEnv(): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = {
    AGENT_BROWSER_NO_VERSION_CHECK: "1",
    AGENT_BROWSER_CONTENT_BOUNDARIES: "1",
  };
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    const upper = k.toUpperCase();
    if (upper === "BOT_FACTORY_TOKEN") continue;
    if (SAFE_ENV_KEYS.has(upper)) {
      env[k] = v;
    }
  }
  return env;
}

function sanitizeSessionName(sessionName: string): string {
  const cleaned = sessionName.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 64);
  return cleaned || "bf-preview";
}

function resolveAgentBrowserBinary(): string | null {
  const exe = process.platform === "win32" ? "agent-browser.exe" : "agent-browser";
  const candidates = [
    resolve(import.meta.dir, "../../node_modules/.bin", exe),
    resolve(import.meta.dir, "../../../../node_modules/.bin", exe),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return Bun.which("agent-browser");
}

function ensureReadOnlyPolicyFile(): string {
  const dir = join(tmpdir(), "bot-factory-agent-browser");
  mkdirSync(dir, { recursive: true });
  const policyPath = join(dir, "readonly-policy.json");
  const policy = {
    version: 1,
    default: "deny",
    allow: ["navigate", "snapshot", "eval", "get", "screenshot", "console", "errors", "close"],
  };
  writeFileSync(policyPath, `${JSON.stringify(policy, null, 2)}\n`, "utf8");
  return policyPath;
}

/**
 * Read-only wrapper around `agent-browser@0.45.0` CLI enforcing
 * `--action-policy`, `--content-boundaries`, loopback-only URLs,
 * and Win32 Job Object process-tree cleanup.
 */
export class AgentBrowserDriver {
  private readonly policyFilePath: string;

  constructor(private readonly scrubber?: SecretScrubber) {
    this.policyFilePath = ensureReadOnlyPolicyFile();
  }

  private scrub(text: string): string {
    return this.scrubber ? this.scrubber.scrub(text) : text;
  }

  private async runCli(
    sessionName: string,
    subArgs: string[],
    timeoutMs = DEFAULT_TIMEOUT_MS,
  ): Promise<AgentBrowserCommandResult> {
    const bin = resolveAgentBrowserBinary();
    if (!bin) {
      if (process.env.BOT_FACTORY_OFFLINE_MOCK === "1") {
        return { ok: true, stdout: "", stderr: "", data: { mocked: true }, mocked: true };
      }
      throw new Error("agent_browser_binary_not_found");
    }

    const args = [
      "--session",
      sanitizeSessionName(sessionName),
      "--action-policy",
      this.policyFilePath,
      "--content-boundaries",
      "--max-output",
      String(MAX_OUTPUT_CHARS),
      "--allowed-domains",
      "127.0.0.1,localhost,::1",
      "--json",
      ...subArgs,
    ];

    const safeCmd = buildSafeSpawnCommand(bin, args);
    const spawnOpts: Record<string, unknown> = {
      env: buildSafeCliEnv(),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      ...processGroupSpawnOptions(),
    };
    if (safeCmd.windowsVerbatimArguments) {
      spawnOpts.windowsVerbatimArguments = true;
    }

    const proc = Bun.spawn(safeCmd.argv, spawnOpts as Parameters<typeof Bun.spawn>[1]);
    attachManagedProcess(proc, `agent-browser:${sessionName}`, {
      exeHint: basename(safeCmd.argv[0] ?? bin),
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
      const stdout = this.scrub(stdoutRaw).slice(0, MAX_OUTPUT_CHARS);
      const stderr = this.scrub(stderrRaw).slice(0, MAX_OUTPUT_CHARS);
      let data: unknown;
      try {
        data = stdout.trim() ? JSON.parse(stdout) : undefined;
      } catch {
        data = undefined;
      }
      if (timedOut) {
        return { ok: false, stdout, stderr: `${stderr}\nagent_browser_timeout_${timeoutMs}ms`.trim(), data };
      }
      return { ok: exitCode === 0, stdout, stderr, data };
    } finally {
      clearTimeout(timer);
    }
  }

  public async snapshot(
    url: string,
    opts?: { sessionName?: string; interactiveOnly?: boolean; selector?: string; timeoutMs?: number },
  ): Promise<AgentBrowserCommandResult> {
    const parsed = validateLoopbackUrl(url);
    const session = opts?.sessionName ?? "bf-preview";
    if (process.env.BOT_FACTORY_OFFLINE_MOCK === "1") {
      try {
        const probe = await fetch(parsed.toString(), { method: "HEAD", signal: AbortSignal.timeout(400) });
        if (!probe.ok && probe.status >= 500) {
          return {
            ok: true,
            stdout: `Page: Mock Preview\nURL: ${parsed.toString()}\n@e1 [main] "Mock Preview"`,
            stderr: "",
            data: { url: parsed.toString(), mocked: true },
            mocked: true,
          };
        }
      } catch {
        return {
          ok: true,
          stdout: `Page: Mock Preview\nURL: ${parsed.toString()}\n@e1 [main] "Mock Preview"`,
          stderr: "",
          data: { url: parsed.toString(), mocked: true },
          mocked: true,
        };
      }
    }

    const openRes = await this.runCli(session, ["open", parsed.toString()], opts?.timeoutMs);
    if (!openRes.ok) return openRes;

    const snapArgs = ["snapshot"];
    if (opts?.interactiveOnly) snapArgs.push("-i");
    if (opts?.selector) snapArgs.push("-s", opts.selector);
    return await this.runCli(session, snapArgs, opts?.timeoutMs);
  }

  public async evalReadOnly(
    url: string,
    expression: string,
    opts?: { sessionName?: string; timeoutMs?: number },
  ): Promise<AgentBrowserCommandResult> {
    const parsed = validateLoopbackUrl(url);
    const session = opts?.sessionName ?? "bf-preview";
    if (process.env.BOT_FACTORY_OFFLINE_MOCK === "1") {
      return {
        ok: true,
        stdout: JSON.stringify({ url: parsed.toString(), mocked: true }),
        stderr: "",
        data: { url: parsed.toString(), mocked: true },
        mocked: true,
      };
    }
    const openRes = await this.runCli(session, ["open", parsed.toString()], opts?.timeoutMs);
    if (!openRes.ok) return openRes;
    const encoded = Buffer.from(expression, "utf8").toString("base64");
    return await this.runCli(session, ["eval", "-b", encoded], opts?.timeoutMs);
  }

  public async getInfo(
    url: string,
    what: "text" | "html" | "title" | "url" | "box" | "styles",
    selector?: string,
    opts?: { sessionName?: string; timeoutMs?: number },
  ): Promise<AgentBrowserCommandResult> {
    const parsed = validateLoopbackUrl(url);
    const session = opts?.sessionName ?? "bf-preview";
    if (process.env.BOT_FACTORY_OFFLINE_MOCK === "1") {
      return {
        ok: true,
        stdout: "",
        stderr: "",
        data: { what, selector: selector ?? null, url: parsed.toString(), mocked: true },
        mocked: true,
      };
    }
    const openRes = await this.runCli(session, ["open", parsed.toString()], opts?.timeoutMs);
    if (!openRes.ok) return openRes;
    const args = ["get", what];
    if (selector) args.push(selector);
    return await this.runCli(session, args, opts?.timeoutMs);
  }

  public async closeSession(sessionName = "bf-preview"): Promise<void> {
    const bin = resolveAgentBrowserBinary();
    if (!bin) return;
    await this.runCli(sessionName, ["close"], 4000).catch(() => {});
  }
}
