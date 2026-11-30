import { newId, type BotPerformanceMetrics, type HtirSpanRecord } from "@bot-factory/shared";
import type { SecretScrubber } from "../config";
import type { StateDatabase } from "../db/database";

export interface StartSpanOptions {
  traceId?: string;
  parentSpanId?: string | null;
  projectId?: string | null;
  missionId?: string | null;
  taskId?: string | null;
  agentId?: string | null;
  sessionId?: string | null;
  profileId?: string | null;
  engagementId?: string | null;
  evolutionId?: string | null;
  name: string;
  kind?: string;
  attributes?: Record<string, unknown>;
}

export interface ActiveSpan {
  traceId: string;
  spanId: string;
  end: (status?: "ok" | "error", extraAttrs?: Record<string, unknown>) => void;
}

export class TraceService {
  private readonly activeTurnSpanByAgent = new Map<string, Array<{ traceId: string; spanId: string }>>();

  constructor(
    private readonly db: StateDatabase,
    private readonly scrubber: SecretScrubber,
  ) {}

  private scrubValue(val: unknown): unknown {
    if (typeof val === "string") {
      return this.scrubber.scrub(val);
    }
    if (Array.isArray(val)) {
      return val.map((item) => this.scrubValue(item));
    }
    if (val && typeof val === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
        out[k] = this.scrubValue(v);
      }
      return out;
    }
    return val;
  }

  private scrubAttributes(attrs?: Record<string, unknown>): Record<string, unknown> {
    if (!attrs) return {};
    return this.scrubValue(attrs) as Record<string, unknown>;
  }

  public startSpan(opts: StartSpanOptions): ActiveSpan {
    const isTurnSpan = opts.kind === "turn" || opts.name === "agent.turn";
    const activeParent =
      !isTurnSpan && opts.agentId && opts.traceId === undefined && opts.parentSpanId === undefined
        ? this.activeTurnSpanByAgent.get(opts.agentId)?.at(-1)
        : undefined;
    const traceId = opts.traceId ?? activeParent?.traceId ?? newId("trace");
    const parentSpanId = opts.parentSpanId !== undefined ? opts.parentSpanId : (activeParent?.spanId ?? null);
    const spanId = newId("span");
    const startTs = Date.now();
    const scrubbedAttrs = this.scrubAttributes(opts.attributes);

    if (isTurnSpan && opts.agentId) {
      const stack = this.activeTurnSpanByAgent.get(opts.agentId) ?? [];
      stack.push({ traceId, spanId });
      this.activeTurnSpanByAgent.set(opts.agentId, stack);
    }

    if (!this.db.isClosed()) {
      this.db.insertHtirSpan({
        id: spanId,
        traceId,
        parentSpanId,
        projectId: opts.projectId ?? null,
        missionId: opts.missionId ?? null,
        taskId: opts.taskId ?? null,
        agentId: opts.agentId ?? null,
        sessionId: opts.sessionId ?? null,
        profileId: opts.profileId ?? null,
        engagementId: opts.engagementId ?? null,
        evolutionId: opts.evolutionId ?? null,
        name: this.scrubber.scrub(opts.name),
        kind: opts.kind ?? "internal",
        status: "ok",
        startTs,
        endTs: null,
        attributes: scrubbedAttrs,
      });
    }

    let ended = false;
    return {
      traceId,
      spanId,
      end: (status: "ok" | "error" = "ok", extraAttrs?: Record<string, unknown>) => {
        if (ended) return;
        ended = true;
        if (isTurnSpan && opts.agentId) {
          const stack = this.activeTurnSpanByAgent.get(opts.agentId);
          if (stack) {
            for (let i = stack.length - 1; i >= 0; i -= 1) {
              if (stack[i]?.spanId === spanId) {
                stack.splice(i, 1);
                break;
              }
            }
            if (stack.length === 0) this.activeTurnSpanByAgent.delete(opts.agentId);
          }
        }
        if (this.db.isClosed()) return;
        const scrubbedPatch = extraAttrs ? this.scrubAttributes(extraAttrs) : undefined;
        this.db.finishHtirSpan(spanId, {
          status,
          endTs: Date.now(),
          attributesPatch: scrubbedPatch,
        });
      },
    };
  }

  public async withSpan<T>(
    opts: StartSpanOptions,
    fn: (span: ActiveSpan) => Promise<T> | T,
  ): Promise<T> {
    const span = this.startSpan(opts);
    try {
      const result = await fn(span);
      span.end("ok");
      return result;
    } catch (err) {
      const rawMessage = err instanceof Error ? err.message : String(err);
      span.end("error", { errorMessage: this.scrubber.scrub(rawMessage) });
      throw err;
    }
  }

  public listTraces(opts?: {
    projectId?: string;
    profileId?: string;
    limit?: number;
  }): Array<{
    traceId: string;
    rootSpan: HtirSpanRecord;
    spanCount: number;
    startTs: number;
    endTs: number | null;
    status: string;
  }> {
    return this.db.listHtirTraces(opts);
  }

  public getTraceSpans(traceId: string): HtirSpanRecord[] {
    return this.db.getHtirTraceSpans(traceId);
  }

  public getProfileMetrics(profileId: string, sinceTs?: number): BotPerformanceMetrics {
    return this.db.getBotPerformanceMetrics(profileId, sinceTs);
  }

  public pruneIfNeeded(maxRows = 50_000): number {
    if (this.db.isClosed()) return 0;
    return this.db.pruneOldHtirSpans(maxRows);
  }
}
