import type { AgentRecord, TaskRecord, VerificationReportRecord } from "@bot-factory/shared";
import {
  AlertCircle,
  Check,
  CheckCircle2,
  ChevronRight,
  Layers,
  ListChecks,
  Plus,
  Sparkles,
  Target,
  Users,
  X,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState, type FormEvent, type JSX } from "react";
import { BotAvatar, JobTitlePill, resolveBotRole } from "../components/BotAvatars";
import { StatusDot, TodoRow } from "./TodoRow";
import type { PendingTaskOp, TodoBoardViewProps, TodoFilterMode, TodoViewMode } from "./todoBoardTypes";
import {
  FILTER_OPTIONS,
  formatAgentStatusDe,
  isDoneStatus,
  isDispatchablePeer,
  matchesFilter,
  PRIORITY_LABELS,
  sortTasks,
  STATUS_GROUPS,
} from "./todoBoardUtils";
import "./TodoBoardView.css";

export type { TodoBoardViewProps, TodoCreateInput, TodoFilterMode, TodoViewMode } from "./todoBoardTypes";

export function TodoBoardView(props: TodoBoardViewProps): JSX.Element {
  const {
    project,
    tasks: rawTasks,
    agents,
    goals,
    verifications,
    activeEngagementId = null,
    activeEngagement = null,
    providerInstances = [],
    busyAction = false,
    onCreateTask,
    onDispatchTask,
    onVerifyTask,
    onMergeTask,
    onTriageTask,
    onSelectBot,
    onOpenBrowserItem,
  } = props;

  const tasks = useMemo(
    () =>
      activeEngagementId
        ? rawTasks.filter((t) => t.engagementId === activeEngagementId)
        : rawTasks,
    [rawTasks, activeEngagementId],
  );

  const [viewMode, setViewMode] = useState<TodoViewMode>("all");
  const [filterMode, setFilterMode] = useState<TodoFilterMode>("all");
  const [triageAssignByTask, setTriageAssignByTask] = useState<Record<string, string>>({});

  // Quick-add state
  const [title, setTitle] = useState("");
  const [priority, setPriority] = useState<number>(3);
  const [quickBotId, setQuickBotId] = useState<string>("");
  const [specMd, setSpecMd] = useState("");
  const [dependsOn, setDependsOn] = useState<string[]>([]);
  const [showSpecDrawer, setShowSpecDrawer] = useState(false);
  const [submitting, setSubmitting] = useState(false);

  // Row & group interaction state
  const [expandedIds, setExpandedIds] = useState<Set<string>>(() => new Set());
  const [completedOpenOverride, setCompletedOpenOverride] = useState<boolean | null>(null);
  const [collapsedSections, setCollapsedSections] = useState<Record<string, boolean>>({});
  const [dispatchBotByTask, setDispatchBotByTask] = useState<Record<string, string>>({});
  const [pendingByTask, setPendingByTask] = useState<Record<string, PendingTaskOp>>({});
  const [highlightedTaskId, setHighlightedTaskId] = useState<string | null>(null);
  const [localError, setLocalError] = useState<string | null>(null);

  const highlightTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const prevProjectIdRef = useRef(project.id);

  useEffect(() => {
    if (prevProjectIdRef.current === project.id) return;
    prevProjectIdRef.current = project.id;
    setTitle("");
    setPriority(3);
    setQuickBotId("");
    setSpecMd("");
    setDependsOn([]);
    setShowSpecDrawer(false);
    setExpandedIds(new Set());
    setCompletedOpenOverride(null);
    setCollapsedSections({});
    setDispatchBotByTask({});
    setHighlightedTaskId(null);
    setLocalError(null);
  }, [project.id]);

  useEffect(() => {
    return () => {
      if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
    };
  }, []);

  const projectAgents = useMemo(() => {
    const inProject = agents.filter((a) => a.projectId === project.id);
    if (!activeEngagementId) return inProject;
    const scoped = inProject.filter((a) => a.engagementId === activeEngagementId);
    return scoped.length > 0 ? scoped : inProject;
  }, [agents, project.id, activeEngagementId]);

  const pendingTriageTasks = useMemo(
    () => sortTasks(tasks.filter((t) => t.requestStatus === "pending_triage")),
    [tasks],
  );

  const agentById = useMemo(() => {
    const map = new Map<string, AgentRecord>();
    for (const a of agents) map.set(a.id, a);
    return map;
  }, [agents]);

  const dispatchCandidates = useMemo(
    () => projectAgents.filter((a) => isDispatchablePeer(a)),
    [projectAgents],
  );

  const taskById = useMemo(() => {
    const map = new Map<string, TaskRecord>();
    for (const t of tasks) map.set(t.id, t);
    return map;
  }, [tasks]);

  const quickHasUnmetDeps = useMemo(
    () =>
      dependsOn.some((depId) => {
        const dep = taskById.get(depId);
        return !dep || !isDoneStatus(dep.status);
      }),
    [dependsOn, taskById],
  );

  const dependentCounts = useMemo(() => {
    const counts = new Map<string, number>();
    for (const t of tasks) {
      for (const depId of t.dependsOn ?? []) {
        counts.set(depId, (counts.get(depId) ?? 0) + 1);
      }
    }
    return counts;
  }, [tasks]);

  const latestVerificationByTask = useMemo(() => {
    const map = new Map<string, VerificationReportRecord>();
    for (const v of verifications) {
      if (v.targetKind !== "task") continue;
      const existing = map.get(v.targetId);
      if (!existing || v.createdAt > existing.createdAt) {
        map.set(v.targetId, v);
      }
    }
    return map;
  }, [verifications]);

  const activeGoal = useMemo(
    () => goals.find((g) => g.status === "active") ?? goals[0] ?? null,
    [goals],
  );

  const stats = useMemo(() => {
    let done = 0;
    let active = 0;
    let review = 0;
    let running = 0;
    for (const t of tasks) {
      if (isDoneStatus(t.status)) done += 1;
      if (t.status === "backlog" || t.status === "ready" || t.status === "claimed") active += 1;
      if (t.status === "in_review" || t.status === "completed" || t.status === "blocked") review += 1;
      if (t.status === "claimed") running += 1;
    }
    const total = tasks.length;
    const pct = total === 0 ? 0 : Math.round((done / total) * 100);
    return { total, done, active, review, running, pct, allDone: total > 0 && done === total };
  }, [tasks]);

  const filteredTasks = useMemo(
    () => sortTasks(tasks.filter((t) => matchesFilter(t, filterMode))),
    [tasks, filterMode],
  );

  const openTasks = useMemo(
    () => filteredTasks.filter((t) => !isDoneStatus(t.status)),
    [filteredTasks],
  );

  const completedTasks = useMemo(
    () => filteredTasks.filter((t) => isDoneStatus(t.status)),
    [filteredTasks],
  );

  const isCompletedOpen =
    filterMode === "done"
      ? true
      : (completedOpenOverride ?? completedTasks.length <= 3);

  const botGroups = useMemo(() => {
    const byBotId = new Map<string, TaskRecord[]>();
    const unassigned: TaskRecord[] = [];
    for (const t of filteredTasks) {
      if (t.assignedAgentId && agentById.has(t.assignedAgentId)) {
        const list = byBotId.get(t.assignedAgentId) ?? [];
        list.push(t);
        byBotId.set(t.assignedAgentId, list);
      } else {
        unassigned.push(t);
      }
    }

    const groups: Array<{ key: string; bot: AgentRecord | null; tasks: TaskRecord[] }> = [];
    if (unassigned.length > 0) {
      groups.push({ key: "__unassigned__", bot: null, tasks: unassigned });
    }

    const seen = new Set<string>();
    for (const bot of projectAgents) {
      const botTasks = byBotId.get(bot.id) ?? [];
      if (botTasks.length > 0 || (filterMode === "all" && (bot.scope === "peer" || bot.scope === "sidekick"))) {
        groups.push({ key: bot.id, bot, tasks: botTasks });
        seen.add(bot.id);
      }
    }

    for (const [botId, list] of byBotId.entries()) {
      if (!seen.has(botId)) {
        groups.push({ key: botId, bot: agentById.get(botId) ?? null, tasks: list });
      }
    }

    return groups;
  }, [filteredTasks, agentById, projectAgents, filterMode]);

  const statusGroups = useMemo(
    () =>
      STATUS_GROUPS.map((group) => ({
        ...group,
        tasks: filteredTasks.filter((t) => group.statuses.includes(t.status)),
      })).filter((g) => g.tasks.length > 0),
    [filteredTasks],
  );

  const toggleExpand = (taskId: string) => {
    setExpandedIds((prev) => {
      const next = new Set(prev);
      if (next.has(taskId)) next.delete(taskId);
      else next.add(taskId);
      return next;
    });
  };

  const jumpToTask = (taskId: string) => {
    const task = taskById.get(taskId);
    if (task) {
      if (!matchesFilter(task, filterMode)) {
        setFilterMode("all");
      }
      if (isDoneStatus(task.status)) {
        setCompletedOpenOverride(true);
      }
      const botSectionKey = `bot:${task.assignedAgentId ?? "__unassigned__"}`;
      const statusGroup = STATUS_GROUPS.find((g) => g.statuses.includes(task.status));
      setCollapsedSections((prev) => {
        if (!prev[botSectionKey] && !(statusGroup && prev[`status:${statusGroup.id}`]) && !prev["bot:__unassigned__"]) {
          return prev;
        }
        const next = { ...prev };
        next[botSectionKey] = false;
        next["bot:__unassigned__"] = false;
        if (statusGroup) next[`status:${statusGroup.id}`] = false;
        return next;
      });
    }
    setExpandedIds((prev) => new Set(prev).add(taskId));
    setHighlightedTaskId(taskId);
    if (highlightTimerRef.current) clearTimeout(highlightTimerRef.current);
    highlightTimerRef.current = setTimeout(() => setHighlightedTaskId(null), 1600);
    const scrollToRow = () => {
      const el = document.getElementById(`todo-row-${taskId}`);
      el?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    };
    scrollToRow();
    setTimeout(scrollToRow, 80);
  };

  const toggleDependency = (depId: string) => {
    setDependsOn((prev) => (prev.includes(depId) ? prev.filter((id) => id !== depId) : [...prev, depId]));
  };

  const toggleSection = (key: string) => {
    setCollapsedSections((prev) => ({ ...prev, [key]: !prev[key] }));
  };

  const handleQuickAdd = async (e: FormEvent) => {
    e.preventDefault();
    const trimmed = title.trim();
    if (!trimmed || busyAction || submitting) return;
    setSubmitting(true);
    setLocalError(null);
    try {
      await onCreateTask({
        title: trimmed,
        specMd: specMd.trim() || trimmed,
        priority,
        dependsOn,
        ...(quickBotId ? { assignedAgentId: quickBotId } : {}),
        ...(activeEngagementId ? { engagementId: activeEngagementId } : {}),
      });
      setTitle("");
      setPriority(3);
      setQuickBotId("");
      setSpecMd("");
      setDependsOn([]);
      setShowSpecDrawer(false);
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const runTaskOp = async (taskId: string, op: PendingTaskOp, fn: () => Promise<void>) => {
    if (busyAction || pendingByTask[taskId]) return;
    setPendingByTask((prev) => ({ ...prev, [taskId]: op }));
    setLocalError(null);
    try {
      await fn();
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : String(err));
    } finally {
      setPendingByTask((prev) => {
        const next = { ...prev };
        delete next[taskId];
        return next;
      });
    }
  };

  const renderTaskRow = (task: TaskRecord, index: number) => {
    const assignedBot = task.assignedAgentId ? agentById.get(task.assignedAgentId) ?? null : null;
    const pendingOp = pendingByTask[task.id] ?? null;
    return (
      <TodoRow
        key={task.id}
        project={project}
        task={task}
        rowIndex={index}
        expanded={expandedIds.has(task.id)}
        highlighted={highlightedTaskId === task.id}
        assignedBot={assignedBot}
        taskById={taskById}
        dependentCount={dependentCounts.get(task.id) ?? 0}
        latestVerification={latestVerificationByTask.get(task.id) ?? null}
        dispatchCandidates={dispatchCandidates}
        allProjectBots={projectAgents}
        providerInstances={providerInstances}
        selectedDispatchBotId={dispatchBotByTask[task.id] ?? ""}
        pendingOp={pendingOp}
        disabled={busyAction || pendingOp !== null}
        onToggleExpand={toggleExpand}
        onJumpToTask={jumpToTask}
        onChangeDispatchBot={(id, agentId) =>
          setDispatchBotByTask((prev) => ({ ...prev, [id]: agentId }))
        }
        onDispatch={(id, agentId, explicitOverride) =>
          void runTaskOp(id, "dispatch", () => onDispatchTask(id, agentId, explicitOverride))
        }
        onVerify={(id) => void runTaskOp(id, "verify", () => onVerifyTask(id))}
        onMerge={(id) => void runTaskOp(id, "merge", () => onMergeTask(id))}
        onSelectBot={onSelectBot}
        onOpenBrowserItem={onOpenBrowserItem}
      />
    );
  };

  return (
    <div className="todo-board-root">
      {localError && (
        <div className="todo-board-error" role="alert">
          <span className="todo-board-error-text">
            <AlertCircle size={13} strokeWidth={1.7} />
            <span>{localError}</span>
          </span>
          <button
            type="button"
            className="todo-board-btn is-xs is-ghost"
            onClick={() => setLocalError(null)}
            aria-label="Fehler schließen"
          >
            <X size={12} strokeWidth={1.8} />
          </button>
        </div>
      )}

      {/* Animated Progress Header */}
      <header className="todo-board-header">
        <div className="todo-board-header-top">
          <div className="todo-board-goal-block">
            <div className="todo-board-goal-eyebrow">
              <Target size={12} strokeWidth={1.8} color="var(--accent-orange)" />
              {activeGoal ? (
                <>
                  <span className={`todo-board-goal-chip is-${activeGoal.status}`}>
                    Ziel · {formatAgentStatusDe(activeGoal.status)}
                  </span>
                  {goals.length > 1 && <span>{goals.length} Projektziele</span>}
                </>
              ) : (
                <span>
                  {project.name}
                  {activeEngagement ? ` · ${activeEngagement.name} (${activeEngagement.role})` : " · Aufgaben-Warteschlange"}
                </span>
              )}
            </div>
            <h1 className="todo-board-goal-title" title={activeGoal?.goal ?? project.name}>
              {activeGoal ? activeGoal.goal : `${project.name} · Aufgaben`}
            </h1>
          </div>

          <div className="todo-board-stats-col">
            <div className={`todo-board-ratio ${stats.allDone ? "is-complete" : ""}`.trim()}>
              {stats.allDone && <Sparkles size={13} strokeWidth={1.8} />}
              <span>
                {stats.done} / {stats.total} fertig · {stats.running} aktiv · {stats.review} Prüfung
              </span>
              <span className="todo-board-pct">{stats.pct}%</span>
            </div>
          </div>
        </div>

        <div
          className="todo-board-progress-track"
          role="progressbar"
          aria-valuenow={stats.pct}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-label="Aufgabenfortschritt"
        >
          <div
            className={`todo-board-progress-fill ${stats.allDone ? "is-complete" : ""}`.trim()}
            style={{ width: `${stats.pct}%` }}
          />
        </div>

        {/* View Mode Switcher + Filter Pills */}
        <div className="todo-board-toolbar">
          <div className="todo-board-segmented" role="tablist" aria-label="Aufgaben-Gruppierung">
            <button
              type="button"
              role="tab"
              aria-selected={viewMode === "all"}
              className={`todo-board-tab ${viewMode === "all" ? "is-active" : ""}`.trim()}
              onClick={() => setViewMode("all")}
            >
              <ListChecks size={12} strokeWidth={1.8} />
              <span>Alle</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={viewMode === "by_bot"}
              className={`todo-board-tab ${viewMode === "by_bot" ? "is-active" : ""}`.trim()}
              onClick={() => setViewMode("by_bot")}
            >
              <Users size={12} strokeWidth={1.8} />
              <span>Nach Bot</span>
            </button>
            <button
              type="button"
              role="tab"
              aria-selected={viewMode === "by_status"}
              className={`todo-board-tab ${viewMode === "by_status" ? "is-active" : ""}`.trim()}
              onClick={() => setViewMode("by_status")}
            >
              <Layers size={12} strokeWidth={1.8} />
              <span>Nach Status</span>
            </button>
          </div>

          <div className="todo-board-filters">
            {FILTER_OPTIONS.map((opt) => {
              const count =
                opt.id === "all"
                  ? stats.total
                  : opt.id === "active"
                    ? stats.active
                    : opt.id === "review"
                      ? stats.review
                      : stats.done;
              return (
                <button
                  key={opt.id}
                  type="button"
                  aria-pressed={filterMode === opt.id}
                  className={`todo-board-filter-pill ${filterMode === opt.id ? "is-active" : ""}`.trim()}
                  onClick={() => setFilterMode(opt.id)}
                >
                  <span>{opt.label}</span>
                  <span className="todo-board-filter-count">{count}</span>
                </button>
              );
            })}
          </div>
        </div>
      </header>

      {/* Peer Task Requests (Pending Triage) */}
      {pendingTriageTasks.length > 0 && (
        <section className="w6-triage-banner" data-testid="peer-triage-banner" aria-label="Offene Aufgabenanfragen der Bots">
          <div className="w6-triage-head">
            <span className="w6-triage-title">
              Bot-Aufgabenanfragen (Ausstehend)
            </span>
            <span className="w6-count-pill">{pendingTriageTasks.length}</span>
          </div>
          <div className="w6-triage-list">
            {pendingTriageTasks.map((reqTask) => {
              const requester = reqTask.requestedByAgentId ? agentById.get(reqTask.requestedByAgentId) ?? null : null;
              const pendingOp = pendingByTask[reqTask.id] ?? null;
              const assignId = triageAssignByTask[reqTask.id] ?? "";
              return (
                <div key={reqTask.id} className="w6-triage-row" data-testid={`triage-row-${reqTask.id}`}>
                  <div className="w6-triage-copy">
                    <div className="w6-triage-row-top">
                      <span className="w6-pill">P{reqTask.priority}</span>
                      <strong className="w6-triage-task-title">{reqTask.title}</strong>
                      {requester && (
                        <span className="w6-pill is-subtle" title={`Angefragt von ${requester.name}`}>
                          von {requester.name}
                        </span>
                      )}
                    </div>
                    {reqTask.specMd.trim() && (
                      <div className="w6-triage-spec">{reqTask.specMd.trim()}</div>
                    )}
                  </div>
                  <div className="w6-triage-actions">
                    <select
                      className="todo-board-select"
                      aria-label={`Zuständigkeit für ${reqTask.title}`}
                      value={assignId}
                      disabled={busyAction || pendingOp !== null}
                      onChange={(e) =>
                        setTriageAssignByTask((prev) => ({ ...prev, [reqTask.id]: e.target.value }))
                      }
                    >
                      <option value="">Bereit (nicht zugewiesen)</option>
                      {projectAgents
                        .filter((a) => a.scope === "peer" || a.scope === "sidekick")
                        .map((bot) => (
                          <option key={bot.id} value={bot.id}>
                            {bot.name} ({formatAgentStatusDe(bot.status)})
                          </option>
                        ))}
                    </select>
                    <button
                      type="button"
                      data-testid={`triage-approve-${reqTask.id}`}
                      className="todo-board-btn is-xs"
                      disabled={!onTriageTask || busyAction || pendingOp !== null}
                      onClick={() =>
                        onTriageTask &&
                        void runTaskOp(reqTask.id, "triage", () =>
                          onTriageTask(reqTask.id, "approved", assignId || undefined),
                        )
                      }
                    >
                      <Check size={11} strokeWidth={2} />
                      <span>{pendingOp === "triage" ? "Läuft…" : "Freigeben → Bereit"}</span>
                    </button>
                    <button
                      type="button"
                      data-testid={`triage-reject-${reqTask.id}`}
                      className="todo-board-btn is-xs is-ghost"
                      disabled={!onTriageTask || busyAction || pendingOp !== null}
                      onClick={() =>
                        onTriageTask &&
                        void runTaskOp(reqTask.id, "triage", () =>
                          onTriageTask(reqTask.id, "rejected"),
                        )
                      }
                    >
                      <X size={11} strokeWidth={2} />
                      <span>Ablehnen</span>
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      )}

      {/* Sleek Inline Quick-Add Bar */}
      <form className="todo-board-quickadd" onSubmit={(e) => void handleQuickAdd(e)}>
        <div className="todo-board-quickadd-row">
          <span className="todo-board-quickadd-icon" aria-hidden="true">
            <Plus size={12} strokeWidth={2} />
          </span>

          <input
            type="text"
            className="todo-board-quickadd-input"
            data-testid="todo-quick-add-input"
            aria-label="Aufgabe für die Bots hinzufügen"
            placeholder="Aufgabe für die Bots hinzufügen…"
            value={title}
            disabled={busyAction || submitting}
            onChange={(e) => setTitle(e.target.value)}
          />

          <select
            className="todo-board-select"
            aria-label="Priorität"
            value={priority}
            disabled={busyAction || submitting}
            onChange={(e) => setPriority(Number(e.target.value))}
          >
            {[1, 2, 3, 4, 5].map((p) => (
              <option key={p} value={p}>
                {PRIORITY_LABELS[p]}
              </option>
            ))}
          </select>

          <select
            className="todo-board-select"
            aria-label="Bot zuweisen"
            value={quickBotId}
            disabled={busyAction || submitting}
            onChange={(e) => setQuickBotId(e.target.value)}
            title="Optionaler Bot"
          >
            <option value="">Auto / Beliebiger Bot</option>
            {projectAgents
              .filter((a) => a.scope === "peer" || a.scope === "sidekick")
              .map((bot) => (
                <option key={bot.id} value={bot.id} disabled={!isDispatchablePeer(bot)}>
                  {bot.name} ({formatAgentStatusDe(bot.status)})
                </option>
              ))}
          </select>

          <button
            type="button"
            className="todo-board-btn"
            onClick={() => setShowSpecDrawer((v) => !v)}
            aria-expanded={showSpecDrawer}
          >
            <span>Spez. &amp; DAG</span>
            {(dependsOn.length > 0 || specMd.trim().length > 0) && (
              <span className="todo-board-section-count">
                {dependsOn.length > 0 ? dependsOn.length : "1"}
              </span>
            )}
          </button>

          <button
            type="submit"
            className="todo-board-btn is-accent"
            disabled={busyAction || submitting || !title.trim()}
          >
            <Plus size={13} strokeWidth={2} />
            <span>
              {submitting
                ? "Wird erstellt…"
                : quickBotId && !quickHasUnmetDeps
                  ? "Hinzufügen & Starten"
                  : "Aufgabe hinzufügen"}
            </span>
          </button>
        </div>

        {showSpecDrawer && (
          <div className="todo-board-quickadd-drawer">
            <textarea
              className="todo-board-textarea"
              rows={3}
              aria-label="Aufgabenspezifikation (Markdown)"
              placeholder="Markdown-Spezifikation, Akzeptanzkriterien oder Dateihinweise (optional)…"
              value={specMd}
              disabled={busyAction || submitting}
              onChange={(e) => setSpecMd(e.target.value)}
            />
            {tasks.length > 0 && (
              <div className="todo-board-dag-picker">
                <span className="todo-board-dag-label">
                  Blockierende Voraussetzungen (gewählt: {dependsOn.length})
                </span>
                <div className="todo-board-dag-chips">
                  {tasks.map((candidate) => {
                    const selected = dependsOn.includes(candidate.id);
                    return (
                      <button
                        key={candidate.id}
                        type="button"
                        className={`todo-board-dag-chip ${selected ? "is-selected" : ""}`.trim()}
                        onClick={() => toggleDependency(candidate.id)}
                      >
                        {selected && <Check size={10} strokeWidth={2.2} />}
                        <span>{candidate.title}</span>
                        <span style={{ opacity: 0.72 }}>[{candidate.status}]</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        )}
      </form>

      {/* Main Content */}
      {tasks.length === 0 ? (
        <div className="todo-board-empty">
          <CheckCircle2 size={24} strokeWidth={1.5} color="var(--ink-faint)" />
          <div className="todo-board-empty-title">Noch keine Aufgaben in {project.name}</div>
          <p className="todo-board-empty-sub">
            Füge oben eine Aufgabe für das Team hinzu oder steuere den Team-Lead im Gruppen-Chat, um ein Ziel automatisch aufzuteilen.
          </p>
        </div>
      ) : filteredTasks.length === 0 ? (
        <div className="todo-board-empty">
          <div className="todo-board-empty-title">Keine passenden Aufgaben für „{FILTER_OPTIONS.find((o) => o.id === filterMode)?.label ?? filterMode}“</div>
          <p className="todo-board-empty-sub">
            Wechsle den Filter, um aktive, zu prüfende oder erledigte Aufgaben zu sehen.
          </p>
          <button
            type="button"
            className="todo-board-btn"
            onClick={() => setFilterMode("all")}
          >
            Alle Aufgaben anzeigen
          </button>
        </div>
      ) : (
        <div className="todo-board-list-stack">
          {viewMode === "all" && (
            <>
              {filterMode !== "done" && openTasks.length > 0 && (
                <section className="todo-board-section" aria-label="Offene Aufgaben">
                  <div className="todo-board-section-head">
                    <span className="todo-board-section-meta" style={{ fontWeight: 600, color: "var(--ink-secondary)" }}>
                      <span>Aktiv &amp; Geplant</span>
                      <span className="todo-board-section-count">{openTasks.length}</span>
                    </span>
                  </div>
                  <div className="todo-board-rows-card">
                    {openTasks.map((task, idx) => renderTaskRow(task, idx))}
                  </div>
                </section>
              )}

              {filterMode !== "done" && openTasks.length === 0 && completedTasks.length > 0 && (
                <div className="todo-board-empty" style={{ padding: "18px 16px" }}>
                  <Sparkles size={18} strokeWidth={1.6} color="var(--status-success-ink)" />
                  <div className="todo-board-empty-title">Alle offenen Aufgaben sind erledigt!</div>
                </div>
              )}

              {completedTasks.length > 0 && filterMode !== "active" && filterMode !== "review" && (
                <section className="todo-board-section" aria-label="Erledigte Aufgaben">
                  <div className="todo-board-section-head">
                    <button
                      type="button"
                      className="todo-board-section-toggle"
                      aria-expanded={isCompletedOpen}
                      onClick={() => setCompletedOpenOverride(!isCompletedOpen)}
                    >
                      <ChevronRight
                        size={13}
                        strokeWidth={2}
                        className={`todo-board-section-chevron ${isCompletedOpen ? "is-open" : ""}`.trim()}
                      />
                      <span>Erledigt ({completedTasks.length})</span>
                    </button>
                  </div>
                  {isCompletedOpen && (
                    <div className="todo-board-rows-card">
                      {completedTasks.map((task, idx) => renderTaskRow(task, idx))}
                    </div>
                  )}
                </section>
              )}
            </>
          )}

          {viewMode === "by_bot" &&
            botGroups.map((group) => {
              const sectionKey = `bot:${group.key}`;
              const isCollapsed = Boolean(collapsedSections[sectionKey]);
              const groupBot = group.bot;
              const meta = groupBot ? resolveBotRole(groupBot) : null;
              const doneInGroup = group.tasks.filter((t) => isDoneStatus(t.status)).length;
              return (
                <section key={sectionKey} className="todo-board-section">
                  <div className="todo-board-section-head">
                    <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                      <button
                        type="button"
                        className="todo-board-section-toggle"
                        aria-expanded={!isCollapsed}
                        onClick={() => toggleSection(sectionKey)}
                      >
                        <ChevronRight
                          size={13}
                          strokeWidth={2}
                          className={`todo-board-section-chevron ${!isCollapsed ? "is-open" : ""}`.trim()}
                        />
                        {!groupBot && <span>Nicht zugewiesen</span>}
                      </button>

                      {groupBot && meta && (
                        <button
                          type="button"
                          className="todo-board-group-bot-btn"
                          disabled={!onSelectBot}
                          onClick={() => onSelectBot?.(groupBot.id)}
                        >
                          <BotAvatar
                            role={meta.role}
                            size={24}
                            active={groupBot.status === "working" || groupBot.status === "debating"}
                          />
                          <span>{groupBot.name}</span>
                          <JobTitlePill label={meta.jobTitle} />
                        </button>
                      )}

                      <span className="todo-board-section-count">
                        {doneInGroup}/{group.tasks.length}
                      </span>
                    </div>

                    {groupBot && (
                      <span className="todo-board-section-meta">
                        <span className="todo-board-pill">{formatAgentStatusDe(groupBot.status)}</span>
                      </span>
                    )}
                  </div>

                  {!isCollapsed && (
                    <div className="todo-board-rows-card">
                      {group.tasks.length === 0 ? (
                        <div className="todo-board-bot-empty-hint">
                          Aktuell keine Aufgaben für {groupBot?.name ?? "diesen Bot"}.
                        </div>
                      ) : (
                        group.tasks.map((task, idx) => renderTaskRow(task, idx))
                      )}
                    </div>
                  )}
                </section>
              );
            })}

          {viewMode === "by_status" &&
            statusGroups.map((group) => {
              const sectionKey = `status:${group.id}`;
              const isCollapsed = Boolean(collapsedSections[sectionKey]);
              return (
                <section key={sectionKey} className="todo-board-section">
                  <div className="todo-board-section-head">
                    <button
                      type="button"
                      className="todo-board-section-toggle"
                      aria-expanded={!isCollapsed}
                      onClick={() => toggleSection(sectionKey)}
                    >
                      <ChevronRight
                        size={13}
                        strokeWidth={2}
                        className={`todo-board-section-chevron ${!isCollapsed ? "is-open" : ""}`.trim()}
                      />
                      <StatusDot status={group.sampleStatus} />
                      <span>{group.label}</span>
                      <span className="todo-board-section-count">{group.tasks.length}</span>
                    </button>
                  </div>
                  {!isCollapsed && (
                    <div className="todo-board-rows-card">
                      {group.tasks.map((task, idx) => renderTaskRow(task, idx))}
                    </div>
                  )}
                </section>
              );
            })}
        </div>
      )}
    </div>
  );
}
