import {
  ArrowUpRight,
  Brain,
  ChevronDown,
  ChevronRight,
  Clock,
  FolderPlus,
} from "lucide-react";
import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import type {
  AgentRecord,
  ChatTurnCompletionEvent,
  EscalationRecord,
  GitDiffResponse,
  MetaChatToolCall,
  ProjectRecord,
  QuietStatusProjection,
  TaskRecord,
  TimelineItem,
} from "@bot-factory/shared";
import {
  useChatStreaming,
  useIsChatStreaming,
  type ArtifactCardEvent,
  type ProviderSummary,
  type StreamingStore,
} from "../client/useBotFactory";
import { BotAvatar, GroupAvatarCluster, resolveBotRole } from "../components/BotAvatars";
import { BrowserPaneIcon, DiffBranchIcon, DocTabIcon } from "../components/BotFactoryIcons";
import { MarkdownRenderer } from "../components/MarkdownRenderer";
import { useFollowLatest } from "../components/useFollowLatest";
import {
  PrecisionComposer,
  type AutonomyLevel,
  type ComposerAttachment,
  type ModelTargetSelection,
} from "../components/PrecisionComposer";
import type { ReasoningEffort } from "../components/ReasoningEffortSlider";

interface ChatTabProps {
  messages: TimelineItem[];
  cards: ArtifactCardEvent[];
  /** Live and snapshot-hydrated tool calls for the main chat transcript. */
  toolCalls?: MetaChatToolCall[];
  /** Turn completion timing records (live + hydrated) for per-turn durations. */
  turnCompletions?: ChatTurnCompletionEvent[];
  streamingStore?: StreamingStore;
  streamingText?: string;
  streamingThought?: string;
  hydrated?: boolean;
  projects: ProjectRecord[];
  activeProject: ProjectRecord | null;
  tasksByProject: Record<string, TaskRecord[]>;
  quietStatus: QuietStatusProjection;
  /** Roster used by the team strip under the transcript and by the empty state. */
  agents: AgentRecord[];
  activeModelLabel: string;
  providers: ProviderSummary[];
  selectedTarget: ModelTargetSelection | null;
  onSelectTarget: (target: ModelTargetSelection) => void;
  contextPercent?: number;
  contextTooltip?: string;
  /** Message ids whose turn actually carried memory-recall metadata. */
  recalledMessageIds?: ReadonlySet<string>;
  gitDiff: GitDiffResponse | null;
  /** Wall-clock turn runtime in ms; nothing is rendered until the daemon reports one. */
  turnDurationMs?: number | null;
  effort: ReasoningEffort;
  autonomy: AutonomyLevel;
  onChangeEffort: (v: ReasoningEffort) => void;
  onChangeAutonomy: (v: AutonomyLevel) => void;
  attachments?: ComposerAttachment[];
  onRemoveAttachment?: (id: string) => void;
  onClearAttachments?: (sent: ComposerAttachment[]) => void;
  draft?: string;
  onDraftChange?: (text: string) => void;
  onFocusPane?: () => void;
  onSelectProject: (projectId: string) => void;
  onSendChat: (text: string) => Promise<void>;
  onOpenNewProjectModal: () => void;
  onOpenProjectPreview: (projectId: string, artifactPath?: string) => void;
  onOpenDiffInBrowser: (projectId?: string) => void;
  onOpenBrowser: () => void;
  onPrefetchBots?: () => void;
  onSwitchToBots: (projectId?: string) => void;
  onOpenMemoryStudio: () => void;
  onMergeTask: (projectId: string, taskId: string) => Promise<void>;
  hasPendingEscalations?: boolean;
  pendingEscalationsCount?: number;
  onOpenNeedsYou?: () => void;
  onCreateSchedule?: (input: {
    name: string;
    kind: "cron" | "once";
    cronExpr?: string;
    runAt?: number;
    goalText: string;
  }) => Promise<void>;
  costLabel?: string;
}

function formatTime(ts: number): string {
  try {
    return new Intl.DateTimeFormat("de-DE", {
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(new Date(ts));
  } catch {
    return "";
  }
}

type StreamEntry =
  | { kind: "message"; ts: number; msg: TimelineItem }
  | { kind: "card"; ts: number; card: ArtifactCardEvent };

const TEAM_STATUS_LABEL: Record<AgentRecord["status"], string> = {
  idle: "ruht",
  working: "arbeitet",
  waiting_review: "in Prüfung",
  debating: "debattiert",
  requires_action: "braucht dich",
  paused: "pausiert",
  stopped: "gestoppt",
  error: "Fehler",
};

/** Order of the team row: the bot that needs a decision is never cut by slice(). */
const STATUS_RANK: Record<AgentRecord["status"], number> = {
  requires_action: 0,
  error: 1,
  waiting_review: 2,
  working: 3,
  debating: 4,
  paused: 5,
  idle: 6,
  stopped: 7,
};

function statusRank(agent: AgentRecord): number {
  return STATUS_RANK[agent.status] ?? 99;
}

/** `1,2 s` — a finished turn runtime; null while there is no duration for it. */
function formatTurnDuration(ms: number | null | undefined): string | null {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) return null;
  if (ms < 1000) return `${Math.max(1, Math.round(ms))} ms`;
  const seconds = ms / 1000;
  return `${seconds < 10 ? seconds.toFixed(1).replace(".", ",") : Math.round(seconds)} s`;
}

/** `1:58` — a deadline that runs down, not an elapsed time that jumps back. */
function formatDeadline(expiresAt: number, now: number): string {
  const remaining = Math.max(0, Math.ceil((expiresAt - now) / 1000));
  const minutes = Math.floor(remaining / 60);
  const seconds = remaining % 60;
  return `${minutes}:${seconds.toString().padStart(2, "0")}`;
}

const VIRTUALIZE_THRESHOLD = 100;
const ESTIMATED_ENTRY_HEIGHT = 116;
const VIRTUAL_OVERSCAN = 10;

const NOOP_CHAT_STREAMING_STORE: StreamingStore = {
  subscribe: () => () => {},
  getChatSnapshot: () => ({ text: "", thought: "" }),
  getBotsSnapshot: () => ({ textByAgent: {}, thoughtByAgent: {} }),
  isChatStreaming: () => false,
};

function teamStatusTone(status: AgentRecord["status"]): "busy" | "attention" | "error" | "idle" {
  if (status === "working") return "busy";
  if (status === "waiting_review" || status === "requires_action" || status === "debating") {
    return "attention";
  }
  if (status === "error") return "error";
  return "idle";
}

const CHAT_ESCALATION_KIND_DE: Record<string, string> = {
  decision: "Entscheidung",
  pr_merge: "Merge-Freigabe",
  permission: "Berechtigung",
  report_fyi: "Info",
  merge_approval: "Merge-Freigabe",
  verifier_needs_human: "Prüfung",
};

/** Leaf component that isolates the 1 s deadline countdown from ChatTab and its transcript. */
const EscalationDeadlineFlag = memo(function EscalationDeadlineFlag({
  expiresAt,
  kind,
  snoozeUntil,
  onOpenNeedsYou,
}: {
  expiresAt?: number | null;
  kind?: string;
  snoozeUntil?: number | null;
  onOpenNeedsYou?: () => void;
}) {
  const [nowMs, setNowMs] = useState(() => Date.now());
  useEffect(() => {
    if (typeof expiresAt !== "number") return;
    setNowMs(Date.now());
    const id = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(id);
  }, [expiresAt]);

  const deadline = typeof expiresAt === "number" ? formatDeadline(expiresAt, nowMs) : null;
  const kindLabel = kind ? CHAT_ESCALATION_KIND_DE[kind] ?? null : null;
  const isSnoozed = typeof snoozeUntil === "number" && snoozeUntil > nowMs;
  const statusWord = isSnoozed ? "zurückgestellt" : "braucht dich";
  const flagLabel = [kindLabel, statusWord, deadline].filter(Boolean).join(" · ");

  if (onOpenNeedsYou) {
    return (
      <button type="button" className="chat-team-flag" onClick={onOpenNeedsYou}>
        {flagLabel}
      </button>
    );
  }
  return <span className="chat-team-flag">{flagLabel}</span>;
});

/** Leaf component subscribed to streamingStore so only the growing assistant turn re-renders per frame. */
const StreamingAssistantTurn = memo(function StreamingAssistantTurn({
  streamingStore,
  fallbackText,
  fallbackThought,
}: {
  streamingStore?: StreamingStore;
  fallbackText?: string;
  fallbackThought?: string;
}) {
  const storeSnap = useChatStreaming(streamingStore ?? NOOP_CHAT_STREAMING_STORE);
  const text = streamingStore ? storeSnap.text : (fallbackText ?? "");
  const thought = streamingStore ? storeSnap.thought : (fallbackThought ?? "");
  if (text.length === 0 && thought.length === 0) return null;

  return (
    <div className="chat-turn assistant msg-side-left">
      <div className="chat-assistant-row">
        <div className="chat-assistant-body">
          <div className="chat-turn-meta">
            <BotAvatar role="orchestrator" size={20} live decorative status="working" seed="main-agent" />
            <span className="chat-speaker-name">Team Lead</span>
            <span className="chat-turn-time">· schreibt…</span>
          </div>
          {thought && <div className="chat-thought-pill">{thought}</div>}
          {text && (
            <div className="chat-prose-assistant role-orchestrator">
              <MarkdownRenderer content={text} streaming />
            </div>
          )}
        </div>
      </div>
    </div>
  );
});

const ChatThinkingRow = memo(function ChatThinkingRow({
  busy,
  streamingStore,
  fallbackStreaming,
  workingAgent,
}: {
  busy: boolean;
  streamingStore?: StreamingStore;
  fallbackStreaming: boolean;
  workingAgent?: { name: string; role: ReturnType<typeof resolveBotRole>["role"]; seed: string; detail?: string } | null;
}) {
  const storeStreaming = useIsChatStreaming(streamingStore ?? NOOP_CHAT_STREAMING_STORE);
  const isStreaming = streamingStore ? storeStreaming : fallbackStreaming;
  if (!busy && !isStreaming && !workingAgent) return null;
  const displayName = workingAgent?.name ?? "Team Lead";
  const detail = workingAgent?.detail ?? "arbeitet";
  return (
    <div className="chat-thinking-row" role="status">
      <BotAvatar
        role={workingAgent?.role ?? "orchestrator"}
        size={20}
        live
        decorative
        status="working"
        seed={workingAgent?.seed ?? "main-agent"}
      />
      <span className="chat-speaker-name">{displayName}</span>
      <span className="chat-working-dots" aria-hidden="true">
        ···
      </span>
      <span>{detail}</span>
    </div>
  );
});

const ChatEmptyBanner = memo(function ChatEmptyBanner({
  streamingStore,
  fallbackStreaming,
  hydrated,
  teamRoster,
  busy,
  activeProjectsCount,
  runningBotsCount,
  activeProjectId,
  onOpenNewProjectModal,
  onSwitchToBots,
}: {
  streamingStore?: StreamingStore;
  fallbackStreaming: boolean;
  hydrated: boolean;
  teamRoster: AgentRecord[];
  busy: boolean;
  activeProjectsCount: number;
  runningBotsCount: number;
  activeProjectId?: string;
  onOpenNewProjectModal: () => void;
  onSwitchToBots: (projectId?: string) => void;
}) {
  const storeStreaming = useIsChatStreaming(streamingStore ?? NOOP_CHAT_STREAMING_STORE);
  const isStreaming = streamingStore ? storeStreaming : fallbackStreaming;
  if (isStreaming) return null;

  if (!hydrated) {
    return (
      <div className="chat-empty" role="status" aria-busy="true" aria-label="Verbinde mit lokalem Daemon">
        <div className="skeleton-stack" aria-hidden="true">
          <div className="skeleton-bar" style={{ width: "62%" }} />
          <div className="skeleton-bar" style={{ width: "84%" }} />
          <div className="skeleton-bar" style={{ width: "48%" }} />
        </div>
      </div>
    );
  }

  return (
    <div className="chat-empty">
      <div className="chat-empty-emblem">
        {teamRoster.length > 1 ? (
          <GroupAvatarCluster
            roles={teamRoster.map((agent) => resolveBotRole(agent).role)}
            size={72}
            totalCount={teamRoster.length}
          />
        ) : (
          <BotAvatar
            role="orchestrator"
            size={72}
            active={busy}
            status={busy ? "working" : "idle"}
            seed="main-agent"
          />
        )}
      </div>
      <h1 className="chat-empty-title">Woran bauen wir heute?</h1>
      <p className="chat-empty-body">
        Sprich mit dem Hauptagenten: er legt Projekte an, delegiert an Bots und bringt
        geprüfte Arbeit zur Freigabe zurück.
      </p>
      <div className="chat-empty-actions">
        <button
          type="button"
          className="btn primary"
          disabled={busy}
          onClick={onOpenNewProjectModal}
        >
          <FolderPlus size={14} strokeWidth={1.6} />
          <span>Neues Projekt</span>
        </button>
        {activeProjectsCount > 0 && (
          <button type="button" className="btn" onClick={() => onSwitchToBots(activeProjectId)}>
            <span>Teams öffnen ({runningBotsCount} laufen)</span>
            <ArrowUpRight size={13} strokeWidth={1.6} />
          </button>
        )}
      </div>
    </div>
  );
});

const MAX_COLLAPSED_TOOL_ROWS = 3;
const EMPTY_TOOL_CALLS: MetaChatToolCall[] = [];

function toolStatusGlyph(status: MetaChatToolCall["toolStatus"]): string {
  if (status === "completed") return "✓";
  if (status === "failed") return "✗";
  return "›";
}

function summarizeToolFiles(toolCalls: MetaChatToolCall[]): string {
  const names: string[] = [];
  for (const tc of toolCalls) {
    const raw = tc.filePath || tc.title || "";
    const cleaned = raw.trim().split(/[/\\]/).pop() ?? raw.trim();
    if (cleaned && !names.includes(cleaned)) names.push(cleaned);
    if (names.length >= 3) break;
  }
  return names.join(", ");
}

/** Compact collapsed tool-call log (1-line summary collapsed, expandable up to steps with durations). */
const ChatToolLog = memo(function ChatToolLog({
  toolCalls,
  turnDurationMs,
}: {
  toolCalls: MetaChatToolCall[];
  turnDurationMs?: number | null;
}) {
  const [expanded, setExpanded] = useState(false);
  if (toolCalls.length === 0) return null;

  const visible = expanded ? toolCalls : toolCalls.slice(-MAX_COLLAPSED_TOOL_ROWS);
  const totalDurationLabel = formatTurnDuration(turnDurationMs);
  const fileSummary = summarizeToolFiles(toolCalls);
  const stepLabel = `${toolCalls.length} ${toolCalls.length === 1 ? "Schritt" : "Schritte"}`;

  return (
    <div className="chat-tool-log" data-tool-log="true" data-tool-count={toolCalls.length}>
      <button
        type="button"
        className="chat-tool-log-toggle"
        aria-expanded={expanded}
        onClick={() => setExpanded((v) => !v)}
      >
        {expanded ? <ChevronDown size={12} strokeWidth={1.8} /> : <ChevronRight size={12} strokeWidth={1.8} />}
        <span className="chat-tool-log-summary-text">
          {stepLabel}
          {totalDurationLabel ? ` · ${totalDurationLabel}` : ""}
        </span>
        {fileSummary && <span className="chat-tool-log-files">· {fileSummary}</span>}
      </button>
      <ul className="chat-tool-log-list" hidden={!expanded}>
        {visible.map((tc) => {
          const stepDur = formatTurnDuration(tc.durationMs);
          return (
            <li
              key={tc.toolCallId}
              className="chat-tool-log-row"
              data-tool-call-id={tc.toolCallId}
              data-tool-status={tc.toolStatus}
            >
              <span className={`chat-tool-log-mark is-${tc.toolStatus}`} aria-hidden="true">
                {toolStatusGlyph(tc.toolStatus)}
              </span>
              <span className="chat-tool-log-title" title={tc.title ?? tc.toolCallId}>
                {tc.title ?? tc.toolCallId}
              </span>
              {stepDur && <span className="chat-tool-log-dur">{stepDur}</span>}
            </li>
          );
        })}
      </ul>
    </div>
  );
});

const ChatMessageRow = memo(function ChatMessageRow({
  msg,
  recalled,
  turnToolCalls,
  turnDurationMs,
  onOpenMemoryStudio,
}: {
  msg: TimelineItem;
  recalled: boolean;
  turnToolCalls: MetaChatToolCall[];
  turnDurationMs?: number | null;
  onOpenMemoryStudio: () => void;
}) {
  const isUser = msg.role === "user";
  const resolvedDurationMs = turnDurationMs ?? msg.durationMs ?? null;
  const durationLabel = !isUser ? formatTurnDuration(resolvedDurationMs) : null;
  return (
    <div className={`chat-turn ${isUser ? "user msg-side-right" : "assistant msg-side-left"}`}>
      {isUser ? (
        <>
          <div className="chat-turn-meta human">
            <span className="chat-turn-time">{formatTime(msg.createdAt)}</span>
          </div>
          <div className="chat-user-prose">
            <MarkdownRenderer content={msg.content} />
          </div>
        </>
      ) : (
        <div className="chat-assistant-row">
          <div className="chat-assistant-body">
            <div className="chat-turn-meta">
              <BotAvatar role="orchestrator" size={20} decorative seed="main-agent" />
              <span className="chat-speaker-name">Team Lead</span>
              <span className="chat-turn-time">· {formatTime(msg.createdAt)}</span>
              {durationLabel && (
                <span className="chat-change-duration" data-turn-duration="true">
                  · {durationLabel}
                </span>
              )}
              {recalled && (
                <button
                  type="button"
                  className="chat-memory-badge"
                  onClick={onOpenMemoryStudio}
                  title="Dauerhaftes Gedächtnis aktiv — zum Prüfen öffnen"
                >
                  <Brain size={11} strokeWidth={1.6} />
                  <span>Erinnerung geladen</span>
                </button>
              )}
            </div>
            {turnToolCalls.length > 0 && (
              <ChatToolLog toolCalls={turnToolCalls} turnDurationMs={resolvedDurationMs} />
            )}
            <div className="chat-prose-assistant role-orchestrator">
              <MarkdownRenderer content={msg.content} />
            </div>
          </div>
        </div>
      )}
    </div>
  );
});

const ChatCardRow = memo(function ChatCardRow({
  card,
  projectTasks,
  cardDiff,
  mergingTaskId,
  onSwitchToBots,
  onSelectProject,
  onOpenDiffInBrowser,
  onOpenProjectPreview,
  onMerge,
}: {
  card: ArtifactCardEvent;
  projectTasks: TaskRecord[];
  cardDiff: GitDiffResponse | null;
  mergingTaskId: string | null;
  onSwitchToBots: (projectId?: string) => void;
  onSelectProject: (projectId: string) => void;
  onOpenDiffInBrowser: (projectId?: string) => void;
  onOpenProjectPreview: (projectId: string, artifactPath?: string) => void;
  onMerge: (projectId: string, taskId: string) => void;
}) {
  const verifiedTasksToMerge = useMemo(
    () =>
      projectTasks.filter(
        (t) =>
          t.status === "verified" &&
          (!card.verifiedTaskIds || card.verifiedTaskIds.length === 0 || card.verifiedTaskIds.includes(t.id)),
      ),
    [projectTasks, card.verifiedTaskIds],
  );

  if (card.kind === "delegation" || card.kind === "review_merge" || card.kind === "blocked" || card.kind === "milestone") {
    const cardFiles = cardDiff?.files.slice(0, 3) ?? [];
    const primaryMergeTask = verifiedTasksToMerge[0] ?? null;
    const isBlocked = card.kind === "blocked";
    return (
      <div className="chat-card">
        <div className="chat-card-head">
          <span className="chat-card-title">{card.title}</span>
          {cardDiff && (
            <span className="chat-card-counts">
              <span className="chat-card-add">+{cardDiff.insertions}</span>
              <span className="chat-card-del">−{cardDiff.deletions}</span>
            </span>
          )}
        </div>
        {cardFiles.length > 0 && (
          <ul className="chat-card-files">
            {cardFiles.map((file) => (
              <li key={file.path} className="chat-card-file">
                <span className="chat-card-path">{file.path}</span>
                <span className="chat-card-counts">
                  <span className="chat-card-add">+{file.added}</span>
                  <span className="chat-card-del">−{file.removed}</span>
                </span>
              </li>
            ))}
          </ul>
        )}
        <div className="chat-card-foot">
          <span className="chat-card-note">
            {isBlocked ? `Blockiert · ${card.subtitle}` : card.subtitle}
          </span>
          <button
            type="button"
            className="chat-card-link"
            onClick={() => {
              onSelectProject(card.projectId);
              onOpenDiffInBrowser(card.projectId);
            }}
          >
            Vorschau
          </button>
          {primaryMergeTask ? (
            <button
              type="button"
              className="chat-card-primary"
              disabled={mergingTaskId !== null}
              onClick={() => onMerge(card.projectId, primaryMergeTask.id)}
            >
              {mergingTaskId === primaryMergeTask.id ? "Läuft…" : "Übernehmen"}
            </button>
          ) : (
            <button
              type="button"
              className="chat-card-primary"
              onClick={() => onSwitchToBots(card.projectId)}
            >
              Team öffnen
            </button>
          )}
        </div>
      </div>
    );
  }

  return (
    <button
      type="button"
      className="inline-preview-card"
      onClick={() => onOpenProjectPreview(card.projectId, card.artifactPath)}
    >
      <span className="inline-preview-icon">
        <DocTabIcon size={15} />
      </span>
      <span className="inline-preview-copy">
        <span className="inline-preview-title">{card.title}</span>
        <span className="inline-preview-sub">{card.subtitle}</span>
      </span>
      <span className="inline-preview-cta">
        <BrowserPaneIcon size={13} />
        <span>Im Browser öffnen</span>
      </span>
    </button>
  );
});

const EMPTY_TASKS: TaskRecord[] = [];

function entryKeyOf(entry: StreamEntry): string {
  return entry.kind === "message" ? entry.msg.id : entry.card.id;
}

export const ChatTab = memo(function ChatTab({
  messages,
  cards,
  toolCalls = EMPTY_TOOL_CALLS,
  turnCompletions,
  streamingStore,
  streamingText = "",
  streamingThought = "",
  hydrated = true,
  projects,
  activeProject,
  tasksByProject,
  agents,
  quietStatus,
  activeModelLabel,
  providers,
  selectedTarget,
  onSelectTarget,
  contextPercent,
  contextTooltip,
  recalledMessageIds,
  gitDiff,
  turnDurationMs,
  effort,
  autonomy,
  onChangeEffort,
  onChangeAutonomy,
  attachments,
  onRemoveAttachment,
  onClearAttachments,
  draft,
  onDraftChange,
  onFocusPane,
  onSelectProject,
  onSendChat,
  onOpenNewProjectModal,
  onOpenProjectPreview,
  onOpenDiffInBrowser,
  onOpenBrowser,
  onPrefetchBots,
  onSwitchToBots,
  onOpenMemoryStudio,
  onMergeTask,
  onOpenNeedsYou,
  onCreateSchedule,
  costLabel,
}: ChatTabProps) {
  const [busy, setBusy] = useState(false);
  const [mergingTaskId, setMergingTaskId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const { viewportRef, contentRef, following, jumpToLatest } = useFollowLatest();

  const fallbackStreaming = streamingText.length > 0 || streamingThought.length > 0;
  const turnDurationLabel = formatTurnDuration(turnDurationMs);

  const teamRoster = useMemo(() => {
    const inScope = agents.filter((agent) =>
      activeProject ? agent.projectId === activeProject.id : agent.scope === "global",
    );
    return inScope
      .filter((agent) => agent.scope !== "sidekick")
      .sort((a, b) => statusRank(a) - statusRank(b) || a.name.localeCompare(b.name));
  }, [agents, activeProject]);
  const teamNeedsYou = teamRoster.filter((agent) => agent.status === "requires_action").length;

  const escalationByAgent = useMemo(() => {
    const map = new Map<string, EscalationRecord>();
    for (const esc of quietStatus.pendingEscalations ?? []) {
      if (esc.agentId && !map.has(esc.agentId)) map.set(esc.agentId, esc);
    }
    return map;
  }, [quietStatus.pendingEscalations]);

  const teamTasks = useMemo(() => {
    const scoped = activeProject
      ? (tasksByProject[activeProject.id] ?? [])
      : Object.values(tasksByProject).flat();
    const map = new Map<string, TaskRecord>();
    for (const task of scoped) {
      if (!task.assignedAgentId) continue;
      if (task.status !== "claimed" && task.status !== "in_review" && task.status !== "ready") {
        continue;
      }
      if (!map.has(task.assignedAgentId)) map.set(task.assignedAgentId, task);
    }
    return map;
  }, [tasksByProject, activeProject]);

  const turnDurationByMessageId = useMemo(() => {
    const map = new Map<string, number>();
    for (const msg of messages) {
      if (msg.role === "assistant" && typeof msg.durationMs === "number" && msg.durationMs > 0) {
        map.set(msg.id, msg.durationMs);
      }
    }
    for (const tc of turnCompletions ?? []) {
      if (tc.messageId && typeof tc.durationMs === "number" && tc.durationMs > 0) {
        map.set(tc.messageId, tc.durationMs);
      }
    }
    return map;
  }, [messages, turnCompletions]);

  const { toolCallsByMessageId, pendingTurnToolCalls } = useMemo(() => {
    const byMsg = new Map<string, MetaChatToolCall[]>();
    const pending: MetaChatToolCall[] = [];
    if (toolCalls.length === 0) {
      return { toolCallsByMessageId: byMsg, pendingTurnToolCalls: pending };
    }
    const assistants = messages
      .filter((m) => m.role === "assistant")
      .sort((a, b) => a.createdAt - b.createdAt);

    for (const tc of toolCalls) {
      const ts = tc.startedAt ?? tc.finishedAt ?? 0;
      if (assistants.length === 0) {
        pending.push(tc);
        continue;
      }
      if (ts === 0) {
        const last = assistants[assistants.length - 1];
        if (last) {
          const list = byMsg.get(last.id) ?? [];
          list.push(tc);
          byMsg.set(last.id, list);
        }
        continue;
      }
      const owner = assistants.find((a) => a.createdAt >= ts);
      if (owner) {
        const list = byMsg.get(owner.id) ?? [];
        list.push(tc);
        byMsg.set(owner.id, list);
      } else {
        pending.push(tc);
      }
    }
    return { toolCallsByMessageId: byMsg, pendingTurnToolCalls: pending };
  }, [messages, toolCalls]);

  const timeline = useMemo<StreamEntry[]>(() => {
    const combined: StreamEntry[] = [
      ...messages.map((msg) => ({ kind: "message" as const, ts: msg.createdAt, msg })),
      ...cards
        .filter(
          (card) =>
            card.kind === "delegation" ||
            card.kind === "review_merge" ||
            card.kind === "blocked" ||
            card.kind === "milestone",
        )
        .map((card) => ({ kind: "card" as const, ts: card.createdAt, card })),
    ];
    combined.sort((a, b) => a.ts - b.ts);
    return combined;
  }, [messages, cards]);

  // Virtualize transcript when entries exceed 100 while preserving stable keys and follow-latest behavior.
  const virtualized = timeline.length > VIRTUALIZE_THRESHOLD;
  const rowHeightsRef = useRef<Map<string, number>>(new Map());
  const rowNodesRef = useRef<Map<string, HTMLDivElement>>(new Map());
  const observedRowKeyRef = useRef<WeakMap<Element, string>>(new WeakMap());
  const rowObserverRef = useRef<ResizeObserver | null>(null);
  const rowHeightRafRef = useRef<number | null>(null);
  const [rowHeightsVersion, setRowHeightsVersion] = useState(0);
  const followingRef = useRef(following);
  followingRef.current = following;
  const [scrollWindow, setScrollWindow] = useState<{ top: number; height: number }>({
    top: 0,
    height: 760,
  });

  const scheduleRowHeightRefresh = useCallback(() => {
    if (typeof requestAnimationFrame === "function") {
      if (rowHeightRafRef.current !== null) return;
      rowHeightRafRef.current = requestAnimationFrame(() => {
        rowHeightRafRef.current = null;
        setRowHeightsVersion((v) => v + 1);
      });
    } else {
      setRowHeightsVersion((v) => v + 1);
    }
  }, []);

  useEffect(() => {
    if (!virtualized) {
      if (timeline.length === 0) {
        rowHeightsRef.current.clear();
      }
      return;
    }
    const ro =
      typeof ResizeObserver === "function"
        ? new ResizeObserver((entries) => {
            let changed = false;
            for (const entry of entries) {
              const key = observedRowKeyRef.current.get(entry.target);
              if (!key) continue;
              const nextHeight = Math.round(
                entry.borderBoxSize?.[0]?.blockSize ??
                  (entry.target as HTMLElement).offsetHeight ??
                  entry.contentRect.height,
              );
              if (nextHeight <= 0) continue;
              const prevHeight = rowHeightsRef.current.get(key);
              if (prevHeight === undefined || Math.abs(prevHeight - nextHeight) >= 1) {
                rowHeightsRef.current.set(key, nextHeight);
                changed = true;
              }
            }
            if (changed) {
              scheduleRowHeightRefresh();
            }
          })
        : null;
    rowObserverRef.current = ro;
    if (ro) {
      for (const node of rowNodesRef.current.values()) {
        ro.observe(node);
      }
    }
    return () => {
      ro?.disconnect();
      rowObserverRef.current = null;
      if (rowHeightRafRef.current !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(rowHeightRafRef.current);
        rowHeightRafRef.current = null;
      }
    };
  }, [virtualized, timeline.length, scheduleRowHeightRefresh]);

  useEffect(() => {
    if (!virtualized) return;
    const viewport = viewportRef.current;
    if (!viewport) return;
    let rafId: number | null = null;
    const measure = () => {
      rafId = null;
      const top = followingRef.current ? 0 : viewport.scrollTop;
      const height = viewport.clientHeight || 760;
      setScrollWindow((prev) =>
        Math.abs(prev.top - top) < 24 && Math.abs(prev.height - height) < 24 ? prev : { top, height },
      );
    };
    const onScroll = () => {
      if (typeof requestAnimationFrame === "function") {
        if (rafId === null) rafId = requestAnimationFrame(measure);
      } else {
        measure();
      }
    };
    measure();
    viewport.addEventListener("scroll", onScroll, { passive: true });
    const ro = new ResizeObserver(onScroll);
    ro.observe(viewport);
    return () => {
      if (rafId !== null && typeof cancelAnimationFrame === "function") cancelAnimationFrame(rafId);
      viewport.removeEventListener("scroll", onScroll);
      ro.disconnect();
    };
  }, [virtualized, viewportRef]);

  const measureRow = useCallback(
    (key: string, el: HTMLDivElement | null) => {
      const prevEl = rowNodesRef.current.get(key);
      if (prevEl && prevEl !== el) {
        rowObserverRef.current?.unobserve(prevEl);
        rowNodesRef.current.delete(key);
      }
      if (!el) return;
      rowNodesRef.current.set(key, el);
      observedRowKeyRef.current.set(el, key);
      rowObserverRef.current?.observe(el);
      const h = Math.round(el.getBoundingClientRect().height || el.offsetHeight);
      if (h > 0) {
        const prevHeight = rowHeightsRef.current.get(key);
        if (prevHeight === undefined || Math.abs(prevHeight - h) >= 1) {
          rowHeightsRef.current.set(key, h);
          scheduleRowHeightRefresh();
        }
      }
    },
    [scheduleRowHeightRefresh],
  );

  const virtualRange = useMemo(() => {
    // Recompute offsets whenever ResizeObserver updates measured heights.
    const _version = rowHeightsVersion;
    if (!virtualized || _version < 0) {
      return { start: 0, end: timeline.length, topSpacer: 0, bottomSpacer: 0 };
    }
    const heights = rowHeightsRef.current;
    const count = timeline.length;
    const offsets = new Float64Array(count + 1);
    let acc = 0;
    for (let i = 0; i < count; i++) {
      offsets[i] = acc;
      const entry = timeline[i];
      acc += (entry ? heights.get(entryKeyOf(entry)) : undefined) ?? ESTIMATED_ENTRY_HEIGHT;
    }
    offsets[count] = acc;

    if (following) {
      const targetHeight = Math.max(scrollWindow.height, 760) + VIRTUAL_OVERSCAN * ESTIMATED_ENTRY_HEIGHT * 2;
      const cutoff = Math.max(0, acc - targetHeight);
      let start = 0;
      while (start < count && (offsets[start] ?? 0) < cutoff) {
        start += 1;
      }
      start = Math.max(0, Math.min(start, count - 20));
      return { start, end: count, topSpacer: Math.round(offsets[start] ?? 0), bottomSpacer: 0 };
    }

    const viewTop = scrollWindow.top;
    const viewBottom = viewTop + Math.max(scrollWindow.height, 760);
    let start = 0;
    while (start < count && (offsets[start + 1] ?? 0) < viewTop) {
      start += 1;
    }
    let end = start;
    while (end < count && (offsets[end] ?? 0) < viewBottom) {
      end += 1;
    }
    start = Math.max(0, start - VIRTUAL_OVERSCAN);
    end = Math.min(count, end + VIRTUAL_OVERSCAN);
    const topSpacer = Math.round(offsets[start] ?? 0);
    const bottomSpacer = Math.round(Math.max(0, acc - (offsets[end] ?? acc)));
    return { start, end, topSpacer, bottomSpacer };
  }, [virtualized, timeline, following, scrollWindow, rowHeightsVersion]);

  const visibleEntries = useMemo(
    () => (virtualized ? timeline.slice(virtualRange.start, virtualRange.end) : timeline),
    [virtualized, timeline, virtualRange.start, virtualRange.end],
  );

  const handleSend = useCallback(
    async (text: string) => {
      if (busy) return;
      setBusy(true);
      setActionError(null);
      try {
        await onSendChat(text);
      } finally {
        setBusy(false);
      }
    },
    [busy, onSendChat],
  );

  const handleMerge = useCallback(
    async (projectId: string, taskId: string) => {
      if (mergingTaskId) return;
      setMergingTaskId(taskId);
      setActionError(null);
      try {
        await onMergeTask(projectId, taskId);
      } catch (err) {
        setActionError(err instanceof Error ? err.message : String(err));
      } finally {
        setMergingTaskId(null);
      }
    },
    [mergingTaskId, onMergeTask],
  );

  const handleSlash = useCallback(
    (command: string) => {
      if (command === "/diff") {
        onOpenDiffInBrowser(activeProject?.id);
      } else if (command === "/preview" || command === "/plan") {
        if (activeProject) onOpenProjectPreview(activeProject.id, "plans/roadmap.md");
        else onOpenBrowser();
      } else if (command === "/spawn-bot" || command === "/verify") {
        onSwitchToBots(activeProject?.id);
      }
    },
    [activeProject, onOpenBrowser, onOpenDiffInBrowser, onOpenProjectPreview, onSwitchToBots],
  );

  const handleViewDiff = useCallback(
    () => onOpenDiffInBrowser(activeProject?.id),
    [activeProject?.id, onOpenDiffInBrowser],
  );

  const activeWorkingBot = useMemo(() => {
    const working = teamRoster.find((a) => a.status === "working" || a.status === "debating");
    if (!working) return null;
    const task = teamTasks.get(working.id);
    return {
      name: working.name,
      role: resolveBotRole(working).role,
      seed: working.id,
      detail: task ? `bearbeitet ${task.title}` : working.lastSummary || "arbeitet",
    };
  }, [teamRoster, teamTasks]);

  return (
    <div
      className="chat-root"
      data-density="airy"
      onFocusCapture={() => onFocusPane?.()}
    >
      <div className="chat-layout">
        {actionError && (
          <div className="inline-error" role="alert">
            <span>{actionError}</span>
            <button type="button" className="btn xs ghost" onClick={() => setActionError(null)}>
              Schließen
            </button>
          </div>
        )}

        <div className="chat-stream-frame">
          <section
            className="chat-stream"
            ref={viewportRef}
            // biome-ignore lint/a11y/noNoninteractiveTabindex: The scrollable transcript needs a keyboard entry point.
            tabIndex={0}
            aria-label="Unterhaltung mit dem Hauptagenten"
            aria-live="polite"
            aria-relevant="additions"
          >
            <div className="chat-stream-content" ref={contentRef}>
              {timeline.length === 0 && (
                <ChatEmptyBanner
                  streamingStore={streamingStore}
                  fallbackStreaming={fallbackStreaming}
                  hydrated={hydrated}
                  teamRoster={teamRoster}
                  busy={busy}
                  activeProjectsCount={quietStatus.activeProjects}
                  runningBotsCount={quietStatus.runningBots}
                  activeProjectId={activeProject?.id}
                  onOpenNewProjectModal={onOpenNewProjectModal}
                  onSwitchToBots={onSwitchToBots}
                />
              )}

              {timeline.length > 0 && (
                <div className="bcs-time-sep">
                  <span>Heute</span>
                </div>
              )}

              {virtualized && virtualRange.topSpacer > 0 && (
                <div
                  className="chat-virtual-spacer"
                  style={{ height: virtualRange.topSpacer }}
                  aria-hidden="true"
                />
              )}

              {visibleEntries.map((entry) => {
                const key = entryKeyOf(entry);
                const content =
                  entry.kind === "message" ? (
                    <ChatMessageRow
                      msg={entry.msg}
                      recalled={Boolean(recalledMessageIds?.has(entry.msg.id))}
                      turnToolCalls={toolCallsByMessageId.get(entry.msg.id) ?? EMPTY_TOOL_CALLS}
                      turnDurationMs={turnDurationByMessageId.get(entry.msg.id) ?? null}
                      onOpenMemoryStudio={onOpenMemoryStudio}
                    />
                  ) : (
                    <ChatCardRow
                      card={entry.card}
                      projectTasks={tasksByProject[entry.card.projectId] ?? EMPTY_TASKS}
                      cardDiff={activeProject && entry.card.projectId === activeProject.id ? gitDiff : null}
                      mergingTaskId={mergingTaskId}
                      onSwitchToBots={onSwitchToBots}
                      onSelectProject={onSelectProject}
                      onOpenDiffInBrowser={onOpenDiffInBrowser}
                      onOpenProjectPreview={onOpenProjectPreview}
                      onMerge={(pid, tid) => void handleMerge(pid, tid)}
                    />
                  );

                if (virtualized) {
                  return (
                    <div key={key} ref={(el) => measureRow(key, el)}>
                      {content}
                    </div>
                  );
                }
                return (
                  <div key={key} style={{ display: "contents" }}>
                    {content}
                  </div>
                );
              })}

              {virtualized && virtualRange.bottomSpacer > 0 && (
                <div
                  className="chat-virtual-spacer"
                  style={{ height: virtualRange.bottomSpacer }}
                  aria-hidden="true"
                />
              )}

              {pendingTurnToolCalls.length > 0 && (
                <div className="chat-turn assistant msg-side-left">
                  <div className="chat-assistant-row">
                    <div className="chat-assistant-body">
                      <div className="chat-turn-meta">
                        <BotAvatar role="orchestrator" size={20} live decorative status="working" seed="main-agent" />
                        <span className="chat-speaker-name">Team Lead</span>
                      </div>
                      <ChatToolLog toolCalls={pendingTurnToolCalls} />
                    </div>
                  </div>
                </div>
              )}

              <StreamingAssistantTurn
                streamingStore={streamingStore}
                fallbackText={streamingText}
                fallbackThought={streamingThought}
              />

              <ChatThinkingRow
                busy={busy}
                streamingStore={streamingStore}
                fallbackStreaming={fallbackStreaming}
                workingAgent={activeWorkingBot}
              />

              {gitDiff &&
              gitDiff.filesChanged > 0 &&
              !visibleEntries.some(
                (entry) =>
                  entry.kind === "card" &&
                  entry.card.projectId === activeProject?.id &&
                  (entry.card.kind === "review_merge" || entry.card.kind === "delegation"),
              ) ? (
                <button
                  type="button"
                  className="chat-change-line"
                  onClick={() => onOpenDiffInBrowser(activeProject?.id)}
                  title="Diff ansehen"
                >
                  <DiffBranchIcon size={12} />
                  <span>
                    {gitDiff.filesChanged} {gitDiff.filesChanged === 1 ? "Datei" : "Dateien"} geändert
                  </span>
                  <span className="chat-card-counts">
                    <span className="chat-card-add">+{gitDiff.insertions}</span>
                    <span className="chat-card-del">−{gitDiff.deletions}</span>
                  </span>
                  {turnDurationLabel && (
                    <>
                      <span className="chat-change-sep" aria-hidden="true">
                        ·
                      </span>
                      <span className="chat-change-duration" data-turn-duration="true">
                        {turnDurationLabel}
                      </span>
                    </>
                  )}
                </button>
              ) : turnDurationLabel ? (
                <div className="chat-turn-duration-line" data-turn-duration-line="true">
                  <Clock size={12} strokeWidth={1.6} aria-hidden="true" />
                  <span className="chat-change-duration" data-turn-duration="true">
                    {turnDurationLabel}
                  </span>
                </div>
              ) : null}
            </div>
          </section>
          {!following && (
            <button className="btn xs chat-jump-latest" type="button" onClick={jumpToLatest}>
              Zum Neuesten
            </button>
          )}
        </div>

        {teamNeedsYou > 0 && (
          <section className="chat-team-bar" aria-label="Team">
            <ul className="chat-team-members">
              {teamRoster
                .filter((a) => a.status === "requires_action")
                .slice(0, 2)
                .map((agent) => {
                  const escalation = escalationByAgent.get(agent.id);
                  return (
                    <li
                      key={agent.id}
                      className="chat-team-member is-needs-you"
                      title={`${agent.name} — ${TEAM_STATUS_LABEL[agent.status]}${
                        agent.lastSummary ? ` · ${agent.lastSummary}` : ""
                      }`}
                    >
                      <span
                        className={`chat-team-dot ${teamStatusTone(agent.status)}`}
                        aria-hidden="true"
                      />
                      <span className="chat-team-member-name">{agent.name}</span>
                      <EscalationDeadlineFlag
                        expiresAt={escalation?.expiresAt}
                        kind={escalation?.kind}
                        snoozeUntil={escalation?.snoozeUntil}
                        onOpenNeedsYou={onOpenNeedsYou}
                      />
                    </li>
                  );
                })}
            </ul>
            <button
              type="button"
              className="chat-team-open"
              onPointerEnter={onPrefetchBots}
              onFocus={onPrefetchBots}
              onClick={() => onSwitchToBots(activeProject?.id)}
            >
              <span>Team öffnen</span>
              <ArrowUpRight size={12} strokeWidth={1.7} />
            </button>
          </section>
        )}

        <div className="chat-composer-shell">
          <PrecisionComposer
            mode="chat"
            placeholder="Nachricht an das Team"
            busy={busy}
            activeProject={activeProject}
            projects={projects}
            onSelectProject={onSelectProject}
            activeModelLabel={activeModelLabel}
            providers={providers}
            selectedTarget={selectedTarget}
            onSelectTarget={onSelectTarget}
            contextPercent={contextPercent}
            contextTooltip={contextTooltip}
            gitDiff={gitDiff}
            onViewDiff={handleViewDiff}
            onOpenBrowser={onOpenBrowser}
            effort={effort}
            onChangeEffort={onChangeEffort}
            autonomy={autonomy}
            onChangeAutonomy={onChangeAutonomy}
            attachments={attachments}
            onRemoveAttachment={onRemoveAttachment}
            onClearAttachments={onClearAttachments}
            draft={draft}
            onDraftChange={onDraftChange}
            onCreateSchedule={onCreateSchedule}
            costLabel={costLabel}
            onSubmit={handleSend}
            onSlashAction={handleSlash}
          />
        </div>
      </div>
    </div>
  );
});
