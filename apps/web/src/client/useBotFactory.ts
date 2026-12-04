import { startTransition, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  AgentRecord,
  AnnotationRecord,
  ArtifactEntry,
  AutonomyLevel,
  BotEvolutionRecord,
  BotFeedbackRecord,
  BotPerformanceMetrics,
  BotProfileRecord,
  ChatToolCallEvent,
  ChatTurnCompletionEvent,
  CheckpointRecord,
  CrewRecord,
  CrossTeamAuditRecord,
  DebateMessageRecord,
  DebateRecord,
  EscalationRecord,
  ExplicitRouteOverride,
  GitDiffResponse,
  HtirSpanRecord,
  HubConfig,
  McpServerConfigRecord,
  McpToolSchemaEntry,
  MemoryFactRecord,
  MergeQueueEntry,
  MetaChatToolCall,
  PermissionRequestRecord,
  ProjectEngagementRecord,
  ProjectRecord,
  ProviderInstanceConfig,
  ProviderInstanceDriver,
  QuietStatusProjection,
  ReasoningEffort,
  RepoFileEntry,
  RpcCommand,
  SelfModProposalRecord,
  SkillRecord,
  SubscriptionTopic,
  TaskRecord,
  TeamChatMessageRecord,
  TeamGoalRecord,
  TimelineItem,
  VerificationReportRecord,
  WsServerMessage,
} from "@bot-factory/shared";

function newId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
}

export interface ChatStreamingSnapshot {
  text: string;
  thought: string;
}

export interface BotsStreamingSnapshot {
  textByAgent: Record<string, string>;
  thoughtByAgent: Record<string, string>;
}

export interface StreamingStore {
  subscribe: (listener: () => void) => () => void;
  getChatSnapshot: () => ChatStreamingSnapshot;
  getBotsSnapshot: () => BotsStreamingSnapshot;
  isChatStreaming: () => boolean;
}

interface StreamingStoreController {
  store: StreamingStore;
  appendChatText: (delta: string) => void;
  appendChatThought: (delta: string) => void;
  clearChat: () => void;
  appendBotText: (agentId: string, delta: string) => void;
  appendBotThought: (agentId: string, delta: string) => void;
  clearAgent: (agentId: string) => void;
  clearAgentThought: (agentId: string) => void;
  resetAll: () => void;
  dispose: () => void;
}

function createStreamingStore(): StreamingStoreController {
  let chatText = "";
  let chatThought = "";
  const botTextByAgent: Record<string, string> = {};
  const botThoughtByAgent: Record<string, string> = {};

  let chatSnapshot: ChatStreamingSnapshot = { text: "", thought: "" };
  let botsSnapshot: BotsStreamingSnapshot = { textByAgent: {}, thoughtByAgent: {} };
  let chatStreaming = false;

  let chatDirty = false;
  let botsDirty = false;
  let rafId: number | null = null;
  let timeoutId: ReturnType<typeof setTimeout> | null = null;
  const listeners = new Set<() => void>();

  const cancelScheduled = () => {
    if (rafId !== null && typeof cancelAnimationFrame === "function") {
      cancelAnimationFrame(rafId);
      rafId = null;
    }
    if (timeoutId !== null) {
      clearTimeout(timeoutId);
      timeoutId = null;
    }
  };

  const emitIfDirty = () => {
    if (!chatDirty && !botsDirty) return;
    if (chatDirty) {
      chatSnapshot = { text: chatText, thought: chatThought };
      chatStreaming = chatText.length > 0 || chatThought.length > 0;
      chatDirty = false;
    }
    if (botsDirty) {
      botsSnapshot = {
        textByAgent: { ...botTextByAgent },
        thoughtByAgent: { ...botThoughtByAgent },
      };
      botsDirty = false;
    }
    for (const listener of listeners) {
      listener();
    }
  };

  const scheduleFlush = () => {
    if (rafId !== null || timeoutId !== null) return;
    if (typeof requestAnimationFrame === "function") {
      rafId = requestAnimationFrame(() => {
        rafId = null;
        emitIfDirty();
      });
    } else {
      timeoutId = setTimeout(() => {
        timeoutId = null;
        emitIfDirty();
      }, 16);
    }
  };

  const flushNow = () => {
    cancelScheduled();
    emitIfDirty();
  };

  return {
    store: {
      subscribe: (listener) => {
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
        };
      },
      getChatSnapshot: () => chatSnapshot,
      getBotsSnapshot: () => botsSnapshot,
      isChatStreaming: () => chatStreaming,
    },
    appendChatText: (delta) => {
      if (!delta) return;
      chatText += delta;
      chatDirty = true;
      scheduleFlush();
    },
    appendChatThought: (delta) => {
      if (!delta) return;
      chatThought += delta;
      chatDirty = true;
      scheduleFlush();
    },
    clearChat: () => {
      if (chatText || chatThought || chatSnapshot.text || chatSnapshot.thought) {
        chatText = "";
        chatThought = "";
        chatDirty = true;
      }
      flushNow();
    },
    appendBotText: (agentId, delta) => {
      if (!delta) return;
      botTextByAgent[agentId] = (botTextByAgent[agentId] ?? "") + delta;
      botsDirty = true;
      scheduleFlush();
    },
    appendBotThought: (agentId, delta) => {
      if (!delta) return;
      botThoughtByAgent[agentId] = (botThoughtByAgent[agentId] ?? "") + delta;
      botsDirty = true;
      scheduleFlush();
    },
    clearAgent: (agentId) => {
      const changed = agentId in botTextByAgent || agentId in botThoughtByAgent;
      if (changed) {
        delete botTextByAgent[agentId];
        delete botThoughtByAgent[agentId];
        botsDirty = true;
      }
      flushNow();
    },
    clearAgentThought: (agentId) => {
      if (agentId in botThoughtByAgent) {
        delete botThoughtByAgent[agentId];
        botsDirty = true;
      }
      flushNow();
    },
    resetAll: () => {
      const hadChat = Boolean(chatText || chatThought || chatSnapshot.text || chatSnapshot.thought);
      const hadBots =
        Object.keys(botTextByAgent).length > 0 ||
        Object.keys(botThoughtByAgent).length > 0 ||
        Object.keys(botsSnapshot.textByAgent).length > 0 ||
        Object.keys(botsSnapshot.thoughtByAgent).length > 0;
      chatText = "";
      chatThought = "";
      for (const key of Object.keys(botTextByAgent)) delete botTextByAgent[key];
      for (const key of Object.keys(botThoughtByAgent)) delete botThoughtByAgent[key];
      if (hadChat) chatDirty = true;
      if (hadBots) botsDirty = true;
      flushNow();
    },
    dispose: () => {
      cancelScheduled();
      chatDirty = false;
      botsDirty = false;
    },
  };
}

export function useChatStreaming(store: StreamingStore): ChatStreamingSnapshot {
  const [snap, setSnap] = useState<ChatStreamingSnapshot>(() => store.getChatSnapshot());
  useEffect(() => {
    setSnap(store.getChatSnapshot());
    return store.subscribe(() => {
      const next = store.getChatSnapshot();
      startTransition(() => {
        setSnap((prev) => (prev === next ? prev : next));
      });
    });
  }, [store]);
  return snap;
}

export function useIsChatStreaming(store: StreamingStore): boolean {
  const [streaming, setStreaming] = useState<boolean>(() => store.isChatStreaming());
  useEffect(() => {
    setStreaming(store.isChatStreaming());
    return store.subscribe(() => {
      const next = store.isChatStreaming();
      startTransition(() => {
        setStreaming((prev) => (prev === next ? prev : next));
      });
    });
  }, [store]);
  return streaming;
}

export function useBotsStreaming(store: StreamingStore): BotsStreamingSnapshot {
  const [snap, setSnap] = useState<BotsStreamingSnapshot>(() => store.getBotsSnapshot());
  useEffect(() => {
    setSnap(store.getBotsSnapshot());
    return store.subscribe(() => {
      const next = store.getBotsSnapshot();
      startTransition(() => {
        setSnap((prev) => (prev === next ? prev : next));
      });
    });
  }, [store]);
  return snap;
}

export interface ArtifactCardEvent {
  id: string;
  projectId: string;
  title: string;
  subtitle: string;
  artifactPath?: string;
  kind?: "artifact" | "delegation" | "review_merge" | "blocked" | "milestone";
  goalId?: string | null;
  status?: string;
  verifiedTaskIds?: string[];
  blockedReasons?: string[];
  createdAt: number;
}

export interface ProviderSummary {
  name: string;
  runtime: string;
  models: string[];
}

export interface SecretPresenceEntry {
  key: string;
  present: boolean;
  source: string;
}

export interface L1MemoryEntry {
  target: string;
  projectId?: string | null;
  filePath?: string;
  content: string;
  usedChars: number;
  maxChars: number;
  gaugeHeader: string;
}

export interface MergeFailureNotice {
  projectId: string;
  taskId: string;
  error: string;
  conflicts: string[];
  preMergeRef: string | null;
  at: number;
}

export interface TraceSummary {
  traceId: string;
  rootSpan: HtirSpanRecord;
  spanCount: number;
  startTs: number;
  endTs: number | null;
  status: string;
}

export interface ProfileMemoryResponse {
  profileId: string;
  path: string;
  content: string;
  facts: MemoryFactRecord[];
}

export interface ProfileEvolutionResponse {
  profileId: string;
  evolutions: BotEvolutionRecord[];
  feedback: BotFeedbackRecord[];
}

export interface ProfileDetailsPayload {
  profile: BotProfileRecord | null;
  memory: ProfileMemoryResponse | null;
  metrics: BotPerformanceMetrics | null;
  evolutions: BotEvolutionRecord[];
  feedback: BotFeedbackRecord[];
}

export interface ProviderInstanceTestResponse {
  ok: boolean;
  instanceId: string;
  driver: ProviderInstanceDriver;
  authStatus: ProviderInstanceConfig["authStatus"];
  command: string | null;
  configDir: string | null;
  versionOutput?: string;
  isolatedEnvKeys: string[];
  detail: string;
  instance?: ProviderInstanceConfig;
}

export interface McpServerTestResponse {
  ok: boolean;
  server: McpServerConfigRecord;
  tools: McpToolSchemaEntry[];
  error?: string;
}

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
export type RpcCommandInput = DistributiveOmit<RpcCommand, "commandId"> & { commandId?: string };
export type ProviderInstanceUpsertInput = Omit<
  Extract<RpcCommand, { type: "provider_instance.upsert" }>,
  "commandId" | "type"
>;
export type McpServerUpsertInput = Omit<Extract<RpcCommand, { type: "mcp.upsert" }>, "commandId" | "type">;
export type CreateBotProfileInput = Omit<Extract<RpcCommand, { type: "profile.create" }>, "commandId" | "type">;
export type UpdateBotProfileInput = Omit<Extract<RpcCommand, { type: "profile.update" }>, "commandId" | "type">;

const INITIAL_QUIET_STATUS: QuietStatusProjection = {
  activeProjects: 0,
  runningBots: 0,
  waitingReviews: 0,
  openAnnotations: 0,
  activeDebates: 0,
  stagedSelfMods: 0,
  inboxNotices: [],
};

function upsertById<T extends { id: string }>(list: T[], item: T, prepend = false): T[] {
  const idx = list.findIndex((entry) => entry.id === item.id);
  if (idx >= 0) {
    return list.map((entry) => (entry.id === item.id ? item : entry));
  }
  return prepend ? [item, ...list] : [...list, item];
}

function mergeGoals(existing: TeamGoalRecord[], incoming: TeamGoalRecord[]): TeamGoalRecord[] {
  const map = new Map<string, TeamGoalRecord>();
  for (const g of existing) map.set(g.goalId, g);
  for (const g of incoming) map.set(g.goalId, g);
  return Array.from(map.values()).sort((a, b) => b.updatedAt - a.updatedAt);
}

export interface ConversationSummary {
  /** Stable id: "main" for global Main Agent, or projectId for a project thread. */
  id: string;
  kind: "main" | "project";
  projectId: string | null;
  title: string;
  /** Single-line trimmed preview snippet (<= 96 chars). */
  lastMessageSnippet: string;
  /** Epoch ms of latest message, tool step, task, or project activity. */
  lastActivityAt: number;
  /** True while the main agent or any project bot is actively working or debating. */
  isActive: boolean;
  /** Non-sidekick bots in scope currently working or debating. */
  activeBotCount: number;
  /** Total non-sidekick bots assigned to this scope. */
  totalBotCount: number;
  /** Pending escalations requiring user input in this scope. */
  needsYouCount: number;
  /** Unread message/escalation count since last marked read. */
  unreadCount: number;
  hasUnread: boolean;
  /** Tool call steps recorded in this scope. */
  stepCount: number;
}

export interface ConversationStats {
  total: number;
  active: number;
  unread: number;
}

const MAX_CHAT_TOOL_CALLS = 200;

function formatToolPayloadSnippet(cleaned: string): string {
  const withoutToolJson = cleaned.replace(
    /^(?:[a-z]+_[a-z0-9_]+\s*(?:·|:|-)\s*)?\{\s*"[^"]+"\s*:[\s\S]*$/i,
    "",
  );
  if (withoutToolJson !== cleaned && withoutToolJson.trim().length === 0) {
    return "Werkzeug ausgeführt";
  }
  if (/^\s*[[{]\s*(?:"[^"]*"\s*:|[[{])/.test(cleaned)) {
    return "Werkzeug ausgeführt";
  }
  return cleaned;
}

function summarizeSnippet(raw: string | null | undefined, maxChars = 48): string {
  if (!raw) return "";
  const stripped = raw
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/[*_`#>]+/g, "")
    .replace(/^(?:\[[^\]\n]*(?:\/|·|local-sim|mock)[^\]\n]*\]\s*)+/i, "")
    .replace(
      /\bProject workspace ready(?:\s+(?:at|in)\s+(?:[A-Za-z]:\\[^\s,;)]+|\/[^\s,;)]+))?\.?/gi,
      "Projekt bereit",
    )
    .replace(
      /[A-Za-z]:\\(?:[^\s,;)]+\\)*([^\s,;)]*)/g,
      (_match, leaf: string) => (leaf && leaf.length > 0 ? leaf : "Projektordner"),
    )
    .replace(
      /\/(?:Users|home|var|tmp|mnt|srv|opt|workspace)\/(?:[^\s,;)]+\/)*([^\s,;)]*)/g,
      (_match, leaf: string) => (leaf && leaf.length > 0 ? leaf : "Projektordner"),
    )
    .replace(/\s+/g, " ")
    .trim();
  if (!stripped) return "";
  const plain = formatToolPayloadSnippet(stripped);
  if (plain.length <= maxChars) return plain;
  return `${plain.slice(0, maxChars - 1).trimEnd()}…`;
}

/** Pure state reconciler for `escalation.decided` / `escalation.expired` WS events. */
export function reconcileEscalationRemoval(
  prevStatus: QuietStatusProjection,
  prevAgents: AgentRecord[],
  removed: Pick<EscalationRecord, "id" | "agentId">,
): { nextStatus: QuietStatusProjection; nextAgents: AgentRecord[] } {
  const existing = prevStatus.pendingEscalations ?? [];
  const nextPending = existing.filter((e) => e.id !== removed.id);
  const nextStatus: QuietStatusProjection = {
    ...prevStatus,
    pendingEscalations: nextPending,
  };
  if (!removed.agentId) {
    return { nextStatus, nextAgents: prevAgents };
  }
  const hasOtherPending = nextPending.some((e) => e.agentId === removed.agentId);
  if (hasOtherPending) {
    return { nextStatus, nextAgents: prevAgents };
  }
  const nextAgents = prevAgents.map((agent) =>
    agent.id === removed.agentId && agent.status === "requires_action"
      ? { ...agent, status: "idle" as const }
      : agent,
  );
  return { nextStatus, nextAgents };
}

function topicEntityId(topic: string): string | undefined {
  const segments = topic.split(":");
  return segments.length > 1 ? segments[1] : undefined;
}

export function useBotFactory() {
  const wsRef = useRef<WebSocket | null>(null);
  const pendingAcks = useRef(
    new Map<
      string,
      { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }
    >(),
  );
  const pendingOptimisticChatsRef = useRef(
    new Map<string, { optId: string; commandId: string; text: string; createdAt: number; confirmed: boolean }>(),
  );
  const topicRefCounts = useRef(new Map<SubscriptionTopic, number>());
  const reconnectAttemptRef = useRef(0);
  const reconnectNowRef = useRef<(() => void) | null>(null);
  const activeCodeContextRef = useRef<{ projectId: string | null; agentId: string | null }>({
    projectId: null,
    agentId: null,
  });
  const contextRefreshTimersRef = useRef(new Map<string, ReturnType<typeof setTimeout>>());
  const codeContextAbortRef = useRef<AbortController | null>(null);
  const codeContextRequestIdRef = useRef(0);

  const [connected, setConnected] = useState(false);
  const [hydrated, setHydrated] = useState(false);
  const [authRequired, setAuthRequired] = useState(false);
  const [reconnectingAttempt, setReconnectingAttempt] = useState(0);

  const [quietStatus, setQuietStatus] = useState<QuietStatusProjection>(INITIAL_QUIET_STATUS);
  const [projects, setProjects] = useState<ProjectRecord[]>([]);
  const [agents, setAgents] = useState<AgentRecord[]>([]);
  const [providers, setProviders] = useState<ProviderSummary[]>([]);
  const [chatMessages, setChatMessages] = useState<TimelineItem[]>([]);
  const [chatCards, setChatCards] = useState<ArtifactCardEvent[]>([]);
  const [chatToolCalls, setChatToolCalls] = useState<MetaChatToolCall[]>([]);
  const [chatTurnCompletions, setChatTurnCompletions] = useState<ChatTurnCompletionEvent[]>([]);
  const [lastTurnDurationMs, setLastTurnDurationMs] = useState<number | null>(null);
  const [lastReadAtByConversation, setLastReadAtByConversation] = useState<Record<string, number>>(() => ({
    main: Date.now(),
  }));
  const statusCoalesceRef = useRef<{
    pending: Partial<QuietStatusProjection> | null;
    lastFlushedAt: number;
    timer: ReturnType<typeof setTimeout> | null;
  }>({ pending: null, lastFlushedAt: 0, timer: null });
  const streamingStoreRef = useRef<StreamingStoreController | null>(null);
  if (streamingStoreRef.current === null) {
    streamingStoreRef.current = createStreamingStore();
  }
  const streamingController = streamingStoreRef.current;

  const [tasksByProject, setTasksByProject] = useState<Record<string, TaskRecord[]>>({});
  const [goalsByProject, setGoalsByProject] = useState<Record<string, TeamGoalRecord[]>>({});
  const [artifactsByProject, setArtifactsByProject] = useState<Record<string, ArtifactEntry[]>>({});
  const [annotationsByProject, setAnnotationsByProject] = useState<Record<string, AnnotationRecord[]>>({});
  const [timelinesByAgent, setTimelinesByAgent] = useState<Record<string, TimelineItem[]>>({});
  const [debatesByProject, setDebatesByProject] = useState<Record<string, DebateRecord[]>>({});
  const [debateMessagesByDebate, setDebateMessagesByDebate] = useState<Record<string, DebateMessageRecord[]>>({});
  const [verificationsByProject, setVerificationsByProject] = useState<Record<string, VerificationReportRecord[]>>({});
  const [selfModProposals, setSelfModProposals] = useState<SelfModProposalRecord[]>([]);
  const [repoFilesByProject, setRepoFilesByProject] = useState<Record<string, RepoFileEntry[]>>({});
  const [gitDiffByProject, setGitDiffByProject] = useState<Record<string, GitDiffResponse>>({});
  const [checkpointsByProject, setCheckpointsByProject] = useState<Record<string, CheckpointRecord[]>>({});
  const [pendingPermissions, setPendingPermissions] = useState<PermissionRequestRecord[]>([]);
  const [lastMergeFailure, setLastMergeFailure] = useState<MergeFailureNotice | null>(null);

  const [configData, setConfigData] = useState<HubConfig | null>(null);
  const [secretsPresence, setSecretsPresence] = useState<SecretPresenceEntry[]>([]);
  const [l1Memory, setL1Memory] = useState<Record<string, L1MemoryEntry>>({});
  const [l2Facts, setL2Facts] = useState<MemoryFactRecord[]>([]);

  const [profiles, setProfiles] = useState<BotProfileRecord[]>([]);
  const [crews, setCrews] = useState<CrewRecord[]>([]);
  const [engagementsByProject, setEngagementsByProject] = useState<Record<string, ProjectEngagementRecord[]>>({});
  const [crossTeamAuditsByProject, setCrossTeamAuditsByProject] = useState<Record<string, CrossTeamAuditRecord[]>>({});
  const [traces, setTraces] = useState<TraceSummary[]>([]);
  const [skillsCatalog, setSkillsCatalog] = useState<SkillRecord[]>([]);
  const [botMemoryByProfile, setBotMemoryByProfile] = useState<Record<string, ProfileMemoryResponse>>({});
  const [botMetricsByProfile, setBotMetricsByProfile] = useState<Record<string, BotPerformanceMetrics>>({});
  const [botEvolutionsByProfile, setBotEvolutionsByProfile] = useState<Record<string, BotEvolutionRecord[]>>({});
  const [botFeedbackByProfile, setBotFeedbackByProfile] = useState<Record<string, BotFeedbackRecord[]>>({});
  const [teamChatMessagesByEngagement, setTeamChatMessagesByEngagement] = useState<
    Record<string, TeamChatMessageRecord[]>
  >({});
  const [mergeQueueByProject, setMergeQueueByProject] = useState<Record<string, MergeQueueEntry[]>>({});
  const [providerInstances, setProviderInstances] = useState<ProviderInstanceConfig[]>([]);
  const [mcpServers, setMcpServers] = useState<McpServerConfigRecord[]>([]);

  const setActiveCodeContext = useCallback((projectId: string | null, agentId: string | null) => {
    activeCodeContextRef.current = { projectId, agentId };
  }, []);

  const refreshProjectCodeContext = useCallback(async (projectId: string, agentId?: string | null) => {
    const qs = agentId ? `?agentId=${encodeURIComponent(agentId)}` : "";
    codeContextAbortRef.current?.abort();
    const controller = new AbortController();
    codeContextAbortRef.current = controller;
    const requestId = ++codeContextRequestIdRef.current;
    const isCurrentRequest = () => codeContextAbortRef.current === controller && codeContextRequestIdRef.current === requestId;

    try {
      const [filesRes, diffRes] = await Promise.all([
        fetch(`/api/projects/${encodeURIComponent(projectId)}/files${qs}`, { signal: controller.signal }).catch(() => null),
        fetch(`/api/projects/${encodeURIComponent(projectId)}/diff${qs}`, { signal: controller.signal }).catch(() => null),
      ]);
      if (!isCurrentRequest() || controller.signal.aborted) return;
      if (filesRes?.status === 401 || diffRes?.status === 401) {
        setAuthRequired(true);
        return;
      }
      if (filesRes?.ok) {
        const data = (await filesRes.json()) as { files?: RepoFileEntry[] };
        if (!isCurrentRequest() || controller.signal.aborted) return;
        const files = data.files;
        if (Array.isArray(files)) {
          setRepoFilesByProject((prev) => ({ ...prev, [projectId]: files }));
        }
      }
      if (diffRes?.ok) {
        const diff = (await diffRes.json()) as GitDiffResponse;
        if (!isCurrentRequest() || controller.signal.aborted) return;
        if (diff && typeof diff.filesChanged === "number") {
          setGitDiffByProject((prev) => ({ ...prev, [projectId]: diff }));
        }
      }
    } catch {
      return;
    }
  }, []);

  const scheduleProjectContextRefresh = useCallback(
    (projectId: string) => {
      if (!projectId) return;
      const existing = contextRefreshTimersRef.current.get(projectId);
      if (existing) clearTimeout(existing);
      const timer = setTimeout(() => {
        contextRefreshTimersRef.current.delete(projectId);
        const ctx = activeCodeContextRef.current;
        const agentId = ctx.projectId === projectId ? ctx.agentId : undefined;
        void refreshProjectCodeContext(projectId, agentId);
      }, 180);
      contextRefreshTimersRef.current.set(projectId, timer);
    },
    [refreshProjectCodeContext],
  );

  const sendRaw = useCallback((msg: unknown) => {
    const ws = wsRef.current;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(msg));
    }
  }, []);

  const subscribe = useCallback(
    (topic: SubscriptionTopic, forceRefresh = false) => {
      const prevCount = topicRefCounts.current.get(topic) ?? 0;
      topicRefCounts.current.set(topic, prevCount + 1);
      if (prevCount === 0 || forceRefresh) {
        sendRaw({ kind: "subscribe", topic });
      }
    },
    [sendRaw],
  );

  const unsubscribe = useCallback(
    (topic: SubscriptionTopic) => {
      const prevCount = topicRefCounts.current.get(topic) ?? 0;
      if (prevCount <= 0) return;
      if (prevCount === 1) {
        topicRefCounts.current.delete(topic);
        sendRaw({ kind: "unsubscribe", topic });
      } else {
        topicRefCounts.current.set(topic, prevCount - 1);
      }
    },
    [sendRaw],
  );

  const clearMergeFailure = useCallback(() => {
    setLastMergeFailure(null);
  }, []);

  const confirmOptimisticChat = useCallback((opts: { text?: string; anyActive?: boolean }) => {
    const entries = pendingOptimisticChatsRef.current;
    if (entries.size === 0) return;
    for (const entry of entries.values()) {
      const matches =
        opts.anyActive === true ||
        (typeof opts.text === "string" && entry.text.trim() === opts.text.trim());
      if (!matches) continue;
      entry.confirmed = true;
      const pending = pendingAcks.current.get(entry.commandId);
      if (pending) {
        clearTimeout(pending.timer);
        pendingAcks.current.delete(entry.commandId);
        pending.resolve({ accepted: true, reconciledByEvent: true });
      }
      if (!opts.anyActive) break;
    }
  }, []);

  const sendCommand = useCallback(
    <T = unknown>(payload: RpcCommandInput, opts?: { timeoutMs?: number }): Promise<T> => {
      const ws = wsRef.current;
      if (!ws || ws.readyState !== WebSocket.OPEN) {
        return Promise.reject(new Error(`Daemon WebSocket disconnected (${payload.type})`));
      }
      if (payload.type === "task.merge") {
        setLastMergeFailure((prev) =>
          prev && prev.projectId === payload.projectId && prev.taskId === payload.taskId ? null : prev,
        );
      }
      const commandId = payload.commandId ?? newId("cmd");
      const full = { ...payload, commandId } as RpcCommand;
      const timeoutMs = opts?.timeoutMs ?? (full.type === "chat.send" ? 60_000 : 20_000);
      return new Promise<T>((resolve, reject) => {
        const timer = setTimeout(() => {
          if (pendingAcks.current.has(commandId)) {
            pendingAcks.current.delete(commandId);
            // If an optimistic chat turn has already been confirmed by WS events or live streaming,
            // never fail with a false timeout that could trigger a duplicate resend.
            const optimistic = pendingOptimisticChatsRef.current.get(commandId);
            if (optimistic?.confirmed || (full.type === "chat.send" && streamingController.store.isChatStreaming())) {
              if (optimistic) optimistic.confirmed = true;
              resolve({ accepted: true, reconciledByEvent: true } as T);
              return;
            }
            reject(new Error(`Command timeout: ${full.type}`));
          }
        }, timeoutMs);
        pendingAcks.current.set(commandId, {
          resolve: (v) => resolve(v as T),
          reject,
          timer,
        });
        sendRaw({ kind: "command", payload: full });
      });
    },
    [sendRaw, streamingController],
  );

  const fetchConfigAndSecrets = useCallback(async () => {
    const [cfgRes, secRes] = await Promise.all([
      fetch("/api/config"),
      fetch("/api/secrets"),
    ]);
    if (cfgRes.status === 401 || secRes.status === 401) {
      setAuthRequired(true);
      throw new Error("Authentication required");
    }
    if (!cfgRes.ok) {
      throw new Error(`Failed to load config (${cfgRes.status})`);
    }
    if (!secRes.ok) {
      throw new Error(`Failed to load secrets status (${secRes.status})`);
    }
    const cfgJson = (await cfgRes.json()) as { config: HubConfig };
    const secJson = (await secRes.json()) as { keys: SecretPresenceEntry[] };
    setConfigData(cfgJson.config);
    setSecretsPresence(secJson.keys ?? []);
    if (cfgJson.config?.providers) {
      setProviders(
        Object.entries(cfgJson.config.providers).map(([name, cfg]) => ({
          name,
          runtime: cfg.runtime,
          models: Object.keys(cfg.models ?? {}),
        })),
      );
    }
  }, []);

  const saveSecret = useCallback(
    async (key: string, value: string) => {
      const res = await fetch("/api/secrets", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ key, value }),
      });
      const json = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string };
      if (!res.ok || json.ok === false) {
        throw new Error(json.error || `Failed to save secret (${res.status})`);
      }
      await fetchConfigAndSecrets();
    },
    [fetchConfigAndSecrets],
  );

  const deleteSecret = useCallback(
    async (key: string) => {
      const res = await fetch(`/api/secrets/${encodeURIComponent(key)}`, {
        method: "DELETE",
      });
      const json = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string };
      if (!res.ok || json.ok === false) {
        throw new Error(json.error || `Failed to delete secret (${res.status})`);
      }
      await fetchConfigAndSecrets();
    },
    [fetchConfigAndSecrets],
  );

  const testProviderConnection = useCallback(async (provider: string): Promise<{ ok: boolean; detail: string }> => {
    const res = await fetch("/api/secrets/test", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ provider }),
    });
    const json = (await res.json().catch(() => ({ ok: false, detail: `HTTP ${res.status}` }))) as {
      ok?: boolean;
      detail?: string;
    };
    return { ok: Boolean(json.ok), detail: json.detail ?? `HTTP ${res.status}` };
  }, []);

  const fetchMemoryStudio = useCallback(async (projectId?: string, query?: string) => {
    const l1Url = projectId ? `/api/memory/l1?projectId=${encodeURIComponent(projectId)}` : "/api/memory/l1";
    const factParams = new URLSearchParams();
    if (projectId) factParams.set("projectId", projectId);
    if (query?.trim()) factParams.set("query", query.trim());
    factParams.set("limit", "150");
    const factsUrl = `/api/memory/facts?${factParams.toString()}`;

    const [l1Res, factsRes] = await Promise.all([fetch(l1Url), fetch(factsUrl)]);
    if (l1Res.status === 401 || factsRes.status === 401) {
      setAuthRequired(true);
      throw new Error("Authentication required");
    }
    if (!l1Res.ok) {
      throw new Error(`Failed to fetch L1 memory (${l1Res.status})`);
    }
    if (!factsRes.ok) {
      throw new Error(`Failed to fetch L2 facts (${factsRes.status})`);
    }
    const l1Data = (await l1Res.json()) as {
      user?: L1MemoryEntry;
      global?: L1MemoryEntry;
      project?: L1MemoryEntry | null;
    };
    const nextL1: Record<string, L1MemoryEntry> = {};
    if (l1Data.user) nextL1.user = l1Data.user;
    if (l1Data.global) nextL1.global = l1Data.global;
    if (l1Data.project) nextL1.project = l1Data.project;
    setL1Memory(nextL1);

    const factsData = (await factsRes.json()) as { facts?: MemoryFactRecord[] };
    setL2Facts(factsData.facts ?? []);
  }, []);

  const fetchCheckpoints = useCallback(
    async (projectId: string, agentId?: string): Promise<CheckpointRecord[]> => {
      const res = await sendCommand<{ checkpoints: CheckpointRecord[] }>({
        type: "checkpoint.list",
        projectId,
        ...(agentId ? { agentId } : {}),
      });
      const list = res.checkpoints ?? [];
      if (!agentId) {
        setCheckpointsByProject((prev) => ({ ...prev, [projectId]: list }));
      } else {
        setCheckpointsByProject((prev) => {
          const others = (prev[projectId] ?? []).filter((c) => c.agentId !== agentId);
          return {
            ...prev,
            [projectId]: [...list, ...others].sort((a, b) => b.createdAt - a.createdAt),
          };
        });
      }
      return list;
    },
    [sendCommand],
  );

  const fetchProfiles = useCallback(async (): Promise<BotProfileRecord[]> => {
    const res = await fetch("/api/profiles", { cache: "no-store" });
    if (res.status === 401) {
      setAuthRequired(true);
      throw new Error("Authentication required");
    }
    if (!res.ok) throw new Error(`Failed to fetch bot profiles (${res.status})`);
    const json = (await res.json()) as { profiles?: BotProfileRecord[] };
    const list = json.profiles ?? [];
    setProfiles(list);
    return list;
  }, []);

  const fetchCrews = useCallback(async (projectId?: string): Promise<CrewRecord[]> => {
    const url = projectId ? `/api/crews?projectId=${encodeURIComponent(projectId)}` : "/api/crews";
    const res = await fetch(url, { cache: "no-store" });
    if (res.status === 401) {
      setAuthRequired(true);
      throw new Error("Authentication required");
    }
    if (!res.ok) throw new Error(`Failed to fetch crews (${res.status})`);
    const json = (await res.json()) as { crews?: CrewRecord[] };
    const list = json.crews ?? [];
    if (!projectId) {
      setCrews(list);
    } else {
      setCrews((prev) => {
        let next = prev;
        for (const item of list) next = upsertById(next, item);
        return next;
      });
    }
    return list;
  }, []);

  const fetchSkillsCatalog = useCallback(async (): Promise<SkillRecord[]> => {
    const res = await fetch("/api/skills", { cache: "no-store" });
    if (res.status === 401) {
      setAuthRequired(true);
      throw new Error("Authentication required");
    }
    if (!res.ok) throw new Error(`Failed to fetch skills (${res.status})`);
    const json = (await res.json()) as { skills?: SkillRecord[] };
    const list = json.skills ?? [];
    setSkillsCatalog(list);
    return list;
  }, []);

  const fetchProjectEngagements = useCallback(async (projectId: string): Promise<ProjectEngagementRecord[]> => {
    const res = await fetch(`/api/projects/${encodeURIComponent(projectId)}/engagements`, { cache: "no-store" });
    if (res.status === 401) {
      setAuthRequired(true);
      throw new Error("Authentication required");
    }
    if (!res.ok) throw new Error(`Failed to fetch project engagements (${res.status})`);
    const json = (await res.json()) as { engagements?: ProjectEngagementRecord[] };
    const list = json.engagements ?? [];
    setEngagementsByProject((prev) => ({ ...prev, [projectId]: list }));
    return list;
  }, []);

  const fetchProjectAudits = useCallback(async (projectId: string): Promise<CrossTeamAuditRecord[]> => {
    const res = await fetch(`/api/projects/${encodeURIComponent(projectId)}/audits`, { cache: "no-store" });
    if (res.status === 401) {
      setAuthRequired(true);
      throw new Error("Authentication required");
    }
    if (!res.ok) throw new Error(`Failed to fetch cross-team audits (${res.status})`);
    const json = (await res.json()) as { audits?: CrossTeamAuditRecord[] };
    const list = json.audits ?? [];
    setCrossTeamAuditsByProject((prev) => ({ ...prev, [projectId]: list }));
    return list;
  }, []);

  const fetchProfileDetails = useCallback(async (profileId: string): Promise<ProfileDetailsPayload> => {
    const encoded = encodeURIComponent(profileId);
    const [profilesRes, memRes, metricsRes, evoRes] = await Promise.all([
      fetch("/api/profiles", { cache: "no-store" }),
      fetch(`/api/profiles/${encoded}/memory`, { cache: "no-store" }),
      fetch(`/api/profiles/${encoded}/metrics`, { cache: "no-store" }),
      fetch(`/api/profiles/${encoded}/evolution`, { cache: "no-store" }),
    ]);
    if (
      profilesRes.status === 401 ||
      memRes.status === 401 ||
      metricsRes.status === 401 ||
      evoRes.status === 401
    ) {
      setAuthRequired(true);
      throw new Error("Authentication required");
    }

    let matchedProfile: BotProfileRecord | null = null;
    if (profilesRes.ok) {
      const pJson = (await profilesRes.json()) as { profiles?: BotProfileRecord[] };
      const list = pJson.profiles ?? [];
      setProfiles(list);
      matchedProfile = list.find((p) => p.id === profileId) ?? null;
    }

    let memory: ProfileMemoryResponse | null = null;
    if (memRes.ok) {
      const mJson = (await memRes.json()) as {
        profileId?: string;
        path?: string;
        content?: string;
        facts?: MemoryFactRecord[];
      };
      memory = {
        profileId: mJson.profileId ?? profileId,
        path: mJson.path ?? "",
        content: mJson.content ?? "",
        facts: mJson.facts ?? [],
      };
      setBotMemoryByProfile((prev) => ({ ...prev, [profileId]: memory as ProfileMemoryResponse }));
    }

    let metrics: BotPerformanceMetrics | null = null;
    if (metricsRes.ok) {
      const mtJson = (await metricsRes.json()) as { metrics?: BotPerformanceMetrics };
      if (mtJson.metrics) {
        metrics = mtJson.metrics;
        setBotMetricsByProfile((prev) => ({ ...prev, [profileId]: mtJson.metrics as BotPerformanceMetrics }));
      }
    }

    let evolutions: BotEvolutionRecord[] = [];
    let feedback: BotFeedbackRecord[] = [];
    if (evoRes.ok) {
      const eJson = (await evoRes.json()) as {
        evolutions?: BotEvolutionRecord[];
        feedback?: BotFeedbackRecord[];
      };
      evolutions = eJson.evolutions ?? [];
      feedback = eJson.feedback ?? [];
      setBotEvolutionsByProfile((prev) => ({ ...prev, [profileId]: evolutions }));
      setBotFeedbackByProfile((prev) => ({ ...prev, [profileId]: feedback }));
    }

    return { profile: matchedProfile, memory, metrics, evolutions, feedback };
  }, []);

  const fetchTraces = useCallback(
    async (opts?: { projectId?: string; profileId?: string; limit?: number }): Promise<TraceSummary[]> => {
      const params = new URLSearchParams();
      if (opts?.projectId) params.set("projectId", opts.projectId);
      if (opts?.profileId) params.set("profileId", opts.profileId);
      if (opts?.limit !== undefined) params.set("limit", String(opts.limit));
      const qs = params.toString();
      const res = await fetch(qs ? `/api/traces?${qs}` : "/api/traces", { cache: "no-store" });
      if (res.status === 401) {
        setAuthRequired(true);
        throw new Error("Authentication required");
      }
      if (!res.ok) throw new Error(`Failed to fetch traces (${res.status})`);
      const json = (await res.json()) as { traces?: TraceSummary[] };
      const list = json.traces ?? [];
      setTraces(list);
      return list;
    },
    [],
  );

  const fetchTraceSpans = useCallback(async (traceId: string): Promise<HtirSpanRecord[]> => {
    const res = await fetch(`/api/traces/${encodeURIComponent(traceId)}`, { cache: "no-store" });
    if (res.status === 401) {
      setAuthRequired(true);
      throw new Error("Authentication required");
    }
    if (!res.ok) throw new Error(`Failed to fetch trace spans (${res.status})`);
    const json = (await res.json()) as { spans?: HtirSpanRecord[] };
    return json.spans ?? [];
  }, []);

  const loadTeamChatHistory = useCallback(
    async (projectId: string, engagementId: string, limit = 100): Promise<TeamChatMessageRecord[]> => {
      const url = `/api/projects/${encodeURIComponent(projectId)}/engagements/${encodeURIComponent(engagementId)}/chat?limit=${Math.max(1, Math.min(200, Math.trunc(limit)))}`;
      const res = await fetch(url, { cache: "no-store" });
      if (res.status === 401) {
        setAuthRequired(true);
        throw new Error("Authentication required");
      }
      if (!res.ok) throw new Error(`Failed to load team chat history (${res.status})`);
      const json = (await res.json()) as { messages?: TeamChatMessageRecord[] };
      const list = json.messages ?? [];
      setTeamChatMessagesByEngagement((prev) => ({ ...prev, [engagementId]: list }));
      return list;
    },
    [],
  );

  const sendTeamChatMessage = useCallback(
    async (
      projectId: string,
      engagementId: string,
      content: string,
      opts?: { reasoningEffort?: ReasoningEffort; autonomyLevel?: AutonomyLevel },
    ) => {
      return await sendCommand<{
        message: TeamChatMessageRecord;
        targetAgentId?: string | null;
        isDirectMention?: boolean;
      }>({
        type: "team_chat.send",
        projectId,
        engagementId,
        text: content,
        ...(opts?.reasoningEffort ? { reasoningEffort: opts.reasoningEffort } : {}),
        ...(opts?.autonomyLevel ? { autonomyLevel: opts.autonomyLevel } : {}),
      });
    },
    [sendCommand],
  );

  const sendPmMessage = useCallback(
    async (params: {
      projectId: string;
      fromAgentId: string;
      toEngagementId?: string;
      toAgentId?: string;
      subject?: string;
      message: string;
      triggerTurn?: boolean;
    }) => {
      return await sendCommand({
        type: "team.pm_message",
        projectId: params.projectId,
        fromAgentId: params.fromAgentId,
        ...(params.toEngagementId ? { toEngagementId: params.toEngagementId } : {}),
        ...(params.toAgentId ? { toAgentId: params.toAgentId } : {}),
        ...(params.subject ? { subject: params.subject } : {}),
        message: params.message,
        ...(params.triggerTurn !== undefined ? { triggerTurn: params.triggerTurn } : {}),
      });
    },
    [sendCommand],
  );

  const submitSteer = useCallback(
    async (params: {
      projectId: string;
      engagementId?: string;
      message: string;
      reasoningEffort?: ReasoningEffort;
      autonomyLevel?: AutonomyLevel;
    }) => {
      return await sendCommand({
        type: "steer.submit",
        projectId: params.projectId,
        ...(params.engagementId ? { engagementId: params.engagementId } : {}),
        message: params.message,
        ...(params.reasoningEffort ? { reasoningEffort: params.reasoningEffort } : {}),
        ...(params.autonomyLevel ? { autonomyLevel: params.autonomyLevel } : {}),
      });
    },
    [sendCommand],
  );

  const openDebate = useCallback(
    async (params: {
      projectId: string;
      engagementId?: string;
      topic: string;
      reason: string;
      participantAgentIds: string[];
      taskId?: string;
      maxRounds?: number;
    }) => {
      return await sendCommand({
        type: "debate.open",
        projectId: params.projectId,
        ...(params.engagementId ? { engagementId: params.engagementId } : {}),
        topic: params.topic,
        reason: params.reason,
        participantAgentIds: params.participantAgentIds,
        ...(params.taskId ? { taskId: params.taskId } : {}),
        ...(params.maxRounds !== undefined ? { maxRounds: params.maxRounds } : {}),
      });
    },
    [sendCommand],
  );

  const fetchMergeQueue = useCallback(async (projectId: string): Promise<MergeQueueEntry[]> => {
    const res = await fetch(`/api/projects/${encodeURIComponent(projectId)}/merge-queue`, { cache: "no-store" });
    if (res.status === 401) {
      setAuthRequired(true);
      throw new Error("Authentication required");
    }
    if (!res.ok) throw new Error(`Failed to fetch merge queue (${res.status})`);
    const json = (await res.json()) as { queue?: MergeQueueEntry[] };
    const list = json.queue ?? [];
    setMergeQueueByProject((prev) => ({ ...prev, [projectId]: list }));
    return list;
  }, []);

  const enqueueMerge = useCallback(
    async (
      projectId: string,
      taskId: string,
      opts?: { strategy?: "squash" | "merge_commit"; commitMessage?: string },
    ) => {
      return await sendCommand<{ entry?: MergeQueueEntry; queue?: MergeQueueEntry[] }>({
        type: "merge_queue.enqueue",
        projectId,
        taskId,
        strategy: opts?.strategy ?? "squash",
        ...(opts?.commitMessage ? { commitMessage: opts.commitMessage } : {}),
      });
    },
    [sendCommand],
  );

  const cancelTask = useCallback(
    async (projectId: string, taskId: string, reason?: string) => {
      return await sendCommand({
        type: "task.cancel",
        projectId,
        taskId,
        ...(reason ? { reason } : {}),
      });
    },
    [sendCommand],
  );

  const fetchProviderInstances = useCallback(async (): Promise<ProviderInstanceConfig[]> => {
    const res = await fetch("/api/provider-instances", { cache: "no-store" });
    if (res.status === 401) {
      setAuthRequired(true);
      throw new Error("Authentication required");
    }
    if (!res.ok) throw new Error(`Failed to fetch provider instances (${res.status})`);
    const json = (await res.json()) as { instances?: ProviderInstanceConfig[] };
    const list = json.instances ?? [];
    setProviderInstances(list);
    return list;
  }, []);

  const upsertProviderInstance = useCallback(
    async (input: ProviderInstanceUpsertInput): Promise<{ instance: ProviderInstanceConfig }> => {
      const res = await sendCommand<{ instance: ProviderInstanceConfig }>({
        type: "provider_instance.upsert",
        ...input,
      });
      if (res?.instance?.id) {
        setProviderInstances((prev) => upsertById(prev, res.instance));
      }
      return res;
    },
    [sendCommand],
  );

  const deleteProviderInstance = useCallback(
    async (id: string): Promise<{ id: string; deleted: boolean }> => {
      const res = await sendCommand<{ id: string; deleted: boolean }>({
        type: "provider_instance.delete",
        id,
      });
      setProviderInstances((prev) => prev.filter((item) => item.id !== id));
      return res;
    },
    [sendCommand],
  );

  const testProviderInstance = useCallback(
    async (id: string): Promise<ProviderInstanceTestResponse> => {
      const res = await sendCommand<ProviderInstanceTestResponse>(
        { type: "provider_instance.test", id },
        { timeoutMs: 30_000 },
      );
      if (res?.instance?.id) {
        const updatedInst = res.instance;
        setProviderInstances((prev) => upsertById(prev, updatedInst));
      }
      return res;
    },
    [sendCommand],
  );

  const fetchMcpServers = useCallback(async (): Promise<McpServerConfigRecord[]> => {
    const res = await fetch("/api/mcp-servers", { cache: "no-store" });
    if (res.status === 401) {
      setAuthRequired(true);
      throw new Error("Authentication required");
    }
    if (!res.ok) throw new Error(`Failed to fetch MCP servers (${res.status})`);
    const json = (await res.json()) as { servers?: McpServerConfigRecord[] };
    const list = json.servers ?? [];
    setMcpServers(list);
    return list;
  }, []);

  const upsertMcpServer = useCallback(
    async (input: McpServerUpsertInput): Promise<{ server: McpServerConfigRecord }> => {
      const res = await sendCommand<{ server: McpServerConfigRecord }>({
        type: "mcp.upsert",
        ...input,
      });
      if (res?.server?.id) {
        setMcpServers((prev) => upsertById(prev, res.server));
      }
      return res;
    },
    [sendCommand],
  );

  const deleteMcpServer = useCallback(
    async (id: string): Promise<{ id: string; deleted: boolean }> => {
      const res = await sendCommand<{ id: string; deleted: boolean }>({
        type: "mcp.delete",
        id,
      });
      setMcpServers((prev) => prev.filter((item) => item.id !== id));
      return res;
    },
    [sendCommand],
  );

  const testMcpServer = useCallback(
    async (id: string): Promise<McpServerTestResponse> => {
      const res = await sendCommand<McpServerTestResponse>(
        { type: "mcp.test", id },
        { timeoutMs: 30_000 },
      );
      if (res?.server?.id) {
        setMcpServers((prev) => upsertById(prev, res.server));
      }
      return res;
    },
    [sendCommand],
  );

  const bindMcpServerToBot = useCallback(
    async (
      profileId: string,
      serverId: string,
      bound: boolean,
    ): Promise<{ profileId: string; serverId: string; bound: boolean; profile?: BotProfileRecord | null }> => {
      const res = await sendCommand<{
        profileId: string;
        serverId: string;
        bound: boolean;
        profile?: BotProfileRecord | null;
      }>({
        type: "mcp.bind_bot",
        profileId,
        serverId,
        bound,
      });
      if (res?.profile?.id) {
        const updatedProfile = res.profile;
        setProfiles((prev) => upsertById(prev, updatedProfile));
      }
      return res;
    },
    [sendCommand],
  );

  const dispatchTask = useCallback(
    async (params: {
      projectId: string;
      taskId: string;
      agentId?: string;
      autonomous?: boolean;
      explicitOverride?: ExplicitRouteOverride;
    }) => {
      return await sendCommand({
        type: "task.dispatch",
        projectId: params.projectId,
        taskId: params.taskId,
        ...(params.agentId ? { agentId: params.agentId } : {}),
        ...(params.autonomous !== undefined ? { autonomous: params.autonomous } : {}),
        ...(params.explicitOverride ? { explicitOverride: params.explicitOverride } : {}),
      });
    },
    [sendCommand],
  );

  const createBotProfile = useCallback(
    async (input: CreateBotProfileInput): Promise<{ profile: BotProfileRecord }> => {
      const res = await sendCommand<{ profile: BotProfileRecord }>({
        type: "profile.create",
        ...input,
      });
      if (res?.profile?.id) {
        setProfiles((prev) => upsertById(prev, res.profile));
      }
      return res;
    },
    [sendCommand],
  );

  const updateBotProfile = useCallback(
    async (input: UpdateBotProfileInput): Promise<{ profile: BotProfileRecord }> => {
      const res = await sendCommand<{ profile: BotProfileRecord }>({
        type: "profile.update",
        ...input,
      });
      if (res?.profile?.id) {
        setProfiles((prev) => upsertById(prev, res.profile));
      }
      return res;
    },
    [sendCommand],
  );

  const decideEscalation = useCallback(
    async (
      escalationId: string,
      decision: string,
      customReply?: string,
      opts?: { reason?: string },
    ) => {
      return await sendCommand({
        type: "escalation.decide",
        escalationId,
        decision,
        ...(customReply?.trim() ? { customReply: customReply.trim() } : {}),
        ...(opts?.reason ? { reason: opts.reason } : {}),
      });
    },
    [sendCommand],
  );

  const snoozeEscalation = useCallback(
    async (escalationId: string, snoozeUntil: number) => {
      return await sendCommand({
        type: "escalation.snooze",
        escalationId,
        snoozeUntil,
      });
    },
    [sendCommand],
  );

  const unlockWithToken = useCallback(async (token: string) => {
    const trimmed = token.trim();
    if (!trimmed) {
      throw new Error("Access token is required");
    }
    const res = await fetch("/api/auth/session", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token: trimmed }),
    });
    if (!res.ok) {
      const body = (await res.json().catch(() => ({}))) as { error?: string };
      throw new Error(body.error === "unauthorized" ? "Invalid daemon session token" : `Unlock failed (${res.status})`);
    }
    setAuthRequired(false);
    setHydrated(false);
    reconnectAttemptRef.current = 0;
    setReconnectingAttempt(0);
    wsRef.current?.close();
    reconnectNowRef.current?.();
  }, []);

  useEffect(() => {
    let closed = false;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
    let lastPongAt = Date.now();

    const clearHeartbeat = () => {
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
    };

    const checkAuthStatus = async (): Promise<boolean> => {
      try {
        const res = await fetch("/api/auth/status", { cache: "no-store" });
        if (!res.ok) return true;
        const data = (await res.json()) as { authenticated?: boolean };
        if (data.authenticated === false) {
          setAuthRequired(true);
          return false;
        }
        setAuthRequired(false);
        return true;
      } catch {
        return true;
      }
    };

    const scheduleReconnect = () => {
      if (closed) return;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      const attempt = reconnectAttemptRef.current;
      const delay = Math.min(10_000, 500 * 2 ** Math.min(attempt, 5));
      reconnectAttemptRef.current = attempt + 1;
      setReconnectingAttempt(attempt + 1);
      reconnectTimer = setTimeout(() => {
        void connect();
      }, delay);
    };

    let connectionGeneration = 0;
    let connectInFlight: Promise<void> | null = null;
    // Tracks WS transport broadcastSeq per topic (strictly separate from DB events.seq / TimelineItem.seq).
    const lastSeqByTopic = new Map<SubscriptionTopic, number>();

    const resetAllStreamingBuffers = () => {
      streamingController.resetAll();
    };

    const resetAgentStreamingBuffers = (agentId: string) => {
      streamingController.clearAgent(agentId);
    };

    const connect = (): Promise<void> => {
      if (closed) return Promise.resolve();
      if (connectInFlight) return connectInFlight;
      const prevWs = wsRef.current;
      if (prevWs && (prevWs.readyState === WebSocket.OPEN || prevWs.readyState === WebSocket.CONNECTING)) {
        return Promise.resolve();
      }

      const generation = ++connectionGeneration;
      connectInFlight = (async () => {
      const authed = await checkAuthStatus();
      if (!authed || closed || generation !== connectionGeneration) return;

      const recheckedWs = wsRef.current;
      if (recheckedWs && (recheckedWs.readyState === WebSocket.OPEN || recheckedWs.readyState === WebSocket.CONNECTING)) {
        return;
      }

      const proto = window.location.protocol === "https:" ? "wss:" : "ws:";
      const ws = new WebSocket(`${proto}//${window.location.host}/ws`);
      wsRef.current = ws;
      const isCurrentSocket = () => !closed && wsRef.current === ws && generation === connectionGeneration;

      ws.onopen = () => {
        if (!isCurrentSocket()) {
          ws.close();
          return;
        }
        lastSeqByTopic.clear();
        setConnected(true);
        setAuthRequired(false);
        reconnectAttemptRef.current = 0;
        setReconnectingAttempt(0);
        lastPongAt = Date.now();

        if ((topicRefCounts.current.get("global:status") ?? 0) === 0) {
          topicRefCounts.current.set("global:status", 1);
        }
        if ((topicRefCounts.current.get("chat:meta") ?? 0) === 0) {
          topicRefCounts.current.set("chat:meta", 1);
        }
        for (const topic of topicRefCounts.current.keys()) {
          ws.send(JSON.stringify({ kind: "subscribe", topic }));
        }

        clearHeartbeat();
        heartbeatTimer = setInterval(() => {
          if (!isCurrentSocket()) {
            clearHeartbeat();
            return;
          }
          if (ws.readyState !== WebSocket.OPEN) return;
          if (Date.now() - lastPongAt > 38_000) {
            ws.close();
            return;
          }
          ws.send(JSON.stringify({ kind: "ping", ts: Date.now() }));
        }, 15_000);
      };

      ws.onerror = () => {
        if (!isCurrentSocket()) return;
        ws.close();
      };

      ws.onclose = () => {
        if (wsRef.current !== ws || generation !== connectionGeneration) return;
        clearHeartbeat();
        if (wsRef.current === ws) {
          wsRef.current = null;
        }
        setConnected(false);
        resetAllStreamingBuffers();
        for (const pending of pendingAcks.current.values()) {
          clearTimeout(pending.timer);
          pending.reject(new Error("Daemon WebSocket connection closed"));
        }
        pendingAcks.current.clear();

        if (!closed) {
          void checkAuthStatus().then((ok) => {
            if (ok && !closed) {
              scheduleReconnect();
            }
          });
        }
      };

      ws.onmessage = (ev) => {
        if (!isCurrentSocket()) return;
        let msg: WsServerMessage;
        try {
          msg = JSON.parse(String(ev.data)) as WsServerMessage;
        } catch {
          return;
        }

        if (msg.kind === "pong") {
          lastPongAt = Date.now();
          return;
        }

        if (msg.kind === "ack") {
          const pending = pendingAcks.current.get(msg.commandId);
          if (pending) {
            clearTimeout(pending.timer);
            pendingAcks.current.delete(msg.commandId);
            if (msg.ok) pending.resolve(msg.result);
            else pending.reject(new Error(msg.error ?? "Command failed"));
          }
          return;
        }

        if (msg.kind === "snapshot") {
          const prevBroadcastSeq = lastSeqByTopic.get(msg.topic) ?? 0;
          lastSeqByTopic.set(msg.topic, Math.max(prevBroadcastSeq, msg.seq));
          if (!msg.data || typeof msg.data !== "object") {
            if (msg.topic === "global:status") setHydrated(true);
            return;
          }

          if (msg.topic === "global:status") {
            const snap = msg.data as {
              status: QuietStatusProjection;
              projects: ProjectRecord[];
              agents: AgentRecord[];
              goals?: TeamGoalRecord[];
              profiles?: BotProfileRecord[];
              crews?: CrewRecord[];
              engagements?: ProjectEngagementRecord[];
              traces?: TraceSummary[];
              providerInstances?: ProviderInstanceConfig[];
              mcpServers?: McpServerConfigRecord[];
              providers: ProviderSummary[];
            };
            setQuietStatus(snap.status ?? INITIAL_QUIET_STATUS);
            setProjects(snap.projects ?? []);
            setAgents(snap.agents ?? []);
            setProviders(snap.providers ?? []);
            setPendingPermissions(snap.status?.pendingPermissions ?? []);
            if (Array.isArray(snap.profiles)) {
              setProfiles(snap.profiles);
            }
            if (Array.isArray(snap.crews)) {
              setCrews(snap.crews);
            }
            if (Array.isArray(snap.engagements)) {
              const groupedEng: Record<string, ProjectEngagementRecord[]> = {};
              for (const eng of snap.engagements) {
                groupedEng[eng.projectId] = groupedEng[eng.projectId] ?? [];
                groupedEng[eng.projectId]?.push(eng);
              }
              setEngagementsByProject(groupedEng);
            }
            if (Array.isArray(snap.traces)) {
              setTraces(snap.traces);
            }
            if (Array.isArray(snap.providerInstances)) {
              setProviderInstances(snap.providerInstances);
            }
            if (Array.isArray(snap.mcpServers)) {
              setMcpServers(snap.mcpServers);
            }
            if (Array.isArray(snap.goals)) {
              const grouped: Record<string, TeamGoalRecord[]> = {};
              for (const g of snap.goals) {
                grouped[g.projectId] = grouped[g.projectId] ?? [];
                grouped[g.projectId]?.push(g);
              }
              setGoalsByProject(grouped);
            }
            setHydrated(true);
          } else if (msg.topic === "chat:meta") {
            const snap = msg.data as {
              messages: TimelineItem[];
              cards?: ArtifactCardEvent[];
              toolCalls?: MetaChatToolCall[];
              turnCompletions?: ChatTurnCompletionEvent[];
            };
            streamingController.clearChat();
            const incomingMessages = snap.messages ?? [];
            for (const inc of incomingMessages) {
              if (inc.role === "user") {
                confirmOptimisticChat({ text: inc.content });
              }
            }
            setChatMessages((prev) => {
              const pendingOptimistic = prev.filter(
                (m) =>
                  m.id.startsWith("opt_msg_") &&
                  !incomingMessages.some((inc) => inc.role === "user" && inc.content === m.content),
              );
              return pendingOptimistic.length > 0 ? [...incomingMessages, ...pendingOptimistic] : incomingMessages;
            });
            if (snap.cards) {
              setChatCards(snap.cards);
            }
            if (Array.isArray(snap.toolCalls)) {
              setChatToolCalls(snap.toolCalls.slice(-MAX_CHAT_TOOL_CALLS));
            }
            if (Array.isArray(snap.turnCompletions)) {
              setChatTurnCompletions(snap.turnCompletions);
            }
            const latestTurn = snap.turnCompletions?.at(-1);
            if (latestTurn && typeof latestTurn.durationMs === "number") {
              setLastTurnDurationMs(latestTurn.durationMs);
            } else {
              const lastAssistant = [...incomingMessages].reverse().find((m) => m.role === "assistant" && typeof m.durationMs === "number");
              if (lastAssistant && typeof lastAssistant.durationMs === "number") {
                setLastTurnDurationMs(lastAssistant.durationMs);
              }
            }
          } else if (msg.topic.endsWith(":board")) {
            const projectId = topicEntityId(msg.topic);
            if (projectId === undefined) return;
            const snap = msg.data as {
              tasks?: TaskRecord[];
              agents?: AgentRecord[];
              goals?: TeamGoalRecord[];
              engagements?: ProjectEngagementRecord[];
              crossTeamAudits?: CrossTeamAuditRecord[];
              botFeedback?: BotFeedbackRecord[];
            };
            const snapshotTasks = snap.tasks ?? [];
            setTasksByProject((prev) => ({ ...prev, [projectId]: snapshotTasks }));
            setLastMergeFailure((prev) => {
              if (!prev || prev.projectId !== projectId) return prev;
              const match = snapshotTasks.find((t) => t.id === prev.taskId);
              return !match || match.status === "merged" ? null : prev;
            });
            const snapshotAgents = snap.agents;
            if (Array.isArray(snapshotAgents)) {
              setAgents((prev) => {
                const others = prev.filter((a) => a.projectId !== projectId);
                return [...others, ...snapshotAgents];
              });
            }
            const snapshotGoals = snap.goals;
            if (Array.isArray(snapshotGoals)) {
              setGoalsByProject((prev) => ({
                ...prev,
                [projectId]: mergeGoals(prev[projectId] ?? [], snapshotGoals),
              }));
            }
            if (Array.isArray(snap.engagements)) {
              const snapEngagements = snap.engagements;
              setEngagementsByProject((prev) => ({ ...prev, [projectId]: snapEngagements }));
            }
            if (Array.isArray(snap.crossTeamAudits)) {
              const snapAudits = snap.crossTeamAudits;
              setCrossTeamAuditsByProject((prev) => ({ ...prev, [projectId]: snapAudits }));
            }
            if (Array.isArray(snap.botFeedback)) {
              const groupedFb: Record<string, BotFeedbackRecord[]> = {};
              for (const fb of snap.botFeedback) {
                groupedFb[fb.profileId] = groupedFb[fb.profileId] ?? [];
                groupedFb[fb.profileId]?.push(fb);
              }
              setBotFeedbackByProfile((prev) => ({ ...prev, ...groupedFb }));
            }
          } else if (msg.topic.endsWith(":previews")) {
            const projectId = topicEntityId(msg.topic);
            if (projectId === undefined) return;
            const snap = msg.data as { artifacts: ArtifactEntry[]; annotations: AnnotationRecord[] };
            setArtifactsByProject((prev) => ({ ...prev, [projectId]: snap.artifacts ?? [] }));
            setAnnotationsByProject((prev) => ({ ...prev, [projectId]: snap.annotations ?? [] }));
          } else if (msg.topic.endsWith(":debates")) {
            const projectId = topicEntityId(msg.topic);
            if (projectId === undefined) return;
            const snap = msg.data as {
              debates: DebateRecord[];
              messagesByDebate: Record<string, DebateMessageRecord[]>;
              verifications: VerificationReportRecord[];
            };
            setDebatesByProject((prev) => ({ ...prev, [projectId]: snap.debates ?? [] }));
            if (snap.messagesByDebate) {
              setDebateMessagesByDebate((prev) => ({ ...prev, ...snap.messagesByDebate }));
            }
            setVerificationsByProject((prev) => ({ ...prev, [projectId]: snap.verifications ?? [] }));
          } else if (msg.topic === "global:selfmod") {
            const snap = msg.data as { proposals: SelfModProposalRecord[] };
            setSelfModProposals(snap.proposals ?? []);
          } else if (msg.topic.startsWith("team:") && msg.topic.endsWith(":chat")) {
            const engagementId = topicEntityId(msg.topic);
            if (engagementId === undefined) return;
            const snap = msg.data as { messages?: TeamChatMessageRecord[] };
            setTeamChatMessagesByEngagement((prev) => ({ ...prev, [engagementId]: snap.messages ?? [] }));
          } else if (msg.topic.endsWith(":timeline")) {
            const agentId = topicEntityId(msg.topic);
            if (agentId === undefined) return;
            const snap = msg.data as { timeline: TimelineItem[] };
            resetAgentStreamingBuffers(agentId);
            setTimelinesByAgent((prev) => ({ ...prev, [agentId]: snap.timeline ?? [] }));
          }
          return;
        }

        if (msg.kind === "event") {
          const lastSeq = lastSeqByTopic.get(msg.topic);
          if (lastSeq !== undefined && msg.seq <= lastSeq) {
            return;
          }
          lastSeqByTopic.set(msg.topic, msg.seq);
          if (msg.topic === "global:status") {
            if (msg.eventType === "status.updated") {
              const nextPatch = msg.data as Partial<QuietStatusProjection>;
              const bucket = statusCoalesceRef.current;
              const applyStatus = (patch: Partial<QuietStatusProjection>) => {
                bucket.lastFlushedAt = Date.now();
                startTransition(() => {
                  setQuietStatus((prev) => ({
                    ...prev,
                    ...patch,
                    inboxNotices: Array.isArray(patch.inboxNotices) ? patch.inboxNotices : prev.inboxNotices,
                  }));
                  if (Array.isArray(patch.pendingPermissions)) {
                    setPendingPermissions(patch.pendingPermissions);
                  }
                  const activeGoals = patch.activeGoals;
                  if (Array.isArray(activeGoals)) {
                    setGoalsByProject((prev) => {
                      const next = { ...prev };
                      for (const g of activeGoals) {
                        next[g.projectId] = mergeGoals(next[g.projectId] ?? [], [g]);
                      }
                      return next;
                    });
                  }
                });
              };
              const elapsed = Date.now() - bucket.lastFlushedAt;
              if (elapsed >= 250 && !bucket.timer) {
                applyStatus(nextPatch);
              } else {
                bucket.pending = bucket.pending ? { ...bucket.pending, ...nextPatch } : nextPatch;
                if (!bucket.timer) {
                  bucket.timer = setTimeout(() => {
                    bucket.timer = null;
                    const queued = bucket.pending;
                    bucket.pending = null;
                    if (queued) applyStatus(queued);
                  }, Math.max(0, 250 - elapsed));
                }
              }
            } else if (msg.eventType === "project.created") {
              const payload = msg.data as { project?: ProjectRecord; projectManager?: AgentRecord };
              const createdProject = payload.project;
              if (createdProject) {
                setProjects((prev) => upsertById(prev, createdProject));
              }
              const createdProjectManager = payload.projectManager;
              if (createdProjectManager) {
                setAgents((prev) => upsertById(prev, createdProjectManager));
              }
            } else if (msg.eventType === "project.updated") {
              const proj = msg.data as ProjectRecord;
              if (proj?.id) {
                setProjects((prev) => upsertById(prev, proj));
              }
            } else if (msg.eventType === "agent.spawned") {
              const bot = msg.data as AgentRecord;
              if (bot?.id) {
                setAgents((prev) => upsertById(prev, bot));
              }
            } else if (msg.eventType === "agent.status") {
              const { agentId, status, lastSummary } = msg.data as {
                agentId: string;
                status: AgentRecord["status"];
                lastSummary?: string;
              };
              setAgents((prev) =>
                prev.map((a) =>
                  a.id === agentId
                    ? { ...a, status, ...(lastSummary !== undefined ? { lastSummary } : {}) }
                    : a,
                ),
              );
            } else if (msg.eventType === "config.updated") {
              const { config } = msg.data as { config?: HubConfig };
              if (config) {
                setConfigData(config);
                setProviders(
                  Object.entries(config.providers ?? {}).map(([name, cfg]) => ({
                    name,
                    runtime: cfg.runtime,
                    models: Object.keys(cfg.models ?? {}),
                  })),
                );
              }
            } else if (msg.eventType === "permission.requested") {
              const perm = msg.data as PermissionRequestRecord;
              if (perm?.id) {
                setPendingPermissions((prev) => upsertById(prev, perm, true));
              }
            } else if (msg.eventType === "permission.resolved") {
              const resolved = msg.data as { permissionId?: string; id?: string };
              const targetId = resolved.permissionId ?? resolved.id;
              if (targetId) {
                setPendingPermissions((prev) => prev.filter((p) => p.id !== targetId));
              }
            } else if (msg.eventType === "escalation.created") {
              const created = msg.data as EscalationRecord;
              if (created?.id && created.state === "pending") {
                const queuedStatus = statusCoalesceRef.current.pending;
                if (queuedStatus && Array.isArray(queuedStatus.pendingEscalations)) {
                  queuedStatus.pendingEscalations = upsertById(queuedStatus.pendingEscalations, created, true);
                }
                setQuietStatus((prev) => {
                  const nextPending = upsertById(prev.pendingEscalations ?? [], created, true);
                  return {
                    ...prev,
                    pendingEscalations: nextPending,
                  };
                });
              }
            } else if (msg.eventType === "escalation.snoozed") {
              const snoozed = msg.data as EscalationRecord;
              if (snoozed?.id) {
                const queuedStatus = statusCoalesceRef.current.pending;
                if (queuedStatus && Array.isArray(queuedStatus.pendingEscalations)) {
                  queuedStatus.pendingEscalations = upsertById(queuedStatus.pendingEscalations, snoozed);
                }
                setQuietStatus((prev) => ({
                  ...prev,
                  pendingEscalations: upsertById(prev.pendingEscalations ?? [], snoozed),
                }));
              }
            } else if (msg.eventType === "escalation.decided" || msg.eventType === "escalation.expired") {
              const resolvedEsc = msg.data as Partial<EscalationRecord>;
              const escId = resolvedEsc?.id;
              if (escId) {
                // Purge from any buffered coalesced status.updated so it cannot resurrect this escalation.
                const queuedStatus = statusCoalesceRef.current.pending;
                if (queuedStatus && Array.isArray(queuedStatus.pendingEscalations)) {
                  queuedStatus.pendingEscalations = queuedStatus.pendingEscalations.filter((e) => e.id !== escId);
                }
                let remainingForAgent = false;
                setQuietStatus((prev) => {
                  const nextPending = (prev.pendingEscalations ?? []).filter((e) => e.id !== escId);
                  remainingForAgent = Boolean(
                    resolvedEsc.agentId && nextPending.some((e) => e.agentId === resolvedEsc.agentId),
                  );
                  return {
                    ...prev,
                    pendingEscalations: nextPending,
                  };
                });
                if (resolvedEsc.agentId) {
                  setAgents((prev) => {
                    if (remainingForAgent) return prev;
                    return prev.map((agent) =>
                      agent.id === resolvedEsc.agentId && agent.status === "requires_action"
                        ? { ...agent, status: "idle" }
                        : agent,
                    );
                  });
                }
              }
            } else if (msg.eventType === "memory.l1.updated") {
              const info = msg.data as { target?: string; usedChars?: number; maxChars?: number };
              const memoryTarget = info?.target;
              if (memoryTarget) {
                setL1Memory((prev) => {
                  const existing = prev[memoryTarget];
                  if (!existing) return prev;
                  const usedChars = info.usedChars ?? existing.usedChars;
                  const maxChars = info.maxChars ?? existing.maxChars;
                  const pct = maxChars > 0 ? Math.min(100, Math.round((usedChars / maxChars) * 100)) : 0;
                  return {
                    ...prev,
                    [memoryTarget]: {
                      ...existing,
                      usedChars,
                      maxChars,
                      gaugeHeader: `[${pct}% — ${usedChars}/${maxChars} chars]`,
                    },
                  };
                });
              }
            } else if (msg.eventType === "profile.created" || msg.eventType === "profile.updated") {
              const payload = msg.data as Partial<BotProfileRecord> & { profileId?: string };
              if (payload?.id && payload?.name) {
                setProfiles((prev) => upsertById(prev, payload as BotProfileRecord));
              } else if (payload?.profileId) {
                void fetchProfileDetails(payload.profileId).catch(() => {});
              }
            } else if (msg.eventType === "profile.deleted") {
              const { profileId } = msg.data as { profileId?: string };
              if (profileId) {
                setProfiles((prev) => prev.filter((p) => p.id !== profileId));
              }
            } else if (msg.eventType === "crew.created" || msg.eventType === "crew.updated") {
              const crew = msg.data as CrewRecord;
              if (crew?.id) {
                setCrews((prev) => upsertById(prev, crew));
              }
            } else if (msg.eventType === "crew.deleted") {
              const { crewId } = msg.data as { crewId?: string };
              if (crewId) {
                setCrews((prev) => prev.filter((c) => c.id !== crewId));
              }
            } else if (msg.eventType === "provider_instance.updated") {
              const inst = msg.data as ProviderInstanceConfig;
              if (inst?.id) {
                setProviderInstances((prev) => upsertById(prev, inst));
              }
            } else if (msg.eventType === "provider_instance.deleted") {
              const payload = msg.data as { id?: string };
              if (payload?.id) {
                setProviderInstances((prev) => prev.filter((item) => item.id !== payload.id));
              }
            } else if (msg.eventType === "mcp.updated") {
              const srv = msg.data as McpServerConfigRecord;
              if (srv?.id) {
                setMcpServers((prev) => upsertById(prev, srv));
              }
            } else if (msg.eventType === "mcp.deleted") {
              const payload = msg.data as { id?: string };
              if (payload?.id) {
                setMcpServers((prev) => prev.filter((item) => item.id !== payload.id));
              }
            } else if (msg.eventType === "mcp.binding_updated") {
              const payload = msg.data as {
                profileId?: string;
                serverId?: string;
                bound?: boolean;
                boundMcpServerIds?: string[];
              };
              const targetProfileId = payload?.profileId;
              if (targetProfileId) {
                setProfiles((prev) =>
                  prev.map((profile) => {
                    if (profile.id !== targetProfileId) return profile;
                    if (Array.isArray(payload.boundMcpServerIds)) {
                      return { ...profile, boundMcpServerIds: payload.boundMcpServerIds };
                    }
                    const current = new Set(profile.boundMcpServerIds ?? []);
                    if (payload.serverId) {
                      if (payload.bound) current.add(payload.serverId);
                      else current.delete(payload.serverId);
                    }
                    return { ...profile, boundMcpServerIds: Array.from(current) };
                  }),
                );
              }
            } else if (msg.eventType === "bot.context_reset") {
              const reset = msg.data as { agentId?: string; sessionId?: string };
              if (reset?.agentId) {
                resetAgentStreamingBuffers(reset.agentId);
                setAgents((prev) =>
                  prev.map((a) =>
                    a.id === reset.agentId
                      ? {
                          ...a,
                          ...(reset.sessionId ? { activeSessionId: reset.sessionId } : {}),
                          status: a.status === "stopped" ? "stopped" : "idle",
                        }
                      : a,
                  ),
                );
              }
            }
          } else if (msg.topic === "global:selfmod") {
            if (msg.eventType === "selfmod.updated") {
              const prop = msg.data as SelfModProposalRecord;
              setSelfModProposals((prev) => upsertById(prev, prop, true));
            }
          } else if (msg.topic === "chat:meta") {
            if (msg.eventType === "chat.delta") {
              const delta = msg.data as { text?: string };
              if (typeof delta?.text === "string") {
                confirmOptimisticChat({ anyActive: true });
                streamingController.appendChatText(delta.text);
              }
            } else if (msg.eventType === "chat.thought") {
              const delta = msg.data as { text?: string };
              if (typeof delta?.text === "string") {
                confirmOptimisticChat({ anyActive: true });
                streamingController.appendChatThought(delta.text);
              }
            } else if (msg.eventType === "chat.message") {
              const item = msg.data as TimelineItem;
              if (item.role === "user") {
                confirmOptimisticChat({ text: item.content });
              } else if (item.role === "assistant") {
                confirmOptimisticChat({ anyActive: true });
              }
              setChatMessages((prev) => {
                if (prev.some((m) => m.id === item.id)) return prev;
                if (item.role === "user") {
                  const optIdx = prev.findIndex(
                    (m) => m.id.startsWith("opt_msg_") && m.role === "user" && m.content === item.content,
                  );
                  if (optIdx >= 0) {
                    const next = prev.slice();
                    next[optIdx] = item;
                    return next;
                  }
                }
                return [...prev, item];
              });
              if (item.role === "assistant") {
                streamingController.clearChat();
                if (typeof item.durationMs === "number") {
                  setLastTurnDurationMs(item.durationMs);
                }
              }
            } else if (msg.eventType === "chat.turn_completed") {
              const evt = msg.data as ChatTurnCompletionEvent;
              confirmOptimisticChat({ anyActive: true });
              if (evt?.messageId) {
                setChatTurnCompletions((prev) =>
                  prev.some((t) => t.messageId === evt.messageId) ? prev : [...prev, evt],
                );
              }
              if (typeof evt?.durationMs === "number") {
                setLastTurnDurationMs(evt.durationMs);
              }
            } else if (msg.eventType === "chat.tool_call") {
              const evt = msg.data as ChatToolCallEvent;
              confirmOptimisticChat({ anyActive: true });
              if (evt?.toolCallId && evt?.toolStatus) {
                const row: MetaChatToolCall = {
                  id: evt.id,
                  toolCallId: evt.toolCallId,
                  toolStatus: evt.toolStatus,
                  ...(evt.title ? { title: evt.title } : {}),
                  ...(evt.filePath ? { filePath: evt.filePath } : {}),
                  startedAt: evt.startedAt ?? null,
                  finishedAt: evt.finishedAt ?? null,
                  durationMs: evt.durationMs ?? null,
                };
                startTransition(() => {
                  setChatToolCalls((prev) => {
                    const idx = prev.findIndex((t) => t.toolCallId === row.toolCallId);
                    if (idx >= 0) {
                      const next = prev.slice();
                      next[idx] = row;
                      return next;
                    }
                    const next = [...prev, row];
                    return next.length > MAX_CHAT_TOOL_CALLS ? next.slice(-MAX_CHAT_TOOL_CALLS) : next;
                  });
                });
              }
            } else if (msg.eventType === "chat.artifact_card") {
              const card = msg.data as ArtifactCardEvent;
              setChatCards((prev) => (prev.some((c) => c.id === card.id) ? prev : [...prev, card]));
            }
          } else if (msg.topic.endsWith(":board")) {
            const projectId = topicEntityId(msg.topic);
            if (projectId === undefined) return;
            if (msg.eventType === "task.created" || msg.eventType === "task.updated") {
              const task = msg.data as TaskRecord;
              setTasksByProject((prev) => {
                const list = prev[projectId] ?? [];
                return { ...prev, [projectId]: upsertById(list, task, true) };
              });
              if (msg.eventType === "task.updated" && task.status === "merged") {
                setLastMergeFailure((prev) =>
                  prev && prev.projectId === projectId && prev.taskId === task.id ? null : prev,
                );
              }
              if (msg.eventType === "task.updated" && activeCodeContextRef.current.projectId === projectId) {
                scheduleProjectContextRefresh(projectId);
              }
            } else if (msg.eventType === "board.updated") {
              const snap = msg.data as {
                tasks?: TaskRecord[];
                agents?: AgentRecord[];
                goals?: TeamGoalRecord[];
                engagements?: ProjectEngagementRecord[];
                crossTeamAudits?: CrossTeamAuditRecord[];
                botFeedback?: BotFeedbackRecord[];
              };
              const boardTasks = snap.tasks ?? [];
              setTasksByProject((prev) => ({ ...prev, [projectId]: boardTasks }));
              setLastMergeFailure((prev) => {
                if (!prev || prev.projectId !== projectId) return prev;
                const match = boardTasks.find((t) => t.id === prev.taskId);
                return !match || match.status === "merged" ? null : prev;
              });
              const boardAgents = snap.agents;
              if (Array.isArray(boardAgents)) {
                setAgents((prev) => {
                  const others = prev.filter((a) => a.projectId !== projectId);
                  return [...others, ...boardAgents];
                });
              }
              const boardGoals = snap.goals;
              if (Array.isArray(boardGoals)) {
                setGoalsByProject((prev) => ({
                  ...prev,
                  [projectId]: mergeGoals(prev[projectId] ?? [], boardGoals),
                }));
              }
              if (Array.isArray(snap.engagements)) {
                const boardEngagements = snap.engagements;
                setEngagementsByProject((prev) => ({ ...prev, [projectId]: boardEngagements }));
              }
              if (Array.isArray(snap.crossTeamAudits)) {
                const boardAudits = snap.crossTeamAudits;
                setCrossTeamAuditsByProject((prev) => ({ ...prev, [projectId]: boardAudits }));
              }
              if (Array.isArray(snap.botFeedback)) {
                const groupedFb: Record<string, BotFeedbackRecord[]> = {};
                for (const fb of snap.botFeedback) {
                  groupedFb[fb.profileId] = groupedFb[fb.profileId] ?? [];
                  groupedFb[fb.profileId]?.push(fb);
                }
                setBotFeedbackByProfile((prev) => ({ ...prev, ...groupedFb }));
              }
              if (activeCodeContextRef.current.projectId === projectId) {
                scheduleProjectContextRefresh(projectId);
              }
            } else if (msg.eventType === "engagement.assigned" || msg.eventType === "engagement.updated") {
              const eng = msg.data as ProjectEngagementRecord;
              if (eng?.id) {
                setEngagementsByProject((prev) => ({
                  ...prev,
                  [projectId]: upsertById(prev[projectId] ?? [], eng),
                }));
              }
            } else if (msg.eventType === "audit.created" || msg.eventType === "audit.updated") {
              const audit = msg.data as CrossTeamAuditRecord;
              if (audit?.id) {
                setCrossTeamAuditsByProject((prev) => ({
                  ...prev,
                  [projectId]: upsertById(prev[projectId] ?? [], audit, true),
                }));
              }
            } else if (msg.eventType === "crew.created" || msg.eventType === "crew.updated") {
              const crew = msg.data as CrewRecord;
              if (crew?.id) {
                setCrews((prev) => upsertById(prev, crew));
              }
            } else if (msg.eventType === "agent.spawned") {
              const bot = msg.data as AgentRecord;
              if (bot?.id) {
                setAgents((prev) => upsertById(prev, bot));
              }
            } else if (msg.eventType === "goal.reported") {
              const report = msg.data as {
                projectId: string;
                goalId: string | null;
                status: "milestone" | "completed" | "blocked";
                summary: string;
                verifiedTaskIds?: string[];
                reportedAt?: number;
              };
              const reportGoalId = report.goalId;
              if (reportGoalId) {
                setGoalsByProject((prev) => {
                  const current = prev[projectId] ?? [];
                  const existing = current.find((g) => g.goalId === reportGoalId);
                  const nextGoal: TeamGoalRecord = {
                    goalId: reportGoalId,
                    projectId,
                    goal: existing?.goal ?? report.summary,
                    status:
                      report.status === "completed"
                        ? "completed"
                        : report.status === "blocked"
                          ? "blocked"
                          : existing?.status ?? "active",
                    taskIds: existing?.taskIds ?? report.verifiedTaskIds ?? [],
                    updatedAt: report.reportedAt ?? Date.now(),
                  };
                  return { ...prev, [projectId]: mergeGoals(current, [nextGoal]) };
                });
              }
            } else if (msg.eventType === "merge_queue.updated") {
              const entry = msg.data as MergeQueueEntry;
              if (entry?.id || entry?.taskId) {
                setMergeQueueByProject((prev) => {
                  const list = prev[projectId] ?? [];
                  const idx = list.findIndex((item) => item.id === entry.id || item.taskId === entry.taskId);
                  const next = idx >= 0 ? list.map((item, i) => (i === idx ? entry : item)) : [...list, entry];
                  return { ...prev, [projectId]: next };
                });
              }
            } else if (msg.eventType === "team_chat.message") {
              const chatMsg = msg.data as TeamChatMessageRecord;
              if (chatMsg?.id && chatMsg.engagementId) {
                setTeamChatMessagesByEngagement((prev) => {
                  const list = prev[chatMsg.engagementId] ?? [];
                  if (list.some((m) => m.id === chatMsg.id)) return prev;
                  return { ...prev, [chatMsg.engagementId]: [...list, chatMsg] };
                });
              }
            } else if (msg.eventType === "task.merge_failed") {
              const failure = msg.data as {
                taskId: string;
                error: string;
                conflicts?: string[];
                preMergeRef?: string | null;
              };
              setLastMergeFailure({
                projectId,
                taskId: failure.taskId,
                error: failure.error,
                conflicts: failure.conflicts ?? [],
                preMergeRef: failure.preMergeRef ?? null,
                at: Date.now(),
              });
            }
          } else if (msg.topic.endsWith(":previews")) {
            const projectId = topicEntityId(msg.topic);
            if (projectId === undefined) return;
            if (msg.eventType === "annotation.created" || msg.eventType === "annotation.updated") {
              const ann = msg.data as AnnotationRecord;
              setAnnotationsByProject((prev) => {
                const list = prev[projectId] ?? [];
                return { ...prev, [projectId]: upsertById(list, ann, true) };
              });
            }
          } else if (msg.topic.endsWith(":debates")) {
            const projectId = topicEntityId(msg.topic);
            if (projectId === undefined) return;
            if (msg.eventType === "debate.updated") {
              const debate = msg.data as DebateRecord;
              setDebatesByProject((prev) => {
                const list = prev[projectId] ?? [];
                return { ...prev, [projectId]: upsertById(list, debate, true) };
              });
            } else if (msg.eventType === "debate.message") {
              const dm = msg.data as DebateMessageRecord;
              setDebateMessagesByDebate((prev) => {
                const list = prev[dm.debateId] ?? [];
                if (list.some((m) => m.id === dm.id)) return prev;
                return { ...prev, [dm.debateId]: [...list, dm] };
              });
            } else if (msg.eventType === "verification.completed") {
              const report = msg.data as VerificationReportRecord;
              setVerificationsByProject((prev) => {
                const list = prev[projectId] ?? [];
                if (list.some((v) => v.id === report.id)) return prev;
                return { ...prev, [projectId]: [report, ...list] };
              });
            }
          } else if (msg.topic.startsWith("team:") && msg.topic.endsWith(":chat")) {
            const engagementId = topicEntityId(msg.topic);
            if (engagementId === undefined) return;
            if (msg.eventType === "team_chat.message") {
              const chatMsg = msg.data as TeamChatMessageRecord;
              if (chatMsg?.id) {
                setTeamChatMessagesByEngagement((prev) => {
                  const list = prev[engagementId] ?? [];
                  if (list.some((m) => m.id === chatMsg.id)) return prev;
                  return { ...prev, [engagementId]: [...list, chatMsg] };
                });
              }
            }
          } else if (msg.topic.endsWith(":timeline")) {
            const agentId = topicEntityId(msg.topic);
            if (agentId === undefined) return;
            if (msg.eventType === "timeline.delta") {
              const delta = msg.data as { kind?: string; text?: string };
              if (typeof delta?.text === "string") {
                if (delta.kind === "thought") {
                  streamingController.appendBotThought(agentId, delta.text);
                } else {
                  streamingController.appendBotText(agentId, delta.text);
                }
              }
            } else if (msg.eventType === "timeline.item") {
              const item = msg.data as TimelineItem;
              setTimelinesByAgent((prev) => {
                const list = prev[agentId] ?? [];
                if (list.some((m) => m.id === item.id)) return prev;
                return { ...prev, [agentId]: [...list, item] };
              });
              if (item.kind === "message") {
                streamingController.clearAgent(agentId);
              } else if (item.kind === "thought") {
                streamingController.clearAgentThought(agentId);
              } else if (item.kind === "handoff") {
                const ctx = activeCodeContextRef.current;
                if (ctx.projectId) {
                  scheduleProjectContextRefresh(ctx.projectId);
                  if ((topicRefCounts.current.get(`project:${ctx.projectId}:previews`) ?? 0) > 0) {
                    sendRaw({ kind: "subscribe", topic: `project:${ctx.projectId}:previews` });
                  }
                }
              }
            } else if (msg.eventType === "agent.status") {
              const { status } = msg.data as { agentId: string; status: AgentRecord["status"] };
              setAgents((prev) => prev.map((a) => (a.id === agentId ? { ...a, status } : a)));
            } else if (msg.eventType === "permission.requested") {
              const perm = msg.data as PermissionRequestRecord;
              if (perm?.id) {
                setPendingPermissions((prev) => upsertById(prev, perm, true));
              }
            } else if (msg.eventType === "permission.resolved") {
              const resolved = msg.data as { permissionId?: string; id?: string };
              const targetId = resolved.permissionId ?? resolved.id;
              if (targetId) {
                setPendingPermissions((prev) => prev.filter((p) => p.id !== targetId));
              }
            } else if (msg.eventType === "bot.context_reset") {
              const reset = msg.data as { agentId?: string; sessionId?: string };
              resetAgentStreamingBuffers(agentId);
              setAgents((prev) =>
                prev.map((a) =>
                  a.id === agentId
                    ? {
                        ...a,
                        ...(reset?.sessionId ? { activeSessionId: reset.sessionId } : {}),
                        status: a.status === "stopped" ? "stopped" : "idle",
                      }
                    : a,
                ),
              );
            }
          }
        }
      };
      })().finally(() => {
        connectInFlight = null;
      });
      return connectInFlight;
    };

    reconnectNowRef.current = () => {
      const inFlight = connectInFlight;
      if (inFlight) {
        void inFlight.then(
          () => void connect(),
          () => void connect(),
        );
      } else {
        void connect();
      }
    };
    void connect();

    return () => {
      closed = true;
      connectionGeneration += 1;
      reconnectNowRef.current = null;
      codeContextAbortRef.current?.abort();
      streamingController.dispose();
      if (statusCoalesceRef.current.timer) {
        clearTimeout(statusCoalesceRef.current.timer);
        statusCoalesceRef.current.timer = null;
      }
      statusCoalesceRef.current.pending = null;
      if (reconnectTimer) clearTimeout(reconnectTimer);
      clearHeartbeat();
      for (const timer of contextRefreshTimersRef.current.values()) {
        clearTimeout(timer);
      }
      contextRefreshTimersRef.current.clear();
      for (const pending of pendingAcks.current.values()) {
        clearTimeout(pending.timer);
      }
      pendingAcks.current.clear();
      pendingOptimisticChatsRef.current.clear();
      wsRef.current?.close();
      wsRef.current = null;
    };
  }, [confirmOptimisticChat, fetchProfileDetails, scheduleProjectContextRefresh, sendRaw, streamingController]);

  const markConversationRead = useCallback((conversationId: string) => {
    setLastReadAtByConversation((prev) => ({
      ...prev,
      [conversationId]: Date.now(),
    }));
  }, []);

  const conversations = useMemo<ConversationSummary[]>(() => {
    const pendingEscalations = quietStatus.pendingEscalations ?? [];
    const mainAgent = agents.find((a) => a.scope === "global");
    const lastMainMsg = chatMessages.at(-1);
    const lastMainTool = chatToolCalls.at(-1);
    const mainReadAt = lastReadAtByConversation.main ?? 0;
    const mainEscalations = pendingEscalations.filter((e) => !e.projectId);
    const mainUnreadMsgs = chatMessages.filter(
      (m) => m.role === "assistant" && m.createdAt > mainReadAt,
    ).length;
    const mainUnread = mainUnreadMsgs + mainEscalations.length;
    const mainLastTs = Math.max(
      lastMainMsg?.createdAt ?? 0,
      lastMainTool?.finishedAt ?? lastMainTool?.startedAt ?? 0,
      mainAgent?.updatedAt ?? 0,
    );
    const mainSnippet =
      summarizeSnippet(lastMainMsg?.content) ||
      (lastMainTool?.title ? summarizeSnippet(lastMainTool.title) : "") ||
      summarizeSnippet(mainAgent?.lastSummary);
    const globalBots = agents.filter((a) => a.scope === "global");
    const activeGlobalBots = globalBots.filter((a) => a.status === "working" || a.status === "debating").length;

    const list: ConversationSummary[] = [
      {
        id: "main",
        kind: "main",
        projectId: null,
        title: "Hauptagent",
        lastMessageSnippet: mainSnippet,
        lastActivityAt: mainLastTs,
        isActive: mainAgent?.status === "working" || mainAgent?.status === "debating" || activeGlobalBots > 0,
        activeBotCount: activeGlobalBots,
        totalBotCount: globalBots.length,
        needsYouCount: mainEscalations.length,
        unreadCount: mainUnread,
        hasUnread: mainUnread > 0,
        stepCount: chatToolCalls.length,
      },
    ];

    const projectSummaries: ConversationSummary[] = projects.map((project) => {
      const members = agents.filter((a) => a.projectId === project.id && a.scope !== "sidekick");
      const activeBots = members.filter((a) => a.status === "working" || a.status === "debating");
      const projEscalations = pendingEscalations.filter((e) => e.projectId === project.id);
      const projTasks = tasksByProject[project.id] ?? [];
      const readAt = lastReadAtByConversation[project.id] ?? 0;

      let latestItem: TimelineItem | null = null;
      let stepCount = 0;
      let unreadItems = 0;
      for (const member of members) {
        const timeline = timelinesByAgent[member.id];
        if (!timeline || timeline.length === 0) continue;
        for (const item of timeline) {
          if (item.kind === "tool_call") stepCount += 1;
          if (item.kind === "message" && item.role === "assistant" && item.createdAt > readAt) {
            unreadItems += 1;
          }
          if (!latestItem || item.createdAt > latestItem.createdAt) {
            latestItem = item;
          }
        }
      }

      const latestTask = projTasks.reduce<TaskRecord | null>(
        (best, t) => (!best || t.updatedAt > best.updatedAt ? t : best),
        null,
      );
      const latestAgent = members.reduce<AgentRecord | null>(
        (best, a) => (!best || a.updatedAt > best.updatedAt ? a : best),
        null,
      );
      const lastActivityAt = Math.max(
        latestItem?.createdAt ?? 0,
        latestTask?.updatedAt ?? 0,
        latestAgent?.updatedAt ?? 0,
        project.createdAt ?? 0,
      );
      const lastMessageSnippet =
        summarizeSnippet(latestItem?.content || latestItem?.title) ||
        summarizeSnippet(latestAgent?.lastSummary) ||
        summarizeSnippet(latestTask?.title);
      const unreadCount = unreadItems + projEscalations.length;

      return {
        id: project.id,
        kind: "project",
        projectId: project.id,
        title: project.name,
        lastMessageSnippet,
        lastActivityAt,
        isActive: activeBots.length > 0,
        activeBotCount: activeBots.length,
        totalBotCount: members.length,
        needsYouCount: projEscalations.length,
        unreadCount,
        hasUnread: unreadCount > 0,
        stepCount,
      };
    });

    projectSummaries.sort((a, b) => b.lastActivityAt - a.lastActivityAt);
    return [...list, ...projectSummaries];
  }, [
    agents,
    chatMessages,
    chatToolCalls,
    lastReadAtByConversation,
    projects,
    quietStatus.pendingEscalations,
    tasksByProject,
    timelinesByAgent,
  ]);

  const conversationStats = useMemo<ConversationStats>(() => {
    let active = 0;
    let unread = 0;
    for (const c of conversations) {
      if (c.isActive) active += 1;
      if (c.hasUnread) unread += 1;
    }
    return { total: conversations.length, active, unread };
  }, [conversations]);

  const sendChatOptimistic = useCallback(
    async (params: {
      text: string;
      projectId?: string;
      reasoningEffort?: ReasoningEffort;
      autonomyLevel?: AutonomyLevel;
    }) => {
      const optId = newId("opt_msg");
      const commandId = newId("cmd");
      const now = Date.now();
      const optimisticItem: TimelineItem = {
        id: optId,
        agentId: "meta",
        sessionId: "optimistic",
        seq: Number.MAX_SAFE_INTEGER,
        kind: "message",
        role: "user",
        content: params.text,
        createdAt: now,
      };
      pendingOptimisticChatsRef.current.set(commandId, {
        optId,
        commandId,
        text: params.text,
        createdAt: now,
        confirmed: false,
      });
      setChatMessages((prev) => [...prev, optimisticItem]);
      try {
        await sendCommand(
          {
            commandId,
            type: "chat.send",
            text: params.text,
            projectId: params.projectId,
            reasoningEffort: params.reasoningEffort,
            autonomyLevel: params.autonomyLevel,
          },
          { timeoutMs: 60_000 },
        );
        const entry = pendingOptimisticChatsRef.current.get(commandId);
        if (entry) entry.confirmed = true;
      } catch (err) {
        const entry = pendingOptimisticChatsRef.current.get(commandId);
        const isTimeout = err instanceof Error && err.message.startsWith("Command timeout:");
        // Never drop an accepted/active turn on a slow ack timeout; only roll back real failures.
        if (isTimeout && (entry?.confirmed || streamingController.store.isChatStreaming())) {
          return;
        }
        setChatMessages((prev) => prev.filter((m) => m.id !== optId));
        throw err;
      } finally {
        pendingOptimisticChatsRef.current.delete(commandId);
      }
    },
    [sendCommand, streamingController],
  );

  return useMemo(
    () => ({
      connected,
      hydrated,
      authRequired,
      reconnectingAttempt,
      unlockWithToken,
      quietStatus,
      projects,
      agents,
      providers,
      chatMessages,
      chatCards,
      chatToolCalls,
      chatTurnCompletions,
      lastTurnDurationMs,
      conversations,
      conversationStats,
      markConversationRead,
      streamingStore: streamingController.store,
      tasksByProject,
      goalsByProject,
      artifactsByProject,
      annotationsByProject,
      timelinesByAgent,
      debatesByProject,
      debateMessagesByDebate,
      verificationsByProject,
      selfModProposals,
      repoFilesByProject,
      gitDiffByProject,
      checkpointsByProject,
      pendingPermissions,
      lastMergeFailure,
      clearMergeFailure,
      configData,
      secretsPresence,
      l1Memory,
      l2Facts,
      profiles,
      crews,
      engagementsByProject,
      crossTeamAuditsByProject,
      traces,
      skillsCatalog,
      botMemoryByProfile,
      botMetricsByProfile,
      botEvolutionsByProfile,
      botFeedbackByProfile,
      teamChatMessagesByEngagement,
      mergeQueueByProject,
      providerInstances,
      mcpServers,
      setActiveCodeContext,
      refreshProjectCodeContext,
      fetchConfigAndSecrets,
      saveSecret,
      deleteSecret,
      testProviderConnection,
      fetchMemoryStudio,
      fetchCheckpoints,
      fetchProfiles,
      fetchCrews,
      fetchSkillsCatalog,
      fetchProjectEngagements,
      fetchProjectAudits,
      fetchProfileDetails,
      fetchTraces,
      fetchTraceSpans,
      loadTeamChatHistory,
      sendTeamChatMessage,
      sendPmMessage,
      submitSteer,
      openDebate,
      fetchMergeQueue,
      enqueueMerge,
      cancelTask,
      fetchProviderInstances,
      upsertProviderInstance,
      deleteProviderInstance,
      testProviderInstance,
      fetchMcpServers,
      upsertMcpServer,
      deleteMcpServer,
      testMcpServer,
      bindMcpServerToBot,
      dispatchTask,
      createBotProfile,
      updateBotProfile,
      decideEscalation,
      snoozeEscalation,
      subscribe,
      unsubscribe,
      sendCommand,
      sendChatOptimistic,
    }),
    [
      connected,
      hydrated,
      authRequired,
      reconnectingAttempt,
      unlockWithToken,
      quietStatus,
      projects,
      agents,
      providers,
      chatMessages,
      chatCards,
      chatToolCalls,
      chatTurnCompletions,
      lastTurnDurationMs,
      conversations,
      conversationStats,
      markConversationRead,
      streamingController,
      tasksByProject,
      goalsByProject,
      artifactsByProject,
      annotationsByProject,
      timelinesByAgent,
      debatesByProject,
      debateMessagesByDebate,
      verificationsByProject,
      selfModProposals,
      repoFilesByProject,
      gitDiffByProject,
      checkpointsByProject,
      pendingPermissions,
      lastMergeFailure,
      clearMergeFailure,
      configData,
      secretsPresence,
      l1Memory,
      l2Facts,
      profiles,
      crews,
      engagementsByProject,
      crossTeamAuditsByProject,
      traces,
      skillsCatalog,
      botMemoryByProfile,
      botMetricsByProfile,
      botEvolutionsByProfile,
      botFeedbackByProfile,
      teamChatMessagesByEngagement,
      mergeQueueByProject,
      providerInstances,
      mcpServers,
      setActiveCodeContext,
      refreshProjectCodeContext,
      fetchConfigAndSecrets,
      saveSecret,
      deleteSecret,
      testProviderConnection,
      fetchMemoryStudio,
      fetchCheckpoints,
      fetchProfiles,
      fetchCrews,
      fetchSkillsCatalog,
      fetchProjectEngagements,
      fetchProjectAudits,
      fetchProfileDetails,
      fetchTraces,
      fetchTraceSpans,
      loadTeamChatHistory,
      sendTeamChatMessage,
      sendPmMessage,
      submitSteer,
      openDebate,
      fetchMergeQueue,
      enqueueMerge,
      cancelTask,
      fetchProviderInstances,
      upsertProviderInstance,
      deleteProviderInstance,
      testProviderInstance,
      fetchMcpServers,
      upsertMcpServer,
      deleteMcpServer,
      testMcpServer,
      bindMcpServerToBot,
      dispatchTask,
      createBotProfile,
      updateBotProfile,
      decideEscalation,
      snoozeEscalation,
      subscribe,
      unsubscribe,
      sendCommand,
      sendChatOptimistic,
    ],
  );
}
