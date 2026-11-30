import {
  newId,
  type AgentRecord,
  type AutonomyLevel,
  type FailurePolicy,
  type HubConfig,
  type ProjectRecord,
  type QuietStatusProjection,
  type ReasoningEffort,
  type SubscriptionTopic,
  type TaskRecord,
  type TeamGoalRecord,
  type TeamGoalStatus,
  type VerificationReportRecord,
} from "@bot-factory/shared";
import type { SecretScrubber } from "../config";
import type { CommandCore } from "../core/commandCore";
import type { PersistedTeamGoalRow, StateDatabase } from "../db/database";
import { expectDefined } from "../utils/assertions";

export interface GoalContext {
  goalId: string;
  projectId: string;
  goal: string;
  status: TeamGoalStatus;
  autonomyLevel?: AutonomyLevel;
  reasoningEffort?: ReasoningEffort;
  taskIds: string[];
  reported: boolean;
  crewId?: string | null;
  engagementId?: string | null;
  lane?: "quick" | "crew";
  scheduleId?: string | null;
  budgetUsd?: number | null;
  failurePolicy?: FailurePolicy;
  completedAt?: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface AutonomyLoopCallbacks {
  getConfig: () => HubConfig;
  getQuietStatusProjection: () => QuietStatusProjection;
  getProjectBoardSnapshot: (projectId: string) => unknown;
  spawnPeerBot: (params: {
    projectId: string;
    name: string;
    taskId?: string;
    engagementId?: string;
    autonomyLevel?: AutonomyLevel;
    reasoningEffort?: ReasoningEffort;
  }) => AgentRecord;
  dispatchTask: (params: {
    projectId: string;
    taskId: string;
    agentId?: string;
    autonomous: boolean;
  }) => void;
  runAgentTurn: (
    agentId: string,
    userText: string,
    opts: {
      emitTopic: SubscriptionTopic;
      namespace: string;
      autonomyLevel?: AutonomyLevel;
      reasoningEffort?: ReasoningEffort;
    },
  ) => Promise<{ ok: boolean; text: string; error?: string }>;
  onGoalReportFallback: (params: {
    project: ProjectRecord;
    goal: GoalContext;
    status: "milestone" | "completed" | "blocked";
    summary: string;
    verifiedTaskIds: string[];
    blockedReasons: string[];
  }) => Promise<void>;
  onTaskVerified?: (params: {
    projectId: string;
    task: TaskRecord;
    author: AgentRecord;
    report: VerificationReportRecord;
  }) => void;
}

const MAX_SPEC_RETRY_CHARS = 12_000;
const RETRY_SECTION_HEADING = "## Verifier Retry Feedback (Attempt ";

export function appendRetryFeedback(
  specMd: string,
  attempt: number,
  findingsText: string,
  maxChars = MAX_SPEC_RETRY_CHARS,
): string {
  const cleanFindings = findingsText.trim() || "Independent verifier flagged failures; check handoff and worktree diff.";
  const newBlock = `${RETRY_SECTION_HEADING}${attempt})\n${cleanFindings}`;

  const markerInline = `\n\n${RETRY_SECTION_HEADING}`;
  const markerIdx = specMd.startsWith(RETRY_SECTION_HEADING) ? 0 : specMd.indexOf(markerInline);
  const rawBaseSpec = (markerIdx === -1 ? specMd : specMd.slice(0, markerIdx)).trimEnd();
  const prevRetrySection =
    markerIdx === -1
      ? ""
      : specMd.slice(markerIdx === 0 ? 0 : markerIdx + 2).trim();
  const prevBlocks = prevRetrySection
    ? prevRetrySection
        .split(/\n\n(?=## Verifier Retry Feedback \(Attempt )/)
        .map((b) => b.trim())
        .filter(Boolean)
    : [];

  // Always preserve the original specMd head intact; only trim old retry blocks or excess spec tail if over budget.
  const minLatestBudget = Math.min(2000, Math.floor(maxChars * 0.35));
  const maxBaseBudget = Math.max(0, maxChars - minLatestBudget - 2);
  const baseSpec =
    rawBaseSpec.length <= maxBaseBudget
      ? rawBaseSpec
      : `${rawBaseSpec.slice(0, Math.max(0, maxBaseBudget - 18))}\n… [spec truncated]`;

  const remainingAfterBase = Math.max(0, maxChars - (baseSpec ? baseSpec.length + 2 : 0));
  const boundedNewBlock =
    newBlock.length <= remainingAfterBase
      ? newBlock
      : `${newBlock.slice(0, Math.max(0, remainingAfterBase - 14))}\n… [truncated]`;

  const keptPrev: string[] = [];
  let usedChars = (baseSpec ? baseSpec.length + 2 : 0) + boundedNewBlock.length;
  for (let i = prevBlocks.length - 1; i >= 0; i -= 1) {
    const prev = expectDefined(prevBlocks[i]);
    if (usedChars + prev.length + 2 <= maxChars) {
      keptPrev.unshift(prev);
      usedChars += prev.length + 2;
    } else {
      break;
    }
  }

  return [baseSpec, ...keptPrev, boundedNewBlock].filter(Boolean).join("\n\n");
}

function formatVerifierRetryFeedback(
  report: VerificationReportRecord,
  scrub: (text: string) => string,
): string {
  const failedChecks = report.checks.filter((c) => !c.passed);
  const failedCheckNames = new Set(failedChecks.map((c) => c.name));
  const lines: string[] = [];

  for (const check of failedChecks) {
    lines.push(`- [Check Failed: ${check.name}] ${check.detail}`);
  }
  for (const finding of report.findings) {
    const checkPrefix = /^check_failed:([^:]+):/.exec(finding)?.[1];
    if (checkPrefix && failedCheckNames.has(checkPrefix)) continue;
    lines.push(`- [Finding] ${finding}`);
  }
  const summary = report.summary.trim();
  if (summary) {
    lines.push(`\nVerifier Summary:\n${summary.slice(0, 1200)}`);
  }

  const combined = lines.join("\n").trim();
  return scrub(combined || "Independent verifier flagged failures; check handoff and worktree diff.");
}

function rowToGoalContext(row: PersistedTeamGoalRow): GoalContext {
  return {
    goalId: row.goalId,
    projectId: row.projectId,
    goal: row.goal,
    status: row.status,
    autonomyLevel: row.autonomyLevel,
    reasoningEffort: row.reasoningEffort,
    taskIds: [...row.taskIds],
    reported: row.reported,
    crewId: row.crewId,
    engagementId: row.engagementId,
    lane: row.lane,
    scheduleId: row.scheduleId,
    budgetUsd: row.budgetUsd,
    failurePolicy: row.failurePolicy,
    completedAt: row.completedAt,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export class AutonomyLoop {
  private readonly pendingCheckKeys = new Set<string>();

  constructor(
    private readonly db: StateDatabase,
    private readonly core: CommandCore,
    private readonly scrubber: SecretScrubber,
    private readonly callbacks: AutonomyLoopCallbacks,
  ) {}

  private persistGoal(ctx: GoalContext): void {
    this.db.upsertTeamGoal({
      goalId: ctx.goalId,
      projectId: ctx.projectId,
      goal: ctx.goal,
      status: ctx.status,
      autonomyLevel: ctx.autonomyLevel,
      reasoningEffort: ctx.reasoningEffort,
      taskIds: [...ctx.taskIds],
      reported: ctx.reported,
      ...(ctx.crewId !== undefined ? { crewId: ctx.crewId } : {}),
      ...(ctx.engagementId !== undefined ? { engagementId: ctx.engagementId } : {}),
      ...(ctx.lane !== undefined ? { lane: ctx.lane } : {}),
      ...(ctx.scheduleId !== undefined ? { scheduleId: ctx.scheduleId } : {}),
      ...(ctx.budgetUsd !== undefined ? { budgetUsd: ctx.budgetUsd } : {}),
      ...(ctx.failurePolicy !== undefined ? { failurePolicy: ctx.failurePolicy } : {}),
      ...(ctx.completedAt !== undefined ? { completedAt: ctx.completedAt } : {}),
      createdAt: ctx.createdAt,
      updatedAt: ctx.updatedAt,
    });
  }

  public startGoal(params: {
    projectId: string;
    goal: string;
    autonomyLevel?: AutonomyLevel;
    reasoningEffort?: ReasoningEffort;
    crewId?: string | null;
    engagementId?: string | null;
    lane?: "quick" | "crew";
    scheduleId?: string | null;
    budgetUsd?: number | null;
    failurePolicy?: FailurePolicy;
  }): GoalContext {
    const now = Date.now();
    const goalId = newId("goal");
    const ctx: GoalContext = {
      goalId,
      projectId: params.projectId,
      goal: this.scrubber.scrub(params.goal),
      status: "active",
      autonomyLevel: params.autonomyLevel,
      reasoningEffort: params.reasoningEffort,
      taskIds: [],
      reported: false,
      crewId: params.crewId,
      engagementId: params.engagementId,
      lane: params.lane,
      scheduleId: params.scheduleId,
      budgetUsd: params.budgetUsd,
      failurePolicy: params.failurePolicy,
      createdAt: now,
      updatedAt: now,
    };
    this.persistGoal(ctx);
    return ctx;
  }

  public getGoal(goalId: string): GoalContext | null {
    const row = this.db.listTeamGoals().find((g) => g.goalId === goalId);
    return row ? rowToGoalContext(row) : null;
  }

  public getActiveGoalForProject(projectId: string): GoalContext | null {
    const row = this.db.listTeamGoals(projectId).find((g) => g.status === "active");
    return row ? rowToGoalContext(row) : null;
  }

  public hasActiveGoal(projectId: string): boolean {
    return this.getActiveGoalForProject(projectId) !== null;
  }

  public listGoals(projectId?: string): TeamGoalRecord[] {
    return this.db.listTeamGoals(projectId).map((g) => ({
      goalId: g.goalId,
      projectId: g.projectId,
      goal: g.goal,
      status: g.status,
      taskIds: [...g.taskIds],
      ...(g.crewId !== undefined ? { crewId: g.crewId } : {}),
      ...(g.engagementId !== undefined ? { engagementId: g.engagementId } : {}),
      ...(g.lane !== undefined ? { lane: g.lane } : {}),
      ...(g.scheduleId !== undefined ? { scheduleId: g.scheduleId } : {}),
      ...(g.budgetUsd !== undefined ? { budgetUsd: g.budgetUsd } : {}),
      ...(g.failurePolicy !== undefined ? { failurePolicy: g.failurePolicy } : {}),
      ...(g.completedAt !== undefined ? { completedAt: g.completedAt } : {}),
      updatedAt: g.updatedAt,
    }));
  }

  public attachTasks(projectId: string, taskIds: string[], goalId?: string): GoalContext | null {
    const goal = (goalId ? this.getGoal(goalId) : null) ?? this.getActiveGoalForProject(projectId);
    for (const tid of taskIds) {
      try {
        this.db.markTaskAutonomousFlag(tid, goal?.goalId ?? goalId ?? null);
      } catch {
        // ignore if task not yet committed
      }
    }
    if (!goal) return null;
    const existing = new Set(goal.taskIds);
    for (const tid of taskIds) {
      if (!existing.has(tid)) {
        goal.taskIds.push(tid);
        existing.add(tid);
      }
    }
    goal.reported = false;
    goal.status = "active";
    goal.updatedAt = Date.now();
    this.persistGoal(goal);
    return goal;
  }

  public markTaskAutonomous(taskId: string, projectId?: string): void {
    const active = projectId ? this.getActiveGoalForProject(projectId) : null;
    try {
      this.db.markTaskAutonomousFlag(taskId, active?.goalId ?? null);
    } catch {
      // ignore if task not yet committed
    }
    if (active && !active.taskIds.includes(taskId)) {
      active.taskIds.push(taskId);
      active.updatedAt = Date.now();
      this.persistGoal(active);
    }
  }

  public isAutonomousTask(taskId: string): boolean {
    return this.db.listAutonomousTaskIds().includes(taskId);
  }

  public resumePersistedGoalsForProject(projectId: string): number {
    let dispatched = 0;
    const resumableGoals = this.db
      .listTeamGoals(projectId)
      .filter((goal) => goal.status === "active" || goal.status === "blocked")
      .sort((a, b) => a.updatedAt - b.updatedAt);
    for (const goal of resumableGoals) {
      dispatched += this.dispatchUnblockedTasks(projectId, goal.goalId);
    }
    return dispatched;
  }

  public resumePersistedGoals(): number {
    let dispatched = 0;
    const projectIds = new Set(
      this.db
        .listTeamGoals()
        .filter((goal) => goal.status === "active" || goal.status === "blocked")
        .map((goal) => goal.projectId),
    );
    for (const projectId of projectIds) {
      try {
        dispatched += this.resumePersistedGoalsForProject(projectId);
      } catch {
        // Restart recovery must never prevent daemon boot.
      }
    }
    return dispatched;
  }

  public markGoalReported(projectId: string, status: "milestone" | "completed" | "blocked", goalId?: string): GoalContext | null {
    const goal =
      (goalId ? this.getGoal(goalId) : null) ??
      this.getActiveGoalForProject(projectId) ??
      this.findLatestGoalForProject(projectId);
    if (!goal) return null;
    const now = Date.now();
    if (status === "completed") {
      goal.status = "completed";
      goal.reported = true;
      goal.completedAt = now;
    } else if (status === "blocked") {
      goal.status = "blocked";
      goal.reported = true;
    }
    goal.updatedAt = now;
    this.persistGoal(goal);
    return goal;
  }

  private findLatestGoalForProject(projectId: string): GoalContext | null {
    const rows = this.db.listTeamGoals(projectId);
    const active = rows.find((g) => g.status === "active");
    if (active) return rowToGoalContext(active);
    return rows[0] ? rowToGoalContext(rows[0]) : null;
  }

  private findGoalForTask(taskId: string, projectId?: string): GoalContext | null {
    const rows = this.db.listTeamGoals(projectId);
    for (const g of rows) {
      if (g.taskIds.includes(taskId)) return rowToGoalContext(g);
    }
    return null;
  }

  public onPeerTaskCompleted(projectId: string, taskId: string): void {
    if (!this.isAutonomousTask(taskId)) return;
    const task = this.db.getTask(taskId);
    if (task?.status !== "in_review") return;
    const goal = this.findGoalForTask(taskId, projectId);
    if (goal?.lane === "quick") {
      // Quick lane handles verification and review card deterministically inside executeQuickRun
      return;
    }

    this.core.commitCommand(newId("cmd"), "autonomy.enqueue_verify", () => ({
      result: { taskId, queued: true },
      applyProjections: () => {
        this.db.addInboxNotice("info", `Auto-verifying completed autonomous task '${task.title}'`, {
          projectId,
          agentId: task.assignedAgentId ?? undefined,
        });
      },
      events: [{ topic: "global:status", eventType: "status.updated", payload: this.callbacks.getQuietStatusProjection() }],
      effects: [{ effectType: "task.verify.run", payload: { projectId, taskId, checks: [] } }],
    }));
  }

  public onPeerTaskFailed(projectId: string, taskId: string, errorMsg: string): void {
    if (!this.isAutonomousTask(taskId)) return;
    const task = this.db.getTask(taskId);
    if (!task || task.status === "merged") return;

    const goal = this.findGoalForTask(taskId, projectId) ?? this.getActiveGoalForProject(projectId);
    if (goal?.lane === "quick") return;

    const policy: FailurePolicy = task.failurePolicy ?? goal?.failurePolicy ?? "retry_then_escalate";
    const maxRetries = this.callbacks.getConfig().guardrails.maxTaskAutoRetries;
    const nextRetry = (task.autoRetryCount ?? 0) + 1;
    if (policy !== "fail_mission" && nextRetry <= maxRetries) {
      this.requeueTaskForRetry(projectId, task, nextRetry, errorMsg);
      return;
    }

    this.releaseAuthorAgentIfIdleable(projectId, taskId, task.assignedAgentId, `Blocked: ${errorMsg.slice(0, 60)}`);
    if (goal) {
      if (policy === "degrade_partial") {
        this.dispatchUnblockedTasks(projectId, goal.goalId);
        this.checkGoalCompletion(projectId, goal);
        return;
      }
      goal.status = "blocked";
      goal.updatedAt = Date.now();
      this.persistGoal(goal);
      this.dispatchUnblockedTasks(projectId, goal.goalId);
      this.enqueuePmGoalCheck(projectId, goal.goalId, "task_blocked", task.id, [errorMsg]);
    }
  }

  public onVerificationCompleted(projectId: string, taskId: string, report: VerificationReportRecord): void {
    const task = this.db.getTask(taskId);
    if (report.verdict === "pass" && task?.assignedAgentId) {
      const author = this.db.getAgent(task.assignedAgentId);
      if (author?.profileId) {
        this.callbacks.onTaskVerified?.({ projectId, task, author, report });
      }
    }
    if (!this.isAutonomousTask(taskId)) return;

    const goal = this.findGoalForTask(taskId, projectId) ?? this.getActiveGoalForProject(projectId);

    if (report.verdict === "pass") {
      this.releaseAuthorAgentIfIdleable(projectId, taskId, task?.assignedAgentId ?? null, `Verified: ${task?.title.slice(0, 60) ?? taskId}`);
      if (goal && goal.lane !== "quick") {
        this.dispatchUnblockedTasks(projectId, goal.goalId);
        this.checkGoalCompletion(projectId, goal);
      }
      return;
    }

    if (goal?.lane === "quick") return;

    if (report.verdict === "fail" && task && task.status !== "merged") {
      const policy: FailurePolicy = task.failurePolicy ?? goal?.failurePolicy ?? "retry_then_escalate";
      const maxRetries = this.callbacks.getConfig().guardrails.maxTaskAutoRetries;
      const nextRetry = (task.autoRetryCount ?? 0) + 1;
      const findingsText = formatVerifierRetryFeedback(report, (t) => this.scrubber.scrub(t));

      if (policy !== "fail_mission" && nextRetry <= maxRetries) {
        this.requeueTaskForRetry(projectId, task, nextRetry, findingsText);
        return;
      }

      this.releaseAuthorAgentIfIdleable(projectId, taskId, task.assignedAgentId, `Blocked after ${maxRetries} retries`);
      if (goal) {
        if (policy === "degrade_partial") {
          this.dispatchUnblockedTasks(projectId, goal.goalId);
          this.checkGoalCompletion(projectId, goal);
          return;
        }
        goal.status = "blocked";
        goal.updatedAt = Date.now();
        this.persistGoal(goal);
        this.dispatchUnblockedTasks(projectId, goal.goalId);
        this.enqueuePmGoalCheck(projectId, goal.goalId, "task_blocked", task.id, report.findings);
      }
      return;
    }

    if (report.verdict === "needs_human" && goal) {
      this.releaseAuthorAgentIfIdleable(projectId, taskId, task?.assignedAgentId ?? null, `Needs review: ${task?.title.slice(0, 50) ?? taskId}`);
      this.dispatchUnblockedTasks(projectId, goal.goalId);
      this.enqueuePmGoalCheck(projectId, goal.goalId, "needs_human", taskId, report.findings);
    }
  }

  private releaseAuthorAgentIfIdleable(
    projectId: string,
    finishedTaskId: string,
    authorAgentId: string | null,
    summary: string,
  ): void {
    if (!authorAgentId) return;
    const author = this.db.getAgent(authorAgentId);
    if (author?.scope !== "peer") return;
    if (author.status !== "waiting_review" && author.status !== "error") return;

    const hasOtherActiveTask = this.db
      .listTasks(projectId)
      .some((t) => t.id !== finishedTaskId && t.assignedAgentId === author.id && (t.status === "claimed" || t.status === "in_review"));
    if (hasOtherActiveTask) return;

    this.db.runAtomicWrite(() => {
      const fresh = this.db.getAgent(author.id);
      if (fresh && (fresh.status === "waiting_review" || fresh.status === "error")) {
        this.db.updateAgentStatus(fresh.id, "idle", { lastSummary: this.scrubber.scrub(summary) });
      }
    });
    this.core.emitDirectEvent(`bot:${author.id}:timeline`, "agent.status", { agentId: author.id, status: "idle" });
    this.core.emitDirectEvent("global:status", "status.updated", this.callbacks.getQuietStatusProjection());
    this.dispatchUnblockedTasks(projectId);
  }

  private requeueTaskForRetry(projectId: string, task: TaskRecord, nextRetry: number, findingsText: string): void {
    const cleanFeedback = this.scrubber.scrub(findingsText);
    const updatedTask: TaskRecord = {
      ...task,
      status: "ready",
      autoRetryCount: nextRetry,
      specMd: appendRetryFeedback(task.specMd, nextRetry, cleanFeedback),
      updatedAt: Date.now(),
    };

    const existingAuthor = task.assignedAgentId ? this.db.getAgent(task.assignedAgentId) : null;
    const canReuseAuthor =
      existingAuthor &&
      existingAuthor.projectId === projectId &&
      existingAuthor.scope === "peer" &&
      existingAuthor.status !== "stopped" &&
      existingAuthor.status !== "paused";

    this.db.runAtomicWrite(() => {
      this.db.upsertTask(updatedTask);
      if (canReuseAuthor && existingAuthor && (existingAuthor.status === "waiting_review" || existingAuthor.status === "error")) {
        this.db.updateAgentStatus(existingAuthor.id, "idle", {
          lastSummary: `Retrying '${task.title.slice(0, 50)}' (${nextRetry})`,
        });
      }
      this.db.addInboxNotice("info", `Auto-retrying '${task.title}' (attempt ${nextRetry}) after verifier feedback`, {
        projectId,
        agentId: existingAuthor?.id,
      });
    });

    this.core.emitDirectEvent(`project:${projectId}:board`, "task.updated", updatedTask);
    this.core.emitDirectEvent("global:status", "status.updated", this.callbacks.getQuietStatusProjection());

    const dispatchAgentId = canReuseAuthor && existingAuthor && this.db.getAgent(existingAuthor.id)?.status === "idle"
      ? existingAuthor.id
      : undefined;
    try {
      this.callbacks.dispatchTask({
        projectId,
        taskId: task.id,
        agentId: dispatchAgentId,
        autonomous: true,
      });
    } catch {
      // If all peers are busy or at concurrency cap, dispatchUnblockedTasks will pick it up later
    }
  }

  public dispatchUnblockedTasks(projectId: string, goalId?: string): number {
    const goal =
      (goalId ? this.getGoal(goalId) : null) ??
      this.getActiveGoalForProject(projectId) ??
      this.findLatestGoalForProject(projectId);
    if (!goal || goal.status === "completed") return 0;

    const allTasks = this.db.listTasks(projectId);
    const taskMap = new Map(allTasks.map((t) => [t.id, t]));
    const readyCandidates = goal.taskIds
      .map((id) => taskMap.get(id))
      .filter((t): t is TaskRecord => Boolean(t && t.status === "ready"))
      .filter((t) =>
        (t.dependsOn ?? []).every((depId) => {
          const dep = taskMap.get(depId);
          return dep ? dep.status === "verified" || dep.status === "merged" : false;
        }),
      )
      .sort((a, b) => a.priority - b.priority || a.createdAt - b.createdAt);

    if (readyCandidates.length === 0) return 0;

    const maxConcurrent = this.callbacks.getConfig().guardrails.maxConcurrentBotsPerProject;
    let dispatched = 0;

    for (const candidate of readyCandidates) {
      const chosenAgent = this.pickOrSpawnPeerForDispatch(projectId, candidate, maxConcurrent);
      if (!chosenAgent) break;
      try {
        this.callbacks.dispatchTask({
          projectId,
          taskId: candidate.id,
          agentId: chosenAgent.id,
          autonomous: true,
        });
        dispatched += 1;
      } catch {
        break;
      }
    }
    return dispatched;
  }

  private pickOrSpawnPeerForDispatch(
    projectId: string,
    task: TaskRecord,
    maxConcurrent: number,
  ): AgentRecord | null {
    const allAgents = this.db.listAgents(projectId);
    const activePeers = allAgents.filter((a) => a.scope === "peer" && a.status !== "stopped");
    const idlePeers = activePeers.filter((a) => a.status === "idle");

    if (task.assignedAgentId) {
      const preferred = idlePeers.find((a) => a.id === task.assignedAgentId);
      if (preferred) return preferred;
    }

    const allTasks = this.db.listTasks(projectId);
    const hasUnmergedWork = (agentId: string): boolean =>
      allTasks.some(
        (t) =>
          t.assignedAgentId === agentId &&
          (t.status === "claimed" || t.status === "in_review" || t.status === "verified" || t.status === "awaiting_human"),
      );

    const cleanIdle =
      (task.engagementId
        ? idlePeers.find((a) => a.engagementId === task.engagementId && !hasUnmergedWork(a.id))
        : undefined) ?? idlePeers.find((a) => !hasUnmergedWork(a.id));
    if (cleanIdle) return cleanIdle;

    if (activePeers.length < maxConcurrent) {
      return this.callbacks.spawnPeerBot({
        projectId,
        name: `Auto-Peer-${activePeers.length + 1}`,
        taskId: task.id,
        ...(task.engagementId ? { engagementId: task.engagementId } : {}),
        autonomyLevel: "high",
      });
    }

    // Never reuse a peer that still holds an unmerged verified/claimed/in_review worktree.
    return null;
  }

  private checkGoalCompletion(projectId: string, goal: GoalContext): void {
    if (goal.taskIds.length === 0) return;
    const allTasks = this.db.listTasks(projectId);
    const taskMap = new Map(allTasks.map((t) => [t.id, t]));
    const goalTasks = goal.taskIds.map((id) => taskMap.get(id)).filter((t): t is TaskRecord => Boolean(t));
    if (goalTasks.length !== goal.taskIds.length) return;

    const policy: FailurePolicy = goal.failurePolicy ?? "retry_then_escalate";
    const allDone =
      policy === "degrade_partial"
        ? goalTasks.every((t) => t.status === "verified" || t.status === "merged" || t.status === "blocked") &&
          goalTasks.some((t) => t.status === "verified" || t.status === "merged")
        : goalTasks.every((t) => t.status === "verified" || t.status === "merged");
    if (!allDone) return;

    const now = Date.now();
    goal.status = "completed";
    goal.completedAt = now;
    goal.updatedAt = now;
    this.persistGoal(goal);
    if (!goal.reported) {
      this.enqueuePmGoalCheck(projectId, goal.goalId, "all_verified");
    }
  }

  private enqueuePmGoalCheck(
    projectId: string,
    goalId: string,
    outcome: "all_verified" | "task_blocked" | "needs_human",
    taskId?: string,
    findings?: string[],
  ): void {
    const key = `${goalId}:${outcome}:${taskId ?? ""}`;
    if (this.pendingCheckKeys.has(key)) return;
    const taskEngId = taskId ? this.db.getTask(taskId)?.engagementId : null;
    const goalEngId = this.getGoal(goalId)?.engagementId ?? null;
    const targetEngagementId = taskEngId ?? goalEngId ?? null;
    const projectPms = this.db.listAgents(projectId).filter((a) => a.scope === "project" && a.status !== "stopped");
    const pm =
      (targetEngagementId ? projectPms.find((a) => a.engagementId === targetEngagementId) : undefined) ?? projectPms[0];
    if (!pm) return;

    this.pendingCheckKeys.add(key);
    this.core.commitCommand(newId("cmd"), "autonomy.pm_goal_check", () => ({
      result: { goalId, outcome, queued: true },
      applyProjections: () => {},
      events: [],
      effects: [
        {
          effectType: "pm.goal.check",
          payload: {
            projectId,
            pmAgentId: pm.id,
            goalId,
            outcome,
            ...(taskId ? { taskId } : {}),
            ...(findings && findings.length > 0 ? { findings } : {}),
            checkKey: key,
          },
        },
      ],
    }));
  }

  public async executePmGoalCheck(payload: {
    projectId: string;
    pmAgentId: string;
    goalId: string;
    outcome: "all_verified" | "task_blocked" | "needs_human";
    taskId?: string;
    findings?: string[];
    checkKey?: string;
  }): Promise<void> {
    try {
      const project = this.db.getProject(payload.projectId);
      const goal = this.getGoal(payload.goalId);
      if (!project || !goal || goal.reported) return;

      const tasks = goal.taskIds.map((id) => this.db.getTask(id)).filter((t): t is TaskRecord => Boolean(t));
      const verifiedIds = tasks.filter((t) => t.status === "verified" || t.status === "merged").map((t) => t.id);
      const blockedTasks = tasks.filter((t) => t.status === "blocked");

      const statusLines = tasks.map((t) => `- [${t.status}] ${t.title} (${t.id})`).join("\n");
      const findingsBlock =
        payload.findings && payload.findings.length > 0
          ? `\nFindings:\n${payload.findings.map((f) => `- ${this.scrubber.scrub(f)}`).join("\n")}`
          : "";

      const prompt = [
        `Autonomous Goal Check (${goal.goalId}) — outcome: ${payload.outcome}`,
        `Goal: ${goal.goal}`,
        `Tasks:\n${statusLines || "(none)"}`,
        findingsBlock,
        payload.outcome === "all_verified"
          ? "All tasks passed independent verification! Call `bf_report_to_manager` with status='completed', verifiedTaskIds, and a concise verified summary."
          : "A task is blocked or needs review. Inspect/resolve if possible, or call `bf_report_to_manager` with status='blocked' and blockedReasons.",
      ]
        .filter(Boolean)
        .join("\n\n");

      await this.callbacks.runAgentTurn(payload.pmAgentId, prompt, {
        emitTopic: `bot:${payload.pmAgentId}:timeline`,
        namespace: `project:${project.slug}`,
        autonomyLevel: goal.autonomyLevel,
        reasoningEffort: goal.reasoningEffort,
      });

      const refreshedGoal = this.getGoal(payload.goalId);
      // Deterministic safety net: if PM did not call bf_report_to_manager during its turn (e.g. offline mock),
      // report cleanly so Main Manager still wakes and posts a verified/blocked Review card.
      if (refreshedGoal && !refreshedGoal.reported && (payload.outcome === "all_verified" || payload.outcome === "task_blocked")) {
        const reportStatus = payload.outcome === "all_verified" && blockedTasks.length === 0 ? "completed" : "blocked";
        const blockedReasons =
          reportStatus === "blocked"
            ? blockedTasks.map((t) => `${t.title} (${t.id}) blocked${payload.findings?.length ? `: ${payload.findings[0]}` : ""}`)
            : [];
        const summary =
          reportStatus === "completed"
            ? `All ${verifiedIds.length} autonomous task(s) for goal "${refreshedGoal.goal}" passed independent verification.`
            : `Goal "${refreshedGoal.goal}" blocked on ${blockedTasks.length} task(s): ${blockedReasons.join("; ")}`;

        await this.callbacks.onGoalReportFallback({
          project,
          goal: refreshedGoal,
          status: reportStatus,
          summary: this.scrubber.scrub(summary),
          verifiedTaskIds: verifiedIds,
          blockedReasons,
        });
      }
    } finally {
      if (payload.checkKey) {
        this.pendingCheckKeys.delete(payload.checkKey);
      }
    }
  }
}
