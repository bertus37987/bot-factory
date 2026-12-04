import type {
  AgentRecord,
  ExplicitRouteOverride,
  ProjectRecord,
  ProviderInstanceConfig,
  ProviderInstanceDriver,
  TaskRecord,
  TaskStatus,
  VerificationReportRecord,
} from "@bot-factory/shared";
import {
  Check,
  ChevronRight,
  FileText,
  GitBranch,
  GitMerge,
  Lock,
  MessageSquare,
  Play,
  ShieldCheck,
  SlidersHorizontal,
} from "lucide-react";
import { useState, type JSX } from "react";
import { BotAvatar, resolveBotRole } from "../components/BotAvatars";
import { MarkdownRenderer } from "../components/MarkdownRenderer";
import type { PendingTaskOp, TodoBoardViewProps } from "./todoBoardTypes";
import { formatAgentStatusDe, isDoneStatus, isDispatchablePeer, STATUS_META, toneClass } from "./todoBoardUtils";

export function StatusDot({ status }: { status: TaskStatus }): JSX.Element {
  const tone = STATUS_META[status].tone;
  const color =
    tone === "success"
      ? "var(--status-success-ink)"
      : tone === "active"
        ? "var(--accent-orange)"
        : tone === "warning"
          ? "var(--status-warning-ink)"
          : tone === "danger"
            ? "var(--status-danger-ink)"
            : "var(--ink-faint)";

  return (
    <span
      aria-hidden="true"
      style={{
        width: 8,
        height: 8,
        borderRadius: "var(--radius-pill)",
        background: color,
        display: "inline-block",
        flexShrink: 0,
      }}
    />
  );
}

function TaskStatusIndicator({
  status,
  onClick,
  expanded,
}: {
  status: TaskStatus;
  onClick: () => void;
  expanded: boolean;
}): JSX.Element {
  const meta = STATUS_META[status];
  const isDone = isDoneStatus(status);

  return (
    <button
      type="button"
      className="todo-board-status-indicator"
      onClick={onClick}
      aria-label={`Status: ${meta.label}. Details umschalten`}
      aria-expanded={expanded}
      title={`${meta.label} — klicken zum ${expanded ? "Zuklappen" : "Öffnen"}`}
    >
      {(status === "ready" || status === "backlog") && (
        <span className={`todo-board-ring-idle ${status === "backlog" ? "is-backlog" : ""}`.trim()} />
      )}

      {status === "claimed" && (
        <span className="todo-board-ring-claimed" aria-hidden="true">
          <span className="todo-board-ring-spinner" />
          <span className="todo-board-ring-core" />
        </span>
      )}

      {status === "in_review" && (
        <span className="todo-board-ring-review" aria-hidden="true">
          <svg viewBox="0 0 18 18" className="todo-board-check-svg" aria-hidden="true">
            <circle
              cx="9"
              cy="9"
              r="7.25"
              fill="var(--status-warning-bg)"
              stroke="var(--status-warning-ink)"
              strokeWidth="1.5"
            />
            <path d="M9 2 A7 7 0 0 0 9 16 Z" fill="var(--status-warning-ink)" />
          </svg>
        </span>
      )}

      {status === "blocked" && (
        <span className="todo-board-ring-blocked" aria-hidden="true">
          !
        </span>
      )}

      {isDone && (
        <span key="done-check" className="todo-board-ring-done" aria-hidden="true">
          <svg viewBox="0 0 18 18" className="todo-board-check-svg" aria-hidden="true">
            <circle
              cx="9"
              cy="9"
              r="7.5"
              fill={status === "merged" ? "var(--status-success-ink)" : "var(--status-success-bg)"}
              stroke="var(--status-success-ink)"
              strokeWidth="1.5"
            />
            <path
              className="todo-board-check-path"
              d="M5.4 9.3 L7.9 11.7 L12.8 6.5"
              fill="none"
              stroke={status === "merged" ? "var(--bg-canvas)" : "var(--status-success-ink)"}
              strokeWidth="1.8"
              strokeLinecap="round"
              strokeLinejoin="round"
            />
          </svg>
        </span>
      )}
    </button>
  );
}

interface TodoRowProps {
  project: ProjectRecord;
  task: TaskRecord;
  rowIndex: number;
  expanded: boolean;
  highlighted: boolean;
  assignedBot: AgentRecord | null;
  taskById: Map<string, TaskRecord>;
  dependentCount: number;
  latestVerification: VerificationReportRecord | null;
  dispatchCandidates: AgentRecord[];
  allProjectBots: AgentRecord[];
  providerInstances?: ProviderInstanceConfig[];
  selectedDispatchBotId: string;
  pendingOp: PendingTaskOp | null;
  disabled: boolean;
  onToggleExpand: (taskId: string) => void;
  onJumpToTask: (taskId: string) => void;
  onChangeDispatchBot: (taskId: string, agentId: string) => void;
  onDispatch: (taskId: string, agentId?: string, explicitOverride?: ExplicitRouteOverride) => void;
  onVerify: (taskId: string) => void;
  onMerge: (taskId: string) => void;
  onSelectBot?: (agentId: string) => void;
  onOpenBrowserItem?: TodoBoardViewProps["onOpenBrowserItem"];
}

export function TodoRow({
  project,
  task,
  rowIndex,
  expanded,
  highlighted,
  assignedBot,
  taskById,
  dependentCount,
  latestVerification,
  dispatchCandidates,
  allProjectBots,
  providerInstances = [],
  selectedDispatchBotId,
  pendingOp,
  disabled,
  onToggleExpand,
  onJumpToTask,
  onChangeDispatchBot,
  onDispatch,
  onVerify,
  onMerge,
  onSelectBot,
  onOpenBrowserItem,
}: TodoRowProps): JSX.Element {
  const [overrideOpen, setOverrideOpen] = useState(false);
  const [overrideInstanceId, setOverrideInstanceId] = useState("");
  const [overrideHarness, setOverrideHarness] = useState("");
  const [overrideModel, setOverrideModel] = useState("");

  const buildExplicitOverride = (): ExplicitRouteOverride | undefined => {
    const out: ExplicitRouteOverride = {};
    if (overrideInstanceId) out.providerInstanceId = overrideInstanceId;
    if (overrideHarness) out.harness = overrideHarness as ProviderInstanceDriver;
    if (overrideModel.trim()) out.model = overrideModel.trim();
    return Object.keys(out).length > 0 ? out : undefined;
  };
  const statusMeta = STATUS_META[task.status];
  const assignedMeta = assignedBot ? resolveBotRole(assignedBot) : null;
  const deps = (task.dependsOn ?? []).map((id) => ({ id, depTask: taskById.get(id) ?? null }));
  const unmetDeps = deps.filter((d) => !d.depTask || !isDoneStatus(d.depTask.status));
  const canDispatch = (task.status === "ready" || task.status === "backlog") && unmetDeps.length === 0;
  const canVerify =
    task.status === "in_review" ||
    task.status === "completed" ||
    task.status === "blocked" ||
    task.status === "verified";
  const canMerge = task.status === "verified";
  const suggestedIdleBot = dispatchCandidates[0] ?? null;
  const handoffPath = task.handoffPath;

  const rowClasses = [
    "todo-board-row",
    expanded ? "is-expanded" : "",
    highlighted ? "is-highlight" : "",
    task.status === "merged" ? "is-merged" : "",
    task.status === "verified" ? "is-verified" : "",
  ]
    .filter(Boolean)
    .join(" ");

  const priorityClass =
    task.priority <= 1
      ? "is-p1"
      : task.priority === 2
        ? "is-p2"
        : task.priority >= 4
          ? "is-p4"
          : "";

  const verChipTone =
    latestVerification?.verdict === "pass"
      ? "success"
      : latestVerification?.verdict === "fail"
        ? "danger"
        : "warning";

  const verChipLabel =
    latestVerification?.verdict === "pass"
      ? "BESTANDEN"
      : latestVerification?.verdict === "fail"
        ? "FEHLGESCHLAGEN"
        : "PRÜFUNG NÖTIG";

  return (
    <div
      id={`todo-row-${task.id}`}
      className={rowClasses}
      style={{ animationDelay: `${Math.min(rowIndex, 10) * 24}ms` }}
    >
      <div className="todo-board-row-main">
        <div className="todo-board-row-left">
          <button
            type="button"
            className="todo-board-chevron-btn"
            onClick={() => onToggleExpand(task.id)}
            aria-label={expanded ? `${task.title} zuklappen` : `${task.title} aufklappen`}
            aria-expanded={expanded}
          >
            <ChevronRight
              size={14}
              strokeWidth={1.8}
              className={`todo-board-chevron-icon ${expanded ? "is-open" : ""}`.trim()}
            />
          </button>

          <TaskStatusIndicator
            status={task.status}
            expanded={expanded}
            onClick={() => onToggleExpand(task.id)}
          />

          <button
            type="button"
            className="todo-board-title-btn"
            onClick={() => onToggleExpand(task.id)}
            title={task.title}
          >
            <span className="todo-board-title-text">{task.title}</span>
          </button>

          {task.sourceAnnotationId && (
            <span className="todo-board-pill is-accent" title={`Aus Annotation ${task.sourceAnnotationId} erstellt`}>
              Annotation
            </span>
          )}
        </div>

        <div className="todo-board-row-meta">
          {unmetDeps.length > 0 ? (
            <span
              className="todo-board-pill is-warning"
              title={`Wartet auf ${unmetDeps.length} Voraussetzung${unmetDeps.length === 1 ? "" : "en"}`}
            >
              <Lock size={10} strokeWidth={1.8} />
              <span>
                Blockiert ({unmetDeps.length} Abh.)
              </span>
            </span>
          ) : deps.length > 0 ? (
            <span className="todo-board-pill is-success" title="Alle Voraussetzungen erfüllt">
              <Check size={10} strokeWidth={2} />
              <span>{deps.length} Abh.</span>
            </span>
          ) : null}

          {latestVerification && (
            <span
              className={`todo-board-pill ${toneClass(verChipTone)}`.trim()}
              title={`Letzte Prüfung (${latestVerification.verifierProvider}/${latestVerification.verifierModel}): ${verChipLabel}`}
            >
              <ShieldCheck size={10} strokeWidth={1.8} />
              <span>{verChipLabel}</span>
            </span>
          )}

          {assignedBot && assignedMeta ? (
            <button
              type="button"
              className="todo-board-bot-pill"
              disabled={!onSelectBot}
              onClick={() => onSelectBot?.(assignedBot.id)}
              title={
                onSelectBot
                  ? `Chat mit ${assignedBot.name} öffnen (${assignedMeta.jobTitle})`
                  : `${assignedBot.name} · ${assignedMeta.jobTitle}`
              }
            >
              <BotAvatar
                role={assignedMeta.role}
                size={24}
                active={task.status === "claimed" || assignedBot.status === "working"}
              />
              <span className="todo-board-bot-name">{assignedBot.name}</span>
            </button>
          ) : (
            <span className="todo-board-pill" style={{ color: "var(--ink-faint)" }}>
              Offen
            </span>
          )}

          <span className={`todo-board-priority ${priorityClass}`.trim()}>P{task.priority}</span>

          <span className={`todo-board-pill ${toneClass(statusMeta.tone)}`.trim()}>{statusMeta.label}</span>

          {canDispatch && (
            <button
              type="button"
              className="todo-board-btn is-xs"
              disabled={disabled}
              onClick={() => onDispatch(task.id, selectedDispatchBotId || undefined)}
              title={
                selectedDispatchBotId
                  ? "An gewählten Bot zuweisen"
                  : suggestedIdleBot
                    ? `An ${suggestedIdleBot.name} zuweisen (Auto)`
                    : "Automatisch zuweisen / Bot starten"
              }
            >
              <Play size={10} strokeWidth={1.9} />
              <span>{pendingOp === "dispatch" ? "Startet…" : "Starten"}</span>
            </button>
          )}

          {(task.status === "in_review" || task.status === "completed" || task.status === "blocked") && (
            <button
              type="button"
              className="todo-board-btn is-xs"
              disabled={disabled}
              onClick={() => onVerify(task.id)}
              title="Unabhängige Prüfung starten"
            >
              <ShieldCheck size={10} strokeWidth={1.9} />
              <span>{pendingOp === "verify" ? "Prüft…" : "Prüfen"}</span>
            </button>
          )}

          {canMerge && (
            <button
              type="button"
              className="todo-board-btn is-xs is-success"
              disabled={disabled}
              onClick={() => onMerge(task.id)}
              title="Geprüften Branch in Main mergen"
            >
              <GitMerge size={10} strokeWidth={1.9} />
              <span>{pendingOp === "merge" ? "Merged…" : "Mergen"}</span>
            </button>
          )}
        </div>
      </div>

      {/* Expandable Details Drawer */}
      <div className={`todo-board-drawer-wrap ${expanded ? "is-open" : ""}`.trim()}>
        <div className="todo-board-drawer-inner">
          {expanded && (
            <div className="todo-board-drawer-body">
              <div className="todo-board-spec-box">
                {task.specMd.trim() ? (
                  <MarkdownRenderer content={task.specMd} />
                ) : (
                  <span className="todo-board-spec-empty">Keine Markdown-Spezifikation hinterlegt.</span>
                )}
              </div>

              {(deps.length > 0 || dependentCount > 0) && (
                <div className="todo-board-deps-row">
                  {deps.length > 0 && (
                    <>
                      <span className="todo-board-deps-label">Voraussetzungen:</span>
                      {deps.map((d) => {
                        const met = Boolean(d.depTask && isDoneStatus(d.depTask.status));
                        return (
                          <button
                            key={d.id}
                            type="button"
                            className={`todo-board-dep-btn ${met ? "is-met" : "is-unmet"}`.trim()}
                            onClick={() => d.depTask && onJumpToTask(d.depTask.id)}
                            disabled={!d.depTask}
                            title={
                              d.depTask
                                ? `Zu ${d.depTask.title} springen (${STATUS_META[d.depTask.status].label})`
                                : `Fehlende Voraussetzung ${d.id}`
                            }
                          >
                            {met ? <Check size={10} strokeWidth={2} /> : <Lock size={10} strokeWidth={1.8} />}
                            <span>{d.depTask?.title ?? d.id}</span>
                            <span style={{ opacity: 0.72 }}>[{d.depTask ? STATUS_META[d.depTask.status].label : "fehlt"}]</span>
                          </button>
                        );
                      })}
                    </>
                  )}
                  {dependentCount > 0 && (
                    <span className="todo-board-pill">
                      Blockiert {dependentCount} nachgelagerte Aufgabe{dependentCount === 1 ? "" : "n"}
                    </span>
                  )}
                </div>
              )}

              {latestVerification && (
                <div className="todo-board-verify-box">
                  <div className="todo-board-verify-head">
                    <span className={`todo-board-pill ${toneClass(verChipTone)}`.trim()}>
                      <ShieldCheck size={11} strokeWidth={1.8} />
                      <span>Prüfung: {verChipLabel}</span>
                    </span>
                    <div className="todo-board-verify-meta">
                      <span>
                        {latestVerification.verifierProvider}/{latestVerification.verifierModel}
                      </span>
                      {latestVerification.crossFamily && <span>· Cross-Family</span>}
                      {latestVerification.checks.length > 0 && (
                        <span>
                          · {latestVerification.checks.filter((c) => c.passed).length}/
                          {latestVerification.checks.length} Checks bestanden
                        </span>
                      )}
                    </div>
                  </div>
                  <div className="todo-board-verify-summary">{latestVerification.summary}</div>
                  {latestVerification.findings.length > 0 && (
                    <ul className="todo-board-findings">
                      {latestVerification.findings.map((finding, idx) => (
                        <li key={`${latestVerification.id}-f-${idx}`}>{finding}</li>
                      ))}
                    </ul>
                  )}
                </div>
              )}

              <div className="todo-board-drawer-actions">
                <div className="todo-board-action-group">
                  {(task.status === "ready" || task.status === "backlog") &&
                    (unmetDeps.length === 0 ? (
                      <>
                        <select
                          className="todo-board-select"
                          aria-label={`Bot für ${task.title} wählen`}
                          value={selectedDispatchBotId}
                          disabled={disabled}
                          onChange={(e) => onChangeDispatchBot(task.id, e.target.value)}
                        >
                          <option value="">
                            {suggestedIdleBot
                              ? `Auto (Vorschlag: ${suggestedIdleBot.name})`
                              : "Auto / Bot starten"}
                          </option>
                          {allProjectBots
                            .filter((b) => b.scope === "peer" || b.scope === "sidekick")
                            .map((bot) => {
                              const avail = isDispatchablePeer(bot);
                              return (
                                <option key={bot.id} value={bot.id} disabled={!avail}>
                                  {bot.name} ({formatAgentStatusDe(bot.status)} · {bot.model})
                                </option>
                              );
                            })}
                        </select>
                        <button
                          type="button"
                          className={`todo-board-btn is-xs is-ghost todo-override-toggle ${overrideOpen ? "is-active" : ""}`.trim()}
                          disabled={disabled}
                          aria-expanded={overrideOpen}
                          data-testid={`task-override-toggle-${task.id}`}
                          onClick={() => setOverrideOpen((v) => !v)}
                          title="Modell- oder Harness-Override nur für diesen Start festlegen"
                        >
                          <SlidersHorizontal size={11} strokeWidth={1.7} />
                          <span>Override</span>
                        </button>
                        <button
                          type="button"
                          className="todo-board-btn"
                          disabled={disabled}
                          onClick={() =>
                            onDispatch(
                              task.id,
                              selectedDispatchBotId || undefined,
                              overrideOpen ? buildExplicitOverride() : undefined,
                            )
                          }
                        >
                          <Play size={12} strokeWidth={1.8} />
                          <span>{pendingOp === "dispatch" ? "Startet…" : "Starten"}</span>
                        </button>
                        {overrideOpen && (
                          <div className="todo-override-row" data-testid={`task-override-row-${task.id}`}>
                            <span className="todo-override-label">Nur für diesen Start:</span>
                            <select
                              className="todo-board-select"
                              aria-label="Override Provider-Instanz"
                              value={overrideInstanceId}
                              disabled={disabled}
                              onChange={(e) => setOverrideInstanceId(e.target.value)}
                            >
                              <option value="">Instanz: Bot-Standard</option>
                              {providerInstances.map((inst) => (
                                <option key={inst.id} value={inst.id}>
                                  {inst.label} ({inst.driver})
                                </option>
                              ))}
                            </select>
                            <select
                              className="todo-board-select"
                              aria-label="Override Harness"
                              value={overrideHarness}
                              disabled={disabled}
                              onChange={(e) => setOverrideHarness(e.target.value)}
                            >
                              <option value="">Harness: Auto</option>
                              <option value="claude_cli">Claude Code CLI</option>
                              <option value="codex_cli">Codex CLI</option>
                              <option value="gemini_cli">Gemini CLI</option>
                              <option value="opencode_cli">OpenCode</option>
                              <option value="acp_stdio">Antigravity / ACP</option>
                              <option value="native_http">Native HTTP</option>
                            </select>
                            <input
                              type="text"
                              className="field-input todo-override-model"
                              aria-label="Override Modell"
                              placeholder="Modell-Override…"
                              value={overrideModel}
                              disabled={disabled}
                              onChange={(e) => setOverrideModel(e.target.value)}
                            />
                          </div>
                        )}
                      </>
                    ) : (
                      <button type="button" className="todo-board-btn" disabled>
                        <Lock size={12} strokeWidth={1.8} />
                        <span>
                          Wartet auf {unmetDeps.length} Abh.
                        </span>
                      </button>
                    ))}

                  {task.status === "claimed" && (
                    <button
                      type="button"
                      className="todo-board-btn"
                      disabled
                      title="Prüfung wird freigeschaltet, sobald der Bot Arbeit zur Review einreicht"
                    >
                      <ShieldCheck size={12} strokeWidth={1.8} />
                      <span>Prüfen (Wartet auf Review)</span>
                    </button>
                  )}

                  {canVerify && (
                    <button
                      type="button"
                      className="todo-board-btn"
                      disabled={disabled}
                      onClick={() => onVerify(task.id)}
                    >
                      <ShieldCheck size={12} strokeWidth={1.8} />
                      <span>
                        {pendingOp === "verify"
                          ? "Prüft…"
                          : task.status === "verified"
                            ? "Erneut prüfen"
                            : "Prüfen"}
                      </span>
                    </button>
                  )}

                  {canMerge && (
                    <button
                      type="button"
                      className="todo-board-btn is-success"
                      disabled={disabled}
                      onClick={() => onMerge(task.id)}
                    >
                      <GitMerge size={12} strokeWidth={1.8} />
                      <span>{pendingOp === "merge" ? "Merged…" : "In Main mergen"}</span>
                    </button>
                  )}

                  {handoffPath && onOpenBrowserItem && (
                    <button
                      type="button"
                      className="todo-board-btn"
                      onClick={() =>
                        onOpenBrowserItem(
                          project.id,
                          "doc",
                          handoffPath,
                          handoffPath.split("/").pop() ?? "Handoff",
                        )
                      }
                    >
                      <FileText size={12} strokeWidth={1.8} />
                      <span>Handoff öffnen</span>
                    </button>
                  )}

                  {assignedBot && onSelectBot && (
                    <button
                      type="button"
                      className="todo-board-btn is-ghost"
                      onClick={() => onSelectBot(assignedBot.id)}
                    >
                      <MessageSquare size={12} strokeWidth={1.8} />
                      <span>{assignedBot.name} öffnen</span>
                    </button>
                  )}
                </div>

                {task.worktreeBranch && (
                  <span className="todo-board-branch-tag" title={`Worktree-Branch: ${task.worktreeBranch}`}>
                    <GitBranch size={10} strokeWidth={1.7} style={{ marginRight: 4, verticalAlign: "middle" }} />
                    {task.worktreeBranch}
                  </span>
                )}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}

