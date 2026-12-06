import { existsSync, realpathSync, statSync } from "node:fs";
import { resolve, sep } from "node:path";
import type { SecretScrubber } from "../config";
import { buildSanitizedPtyEnv } from "./ptySessionManager";

/* --------------------------------------------------------------------------
 * Phase P12 — Scoped Integrated Terminal Runner
 *
 * Executes operator-issued commands strictly inside `<project.repoPath>`,
 * blocks catastrophic host-destructive patterns, enforces a hard timeout
 * with Windows process-tree cleanup (`taskkill /T /F`), caps stdout/stderr,
 * and scrubs all secrets before returning output.
 * ------------------------------------------------------------------------ */

export interface ScopedTerminalResult {
  ok: boolean;
  exitCode: number;
  stdout: string;
  stderr: string;
  cwd: string;
  durationMs: number;
  timedOut: boolean;
}

const MAX_OUTPUT_BYTES = 64 * 1024;
const DEFAULT_TIMEOUT_MS = 15_000;

const BLOCKED_COMMAND_PATTERNS: ReadonlyArray<RegExp> = [
  /\brm\s+-[a-z]*r[a-z]*f[a-z]*\s+\/(\s|$)/i,
  /\bformat\s+[a-z]:/i,
  /\bshutdown\b/i,
  /\bdiskpart\b/i,
  /\bmkfs\b/i,
  /\breg\s+delete\b/i,
];

export function resolveScopedTerminalCwd(repoPath: string, cwdRel?: string): string {
  const realRoot = realpathSync(resolve(repoPath));
  const rawRel = cwdRel?.trim() ?? "";
  if (rawRel.includes("\0") || /^[a-zA-Z]:/.test(rawRel)) {
    throw new Error("terminal_cwd_outside_project");
  }
  const candidate = rawRel ? resolve(realRoot, rawRel) : realRoot;
  if (!existsSync(candidate)) {
    throw new Error("terminal_cwd_not_found");
  }
  const realCandidate = realpathSync(candidate);
  const rootPrefix = realRoot.endsWith(sep) ? realRoot : `${realRoot}${sep}`;
  const foldCase = process.platform === "win32";
  const cmpCand = foldCase ? realCandidate.toLowerCase() : realCandidate;
  const cmpRoot = foldCase ? realRoot.toLowerCase() : realRoot;
  const cmpPrefix = foldCase ? rootPrefix.toLowerCase() : rootPrefix;
  const isSame = cmpCand === cmpRoot;
  const isChild = cmpCand.startsWith(cmpPrefix);
  if (!isSame && !isChild) {
    throw new Error("terminal_cwd_outside_project");
  }
  if (!statSync(realCandidate).isDirectory()) {
    throw new Error("terminal_cwd_not_directory");
  }
  return realCandidate;
}

export function validateTerminalCommand(command: string): string {
  const trimmed = command.trim();
  if (!trimmed) throw new Error("terminal_command_empty");
  if (trimmed.length > 2000) throw new Error("terminal_command_too_long");
  for (const pat of BLOCKED_COMMAND_PATTERNS) {
    if (pat.test(trimmed)) {
      throw new Error("terminal_command_blocked_destructive");
    }
  }
  return trimmed;
}

function killProcessTreeBestEffort(pid: number | undefined): void {
  if (!pid || pid <= 0) return;
  try {
    if (process.platform === "win32") {
      Bun.spawnSync(["taskkill", "/PID", String(pid), "/T", "/F"], {
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
      });
    } else {
      process.kill(pid, "SIGKILL");
    }
  } catch {
    // process may have already exited
  }
}

async function readBoundedStream(
  stream: ReadableStream<Uint8Array> | null | undefined,
  maxBytes: number,
  signal: AbortSignal,
): Promise<string> {
  if (!stream) return "";
  const reader = stream.getReader();
  const onAbort = () => {
    void reader.cancel().catch(() => {});
  };
  if (signal.aborted) {
    onAbort();
    return "";
  }
  signal.addEventListener("abort", onAbort, { once: true });
  const chunks: Uint8Array[] = [];
  let total = 0;
  // Allow slight headroom for scrubbing before final truncation
  const cap = maxBytes + 4096;
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done || !value) break;
      if (total < cap) {
        const remaining = cap - total;
        chunks.push(value.byteLength <= remaining ? value : value.subarray(0, remaining));
        total += Math.min(value.byteLength, remaining);
      }
      if (total >= cap) {
        await reader.cancel().catch(() => {});
        break;
      }
    }
  } catch {
    // stream aborted on timeout
  } finally {
    signal.removeEventListener("abort", onAbort);
    try {
      reader.releaseLock();
    } catch {
      // ignore
    }
  }
  return Buffer.concat(chunks).toString("utf8");
}

export async function runScopedTerminalCommand(opts: {
  repoPath: string;
  command: string;
  cwdRel?: string;
  timeoutMs?: number;
  scrubber: SecretScrubber;
}): Promise<ScopedTerminalResult> {
  const cleanCmd = validateTerminalCommand(opts.command);
  const cwd = resolveScopedTerminalCwd(opts.repoPath, opts.cwdRel);
  const timeoutMs = Math.max(500, Math.min(30_000, opts.timeoutMs ?? DEFAULT_TIMEOUT_MS));
  const start = Date.now();

  const shellArgs =
    process.platform === "win32"
      ? ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", cleanCmd]
      : ["/bin/sh", "-lc", cleanCmd];

  // Sanitized env allowlist: NEVER inherit BOT_FACTORY_TOKEN or API secrets into operator shell commands
  const proc = Bun.spawn(shellArgs, {
    cwd,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env: buildSanitizedPtyEnv(100, 28),
  });

  let timedOut = false;
  const abortCtrl = new AbortController();
  const timer = setTimeout(() => {
    timedOut = true;
    abortCtrl.abort();
    killProcessTreeBestEffort(proc.pid);
    try {
      proc.kill();
    } catch {
      // ignore
    }
  }, timeoutMs);
  timer.unref?.();

  const [exitCode, rawOut, rawErr] = await Promise.all([
    proc.exited,
    readBoundedStream(proc.stdout, MAX_OUTPUT_BYTES, abortCtrl.signal),
    readBoundedStream(proc.stderr, MAX_OUTPUT_BYTES, abortCtrl.signal),
  ]);
  clearTimeout(timer);

  // Scrub BEFORE truncating so secrets straddling the boundary cannot leak a raw prefix
  const stdout = opts.scrubber.scrub(rawOut).slice(0, MAX_OUTPUT_BYTES);
  const scrubbedErr = opts.scrubber.scrub(rawErr).slice(0, MAX_OUTPUT_BYTES);
  const stderr = timedOut
    ? `${scrubbedErr}\n[terminal timed out after ${timeoutMs}ms]`
    : scrubbedErr;

  return {
    ok: !timedOut && exitCode === 0,
    exitCode: timedOut ? 124 : exitCode,
    stdout,
    stderr,
    cwd: opts.scrubber.scrub(cwd),
    durationMs: Math.max(1, Date.now() - start),
    timedOut,
  };
}
