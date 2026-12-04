import type {
  AgentRecord,
  BudgetSummaryProjection,
  ProjectEngagementRecord,
  ProjectRecord,
  TaskRecord,
  TeamGoalRecord,
} from "@bot-factory/shared";
import {
  Activity,
  DollarSign,
  EyeOff,
  GitMerge,
  Kanban,
  Layers,
  MessageSquare,
  Plus,
  Users,
} from "lucide-react";
import type { JSX } from "react";
import { resolveBotRole } from "../components/BotAvatars";
import { BotSeal, mapAgentStatusToSealState } from "../components/seals/BotSeal";
import { resolveSealOrder } from "../components/seals/mintSeal";
import type { BotsSubView } from "./BotsTab";

function formatUsd(amount: number): string {
  if (amount > 0 && amount < 0.01) return `$${amount.toFixed(4)}`;
  return `$${amount.toFixed(2)}`;
}

export interface TeamOperationsDeckProps {
  project: ProjectRecord;
  agents: AgentRecord[];
  tasks: TaskRecord[];
  activeGoal: TeamGoalRecord | null;
  activeSubView: BotsSubView;
  activeAgentId: string | null;
  engagements?: ProjectEngagementRecord[];
  activeEngagementId?: string | null;
  onSelectEngagement?: (engagementId: string | null) => void;
  auditPanelOpen?: boolean;
  onToggleAuditPanel?: () => void;
  auditsCount?: number;
  costSummary?: BudgetSummaryProjection | null;
  monogramMode?: boolean;
  onSelectSubView: (view: BotsSubView, agentId?: string | null) => void;
  onInspectBot: (agent: AgentRecord) => void;
}

export function TeamOperationsDeck({
  project,
  agents,
  tasks,
  activeGoal,
  activeSubView,
  activeAgentId,
  engagements = [],
  activeEngagementId = null,
  onSelectEngagement,
  auditPanelOpen = false,
  onToggleAuditPanel,
  auditsCount = 0,
  costSummary,
  monogramMode = false,
  onSelectSubView,
  onInspectBot,
}: TeamOperationsDeckProps): JSX.Element {
  const doneCount = tasks.filter(
    (t) => t.status === "completed" || t.status === "verified" || t.status === "merged",
  ).length;
  const verifiedCount = tasks.filter((t) => t.status === "verified").length;
  const progressPct = tasks.length > 0 ? Math.round((doneCount / tasks.length) * 100) : 0;

  const projectUsd =
    costSummary?.byProjectUsd?.[project.id] ?? costSummary?.globalDailyUsd ?? 0;
  const budgetCap =
    activeGoal?.budgetUsd ??
    costSummary?.globalDailyHardUsd ??
    costSummary?.globalDailySoftUsd ??
    null;

  const orderedAgents = [...agents].sort((a, b) => {
    const rank = (ag: AgentRecord) =>
      ag.scope === "project" ? 0 : ag.scope === "verifier" ? 1 : ag.scope === "peer" ? 2 : 3;
    return rank(a) - rank(b);
  });

  const activeEngagement = engagements.find((e) => e.id === activeEngagementId) ?? null;
  const chatActive = activeSubView === "chat_group" || activeSubView === "chat_single";

  return (
    <section className="team-ops-deck" aria-label="Team Operations Deck">
      <div className="team-ops-top">
        <div className="team-ops-heading">
          <span className="team-ops-eyebrow">
            {activeGoal
              ? `PM Goal · ${activeGoal.status}`
              : activeEngagement
                ? `${project.name} · ${activeEngagement.name} (${activeEngagement.role})`
                : `${project.name} · Team Operations`}
          </span>
          <h2
            className="team-ops-goal-title"
            title={activeGoal?.goal ?? project.name}
          >
            {activeGoal ? activeGoal.goal : `${project.name} Engineering Team`}
          </h2>
        </div>

        <div className="team-ops-telemetry">
          {onToggleAuditPanel && (
            <button
              type="button"
              data-testid="toggle-cross-team-audit-btn"
              className={`w6-deck-pill-btn ${auditPanelOpen ? "is-active" : ""}`.trim()}
              onClick={onToggleAuditPanel}
              title="Blind Cross-Team Audit"
            >
              <EyeOff size={11} strokeWidth={1.7} />
              <span>Audit{auditsCount > 0 ? ` (${auditsCount})` : ""}</span>
            </button>
          )}
          <span
            className="team-ops-budget"
            data-testid="team-ops-spend-pill"
            title={
              costSummary?.killSwitchActive
                ? "Budget kill-switch active"
                : "Project & daily spend telemetry"
            }
            style={
              costSummary?.killSwitchActive
                ? {
                    borderColor: "var(--status-danger-border)",
                    color: "var(--status-danger-ink)",
                    background: "var(--status-danger-bg)",
                  }
                : undefined
            }
          >
            <DollarSign size={11} strokeWidth={1.7} />
            <span>
              {formatUsd(projectUsd)}
              {budgetCap !== null ? ` / ${formatUsd(budgetCap)}` : ""}
            </span>
          </span>
        </div>
      </div>

      {/* Multi-Team Engagement Switcher */}
      <div className="w6-engagement-bar" role="tablist" aria-label="Project teams">
        {engagements.length > 0 && (
          <button
            type="button"
            role="tab"
            aria-selected={activeEngagementId === null}
            className={`w6-engagement-pill ${activeEngagementId === null ? "is-active" : ""}`.trim()}
            onClick={() => onSelectEngagement?.(null)}
          >
            <span>All Teams</span>
          </button>
        )}
        {engagements.map((eng) => {
          const isSelected = activeEngagementId === eng.id;
          return (
            <button
              key={eng.id}
              type="button"
              role="tab"
              aria-selected={isSelected}
              data-testid={`engagement-pill-${eng.id}`}
              className={`w6-engagement-pill ${isSelected ? "is-active" : ""}`.trim()}
              onClick={() => onSelectEngagement?.(eng.id)}
            >
              <span>{eng.name}</span>
              <span className="w6-engagement-role">{eng.role}</span>
            </button>
          );
        })}
        <button
          type="button"
          data-testid="assign-team-shortcut-btn"
          className="w6-engagement-pill is-add"
          onClick={() => onSelectSubView("roster")}
          title="Assign a persistent crew to this project"
        >
          <Plus size={11} strokeWidth={1.8} />
          <span>Assign Team</span>
        </button>
      </div>

      <div className="team-ops-progress">
        <div
          className="team-ops-progress-track"
          role="progressbar"
          aria-label="Goal task progress"
          aria-valuemin={0}
          aria-valuemax={Math.max(1, tasks.length)}
          aria-valuenow={doneCount}
        >
          <div
            className={`team-ops-progress-fill ${progressPct === 100 && tasks.length > 0 ? "is-verified" : ""}`.trim()}
            style={{ width: `${progressPct}%` }}
          />
        </div>
        <span className="team-ops-progress-meta">
          {doneCount}/{tasks.length} tasks
        </span>
      </div>

      <div className="team-ops-bottom">
        <ul
          className="team-ops-seals"
          aria-label="Project specialist seals"
          style={{ listStyle: "none", margin: 0, padding: 0 }}
        >
          {orderedAgents.map((agent) => {
            const roleMeta = resolveBotRole(agent);
            const sealState = mapAgentStatusToSealState(agent.status);
            const isSelected = activeSubView === "chat_single" && activeAgentId === agent.id;
            return (
              <li key={agent.id} style={{ display: "inline-flex" }}>
                <button
                  type="button"
                  data-testid={`specialist-seal-${agent.id}`}
                  className={`team-ops-seal-btn ${isSelected ? "active" : ""}`.trim()}
                  onClick={() => onInspectBot(agent)}
                  title={`Inspect ${agent.name} (${roleMeta.jobTitle} · ${agent.status.replaceAll("_", " ")})`}
                >
                  <BotSeal
                    order={resolveSealOrder(agent)}
                    seed={agent.id}
                    name={agent.name}
                    roleLabel={roleMeta.jobTitle}
                    state={sealState}
                    size={26}
                    specialistCount={orderedAgents.length}
                    monogramMode={monogramMode}
                    decorative
                  />
                  <span>{agent.name}</span>
                  <span className="mono-tag" style={{ fontSize: "var(--text-2xs)" }}>
                    {roleMeta.jobTitle}
                  </span>
                </button>
              </li>
            );
          })}
        </ul>

        <nav className="team-ops-links" aria-label="Team views">
          <button
            type="button"
            className={`team-ops-link ${chatActive ? "active" : ""}`.trim()}
            onClick={() => onSelectSubView("chat_group", null)}
          >
            <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
              <MessageSquare size={11} strokeWidth={1.6} />
              <span>Team Chat</span>
            </span>
          </button>
          <button
            type="button"
            className={`team-ops-link ${activeSubView === "board" ? "active" : ""}`.trim()}
            onClick={() => onSelectSubView("board")}
          >
            <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
              <Kanban size={11} strokeWidth={1.6} />
              <span>Task Board ({tasks.length})</span>
            </span>
          </button>
          <button
            type="button"
            className={`team-ops-link ${activeSubView === "roster" ? "active" : ""}`.trim()}
            onClick={() => onSelectSubView("roster")}
          >
            <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
              <Users size={11} strokeWidth={1.6} />
              <span>Roster &amp; Crews</span>
            </span>
          </button>
          <button
            type="button"
            className={`team-ops-link ${activeSubView === "traces" ? "active" : ""}`.trim()}
            onClick={() => onSelectSubView("traces")}
          >
            <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
              <Activity size={11} strokeWidth={1.6} />
              <span>Traces</span>
            </span>
          </button>
          <button
            type="button"
            className={`team-ops-link ${activeSubView === "checkpoints" ? "active" : ""}`.trim()}
            onClick={() => onSelectSubView("checkpoints")}
          >
            <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
              <GitMerge size={11} strokeWidth={1.6} />
              <span>Checkpoints{verifiedCount > 0 ? ` (${verifiedCount})` : ""}</span>
            </span>
          </button>
          <button
            type="button"
            className={`team-ops-link ${activeSubView === "selfmod" ? "active" : ""}`.trim()}
            onClick={() => onSelectSubView("selfmod")}
          >
            <span style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
              <Layers size={11} strokeWidth={1.6} />
              <span>Self-Mod</span>
            </span>
          </button>
        </nav>
      </div>
    </section>
  );
}
