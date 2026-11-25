import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

export function expandHome(inputPath: string): string {
  if (inputPath === "~") return homedir();
  if (inputPath.startsWith("~/") || inputPath.startsWith("~\\")) {
    return join(homedir(), inputPath.slice(2));
  }
  return resolve(inputPath);
}

export function renameSyncWithRetry(src: string, dst: string, maxRetries = 4, backoffMs = 50): void {
  const sab = new Int32Array(new SharedArrayBuffer(4));
  for (let attempt = 0; ; attempt++) {
    try {
      renameSync(src, dst);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if ((code === "EPERM" || code === "EBUSY") && attempt < maxRetries) {
        Atomics.wait(sab, 0, 0, backoffMs);
        continue;
      }
      throw err;
    }
  }
}

export function atomicWriteFile(targetPath: string, content: string | Buffer, mode = 0o600): void {
  mkdirSync(dirname(targetPath), { recursive: true });
  const tmp = join(dirname(targetPath), `.${basename(targetPath)}.${process.pid}.${Date.now()}.tmp`);
  try {
    writeFileSync(tmp, content, typeof content === "string" ? { encoding: "utf8", mode } : { mode });
    renameSyncWithRetry(tmp, targetPath);
  } catch (err) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // Best-effort temporary-file cleanup.
    }
    throw err;
  }
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    return code === "EPERM";
  }
}

/**
 * Windows PID reuse guard. Returns true when the live process matches the
 * expected executable hint and did not start after the lock-holder timestamp.
 * Probe failure deliberately returns true (fail closed for lock deletion).
 */
export function isWindowsProcessMatchingHint(
  pid: number,
  exeHint: string | null,
  startedAt: number | null,
  startSkewMs = 10_000,
): boolean {
  if (process.platform !== "win32") return true;
  try {
    const script =
      `$p = Get-CimInstance Win32_Process -Filter "ProcessId = ${pid}" -ErrorAction SilentlyContinue; ` +
      `if (-not $p) { "MISSING" } else { "$($p.Name)|$(([DateTimeOffset]$p.CreationDate).ToUnixTimeMilliseconds())" }`;
    const proc = Bun.spawnSync(["powershell", "-NoProfile", "-NonInteractive", "-Command", script], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    if (proc.exitCode !== 0) return true;
    const out = proc.stdout.toString().trim();
    if (!out || out === "MISSING") return false;
    const [procName, rawStart] = out.split("|");
    const normalizeExeName = (value: string) => value.trim().toLowerCase().replace(/\.exe$/i, "");
    if (exeHint && procName && normalizeExeName(procName) !== normalizeExeName(exeHint)) {
      return false;
    }
    if (startedAt && rawStart) {
      const createdMs = Number(rawStart);
      if (Number.isFinite(createdMs) && createdMs - startedAt > startSkewMs) {
        return false;
      }
    }
    return true;
  } catch {
    return true;
  }
}
