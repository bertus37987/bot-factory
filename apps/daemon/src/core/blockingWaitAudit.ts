import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/* --------------------------------------------------------------------------
 * Blocking-wait audit (measurement, not a gate)
 *
 * Three retry paths still stop the whole event loop with `Atomics.wait`: the artifact
 * writer, the artifact manifest reader and the SQLite busy retry. Each sleep is up to a
 * few hundred milliseconds, and during it no chat delta, no bot turn and no HTTP request
 * is served. With `BOT_FACTORY_WAIT_AUDIT_DIR` set, every sleep is counted per site and
 * the totals are written to a JSON file when the process exits, so "how often is this
 * hot" is a number instead of an opinion. Unset, the collector is inert.
 * ------------------------------------------------------------------------ */

export interface BlockingWaitAuditEntry {
  site: string;
  waits: number;
  totalMs: number;
}

const entries = new Map<string, BlockingWaitAuditEntry>();

function auditDir(): string | null {
  const dir = process.env.BOT_FACTORY_WAIT_AUDIT_DIR?.trim();
  return dir && dir.length > 0 ? dir : null;
}

export function isBlockingWaitAuditEnabled(): boolean {
  return auditDir() !== null;
}

function writeReport(): void {
  const dir = auditDir();
  if (!dir) return;
  try {
    mkdirSync(dir, { recursive: true });
    const payload = {
      pid: process.pid,
      recordedAt: new Date().toISOString(),
      totals: [...entries.values()].sort((a, b) => b.totalMs - a.totalMs),
    };
    writeFileSync(join(dir, `blocking-waits-${process.pid}.json`), `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  } catch {
    // A measurement must never break the process it measures.
  }
}


export function recordBlockingWait(site: string, ms: number): void {
  if (!auditDir()) return;
  const entry = entries.get(site) ?? { site, waits: 0, totalMs: 0 };
  entry.waits += 1;
  entry.totalMs += ms;
  entries.set(site, entry);
  writeReport();
}

/** Snapshot for tests and probes; never writes. */
export function readBlockingWaitAudit(): BlockingWaitAuditEntry[] {
  return [...entries.values()].sort((a, b) => b.totalMs - a.totalMs);
}

export function resetBlockingWaitAudit(): void {
  entries.clear();
}

// With the audit enabled, a run that hits nothing must still leave a file behind: an empty
// report proves the measurement ran, while a missing file would look like zero hits. The
// report is written from here and after every hit, never from an exit hook, because the test
// runner does not fire those.
writeReport();
