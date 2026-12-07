import { newId, type BoundaryTraceKind, type BoundaryTraceRecord } from "@bot-factory/shared";
import type { SecretScrubber } from "../config";
import type { StateDatabase } from "../db/database";

/* --------------------------------------------------------------------------
 * Phase P13 — Bot & Harness-Boundary Tracer
 *
 * Records boundary spans across ACP, CLI, MCP, Git, Browser, Desktop,
 * Handoff, CodeMode, and Team operations (NOT internal LLM logits/mechanics),
 * with automatic secret scrubbing and bounded detail size.
 * ------------------------------------------------------------------------ */

const MAX_DETAIL_CHARS = 3_000;
const PRUNE_EVERY_N_SPANS = 250;

function boundDetailJson(serialized: string): string {
  const wrap = (preview: string) => JSON.stringify({ truncated: true, preview });
  const cut = (budget: number) => serialized.slice(0, budget).replace(/[\uD800-\uDBFF]$/, "");
  let best = wrap("");
  if (best.length > MAX_DETAIL_CHARS) return best.slice(0, MAX_DETAIL_CHARS);
  // Re-escaping quotes/newlines can shrink or grow the envelope, so search the
  // largest preview budget whose serialized form still fits the hard cap.
  let lo = 0;
  let hi = Math.min(serialized.length, MAX_DETAIL_CHARS);
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const candidate = wrap(cut(mid));
    if (candidate.length <= MAX_DETAIL_CHARS) {
      best = candidate;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return best;
}

function scrubDetailValue(value: unknown, scrubber: SecretScrubber, depth = 0): unknown {
  if (depth > 8) return "[max_depth]";
  if (typeof value === "string") return scrubber.scrub(value);
  if (typeof value === "bigint") return value.toString();
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.slice(0, 64).map((v) => scrubDetailValue(v, scrubber, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[scrubber.scrub(k)] = scrubDetailValue(v, scrubber, depth + 1);
  }
  return out;
}

export class BoundaryTracer {
  private spanCounter = 0;

  constructor(
    private readonly db: StateDatabase,
    private readonly scrubber: SecretScrubber,
  ) {}

  public recordSpan(input: {
    projectId?: string | null;
    agentId?: string | null;
    boundary: BoundaryTraceKind;
    action: string;
    status: "ok" | "error";
    durationMs: number;
    detail?: Record<string, unknown>;
  }): BoundaryTraceRecord {
    let scrubbedDetail = "{}";
    try {
      const scrubbedObj = input.detail ? scrubDetailValue(input.detail, this.scrubber) : {};
      const serialized = this.scrubber.scrub(JSON.stringify(scrubbedObj));
      scrubbedDetail =
        serialized.length <= MAX_DETAIL_CHARS ? serialized : boundDetailJson(serialized);
    } catch {
      scrubbedDetail = JSON.stringify({ error: "detail_serialization_failed" });
    }
    const rec: BoundaryTraceRecord = {
      id: newId("trc"),
      projectId: input.projectId ?? null,
      agentId: input.agentId ?? null,
      boundary: input.boundary,
      action: this.scrubber.scrub(input.action).slice(0, 120),
      status: input.status,
      durationMs: Number.isFinite(input.durationMs) ? Math.max(0, Math.round(input.durationMs)) : 0,
      detailJson: scrubbedDetail,
      createdAt: Date.now(),
    };
    try {
      this.db.insertBoundaryTrace(rec);
      this.spanCounter += 1;
      if (this.spanCounter % PRUNE_EVERY_N_SPANS === 0) {
        this.db.pruneOldOperationalRows();
      }
    } catch {
      // tracing must never break primary execution
    }
    return rec;
  }
}
