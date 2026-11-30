import {
  newId,
  type AgentRecord,
  type RpcCommand,
  type SubscriptionTopic,
  type TimelineItem,
} from "@bot-factory/shared";
import type { RuntimeSessionHandle } from "../runtimes/types";
import type { EngineOperations } from "./engineContext";

export function handlePermissionRespond(ctx: EngineOperations, cmd: Extract<RpcCommand, { type: "permission.respond" }>) {
  const pending = ctx.acpRuntime.listPendingPermissions?.().find((p) => p.permissionId === cmd.permissionId);
  const esc = ctx.db.getEscalation(cmd.permissionId);

  let agentId: string | null = pending?.agentId ?? esc?.agentId ?? null;
  let sessionId: string | null = pending?.sessionId ?? esc?.sessionId ?? null;
  let title = pending?.title ?? esc?.title ?? cmd.permissionId;
  let resumeEffects: Array<{ effectType: string; payload: Record<string, unknown> }> = [];

  if (esc && esc.state === "pending") {
    const escRes = ctx.escalationService.respondToEscalation({
      commandId: newId("cmd"),
      escalationId: cmd.permissionId,
      decision: cmd.decision,
      decidedBy: "operator",
      channel: "permission.respond",
    });
    agentId = agentId ?? escRes.escalation.agentId ?? null;
    sessionId = sessionId ?? escRes.escalation.sessionId ?? null;
    title = escRes.escalation.title;
    if (escRes.resumedMode === "checkpoint_park" && escRes.resumeInfo) {
      const info = escRes.resumeInfo;
      const resumeAgentId =
        info.agentId ??
        ctx.db.listAgents(info.projectId).find((a) => a.scope === "peer" && a.status === "idle")?.id ??
        null;
      if (resumeAgentId) {
        resumeEffects = [
          {
            effectType: "task.run",
            payload: {
              projectId: info.projectId,
              taskId: info.taskId,
              agentId: resumeAgentId,
              resumedFromPark: true,
              ...(info.checkpointSha ? { checkpointSha: info.checkpointSha } : {}),
            },
          },
        ];
      }
    }
  } else {
    const resolved = ctx.acpRuntime.resolvePermission?.(cmd.permissionId, cmd.decision) ?? false;
    if (!resolved) {
      throw new Error(`permission_not_pending:${cmd.permissionId}`);
    }
  }

  const resolvedEvent = {
    permissionId: cmd.permissionId,
    id: cmd.permissionId,
    agentId,
    sessionId,
    decision: cmd.decision,
    status: cmd.decision === "deny" ? ("denied" as const) : ("allowed" as const),
    resolvedAt: Date.now(),
  };
  const statusEvt = { topic: "global:status" as SubscriptionTopic, eventType: "status.updated", payload: null as unknown };

  return ctx.core.commitCommand(cmd.commandId, cmd.type, () => ({
    result: {
      permissionId: cmd.permissionId,
      decision: cmd.decision,
      resolved: true,
      agentId,
    },
    applyProjections: () => {
      if (agentId) {
        const ag = ctx.db.getAgent(agentId);
        if (ag && ag.status === "requires_action") {
          ctx.db.updateAgentStatus(ag.id, "working", {
            lastSummary: `Permission ${cmd.decision}: ${title.slice(0, 50)}`,
          });
        }
      }
      statusEvt.payload = ctx.getQuietStatusProjection();
    },
    events: [
      { topic: "global:status", eventType: "permission.resolved", payload: resolvedEvent },
      ...(agentId
        ? [
            {
              topic: `bot:${agentId}:timeline` as SubscriptionTopic,
              eventType: "permission.resolved",
              payload: resolvedEvent,
            },
          ]
        : []),
      statusEvt,
    ],
    effects: resumeEffects,
  }));
}

export function handleBotResume(ctx: EngineOperations, cmd: Extract<RpcCommand, { type: "bot.resume" }>) {
  const agent = ctx.db.getAgent(cmd.agentId);
  if (!agent) throw new Error(`Agent not found: ${cmd.agentId}`);
  if (agent.status === "working") {
    throw new Error("agent_already_working");
  }

  const hadSession = agent.activeSessionId ? ctx.db.getSession(agent.activeSessionId) : null;
  const needsFreshSession = !hadSession || agent.status === "stopped";
  let nextSessionId = agent.activeSessionId;

  if (agent.activeSessionId) {
    const staleHandle = ctx.sessionHandles.get(agent.activeSessionId);
    const isDead =
      needsFreshSession ||
      (staleHandle?.runtimeKind === "acp_stdio" && !ctx.acpRuntime.isSessionAlive(agent.activeSessionId)) ||
      (staleHandle?.runtimeKind === "cli_stream" && !ctx.cliRuntime?.isSessionAlive(agent.activeSessionId));
    if (isDead) {
      ctx.sessionHandles.delete(agent.activeSessionId);
      ctx.revokeMcpTokensForAgent(agent.id);
    }
  }

  const now = Date.now();
  const freshPrompt = needsFreshSession ? ctx.buildAgentSystemPrompt(agent) : null;
  if (needsFreshSession) {
    nextSessionId = newId("ses");
  }

  const statusEvt = { topic: "global:status" as SubscriptionTopic, eventType: "status.updated", payload: null as unknown };

  const committed = ctx.core.commitCommand(cmd.commandId, cmd.type, () => ({
    result: { agentId: agent.id, status: "idle" as const, sessionId: nextSessionId },
    applyProjections: () => {
      if (needsFreshSession && nextSessionId && freshPrompt) {
        ctx.db.createSession({
          id: nextSessionId,
          agentId: agent.id,
          parentSessionId: agent.activeSessionId,
          systemPrompt: freshPrompt.systemPrompt,
          systemPromptHash: freshPrompt.hash,
          generation: 1,
          tokenIn: 0,
          tokenOut: 0,
          status: "active",
          createdAt: now,
          updatedAt: now,
        });
        ctx.db.upsertAgent({
          ...agent,
          status: "idle",
          pid: null,
          activeSessionId: nextSessionId,
          lastSummary: "Resumed by operator (fresh session)",
          updatedAt: now,
        });
      } else {
        ctx.db.updateAgentStatus(agent.id, "idle", {
          pid: agent.status === "error" ? null : undefined,
          lastSummary: "Resumed by operator",
        });
      }
      statusEvt.payload = ctx.getQuietStatusProjection();
    },
    events: [
      { topic: `bot:${agent.id}:timeline`, eventType: "agent.status", payload: { agentId: agent.id, status: "idle" } },
      statusEvt,
    ],
    effects: [],
  }));
  if (agent.projectId && agent.scope === "peer") {
    ctx.autonomyLoop.dispatchUnblockedTasks(agent.projectId);
  }
  return committed;
}

export function handleBotUpdateModel(ctx: EngineOperations, cmd: Extract<RpcCommand, { type: "bot.update_model" }>) {
  const agent = ctx.db.getAgent(cmd.agentId);
  if (!agent) throw new Error(`Agent not found: ${cmd.agentId}`);

  const route = ctx.router.resolveTarget({ provider: cmd.provider, model: cmd.model });
  let handleToClose: RuntimeSessionHandle | undefined;

  const resObj: { agent: AgentRecord | null } = { agent: null };
  const boardEvt = agent.projectId
    ? {
        topic: `project:${agent.projectId}:board` as SubscriptionTopic,
        eventType: "board.updated",
        payload: null as unknown,
      }
    : null;
  const statusEvt = { topic: "global:status" as SubscriptionTopic, eventType: "status.updated", payload: null as unknown };

  const committed = ctx.core.commitCommand(cmd.commandId, cmd.type, () => ({
    result: resObj,
    applyProjections: () => {
      let updated = ctx.db.updateAgentModel(agent.id, route.provider, route.model, route.runtimeKind);
      if (!updated) throw new Error(`Agent not found: ${cmd.agentId}`);
      if (updated.activeSessionId) {
        try {
          const rebuilt = ctx.buildAgentSystemPrompt(updated);
          ctx.db.updateSessionSystemPrompt(updated.activeSessionId, rebuilt.systemPrompt, rebuilt.hash);
        } catch {
          // Best-effort prompt refresh
        }
      }
      if (updated.status !== "working" && updated.activeSessionId) {
        const cached = ctx.sessionHandles.get(updated.activeSessionId);
        if (cached) {
          ctx.sessionHandles.delete(updated.activeSessionId);
          ctx.revokeMcpTokensForAgent(updated.id);
          handleToClose = cached;
          if (updated.pid !== null) {
            ctx.db.updateAgentStatus(updated.id, updated.status, { pid: null });
            updated = ctx.db.getAgent(updated.id) ?? updated;
          }
        }
      }
      resObj.agent = updated;
      if (boardEvt && updated.projectId) {
        boardEvt.payload = ctx.getProjectBoardSnapshot(updated.projectId);
      }
      statusEvt.payload = ctx.getQuietStatusProjection();
    },
    events: [...(boardEvt ? [boardEvt] : []), statusEvt],
    effects: [],
  }));

  if (handleToClose) {
    void ctx.getRuntime(handleToClose.runtimeKind).closeSession(handleToClose).catch(() => {});
  }

  return committed;
}

export function handleBotNewContext(ctx: EngineOperations, cmd: Extract<RpcCommand, { type: "bot.new_context" }>) {
  const agent = ctx.db.getAgent(cmd.agentId);
  if (!agent) {
    throw new Error(`Agent not found: ${cmd.agentId}`);
  }

  const prevSessionId = agent.activeSessionId;
  const prevSession = prevSessionId ? ctx.db.getSession(prevSessionId) : null;
  const nextGen = (prevSession?.generation ?? 0) + 1;
  const newSessionId = newId("ses");
  const now = Date.now();

  // Bump control gen so any in-flight turn on the old session aborts cleanly
  ctx.agentControlGen.set(agent.id, (ctx.agentControlGen.get(agent.id) ?? 0) + 1);

  const rebuilt = ctx.buildAgentSystemPrompt(agent);
  const cleanReason = cmd.reason?.trim() ? ctx.scrubber.scrub(cmd.reason.trim()) : null;
  const nextSummary =
    cmd.preserveSummary && agent.lastSummary
      ? agent.lastSummary
      : cleanReason
        ? `Fresh context: ${cleanReason.slice(0, 70)}`
        : "Fresh context started (memory preserved)";

  const resetPayload = {
    agentId: agent.id,
    previousSessionId: prevSessionId,
    sessionId: newSessionId,
    generation: nextGen,
    systemPromptHash: rebuilt.hash,
    reason: cleanReason,
    resetAt: now,
  };

  const boardEvt = agent.projectId
    ? {
        topic: `project:${agent.projectId}:board` as SubscriptionTopic,
        eventType: "board.updated",
        payload: null as unknown,
      }
    : null;
  const statusEvt = { topic: "global:status" as SubscriptionTopic, eventType: "status.updated", payload: null as unknown };

  const prevAgentSnapshot: AgentRecord = { ...agent };

  const committed = ctx.core.commitCommand(cmd.commandId, cmd.type, () => ({
    result: resetPayload,
    applyProjections: () => {
      ctx.db.createSession({
        id: newSessionId,
        agentId: agent.id,
        parentSessionId: prevSessionId,
        systemPrompt: rebuilt.systemPrompt,
        systemPromptHash: rebuilt.hash,
        generation: nextGen,
        tokenIn: 0,
        tokenOut: 0,
        status: "active",
        createdAt: now,
        updatedAt: now,
      });
      ctx.db.upsertAgent({
        ...agent,
        activeSessionId: newSessionId,
        status: agent.status === "stopped" ? "stopped" : "idle",
        pid: null,
        lastSummary: nextSummary,
        updatedAt: now,
      });
      if (boardEvt && agent.projectId) {
        boardEvt.payload = ctx.getProjectBoardSnapshot(agent.projectId);
      }
      statusEvt.payload = ctx.getQuietStatusProjection();
    },
    events: [
      { topic: `bot:${agent.id}:timeline`, eventType: "bot.context_reset", payload: resetPayload },
      { topic: "global:status", eventType: "bot.context_reset", payload: resetPayload },
      ...(boardEvt ? [boardEvt] : []),
      statusEvt,
    ],
    effects: [],
  }));

  void ctx.abortAndCloseAgentSession(prevAgentSnapshot, "hard_stop").catch(() => {});

  return committed;
}

export function handleBotMessage(ctx: EngineOperations, cmd: Extract<RpcCommand, { type: "bot.message" }>) {
  const project = ctx.db.getProject(cmd.projectId);
  if (!project) throw new Error(`Project not found: ${cmd.projectId}`);
  const agent = ctx.db.getAgent(cmd.agentId);
  if (!agent) throw new Error(`Agent not found: ${cmd.agentId}`);
  if (agent.projectId !== project.id) throw new Error("agent_project_mismatch");
  if (agent.status === "stopped" || agent.status === "paused") {
    throw new Error(`agent_unavailable:${agent.status}`);
  }
  if (!agent.activeSessionId) {
    throw new Error("agent_session_missing");
  }

  const cleanMsg = ctx.scrubber.scrub(cmd.message);
  const senderRole = cmd.senderRole ?? "user";
  const senderAgentId = cmd.senderAgentId ?? (senderRole === "orchestrator" ? ctx.metaAgentId : null);
  const now = Date.now();
  const item: TimelineItem = {
    id: newId("msg"),
    agentId: agent.id,
    sessionId: agent.activeSessionId,
    seq: 0,
    kind: "message",
    role: "user",
    senderAgentId,
    senderRole,
    ...(senderRole === "orchestrator" ? { title: "Main Manager Message" } : {}),
    content: cleanMsg,
    createdAt: now,
  };

  const boardEvt = {
    topic: `project:${project.id}:board` as SubscriptionTopic,
    eventType: "board.updated",
    payload: null as unknown,
  };
  const statusEvt = { topic: "global:status" as SubscriptionTopic, eventType: "status.updated", payload: null as unknown };

  return ctx.core.commitCommand(cmd.commandId, cmd.type, () => ({
    result: { queued: true, projectId: project.id, agentId: agent.id, messageId: item.id, item },
    applyProjections: () => {
      ctx.db.appendMessage(item);
      ctx.db.updateAgentStatus(agent.id, "working", {
        lastSummary: `${senderRole === "orchestrator" ? "Manager message" : "Message"}: ${cleanMsg.slice(0, 60)}`,
      });
      boardEvt.payload = ctx.getProjectBoardSnapshot(project.id);
      statusEvt.payload = ctx.getQuietStatusProjection();
    },
    events: [
      { topic: `bot:${agent.id}:timeline`, eventType: "timeline.item", payload: item },
      boardEvt,
      statusEvt,
    ],
    effects: [
      {
        effectType: "bot.message.turn",
        payload: { projectId: project.id, agentId: agent.id, message: cleanMsg },
      },
    ],
  }));
}
