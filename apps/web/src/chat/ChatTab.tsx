import {
  ArrowUpRight,
  Brain,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Clock,
  FolderPlus,
  GitMerge,
  ShieldAlert,
  Sparkles,
  Wrench,
} from "lucide-react";
import { useMemo, useState } from "react";
import type {
  GitDiffResponse,
  ProjectRecord,
  QuietStatusProjection,
  TaskRecord,
  TimelineItem,
} from "@bot-factory/shared";
import type { ArtifactCardEvent, ProviderSummary } from "../client/useBotFactory";
import { BotAvatar } from "../components/BotAvatars";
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
  streamingText: string;
  streamingThought: string;
  projects: ProjectRecord[];
  activeProject: ProjectRecord | null;
  tasksByProject: Record<string, TaskRecord[]>;
  quietStatus: QuietStatusProjection;
  activeModelLabel: string;
  providers: ProviderSummary[];
  selectedTarget: ModelTargetSelection | null;
  onSelectTarget: (target: ModelTargetSelection) => void;
  contextPercent?: number;
  contextTooltip?: string;
  /** Message ids whose turn actually carried memory-recall metadata. */
  recalledMessageIds?: ReadonlySet<string>;
  gitDiff: GitDiffResponse | null;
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
    return new Intl.DateTimeFormat("en-US", {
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

export function ChatTab({
  messages,
  cards,
  streamingText,
  streamingThought,
  projects,
  activeProject,
  tasksByProject,
  quietStatus,
  activeModelLabel,
  providers,
  selectedTarget,
  onSelectTarget,
  contextPercent,
  contextTooltip,
  recalledMessageIds,
  gitDiff,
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
  onSwitchToBots,
  onOpenMemoryStudio,
  onMergeTask,
  hasPendingEscalations,
  pendingEscalationsCount,
  onOpenNeedsYou,
  onCreateSchedule,
  costLabel,
}: ChatTabProps) {
  const [busy, setBusy] = useState(false);
  const [mergingTaskId, setMergingTaskId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [schedulesOpen, setSchedulesOpen] = useState(false);
  const { viewportRef, contentRef, following, jumpToLatest } = useFollowLatest();

  const isStreaming = streamingText.length > 0 || streamingThought.length > 0;
  const activeSchedulesCount = quietStatus.activeSchedulesCount ?? 0;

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

  const handleSend = async (text: string) => {
    if (busy) return;
    setBusy(true);
    setActionError(null);
    try {
      await onSendChat(text);
    } finally {
      setBusy(false);
    }
  };

  const handleMerge = async (projectId: string, taskId: string) => {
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
  };

  const handleSlash = (command: string) => {
    if (command === "/diff") {
      onOpenDiffInBrowser(activeProject?.id);
    } else if (command === "/preview" || command === "/plan") {
      if (activeProject) onOpenProjectPreview(activeProject.id, "plans/roadmap.md");
      else onOpenBrowser();
    } else if (command === "/spawn-bot" || command === "/verify") {
      onSwitchToBots(activeProject?.id);
    }
  };

  const isEmpty = timeline.length === 0 && !isStreaming;

  return (
    <div
      className="chat-root"
      data-density="airy"
      onFocusCapture={() => onFocusPane?.()}
    >
      <div className="chat-layout">
        {/* Editorial Studio Header + Collapsible Scheduled Routines Chronograph Pill */}
        <div
          style={{
            display: "flex",
            alignItems: "center",
            justifyContent: "space-between",
            gap: 12,
            paddingBottom: 8,
            borderBottom: "var(--nous-hairline)",
            flexShrink: 0,
            position: "relative",
          }}
        >
          <div style={{ display: "flex", alignItems: "baseline", gap: 10, minWidth: 0 }}>
            <h1
              className="nous-ceremonial-title"
              style={{
                margin: 0,
                fontSize: "20px",
                overflow: "hidden",
                textOverflow: "ellipsis",
                whiteSpace: "nowrap",
              }}
            >
              {activeProject ? activeProject.name : "Main Studio"}
            </h1>
            <span className="nous-eyebrow" style={{ fontSize: "10.5px", color: "var(--ink-muted)" }}>
              Main Agent
            </span>
          </div>

          <div className="routines-chronograph">
            <button
              type="button"
              data-testid="scheduled-routines-pill"
              className="routines-pill"
              aria-expanded={schedulesOpen}
              onClick={() => setSchedulesOpen((open) => !open)}
              title="Toggle Scheduled Routines chronograph"
            >
              <Clock size={12} strokeWidth={1.7} />
              <span>Routines</span>
              <span className="nous-mono-telemetry">{activeSchedulesCount}</span>
              {schedulesOpen ? (
                <ChevronDown size={11} strokeWidth={1.7} />
              ) : (
                <ChevronRight size={11} strokeWidth={1.7} />
              )}
            </button>

            {schedulesOpen && (
              <section className="routines-popover" data-testid="scheduled-routines-panel" aria-label="Scheduled Routines">
                <div className="routine-row">
                  <span className="routine-title">
                    {activeSchedulesCount > 0
                      ? `${activeSchedulesCount} active scheduled ${activeSchedulesCount === 1 ? "routine" : "routines"}`
                      : "No active scheduled routines"}
                  </span>
                  <span className="routine-cron">{activeSchedulesCount} armed</span>
                </div>
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8 }}>
                  <span style={{ fontSize: "11px", color: "var(--ink-muted)" }}>
                    Use the composer clock trigger to schedule cron or one-shot runs.
                  </span>
                  <button type="button" className="btn xs ghost" onClick={() => setSchedulesOpen(false)}>
                    Close
                  </button>
                </div>
              </section>
            )}
          </div>
        </div>

        {actionError && (
          <div className="inline-error" role="alert">
            <span>{actionError}</span>
            <button type="button" className="btn xs ghost" onClick={() => setActionError(null)}>
              Dismiss
            </button>
          </div>
        )}

        <div className="chat-stream-frame">
          <section
            className="chat-stream"
            ref={viewportRef}
            // biome-ignore lint/a11y/noNoninteractiveTabindex: The scrollable transcript needs a keyboard entry point.
            tabIndex={0}
            aria-label="Main Agent conversation"
            aria-live="polite"
            aria-relevant="additions"
          >
            <div className="chat-stream-content" ref={contentRef}>
              {isEmpty && (
                <div className="chat-empty">
                  <div className="chat-empty-emblem">
                    <BotAvatar
                      role="orchestrator"
                      size={72}
                      active={busy}
                      status={busy ? "working" : "idle"}
                      seed="main-agent"
                    />
                  </div>
                  <h2
                    className="chat-empty-title"
                    style={{
                      fontFamily: 'var(--font-display, "EB Garamond", Georgia, serif)',
                      fontSize: "24px",
                      fontWeight: 500,
                    }}
                  >
                    What are we building today?
                  </h2>
                  <p className="chat-empty-body">
                    Coordinate with the Main Agent: it creates projects, delegates to bots, and brings verified work back here for review and merge.
                  </p>
                  <div className="chat-empty-actions">
                    <button
                      type="button"
                      className="btn primary"
                      disabled={busy}
                      onClick={onOpenNewProjectModal}
                    >
                      <FolderPlus size={14} strokeWidth={1.6} />
                      <span>New Project</span>
                    </button>
                    {quietStatus.activeProjects > 0 && (
                      <button type="button" className="btn" onClick={() => onSwitchToBots(activeProject?.id)}>
                        <span>Open Engineering Teams ({quietStatus.runningBots} running)</span>
                        <ArrowUpRight size={13} strokeWidth={1.6} />
                      </button>
                    )}
                  </div>
                </div>
              )}

              {!isEmpty && (
                <div className="bcs-time-sep">
                  <span>Today · Main Agent Editorial Channel</span>
                </div>
              )}

              {timeline.map((entry) => {
                if (entry.kind === "message") {
                  const m = entry.msg;
                  const isUser = m.role === "user";
                  return (
                    <div
                      key={m.id}
                      className={`chat-turn ${isUser ? "user msg-side-right" : "assistant msg-side-left"}`}
                    >
                      {isUser ? (
                        <div
                          className="chat-bubble-human nous-editorial-user"
                          style={{
                            background: "transparent",
                            border: "none",
                            borderRight: "2px solid var(--border-strong)",
                            borderRadius: 0,
                            padding: "4px 12px 4px 0",
                            color: "var(--ink-primary)",
                            textAlign: "right",
                          }}
                        >
                          <MarkdownRenderer content={m.content} />
                          <span
                            className="chat-turn-time human"
                            style={{ color: "var(--ink-muted)", fontFamily: "var(--font-mono)" }}
                          >
                            {formatTime(m.createdAt)}
                          </span>
                        </div>
                      ) : (
                        <div className="chat-assistant-row" style={{ maxWidth: "100%" }}>
                          <BotAvatar role="orchestrator" size={30} decorative seed="main-agent" />
                          <div className="chat-assistant-body">
                            <div className="chat-turn-meta">
                              <span className="chat-speaker-name">Main Agent</span>
                              {recalledMessageIds?.has(m.id) && (
                                <button
                                  type="button"
                                  className="chat-memory-badge"
                                  onClick={onOpenMemoryStudio}
                                  title="Persistent L1/L2 memory active — click to inspect"
                                >
                                  <Brain size={11} strokeWidth={1.6} />
                                  <span>Memory recalled</span>
                                </button>
                              )}
                              <span className="chat-turn-time">{formatTime(m.createdAt)}</span>
                            </div>
                            <div
                              className="chat-prose-assistant role-orchestrator nous-editorial-turn"
                              style={{
                                background: "transparent",
                                border: "none",
                                borderLeft: "2px solid var(--nous-cobalt, #4a78ff)",
                                borderRadius: 0,
                                boxShadow: "none",
                                padding: "2px 0 2px 14px",
                                lineHeight: 1.65,
                              }}
                            >
                              <MarkdownRenderer content={m.content} />
                            </div>
                          </div>
                        </div>
                      )}
                    </div>
                  );
                }

                const c = entry.card;
                const projectTasks = tasksByProject[c.projectId] ?? [];
                const verifiedTasksToMerge = projectTasks.filter(
                  (t) =>
                    t.status === "verified" &&
                    (!c.verifiedTaskIds || c.verifiedTaskIds.length === 0 || c.verifiedTaskIds.includes(t.id)),
                );

                if (c.kind === "delegation") {
                  return (
                    <div
                      key={c.id}
                      className="delivery-card nous-ledger-card"
                      style={{
                        background: "var(--nous-glass-bg, var(--studio-panel))",
                        borderLeft: "2px solid var(--nous-cobalt, #4a78ff)",
                      }}
                    >
                      <div className="delivery-card-top">
                        <span className="inline-preview-icon">
                          <Sparkles size={15} strokeWidth={1.6} />
                        </span>
                        <div className="inline-preview-copy">
                          <span className="inline-preview-title">{c.title}</span>
                          <span className="inline-preview-sub">{c.subtitle}</span>
                        </div>
                        <span className="pill active">Delegated</span>
                      </div>
                      <div className="delivery-card-actions">
                        <button
                          type="button"
                          className="btn xs"
                          onClick={() => onSwitchToBots(c.projectId)}
                        >
                          <span>Watch Team</span>
                          <ArrowUpRight size={12} strokeWidth={1.6} />
                        </button>
                      </div>
                    </div>
                  );
                }

                if (c.kind === "review_merge" || c.kind === "blocked" || c.kind === "milestone") {
                  const isBlocked = c.kind === "blocked";
                  const isVerifiedReady = c.kind === "review_merge";
                  return (
                    <div
                      key={c.id}
                      className={`delivery-card nous-ledger-card ${
                        isVerifiedReady ? "verified" : isBlocked ? "blocked" : ""
                      }`.trim()}
                      style={{
                        background: "var(--nous-glass-bg, var(--studio-panel))",
                        borderLeft: isBlocked
                          ? "2px solid var(--nous-amber, #f59e0b)"
                          : isVerifiedReady
                            ? "2px solid var(--status-success-ink)"
                            : "2px solid var(--nous-cobalt, #4a78ff)",
                      }}
                    >
                      <div className="delivery-card-top">
                        <span className="inline-preview-icon">
                          {isBlocked ? (
                            <ShieldAlert size={15} strokeWidth={1.6} />
                          ) : (
                            <CheckCircle2 size={15} strokeWidth={1.6} />
                          )}
                        </span>
                        <div className="inline-preview-copy">
                          <span className="inline-preview-title">{c.title}</span>
                          <span className="inline-preview-sub">{c.subtitle}</span>
                        </div>
                        <span className={`pill ${isBlocked ? "warning" : isVerifiedReady ? "success" : "active"}`}>
                          {isBlocked ? "Needs Attention" : isVerifiedReady ? "Verified Delivery" : "Milestone"}
                        </span>
                      </div>
                      <div className="delivery-card-actions">
                        <button
                          type="button"
                          className="btn xs"
                          onClick={() => {
                            onSelectProject(c.projectId);
                            onOpenDiffInBrowser(c.projectId);
                          }}
                        >
                          <DiffBranchIcon size={12} />
                          <span>Review Diff</span>
                        </button>
                        <div className="nous-ship-pair">
                          <button
                            type="button"
                            className="nous-ship-pair-fix"
                            onClick={() => onSwitchToBots(c.projectId)}
                          >
                            <Wrench size={11} strokeWidth={1.6} />
                            <span>REQUEST FIX</span>
                          </button>
                          {verifiedTasksToMerge.map((vt) => (
                            <button
                              key={vt.id}
                              type="button"
                              className="nous-ship-pair-merge"
                              disabled={mergingTaskId !== null}
                              onClick={() => void handleMerge(c.projectId, vt.id)}
                            >
                              <GitMerge size={12} strokeWidth={1.6} />
                              <span>
                                {mergingTaskId === vt.id ? "MERGING…" : `APPROVE & MERGE (${vt.title})`}
                              </span>
                            </button>
                          ))}
                        </div>
                      </div>
                    </div>
                  );
                }

                return (
                  <button
                    key={c.id}
                    type="button"
                    className="inline-preview-card"
                    onClick={() => onOpenProjectPreview(c.projectId, c.artifactPath)}
                  >
                    <span className="inline-preview-icon">
                      <DocTabIcon size={15} />
                    </span>
                    <span className="inline-preview-copy">
                      <span className="inline-preview-title">{c.title}</span>
                      <span className="inline-preview-sub">{c.subtitle}</span>
                    </span>
                    <span className="inline-preview-cta">
                      <BrowserPaneIcon size={13} />
                      <span>Open in Browser</span>
                    </span>
                  </button>
                );
              })}

              {isStreaming && (
                <div className="chat-turn assistant msg-side-left">
                  <div className="chat-assistant-row" style={{ maxWidth: "100%" }}>
                    <BotAvatar role="orchestrator" size={30} live decorative status="working" seed="main-agent" />
                    <div className="chat-assistant-body">
                      <div className="chat-turn-meta">
                        <span className="chat-speaker-name">Main Agent</span>
                        <span className="chat-turn-time">Streaming…</span>
                      </div>
                      {streamingThought && (
                        <div className="chat-thought-pill">{streamingThought}</div>
                      )}
                      {streamingText && (
                        <div
                          className="chat-prose-assistant role-orchestrator nous-editorial-turn"
                          style={{
                            background: "transparent",
                            border: "none",
                            borderLeft: "2px solid var(--nous-cobalt, #4a78ff)",
                            borderRadius: 0,
                            boxShadow: "none",
                            padding: "2px 0 2px 14px",
                            lineHeight: 1.65,
                          }}
                        >
                          <MarkdownRenderer content={streamingText} />
                        </div>
                      )}
                    </div>
                  </div>
                </div>
              )}

              {busy && !isStreaming && (
                <div className="chat-thinking-row">
                  <BotAvatar role="orchestrator" size={28} live decorative status="working" seed="main-agent" />
                  <span>Main Agent is thinking…</span>
                </div>
              )}
            </div>
          </section>
          {!following && (
            <button className="btn xs chat-jump-latest" type="button" onClick={jumpToLatest}>
              Jump to Latest
            </button>
          )}
        </div>

        <PrecisionComposer
          mode="chat"
          placeholder="Message the Main Agent… (/ for commands)"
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
          showDiffTray={true}
          onViewDiff={() => onOpenDiffInBrowser(activeProject?.id)}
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
          hasPendingEscalations={hasPendingEscalations}
          pendingEscalationsCount={pendingEscalationsCount}
          onOpenNeedsYou={onOpenNeedsYou}
          onCreateSchedule={onCreateSchedule}
          costLabel={costLabel}
          onSubmit={handleSend}
          onSlashAction={handleSlash}
        />
      </div>
    </div>
  );
}
