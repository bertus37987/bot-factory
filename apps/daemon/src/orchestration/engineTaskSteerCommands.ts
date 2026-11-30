import {
  newId,
  type AgentRecord,
  type RpcCommand,
  type TaskRecord,
  type TimelineItem,
} from "@bot-factory/shared";
import { createBotWorktree, removeBotWorktree } from "../git/worktrees";
import { expectDefined } from "../utils/assertions";
import type { EngineOperations } from "./engineContext";

export function handleSteerSubmit(ctx: EngineOperations, cmd: Extract<RpcCommand, { type: "steer.submit" }>) {
  const project = ctx.db.getProject(cmd.projectId);
  if (!project) throw new Error(`Project not found: ${cmd.projectId}`);
  const pm = ctx.db.listAgents(project.id).find((a) => a.scope === "project");
  if (!pm?.activeSessionId) throw new Error(`Project Manager missing for project: ${project.id}`);

  const cleanMsg = ctx.scrubber.scrub(cmd.message);
  const now = Date.now();
  const steerItem: TimelineItem = {
    id: newId("msg"),
    agentId: pm.id,
    sessionId: pm.activeSessionId,
    seq: 0,
    kind: "steer",
    role: "user",
    title: "Operator Steer → Project Manager",
    content: cleanMsg,
    createdAt: now,
  };

  return ctx.core.commitCommand(cmd.commandId, cmd.type, () => ({
    result: { pmAgentId: pm.id, steerId: steerItem.id },
    applyProjections: () => {
      ctx.db.appendMessage(steerItem);
      ctx.db.updateAgentStatus(pm.id, "working", { lastSummary: `Steer received: ${cleanMsg.slice(0, 70)}` });
    },
    events: [
      { topic: `bot:${pm.id}:timeline`, eventType: "timeline.item", payload: steerItem },
      { topic: "global:status", eventType: "status.updated", payload: ctx.getQuietStatusProjection() },
    ],
    effects: [
      {
        effectType: "pm.steer.turn",
        payload: {
          projectId: project.id,
          pmAgentId: pm.id,
          message: cleanMsg,
          ...(cmd.reasoningEffort ? { reasoningEffort: cmd.reasoningEffort } : {}),
          ...(cmd.autonomyLevel ? { autonomyLevel: cmd.autonomyLevel } : {}),
        },
      },
    ],
  }));
}

export function handleTaskCreate(ctx: EngineOperations, cmd: Extract<RpcCommand, { type: "task.create" }>) {
  const project = ctx.db.getProject(cmd.projectId);
  if (!project) throw new Error(`Project not found: ${cmd.projectId}`);
  const dependsOn = [...new Set(cmd.dependsOn ?? [])];
  for (const depId of dependsOn) {
    const depTask = ctx.db.getTask(depId);
    if (!depTask || depTask.projectId !== project.id) {
      throw new Error(`unknown_dependency_task:${depId}`);
    }
  }

  const now = Date.now();
  const task: TaskRecord = {
    id: newId("tsk"),
    projectId: project.id,
    parentTaskId: null,
    title: cmd.title,
    specMd: cmd.specMd,
    status: "ready",
    priority: cmd.priority,
    assignedAgentId: null,
    sourceAnnotationId: null,
    worktreeBranch: null,
    handoffPath: null,
    retryCount: 0,
    dependsOn,
    autoRetryCount: 0,
    ...(cmd.engagementId ? { engagementId: cmd.engagementId } : {}),
    createdAt: now,
    updatedAt: now,
  };

  return ctx.core.commitCommand(cmd.commandId, cmd.type, () => ({
    result: { task },
    applyProjections: () => {
      ctx.db.upsertTask(task);
    },
    events: [{ topic: `project:${project.id}:board`, eventType: "task.created", payload: task }],
    effects: [],
  }));
}

export function handleTaskDispatch(ctx: EngineOperations, cmd: Extract<RpcCommand, { type: "task.dispatch" }>) {
  const project = ctx.db.getProject(cmd.projectId);
  if (!project) throw new Error(`Project not found: ${cmd.projectId}`);
  const task = ctx.db.getTask(cmd.taskId);
  if (!task) throw new Error(`Task not found: ${cmd.taskId}`);
  if (task.projectId !== project.id) {
    throw new Error("task_project_mismatch");
  }
  if (task.status !== "ready" && task.status !== "backlog") {
    throw new Error(`task_not_dispatchable:${task.status}`);
  }
  const unmetDeps = (task.dependsOn ?? []).filter((depId) => {
    const dep = ctx.db.getTask(depId);
    return !dep || (dep.status !== "verified" && dep.status !== "merged");
  });
  if (unmetDeps.length > 0) {
    throw new Error(`task_dependencies_unmet:${unmetDeps.join(",")}`);
  }

  let bot: AgentRecord | null = null;
  if (cmd.agentId) {
    bot = ctx.db.getAgent(cmd.agentId);
    if (!bot) throw new Error(`Agent not found: ${cmd.agentId}`);
    if (bot.projectId !== project.id) throw new Error("agent_project_mismatch");
    if (bot.scope !== "peer" && bot.scope !== "sidekick") throw new Error(`agent_invalid_scope:${bot.scope}`);
    if (bot.status === "working") throw new Error("agent_busy");
    if (bot.status === "stopped" || bot.status === "paused" || bot.status === "error") {
      throw new Error(`agent_unavailable:${bot.status}`);
    }
  } else {
    const idlePeers = ctx.db.listAgents(project.id).filter((a) => a.scope === "peer" && a.status === "idle");
    bot =
      (task.engagementId ? idlePeers.find((a) => a.engagementId === task.engagementId) : undefined) ??
      idlePeers[0] ??
      (ctx.handleBotSpawn({
        commandId: newId("cmd"),
        type: "bot.spawn",
        projectId: project.id,
        name: `Peer-${Math.floor(Math.random() * 90 + 10)}`,
        scope: "peer",
        taskId: task.id,
        ...(task.engagementId ? { engagementId: task.engagementId } : {}),
      }) as { agent: AgentRecord }).agent;
  }

  let recreatedWorktree: { worktreePath: string; branch: string } | null = null;
  if (bot.scope === "peer" && !bot.worktreePath) {
    recreatedWorktree = createBotWorktree({
      projectRoot: project.rootPath,
      repoPath: project.repoPath,
      agentId: bot.id,
      taskId: task.id,
      worktreesDir: ctx.runtimeCfg.worktreesDir,
    });
    bot = {
      ...bot,
      worktreePath: recreatedWorktree.worktreePath,
      worktreeBranch: recreatedWorktree.branch,
      updatedAt: Date.now(),
    };
  }

  const updatedTask: TaskRecord = {
    ...task,
    status: "claimed",
    assignedAgentId: bot.id,
    worktreeBranch: bot.worktreeBranch,
    updatedAt: Date.now(),
  };

  try {
    const committed = ctx.core.commitCommand(cmd.commandId, cmd.type, () => ({
      result: { task: updatedTask, agent: bot },
      applyProjections: () => {
        if (recreatedWorktree) {
          ctx.db.upsertAgent(expectDefined(bot));
        }
        ctx.db.upsertTask(updatedTask);
        ctx.db.updateAgentStatus(expectDefined(bot).id, "working", { lastSummary: `Claimed task: ${task.title}` });
      },
      events: [
        { topic: `project:${project.id}:board`, eventType: "task.updated", payload: updatedTask },
        { topic: "global:status", eventType: "status.updated", payload: ctx.getQuietStatusProjection() },
      ],
      effects: [
        {
          effectType: "task.run",
          payload: {
            projectId: project.id,
            taskId: task.id,
            agentId: expectDefined(bot).id,
            ...(task.missionId ? { missionId: task.missionId } : {}),
            ...(task.checkpointSha ? { checkpointSha: task.checkpointSha } : {}),
          },
        },
      ],
    }));
    if (cmd.autonomous) {
      ctx.autonomyLoop.markTaskAutonomous(task.id, project.id);
    }
    return committed;
  } catch (err) {
    if (recreatedWorktree) {
      try {
        void removeBotWorktree(project.repoPath, recreatedWorktree.worktreePath).catch(() => {});
      } catch {
        // Best-effort cleanup
      }
    }
    throw err;
  }
}

export function handleResolveUnknownAdmission(
  ctx: EngineOperations,
  cmd: Extract<RpcCommand, { type: "session.resolve_unknown" }>,
) {
  return ctx.core.commitCommand(cmd.commandId, cmd.type, () => ({
    result: { admissionId: cmd.admissionId, status: "terminal" },
    applyProjections: () => {
      const row = ctx.db.getAdmission(cmd.admissionId);
      if (row?.status !== "unknown") throw new Error("admission_not_unknown");
      if (row.executionGeneration !== cmd.expectedGeneration) throw new Error("stale_generation");
      ctx.db.updateAdmissionStatus(cmd.admissionId, "terminal");
    },
    events: [{ topic: "global:status", eventType: "status.updated", payload: ctx.getQuietStatusProjection() }],
    effects: [],
  }));
}
