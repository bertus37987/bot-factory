import {
  newId,
  type AgentRecord,
  type RpcCommand,
  type SubscriptionTopic,
  type TaskRecord,
  type TimelineItem,
} from "@bot-factory/shared";
import { writeTaskHandoff } from "../git/worktrees";
import { isPathStrictlyWithinRoot } from "../runtimes/nativeHttpRuntime";
import type { EngineOperations } from "./engineContext";

function resolveEngagementPm(
  ctx: EngineOperations,
  projectId: string,
  engagementId?: string | null,
): AgentRecord | null {
  const activePms = ctx.db
    .listAgents(projectId)
    .filter((a) => a.scope === "project" && a.status !== "stopped" && a.status !== "paused");
  if (engagementId) {
    // P1 #2: When an engagement is known, NEVER silently fall back to another team's PM.
    return activePms.find((a) => a.engagementId === engagementId) ?? null;
  }
  return (
    activePms[0] ??
    ctx.db.listAgents(projectId).find((a) => a.scope === "project" && a.status !== "stopped") ??
    ctx.db.listAgents(projectId).find((a) => a.scope === "project") ??
    null
  );
}

export function handleTaskRequest(ctx: EngineOperations, cmd: Extract<RpcCommand, { type: "task.request" }>) {
  const project = ctx.db.getProject(cmd.projectId);
  if (!project) {
    throw new Error(`Project not found: ${cmd.projectId}`);
  }
  const requester = ctx.db.getAgent(cmd.requestedByAgentId);
  if (!requester) {
    throw new Error(`Agent not found: ${cmd.requestedByAgentId}`);
  }
  if (requester.projectId !== project.id) {
    throw new Error("agent_project_mismatch");
  }

  const dependsOn = [...new Set(cmd.dependsOn ?? [])];
  for (const depId of dependsOn) {
    const depTask = ctx.db.getTask(depId);
    if (!depTask || depTask.projectId !== project.id) {
      throw new Error(`unknown_dependency_task:${depId}`);
    }
  }

  const engagementId = cmd.engagementId ?? requester.engagementId ?? null;
  const pm = resolveEngagementPm(ctx, project.id, engagementId);
  if (engagementId && !pm) {
    throw new Error(`engagement_pm_unavailable:${engagementId}`);
  }
  const now = Date.now();
  const cleanTitle = ctx.scrubber.scrub(cmd.title.trim());
  const cleanSpec = ctx.scrubber.scrub(cmd.specMd?.trim() ?? "");

  const task: TaskRecord = {
    id: newId("tsk"),
    projectId: project.id,
    parentTaskId: null,
    title: cleanTitle,
    specMd: cleanSpec,
    status: "backlog",
    priority: cmd.priority ?? 3,
    assignedAgentId: null,
    sourceAnnotationId: null,
    worktreeBranch: null,
    handoffPath: null,
    retryCount: 0,
    dependsOn,
    autoRetryCount: 0,
    engagementId,
    requestedByAgentId: requester.id,
    requestStatus: "pending_triage",
    triageNote: null,
    createdAt: now,
    updatedAt: now,
  };

  const pmNotice: TimelineItem | null = pm?.activeSessionId
    ? {
        id: newId("msg"),
        agentId: pm.id,
        sessionId: pm.activeSessionId,
        seq: 0,
        kind: "status",
        role: "system",
        senderAgentId: requester.id,
        senderRole: "bot",
        title: `Task Request Pending Triage: ${cleanTitle}`,
        content: `${requester.name} requested task '${cleanTitle}' (${task.id}). Spec:\n${cleanSpec.slice(0, 600)}`,
        createdAt: now,
      }
    : null;

  const boardEvt = {
    topic: `project:${project.id}:board` as SubscriptionTopic,
    eventType: "board.updated",
    payload: null as unknown,
  };
  const statusEvt = { topic: "global:status" as SubscriptionTopic, eventType: "status.updated", payload: null as unknown };

  return ctx.core.commitCommand(cmd.commandId, cmd.type, () => ({
    result: { task, pmAgentId: pm?.id ?? null },
    applyProjections: () => {
      ctx.db.upsertTask(task);
      if (pmNotice) {
        ctx.db.appendMessage(pmNotice);
      }
      ctx.db.addInboxNotice(
        "info",
        `Task request '${cleanTitle.slice(0, 60)}' from ${requester.name} pending PM triage`,
        { projectId: project.id, agentId: pm?.id ?? requester.id },
      );
      boardEvt.payload = ctx.getProjectBoardSnapshot(project.id);
      statusEvt.payload = ctx.getQuietStatusProjection();
    },
    events: [
      { topic: `project:${project.id}:board`, eventType: "task.created", payload: task },
      ...(pmNotice
        ? [{ topic: `bot:${pmNotice.agentId}:timeline` as SubscriptionTopic, eventType: "timeline.item", payload: pmNotice }]
        : []),
      boardEvt,
      statusEvt,
    ],
    effects: [],
  }));
}

export function handleTaskTriageRequest(
  ctx: EngineOperations,
  cmd: Extract<RpcCommand, { type: "task.triage_request" }>,
) {
  const project = ctx.db.getProject(cmd.projectId);
  if (!project) {
    throw new Error(`Project not found: ${cmd.projectId}`);
  }
  const task = ctx.db.getTask(cmd.taskId);
  if (!task) {
    throw new Error(`Task not found: ${cmd.taskId}`);
  }
  if (task.projectId !== project.id) {
    throw new Error("task_project_mismatch");
  }

  let assignee: AgentRecord | null = null;
  if (cmd.assignAgentId) {
    assignee = ctx.db.getAgent(cmd.assignAgentId);
    if (!assignee) {
      throw new Error(`Agent not found: ${cmd.assignAgentId}`);
    }
    if (assignee.projectId !== project.id) {
      throw new Error("agent_project_mismatch");
    }
  }

  const now = Date.now();
  const cleanNote = cmd.triageNote ? ctx.scrubber.scrub(cmd.triageNote.trim()) : (task.triageNote ?? null);
  const approved = cmd.decision === "approved";

  const updated: TaskRecord = {
    ...task,
    requestStatus: approved ? "approved" : "rejected",
    status: approved ? (task.status === "backlog" ? "ready" : task.status) : task.status,
    assignedAgentId: approved ? (assignee?.id ?? task.assignedAgentId) : task.assignedAgentId,
    triageNote: cleanNote,
    updatedAt: now,
  };

  const requester = task.requestedByAgentId ? ctx.db.getAgent(task.requestedByAgentId) : null;
  const requesterItem: TimelineItem | null = requester?.activeSessionId
    ? {
        id: newId("msg"),
        agentId: requester.id,
        sessionId: requester.activeSessionId,
        seq: 0,
        kind: "status",
        role: "system",
        title: `Task Request ${approved ? "Approved" : "Rejected"}: ${task.title}`,
        content: cleanNote || `Request ${cmd.decision} by Team PM.`,
        createdAt: now,
      }
    : null;

  const boardEvt = {
    topic: `project:${project.id}:board` as SubscriptionTopic,
    eventType: "board.updated",
    payload: null as unknown,
  };
  const statusEvt = { topic: "global:status" as SubscriptionTopic, eventType: "status.updated", payload: null as unknown };

  return ctx.core.commitCommand(cmd.commandId, cmd.type, () => ({
    result: { task: updated },
    applyProjections: () => {
      ctx.db.upsertTask(updated);
      if (requesterItem) {
        ctx.db.appendMessage(requesterItem);
      }
      ctx.db.addInboxNotice(
        "info",
        `Task request '${task.title.slice(0, 60)}' ${cmd.decision}`,
        { projectId: project.id, ...(assignee ? { agentId: assignee.id } : {}) },
      );
      boardEvt.payload = ctx.getProjectBoardSnapshot(project.id);
      statusEvt.payload = ctx.getQuietStatusProjection();
    },
    events: [
      { topic: `project:${project.id}:board`, eventType: "task.updated", payload: updated },
      ...(requesterItem
        ? [
            {
              topic: `bot:${requesterItem.agentId}:timeline` as SubscriptionTopic,
              eventType: "timeline.item",
              payload: requesterItem,
            },
          ]
        : []),
      boardEvt,
      statusEvt,
    ],
    effects: [],
  }));
}

export function handleTaskComplete(ctx: EngineOperations, cmd: Extract<RpcCommand, { type: "task.complete" }>) {
  const project = ctx.db.getProject(cmd.projectId);
  if (!project) {
    throw new Error(`Project not found: ${cmd.projectId}`);
  }
  const task = ctx.db.getTask(cmd.taskId);
  if (!task) {
    throw new Error(`Task not found: ${cmd.taskId}`);
  }
  if (task.projectId !== project.id) {
    throw new Error("task_project_mismatch");
  }

  const actingAgentId = cmd.agentId ?? task.assignedAgentId ?? null;
  const actingAgent = actingAgentId ? ctx.db.getAgent(actingAgentId) : null;
  if (cmd.agentId && !actingAgent) {
    throw new Error(`Agent not found: ${cmd.agentId}`);
  }
  if (actingAgent && actingAgent.projectId !== project.id) {
    throw new Error("agent_project_mismatch");
  }

  const now = Date.now();
  const cleanSummary = ctx.scrubber.scrub(cmd.summary?.trim() || `Task '${task.title}' marked completed.`);

  let handoffPath = task.handoffPath ?? null;
  if (cmd.handoffPath?.trim()) {
    const check = isPathStrictlyWithinRoot(project.rootPath, cmd.handoffPath.trim());
    if (!check.ok) {
      throw new Error("handoff_path_traversal_blocked");
    }
    handoffPath = cmd.handoffPath.trim();
  } else {
    handoffPath = writeTaskHandoff(project.rootPath, task.id, {
      title: task.title,
      summary: cleanSummary,
      changedFiles: [],
      testsRun: [],
      notes: actingAgent ? `Completed by ${actingAgent.name} (${actingAgent.id})` : undefined,
    });
  }

  const updatedTask: TaskRecord = {
    ...task,
    status: "completed",
    assignedAgentId: task.assignedAgentId ?? actingAgent?.id ?? null,
    handoffPath,
    updatedAt: now,
  };

  const engagementId = task.engagementId ?? actingAgent?.engagementId ?? null;
  const pm = resolveEngagementPm(ctx, project.id, engagementId);
  const pmNotice: TimelineItem | null = pm?.activeSessionId
    ? {
        id: newId("msg"),
        agentId: pm.id,
        sessionId: pm.activeSessionId,
        seq: 0,
        kind: "status",
        role: "system",
        ...(actingAgent ? { senderAgentId: actingAgent.id, senderRole: "bot" as const } : {}),
        title: `Task Completed: ${task.title}`,
        content: `${cleanSummary}\n\nHandoff: ${handoffPath}`,
        filePath: handoffPath,
        createdAt: now,
      }
    : null;

  const evolutionEffects =
    actingAgent?.profileId
      ? [
          {
            effectType: "bot.evolution.run",
            payload: {
              kind: "task_completed",
              profileId: actingAgent.profileId,
              agentId: actingAgent.id,
              projectId: project.id,
              ...(engagementId ? { engagementId } : {}),
              taskId: task.id,
              taskTitle: task.title,
              summary: cleanSummary,
              handoffMd: cleanSummary,
            },
          },
        ]
      : [];

  const boardEvt = {
    topic: `project:${project.id}:board` as SubscriptionTopic,
    eventType: "board.updated",
    payload: null as unknown,
  };
  const statusEvt = { topic: "global:status" as SubscriptionTopic, eventType: "status.updated", payload: null as unknown };

  return ctx.core.commitCommand(cmd.commandId, cmd.type, () => ({
    result: {
      task: updatedTask,
      handoffPath,
      pmAgentId: pm?.id ?? null,
      evolutionQueued: evolutionEffects.length > 0,
    },
    applyProjections: () => {
      ctx.db.upsertTask(updatedTask);
      if (actingAgent && (actingAgent.status === "working" || actingAgent.status === "waiting_review")) {
        ctx.db.updateAgentStatus(actingAgent.id, "idle", { lastSummary: cleanSummary.slice(0, 90) });
      }
      if (pmNotice) {
        ctx.db.appendMessage(pmNotice);
      }
      ctx.db.addInboxNotice(
        "info",
        `Task '${task.title.slice(0, 60)}' completed (${handoffPath})`,
        { projectId: project.id, ...(actingAgent ? { agentId: actingAgent.id } : {}) },
      );
      boardEvt.payload = ctx.getProjectBoardSnapshot(project.id);
      statusEvt.payload = ctx.getQuietStatusProjection();
    },
    events: [
      { topic: `project:${project.id}:board`, eventType: "task.updated", payload: updatedTask },
      ...(pmNotice
        ? [{ topic: `bot:${pmNotice.agentId}:timeline` as SubscriptionTopic, eventType: "timeline.item", payload: pmNotice }]
        : []),
      boardEvt,
      statusEvt,
    ],
    effects: evolutionEffects,
  }));
}
