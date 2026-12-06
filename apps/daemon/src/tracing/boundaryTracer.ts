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
    const rawDetail = input.detail ? JSON.stringify(input.detail) : "{}";
    const scrubbedDetail = this.scrubber.scrub(rawDetail).slice(0, MAX_DETAIL_CHARS);
    const rec: BoundaryTraceRecord = {
      id: newId("trc"),
      projectId: input.projectId ?? null,
      agentId: input.agentId ?? null,
      boundary: input.boundary,
      action: this.scrubber.scrub(input.action).slice(0, 120),
      status: input.status,
      durationMs: Math.max(0, Math.round(input.durationMs)),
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
