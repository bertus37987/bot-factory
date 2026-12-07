import { existsSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { newId } from "@bot-factory/shared";
import type { SecretScrubber } from "../config";

/* --------------------------------------------------------------------------
 * Persistent Interactive Scoped Shell / PTY Session Manager
 *
 * Adopts T3 Code PTY lifecycle patterns:
 * - Single adapter boundary isolating Win32 vs POSIX shell launch & kill
 * - Sequence-numbered output ring buffer with afterSeq resume
 * - Strict realpath repo-root containment + scrubbed environment (zero secrets)
 * - Bounded session count, write payload cap (64 KiB), and guaranteed teardown
 * ------------------------------------------------------------------------ */

export const MAX_PTY_SESSIONS = 12;
export const MAX_RETAINED_EXITED_SESSIONS = 20;
export const MAX_PTY_LISTENERS_PER_SESSION = 8;
export const MAX_PTY_WRITE_BYTES = 65_536;
export const MAX_PTY_HISTORY_CHUNKS = 240;
export const MAX_PTY_HISTORY_CHARS = 128_000;
export const PTY_COALESCE_MS = 10;
export const PTY_COALESCE_MAX_CHARS = 16_384;

export interface PtyOutputChunk {
  seq: number;
  stream: "stdout" | "stderr" | "system";
  data: string;
  ts: number;
}

export interface PtySessionSnapshot {
  id: string;
  projectId: string;
  cwd: string;
  shell: string;
  status: "running" | "exited" | "closed";
  pid: number | null;
  cols: number;
  rows: number;
  seq: number;
  exitCode: number | null;
  createdAt: number;
  exitedAt: number | null;
}

type PtyListener = (chunk: PtyOutputChunk, snapshot: PtySessionSnapshot) => void;
type PtyCloseListener = () => void;
type PtyStreamKind = "stdout" | "stderr";

interface PendingSegment {
  stream: PtyStreamKind;
  data: string;
}

interface ManagedPtySession {
  snapshot: PtySessionSnapshot;
  proc: ReturnType<typeof Bun.spawn>;
  stdinWriter: { write: (data: string | Uint8Array) => number | Promise<number>; flush?: () => void; end?: () => void } | null;
  history: PtyOutputChunk[];
  historyChars: number;
  listeners: Set<PtyListener>;
  closeListeners: Set<PtyCloseListener>;
  killRequested: boolean;
  pending: PendingSegment[];
  pendingChars: number;
  pendingTimer: ReturnType<typeof setTimeout> | null;
}

const SAFE_ENV_KEYS = new Set([
  "PATH",
  "PATHEXT",
  "SYSTEMROOT",
  "COMSPEC",
  "WINDIR",
  "TEMP",
  "TMP",
  "TMPDIR",
  "HOME",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "LANG",
  "LC_ALL",
  "COLORTERM",
  "NUMBER_OF_PROCESSORS",
  "PROCESSOR_ARCHITECTURE",
  "OS",
  "LOCALAPPDATA",
  "APPDATA",
]);

export function buildSanitizedPtyEnv(cols: number, rows: number): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (typeof v !== "string") continue;
    if (SAFE_ENV_KEYS.has(k.toUpperCase())) {
      out[k] = v;
    }
  }
  out.TERM = "xterm-256color";
  out.COLUMNS = String(cols);
  out.LINES = String(rows);
  out.CI = "1";
  out.GIT_TERMINAL_PROMPT = "0";
  return out;
}

export function resolveContainedPtyCwd(repoPath: string, cwdRel?: string): string {
  const realRoot = realpathSync(resolve(repoPath));
  const rawRel = (cwdRel ?? "").trim();
  if (!rawRel || rawRel === ".") return realRoot;
  if (
    rawRel.includes("\0") ||
    rawRel.startsWith("\\\\") ||
    rawRel.startsWith("//") ||
    /^[a-zA-Z]:/.test(rawRel) ||
    isAbsolute(rawRel)
  ) {
    throw new Error("terminal_cwd_escape_blocked");
  }
  const candidate = resolve(realRoot, rawRel);
  const lexicalRel = relative(realRoot, candidate);
  if (lexicalRel === ".." || lexicalRel.startsWith(`..${sep}`) || isAbsolute(lexicalRel)) {
    throw new Error("terminal_cwd_escape_blocked");
  }
  if (!existsSync(candidate)) {
    throw new Error("terminal_cwd_not_found");
  }
  const realCandidate = realpathSync(candidate);
  const rel = relative(realRoot, realCandidate);
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error("terminal_cwd_escape_blocked");
  }
  if (!statSync(realCandidate).isDirectory()) {
    throw new Error("terminal_cwd_not_directory");
  }
  return realCandidate;
}

function clampGrid(cols?: number, rows?: number): { cols: number; rows: number } {
  const c = typeof cols === "number" && Number.isFinite(cols) ? Math.trunc(cols) : 100;
  const r = typeof rows === "number" && Number.isFinite(rows) ? Math.trunc(rows) : 28;
  return {
    cols: Math.max(20, Math.min(1000, c)),
    rows: Math.max(5, Math.min(500, r)),
  };
}

function pickInteractiveShell(): { cmd: string[]; label: string } {
  if (process.platform === "win32") {
    const pwsh = Bun.which("pwsh") ?? Bun.which("powershell.exe") ?? "powershell.exe";
    return {
      cmd: [pwsh, "-NoLogo", "-NoProfile", "-NoExit", "-Command", "-"],
      label: pwsh.toLowerCase().includes("pwsh") ? "pwsh" : "powershell",
    };
  }
  const bash = Bun.which("bash");
  if (bash) {
    return { cmd: [bash, "--noprofile", "--norc", "-i"], label: "bash" };
  }
  return { cmd: ["/bin/sh", "-i"], label: "sh" };
}

function killProcessTreeBestEffort(pid: number | null, proc: ReturnType<typeof Bun.spawn>): void {
  if (process.platform === "win32" && pid && pid > 0) {
    try {
      // Non-blocking: a synchronous taskkill freezes the event loop, which stalls
      // every other request behind DELETE /terminal/sessions/:id.
      const killer = Bun.spawn(["taskkill", "/F", "/T", "/PID", String(pid)], {
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
      });
      killer.unref();
    } catch {
      // fall through
    }
  }
  try {
    proc.kill("SIGTERM");
  } catch {
    try {
      proc.kill();
    } catch {
      // already dead
    }
  }
  if (process.platform !== "win32") {
    const killTimer = setTimeout(() => {
      try {
        proc.kill("SIGKILL");
      } catch {
        // ignore
      }
    }, 1000);
    killTimer.unref?.();
    void proc.exited.then(() => clearTimeout(killTimer)).catch(() => clearTimeout(killTimer));
  }
}

export class PtySessionManager {
  private readonly sessions = new Map<string, ManagedPtySession>();

  constructor(private readonly scrubber: SecretScrubber) {}

  public openSession(opts: {
    projectId: string;
    repoPath: string;
    cwdRel?: string;
    cols?: number;
    rows?: number;
  }): PtySessionSnapshot {
    const activeCount = [...this.sessions.values()].filter((s) => s.snapshot.status === "running").length;
    if (activeCount >= MAX_PTY_SESSIONS) {
      throw new Error(`pty_session_limit_reached:${MAX_PTY_SESSIONS}`);
    }

    const cwd = resolveContainedPtyCwd(opts.repoPath, opts.cwdRel);
    const { cols, rows } = clampGrid(opts.cols, opts.rows);
    const shellSpec = pickInteractiveShell();
    const id = newId("pty");
    const now = Date.now();

    const proc = Bun.spawn(shellSpec.cmd, {
      cwd,
      env: buildSanitizedPtyEnv(cols, rows),
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
    });

    const snapshot: PtySessionSnapshot = {
      id,
      projectId: opts.projectId,
      cwd,
      shell: shellSpec.label,
      status: "running",
      pid: proc.pid ?? null,
      cols,
      rows,
      seq: 0,
      exitCode: null,
      createdAt: now,
      exitedAt: null,
    };

    const stdinHandle = proc.stdin && typeof proc.stdin !== "number" ? proc.stdin : null;
    const managed: ManagedPtySession = {
      snapshot,
      proc,
      stdinWriter: stdinHandle as ManagedPtySession["stdinWriter"],
      history: [],
      historyChars: 0,
      listeners: new Set(),
      closeListeners: new Set(),
      killRequested: false,
      pending: [],
      pendingChars: 0,
      pendingTimer: null,
    };
    this.sessions.set(id, managed);
    this.evictExcessExitedSessions();

    // Pre-subscribe stdout/stderr pumps BEFORE writing UTF-8 init or exit latch
    const pump = async (stream: ReadableStream<Uint8Array> | number | null | undefined, kind: PtyStreamKind) => {
      if (!stream || typeof stream === "number") return;
      const reader = stream.getReader();
      const decoder = new TextDecoder("utf-8", { fatal: false });
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          if (!value || value.byteLength === 0) continue;
          const text = decoder.decode(value, { stream: true });
          if (text) this.enqueueStreamText(managed, kind, text);
        }
        const tail = decoder.decode();
        if (tail) this.enqueueStreamText(managed, kind, tail);
      } catch {
        // stream closed
      }
    };

    const stdoutDone = pump(proc.stdout, "stdout");
    const stderrDone = pump(proc.stderr, "stderr");

    void Promise.all([proc.exited, stdoutDone, stderrDone]).then(([code]) => {
      // Drain any coalescing buffer before the exit latch so byte order is kept
      this.flushPending(managed);
      if (managed.snapshot.status === "running") {
        managed.snapshot.status = managed.killRequested ? "closed" : "exited";
        managed.snapshot.exitCode = typeof code === "number" ? code : null;
        managed.snapshot.exitedAt = Date.now();
        this.appendChunk(managed, "system", `\n[session ${managed.snapshot.status} (code=${managed.snapshot.exitCode ?? "?"})]\n`);
      }
      this.evictExcessExitedSessions();
    });

    // Initialize Windows PowerShell UTF-8 output cleanly so non-ASCII never mangles under OEM-437
    if (process.platform === "win32" && managed.stdinWriter) {
      try {
        managed.stdinWriter.write("[Console]::OutputEncoding = [System.Text.Encoding]::UTF8\n");
        managed.stdinWriter.flush?.();
      } catch {
        // ignore init failure
      }
    }

    return { ...managed.snapshot };
  }

  private evictExcessExitedSessions(): void {
    const exited = [...this.sessions.values()]
      .filter((s) => s.snapshot.status !== "running")
      .sort((a, b) => (a.snapshot.exitedAt ?? a.snapshot.createdAt) - (b.snapshot.exitedAt ?? b.snapshot.createdAt));
    while (exited.length > MAX_RETAINED_EXITED_SESSIONS) {
      const oldest = exited.shift();
      if (oldest) {
        for (const cb of oldest.closeListeners) {
          try {
            cb();
          } catch {
            // ignore
          }
        }
        oldest.listeners.clear();
        oldest.closeListeners.clear();
        this.sessions.delete(oldest.snapshot.id);
      }
    }
  }

  /**
   * Buffers stream text for up to `PTY_COALESCE_MS` so a burst of reads becomes
   * one chunk instead of hundreds. Segments keep their arrival order and are
   * only merged with an adjacent segment of the same stream, so interleaved
   * stdout/stderr ordering survives the window.
   */
  private enqueueStreamText(managed: ManagedPtySession, stream: PtyStreamKind, text: string): void {
    if (!text) return;
    const last = managed.pending[managed.pending.length - 1];
    if (last && last.stream === stream) {
      last.data += text;
    } else {
      managed.pending.push({ stream, data: text });
    }
    managed.pendingChars += text.length;

    if (managed.pendingChars >= PTY_COALESCE_MAX_CHARS) {
      this.flushPending(managed);
      return;
    }
    if (managed.pendingTimer) return;
    managed.pendingTimer = setTimeout(() => {
      managed.pendingTimer = null;
      this.flushPending(managed);
    }, PTY_COALESCE_MS);
    managed.pendingTimer.unref?.();
  }

  private flushPending(managed: ManagedPtySession): void {
    if (managed.pendingTimer) {
      clearTimeout(managed.pendingTimer);
      managed.pendingTimer = null;
    }
    if (managed.pending.length === 0) return;
    const batch = managed.pending;
    managed.pending = [];
    managed.pendingChars = 0;
    for (const segment of batch) {
      this.appendChunk(managed, segment.stream, segment.data);
    }
  }

  private appendChunk(managed: ManagedPtySession, stream: PtyOutputChunk["stream"], rawText: string): void {
    let clean = this.scrubber.scrub(rawText);
    if (!clean) return;
    if (clean.length > MAX_PTY_HISTORY_CHARS) {
      clean = clean.slice(clean.length - MAX_PTY_HISTORY_CHARS);
    }
    managed.snapshot.seq += 1;
    const chunk: PtyOutputChunk = {
      seq: managed.snapshot.seq,
      stream,
      data: clean,
      ts: Date.now(),
    };
    managed.history.push(chunk);
    managed.historyChars += clean.length;
    while (
      managed.history.length > MAX_PTY_HISTORY_CHUNKS ||
      (managed.historyChars > MAX_PTY_HISTORY_CHARS && managed.history.length > 1)
    ) {
      const dropped = managed.history.shift();
      if (dropped) managed.historyChars -= dropped.data.length;
    }
    const snapCopy = { ...managed.snapshot };
    for (const listener of managed.listeners) {
      try {
        listener(chunk, snapCopy);
      } catch {
        // isolate subscriber errors
      }
    }
  }

  public listSessions(projectId?: string): PtySessionSnapshot[] {
    const all = [...this.sessions.values()].map((s) => ({ ...s.snapshot }));
    return projectId ? all.filter((s) => s.projectId === projectId) : all;
  }

  public getSession(sessionId: string): PtySessionSnapshot | null {
    const managed = this.sessions.get(sessionId);
    return managed ? { ...managed.snapshot } : null;
  }

  public readSince(sessionId: string, afterSeq = 0): { session: PtySessionSnapshot; chunks: PtyOutputChunk[] } {
    const managed = this.sessions.get(sessionId);
    if (!managed) throw new Error(`pty_session_not_found:${sessionId}`);
    // A read must never miss buffered bytes that the window has not flushed yet
    this.flushPending(managed);
    const chunks = managed.history.filter((c) => c.seq > afterSeq);
    return { session: { ...managed.snapshot }, chunks };
  }

  public writeInput(sessionId: string, data: string): PtySessionSnapshot {
    const managed = this.sessions.get(sessionId);
    if (!managed) throw new Error(`pty_session_not_found:${sessionId}`);
    if (managed.snapshot.status !== "running") {
      throw new Error(`pty_session_not_running:${sessionId}`);
    }
    if (Buffer.byteLength(data, "utf8") > MAX_PTY_WRITE_BYTES) {
      throw new Error(`pty_write_too_large:${MAX_PTY_WRITE_BYTES}`);
    }
    if (!managed.stdinWriter) {
      throw new Error("pty_stdin_unavailable");
    }
    const writeRes = managed.stdinWriter.write(data);
    if (writeRes && typeof (writeRes as Promise<number>).catch === "function") {
      void (writeRes as Promise<number>).catch(() => {});
    }
    managed.stdinWriter.flush?.();
    // Emit everything the child produced before this keystroke, in order
    this.flushPending(managed);
    return { ...managed.snapshot };
  }

  public resizeSession(sessionId: string, cols: number, rows: number): PtySessionSnapshot {
    const managed = this.sessions.get(sessionId);
    if (!managed) throw new Error(`pty_session_not_found:${sessionId}`);
    this.flushPending(managed);
    const clamped = clampGrid(cols, rows);
    managed.snapshot.cols = clamped.cols;
    managed.snapshot.rows = clamped.rows;
    return { ...managed.snapshot };
  }

  public subscribe(sessionId: string, listener: PtyListener, onClose?: PtyCloseListener): () => void {
    const managed = this.sessions.get(sessionId);
    if (!managed) throw new Error(`pty_session_not_found:${sessionId}`);
    if (managed.listeners.size >= MAX_PTY_LISTENERS_PER_SESSION) {
      throw new Error(`pty_listener_limit_reached:${MAX_PTY_LISTENERS_PER_SESSION}`);
    }
    managed.listeners.add(listener);
    if (onClose) managed.closeListeners.add(onClose);
    return () => {
      managed.listeners.delete(listener);
      if (onClose) managed.closeListeners.delete(onClose);
    };
  }

  public closeSession(sessionId: string): boolean {
    const managed = this.sessions.get(sessionId);
    if (!managed) return false;
    // Deliver anything still inside the coalescing window before tearing down
    this.flushPending(managed);
    if (managed.pendingTimer) {
      clearTimeout(managed.pendingTimer);
      managed.pendingTimer = null;
    }
    managed.killRequested = true;
    try {
      managed.stdinWriter?.end?.();
    } catch {
      // ignore
    }
    if (managed.snapshot.status === "running") {
      killProcessTreeBestEffort(managed.snapshot.pid, managed.proc);
      managed.snapshot.status = "closed";
      managed.snapshot.exitedAt = Date.now();
    }
    for (const cb of [...managed.closeListeners]) {
      try {
        cb();
      } catch {
        // ignore
      }
    }
    managed.listeners.clear();
    managed.closeListeners.clear();
    this.sessions.delete(sessionId);
    return true;
  }

  public closeAll(): void {
    for (const id of [...this.sessions.keys()]) {
      this.closeSession(id);
    }
  }
}
