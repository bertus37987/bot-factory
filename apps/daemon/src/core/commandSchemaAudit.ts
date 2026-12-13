import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/* --------------------------------------------------------------------------
 * Command schema audit (measurement, not a gate)
 *
 * `OrchestrationEngine.executeCommand` takes a typed `RpcCommand`, but several call
 * sites assemble that object by hand. Before any of them can be validated strictly, we
 * need to know which ones would fail. With `BOT_FACTORY_SCHEMA_AUDIT_DIR` set, every
 * call is parsed against `RpcCommandSchema`, the outcome is aggregated, and nothing is
 * thrown or changed: the report is written to a JSON file when the process exits.
 *
 * With the variable unset the collector is inert, so production behaviour is unchanged.
 * ------------------------------------------------------------------------ */

export interface CommandSchemaAuditEntry {
  type: string;
  ok: boolean;
  issues: string[];
  /** First stack frame outside the engine, so a failure points at the caller. */
  caller: string | null;
  count: number;
}

const entries = new Map<string, CommandSchemaAuditEntry>();
let exitHookInstalled = false;
let pendingWrites = 0;

function auditDir(): string | null {
  const dir = process.env.BOT_FACTORY_SCHEMA_AUDIT_DIR?.trim();
  return dir && dir.length > 0 ? dir : null;
}

export function isCommandSchemaAuditEnabled(): boolean {
  return auditDir() !== null;
}

function callerFrame(): string | null {
  const stack = new Error().stack?.split("\n") ?? [];
  for (const line of stack) {
    if (!line.includes("commandSchemaAudit") && !line.includes("orchestration/engine.ts")) {
      const match = /\(?([^()\s]+:\d+:\d+)\)?\s*$/.exec(line.trim());
      if (match) return match[1];
    }
  }
  return null;
}

function flush(): void {
  const dir = auditDir();
  if (!dir) return;
  try {
    mkdirSync(dir, { recursive: true });
    const payload = {
      pid: process.pid,
      recordedAt: new Date().toISOString(),
      entries: [...entries.values()].sort((a, b) => b.count - a.count),
    };
    writeFileSync(join(dir, `schema-audit-${process.pid}.json`), `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  } catch {
    // A measurement must never break the run it measures.
  }
}

/** Flushes on demand; the test runner may end a process without a usable exit event. */
export function flushCommandSchemaAudit(): void {
  flush();
}

function installExitHook(): void {
  if (exitHookInstalled) return;
  exitHookInstalled = true;
  process.on("exit", flush);
  // `bun test` tears workers down without a reliable exit event, so keep the file fresh.
  const timer = setInterval(flush, 1_500);
  timer.unref?.();
}

export function recordCommandSchemaOutcome(params: {
  type: string;
  ok: boolean;
  issues: string[];
}): void {
  if (!isCommandSchemaAuditEnabled()) return;
  installExitHook();
  const issues = params.issues.length > 0 ? params.issues : ["(no issue)"];
  const caller = params.ok ? null : callerFrame();
  const key = `${params.type}|${caller ?? "-"}|${issues[0]}`;
  const existing = entries.get(key);
  if (existing) {
    existing.count += 1;
    pendingWrites += 1;
    if (pendingWrites >= 250) {
      pendingWrites = 0;
      flush();
    }
    return;
  }
  entries.set(key, {
    type: params.type,
    ok: params.ok,
    issues,
    caller,
    count: 1,
  });
  flush();
}


export function getCommandSchemaAuditReport(): CommandSchemaAuditEntry[] {
  return [...entries.values()].sort((a, b) => b.count - a.count);
}

export function resetCommandSchemaAudit(): void {
  entries.clear();
}
