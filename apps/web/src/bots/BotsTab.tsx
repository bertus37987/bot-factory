import type {
  AgentRecord,
  ArtifactEntry,
  BotProfileRecord,
  BudgetSummaryProjection,
  CheckpointRecord,
  CrewRecord,
  CrossTeamAuditRecord,
  DebateMessageRecord,
  DebateRecord,
  EscalationRecord,
  ExplicitRouteOverride,
  GitDiffResponse,
  HtirSpanRecord,
  McpServerConfigRecord,
  MergeQueueEntry,
  ProjectEngagementRecord,
  ProjectRecord,
  ProviderInstanceConfig,
  SelfModKind,
  SelfModProposalRecord,
  SkillRecord,
  TaskRecord,
  TeamChatMessageRecord,
  TeamGoalRecord,
  TimelineItem,
  VerificationReportRecord,
} from "@bot-factory/shared";
import {
  AlertCircle,
  ArrowLeft,
  AtSign,
  OctagonX,
  Pause,
  Plus,
  RotateCw,
  X,
} from "lucide-react";
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type JSX } from "react";
import { createPortal } from "react-dom";
import type {
  CreateBotProfileInput,
  MergeFailureNotice,
  ProviderSummary,
  RpcCommandInput,
  StreamingStore,
  TraceSummary,
  UpdateBotProfileInput,
} from "../client/useBotFactory";
import {
  PrecisionComposer,
  type AutonomyLevel,
  type ComposerAttachment,
  type ModelTargetSelection,
} from "../components/PrecisionComposer";
import type { ReasoningEffort } from "../components/ReasoningEffortSlider";
import { BotChatStream, resolveSingleMentionTarget } from "./BotChatStream";
import { EngagementSwitcher } from "./EngagementSwitcher";
import { TeamsView } from "./TeamsView";
import type { TodoCreateInput } from "./TodoBoardView";
import "./BotsInbox.css";

const CheckpointsMergePanel = lazy(() =>
  import("../studio/CheckpointsMergePanel").then((module) => ({ default: module.CheckpointsMergePanel })),
);
const CrossTeamAuditPanel = lazy(() =>
  import("./CrossTeamAuditPanel").then((module) => ({ default: module.CrossTeamAuditPanel })),
);
const RosterCrewsView = lazy(() =>
  import("./RosterCrewsView").then((module) => ({ default: module.RosterCrewsView })),
);
const TodoBoardView = lazy(() =>
  import("./TodoBoardView").then((module) => ({ default: module.TodoBoardView })),
);
const TraceInspectorView = lazy(() =>
  import("./TraceInspectorView").then((module) => ({ default: module.TraceInspectorView })),
);
const SelfModPanel = lazy(() =>
  import("../phase3/Phase3Panels").then((module) => ({ default: module.SelfModPanel })),
);

export type BotsSubView =
  | "chat_group"
  | "chat_single"
  | "board"
  | "checkpoints"
  | "selfmod"
  | "roster"
  | "teams"
  | "traces";

export interface BotsTabProps {
  isVisible: boolean;
  projects: ProjectRecord[];
  activeProject: ProjectRecord | null;
  agents: AgentRecord[];
  metaAgentId?: string | null;
  providers: ProviderSummary[];
  tasks: TaskRecord[];
  goals: TeamGoalRecord[];
  profiles?: BotProfileRecord[];
  crews?: CrewRecord[];
  engagements?: ProjectEngagementRecord[];
  activeEngagementId?: string | null;
  onSelectEngagement?: (engagementId: string | null) => void;
  crossTeamAudits?: CrossTeamAuditRecord[];
  traces?: TraceSummary[];
  skillsCatalog?: SkillRecord[];
  timelinesByAgent: Record<string, TimelineItem[]>;
  escalations?: EscalationRecord[];
  streamingStore?: StreamingStore;
  streamingBotTextByAgent?: Record<string, string>;
  streamingBotThoughtByAgent?: Record<string, string>;
  artifacts: ArtifactEntry[];
  debates: DebateRecord[];
  debateMessagesByDebate: Record<string, DebateMessageRecord[]>;
  verifications: VerificationReportRecord[];
  checkpoints: CheckpointRecord[];
  lastMergeFailure?: MergeFailureNotice | null;
  onClearMergeFailure?: () => void;
  gitDiff: GitDiffResponse | null;
  activeSubView: BotsSubView;
  conversationKey: string;
  activeAgentId: string | null;
  selfModProposals: SelfModProposalRecord[];
  draft?: string;
  onDraftChange?: (text: string) => void;
  attachments?: ComposerAttachment[];
  onRemoveAttachment?: (id: string) => void;
  onClearAttachments?: (sent: ComposerAttachment[]) => void;
  headerControlsSlot?: HTMLElement | null;
  costSummary?: BudgetSummaryProjection | null;
  monogramMode?: boolean;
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
  onInspectBot?: (agent: AgentRecord) => void;
  onInspectProfile?: (profile: BotProfileRecord, linkedAgent?: AgentRecord | null) => void;
  onFocusPane?: () => void;
  onSelectSubView: (view: BotsSubView, agentId?: string | null) => void;
  drawerOpen?: boolean;
  onToggleDrawer?: () => void;
  onOpenProjectModal: () => void;
  onOpenBotSpawnModal: () => void;
  onOpenBrowserItem: (
    projectId: string,
    kind: "doc" | "image" | "model_3d" | "code" | "diff",
    target: string,
    label?: string,
    agentId?: string | null,
  ) => void;
  onSendCommand: <T = unknown>(cmd: RpcCommandInput) => Promise<T>;
  onFetchCheckpoints: (projectId: string, agentId?: string) => Promise<CheckpointRecord[]>;
  onRefreshRoster?: () => Promise<void>;
  onFetchTraces?: (opts?: { projectId?: string; profileId?: string; limit?: number }) => Promise<TraceSummary[]>;
  onFetchTraceSpans?: (traceId: string) => Promise<HtirSpanRecord[]>;
  onNotifyError: (msg: string) => void;
  // Wave 6 wired data & actions (for Wave 7B UI integration)
  teamChatMessages?: TeamChatMessageRecord[];
  teamChatMessagesByEngagement?: Record<string, TeamChatMessageRecord[]>;
  mergeQueue?: MergeQueueEntry[];
  providerInstances?: ProviderInstanceConfig[];
  mcpServers?: McpServerConfigRecord[];
  onLoadTeamChatHistory?: (projectId: string, engagementId: string, limit?: number) => Promise<TeamChatMessageRecord[]>;
  onSendTeamChatMessage?: (
    projectId: string,
    engagementId: string,
    content: string,
    opts?: { reasoningEffort?: ReasoningEffort; autonomyLevel?: AutonomyLevel },
  ) => Promise<unknown>;
  onSendPmMessage?: (params: {
    projectId: string;
    fromAgentId: string;
    toEngagementId?: string;
    toAgentId?: string;
    subject?: string;
    message: string;
    triggerTurn?: boolean;
  }) => Promise<unknown>;
  onOpenDebate?: (params: {
    projectId: string;
    engagementId?: string;
    topic: string;
    reason: string;
    participantAgentIds: string[];
    taskId?: string;
    maxRounds?: number;
  }) => Promise<unknown>;
  onEnqueueMerge?: (
    projectId: string,
    taskId: string,
    opts?: { strategy?: "squash" | "merge_commit"; commitMessage?: string },
  ) => Promise<unknown>;
  onCancelTask?: (projectId: string, taskId: string, reason?: string) => Promise<unknown>;
  onDispatchTask?: (params: {
    projectId: string;
    taskId: string;
    agentId?: string;
    autonomous?: boolean;
    explicitOverride?: ExplicitRouteOverride;
  }) => Promise<unknown>;
  onDecideEscalation?: (escalationId: string, decision: string, customReply?: string) => Promise<unknown>;
  onSnoozeEscalation?: (escalationId: string, snoozeUntil: number) => Promise<unknown>;
  onCreateBotProfile?: (input: CreateBotProfileInput) => Promise<{ profile: BotProfileRecord }>;
  onUpdateBotProfile?: (input: UpdateBotProfileInput) => Promise<{ profile: BotProfileRecord }>;
  onBindMcpServerToBot?: (profileId: string, serverId: string, bound: boolean) => Promise<unknown>;
}

export function BotsTab(props: BotsTabProps): JSX.Element {
  const {
    isVisible,
    projects,
    activeProject,
    agents,
    metaAgentId,
    providers,
    tasks,
    goals,
    profiles = [],
    crews = [],
    engagements = [],
    activeEngagementId = null,
    onSelectEngagement,
    crossTeamAudits = [],
    traces = [],
    skillsCatalog = [],
    timelinesByAgent,
    escalations = [],
    streamingStore,
    streamingBotTextByAgent,
    streamingBotThoughtByAgent,
    artifacts,
    debates,
    debateMessagesByDebate,
    verifications,
    checkpoints,
    lastMergeFailure,
    onClearMergeFailure,
    gitDiff,
    activeSubView,
    conversationKey,
    activeAgentId,
    selfModProposals,
    draft: controlledDraft,
    onDraftChange: onControlledDraftChange,
    attachments,
    onRemoveAttachment,
    onClearAttachments,
    headerControlsSlot,
    costSummary: _costSummary,
    monogramMode: _monogramMode = false,
    hasPendingEscalations,
    pendingEscalationsCount,
    onOpenNeedsYou,
    onCreateSchedule,
    costLabel,
    onInspectBot: _onInspectBot,
    onInspectProfile,
    onFocusPane,
    onSelectSubView,
    drawerOpen,
    onToggleDrawer,
    onOpenProjectModal,
    onOpenBotSpawnModal,
    onOpenBrowserItem,
    onSendCommand,
    onFetchCheckpoints,
    onRefreshRoster,
    onFetchTraces,
    onFetchTraceSpans,
    onNotifyError,
    teamChatMessages = [],
    teamChatMessagesByEngagement = {},
    mergeQueue = [],
    providerInstances = [],
    mcpServers = [],
    onLoadTeamChatHistory,
    onSendTeamChatMessage,
    onDispatchTask,
    onDecideEscalation,
    onSnoozeEscalation,
    onUpdateBotProfile,
    onBindMcpServerToBot,
  } = props;

  const [auditPanelOpen, setAuditPanelOpen] = useState(false);

  const [effort, setEffort] = useState<ReasoningEffort>("high");
  const [autonomy, setAutonomy] = useState<AutonomyLevel>("medium");
  const [selectedTarget, setSelectedTarget] = useState<ModelTargetSelection | null>(null);
  const [localDrafts, setLocalDrafts] = useState<Record<string, string>>({});
  const [mentions, setMentions] = useState<Record<string, string | null>>({});
  const [sendingByConversation, setSendingByConversation] = useState<Record<string, boolean>>({});
  const mentionPrefix = mentions[conversationKey] ?? null;
  const setMentionPrefix = (name: string | null) =>
    setMentions((prev) => ({ ...prev, [conversationKey]: name }));
  const currentDraft = controlledDraft ?? localDrafts[conversationKey] ?? "";
  const handleDraftChange = (text: string) => {
    if (onControlledDraftChange) {
      onControlledDraftChange(text);
    } else {
      setLocalDrafts((prev) => ({ ...prev, [conversationKey]: text }));
    }
  };
  const chatOpen = activeSubView === "chat_group" || activeSubView === "chat_single";
  const [controlTargetId, setControlTargetId] = useState<string | null>(null);

  const [uiError, setUiError] = useState<string | null>(null);
  const [busyActions, setBusyActions] = useState<ReadonlySet<string>>(new Set());
  const busyActionsRef = useRef<Set<string>>(new Set());
  const [stopConfirmAgentId, setStopConfirmAgentId] = useState<string | null>(null);
  const stopConfirmTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const allProjectAgents = useMemo(
    () => (activeProject ? agents.filter((a) => a.projectId === activeProject.id) : []),
    [agents, activeProject],
  );

  const effectiveEngagementId = useMemo(
    () =>
      activeEngagementId ??
      engagements.find((e) => e.status === "active")?.id ??
      engagements[0]?.id ??
      null,
    [activeEngagementId, engagements],
  );

  const activeEngagement = useMemo(
    () => (effectiveEngagementId ? engagements.find((e) => e.id === effectiveEngagementId) ?? null : null),
    [engagements, effectiveEngagementId],
  );

  const resolvedTeamChatMessages = useMemo(
    () =>
      (effectiveEngagementId ? teamChatMessagesByEngagement[effectiveEngagementId] : undefined) ??
      teamChatMessages,
    [effectiveEngagementId, teamChatMessagesByEngagement, teamChatMessages],
  );

  const projectAgents = useMemo(() => {
    if (!effectiveEngagementId) return allProjectAgents;
    const scoped = allProjectAgents.filter(
      (a) => a.engagementId === effectiveEngagementId || (activeEngagement?.leadAgentId && a.id === activeEngagement.leadAgentId),
    );
    return scoped.length > 0 ? scoped : allProjectAgents;
  }, [allProjectAgents, effectiveEngagementId, activeEngagement]);

  const scopedTasks = useMemo(
    () => (effectiveEngagementId ? tasks.filter((t) => t.engagementId === effectiveEngagementId) : tasks),
    [tasks, effectiveEngagementId],
  );

  const scopedGoals = useMemo(() => {
    if (!effectiveEngagementId) return goals;
    const matched = goals.filter((g) => g.engagementId === effectiveEngagementId);
    return matched.length > 0 ? matched : goals;
  }, [goals, effectiveEngagementId]);

  const teamLead = useMemo(
    () => projectAgents.find((a) => a.scope === "project") ?? null,
    [projectAgents],
  );

  const activeAgent = useMemo(
    () =>
      (activeAgentId ? projectAgents.find((a) => a.id === activeAgentId) : null) ??
      teamLead ??
      projectAgents[0] ??
      null,
    [projectAgents, activeAgentId, teamLead],
  );

  const controlTargetAgent = useMemo(() => {
    if (activeSubView === "chat_single") return activeAgent;
    if (controlTargetId) {
      const found = projectAgents.find((a) => a.id === controlTargetId);
      if (found) return found;
    }
    return (
      projectAgents.find((a) => a.status === "working" || a.status === "debating" || a.status === "requires_action") ??
      teamLead ??
      projectAgents[0] ??
      null
    );
  }, [activeSubView, activeAgent, controlTargetId, projectAgents, teamLead]);

  const activeProjectId = activeProject?.id ?? null;

  useEffect(() => {
    void activeProjectId;
    setSelectedTarget(null);
    setUiError(null);
    setControlTargetId(null);
  }, [activeProjectId]);

  // Gate checkpoints fetch strictly on visibility and active project
  useEffect(() => {
    if (!isVisible || !activeProjectId) return;
    if (activeSubView !== "checkpoints") return;
    void onFetchCheckpoints(activeProjectId).catch((err) => {
      const msg = err instanceof Error ? err.message : String(err);
      setUiError(msg);
      onNotifyError(msg);
    });
  }, [isVisible, activeProjectId, activeSubView, onFetchCheckpoints, onNotifyError]);

  // Hydrate scoped team group chat messages when viewing chat_group or switching engagements
  useEffect(() => {
    if (!isVisible || !activeProjectId || !effectiveEngagementId || !onLoadTeamChatHistory) return;
    if (activeSubView !== "chat_group") return;
    void onLoadTeamChatHistory(activeProjectId, effectiveEngagementId, 100).catch(() => {});
  }, [isVisible, activeProjectId, effectiveEngagementId, activeSubView, onLoadTeamChatHistory]);

  const setActionBusy = useCallback((key: string, busy: boolean) => {
    if (busy) busyActionsRef.current.add(key);
    else busyActionsRef.current.delete(key);
    setBusyActions(new Set(busyActionsRef.current));
  }, []);

  const runSafe = useCallback(
    async (key: string, fn: () => Promise<void>) => {
      if (busyActionsRef.current.has(key)) return;
      setActionBusy(key, true);
      setUiError(null);
      try {
        await fn();
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        setUiError(msg);
        onNotifyError(msg);
        throw err;
      } finally {
        setActionBusy(key, false);
      }
    },
    [onNotifyError, setActionBusy],
  );

  const isActionBusy = useCallback((key: string) => busyActions.has(key), [busyActions]);
  const boardBusy = useMemo(
    () => [...busyActions].some((key) => key.startsWith("board:")),
    [busyActions],
  );

  const clearStopConfirm = useCallback(() => {
    if (stopConfirmTimerRef.current) clearTimeout(stopConfirmTimerRef.current);
    stopConfirmTimerRef.current = null;
    setStopConfirmAgentId(null);
  }, []);

  const armStopConfirm = useCallback(
    (agentId: string) => {
      if (stopConfirmTimerRef.current) clearTimeout(stopConfirmTimerRef.current);
      setStopConfirmAgentId(agentId);
      stopConfirmTimerRef.current = setTimeout(() => {
        stopConfirmTimerRef.current = null;
        setStopConfirmAgentId(null);
      }, 5000);
    },
    [],
  );

  useEffect(() => {
    return () => {
      if (stopConfirmTimerRef.current) clearTimeout(stopConfirmTimerRef.current);
    };
  }, []);

  const mergedTimeline = useMemo(() => {
    if (activeSubView === "chat_group") {
      const all: TimelineItem[] = [];
      for (const a of projectAgents) {
        const items = timelinesByAgent[a.id] ?? [];
        all.push(...items);
      }
      return all.sort((a, b) => a.createdAt - b.createdAt || a.seq - b.seq);
    }
    return activeAgent ? timelinesByAgent[activeAgent.id] ?? [] : [];
  }, [activeSubView, activeAgent, projectAgents, timelinesByAgent]);

  const activeModelLabel = useMemo(() => {
    if (selectedTarget) return `${selectedTarget.provider}/${selectedTarget.model}`;
    const override = activeProject?.routingOverrides?.project_manager;
    if (override) return `${override.provider}/${override.model}`;
    return teamLead ? `${teamLead.provider}/${teamLead.model}` : "No Team Lead";
  }, [selectedTarget, teamLead, activeProject]);

  const handleSelectComposerTarget = async (target: ModelTargetSelection) => {
    setSelectedTarget(target);
    if (!activeProject) return;
    await runSafe("composer:model", async () => {
      await onSendCommand({
        type: "routing.set_override",
        projectId: activeProject.id,
        intent: "project_manager",
        target,
      });
      if (teamLead) {
        await onSendCommand({
          type: "bot.update_model",
          agentId: teamLead.id,
          provider: target.provider,
          model: target.model,
        });
      }
    });
  };

  const handleBotControl = async (agent: AgentRecord, action: "bot.pause" | "bot.resume" | "bot.stop") => {
    await runSafe(`bot:${agent.id}:${action}`, async () => {
      await onSendCommand({ type: action, agentId: agent.id });
    });
  };

  const handleCreateTodoTask = async (input: TodoCreateInput) => {
    if (!activeProject) return;
    await runSafe("board:create", async () => {
      const created = await onSendCommand<{ task?: TaskRecord }>({
        type: "task.create",
        projectId: activeProject.id,
        title: input.title,
        specMd: input.specMd,
        priority: input.priority,
        ...(input.dependsOn.length > 0 ? { dependsOn: input.dependsOn } : {}),
        ...(input.engagementId
          ? { engagementId: input.engagementId }
          : activeEngagementId
            ? { engagementId: activeEngagementId }
            : {}),
      });
      if (input.assignedAgentId && created?.task?.id) {
        await onSendCommand({
          type: "task.dispatch",
          projectId: activeProject.id,
          taskId: created.task.id,
          agentId: input.assignedAgentId,
        });
      }
    });
  };

  const handleSlash = (command: string) => {
    if (!activeProject) return;
    if (command === "/diff") {
      openDiff();
    } else if (command === "/preview" || command === "/plan") {
      const doc = artifacts.find((a) => a.kind === "doc") ?? artifacts[0];
      if (doc) {
        const kind = doc.kind === "image" ? "image" : doc.kind === "model_3d" ? "model_3d" : "doc";
        onOpenBrowserItem(activeProject.id, kind, doc.relativePath, doc.name);
      } else {
        openDiff();
      }
    } else if (command === "/spawn-bot") {
      onOpenBotSpawnModal();
    } else if (command === "/verify") {
      const target = tasks.find((t) => t.status === "in_review" || t.status === "blocked");
      if (target) {
        void runSafe(`board:verify:${target.id}`, () =>
          onSendCommand({ type: "task.verify", projectId: activeProject.id, taskId: target.id }),
        ).catch(() => {});
      } else {
        onSelectSubView("board");
      }
    }
  };

  const composerDiffAgentId = activeSubView === "chat_single" ? activeAgent?.id ?? null : null;
  const openDiff = (agentId?: string | null) => {
    if (!activeProject) return;
    const diffAgentId = agentId === undefined ? composerDiffAgentId : agentId;
    onOpenBrowserItem(activeProject.id, "diff", "diff://HEAD", "Git Diff", diffAgentId);
  };

  const openFirstArtifactOrDiff = () => {
    if (!activeProject) return;
    const doc = artifacts.find((a) => a.kind === "doc") ?? artifacts[0];
    if (doc) {
      const kind = doc.kind === "image" ? "image" : doc.kind === "model_3d" ? "model_3d" : "doc";
      onOpenBrowserItem(activeProject.id, kind, doc.relativePath, doc.name);
      return;
    }
    openDiff();
  };

  const renderBotHeaderControls = () => {
    if (
      !headerControlsSlot ||
      !activeProject ||
      (activeSubView !== "chat_group" && activeSubView !== "chat_single" && activeSubView !== "roster")
    ) {
      return null;
    }
    const target = controlTargetAgent;
    return createPortal(
      <div
        className="bots-header-controls-inner"
        role="toolbar"
        aria-label="Bot controls"
        onBlurCapture={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) clearStopConfirm();
        }}
        onKeyDown={(e) => {
          if (e.key === "Escape") clearStopConfirm();
        }}
      >
        {activeSubView === "chat_single" && (
          <button
            type="button"
            className="btn xs ghost"
            onClick={() => onSelectSubView("chat_group", null)}
            title="Zurück zum Team-Chat"
          >
            <ArrowLeft size={11} strokeWidth={1.6} />
            <span>Gruppe</span>
          </button>
        )}
        {target && (
          <>
            {activeSubView === "chat_group" ? (
              <label className="bots-header-target">
                <span>Bot</span>
                <select
                  className="todo-board-select bots-header-select"
                  aria-label="Ziel-Bot steuern"
                  value={target.id}
                  onChange={(e) => {
                    setControlTargetId(e.target.value);
                    clearStopConfirm();
                  }}
                >
                  {projectAgents.map((bot) => (
                    <option key={bot.id} value={bot.id}>
                      {bot.name} ({bot.status.replaceAll("_", " ")})
                    </option>
                  ))}
                </select>
              </label>
            ) : (
              <span className="bots-header-target-name" title={`Steuerungsziel: ${target.name}`}>
                {target.name}
              </span>
            )}
            {(target.status === "paused" ||
              target.status === "stopped" ||
              target.status === "error" ||
              target.status === "requires_action") && (
              <button
                type="button"
                className="btn xs"
                disabled={isActionBusy(`bot:${target.id}:bot.resume`)}
                onClick={() => void handleBotControl(target, "bot.resume").catch(() => {})}
                title={`${target.name} fortsetzen`}
              >
                <RotateCw size={11} strokeWidth={1.6} />
                <span>{isActionBusy(`bot:${target.id}:bot.resume`) ? "Läuft…" : "Fortsetzen"}</span>
              </button>
            )}
            <button
              type="button"
              className="btn xs"
              disabled={
                isActionBusy(`bot:${target.id}:bot.pause`) ||
                target.status === "paused" ||
                target.status === "stopped"
              }
              onClick={() => void handleBotControl(target, "bot.pause").catch(() => {})}
              title={`${target.name} pausieren`}
            >
              <Pause size={11} strokeWidth={1.6} />
              <span>{isActionBusy(`bot:${target.id}:bot.pause`) ? "Pausiert…" : "Pausieren"}</span>
            </button>
            {stopConfirmAgentId === target.id ? (
              <span className="bots-stop-confirm">
                <button
                  type="button"
                  className="btn xs danger"
                  disabled={isActionBusy(`bot:${target.id}:bot.stop`)}
                  onClick={() => {
                    clearStopConfirm();
                    void handleBotControl(target, "bot.stop").catch(() => {});
                  }}
                >
                  <OctagonX size={11} strokeWidth={1.6} />
                  <span>{isActionBusy(`bot:${target.id}:bot.stop`) ? "Stoppt…" : "Stopp bestätigen"}</span>
                </button>
                <button type="button" className="btn xs ghost" onClick={clearStopConfirm}>
                  Abbrechen
                </button>
              </span>
            ) : (
              <button
                type="button"
                className="btn xs danger"
                disabled={target.status === "stopped"}
                onClick={() => armStopConfirm(target.id)}
                title={`${target.name} stoppen`}
              >
                <OctagonX size={11} strokeWidth={1.6} />
                <span>Stopp</span>
              </button>
            )}
          </>
        )}
        <button
          type="button"
          className="btn xs bots-header-spawn"
          onClick={onOpenBotSpawnModal}
          title="Neuen Bot im Projekt starten"
        >
          <Plus size={11} strokeWidth={1.6} />
          <span>Bot</span>
        </button>
      </div>,
      headerControlsSlot,
    );
  };

  return (
    <div
      className="bots-center-shell"
      data-density="compact"
      onFocusCapture={() => onFocusPane?.()}
    >
      {renderBotHeaderControls()}

      <div className={`bots-center-scroll ${chatOpen ? "chat-mode" : ""}`.trim()}>
        {uiError && (
          <div style={{ padding: "10px 18px 0" }}>
            <div className="inline-error">
              <span style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                <AlertCircle size={13} strokeWidth={1.6} />
                <span>{uiError}</span>
              </span>
              <button type="button" className="btn xs ghost" onClick={() => setUiError(null)}>
                Schließen
              </button>
            </div>
          </div>
        )}

        {activeProject &&
          activeSubView !== "roster" &&
          activeSubView !== "traces" &&
          activeSubView !== "selfmod" &&
          (engagements.filter((e) => e.status === "active").length >= 2 || auditPanelOpen) && (
            <div style={{ padding: "12px 18px 0" }}>
              <Suspense fallback={null}>
                <CrossTeamAuditPanel
                  project={activeProject}
                  engagements={engagements}
                  audits={crossTeamAudits}
                  onSendCommand={onSendCommand}
                  onNotifyError={onNotifyError}
                  onClose={
                    engagements.filter((e) => e.status === "active").length < 2
                      ? () => setAuditPanelOpen(false)
                      : undefined
                  }
                />
              </Suspense>
            </div>
          )}

        {!activeProject &&
          activeSubView !== "selfmod" &&
          activeSubView !== "roster" &&
          activeSubView !== "traces" && (
          <div className="bots-empty-state">
            <div className="bots-empty-title">Kein aktives Team</div>
            <p className="bots-empty-sub">
              Erstelle ein Projekt oder verknüpfe ein lokales Git-Repository — Bot-Factory startet einen Team-Lead, isolierte Worktrees und eine Live-Vorschau.
            </p>
            <button type="button" className="btn primary" onClick={onOpenProjectModal}>
              <Plus size={14} strokeWidth={1.6} />
              <span>Neues Projekt anlegen</span>
            </button>
          </div>
        )}

        {activeProject && activeSubView === "teams" && (
          <TeamsView
            project={activeProject}
            agents={projectAgents}
            allProjectAgents={allProjectAgents}
            engagements={engagements}
            activeEngagementId={effectiveEngagementId}
            onSelectEngagement={onSelectEngagement}
            mergeQueue={mergeQueue}
            onOpenMergeQueue={() => onSelectSubView("checkpoints")}
            tasks={scopedTasks}
            timelinesByAgent={timelinesByAgent}
            escalations={escalations}
            drawerOpen={drawerOpen}
            onToggleDrawer={onToggleDrawer}
            onSelectBot={(agentId) => onSelectSubView("chat_single", agentId)}
            onOpenTeamChat={() => onSelectSubView("chat_group", null)}
            onOpenBoard={() => onSelectSubView("board")}
            onPauseAll={async () => {
              const targets = projectAgents.filter(
                (a) => a.status !== "paused" && a.status !== "stopped",
              );
              await Promise.allSettled(
                targets.map((a) => onSendCommand({ type: "bot.pause", agentId: a.id })),
              );
            }}
            onResumeAll={async () => {
              const targets = projectAgents.filter((a) => a.status === "paused");
              await Promise.allSettled(
                targets.map((a) => onSendCommand({ type: "bot.resume", agentId: a.id })),
              );
            }}
            onRespondEscalation={async (escalationId, decision) => {
              await runSafe(`escalation:${escalationId}`, async () => {
                await onSendCommand({ type: "escalation.respond", escalationId, decision });
              }).catch(() => {});
            }}
            onDecideEscalation={
              onDecideEscalation
                ? async (escalationId, decision, customReply) => {
                    await runSafe(`escalation:decide:${escalationId}`, async () => {
                      await onDecideEscalation(escalationId, decision, customReply);
                    }).catch(() => {});
                  }
                : undefined
            }
            onSnoozeEscalation={
              onSnoozeEscalation
                ? async (escalationId, snoozeUntil) => {
                    await runSafe(`escalation:snooze:${escalationId}`, async () => {
                      await onSnoozeEscalation(escalationId, snoozeUntil);
                    }).catch(() => {});
                  }
                : undefined
            }
          />
        )}

        {activeProject && (activeSubView === "chat_single" || activeSubView === "chat_group") && (
          <>
            {activeSubView === "chat_group" && (
              <div style={{ padding: "10px 18px 0" }}>
                <EngagementSwitcher
                  engagements={engagements}
                  agents={allProjectAgents}
                  activeEngagementId={effectiveEngagementId}
                  onSelectEngagement={onSelectEngagement}
                  ariaLabel="Team-Chat wechseln"
                />
              </div>
            )}
            <BotChatStream
              key={`${conversationKey}:${effectiveEngagementId ?? "all"}`}
              mode={activeSubView === "chat_group" ? "group" : "single"}
              project={activeProject}
              activeAgent={activeAgent}
              metaAgentId={metaAgentId}
              agents={projectAgents}
              allProjectAgents={allProjectAgents}
              timeline={mergedTimeline}
              teamChatMessages={resolvedTeamChatMessages}
              streamingStore={streamingStore}
            streamingBotTextByAgent={streamingBotTextByAgent}
            streamingBotThoughtByAgent={streamingBotThoughtByAgent}
            tasks={scopedTasks}
            debates={debates}
            debateMessages={debateMessagesByDebate}
            verifications={verifications}
            artifacts={artifacts}
            onOpenArtifactInBrowser={(art) => {
              const kind = art.kind === "image" ? "image" : art.kind === "model_3d" ? "model_3d" : "doc";
              onOpenBrowserItem(activeProject.id, kind, art.relativePath, art.name);
            }}
            onOpenDiffInBrowser={(agentId) => openDiff(agentId)}
            onVerifyTask={(taskId) =>
              runSafe(`board:verify:${taskId}`, () => onSendCommand({ type: "task.verify", projectId: activeProject.id, taskId }))
            }
            onDispatchTask={(taskId) =>
              runSafe(`board:dispatch:${taskId}`, () => onSendCommand({ type: "task.dispatch", projectId: activeProject.id, taskId }))
            }
            onMergeTask={(taskId) =>
              runSafe(`board:merge:${taskId}`, () =>
                onSendCommand({
                  type: "task.merge",
                  projectId: activeProject.id,
                  taskId,
                  strategy: "squash",
                }),
              )
            }
            onSelectBot={(agentId) => onSelectSubView("chat_single", agentId)}
            onInsertMention={(botName) => setMentionPrefix(botName)}
            onOpenGroupRoom={() => onSelectSubView("chat_group")}
          />
          </>
        )}

        {activeProject && activeSubView === "board" && (
          <Suspense fallback={null}>
            <TodoBoardView
              project={activeProject}
              tasks={tasks}
              agents={allProjectAgents}
              goals={scopedGoals}
              verifications={verifications}
              activeEngagementId={effectiveEngagementId}
              activeEngagement={activeEngagement}
              providerInstances={providerInstances}
              busyAction={boardBusy}
              onCreateTask={handleCreateTodoTask}
              onDispatchTask={(taskId, agentId, explicitOverride) =>
                runSafe(`board:dispatch:${taskId}`, () =>
                  onDispatchTask
                    ? onDispatchTask({
                        projectId: activeProject.id,
                        taskId,
                        ...(agentId ? { agentId } : {}),
                        ...(explicitOverride ? { explicitOverride } : {}),
                      }).then(() => {})
                    : onSendCommand({
                        type: "task.dispatch",
                        projectId: activeProject.id,
                        taskId,
                        ...(agentId ? { agentId } : {}),
                        ...(explicitOverride ? { explicitOverride } : {}),
                      }),
                )
              }
              onVerifyTask={(taskId) =>
                runSafe(`board:verify:${taskId}`, () =>
                  onSendCommand({
                    type: "task.verify",
                    projectId: activeProject.id,
                    taskId,
                  }),
                )
              }
              onMergeTask={(taskId) =>
                runSafe(`board:merge:${taskId}`, () =>
                  onSendCommand({
                    type: "task.merge",
                    projectId: activeProject.id,
                    taskId,
                    strategy: "squash",
                  }),
                )
              }
              onTriageTask={(taskId, decision, assignAgentId, triageNote) =>
                runSafe(`board:triage:${taskId}`, () =>
                  onSendCommand({
                    type: "task.triage_request",
                    projectId: activeProject.id,
                    taskId,
                    decision,
                    ...(assignAgentId ? { assignAgentId } : {}),
                    ...(triageNote ? { triageNote } : {}),
                  }),
                )
              }
              onSelectBot={(agentId) => onSelectSubView("chat_single", agentId)}
              onOpenBrowserItem={onOpenBrowserItem}
            />
          </Suspense>
        )}

        {activeSubView === "roster" && (
          <div className="bots-workbench-pad">
            <Suspense fallback={null}>
              <RosterCrewsView
                profiles={profiles}
                crews={crews}
                agents={agents}
                providers={providers}
                providerInstances={providerInstances}
                mcpServers={mcpServers}
                activeProject={activeProject}
                skillsCatalog={skillsCatalog}
                onSendCommand={onSendCommand}
                onRefresh={onRefreshRoster}
                onUpdateBotProfile={onUpdateBotProfile}
                onBindMcpServerToBot={onBindMcpServerToBot}
                onInspectProfile={onInspectProfile}
                onEngagementAssigned={(eng) => {
                  onSelectEngagement?.(eng.id);
                  onSelectSubView("chat_group", eng.leadAgentId ?? null);
                }}
                onNotifyError={onNotifyError}
              />
            </Suspense>
          </div>
        )}

        {activeSubView === "traces" && (
          <div className="bots-workbench-pad">
            <Suspense fallback={null}>
              <TraceInspectorView
                projects={projects}
                profiles={profiles}
                agents={agents}
                activeProjectId={activeProject?.id ?? null}
                initialTraces={traces}
                onFetchTraces={onFetchTraces ?? (async () => traces)}
                onFetchTraceSpans={onFetchTraceSpans ?? (async () => [])}
                onNotifyError={onNotifyError}
              />
            </Suspense>
          </div>
        )}

        {activeSubView === "checkpoints" && (
          <div className="bots-workbench-pad">
            <Suspense fallback={null}>
              <CheckpointsMergePanel
                project={activeProject}
                agents={projectAgents}
                tasks={tasks}
                checkpoints={checkpoints}
                verifications={verifications}
                lastMergeFailure={lastMergeFailure}
                onClearMergeFailure={onClearMergeFailure}
                onRefreshCheckpoints={onFetchCheckpoints}
                onSendCommand={onSendCommand}
                onOpenDiff={() => openDiff()}
                onNotifyError={onNotifyError}
              />
            </Suspense>
          </div>
        )}

        {activeSubView === "selfmod" && (
          <div className="bots-workbench-pad">
            <Suspense fallback={null}>
              <SelfModPanel
                proposals={selfModProposals}
                onPropose={async (params: {
                  kind: SelfModKind;
                  targetId: string;
                  title: string;
                  rationale: string;
                  content: string;
                  autoVerify: boolean;
                }) => {
                  await onSendCommand({ type: "selfmod.propose", ...params });
                }}
                onVerify={async (proposalId) => {
                  await onSendCommand({ type: "selfmod.verify", proposalId });
                }}
                onPromote={async (proposalId) => {
                  await onSendCommand({ type: "selfmod.promote", proposalId });
                }}
                onRollback={async (proposalId, reason) => {
                  await onSendCommand({
                    type: "selfmod.rollback",
                    proposalId,
                    ...(reason ? { reason } : {}),
                  });
                }}
              />
            </Suspense>
          </div>
        )}
      </div>

      {/* Factory Precision Composer targeted at the visible conversation. */}
      {activeProject && chatOpen && (() => {
        const liveGroupDraft = mentionPrefix ? `@${mentionPrefix} ${currentDraft}` : currentDraft;
        const liveGroupMentionTarget =
          activeSubView === "chat_group"
            ? resolveSingleMentionTarget(liveGroupDraft, projectAgents, mentionPrefix)
            : null;
        const destinationText =
          activeSubView === "chat_single" && activeAgent
            ? `Nachricht → ${activeAgent.name}`
            : liveGroupMentionTarget
              ? `Nachricht → ${liveGroupMentionTarget.name}`
              : teamLead
                ? `Steuern → Team Lead: ${teamLead.name}`
                : "Kein Team Lead aktiv";
        const targetLabelText =
          activeSubView === "chat_single" && activeAgent
            ? `Nachricht → ${activeAgent.name}`
            : liveGroupMentionTarget
              ? `Nachricht → ${liveGroupMentionTarget.name}`
              : teamLead
                ? `Steuern → ${teamLead.name}`
                : "Kein Team Lead";
        const composerPlaceholder =
          activeSubView === "chat_single" && activeAgent
            ? `Nachricht an ${activeAgent.name}… (/ für Befehle)`
            : liveGroupMentionTarget
              ? `Nachricht an @${liveGroupMentionTarget.name}… (/ für Befehle)`
              : mentionPrefix
                ? `Steuern an @${mentionPrefix}… (/ für Befehle)`
                : "Team-Lead steuern… (/ für Befehle)";
        const composerDisabled =
          activeSubView === "chat_single"
            ? !activeAgent
            : !teamLead && !liveGroupMentionTarget && !effectiveEngagementId;
        const mentionQueryMatch =
          activeSubView === "chat_group" ? currentDraft.match(/@([a-zA-Z0-9_-]*)$/) : null;
        const mentionFilter = mentionQueryMatch?.[1]?.toLowerCase() ?? "";
        const mentionCandidates =
          activeSubView === "chat_group"
            ? projectAgents
                .filter((bot) => !mentionFilter || bot.name.toLowerCase().includes(mentionFilter))
                .slice(0, 6)
            : [];

        return (
          <div className="bots-composer-wrap">
            {activeSubView === "chat_group" ? (
              <div className="bots-mention-bar" data-testid="team-mention-bar">
                <section className="bots-mention-chips" aria-label="Bot direkt ansprechen">
                  {mentionPrefix ? (
                    <button
                      type="button"
                      className="mention-chip is-active"
                      onClick={() => setMentionPrefix(null)}
                      title="Direkt-Erwähnung entfernen"
                    >
                      <AtSign size={10} strokeWidth={1.8} aria-hidden="true" />
                      <span>{mentionPrefix}</span>
                      <X size={10} strokeWidth={1.8} aria-hidden="true" />
                    </button>
                  ) : (
                    mentionCandidates.map((bot) => (
                      <button
                        key={bot.id}
                        type="button"
                        className="mention-chip"
                        aria-label={`@${bot.name} direkt ansprechen`}
                        onClick={() => {
                          if (mentionQueryMatch) {
                            const nextText = currentDraft.replace(/@[a-zA-Z0-9_-]*$/, "");
                            handleDraftChange(nextText);
                          }
                          setMentionPrefix(bot.name);
                        }}
                        title={`@${bot.name} direkt ansprechen (Team-PM bleibt im Kontext)`}
                      >
                        <AtSign size={10} strokeWidth={1.8} aria-hidden="true" />
                        <span>{bot.name}</span>
                      </button>
                    ))
                  )}
                </section>
                <span className="bots-routing-hint">
                  <span className="bots-routing-hint-route">
                    Normale Nachricht → {teamLead?.name ?? "Team-PM"}
                  </span>
                  <span className="bots-routing-hint-sep" aria-hidden="true">
                    ·
                  </span>
                  <span className="bots-routing-hint-route">@BotName → direkter Bot (PM im Kontext)</span>
                </span>
              </div>
            ) : (
              <div className="bots-compose-destination">{destinationText}</div>
            )}
            <PrecisionComposer
              key={conversationKey}
              mode="steer"
              placeholder={composerPlaceholder}
              busy={Boolean(sendingByConversation[conversationKey])}
              disabled={composerDisabled}
              activeProject={activeProject}
              projects={projects}
              draft={currentDraft}
              onDraftChange={handleDraftChange}
              activeModelLabel={activeModelLabel}
              providers={providers}
              selectedTarget={selectedTarget}
              onSelectTarget={(target) => void handleSelectComposerTarget(target).catch(() => {})}
              gitDiff={gitDiff}
              showDiffTray={true}
              onViewDiff={openDiff}
              onOpenBrowser={openFirstArtifactOrDiff}
              effort={effort}
              onChangeEffort={setEffort}
              autonomy={autonomy}
              onChangeAutonomy={setAutonomy}
              attachments={attachments}
              onRemoveAttachment={onRemoveAttachment}
              onClearAttachments={onClearAttachments}
              targetLabel={targetLabelText}
              hasPendingEscalations={hasPendingEscalations}
              pendingEscalationsCount={pendingEscalationsCount}
              onOpenNeedsYou={onOpenNeedsYou}
              onCreateSchedule={onCreateSchedule}
              costLabel={costLabel}
              onSubmit={async (msg) => {
                const finalMsg = mentionPrefix ? `@${mentionPrefix} ${msg}` : msg;
                const groupMentionTarget =
                  activeSubView === "chat_group"
                    ? resolveSingleMentionTarget(finalMsg, projectAgents, mentionPrefix)
                    : null;
                const directTarget =
                  activeSubView === "chat_single" && activeAgent ? activeAgent : groupMentionTarget;

                setSendingByConversation((prev) => ({ ...prev, [conversationKey]: true }));
                try {
                  if (activeSubView === "chat_group" && effectiveEngagementId && onSendTeamChatMessage) {
                    await onSendTeamChatMessage(activeProject.id, effectiveEngagementId, finalMsg, {
                      reasoningEffort: effort,
                      autonomyLevel: autonomy,
                    });
                  } else if (directTarget) {
                    await onSendCommand({
                      type: "bot.message",
                      projectId: activeProject.id,
                      agentId: directTarget.id,
                      message: finalMsg,
                      senderRole: "user",
                    });
                  } else {
                    await onSendCommand({
                      type: "steer.submit",
                      projectId: activeProject.id,
                      ...(effectiveEngagementId ? { engagementId: effectiveEngagementId } : {}),
                      message: finalMsg,
                      reasoningEffort: effort,
                      autonomyLevel: autonomy,
                    });
                  }
                  setMentionPrefix(null);
                } finally {
                  setSendingByConversation((prev) => ({ ...prev, [conversationKey]: false }));
                }
              }}
              onSlashAction={handleSlash}
            />
          </div>
        );
      })()}
    </div>
  );
}
