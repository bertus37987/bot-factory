import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/* --------------------------------------------------------------------------
 * Non-blocking atomic rename
 *
 * Windows holds directory and file handles open for antivirus scanners, editors and
 * indexers, so `renameSync` over a live file fails with EPERM/EBUSY/EACCES for a few
 * hundred milliseconds. Spinning in `while (Date.now() < until) {}` or sleeping in
 * `Atomics.wait` keeps the daemon's single thread busy for the whole retry window:
 * no chat delta, no bot turn, no HTTP request is served during it.
 *
 * This helper never occupies the event loop. It tries the rename immediately and, on a
 * transient lock, hands the retry to the timer queue and returns at once. The caller
 * gets "deferred" instead of a stall, and a give-up is reported through `onGiveUp`
 * rather than swallowed.
 * ------------------------------------------------------------------------ */

export const TRANSIENT_FS_LOCK_CODES: ReadonlySet<string> = new Set(["EPERM", "EBUSY", "EACCES"]);

/** Backoff grows linearly, matching the previous 25/50/75/100/125 ms schedule. */
const BACKOFF_BASE_MS = 25;
const MAX_DEFERRED_ATTEMPTS = 5;

export type RenameOutcome = "renamed" | "deferred";

export interface DeferredRenameOptions {
  /**
   * Called once when the rename finally gives up. Deferred attempts run outside the
   * caller's stack, so throwing there would be an unhandled rejection; the error is
   * reported here instead and the caller is expected to log it.
   */
  onGiveUp?: (err: unknown) => void;
  /** Overridable for tests; defaults to `BACKOFF_BASE_MS`. */
  backoffBaseMs?: number;
  /** Overridable for tests; defaults to `MAX_DEFERRED_ATTEMPTS`. */
  maxAttempts?: number;
}

function cleanupQuietly(tmpPath: string): void {
  try {
    rmSync(tmpPath, { force: true });
  } catch {
    // best effort
  }
}

/**
 * Renames `tmpPath` onto `targetPath` without ever blocking the event loop.
 *
 * Returns "renamed" when it landed synchronously (the normal case), "deferred" when a
 * transient lock pushed the remaining attempts onto the timer queue. A non-transient
 * filesystem error (ENOENT, EXDEV, a missing directory) still throws on the first
 * attempt, because that is a programming or configuration fault the caller must see.
 */
export function renameWithDeferredRetry(
  tmpPath: string,
  targetPath: string,
  opts: DeferredRenameOptions = {},
): RenameOutcome {
  const maxAttempts = opts.maxAttempts ?? MAX_DEFERRED_ATTEMPTS;
  const backoffBaseMs = opts.backoffBaseMs ?? BACKOFF_BASE_MS;

  const attempt = (current: number): RenameOutcome => {
    try {
      renameSync(tmpPath, targetPath);
      return "renamed";
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      const retryable = typeof code === "string" && TRANSIENT_FS_LOCK_CODES.has(code);
      if (!retryable) throw err;
      if (current >= maxAttempts) {
        cleanupQuietly(tmpPath);
        opts.onGiveUp?.(err);
        return "deferred";
      }
      const timer = setTimeout(() => {
        try {
          attempt(current + 1);
        } catch (retryErr) {
          cleanupQuietly(tmpPath);
          opts.onGiveUp?.(retryErr);
        }
      }, backoffBaseMs * (current + 1));
      // Never hold the process open just to finish a retry.
      timer.unref?.();
      return "deferred";
    }
  };

  return attempt(0);
}

/* --------------------------------------------------------------------------
 * The one atomic write
 *
 * Every writer goes through this function, so a failed write is decided in one
 * place. `lockPolicy` makes each caller say which kind of file it writes:
 *
 *   "fail"  — the caller reports the write (settings, compiled design tokens, a
 *             promoted self-mod file). The rename must land before the call
 *             returns, the live bytes are read back, and a lock or a mismatch
 *             throws. A caller can therefore never announce a save that did not
 *             happen, and no timer can land a stale copy later.
 *   "defer" — the file is a projection or a cache (decisions.json, the Plan.md
 *             block, the machine profile). A transient lock is retried in the
 *             timer queue and a give-up is logged, because the SQLite row or the
 *             in-memory value is the truth and staleness is harmless there.
 * ------------------------------------------------------------------------ */

export type LockPolicy = "fail" | "defer";

export interface AtomicWriteOptions {
  /** File mode for the temporary file, e.g. `0o600` for a secrets-bearing file. */
  mode?: number;
  /** Defaults to "fail". See the note above for which files may pick "defer". */
  lockPolicy?: LockPolicy;
}

/** Thrown when a claimed write did not reach the disk. Never swallowed by a caller. */
export class AtomicWriteNotAppliedError extends Error {
  readonly code = "atomic_write_not_applied";
  readonly targetPath: string;
  readonly reason: string;

  constructor(targetPath: string, reason: string) {
    super(`atomic_write_not_applied:${reason}:${targetPath}`);
    this.name = "AtomicWriteNotAppliedError";
    this.targetPath = targetPath;
    this.reason = reason;
  }
}

/**
 * Writes `content` to `targetPath` through a temp file and a rename, then checks what
 * is actually on disk. Returns only when the bytes are live; throws otherwise.
 */
export function writeFileAtomicVerified(
  targetPath: string,
  content: string | Buffer,
  opts: AtomicWriteOptions = {},
): void {
  mkdirSync(dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const fileOpts = opts.mode === undefined ? undefined : { mode: opts.mode };

  try {
    if (typeof content === "string") {
      writeFileSync(tmpPath, content, { encoding: "utf8", ...fileOpts });
    } else {
      writeFileSync(tmpPath, content, fileOpts);
    }
  } catch (err) {
    cleanupQuietly(tmpPath);
    throw err;
  }

  if ((opts.lockPolicy ?? "fail") === "defer") {
    renameWithDeferredRetry(tmpPath, targetPath, {
      onGiveUp: (err) =>
        console.warn(`[bot-factory] deferred write gave up for ${targetPath}:`, String(err)),
    });
    return;
  }

  try {
    renameSync(tmpPath, targetPath);
  } catch (err) {
    cleanupQuietly(tmpPath);
    const code = (err as NodeJS.ErrnoException)?.code;
    if (typeof code === "string" && TRANSIENT_FS_LOCK_CODES.has(code)) {
      throw new AtomicWriteNotAppliedError(targetPath, `locked:${code}`);
    }
    throw err;
  }

  const expected = typeof content === "string" ? Buffer.from(content, "utf8") : content;
  let live: Buffer | null = null;
  try {
    live = readFileSync(targetPath);
  } catch {
    live = null;
  }
  if (!live || !live.equals(expected)) {
    throw new AtomicWriteNotAppliedError(targetPath, "bytes_mismatch");
  }
}
