import { existsSync } from "node:fs";
import type { CheckpointRecord, ProjectRecord, RpcCommand, SubscriptionTopic, TaskRecord } from "@bot-factory/shared";
import {
  listWorktreeChangedFiles,
  makeCheckpointScopeKey,
  mergeBotWorktree,
  removeBotWorktree,
  restoreCheckpoint,
} from "../git/worktrees";
import type { EngineOperations } from "./engineContext";


export async function cleanupUnusedWorktreeOnHardStop(ctx: EngineOperations, agentId: string): Promise<void> {
    const agent = ctx.db.getAgent(agentId);
    if (!agent) return;
    if (agent.scope !== "peer" || !agent.worktreePath || !agent.projectId) return;
    const project = ctx.db.getProject(agent.projectId);
    if (!project || agent.worktreePath === project.repoPath || !existsSync(agent.worktreePath)) return;

    const hasActiveOrUnmergedTask = ctx.db
      .listTasks(project.id)
      .some(
        (t) =>
          t.assignedAgentId === agent.id &&
          (t.status === "claimed" || t.status === "in_review" || t.status === "verified"),
      );
    if (hasActiveOrUnmergedTask) return;

    const changed = await listWorktreeChangedFiles(agent.worktreePath).catch(() => ["__keep__"]);
    if (changed.length > 0) return;

    const branch = agent.worktreeBranch;
    try {
      removeBotWorktree(project.repoPath, agent.worktreePath);
      if (branch && branch !== "main" && branch !== "master") {
        Bun.spawnSync(["git", "-c", "core.longpaths=true", "branch", "-D", branch], {
          cwd: project.repoPath,
          env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
          stdin: "ignore",
          stdout: "pipe",
          stderr: "pipe",
        });
      }
      ctx.db.runAtomicWrite(() => {
        const fresh = ctx.db.getAgent(agent.id);
        if (fresh) {
          ctx.db.upsertAgent({
            ...fresh,
            worktreePath: null,
            worktreeBranch: null,
            updatedAt: Date.now(),
          });
        }
      });
    } catch {
      // Best-effort unused worktree cleanup
    }
  }

export function listProjectCheckpoints(ctx: EngineOperations, projectId: string, agentId?: string): CheckpointRecord[] {
    const rows = agentId
      ? (ctx.db.db
          .query(
            `SELECT c.* FROM checkpoints c
             JOIN agents a ON a.id = c.agent_id
             WHERE a.project_id = ? AND c.agent_id = ?
             ORDER BY c.created_at DESC LIMIT 100`,
          )
          .all(projectId, agentId) as Array<Record<string, unknown>>)
      : (ctx.db.db
          .query(
            `SELECT c.* FROM checkpoints c
             JOIN agents a ON a.id = c.agent_id
             WHERE a.project_id = ?
             ORDER BY c.created_at DESC LIMIT 100`,
          )
          .all(projectId) as Array<Record<string, unknown>>);

    return rows.map((r) => ({
      id: String(r.id),
      scopeKey: String(r.scope_key),
      agentId: String(r.agent_id),
      cwd: String(r.cwd),
      turnNum: Number(r.turn_num),
      refName: String(r.ref_name),
      commitSha: String(r.commit_sha),
      createdAt: Number(r.created_at),
    }));
  }

export function handleCheckpointList(ctx: EngineOperations, cmd: Extract<RpcCommand, { type: "checkpoint.list" }>) {
    const project = ctx.db.getProject(cmd.projectId);
    if (!project) throw new Error(`Project not found: ${cmd.projectId}`);
    if (cmd.agentId) {
      const agent = ctx.db.getAgent(cmd.agentId);
      if (!agent) throw new Error(`Agent not found: ${cmd.agentId}`);
      if (agent.projectId !== project.id) throw new Error("agent_project_mismatch");
    }
    const checkpoints = listProjectCheckpoints(ctx, project.id, cmd.agentId);
    return ctx.core.commitCommand(cmd.commandId, cmd.type, () => ({
      result: { checkpoints },
      applyProjections: () => {},
      events: [],
      effects: [],
    }));
  }

export function handleCheckpointRollback(ctx: EngineOperations, cmd: Extract<RpcCommand, { type: "checkpoint.rollback" }>) {
    const project = ctx.db.getProject(cmd.projectId);
    if (!project) throw new Error(`Project not found: ${cmd.projectId}`);
    const cp = ctx.db.getCheckpoint(cmd.checkpointId);
    if (!cp) throw new Error(`checkpoint_not_found: ${cmd.checkpointId}`);
    const agent = ctx.db.getAgent(cp.agentId);
    if (!agent || agent.projectId !== project.id) {
      throw new Error("checkpoint_project_mismatch");
    }
    if (agent.status === "working") {
      throw new Error("agent_working_pause_before_rollback");
    }
    const currentCwd = agent.worktreePath ?? project.repoPath;
    if (cp.scopeKey !== makeCheckpointScopeKey(agent.id, currentCwd)) {
      throw new Error("cross_worktree_restore_refused");
    }

    const statusEvt = { topic: "global:status" as SubscriptionTopic, eventType: "status.updated", payload: null as unknown };
    return ctx.core.commitCommand(cmd.commandId, cmd.type, () => ({
      result: { checkpoint: cp, projectId: project.id, agentId: agent.id, queued: true },
      applyProjections: () => {
        ctx.db.addInboxNotice("info", `Rolling back ${agent.name} to checkpoint #${cp.turnNum}`, {
          projectId: project.id,
          agentId: agent.id,
        });
        statusEvt.payload = ctx.getQuietStatusProjection();
      },
      events: [
        { topic: `project:${project.id}:board`, eventType: "board.updated", payload: ctx.getProjectBoardSnapshot(project.id) },
        statusEvt,
      ],
      effects: [
        {
          effectType: "checkpoint.rollback.run",
          payload: { projectId: project.id, agentId: agent.id, currentCwd, checkpointId: cp.id },
        },
      ],
    }));
  }

export async function executeCheckpointRollback(
    ctx: EngineOperations,
    projectId: string,
    agentId: string,
    currentCwd: string,
    checkpointId: string,
  ): Promise<void> {
    try {
      await restoreCheckpoint(ctx.db, { agentId, currentCwd, checkpointId });
      ctx.db.runAtomicWrite(() => {
        const ag = ctx.db.getAgent(agentId);
        if (ag) {
          ctx.db.updateAgentStatus(ag.id, ag.status, {
            lastSummary: `Restored checkpoint ${checkpointId}`,
          });
        }
        ctx.db.addInboxNotice("info", `Checkpoint ${checkpointId} restored cleanly`, { projectId, agentId });
      });
    } catch (err) {
      const msg = ctx.scrubber.scrub(err instanceof Error ? err.message : String(err));
      ctx.db.runAtomicWrite(() => {
        ctx.db.addInboxNotice("action", `Checkpoint rollback failed (${checkpointId}): ${msg.slice(0, 120)}`, {
          projectId,
          agentId,
        });
      });
    }
    ctx.core.emitDirectEvent(`project:${projectId}:board`, "board.updated", ctx.getProjectBoardSnapshot(projectId));
    ctx.core.emitDirectEvent("global:status", "status.updated", ctx.getQuietStatusProjection());
  }

export function handleTaskMerge(ctx: EngineOperations, cmd: Extract<RpcCommand, { type: "task.merge" }>) {
    const project = ctx.db.getProject(cmd.projectId);
    if (!project) throw new Error(`Project not found: ${cmd.projectId}`);
    const task = ctx.db.getTask(cmd.taskId);
    if (!task) throw new Error(`Task not found: ${cmd.taskId}`);
    if (task.projectId !== project.id) throw new Error("task_project_mismatch");
    if (task.status === "merged") throw new Error("task_already_merged");
    if (task.status !== "verified" && !cmd.overrideReason?.trim()) {
      throw new Error(`task_not_verified:${task.status}`);
    }

    const agent = task.assignedAgentId ? ctx.db.getAgent(task.assignedAgentId) : null;
    const branch = task.worktreeBranch || agent?.worktreeBranch;
    const worktreePath = agent?.worktreeBranch === branch ? (agent?.worktreePath ?? "") : "";
    if (!branch || branch === "main" || !worktreePath || !existsSync(worktreePath)) {
      throw new Error("task_missing_worktree_for_merge");
    }

    const commitMessage =
      cmd.commitMessage?.trim() ||
      `feat(${project.slug}): ${task.title}${cmd.overrideReason?.trim() ? ` [override: ${ctx.scrubber.scrub(cmd.overrideReason.trim())}]` : ""}`;
    const statusEvt = { topic: "global:status" as SubscriptionTopic, eventType: "status.updated", payload: null as unknown };

    return ctx.core.commitCommand(cmd.commandId, cmd.type, () => ({
      result: { taskId: task.id, projectId: project.id, strategy: cmd.strategy, branch, queued: true },
      applyProjections: () => {
        ctx.db.addInboxNotice("info", `Merging '${task.title}' (${cmd.strategy}) into main`, {
          projectId: project.id,
          agentId: agent?.id,
        });
        statusEvt.payload = ctx.getQuietStatusProjection();
      },
      events: [statusEvt],
      effects: [
        {
          effectType: "task.merge.run",
          payload: {
            projectId: project.id,
            taskId: task.id,
            agentId: agent?.id ?? null,
            worktreePath,
            branch,
            strategy: cmd.strategy,
            commitMessage,
          },
        },
      ],
    }));
  }

export async function executeTaskMerge(ctx: EngineOperations, params: {
    projectId: string;
    taskId: string;
    agentId: string | null;
    worktreePath: string;
    branch: string;
    strategy: "squash" | "merge_commit";
    commitMessage: string;
  }): Promise<void> {
    const project = ctx.db.getProject(params.projectId);
    const task = ctx.db.getTask(params.taskId);
    if (!project || !task || task.status === "merged") return;

    const agent = params.agentId ? ctx.db.getAgent(params.agentId) : null;
    if (agent) {
      await ctx.subagentManager.cleanupSubagentsForParent(agent.id);
      await ctx.abortAndCloseAgentSession(agent, "hard_stop");
    }

    let res: Awaited<ReturnType<typeof mergeBotWorktree>>;
    try {
      res = await mergeBotWorktree({
        repoPath: project.repoPath,
        worktreePath: params.worktreePath,
        branch: params.branch,
        strategy: params.strategy,
        commitMessage: params.commitMessage,
      });
    } catch (err) {
      res = {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
        cleanedWorktree: false,
      };
    }

    if (res.ok) {
      let mergedTask: TaskRecord | null = null;
      ctx.db.runAtomicWrite(() => {
        const freshTask = ctx.db.getTask(task.id);
        if (!freshTask) return;
        const now = Date.now();
        mergedTask = {
          ...freshTask,
          status: "merged",
          worktreeBranch: null,
          updatedAt: now,
        };
        ctx.db.upsertTask(mergedTask);

        if (agent && res.cleanedWorktree) {
          const freshAgent = ctx.db.getAgent(agent.id);
          if (freshAgent) {
            ctx.db.upsertAgent({
              ...freshAgent,
              status: freshAgent.status === "stopped" ? "stopped" : "idle",
              pid: null,
              worktreePath: null,
              worktreeBranch: null,
              lastSummary: `Merged ${params.branch}${res.mergeCommitSha ? ` (${res.mergeCommitSha.slice(0, 7)})` : ""}`,
              updatedAt: now,
            });
          }
        }

        ctx.db.addInboxNotice(
          "info",
          `Merged '${freshTask.title}' into main (${params.strategy}${res.mergeCommitSha ? ` · ${res.mergeCommitSha.slice(0, 7)}` : ""})`,
          { projectId: project.id, agentId: agent?.id },
        );
      });

      if (mergedTask) {
        ctx.core.emitDirectEvent(`project:${project.id}:board`, "task.updated", mergedTask);
      }
      ctx.core.emitDirectEvent(`project:${project.id}:board`, "board.updated", ctx.getProjectBoardSnapshot(project.id));
      ctx.core.emitDirectEvent("global:status", "status.updated", ctx.getQuietStatusProjection());
      ctx.autonomyLoop.dispatchUnblockedTasks(project.id);
      return;
    }

    const cleanErr = ctx.scrubber.scrub(res.error ?? "merge_failed");
    ctx.db.runAtomicWrite(() => {
      ctx.db.addInboxNotice(
        "action",
        `Merge failed for '${task.title}': ${cleanErr}${res.conflicts?.length ? ` (${res.conflicts.join(", ")})` : ""}`,
        { projectId: project.id, agentId: agent?.id },
      );
    });
    ctx.core.emitDirectEvent(`project:${project.id}:board`, "task.merge_failed", {
      taskId: task.id,
      error: cleanErr,
      conflicts: res.conflicts ?? [],
      preMergeRef: res.preMergeRef ?? null,
    });
    ctx.core.emitDirectEvent(`project:${project.id}:board`, "board.updated", ctx.getProjectBoardSnapshot(project.id));
    ctx.core.emitDirectEvent("global:status", "status.updated", ctx.getQuietStatusProjection());
  }

export function handleProjectArchive(ctx: EngineOperations, cmd: Extract<RpcCommand, { type: "project.archive" }>) {
    const project = ctx.db.getProject(cmd.projectId);
    if (!project) throw new Error(`Project not found: ${cmd.projectId}`);
    const updated: ProjectRecord = { ...project, status: cmd.status };
    const statusEvt = { topic: "global:status" as SubscriptionTopic, eventType: "status.updated", payload: null as unknown };

    const committed = ctx.core.commitCommand(cmd.commandId, cmd.type, () => ({
      result: { project: updated },
      applyProjections: () => {
        ctx.db.db.query("UPDATE projects SET status = ? WHERE id = ?").run(cmd.status, project.id);
        ctx.db.addInboxNotice("info", `Project '${project.name}' status → ${cmd.status}`, { projectId: project.id });
        statusEvt.payload = ctx.getQuietStatusProjection();
      },
      events: [
        { topic: "global:status", eventType: "project.updated", payload: updated },
        statusEvt,
      ],
      effects: [],
    }));
    if (cmd.status === "archived") {
      for (const peer of ctx.db.listAgents(project.id).filter((a) => a.scope === "peer")) {
        void ctx.cleanupUnusedWorktreeOnHardStop(peer.id).catch(() => {});
      }
    }
    return committed;
  }

export function handleInboxDismiss(ctx: EngineOperations, cmd: Extract<RpcCommand, { type: "inbox.dismiss" }>) {
    const statusEvt = { topic: "global:status" as SubscriptionTopic, eventType: "status.updated", payload: null as unknown };
    const resObj = { noticeId: cmd.noticeId, dismissed: false };
    return ctx.core.commitCommand(cmd.commandId, cmd.type, () => ({
      result: resObj,
      applyProjections: () => {
        const res = ctx.db.db.query("UPDATE inbox_notices SET dismissed = 1 WHERE id = ? AND dismissed = 0").run(cmd.noticeId);
        resObj.dismissed = res.changes > 0;
        statusEvt.payload = ctx.getQuietStatusProjection();
      },
      events: [statusEvt],
      effects: [],
    }));
  }
