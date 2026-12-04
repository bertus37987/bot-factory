import type {
  HubConfig,
  ImageAttachment,
  ProviderInstanceDriver,
  RouteTarget,
  RuntimeKind as SharedRuntimeKind,
} from "@bot-factory/shared";

export type RuntimeKind = "native_http" | "acp_stdio" | "cli_stream";
export type AutonomyLevel = "spec" | "low" | "medium" | "high";
export type ReasoningEffort = "low" | "medium" | "high" | "max";

export interface ToolDefinition {
  name: string;
  description: string;
  parametersJsonSchema: Record<string, unknown>;
}

export type ToolCallExecutor = (call: {
  id: string;
  name: string;
  args: Record<string, unknown>;
}) => Promise<unknown>;

export interface RuntimeSessionSpec {
  agentId: string;
  sessionId: string;
  provider: string;
  model: string;
  cwd: string;
  systemPrompt: string;
  mcpServers?: Array<{ name: string; command: string; args: string[]; env?: Record<string, string> }>;
  autonomyLevel?: AutonomyLevel;
  reasoningEffort?: ReasoningEffort;
  mcpToken?: string;
  /** Optional profile tool allowlist enforced uniformly across native_http, cli_stream, and acp_stdio. */
  allowedTools?: string[];
  /** T3-Code original-harness Provider Instance metadata & isolated subprocess environment. */
  providerInstanceId?: string;
  driver?: ProviderInstanceDriver;
  configDir?: string | null;
  isolatedEnv?: Record<string, string>;
  commandOverride?: string;
  argsOverride?: string[];
}

export interface RuntimeSessionHandle {
  sessionId: string;
  agentId: string;
  runtimeKind: RuntimeKind;
  pid: number | null;
  externalSessionId?: string;
  provider?: string;
  model?: string;
  providerInstanceId?: string | null;
  driver?: ProviderInstanceDriver;
}

export interface TurnInput {
  userText: string;
  ephemeralContext?: string;
  history: Array<{ role: "user" | "assistant" | "system"; content: string }>;
  imageDataUrl?: string | null;
  images?: ImageAttachment[];
  reasoningEffort?: ReasoningEffort;
  autonomyLevel?: AutonomyLevel;
  tools?: ToolDefinition[];
  onToolCall?: ToolCallExecutor;
  maxToolSteps?: number;
}

/** Merge legacy `imageDataUrl` and `images[]` into a deduplicated attachment list. */
export function normalizeTurnImages(
  input: Pick<TurnInput, "imageDataUrl" | "images">,
): ImageAttachment[] {
  const out: ImageAttachment[] = [];
  const seenDataUrls = new Set<string>();
  const pushIfValid = (att: ImageAttachment | null | undefined) => {
    if (!att?.dataUrl || seenDataUrls.has(att.dataUrl)) return;
    seenDataUrls.add(att.dataUrl);
    out.push(att);
  };
  if (input.imageDataUrl) {
    pushIfValid({ dataUrl: input.imageDataUrl });
  }
  if (Array.isArray(input.images)) {
    for (const att of input.images) {
      pushIfValid(att);
    }
  }
  return out;
}

/** Parse a `data:<mime>;base64,<payload>` URL into mimeType + base64 payload. */
export function parseImageDataUrl(
  dataUrl: string | null | undefined,
  explicitMimeType?: string,
): { mimeType: string; data: string } | null {
  if (!dataUrl?.startsWith("data:")) return null;
  const match = /^data:([^;]+);base64,(.+)$/.exec(dataUrl);
  if (!match?.[1] || !match[2]) return null;
  return { mimeType: explicitMimeType?.trim() || match[1], data: match[2] };
}

export type NormalizedAgentEvent =
  | { type: "text_delta"; text: string }
  | { type: "thought"; text: string }
  | { type: "plan"; items: Array<{ title: string; status: "pending" | "in_progress" | "completed" | "cancelled" }> }
  | {
      type: "tool_call";
      toolCallId: string;
      title: string;
      status: "pending" | "in_progress" | "completed" | "failed";
      filePath?: string;
      diffPreview?: string;
      output?: string;
      exitCode?: number | null;
    }
  | {
      type: "tool_result";
      toolCallId: string;
      name: string;
      output: string;
      isError?: boolean;
    }
  | {
      type: "permission_escalated";
      requestId: string;
      reason: string;
      outcome?: "permission_park_timeout" | "permission_denied" | "permission_cancelled";
      permClassKey?: string;
    }
  | {
      type: "permission_requested";
      permissionId: string;
      agentId: string;
      sessionId: string;
      title: string;
      commandOrPath: string;
      reason: string;
      timeoutMs: number;
      permClassKey?: string;
    }
  | {
      type: "usage";
      tokenIn: number;
      tokenOut: number;
      cacheReadTokens?: number;
      cacheWriteTokens?: number;
      reportedCostUsd?: number;
    }
  | { type: "rate_limited"; retryAfterMs?: number; raw?: string }
  | { type: "done"; finalText: string }
  | { type: "error"; message: string };

export interface AgentRuntime {
  readonly kind: RuntimeKind;
  startSession(spec: RuntimeSessionSpec): Promise<RuntimeSessionHandle>;
  sendTurn(handle: RuntimeSessionHandle, input: TurnInput): AsyncIterable<NormalizedAgentEvent>;
  abort(handle: RuntimeSessionHandle, mode: "pause" | "hard_stop"): Promise<void>;
  closeSession(handle: RuntimeSessionHandle): Promise<void>;
  setConfig?(newConfig: HubConfig): void;
}

export interface ResolvedRoute extends RouteTarget {
  runtimeKind: RuntimeKind | SharedRuntimeKind;
  resolvedModelId: string;
  providerInstanceId?: string;
  driver?: ProviderInstanceDriver;
  configDir?: string | null;
}
