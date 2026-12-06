import { existsSync, realpathSync, statSync } from "node:fs";
import { resolve, sep } from "node:path";
import type { SecretScrubber } from "../config";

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
  const candidate = cwdRel?.trim() ? resolve(realRoot, cwdRel.trim()) : realRoot;
  if (!existsSync(candidate)) {
    throw new Error("terminal_cwd_not_found");
  }
  const realCandidate = realpathSync(candidate);
  const rootPrefix = realRoot.endsWith(sep) ? realRoot : `${realRoot}${sep}`;
  const isSame = realCandidate.toLowerCase() === realRoot.toLowerCase();
  const isChild = realCandidate.toLowerCase().startsWith(rootPrefix.toLowerCase());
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

  const proc = Bun.spawn(shellArgs, {
    cwd,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    killProcessTreeBestEffort(proc.pid);
    try {
      proc.kill();
    } catch {
      // ignore
    }
  }, timeoutMs);

  const [exitCode, rawOut, rawErr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  clearTimeout(timer);

  const stdout = opts.scrubber.scrub(rawOut.slice(0, MAX_OUTPUT_BYTES));
  const stderr = opts.scrubber.scrub(
    timedOut ? `${rawErr.slice(0, MAX_OUTPUT_BYTES)}\n[terminal timed out after ${timeoutMs}ms]` : rawErr.slice(0, MAX_OUTPUT_BYTES),
  );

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
