import type {
  AgentRecord,
  BotEvolutionRecord,
  BotFeedbackRating,
  BotFeedbackRecord,
  BotPerformanceMetrics,
  BotProfileRecord,
  SkillRecord,
} from "@bot-factory/shared";
import {
  Activity,
  AlertTriangle,
  BookOpen,
  FileText,
  RefreshCw,
  RotateCcw,
  Save,
  Send,
  Shield,
  Sparkles,
  User,
  X,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, type JSX } from "react";
import type {
  ProfileDetailsPayload,
  ProfileMemoryResponse,
  RpcCommandInput,
} from "../../client/useBotFactory";
import { resolveBotRole } from "../BotAvatars";
import { BotSeal, mapAgentStatusToSealState } from "./BotSeal";
import { mintSeal, resolveSealOrder, SEAL_ORDER_META } from "./mintSeal";
import "./seals.css";

export type BotProfileTab = "identity" | "memory" | "skills" | "growth";

export interface BotProfileDrawerProps {
  agent: AgentRecord | null;
  agents: AgentRecord[];
  open: boolean;
  onClose: () => void;
  onPause: (id: string) => Promise<void> | void;
  onResume: (id: string) => Promise<void> | void;
  onStop: (id: string) => Promise<void> | void;
  monogramMode?: boolean;
  onToggleMonogram?: () => void;
  onSteer?: (id: string, note: string) => Promise<void> | void;
  costUsd?: number;
  costSeries?: number[];
  skills?: string[];
  memoryFactsCount?: number;
  // Wave 6 props
  profile?: BotProfileRecord | null;
  profiles?: BotProfileRecord[];
  skillsCatalog?: SkillRecord[];
  profileMemory?: ProfileMemoryResponse | null;
  profileMetrics?: BotPerformanceMetrics | null;
  profileEvolutions?: BotEvolutionRecord[];
  profileFeedback?: BotFeedbackRecord[];
  onFetchProfileDetails?: (profileId: string) => Promise<ProfileDetailsPayload>;
  onSendCommand?: <T = unknown>(cmd: RpcCommandInput) => Promise<T>;
  onNotifyError?: (msg: string) => void;
  onToast?: (msg: string, tone?: "info" | "success" | "error") => void;
}

function buildSparklinePoints(series: number[], width: number, height: number): string {
  const safe = series.length > 1 ? series : [0.2, 0.28, 0.24, 0.42, 0.36, 0.55, 0.48];
  const min = Math.min(...safe);
  const max = Math.max(...safe);
  const span = Math.max(0.001, max - min);
  return safe
    .map((value, idx) => {
      const x = (idx / Math.max(1, safe.length - 1)) * width;
      const y = height - 4 - ((value - min) / span) * (height - 8);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(" ");
}

function deriveAgentCapabilities(agent: AgentRecord): string[] {
  if (agent.scope === "global") {
    return ["repo.read", "plan.author", "crew.spawn", "schedule.cron", "quick.run"];
  }
  if (agent.scope === "project") {
    return ["task.dag", "worktree.assign", "team.steer", "verify.dispatch"];
  }
  if (agent.scope === "verifier") {
    return ["diff.audit", "test.run", "visual.check", "verdict.issue"];
  }
  if (agent.subagentMode === "readonly") {
    return ["repo.read", "search.grep", "context.summarize"];
  }
  return ["worktree.edit", "terminal.exec", "test.run", "handoff.write"];
}

export function BotProfileDrawer({
  agent,
  agents,
  open,
  onClose,
  onPause,
  onResume,
  onStop,
  monogramMode = false,
  onToggleMonogram,
  onSteer,
  costUsd,
  costSeries,
  skills,
  memoryFactsCount,
  profile: propProfile = null,
  profiles = [],
  skillsCatalog = [],
  profileMemory: propMemory = null,
  profileMetrics: propMetrics = null,
  profileEvolutions: propEvolutions = [],
  profileFeedback: propFeedback = [],
  onFetchProfileDetails,
  onSendCommand,
  onNotifyError,
  onToast,
}: BotProfileDrawerProps): JSX.Element | null {
  const [activeTab, setActiveTab] = useState<BotProfileTab>("identity");
  const [busyAction, setBusyAction] = useState<string | null>(null);
  const [confirmRetire, setConfirmRetire] = useState(false);
  const [steerOpen, setSteerOpen] = useState(false);
  const [steerText, setSteerText] = useState("");
  const drawerRef = useRef<HTMLElement>(null);

  const resolvedProfile = useMemo(
    () =>
      propProfile ??
      (agent?.profileId ? profiles.find((p) => p.id === agent.profileId) ?? null : null),
    [propProfile, agent?.profileId, profiles],
  );

  const resolvedProfileId = resolvedProfile?.id ?? agent?.profileId ?? null;

  const [detailsLoading, setDetailsLoading] = useState(false);
  const [localMemory, setLocalMemory] = useState<ProfileMemoryResponse | null>(null);
  const [localMetrics, setLocalMetrics] = useState<BotPerformanceMetrics | null>(null);
  const [localEvolutions, setLocalEvolutions] = useState<BotEvolutionRecord[]>([]);
  const [localFeedback, setLocalFeedback] = useState<BotFeedbackRecord[]>([]);

  const [promptSuffixDraft, setPromptSuffixDraft] = useState("");
  const [memoryDraft, setMemoryDraft] = useState("");
  const [feedbackRating, setFeedbackRating] = useState<BotFeedbackRating>("constructive");
  const [feedbackMd, setFeedbackMd] = useState("");
  const [expandedEvoId, setExpandedEvoId] = useState<string | null>(null);

  const effectiveMemory = localMemory ?? propMemory;
  const effectiveMetrics = localMetrics ?? propMetrics;
  const effectiveEvolutions = localEvolutions.length > 0 ? localEvolutions : propEvolutions;
  const effectiveFeedback = localFeedback.length > 0 ? localFeedback : propFeedback;

  const refreshDetails = useCallback(
    async (pid: string) => {
      if (!onFetchProfileDetails) return;
      setDetailsLoading(true);
      try {
        const res = await onFetchProfileDetails(pid);
        if (res.memory) {
          setLocalMemory(res.memory);
          setMemoryDraft(res.memory.content);
        }
        if (res.metrics) setLocalMetrics(res.metrics);
        setLocalEvolutions(res.evolutions);
        setLocalFeedback(res.feedback);
      } catch (err) {
        onNotifyError?.(err instanceof Error ? err.message : String(err));
      } finally {
        setDetailsLoading(false);
      }
    },
    [onFetchProfileDetails, onNotifyError],
  );

  useEffect(() => {
    if (!open) {
      setConfirmRetire(false);
      setSteerOpen(false);
      setSteerText("");
      return;
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [open, onClose]);

  useEffect(() => {
    if (!open) return;
    setPromptSuffixDraft(resolvedProfile?.systemPromptSuffix ?? "");
    if (propMemory) {
      setLocalMemory(propMemory);
      setMemoryDraft(propMemory.content);
    } else {
      setLocalMemory(null);
      setMemoryDraft("");
    }
    setLocalMetrics(propMetrics);
    setLocalEvolutions(propEvolutions);
    setLocalFeedback(propFeedback);
    if (resolvedProfileId && onFetchProfileDetails) {
      void refreshDetails(resolvedProfileId);
    }
  }, [
    open,
    resolvedProfileId,
    resolvedProfile?.systemPromptSuffix,
    propMemory,
    propMetrics,
    propEvolutions,
    propFeedback,
    onFetchProfileDetails,
    refreshDetails,
  ]);

  const order = useMemo(
    () => (agent ? resolveSealOrder(agent) : resolvedProfile?.sealOrder ?? "round"),
    [agent, resolvedProfile?.sealOrder],
  );
  const roleMeta = useMemo(() => (agent ? resolveBotRole(agent) : null), [agent]);
  const displayName = agent?.name ?? resolvedProfile?.name ?? "Bot Profile";
  const seal = useMemo(() => mintSeal(displayName), [displayName]);
  const subagents = useMemo(
    () => (agent ? agents.filter((candidate) => candidate.parentAgentId === agent.id) : []),
    [agent, agents],
  );
  const parentAgent = useMemo(
    () =>
      agent?.parentAgentId
        ? agents.find((candidate) => candidate.id === agent.parentAgentId) ?? null
        : null,
    [agent, agents],
  );

  if (!open || (!agent && !resolvedProfile)) return null;

  const sealState = agent ? mapAgentStatusToSealState(agent.status) : "idle";
  const orderMeta = SEAL_ORDER_META[order];
  const sandboxTier = agent
    ? agent.worktreePath || agent.worktreeBranch
      ? "Isolated Worktree"
      : agent.subagentMode === "readonly"
        ? "Read-Only Sandbox"
        : "Project Workspace"
    : "Persistent Identity";
  const activeSkills =
    skills && skills.length > 0
      ? skills
      : agent
        ? deriveAgentCapabilities(agent)
        : resolvedProfile?.boundSkillIds ?? [];
  const turns = agent?.turnCounter ?? 0;
  const derivedSeries =
    costSeries && costSeries.length > 1
      ? costSeries
      : Array.from({ length: 8 }, (_, idx) => {
          const base = Math.max(1, turns);
          return ((idx + 1) / 8) * base * (0.75 + ((idx * 17) % 5) * 0.08);
        });
  const sparkPoints = buildSparklinePoints(derivedSeries, 220, 36);
  const isPaused = agent ? agent.status === "paused" || agent.status === "stopped" : false;
  const isStopped = agent ? agent.status === "stopped" : false;
  const boundSkillIds = new Set(resolvedProfile?.boundSkillIds ?? []);

  const runAction = async (kind: string, fn: () => Promise<void> | void) => {
    setBusyAction(kind);
    try {
      await fn();
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      onNotifyError?.(msg);
    } finally {
      setBusyAction(null);
    }
  };

  const handleSteerSubmit = async () => {
    const trimmed = steerText.trim();
    if (!trimmed || !onSteer || !agent) return;
    await runAction("steer", async () => {
      await onSteer(agent.id, trimmed);
      setSteerText("");
      setSteerOpen(false);
    });
  };

  const handleNewContext = async () => {
    if (!agent || !onSendCommand) return;
    await runAction("new_context", async () => {
      await onSendCommand({
        type: "bot.new_context",
        agentId: agent.id,
        preserveSummary: true,
        reason: "Triggered from Bot Profile Drawer",
      });
      onToast?.(`Started fresh context for ${agent.name} (personal memory preserved)`, "success");
    });
  };

  const handleSavePromptSuffix = async () => {
    if (!resolvedProfileId || !onSendCommand) return;
    await runAction("save_prompt", async () => {
      await onSendCommand({
        type: "profile.update",
        profileId: resolvedProfileId,
        systemPromptSuffix: promptSuffixDraft.trim() || null,
      });
      onToast?.("Updated persistent directives", "success");
      await refreshDetails(resolvedProfileId);
    });
  };

  const handleSaveMemory = async () => {
    if (!resolvedProfileId || !onSendCommand) return;
    await runAction("save_memory", async () => {
      const res = await onSendCommand<{ path?: string; content?: string }>({
        type: "profile.update_memory",
        profileId: resolvedProfileId,
        content: memoryDraft,
      });
      setLocalMemory((prev) => ({
        profileId: resolvedProfileId,
        path: res?.path ?? prev?.path ?? "",
        content: res?.content ?? memoryDraft,
        facts: prev?.facts ?? [],
      }));
      onToast?.("Saved BOT_MEMORY.md", "success");
    });
  };

  const handleToggleSkill = async (skillId: string, bound: boolean) => {
    if (!resolvedProfileId || !onSendCommand) return;
    await runAction(`skill:${skillId}`, async () => {
      await onSendCommand({
        type: bound ? "profile.unbind_skill" : "profile.bind_skill",
        profileId: resolvedProfileId,
        skillId,
      });
      await refreshDetails(resolvedProfileId);
    });
  };

  const handleSubmitFeedback = async () => {
    if (!resolvedProfileId || !onSendCommand || !feedbackMd.trim()) return;
    await runAction("feedback", async () => {
      await onSendCommand({
        type: "profile.feedback",
        profileId: resolvedProfileId,
        ...(agent ? { agentId: agent.id } : {}),
        ...(agent?.projectId ? { projectId: agent.projectId } : {}),
        ...(agent?.engagementId ? { engagementId: agent.engagementId } : {}),
        sourceRole: "user",
        rating: feedbackRating,
        feedbackMd: feedbackMd.trim(),
        applyEvolution: true,
      });
      setFeedbackMd("");
      onToast?.("Feedback queued for bot evolution", "success");
      setTimeout(() => void refreshDetails(resolvedProfileId), 350);
    });
  };

  const handleRollbackEvolution = async (evolutionId: string) => {
    if (!resolvedProfileId || !onSendCommand) return;
    await runAction(`rollback:${evolutionId}`, async () => {
      await onSendCommand({
        type: "profile.rollback_evolution",
        profileId: resolvedProfileId,
        evolutionId,
        reason: "Manual rollback from BotProfileDrawer",
      });
      onToast?.("Evolution rollback queued", "success");
      setTimeout(() => void refreshDetails(resolvedProfileId), 350);
    });
  };

  const chronologicalTimeline = [
    ...effectiveFeedback.map((fb) => ({ kind: "feedback" as const, ts: fb.createdAt, fb })),
    ...effectiveEvolutions.map((evo) => ({ kind: "evolution" as const, ts: evo.createdAt, evo })),
  ].sort((a, b) => b.ts - a.ts);

  return (
    <div className="bf-profile-backdrop">
      <button
        type="button"
        className="bf-profile-backdrop-dismiss"
        aria-label="Close bot profile"
        tabIndex={-1}
        onClick={onClose}
      />
      <aside
        ref={drawerRef}
        className="bf-profile-drawer"
        role="dialog"
        aria-modal="true"
        aria-label="Bot Profile"
      >
        <header className="bf-profile-header">
          <div className="bf-profile-identity">
            <BotSeal
              order={order}
              seed={displayName}
              name={displayName}
              roleLabel={resolvedProfile?.role ?? roleMeta?.jobTitle}
              state={sealState}
              size={46}
              specialistCount={order === "octal" ? subagents.length : 0}
              monogramMode={monogramMode}
              sealSvgPath={agent?.sealSvgPath ?? resolvedProfile?.sealSvgPath}
            />
            <div className="bf-profile-title-col">
              <div className="bf-profile-eyebrow">
                <span>{resolvedProfile?.role ?? orderMeta.tier}</span>
                <span>·</span>
                <span>{seal?.callsign ?? "BF"}</span>
              </div>
              <h2 className="bf-profile-name">{displayName}</h2>
              <div className="bf-profile-subtitle">
                <span>{roleMeta?.jobTitle ?? resolvedProfile?.scope ?? orderMeta.title}</span>
                {agent && (
                  <span className="bf-profile-status-pill" data-state={sealState}>
                    {agent.status.replaceAll("_", " ")}
                  </span>
                )}
              </div>
            </div>
          </div>

          <div className="bf-profile-header-actions">
            {agent && onSendCommand && (
              <button
                type="button"
                data-testid="drawer-new-context-btn"
                className="bf-profile-btn primary"
                disabled={busyAction !== null}
                onClick={() => void handleNewContext()}
                title="Reset session context while preserving personal BOT_MEMORY.md"
              >
                <RotateCcw size={12} strokeWidth={1.8} />
                <span>{busyAction === "new_context" ? "Resetting…" : "New Context"}</span>
              </button>
            )}
            <button
              type="button"
              className="bf-profile-icon-btn"
              onClick={onClose}
              aria-label="Close bot profile"
              title="Close (Esc)"
            >
              <X size={15} strokeWidth={1.7} />
            </button>
          </div>
        </header>

        {/* 4 Monochrome SaaS Tabs */}
        <div className="w6-drawer-tabs" role="tablist" aria-label="Bot profile sections">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "identity"}
            className={`w6-drawer-tab ${activeTab === "identity" ? "is-active" : ""}`.trim()}
            onClick={() => setActiveTab("identity")}
          >
            <User size={12} strokeWidth={1.7} />
            <span>Identity &amp; Tools</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "memory"}
            className={`w6-drawer-tab ${activeTab === "memory" ? "is-active" : ""}`.trim()}
            onClick={() => setActiveTab("memory")}
          >
            <FileText size={12} strokeWidth={1.7} />
            <span>Personal Memory</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "skills"}
            className={`w6-drawer-tab ${activeTab === "skills" ? "is-active" : ""}`.trim()}
            onClick={() => setActiveTab("skills")}
          >
            <BookOpen size={12} strokeWidth={1.7} />
            <span>Skills</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "growth"}
            className={`w6-drawer-tab ${activeTab === "growth" ? "is-active" : ""}`.trim()}
            onClick={() => setActiveTab("growth")}
          >
            <Activity size={12} strokeWidth={1.7} />
            <span>Growth, Feedback &amp; Traces</span>
          </button>
        </div>

        <div className="bf-profile-body">
          {activeTab === "identity" && (
            <>
              <section className="bf-profile-section">
                <div className="bf-profile-section-head">
                  <h3 className="bf-profile-section-title">Identity &amp; Purpose</h3>
                  <span className="bf-profile-subagent-meta">{seal?.seed ?? "seal/v1"}</span>
                </div>
                <p className="bf-profile-writ-summary">
                  {resolvedProfile?.purpose?.trim() ||
                    resolvedProfile?.description?.trim() ||
                    agent?.lastSummary?.trim() ||
                    `${orderMeta.label} order operative assigned to ${roleMeta?.jobTitle ?? "project execution"}.`}
                </p>
                <dl className="bf-profile-kv-grid">
                  <div className="bf-profile-kv">
                    <dt>Role / Scope</dt>
                    <dd>
                      {resolvedProfile?.role ?? roleMeta?.jobTitle ?? "Specialist"} ·{" "}
                      {agent?.scope ?? resolvedProfile?.scope ?? "peer"}
                      {agent ? ` (d${agent.depth ?? 0})` : ""}
                    </dd>
                  </div>
                  <div className="bf-profile-kv">
                    <dt>Profile / Mission</dt>
                    <dd>{resolvedProfileId ?? agent?.missionId ?? "ad-hoc"}</dd>
                  </div>
                  <div className="bf-profile-kv">
                    <dt>Provider / Model</dt>
                    <dd>
                      {agent
                        ? `${agent.provider}/${agent.model}`
                        : resolvedProfile?.defaultProvider && resolvedProfile?.defaultModel
                          ? `${resolvedProfile.defaultProvider}/${resolvedProfile.defaultModel}`
                          : "default routing"}
                    </dd>
                  </div>
                  <div className="bf-profile-kv">
                    <dt>Runtime / Sandbox</dt>
                    <dd>
                      {agent?.runtimeType ?? "profile"} · {sandboxTier}
                    </dd>
                  </div>
                  {agent && (
                    <>
                      <div className="bf-profile-kv">
                        <dt>Worktree</dt>
                        <dd>{agent.worktreeBranch ?? agent.worktreePath ?? "shared root"}</dd>
                      </div>
                      <div className="bf-profile-kv">
                        <dt>Session</dt>
                        <dd>
                          {agent.pid ? `pid ${agent.pid}` : "parked"} ·{" "}
                          {agent.activeSessionId ? agent.activeSessionId.slice(0, 10) : "no session"}
                        </dd>
                      </div>
                    </>
                  )}
                </dl>

                <div className="bf-profile-toggle-row">
                  <div>
                    <div style={{ fontSize: "12.5px", fontWeight: 500 }}>Atelier Monogram</div>
                    <div className="bf-profile-subagent-meta">
                      Swap geometric sigil for 2-letter {seal?.callsign ?? "BF"} hallmark
                    </div>
                  </div>
                  <button
                    type="button"
                    className="bf-profile-toggle-btn"
                    aria-pressed={monogramMode}
                    disabled={!onToggleMonogram}
                    onClick={onToggleMonogram}
                  >
                    {monogramMode ? "MONOGRAM ON" : "SIGIL ON"}
                  </button>
                </div>
              </section>

              <section className="bf-profile-section">
                <div className="bf-profile-section-head">
                  <h3 className="bf-profile-section-title">Opt-In Tool Allowlist &amp; Directives</h3>
                  <span className="bf-profile-subagent-meta">
                    {resolvedProfile?.allowedTools?.length
                      ? `${resolvedProfile.allowedTools.length} restricted`
                      : "Unrestricted (Zero Degradation)"}
                  </span>
                </div>

                <div className="bf-profile-chip-list">
                  {resolvedProfile?.allowedTools && resolvedProfile.allowedTools.length > 0 ? (
                    resolvedProfile.allowedTools.map((toolName) => (
                      <span key={toolName} className="bf-profile-chip">
                        {toolName}
                      </span>
                    ))
                  ) : (
                    <span className="bf-profile-subagent-meta">
                      All native harness &amp; scoped MCP tools enabled.
                    </span>
                  )}
                </div>

                {resolvedProfileId && (
                  <div className="w6-drawer-editor-block">
                    <label className="w6-field">
                      <span>Persistent System Prompt Suffix</span>
                      <textarea
                        rows={4}
                        className="w6-drawer-textarea"
                        placeholder="Add persistent engineering rules or guardrails for this bot identity…"
                        value={promptSuffixDraft}
                        onChange={(e) => setPromptSuffixDraft(e.target.value)}
                      />
                    </label>
                    <div className="w6-form-actions">
                      <button
                        type="button"
                        className="bf-profile-btn primary"
                        disabled={!onSendCommand || busyAction === "save_prompt"}
                        onClick={() => void handleSavePromptSuffix()}
                      >
                        <Save size={11} strokeWidth={1.8} />
                        <span>{busyAction === "save_prompt" ? "Saving…" : "Save Directives"}</span>
                      </button>
                    </div>
                  </div>
                )}
              </section>

              {agent && (
                <section className="bf-profile-section">
                  <div className="bf-profile-section-head">
                    <h3 className="bf-profile-section-title">Subagents ({subagents.length})</h3>
                    {parentAgent && (
                      <span className="bf-profile-subagent-meta">Parent: {parentAgent.name}</span>
                    )}
                  </div>
                  {subagents.length === 0 ? (
                    <div className="bf-profile-subagent-meta">No child subagents attached.</div>
                  ) : (
                    <ul className="bf-profile-subagent-list">
                      {subagents.map((child) => (
                        <li key={child.id} className="bf-profile-subagent-item">
                          <div className="bf-profile-subagent-left">
                            <BotSeal
                              order={resolveSealOrder(child)}
                              seed={child.name || child.id}
                              name={child.name}
                              state={mapAgentStatusToSealState(child.status)}
                              size={24}
                              monogramMode={monogramMode}
                              decorative
                            />
                            <span className="bf-profile-subagent-name">{child.name}</span>
                          </div>
                          <span className="bf-profile-subagent-meta">
                            {child.status.replaceAll("_", " ")} · {child.model}
                          </span>
                        </li>
                      ))}
                    </ul>
                  )}
                </section>
              )}

              {steerOpen && agent && (
                <section className="bf-profile-section">
                  <h3 className="bf-profile-section-title">Direct Steer</h3>
                  <div className="bf-profile-steer-row">
                    <input
                      type="text"
                      className="bf-profile-steer-input"
                      placeholder={`Steer ${agent.name}...`}
                      value={steerText}
                      onChange={(e) => setSteerText(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") {
                          e.preventDefault();
                          void handleSteerSubmit();
                        }
                      }}
                    />
                    <button
                      type="button"
                      className="bf-profile-btn primary"
                      disabled={!steerText.trim() || !onSteer || busyAction === "steer"}
                      onClick={() => void handleSteerSubmit()}
                    >
                      Send
                    </button>
                  </div>
                </section>
              )}
            </>
          )}

          {activeTab === "memory" && (
            <section className="bf-profile-section">
              <div className="bf-profile-section-head">
                <h3 className="bf-profile-section-title">Personal Memory (BOT_MEMORY.md)</h3>
                <div className="w6-card-actions">
                  <span className="bf-profile-subagent-meta bf-tabular">
                    {memoryDraft.length} / 4000 chars
                  </span>
                  {resolvedProfileId && onFetchProfileDetails && (
                    <button
                      type="button"
                      className="btn xs ghost"
                      disabled={detailsLoading}
                      onClick={() => void refreshDetails(resolvedProfileId)}
                    >
                      <RefreshCw size={11} />
                      <span>Reload</span>
                    </button>
                  )}
                </div>
              </div>

              {!resolvedProfileId ? (
                <div className="w6-empty-box">
                  This session is running as an ad-hoc bot without a persistent `profileId`. Create or spawn from a persistent bot identity in Roster &amp; Crews to persist `BOT_MEMORY.md` across engagements.
                </div>
              ) : (
                <>
                  {(effectiveMemory?.path || resolvedProfile?.memoryFilePath) && (
                    <div className="bf-profile-subagent-meta" style={{ overflowWrap: "anywhere" }}>
                      {effectiveMemory?.path || resolvedProfile?.memoryFilePath}
                    </div>
                  )}

                  <textarea
                    rows={11}
                    className="w6-drawer-textarea w6-mono-textarea"
                    aria-label="BOT_MEMORY.md content"
                    placeholder="# Personal Bot Memory&#10;- Document lessons, project conventions, and guardrails..."
                    value={memoryDraft}
                    onChange={(e) => setMemoryDraft(e.target.value)}
                  />

                  <div className="w6-form-actions">
                    <button
                      type="button"
                      data-testid="save-bot-memory-btn"
                      className="bf-profile-btn primary"
                      disabled={!onSendCommand || busyAction === "save_memory"}
                      onClick={() => void handleSaveMemory()}
                    >
                      <Save size={11} strokeWidth={1.8} />
                      <span>{busyAction === "save_memory" ? "Saving…" : "Save BOT_MEMORY.md"}</span>
                    </button>
                  </div>

                  <div className="w6-l2-stats-box">
                    <div className="bf-profile-section-head">
                      <h4 className="bf-profile-section-title">
                        L2 Memory Facts (`bot:{resolvedProfileId}`)
                      </h4>
                      <span className="bf-profile-subagent-meta">
                        {effectiveMemory?.facts.length ?? memoryFactsCount ?? 0} facts
                      </span>
                    </div>
                    {effectiveMemory && effectiveMemory.facts.length > 0 ? (
                      <ul className="w6-fact-list">
                        {effectiveMemory.facts.slice(0, 12).map((fact) => (
                          <li key={fact.id} className="w6-fact-item">
                            <span className="w6-pill is-subtle">
                              {fact.isStatic ? "static" : fact.kind}
                            </span>
                            <span>{fact.factText}</span>
                          </li>
                        ))}
                      </ul>
                    ) : (
                      <div className="bf-profile-subagent-meta">
                        No consolidated L2 facts stored for this bot yet.
                      </div>
                    )}
                  </div>
                </>
              )}
            </section>
          )}

          {activeTab === "skills" && (
            <section className="bf-profile-section">
              <div className="bf-profile-section-head">
                <h3 className="bf-profile-section-title">Bound Skills (`bf-skill/v1`)</h3>
                <span className="bf-profile-subagent-meta">
                  {resolvedProfileId
                    ? `${boundSkillIds.size} bound`
                    : `${activeSkills.length} active`}
                </span>
              </div>

              {!resolvedProfileId ? (
                <div className="bf-profile-chip-list">
                  {activeSkills.map((skill) => (
                    <span key={skill} className="bf-profile-chip">
                      {skill}
                    </span>
                  ))}
                </div>
              ) : skillsCatalog.length === 0 ? (
                <div className="bf-profile-chip-list">
                  {activeSkills.length === 0 ? (
                    <span className="bf-profile-subagent-meta">
                      No skills found in catalog yet.
                    </span>
                  ) : (
                    activeSkills.map((sid) => (
                      <span key={sid} className="bf-profile-chip">
                        {sid}
                      </span>
                    ))
                  )}
                </div>
              ) : (
                <div className="w6-skill-bind-list">
                  {skillsCatalog.map((skill) => {
                    const isBound = boundSkillIds.has(skill.id) || boundSkillIds.has(skill.slug);
                    const busy = busyAction === `skill:${skill.id}`;
                    return (
                      <div key={skill.id} className={`w6-skill-bind-row ${isBound ? "is-bound" : ""}`.trim()}>
                        <div className="w6-skill-bind-copy">
                          <div className="w6-card-title-group">
                            <strong>{skill.name}</strong>
                            <span className="w6-pill is-subtle">{skill.category}</span>
                            {!skill.enabled && <span className="w6-pill is-subtle">disabled</span>}
                          </div>
                          <div className="bf-profile-subagent-meta">{skill.description}</div>
                        </div>
                        <button
                          type="button"
                          data-testid={`bind-skill-${skill.slug}`}
                          className={`bf-profile-btn ${isBound ? "primary" : ""}`.trim()}
                          disabled={!onSendCommand || busy}
                          onClick={() => void handleToggleSkill(skill.id, isBound)}
                        >
                          {busy ? "…" : isBound ? "Bound" : "Bind"}
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}
            </section>
          )}

          {activeTab === "growth" && (
            <>
              <section className="bf-profile-section">
                <div className="bf-profile-section-head">
                  <h3 className="bf-profile-section-title">Trace-Derived Performance KPIs</h3>
                  <span className="bf-profile-subagent-meta bf-tabular">
                    {costUsd !== undefined ? `$${costUsd.toFixed(4)} project` : `${turns} turns`}
                  </span>
                </div>

                {effectiveMetrics ? (
                  <div className="w6-kpi-grid" data-testid="profile-kpi-grid">
                    <div className="w6-kpi-card">
                      <span>Verified Pass Rate</span>
                      <strong>{Math.round(effectiveMetrics.verifiedPassRate * 100)}%</strong>
                      <small>
                        {effectiveMetrics.verifiedPassCount} pass / {effectiveMetrics.verifiedFailCount} fail
                      </small>
                    </div>
                    <div className="w6-kpi-card">
                      <span>Avg Retries</span>
                      <strong>{effectiveMetrics.avgRetries.toFixed(2)}</strong>
                      <small>{effectiveMetrics.completedTasks}/{effectiveMetrics.totalTasks} tasks</small>
                    </div>
                    <div className="w6-kpi-card">
                      <span>Tool Error Rate</span>
                      <strong>{Math.round(effectiveMetrics.toolErrorRate * 100)}%</strong>
                      <small>
                        {effectiveMetrics.failedToolCalls}/{effectiveMetrics.totalToolCalls} calls
                      </small>
                    </div>
                    <div className="w6-kpi-card">
                      <span>Avg Latency</span>
                      <strong>{Math.round(effectiveMetrics.avgTurnLatencyMs)}ms</strong>
                      <small>${effectiveMetrics.totalCostUsd.toFixed(4)} total</small>
                    </div>
                  </div>
                ) : (
                  <svg
                    className="bf-profile-sparkline"
                    viewBox="0 0 220 36"
                    preserveAspectRatio="none"
                    aria-hidden="true"
                  >
                    <line
                      x1={0}
                      y1={33}
                      x2={220}
                      y2={33}
                      stroke="rgba(169,198,220,0.14)"
                      strokeWidth={1}
                    />
                    <polyline fill="none" stroke="currentColor" strokeWidth={1.6} points={sparkPoints} />
                  </svg>
                )}

                {effectiveMetrics && effectiveMetrics.recentFailurePatterns.length > 0 && (
                  <div className="w6-failure-patterns">
                    <span className="bf-profile-section-title">Recent Failure Patterns</span>
                    <ul>
                      {effectiveMetrics.recentFailurePatterns.map((pat, i) => (
                        <li key={i}>{pat}</li>
                      ))}
                    </ul>
                  </div>
                )}
              </section>

              {resolvedProfileId && (
                <>
                  <section className="bf-profile-section">
                    <div className="bf-profile-section-head">
                      <h3 className="bf-profile-section-title">User Feedback → Evolution</h3>
                      <span className="bf-profile-subagent-meta">Scanner-gated</span>
                    </div>
                    <div className="w6-feedback-composer">
                      <fieldset
                        className="w6-rating-row"
                        aria-label="Feedback rating"
                        style={{ border: 0, padding: 0, margin: 0 }}
                      >
                        {(["positive", "constructive", "corrective"] as const).map((r) => (
                          <button
                            key={r}
                            type="button"
                            aria-pressed={feedbackRating === r}
                            className={`w6-engagement-pill ${feedbackRating === r ? "is-active" : ""}`.trim()}
                            onClick={() => setFeedbackRating(r)}
                          >
                            {r}
                          </button>
                        ))}
                      </fieldset>
                      <textarea
                        rows={3}
                        className="w6-drawer-textarea"
                        data-testid="profile-feedback-input"
                        placeholder="Give persistent feedback to evolve this bot's memory and directives..."
                        value={feedbackMd}
                        onChange={(e) => setFeedbackMd(e.target.value)}
                      />
                      <div className="w6-form-actions">
                        <button
                          type="button"
                          data-testid="submit-profile-feedback-btn"
                          className="bf-profile-btn primary"
                          disabled={!feedbackMd.trim() || !onSendCommand || busyAction === "feedback"}
                          onClick={() => void handleSubmitFeedback()}
                        >
                          <Send size={11} strokeWidth={1.8} />
                          <span>
                            {busyAction === "feedback" ? "Applying…" : "Send Feedback & Evolve"}
                          </span>
                        </button>
                      </div>
                    </div>
                  </section>

                  <section className="bf-profile-section">
                    <div className="bf-profile-section-head">
                      <h3 className="bf-profile-section-title">
                        Feedback &amp; Evolution History ({chronologicalTimeline.length})
                      </h3>
                      {onFetchProfileDetails && (
                        <button
                          type="button"
                          className="btn xs ghost"
                          disabled={detailsLoading}
                          onClick={() => void refreshDetails(resolvedProfileId)}
                        >
                          <RefreshCw size={11} />
                          <span>Refresh</span>
                        </button>
                      )}
                    </div>

                    {chronologicalTimeline.length === 0 ? (
                      <div className="bf-profile-subagent-meta">
                        No feedback or evolution snapshots recorded yet.
                      </div>
                    ) : (
                      <div className="w6-evo-timeline">
                        {chronologicalTimeline.map((entry) => {
                          if (entry.kind === "feedback") {
                            const fb = entry.fb;
                            return (
                              <article key={`fb-${fb.id}`} className="w6-evo-item">
                                <div className="w6-card-head">
                                  <div className="w6-card-title-group">
                                    <span className="w6-pill">{fb.sourceRole.replaceAll("_", " ")}</span>
                                    <span className="w6-pill is-subtle">{fb.rating}</span>
                                  </div>
                                  <span className="bf-profile-subagent-meta">
                                    {new Date(fb.createdAt).toLocaleString()}
                                  </span>
                                </div>
                                <p className="w6-card-desc">{fb.feedbackMd}</p>
                              </article>
                            );
                          }

                          const evo = entry.evo;
                          const isExpanded = expandedEvoId === evo.id;
                          return (
                            <article key={`evo-${evo.id}`} className="w6-evo-item is-evolution" data-testid={`evolution-card-${evo.id}`}>
                              <div className="w6-card-head">
                                <div className="w6-card-title-group">
                                  <Sparkles size={11} strokeWidth={1.8} />
                                  <span className="w6-pill">{evo.triggerKind.replaceAll("_", " ")}</span>
                                  {!evo.scannerSafe && (
                                    <span className="w6-status-badge is-changes_requested">
                                      <Shield size={10} />
                                      <span>scanner blocked</span>
                                    </span>
                                  )}
                                  {evo.regressionFlagged && (
                                    <span className="w6-status-badge is-changes_requested" data-testid={`regression-badge-${evo.id}`}>
                                      <AlertTriangle size={10} />
                                      <span>regression flagged</span>
                                    </span>
                                  )}
                                  {evo.rolledBackAt && (
                                    <span className="w6-pill is-subtle">rolled back</span>
                                  )}
                                </div>
                                <div className="w6-card-actions">
                                  {!evo.rolledBackAt && evo.triggerKind !== "rollback" && onSendCommand && (
                                    <button
                                      type="button"
                                      data-testid={`rollback-evo-${evo.id}`}
                                      className="bf-profile-btn danger"
                                      disabled={busyAction !== null}
                                      onClick={() => void handleRollbackEvolution(evo.id)}
                                    >
                                      {busyAction === `rollback:${evo.id}` ? "Rolling back…" : "Rollback"}
                                    </button>
                                  )}
                                </div>
                              </div>
                              <p className="w6-card-desc">{evo.summary}</p>
                              <button
                                type="button"
                                className="btn xs ghost"
                                onClick={() => setExpandedEvoId(isExpanded ? null : evo.id)}
                              >
                                {isExpanded ? "Hide Diff" : "View Snapshot Diff"}
                              </button>
                              {isExpanded && (
                                <div className="w6-evo-diff">
                                  <div>
                                    <strong>Previous Memory</strong>
                                    <pre className="w6-findings-pre">
                                      {evo.prevSnapshot.botMemoryMd || "(empty)"}
                                    </pre>
                                  </div>
                                  <div>
                                    <strong>Next Memory</strong>
                                    <pre className="w6-findings-pre">
                                      {evo.nextSnapshot.botMemoryMd || "(empty)"}
                                    </pre>
                                  </div>
                                </div>
                              )}
                            </article>
                          );
                        })}
                      </div>
                    )}
                  </section>
                </>
              )}
            </>
          )}
        </div>

        <footer className="bf-profile-footer">
          <div className="bf-profile-actions">
            {agent && (
              <>
                {isPaused ? (
                  <button
                    type="button"
                    className="bf-profile-btn primary"
                    disabled={busyAction !== null}
                    onClick={() => void runAction("resume", () => onResume(agent.id))}
                  >
                    {busyAction === "resume" ? "Resuming..." : "Resume"}
                  </button>
                ) : (
                  <button
                    type="button"
                    className="bf-profile-btn"
                    disabled={busyAction !== null}
                    onClick={() => void runAction("pause", () => onPause(agent.id))}
                  >
                    {busyAction === "pause" ? "Pausing..." : "Pause"}
                  </button>
                )}

                <button
                  type="button"
                  className="bf-profile-btn"
                  title={onSteer ? "Send steering instruction" : "Direct steer preview"}
                  onClick={() => {
                    setActiveTab("identity");
                    setSteerOpen((prev) => !prev);
                  }}
                >
                  Steer
                </button>

                {confirmRetire ? (
                  <button
                    type="button"
                    className="bf-profile-btn danger"
                    disabled={busyAction !== null || isStopped}
                    onClick={() =>
                      void runAction("stop", async () => {
                        await onStop(agent.id);
                        setConfirmRetire(false);
                      })
                    }
                  >
                    {busyAction === "stop" ? "Retiring..." : "Confirm Retire"}
                  </button>
                ) : (
                  <button
                    type="button"
                    className="bf-profile-btn danger"
                    disabled={busyAction !== null || isStopped}
                    onClick={() => setConfirmRetire(true)}
                  >
                    Retire
                  </button>
                )}
              </>
            )}
          </div>

          <button type="button" className="bf-profile-btn" onClick={onClose}>
            Close
          </button>
        </footer>
      </aside>
    </div>
  );
}
