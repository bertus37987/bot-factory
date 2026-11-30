import { CodeMode, Tool } from "@opencode/codemode";
import { Effect } from "effect";
import type { EngineOperations } from "../orchestration/engineContext";
import { handleMcpToolCall } from "../orchestration/engineMcpTools";
import { getToolRegistryForScope, type ToolRegistry } from "./toolRegistry";

export const CODEMODE_HARD_LIMITS = {
  timeoutMs: 5000,
  maxToolCalls: 32,
  maxOutputBytes: 65536,
} as const;

/** Total serialized bytes all tool results may add up to within one execution. */
const MAX_TOTAL_TOOL_RESULT_BYTES = 4 * CODEMODE_HARD_LIMITS.maxOutputBytes;

export interface CodeModeLimits {
  timeoutMs?: number;
  maxToolCalls?: number;
  maxOutputBytes?: number;
}

export interface CodeModeBody {
  projectId: string | null;
  agentId: string;
}

interface ProfileLookupDb {
  getBotProfile?: (id: string) => { allowedTools?: string[] } | null;
}

interface TraceServiceLike {
  withSpan?: <T>(
    opts: {
      projectId?: string | null;
      agentId?: string | null;
      sessionId?: string | null;
      profileId?: string | null;
      engagementId?: string | null;
      name: string;
      kind?: string;
      attributes?: Record<string, unknown>;
    },
    fn: () => Promise<T> | T,
  ) => Promise<T>;
}

export interface CodeModeQueryResult {
  ok: boolean;
  value?: unknown;
  error?: unknown;
  logs?: string[];
  warnings?: unknown[];
  truncated?: boolean;
  toolCalls: Array<{ name: string }>;
}

function clamp(value: number | undefined, ceiling: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 1) return ceiling;
  return Math.min(Math.trunc(value), ceiling);
}

export function clampCodeModeLimits(limits?: CodeModeLimits): Required<CodeModeLimits> {
  return {
    timeoutMs: clamp(limits?.timeoutMs, CODEMODE_HARD_LIMITS.timeoutMs),
    maxToolCalls: clamp(limits?.maxToolCalls, CODEMODE_HARD_LIMITS.maxToolCalls),
    maxOutputBytes: clamp(limits?.maxOutputBytes, CODEMODE_HARD_LIMITS.maxOutputBytes),
  };
}

function byteLength(text: string): number {
  return Buffer.byteLength(text, "utf8");
}

function deepScrub(ctx: EngineOperations, value: unknown, depth = 0): unknown {
  if (typeof value === "string") return ctx.scrubber.scrub(value);
  if (value === null || typeof value !== "object") return value;
  if (depth > 32) return null;
  if (Array.isArray(value)) return value.map((v) => deepScrub(ctx, v, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = deepScrub(ctx, v, depth + 1);
  }
  return out;
}

function scrubError(ctx: EngineOperations, err: unknown): string {
  return ctx.scrubber.scrub(err instanceof Error ? err.message : String(err));
}

function toolInputSchema(registry: ToolRegistry, name: string): Record<string, unknown> {
  return (registry.getEntry(name)?.inputSchema ?? { type: "object", properties: {} }) as Record<string, unknown>;
}

/**
 * Builds the read-only CodeMode toolset. Every `execute` re-enters `handleMcpToolCall` with
 * `scoped: true`, so project/agent/scope/status checks always apply. Never queries the DB directly.
 */
function buildTools(
  ctx: EngineOperations,
  body: CodeModeBody,
  limits: Required<CodeModeLimits>,
  registry: ToolRegistry,
  allowedTools?: string[],
): Record<string, Tool.Tool<never>> {
  let calls = 0;
  let totalBytes = 0;
  const tools: Record<string, Tool.Tool<never>> = {};
  for (const entry of registry.listReadOnly(allowedTools)) {
    const toolName = entry.name;
    tools[toolName] = Tool.make({
      description: entry.description,
      // biome-ignore lint/suspicious/noExplicitAny: render-only JSON Schema document
      input: toolInputSchema(registry, toolName) as any,
      output: { type: "object", additionalProperties: true },
      execute: (input: unknown) =>
        Effect.gen(function* () {
          calls += 1;
          if (calls > limits.maxToolCalls) {
            return yield* Effect.fail(new Error(`codemode_max_tool_calls_exceeded:${limits.maxToolCalls}`));
          }
          const args =
            input !== null && typeof input === "object" && !Array.isArray(input)
              ? (input as Record<string, unknown>)
              : {};
          const raw = yield* Effect.tryPromise({
            try: () =>
              handleMcpToolCall(ctx, toolName, {
                projectId: body.projectId,
                agentId: body.agentId,
                args,
                scoped: true,
              }),
            catch: (err) => new Error(scrubError(ctx, err)),
          });
          const scrubbed = deepScrub(ctx, raw ?? {});
          const serialized = JSON.stringify(scrubbed) ?? "{}";
          totalBytes += byteLength(serialized);
          if (totalBytes > MAX_TOTAL_TOOL_RESULT_BYTES) {
            return yield* Effect.fail(new Error(`codemode_tool_output_cap_exceeded:${MAX_TOTAL_TOOL_RESULT_BYTES}`));
          }
          return scrubbed as Record<string, unknown>;
        }),
    });
  }
  return tools;
}

/** Runs a confined CodeMode program with read-only `tools.bf_*` access. Never throws. */
export async function executeCodeModeQuery(
  ctx: EngineOperations,
  body: CodeModeBody,
  code: string,
  limitsOverride?: CodeModeLimits,
): Promise<CodeModeQueryResult> {
  if (typeof code !== "string" || !code.trim()) {
    return { ok: false, error: { kind: "ParseError", message: "code_required" }, toolCalls: [] };
  }
  const limits = clampCodeModeLimits(limitsOverride);
  const agent = ctx.db.getAgent(body.agentId);
  const scope = agent?.scope ?? "peer";
  const profileDb = ctx.db as unknown as ProfileLookupDb;
  const profile =
    agent?.profileId && typeof profileDb.getBotProfile === "function"
      ? profileDb.getBotProfile(agent.profileId)
      : null;
  const allowedTools =
    profile && Array.isArray(profile.allowedTools) && profile.allowedTools.length > 0
      ? profile.allowedTools
      : undefined;
  const scopedRegistry = getToolRegistryForScope(scope);

  const run = async (): Promise<CodeModeQueryResult> => {
    try {
      const tools = buildTools(ctx, body, limits, scopedRegistry, allowedTools);
      const res = await Effect.runPromise(CodeMode.execute({ tools, code, limits }));
      const logs = (res.logs ?? []).map((l) => ctx.scrubber.scrub(l));
      const toolCalls = res.toolCalls.map((c) => ({ name: c.name }));
      if (res.ok === false) {
        return {
          ok: false,
          error: deepScrub(ctx, res.error),
          logs,
          ...(res.truncated ? { truncated: true } : {}),
          toolCalls,
        };
      }
      let value = deepScrub(ctx, res.value);
      let truncated = res.truncated === true;
      const serialized = JSON.stringify(value) ?? "null";
      if (byteLength(serialized) > limits.maxOutputBytes) {
        value = `${serialized.slice(0, limits.maxOutputBytes >> 1)}…[truncated]`;
        truncated = true;
      }
      return {
        ok: true,
        value,
        logs,
        ...(res.warnings ? { warnings: res.warnings.map((w) => deepScrub(ctx, w)) } : {}),
        ...(truncated ? { truncated: true } : {}),
        toolCalls,
      };
    } catch (err) {
      return {
        ok: false,
        error: { kind: "ExecutionFailure", message: scrubError(ctx, err) },
        toolCalls: [],
      };
    }
  };

  const traceService = (ctx as unknown as { traceService?: TraceServiceLike }).traceService;
  if (traceService && typeof traceService.withSpan === "function") {
    return await traceService.withSpan(
      {
        projectId: body.projectId ?? agent?.projectId ?? null,
        agentId: body.agentId,
        sessionId: agent?.activeSessionId ?? null,
        profileId: agent?.profileId ?? null,
        engagementId: agent?.engagementId ?? null,
        name: "codemode.query",
        kind: "tool",
        attributes: {
          scope,
          maxToolCalls: limits.maxToolCalls,
          timeoutMs: limits.timeoutMs,
        },
      },
      () => run(),
    );
  }
  return await run();
}
