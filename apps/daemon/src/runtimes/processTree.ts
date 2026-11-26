import { dlopen, FFIType, ptr, type Pointer } from "bun:ffi";
import { existsSync, readFileSync } from "node:fs";
import { basename } from "node:path";
import { atomicWriteFile, isPidAlive } from "../utils/fsUtil";

export interface KillableSubprocess {
  pid?: number | null;
  exitCode?: number | null;
  killed?: boolean;
  exited?: Promise<unknown>;
  kill: (signal?: number | NodeJS.Signals) => unknown;
}

export interface TrackedProcessEntry {
  pid: number;
  label: string;
  startedAt: number;
  exeHint: string | null;
  ownerPid: number;
}

const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;
const JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS = 9;
const PROCESS_TERMINATE = 0x0001;
const PROCESS_SET_QUOTA = 0x0100;
const PROCESS_QUERY_LIMITED_INFORMATION = 0x1000;

interface Kernel32JobContext {
  jobHandle: Pointer;
  symbols: {
    AssignProcessToJobObject: (hJob: Pointer, hProcess: Pointer) => number;
    OpenProcess: (dwDesiredAccess: number, bInheritHandle: number, dwProcessId: number) => Pointer | null;
    CloseHandle: (hObject: Pointer) => number;
  };
}

let windowsJobInitAttempted = false;
let windowsJobContext: Kernel32JobContext | null = null;
let defaultRegistryPath: string | null = null;
const activeManagedPids = new Set<number>();

function getWindowsJobContext(): Kernel32JobContext | null {
  if (process.platform !== "win32") return null;
  if (windowsJobInitAttempted) return windowsJobContext;
  windowsJobInitAttempted = true;

  try {
    const k32 = dlopen("kernel32.dll", {
      CreateJobObjectW: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.ptr },
      SetInformationJobObject: { args: [FFIType.ptr, FFIType.i32, FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
      AssignProcessToJobObject: { args: [FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
      OpenProcess: { args: [FFIType.u32, FFIType.i32, FFIType.u32], returns: FFIType.ptr },
      CloseHandle: { args: [FFIType.ptr], returns: FFIType.i32 },
    });

    const jobHandle = k32.symbols.CreateJobObjectW(null, null);
    if (!jobHandle) return null;

    const structSize = process.arch === "ia32" ? 112 : 144;
    const infoBuf = new Uint8Array(structSize);
    const view = new DataView(infoBuf.buffer);
    // JOBOBJECT_BASIC_LIMIT_INFORMATION.LimitFlags sits at byte offset 16 on both 32-bit and 64-bit Windows.
    view.setUint32(16, JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, true);

    const configured = k32.symbols.SetInformationJobObject(
      jobHandle,
      JOB_OBJECT_EXTENDED_LIMIT_INFORMATION_CLASS,
      ptr(infoBuf),
      structSize,
    );
    if (configured === 0) {
      k32.symbols.CloseHandle(jobHandle);
      return null;
    }

    windowsJobContext = {
      jobHandle,
      symbols: {
        AssignProcessToJobObject: k32.symbols.AssignProcessToJobObject,
        OpenProcess: k32.symbols.OpenProcess,
        CloseHandle: k32.symbols.CloseHandle,
      },
    };
    return windowsJobContext;
  } catch {
    return null;
  }
}

function assignPidToWindowsJobObject(pid: number): boolean {
  if (process.platform !== "win32" || !Number.isInteger(pid) || pid <= 0) return false;
  const ctx = getWindowsJobContext();
  if (!ctx) return false;

  let hProc: Pointer | null = null;
  try {
    hProc = ctx.symbols.OpenProcess(
      PROCESS_SET_QUOTA | PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION,
      0,
      pid,
    );
    if (!hProc) return false;
    return ctx.symbols.AssignProcessToJobObject(ctx.jobHandle, hProc) !== 0;
  } catch {
    return false;
  } finally {
    if (hProc) {
      try {
        ctx.symbols.CloseHandle(hProc);
      } catch {
        // Ignore handle close error.
      }
    }
  }
}

function readTrackedEntries(registryPath: string): TrackedProcessEntry[] {
  if (!existsSync(registryPath)) return [];
  try {
    const parsed = JSON.parse(readFileSync(registryPath, "utf8")) as unknown;
    if (!Array.isArray(parsed)) return [];
    const out: TrackedProcessEntry[] = [];
    for (const item of parsed) {
      if (!item || typeof item !== "object") continue;
      const obj = item as Record<string, unknown>;
      if (
        typeof obj.pid === "number" &&
        Number.isInteger(obj.pid) &&
        obj.pid > 0 &&
        typeof obj.label === "string" &&
        typeof obj.startedAt === "number" &&
        Number.isFinite(obj.startedAt)
      ) {
        out.push({
          pid: obj.pid,
          label: obj.label,
          startedAt: obj.startedAt,
          exeHint: typeof obj.exeHint === "string" ? obj.exeHint : null,
          ownerPid: typeof obj.ownerPid === "number" ? obj.ownerPid : 0,
        });
      }
    }
    return out;
  } catch {
    return [];
  }
}

function writeTrackedEntries(registryPath: string, entries: TrackedProcessEntry[]): void {
  try {
    atomicWriteFile(registryPath, `${JSON.stringify(entries, null, 2)}\n`);
  } catch {
    // Best-effort registry persistence; never crash subprocess lifecycle.
  }
}

function normalizeExeHint(value: string): string {
  return basename(value).trim().toLowerCase().replace(/\.exe$/i, "");
}

function verifyProcessMatchesTrackedEntry(entry: TrackedProcessEntry): boolean {
  if (process.platform === "win32") {
    try {
      const script =
        `$p = Get-CimInstance Win32_Process -Filter "ProcessId = ${entry.pid}" -ErrorAction SilentlyContinue; ` +
        `if (-not $p) { "MISSING" } else { "$($p.Name)|$(([DateTimeOffset]$p.CreationDate).ToUnixTimeMilliseconds())" }`;
      const proc = Bun.spawnSync(["powershell", "-NoProfile", "-NonInteractive", "-Command", script], {
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      if (proc.exitCode !== 0) return false;
      const out = proc.stdout.toString().trim();
      if (!out || out === "MISSING") return false;
      const [procName, rawStart] = out.split("|");
      const createdMs = Number(rawStart);
      if (!Number.isFinite(createdMs)) return false;
      if (createdMs - entry.startedAt > 10_000 || entry.startedAt - createdMs > 60_000) {
        return false;
      }
      if (entry.exeHint && procName && normalizeExeHint(procName) !== normalizeExeHint(entry.exeHint)) {
        return false;
      }
      return true;
    } catch {
      return false;
    }
  }

  try {
    const proc = Bun.spawnSync(["ps", "-p", String(entry.pid), "-o", "etimes=,comm="], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    });
    if (proc.exitCode !== 0) return false;
    const out = proc.stdout.toString().trim();
    if (!out) return false;
    const m = /^(\d+)\s+(.+)$/.exec(out);
    if (!m?.[1] || !m[2]) return false;
    const elapsedSec = Number.parseInt(m[1], 10);
    if (!Number.isFinite(elapsedSec)) return false;
    const approxStartMs = Date.now() - elapsedSec * 1000;
    if (Math.abs(approxStartMs - entry.startedAt) > 60_000) {
      return false;
    }
    if (entry.exeHint && normalizeExeHint(m[2]) !== normalizeExeHint(entry.exeHint)) {
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function configureProcessRegistry(registryPath: string | null): void {
  defaultRegistryPath = registryPath;
}

export function untrackManagedPid(pid: number | null | undefined, registryPath?: string): void {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return;
  activeManagedPids.delete(pid);
  const targetRegistry = registryPath ?? defaultRegistryPath;
  if (!targetRegistry || !existsSync(targetRegistry)) return;
  const current = readTrackedEntries(targetRegistry);
  const filtered = current.filter((entry) => entry.pid !== pid);
  if (filtered.length !== current.length) {
    writeTrackedEntries(targetRegistry, filtered);
  }
}

/**
 * Attach a spawned subprocess to the Windows Job Object (with KILL_ON_JOB_CLOSE)
 * and record its PID in the persistent tracked-pids registry for crash sweep recovery.
 */
export function attachManagedProcess(
  proc: KillableSubprocess,
  label: string,
  opts?: { exeHint?: string | null; registryPath?: string },
): { jobAttached: boolean; tracked: boolean } {
  const pid = proc.pid;
  if (!pid || !Number.isInteger(pid) || pid <= 0) {
    return { jobAttached: false, tracked: false };
  }

  const jobAttached = assignPidToWindowsJobObject(pid);
  activeManagedPids.add(pid);

  const targetRegistry = opts?.registryPath ?? defaultRegistryPath;
  let tracked = false;
  if (targetRegistry) {
    const entries = readTrackedEntries(targetRegistry).filter((e) => e.pid !== pid);
    entries.push({
      pid,
      label,
      startedAt: Date.now(),
      exeHint: opts?.exeHint ? basename(opts.exeHint) : null,
      ownerPid: process.pid,
    });
    writeTrackedEntries(targetRegistry, entries);
    tracked = true;
  }

  if (proc.exited && typeof proc.exited.finally === "function") {
    void proc.exited.finally(() => {
      untrackManagedPid(pid, targetRegistry ?? undefined);
    });
  }

  return { jobAttached, tracked };
}

/**
 * Sweep orphaned child processes recorded in `tracked-pids.json` from a prior crashed daemon.
 * Verifies process identity (start time + exe hint) before terminating to avoid PID-reuse kills.
 */
export function sweepOrphanedProcesses(registryPath?: string): { checked: number; killed: number; skipped: number } {
  const targetRegistry = registryPath ?? defaultRegistryPath;
  if (!targetRegistry || !existsSync(targetRegistry)) {
    return { checked: 0, killed: 0, skipped: 0 };
  }

  const entries = readTrackedEntries(targetRegistry);
  if (entries.length === 0) {
    return { checked: 0, killed: 0, skipped: 0 };
  }

  let killed = 0;
  let skipped = 0;
  const remaining: TrackedProcessEntry[] = [];

  for (const entry of entries) {
    if (activeManagedPids.has(entry.pid) || entry.pid === process.pid) {
      remaining.push(entry);
      skipped += 1;
      continue;
    }
    if (entry.ownerPid && entry.ownerPid !== process.pid && isPidAlive(entry.ownerPid)) {
      remaining.push(entry);
      skipped += 1;
      continue;
    }
    if (!isPidAlive(entry.pid)) {
      continue;
    }
    if (!verifyProcessMatchesTrackedEntry(entry)) {
      skipped += 1;
      continue;
    }

    let terminated = false;
    if (process.platform === "win32") {
      try {
        const res = Bun.spawnSync(["taskkill", "/PID", String(entry.pid), "/T", "/F"], {
          stdin: "ignore",
          stdout: "ignore",
          stderr: "ignore",
        });
        terminated = res.exitCode === 0;
      } catch {
        terminated = false;
      }
      if (!terminated) {
        try {
          process.kill(entry.pid, "SIGKILL");
          terminated = true;
        } catch {
          terminated = false;
        }
      }
    } else {
      try {
        process.kill(-entry.pid, "SIGKILL");
        terminated = true;
      } catch {
        try {
          process.kill(entry.pid, "SIGKILL");
          terminated = true;
        } catch {
          terminated = false;
        }
      }
    }
    if (terminated) {
      killed += 1;
    } else {
      skipped += 1;
    }
  }

  writeTrackedEntries(targetRegistry, remaining);
  return { checked: entries.length, killed, skipped };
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

/**
 * Unified cross-platform process-tree termination (Windows taskkill /T /F + fallback kill,
 * POSIX process-group SIGKILL) and PID-registry cleanup.
 */
export function killProcessTreeSync(proc: KillableSubprocess, registryPath?: string): void {
  const pid = proc.pid;
  if (process.platform === "win32" && pid) {
    let killed = false;
    try {
      const res = Bun.spawnSync(["taskkill", "/PID", String(pid), "/T", "/F"], {
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
      });
      killed = res.exitCode === 0;
    } catch {
      killed = false;
    }
    if (!killed && (proc.exitCode === null || proc.exitCode === undefined)) {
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
  } else {
    killPosixProcessGroupSync(proc);
  }
  untrackManagedPid(pid, registryPath);
}
