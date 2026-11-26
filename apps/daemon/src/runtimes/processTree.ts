export interface KillableSubprocess {
  pid?: number | null;
  exitCode?: number | null;
  killed?: boolean;
  kill: (signal?: number | NodeJS.Signals) => unknown;
}

export function processGroupSpawnOptions(): Record<string, unknown> {
  return process.platform === "win32" ? {} : { detached: true };
}

/**
 * Terminate a detached POSIX process group even if the direct child already exited
 * (so grandchildren spawned by a shell/CLI wrapper do not survive orphaned).
 */
export function killPosixProcessGroupSync(proc: KillableSubprocess): void {
  const pid = proc.pid;
  if (process.platform !== "win32" && pid) {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      // Process group already exited (ESRCH) or not permitted.
    }
  }
  if (proc.exitCode !== null && proc.exitCode !== undefined) return;
  try {
    proc.kill("SIGKILL");
  } catch {
    try {
      proc.kill();
    } catch {
      // Process already exited.
    }
  }
}
