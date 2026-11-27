import {
  newId,
  type ArtifactLeaseRecord,
  type EscalationRecord,
  type FailurePolicy,
  type HubConfig,
  type TaskRecord,
} from "@bot-factory/shared";
import type { CommandCore } from "../core/commandCore";
import type { StateDatabase } from "../db/database";
import { captureCheckpoint, restoreCheckpoint, runGit } from "../git/worktrees";
import type { Context } from "../kernel/context";
import { Service } from "../kernel/service";

const LEASE_REAP_INTERVAL_MS = 15_000;
const DEFAULT_LEASE_TTL_MS = 120_000;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 30_000;

export interface TaskLeaseManagerDeps {
  db: StateDatabase;
  core: CommandCore;
  getConfig: () => HubConfig;
  onLeaseExpiredAbort?: (task: TaskRecord) => Promise<void> | void;
  onTaskRequeued?: (task: TaskRecord) => void;
  onMissionFailed?: (missionId: string, task: TaskRecord, reason: string) => void;
  onEscalationCreated?: (escalation: EscalationRecord) => void;
}

export interface AcquireLeaseResult {
  task: TaskRecord;
  leases: ArtifactLeaseRecord[];
  leaseToken: string;
  expiresAt: number;
}

export interface ReapExpiredLeasesOutcome {
  taskId: string;
  action: "requeued" | "escalated" | "degraded" | "mission_failed";
  checkpointSha: string | null;
  escalation?: EscalationRecord;
}

function normalizeOwnedPath(raw: string): string {
  const posix = raw
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\.\//, "")
    .replace(/\/+/g, "/")
    .replace(/\/$/, "");
  if (!posix) return "";
  return process.platform === "win32" ? posix.toLowerCase() : posix;
}

function pathsOverlap(a: string, b: string): boolean {
  if (!a || !b) return false;
  if (a === "*" || b === "*") return true;
  if (a === b) return true;
  return a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

/**
 * Control-plane Kernel Service managing fenced task & artifact leases,
 * 30s heartbeat renewals, 15s expired-lease reaping, failure policies, and
 * checkpoint-SHA crash recovery.
 */
export class TaskLeaseManager extends Service {
  private readonly db: StateDatabase;
  private readonly core: CommandCore;
  private readonly getConfig: () => HubConfig;
  private readonly onLeaseExpiredAbort?: TaskLeaseManagerDeps["onLeaseExpiredAbort"];
  private readonly onTaskRequeued?: TaskLeaseManagerDeps["onTaskRequeued"];
  private readonly onMissionFailed?: TaskLeaseManagerDeps["onMissionFailed"];
  private readonly onEscalationCreated?: TaskLeaseManagerDeps["onEscalationCreated"];
  private readonly heartbeatStoppers = new Map<string, () => void>();

  constructor(ctx: Context, deps: TaskLeaseManagerDeps) {
    super(ctx, { name: "taskLeaseManager", provide: "taskLeaseManager" });
    this.db = deps.db;
    this.core = deps.core;
    this.getConfig = deps.getConfig;
    this.onLeaseExpiredAbort = deps.onLeaseExpiredAbort;
    this.onTaskRequeued = deps.onTaskRequeued;
    this.onMissionFailed = deps.onMissionFailed;
    this.onEscalationCreated = deps.onEscalationCreated;
  }

  protected override onStart(): void {
    const unregisterTick = this.core.registerTick(LEASE_REAP_INTERVAL_MS, async () => {
      await this.reapExpiredLeases();
    });
    this.ctx.effect(() => {
      unregisterTick();
    });
  }

  protected override onStop(): void {
    for (const stop of this.heartbeatStoppers.values()) {
      stop();
    }
    this.heartbeatStoppers.clear();
  }

  protected override onStopSync(): void {
    for (const stop of this.heartbeatStoppers.values()) {
      stop();
    }
    this.heartbeatStoppers.clear();
  }

  public acquireLease(
    projectId: string,
    taskId: string,
    agentId: string,
    ownedPaths: string[] = [],
    ttlMs = DEFAULT_LEASE_TTL_MS,
  ): AcquireLeaseResult {
    const now = Date.now();
    const durationMs = Math.max(1_000, Math.trunc(ttlMs));
    const normalizedKeys = [...new Set(ownedPaths.map(normalizeOwnedPath).filter(Boolean))];
    const leaseToken = newId("lse");

    // Check hierarchical prefix overlaps against active leases in the project before claiming
    if (normalizedKeys.length > 0) {
      const activeRows = this.db.db
        .query("SELECT resource_key, task_id FROM artifact_leases WHERE project_id = ? AND expires_at > ? AND task_id != ?")
        .all(projectId, now, taskId) as Array<{ resource_key: string; task_id: string }>;

      for (const row of activeRows) {
        const existingNorm = normalizeOwnedPath(row.resource_key);
        for (const candidate of normalizedKeys) {
          if (pathsOverlap(candidate, existingNorm)) {
            throw new Error(`artifact_lock_conflict:${row.resource_key}`);
          }
        }
      }
    }

    const res = this.db.acquireTaskAndArtifactLeases({
      taskId,
      projectId,
      agentId,
      leaseToken,
      resourceKeys: normalizedKeys,
      leaseDurationMs: durationMs,
      now,
    });

    if (!res.ok) {
      if (res.reason === "artifact_lease_conflict") {
        throw new Error(`artifact_lock_conflict:${res.conflictKey ?? ""}`);
      }
      throw new Error(res.reason);
    }

    return {
      task: res.task,
      leases: res.leases,
      leaseToken,
      expiresAt: now + durationMs,
    };
  }

  public renewHeartbeat(
    taskId: string,
    leaseToken: string,
    opts?: { agentId?: string; ttlMs?: number; checkpointSha?: string; now?: number },
  ): boolean {
    const task = this.db.getTask(taskId);
    const agentId = opts?.agentId ?? task?.leaseOwnerAgentId ?? task?.assignedAgentId ?? "";
    if (!agentId) return false;
    return this.db.renewTaskLeaseHeartbeat({
      taskId,
      agentId,
      leaseToken,
      leaseDurationMs: Math.max(1_000, Math.trunc(opts?.ttlMs ?? DEFAULT_LEASE_TTL_MS)),
      checkpointSha: opts?.checkpointSha,
      now: opts?.now,
    });
  }

  public startHeartbeat(
    taskId: string,
    leaseToken: string,
    opts?: {
      agentId?: string;
      intervalMs?: number;
      ttlMs?: number;
      getCheckpointSha?: () => string | undefined;
    },
  ): () => void {
    this.stopHeartbeat(taskId);
    const stopInterval = this.ctx.setInterval(() => {
      try {
        this.renewHeartbeat(taskId, leaseToken, {
          agentId: opts?.agentId,
          ttlMs: opts?.ttlMs,
          checkpointSha: opts?.getCheckpointSha?.(),
        });
      } catch {
        // Never allow heartbeat renewal errors to crash timer loop
      }
    }, opts?.intervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS);

    const stop = () => {
      stopInterval();
      if (this.heartbeatStoppers.get(taskId) === stop) {
        this.heartbeatStoppers.delete(taskId);
      }
    };
    this.heartbeatStoppers.set(taskId, stop);
    return stop;
  }

  public stopHeartbeat(taskId: string): void {
    const stop = this.heartbeatStoppers.get(taskId);
    if (stop) {
      stop();
    }
  }

  public releaseLease(taskId: string, leaseToken?: string): number {
    this.stopHeartbeat(taskId);
    return this.db.releaseArtifactLeasesForTask(taskId, {
      ...(leaseToken !== undefined ? { leaseToken } : {}),
      clearTaskLease: true,
    });
  }

  public async reapExpiredLeases(now = Date.now()): Promise<ReapExpiredLeasesOutcome[]> {
    const expired = this.db.listExpiredClaimedTasks(now);
    if (expired.length === 0) {
      return [];
    }

    const outcomes: ReapExpiredLeasesOutcome[] = [];
    const maxRetries = Math.max(0, Math.trunc(this.getConfig().guardrails.maxTaskAutoRetries ?? 2));

    for (const task of expired) {
      if (this.onLeaseExpiredAbort) {
        try {
          await this.onLeaseExpiredAbort(task);
        } catch {
          // Best-effort abort on expired lease
        }
      }

      this.releaseLease(task.id, task.leaseToken ?? undefined);

      let capturedSha: string | null = task.checkpointSha ?? null;
      const agentId = task.leaseOwnerAgentId ?? task.assignedAgentId ?? null;
      const agent = agentId ? this.db.getAgent(agentId) : null;
      const cwd = agent?.worktreePath ?? null;
      if (agent && cwd) {
        try {
          const nextTurn = this.db.incrementAgentTurnCounter(agent.id);
          const cp = await captureCheckpoint(this.db, { agentId: agent.id, cwd, turnNum: nextTurn });
          capturedSha = cp.commitSha;
        } catch {
          // Non-git fallback preserves existing checkpointSha
        }
      }

      const policy: FailurePolicy = task.failurePolicy ?? "retry_then_escalate";
      const currentAutoRetries = task.autoRetryCount ?? 0;

      if (policy === "retry_then_escalate" && currentAutoRetries < maxRetries) {
        const nextRetry = currentAutoRetries + 1;
        const updated = this.db.runAtomicWrite(() => {
          const fresh = this.db.getTask(task.id);
          if (fresh?.status !== "claimed") return null;
          const nextTask: TaskRecord = {
            ...fresh,
            status: "ready",
            assignedAgentId: null,
            leaseOwnerAgentId: null,
            leaseToken: null,
            leaseExpiresAt: null,
            checkpointSha: capturedSha ?? fresh.checkpointSha ?? null,
            autoRetryCount: nextRetry,
            retryCount: fresh.retryCount + 1,
            updatedAt: now,
          };
          this.db.upsertTask(nextTask);
          this.db.addInboxNotice(
            "warn",
            `Task lease expired for '${fresh.title}' — requeuing auto-retry ${nextRetry}/${maxRetries}.`,
            { projectId: fresh.projectId, agentId: agentId ?? undefined },
          );
          return nextTask;
        });

        if (updated) {
          this.core.emitDirectEvent(`project:${updated.projectId}:board`, "task.updated", updated);
          this.core.emitDirectEvent("global:status", "status.updated", { requeuedTaskId: updated.id });
          try {
            this.onTaskRequeued?.(updated);
          } catch {
            // Isolate callback errors
          }
          outcomes.push({ taskId: updated.id, action: "requeued", checkpointSha: capturedSha });
        }
        continue;
      }

      if (policy === "degrade_partial") {
        const updated = this.db.runAtomicWrite(() => {
          const fresh = this.db.getTask(task.id);
          if (fresh?.status !== "claimed") return null;
          const nextTask: TaskRecord = {
            ...fresh,
            status: "blocked",
            leaseOwnerAgentId: null,
            leaseToken: null,
            leaseExpiresAt: null,
            checkpointSha: capturedSha ?? fresh.checkpointSha ?? null,
            updatedAt: now,
          };
          this.db.upsertTask(nextTask);
          this.db.addInboxNotice(
            "warn",
            `Task '${fresh.title}' lease expired (degrade_partial); continuing remaining mission work.`,
            { projectId: fresh.projectId, agentId: agentId ?? undefined },
          );
          return nextTask;
        });

        if (updated) {
          this.core.emitDirectEvent(`project:${updated.projectId}:board`, "task.updated", updated);
          this.core.emitDirectEvent("global:status", "status.updated", { degradedTaskId: updated.id });
          outcomes.push({ taskId: updated.id, action: "degraded", checkpointSha: capturedSha });
        }
        continue;
      }

      if (policy === "fail_mission") {
        const result = this.db.runAtomicWrite(() => {
          const fresh = this.db.getTask(task.id);
          if (fresh?.status !== "claimed") return null;
          const nextTask: TaskRecord = {
            ...fresh,
            status: "blocked",
            leaseOwnerAgentId: null,
            leaseToken: null,
            leaseExpiresAt: null,
            checkpointSha: capturedSha ?? fresh.checkpointSha ?? null,
            updatedAt: now,
          };
          this.db.upsertTask(nextTask);

          if (fresh.missionId) {
            this.db.db
              .query("UPDATE team_goals SET status = 'blocked', updated_at = ? WHERE id = ?")
              .run(now, fresh.missionId);
          }

          const escalation = this.buildMissionBlockedEscalation(
            nextTask,
            agentId,
            capturedSha,
            "Task lease expired under fail_mission policy.",
            now,
          );
          this.db.insertEscalation(escalation);
          this.db.addInboxNotice(
            "action",
            `Mission failed after lease expiry on '${fresh.title}'`,
            { projectId: fresh.projectId, agentId: agentId ?? undefined },
          );
          return { nextTask, escalation };
        });

        if (result) {
          this.core.emitDirectEvent(`project:${result.nextTask.projectId}:board`, "task.updated", result.nextTask);
          this.core.emitDirectEvent("global:status", "escalation.created", result.escalation);
          this.core.emitDirectEvent("global:status", "status.updated", { failedTaskId: result.nextTask.id });
          if (result.nextTask.missionId) {
            try {
              this.onMissionFailed?.(
                result.nextTask.missionId,
                result.nextTask,
                "Task lease expired under fail_mission policy.",
              );
            } catch {
              // Isolate callback errors
            }
          }
          try {
            this.onEscalationCreated?.(result.escalation);
          } catch {
            // Isolate callback errors
          }
          outcomes.push({
            taskId: result.nextTask.id,
            action: "mission_failed",
            checkpointSha: capturedSha,
            escalation: result.escalation,
          });
        }
        continue;
      }

      // retry_then_escalate with retries exhausted -> move to awaiting_human and escalate
      const escalatedResult = this.db.runAtomicWrite(() => {
        const fresh = this.db.getTask(task.id);
        if (fresh?.status !== "claimed") return null;
        const nextTask: TaskRecord = {
          ...fresh,
          status: "awaiting_human",
          leaseOwnerAgentId: null,
          leaseToken: null,
          leaseExpiresAt: null,
          checkpointSha: capturedSha ?? fresh.checkpointSha ?? null,
          updatedAt: now,
        };
        this.db.upsertTask(nextTask);
        const escalation = this.buildMissionBlockedEscalation(
          nextTask,
          agentId,
          capturedSha,
          `Task lease expired after ${currentAutoRetries} auto-retry attempts.`,
          now,
        );
        this.db.insertEscalation(escalation);
        this.db.addInboxNotice(
          "action",
          `Task '${fresh.title}' requires human intervention after lease expiry.`,
          { projectId: fresh.projectId, agentId: agentId ?? undefined },
        );
        return { nextTask, escalation };
      });

      if (escalatedResult) {
        this.core.emitDirectEvent(`project:${escalatedResult.nextTask.projectId}:board`, "task.updated", escalatedResult.nextTask);
        this.core.emitDirectEvent("global:status", "escalation.created", escalatedResult.escalation);
        this.core.emitDirectEvent("global:status", "status.updated", { escalatedTaskId: escalatedResult.nextTask.id });
        try {
          this.onEscalationCreated?.(escalatedResult.escalation);
        } catch {
          // Isolate callback errors
        }
        outcomes.push({
          taskId: escalatedResult.nextTask.id,
          action: "escalated",
          checkpointSha: capturedSha,
          escalation: escalatedResult.escalation,
        });
      }
    }

    return outcomes;
  }

  public async restoreFromCheckpointIfPresent(params: {
    taskId: string;
    agentId: string;
    currentCwd: string;
    checkpointId?: string;
  }): Promise<{ restored: boolean; commitSha: string | null }> {
    const task = this.db.getTask(params.taskId);
    const targetSha = task?.checkpointSha ?? null;
    if (!params.checkpointId && !targetSha) {
      return { restored: false, commitSha: null };
    }

    if (params.checkpointId) {
      await restoreCheckpoint(this.db, {
        agentId: params.agentId,
        currentCwd: params.currentCwd,
        checkpointId: params.checkpointId,
      });
      const row = this.db.getCheckpoint(params.checkpointId);
      return { restored: true, commitSha: row?.commitSha ?? targetSha };
    }

    if (!targetSha) {
      return { restored: false, commitSha: null };
    }

    const row = this.db.db
      .query("SELECT id, agent_id FROM checkpoints WHERE commit_sha = ? ORDER BY created_at DESC LIMIT 1")
      .get(targetSha) as { id: string; agent_id: string } | null;

    if (row) {
      try {
        await restoreCheckpoint(this.db, {
          agentId: row.agent_id,
          currentCwd: params.currentCwd,
          checkpointId: row.id,
        });
        return { restored: true, commitSha: targetSha };
      } catch {
        // Fall through to direct SHA check if worktree cwd changed across retry
      }
    }

    const typeCheck = await runGit(["cat-file", "-t", targetSha], params.currentCwd, { allowFail: true });
    if (typeCheck.code !== 0 || typeCheck.stdout !== "commit") {
      return { restored: false, commitSha: null };
    }

    await runGit(["read-tree", "--reset", "-u", targetSha], params.currentCwd);
    await runGit(["checkout-index", "-f", "-a"], params.currentCwd);
    await runGit(["clean", "-fd"], params.currentCwd);
    return { restored: true, commitSha: targetSha };
  }

  private buildMissionBlockedEscalation(
    task: TaskRecord,
    agentId: string | null,
    checkpointSha: string | null,
    reason: string,
    now: number,
  ): EscalationRecord {
    return {
      id: newId("esc"),
      kind: "mission_blocked",
      projectId: task.projectId,
      missionId: task.missionId ?? null,
      taskId: task.id,
      agentId,
      sessionId: null,
      riskTier: "high",
      title: `Task stalled: ${task.title}`,
      summary: reason,
      report: {
        evidence: [
          `taskId=${task.id}`,
          `autoRetryCount=${task.autoRetryCount ?? 0}`,
          `failurePolicy=${task.failurePolicy ?? "retry_then_escalate"}`,
          ...(checkpointSha ? [`checkpointSha=${checkpointSha}`] : []),
        ],
        options: [
          {
            id: "retry_from_checkpoint",
            label: "Retry From Checkpoint",
            summary: "Reset task to ready and resume from the latest captured checkpoint SHA.",
            riskTier: "low",
            pros: ["Preserves prior progress in the worktree checkpoint."],
            cons: ["May hit the same blocker if underlying cause is external."],
            reversibility: "reversible",
          },
          {
            id: "abort_task",
            label: "Mark Blocked & Skip",
            summary: "Leave the task blocked and allow operator to manually intervene.",
            riskTier: "low",
            pros: ["Stops further compute spend immediately."],
            cons: ["Dependent tasks will remain blocked until resolved."],
            reversibility: "reversible",
          },
        ],
        steelman: {
          retry_from_checkpoint: "Useful when the timeout was caused by transient lock or process stall.",
          abort_task: "Best when repeated retries failed and human diagnosis is needed.",
        },
        assumptions: [
          {
            id: "asm_checkpoint_valid",
            statement: checkpointSha
              ? `Checkpoint ${checkpointSha} reflects the latest safe worktree state.`
              : "No checkpoint SHA was recorded before lease expiry.",
            confidence: checkpointSha ? "high" : "low",
            verified: Boolean(checkpointSha),
            ...(checkpointSha ? { evidenceRef: checkpointSha } : {}),
          },
        ],
        recommendation: null,
        secondOpinion: null,
      },
      state: "pending",
      decision: null,
      decidedBy: null,
      channel: null,
      nonceHash: null,
      resumePolicy: "manual",
      createdAt: now,
      expiresAt: now + 24 * 60 * 60_000,
      decidedAt: null,
    };
  }
}
