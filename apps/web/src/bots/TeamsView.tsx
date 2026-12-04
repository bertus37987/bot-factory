import type {
  AgentRecord,
  EscalationRecord,
  MergeQueueEntry,
  ProjectEngagementRecord,
  ProjectRecord,
  TaskRecord,
  TimelineItem,
} from "@bot-factory/shared";
import { Clock, GitMerge, Menu, Sparkles } from "lucide-react";
import { useCallback, useEffect, useMemo, useState, type JSX } from "react";
import { BotAvatar, resolveBotRole } from "../components/BotAvatars";
import { assignDistinctPlanets } from "../components/PlanetAvatar";
import { EngagementSwitcher } from "./EngagementSwitcher";

/**
 * Engineering Teams surface (Ref 2 / image-2.png):
 * Single clean header (`Engineering Teams  N Bots · M aktiv` + `Alle pausieren`)
 * and stacked surface-block cards for Working (3-line tool log + durations),
 * Needs-You (inline `Freigeben` / `Ablehnen`), and Idle (`ruht`) with
 * Solar System PlanetAvatars + state-aware eyes.
 */

const ACTIVE_STATUSES: ReadonlySet<AgentRecord["status"]> = new Set([
  "working",
  "debating",
  "requires_action",
  "waiting_review",
]);

const OPEN_TASK_STATUSES: ReadonlySet<TaskRecord["status"]> = new Set([
  "claimed",
  "in_review",
  "blocked",
  "awaiting_human",
]);

const RUNNING_TASK_STATUSES: ReadonlySet<TaskRecord["status"]> = new Set(["claimed", "in_review"]);

const ESCALATION_KIND_LABEL: Record<EscalationRecord["kind"], string> = {
  decision: "Entscheidung",
  pr_merge: "Merge-Freigabe",
  permission: "Berechtigung",
  report_fyi: "Info",
  merge_approval: "Freigabe · Merge",
  verifier_needs_human: "Prüfung",
  unknown_admission: "Unklare Sitzung",
  budget_breach: "Budget",
  mission_blocked: "Mission blockiert",
};

const RISK_LABEL: Record<EscalationRecord["riskTier"], string> = {
  low: "Risiko niedrig",
  medium: "Risiko mittel",
  high: "Risiko hoch",
  critical: "Risiko kritisch",
};

function formatStepDuration(ms: number): string {
  if (ms < 10_000) return `${(ms / 1000).toFixed(1).replace(".", ",")} s`;
  if (ms < 60_000) return `${Math.round(ms / 1000)} s`;
  const total = Math.floor(ms / 1000);
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

function formatElapsed(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  if (total < 60) return `${total} s`;
  const minutes = Math.floor(total / 60);
  if (minutes < 60) return `${minutes}:${String(total % 60).padStart(2, "0")}`;
  return `${Math.floor(minutes / 60)}:${String(minutes % 60).padStart(2, "0")}:${String(total % 60).padStart(2, "0")}`;
}

function formatClockMinute(epochMs: number): string {
  const date = new Date(epochMs);
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

function stepStatusLabel(status: TimelineItem["toolStatus"]): string {
  if (status === "failed") return "fehlgeschlagen";
  if (status === "completed") return "fertig";
  return "läuft";
}

function stepStatusGlyph(status: TimelineItem["toolStatus"]): string {
  if (status === "failed") return "✕";
  if (status === "completed") return "✓";
  return "›";
}

function stepTitle(step: TimelineItem): string {
  const title = step.title?.trim();
  const path = step.filePath?.trim();
  if (title && path && !title.includes(path)) return `${title} ${path}`;
  if (title) return title;
  if (path) return path;
  const firstLine = step.content.trim().split("\n")[0]?.trim() ?? "";
  return firstLine.length > 72 ? `${firstLine.slice(0, 71)}…` : firstLine;
}

function stepDurationLabel(step: TimelineItem, now: number): string | null {
  if (typeof step.durationMs === "number") return formatStepDuration(step.durationMs);
  if (typeof step.startedAt === "number") {
    const end = typeof step.finishedAt === "number" ? step.finishedAt : now;
    return formatStepDuration(Math.max(0, end - step.startedAt));
  }
  return null;
}

function statusRank(agent: AgentRecord): number {
  if (agent.status === "working" || agent.status === "debating") return 0;
  if (agent.status === "requires_action" || agent.status === "waiting_review") return 1;
  if (agent.status === "idle") return 3;
  return 2;
}

interface BotRow {
  agent: AgentRecord;
  escalation: EscalationRecord | null;
  task: TaskRecord | null;
  steps: TimelineItem[];
  role: ReturnType<typeof resolveBotRole>;
}

function resolveInlineDecisions(escalation: EscalationRecord): {
  approve: string;
  deny: string;
  recommendedLabel: string | null;
  consequence: string | null;
} {
  const options = escalation.options?.length ? escalation.options : escalation.report?.options ?? [];
  const recommendedId = escalation.recommendedOption ?? escalation.report?.recommendation?.optionId ?? null;
  const recommendedOpt = recommendedId
    ? options.find((option) => option.id === recommendedId) ?? null
    : null;
  const primary = recommendedOpt ?? options[0] ?? null;
  const secondary = options.find((option) => option.id !== primary?.id) ?? null;
  const isMerge = escalation.kind === "merge_approval" || escalation.kind === "pr_merge";
  const approve = primary?.id ?? (isMerge ? "approve_merge" : "allow_once");
  const deny = secondary?.id ?? (isMerge ? "reject_merge" : "deny");
  const recommendedLabel = recommendedOpt?.label?.trim() || null;
  // Typed options carry `description`, legacy report options carry `summary`.
  const optionCopy = (option: (typeof options)[number] | null): string | null => {
    if (!option) return null;
    const copy = "summary" in option ? option.summary : option.description;
    return copy?.trim() || null;
  };
  const consequence =
    optionCopy(primary) || escalation.report?.recommendation?.rationale?.trim() || null;
  return { approve, deny, recommendedLabel, consequence };
}

export interface TeamsViewProps {
  project: ProjectRecord;
  agents: AgentRecord[];
  allProjectAgents?: AgentRecord[];
  engagements?: ProjectEngagementRecord[];
  activeEngagementId?: string | null;
  onSelectEngagement?: (engagementId: string | null) => void;
  mergeQueue?: MergeQueueEntry[];
  onOpenMergeQueue?: () => void;
  tasks: TaskRecord[];
  timelinesByAgent: Record<string, TimelineItem[]>;
  escalations?: EscalationRecord[];
  drawerOpen?: boolean;
  onToggleDrawer?: () => void;
  onSelectBot: (agentId: string) => void;
  onOpenTeamChat: () => void;
  onOpenBoard?: () => void;
  onPauseAll?: () => Promise<void>;
  onResumeAll?: () => Promise<void>;
  onRespondEscalation: (escalationId: string, decision: string) => Promise<void>;
  onDecideEscalation?: (escalationId: string, decision: string, customReply?: string) => Promise<void>;
  onSnoozeEscalation?: (escalationId: string, snoozeUntil: number) => Promise<void>;
}

export function TeamsView({
  project,
  agents,
  allProjectAgents,
  engagements = [],
  activeEngagementId = null,
  onSelectEngagement,
  mergeQueue = [],
  onOpenMergeQueue,
  tasks,
  timelinesByAgent,
  escalations = [],
  drawerOpen = true,
  onToggleDrawer,
  onSelectBot,
  onOpenTeamChat,
  onOpenBoard,
  onPauseAll,
  onResumeAll,
  onRespondEscalation,
  onDecideEscalation,
  onSnoozeEscalation,
}: TeamsViewProps): JSX.Element {
  const [now, setNow] = useState(() => Date.now());
  const [pendingDecision, setPendingDecision] = useState<string | null>(null);
  const [expandedStepsByAgent, setExpandedStepsByAgent] = useState<Record<string, boolean>>({});
  const [replyByEscalation, setReplyByEscalation] = useState<Record<string, string>>({});
  const [bulkBusy, setBulkBusy] = useState(false);

  const rows = useMemo<BotRow[]>(() => {
    const actionableEscalations = escalations.filter(
      (escalation) =>
        // Snoozed escalations stay `pending` and carry a `snoozeUntil` in the future.
        escalation.state === "pending" &&
        (!escalation.projectId || escalation.projectId === project.id),
    );
    return agents
      .map((agent) => {
        const agentTasks = tasks.filter(
          (task) => task.assignedAgentId === agent.id && OPEN_TASK_STATUSES.has(task.status),
        );
        const task =
          agentTasks.find((candidate) => RUNNING_TASK_STATUSES.has(candidate.status)) ?? agentTasks[0] ?? null;
        const turnStart = agent.turnStartedAt ?? null;
        const steps = (timelinesByAgent[agent.id] ?? [])
          .filter((item) => item.kind === "tool_call")
          .filter((item) => turnStart === null || item.createdAt >= turnStart - 1000)
          .sort((a, b) => a.createdAt - b.createdAt);
        const owned = actionableEscalations
          .filter((escalation) => escalation.agentId === agent.id)
          .sort((a, b) => (a.expiresAt ?? Number.MAX_SAFE_INTEGER) - (b.expiresAt ?? Number.MAX_SAFE_INTEGER));
        return {
          agent,
          escalation: owned[0] ?? null,
          task,
          steps,
          role: resolveBotRole(agent),
        };
      })
      .sort((a, b) => statusRank(a.agent) - statusRank(b.agent));
  }, [agents, tasks, timelinesByAgent, escalations, project.id]);

  const activeCount = useMemo(
    () => agents.filter((agent) => ACTIVE_STATUSES.has(agent.status)).length,
    [agents],
  );
  const anyPaused = useMemo(
    () => agents.some((agent) => agent.status === "paused"),
    [agents],
  );
  const allPaused = useMemo(
    () => agents.length > 0 && agents.every((agent) => agent.status === "paused" || agent.status === "stopped"),
    [agents],
  );
  const live = useMemo(
    () => rows.some((row) => ACTIVE_STATUSES.has(row.agent.status) || row.escalation !== null),
    [rows],
  );
  const agentPlanetById = useMemo(() => {
    const ordered = [...agents].sort((a, b) => a.id.localeCompare(b.id));
    return assignDistinctPlanets(
      ordered,
      (a) => a.id,
      (a) => `${a.id}:${a.name}`,
      [],
    );
  }, [agents]);

  useEffect(() => {
    if (!live) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [live]);

  const respond = useCallback(
    (escalationId: string, decision: string) => {
      const reply = replyByEscalation[escalationId]?.trim();
      setPendingDecision(`${escalationId}:${decision}`);
      const fn = onDecideEscalation
        ? () => onDecideEscalation(escalationId, decision, reply || undefined)
        : () => onRespondEscalation(escalationId, decision);
      void fn().finally(() => {
        setPendingDecision(null);
        setReplyByEscalation((prev) => {
          if (!(escalationId in prev)) return prev;
          const next = { ...prev };
          delete next[escalationId];
          return next;
        });
      });
    },
    [onDecideEscalation, onRespondEscalation, replyByEscalation],
  );

  const snooze = useCallback(
    (escalationId: string) => {
      if (!onSnoozeEscalation) return;
      setPendingDecision(`${escalationId}:snooze`);
      void onSnoozeEscalation(escalationId, Date.now() + 15 * 60_000).finally(() =>
        setPendingDecision(null),
      );
    },
    [onSnoozeEscalation],
  );

  const poolAgents = allProjectAgents && allProjectAgents.length > 0 ? allProjectAgents : agents;
  const activeMergeEntries = useMemo(
    () => mergeQueue.filter((entry) => entry.status !== "merged"),
    [mergeQueue],
  );
  const mergeSummary = useMemo(() => {
    let queued = 0;
    let rebasing = 0;
    let conflicts = 0;
    for (const entry of activeMergeEntries) {
      if (entry.status === "queued" || entry.status === "merging") queued += 1;
      else if (entry.status === "rebasing") rebasing += 1;
      else if (entry.status === "conflict" || entry.status === "failed") conflicts += 1;
    }
    return { queued, rebasing, conflicts };
  }, [activeMergeEntries]);

  const handleBulkPauseOrResume = useCallback(() => {
    if (bulkBusy) return;
    const fn = allPaused && anyPaused ? onResumeAll : onPauseAll;
    if (!fn) return;
    setBulkBusy(true);
    void fn().finally(() => setBulkBusy(false));
  }, [allPaused, anyPaused, bulkBusy, onPauseAll, onResumeAll]);

  return (
    <div className="teams-page" data-testid="teams-view">
      <header className="teams-head">
        <div className="teams-head-copy">
          {onToggleDrawer && (
            <button
              type="button"
              className="header-icon-btn drawer-toggle-btn"
              onClick={onToggleDrawer}
              aria-expanded={drawerOpen}
              aria-label={drawerOpen ? "Unterhaltungen schließen" : "Unterhaltungen öffnen"}
              title="Unterhaltungen umschalten"
            >
              <Menu size={16} strokeWidth={1.8} />
            </button>
          )}
          <h1 className="teams-title">Engineering Teams</h1>
          <span className="teams-sub">
            {agents.length} {agents.length === 1 ? "Bot" : "Bots"} · {activeCount} aktiv
          </span>
        </div>

        <div className="teams-head-actions">
          <nav className="teams-nav-links" aria-label="Team-Navigation">
            <button type="button" className="teams-link" onClick={onOpenTeamChat}>
              Team-Chat
            </button>
            {onOpenBoard && (
              <button type="button" className="teams-link" onClick={onOpenBoard}>
                Aufgaben
              </button>
            )}
          </nav>
          {(onPauseAll || onResumeAll) && agents.length > 0 && (
            <button
              type="button"
              className="teams-pause-all-btn"
              disabled={bulkBusy}
              onClick={handleBulkPauseOrResume}
            >
              {allPaused && anyPaused ? "Alle fortsetzen" : "Alle pausieren"}
            </button>
          )}
        </div>
      </header>

      <EngagementSwitcher
        engagements={engagements}
        agents={poolAgents}
        activeEngagementId={activeEngagementId}
        onSelectEngagement={onSelectEngagement}
        ariaLabel="Projekt-Teams"
        showActiveCount
      />

      {activeMergeEntries.length > 0 && (
        <div
          className={`teams-merge-queue-bar ${mergeSummary.conflicts > 0 ? "has-conflict" : ""}`.trim()}
          role="status"
          data-testid="teams-merge-queue-bar"
        >
          <GitMerge size={13} strokeWidth={1.8} aria-hidden="true" />
          <span className="teams-merge-queue-label">Merge-Queue</span>
          <span className="teams-merge-queue-stats bf-tabular">
            {[
              mergeSummary.queued > 0 ? `${mergeSummary.queued} wartend` : null,
              mergeSummary.rebasing > 0 ? `${mergeSummary.rebasing} Rebase` : null,
              mergeSummary.conflicts > 0 ? `${mergeSummary.conflicts} Konflikt` : null,
            ]
              .filter(Boolean)
              .join(" · ") || `${activeMergeEntries.length} aktiv`}
          </span>
          {(onOpenMergeQueue || onOpenBoard) && (
            <button
              type="button"
              className="teams-link teams-merge-queue-link"
              onClick={() => (onOpenMergeQueue ? onOpenMergeQueue() : onOpenBoard?.())}
            >
              Queue öffnen
            </button>
          )}
        </div>
      )}

      {rows.length === 0 ? (
        <div className="teams-empty-card">
          <p className="teams-empty">Noch keine Bots in diesem Team.</p>
        </div>
      ) : (
        <ul className="teams-list">
          {rows.map((row) => {
            const { agent, escalation, task, steps, role } = row;
            const active = agent.status === "working" || agent.status === "debating";
            const runtime =
              typeof agent.turnStartedAt === "number" ? Math.max(0, now - agent.turnStartedAt) : null;
            const isExpanded = Boolean(expandedStepsByAgent[agent.id]);
            const visibleSteps = isExpanded ? steps : steps.slice(-3);
            const hiddenCount = Math.max(0, steps.length - visibleSteps.length);
            const deadline =
              typeof escalation?.expiresAt === "number" ? escalation.expiresAt - now : null;
            const decisions = escalation ? resolveInlineDecisions(escalation) : null;
            const lastRunAt = agent.updatedAt ? formatClockMinute(agent.updatedAt) : null;
            const taskLine =
              task?.title ??
              (agent.lastSummary
                ? lastRunAt
                  ? `Letzter Lauf ${lastRunAt} · ${agent.lastSummary}`
                  : `Letzter Lauf · ${agent.lastSummary}`
                : "Bereit für neue Aufgaben");
            const roleLine = escalation
              ? [ESCALATION_KIND_LABEL[escalation.kind], RISK_LABEL[escalation.riskTier]].join(" · ")
              : role.jobTitle;
            const showRole = roleLine.toLowerCase() !== agent.name.trim().toLowerCase();

            return (
              <li key={agent.id} className="teams-item">
                <div
                  className="teams-row"
                  data-state={escalation ? "needs" : active ? "working" : "idle"}
                  data-testid={`teams-row-${agent.id}`}
                >
                  <BotAvatar
                    planet={agentPlanetById[agent.id]}
                    role={role.role}
                    size={36}
                    live={ACTIVE_STATUSES.has(agent.status) || escalation !== null}
                    agentStatus={escalation ? "requires_action" : agent.status}
                    seed={agent.id}
                    decorative
                  />
                  <div className="teams-row-body">
                    <div className="teams-row-head">
                      <button
                        type="button"
                        className="teams-name"
                        onClick={() => onSelectBot(agent.id)}
                        title={`${agent.name} öffnen`}
                      >
                        {agent.name}
                      </button>
                      {showRole && <span className="teams-role">{roleLine}</span>}
                      {escalation ? (
                        <span className="teams-flag">
                          <span>
                            {escalation.snoozeUntil && escalation.snoozeUntil > now
                              ? `zurückgestellt · ${formatClockMinute(escalation.snoozeUntil)}`
                              : "braucht dich"}
                          </span>
                          {deadline !== null && (
                            <span
                              className="teams-flag-time bf-tabular"
                              title={
                                typeof escalation.expiresAt === "number"
                                  ? `Frist ${formatClockMinute(escalation.expiresAt)}`
                                  : undefined
                              }
                            >
                              {deadline > 0 ? formatElapsed(deadline) : "abgelaufen"}
                            </span>
                          )}
                        </span>
                      ) : (
                        <span className="teams-runtime">
                          <span className="teams-visually-hidden">{`Status ${agent.name}: `}</span>
                          {active && (
                            <span className="teams-dots" aria-hidden="true">
                              ···
                            </span>
                          )}
                          {runtime !== null ? (
                            <span className="teams-runtime-value bf-tabular">{formatElapsed(runtime)}</span>
                          ) : active ? null : (
                            <span className="teams-runtime-pill">
                              {agent.status === "paused" ? "pausiert" : "ruht"}
                            </span>
                          )}
                        </span>
                      )}
                    </div>

                    <p
                      className="teams-task"
                      title={escalation ? escalation.title : taskLine}
                      data-testid={`teams-task-${agent.id}`}
                    >
                      {escalation ? escalation.summary : taskLine}
                    </p>

                    {escalation && decisions ? (
                      <div className="teams-decide" data-testid={`teams-decide-${escalation.id}`}>
                        <div className="teams-decide-main">
                          <div className="teams-decide-badges">
                            <span className="teams-kind-pill">
                              {ESCALATION_KIND_LABEL[escalation.kind]}
                            </span>
                            {decisions.recommendedLabel && (
                              <span className="teams-decide-rec">
                                <Sparkles size={11} strokeWidth={1.8} aria-hidden="true" />
                                <span>Empfohlen: {decisions.recommendedLabel}</span>
                              </span>
                            )}
                          </div>
                          <span className="teams-decide-copy">
                            {decisions.consequence ?? escalation.title}
                          </span>
                        </div>
                        <div className="teams-decide-controls">
                          <input
                            type="text"
                            className="teams-decide-reply"
                            aria-label={`Antwort an ${agent.name}`}
                            placeholder="Antwort (optional)…"
                            value={replyByEscalation[escalation.id] ?? ""}
                            disabled={pendingDecision !== null}
                            onChange={(e) =>
                              setReplyByEscalation((prev) => ({
                                ...prev,
                                [escalation.id]: e.target.value,
                              }))
                            }
                            onKeyDown={(e) => {
                              if (e.key === "Enter" && !e.shiftKey) {
                                e.preventDefault();
                                respond(escalation.id, decisions.approve);
                              }
                            }}
                          />
                          <span className="teams-decide-actions">
                            <button
                              type="button"
                              className="teams-btn is-ghost"
                              disabled={pendingDecision !== null}
                              onClick={() => respond(escalation.id, decisions.deny)}
                            >
                              Ablehnen
                            </button>
                            {onSnoozeEscalation && (
                              <button
                                type="button"
                                className="teams-btn is-ghost"
                                disabled={pendingDecision !== null}
                                onClick={() => snooze(escalation.id)}
                                title="Um 15 Minuten zurückstellen"
                              >
                                <Clock size={11} strokeWidth={1.7} aria-hidden="true" />
                                <span>Später</span>
                              </button>
                            )}
                            <button
                              type="button"
                              className="teams-btn is-primary"
                              disabled={pendingDecision !== null}
                              onClick={() => respond(escalation.id, decisions.approve)}
                            >
                              Freigeben
                            </button>
                          </span>
                        </div>
                      </div>
                    ) : visibleSteps.length > 0 ? (
                      <div className="teams-log-box">
                        <ol className="teams-log-steps">
                          {visibleSteps.map((step) => (
                            <li key={step.id} className="teams-log-step">
                              <span
                                className="teams-log-glyph"
                                data-state={step.toolStatus ?? "pending"}
                                aria-hidden="true"
                              >
                                {stepStatusGlyph(step.toolStatus)}
                              </span>
                              <span className="teams-visually-hidden">
                                {stepStatusLabel(step.toolStatus)}
                              </span>
                              <span className="teams-log-title">{stepTitle(step)}</span>
                              <span className="teams-log-dur bf-tabular">
                                {stepDurationLabel(step, now) ?? "—"}
                              </span>
                            </li>
                          ))}
                        </ol>
                        {(hiddenCount > 0 || isExpanded) && steps.length > 3 && (
                          <button
                            type="button"
                            className="teams-log-expand"
                            onClick={() =>
                              setExpandedStepsByAgent((prev) => ({
                                ...prev,
                                [agent.id]: !isExpanded,
                              }))
                            }
                          >
                            {isExpanded ? "Weniger anzeigen" : `+${hiddenCount} weitere Schritte`}
                          </button>
                        )}
                      </div>
                    ) : null}
                  </div>
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
