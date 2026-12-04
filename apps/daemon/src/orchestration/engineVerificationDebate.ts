import {
  newId,
  type DebateMessageRecord,
  type DebateRecord,
  type RpcCommand,
  type TaskRecord,
} from "@bot-factory/shared";
import type { VisualQaEvidence, VisualQaRunnerHook } from "../phase3/verifier";
import { resolveProjectPm } from "./agentTools";
import type { EngineOperations } from "./engineContext";

function inferDebateEngagementId(ctx: EngineOperations, debate: DebateRecord): string | null {
  if (debate.taskId) {
    const t = ctx.db.getTask(debate.taskId);
    if (t?.engagementId) return t.engagementId;
  }
  const participantEngs = new Set<string>();
  for (const aid of debate.participantAgentIds) {
    const a = ctx.db.getAgent(aid);
    if (a?.engagementId) participantEngs.add(a.engagementId);
  }
  if (participantEngs.size === 1) {
    return [...participantEngs][0] ?? null;
  }
  for (const aid of debate.participantAgentIds) {
    const a = ctx.db.getAgent(aid);
    if (a?.engagementId) return a.engagementId;
  }
  return null;
}


export function handleTaskVerify(ctx: EngineOperations, cmd: Extract<RpcCommand, { type: "task.verify" }>) {
    const project = ctx.db.getProject(cmd.projectId);
    if (!project) throw new Error(`Project not found: ${cmd.projectId}`);
    const task = ctx.db.getTask(cmd.taskId);
    if (!task) throw new Error(`Task not found: ${cmd.taskId}`);
    if (task.projectId !== project.id) throw new Error("task_project_mismatch");
    if (task.status !== "in_review" && task.status !== "blocked" && task.status !== "verified") {
      throw new Error(`task_not_verifiable:${task.status}`);
    }

    return ctx.core.commitCommand(cmd.commandId, cmd.type, () => ({
      result: { taskId: task.id, queued: true },
      applyProjections: () => {
        ctx.db.addInboxNotice("info", `Independent cross-family verification queued for '${task.title}'`, {
          projectId: project.id,
        });
      },
      events: [{ topic: "global:status", eventType: "status.updated", payload: ctx.getQuietStatusProjection() }],
      effects: [
        {
          effectType: "task.verify.run",
          payload: { projectId: project.id, taskId: task.id, checks: cmd.checks ?? [] },
        },
      ],
    }));
  }

export async function executeTaskVerification(
  ctx: EngineOperations,
  projectId: string,
  taskId: string,
  checks?: string[],
  options?: {
    visualQa?: VisualQaEvidence | null;
    visualQaRunner?: VisualQaRunnerHook;
  },
): Promise<void> {
    const project = ctx.db.getProject(projectId);
    const task = ctx.db.getTask(taskId);
    if (!project || !task) return;

    const report = await ctx.verifier.verifyTask({
      project,
      task,
      customChecks: checks,
      visualQa: options?.visualQa,
      visualQaRunner: options?.visualQaRunner,
    });

    const updatedTask = ctx.db.runAtomicWrite(() => {
      ctx.db.upsertVerification(report);
      const freshTask = ctx.db.getTask(taskId);
      if (!freshTask) return null;
      // Never clobber a task that has already been merged or re-claimed for an active retry turn.
      if (freshTask.status === "claimed") return freshTask;
      const nextStatus: TaskRecord["status"] =
        freshTask.status === "merged"
          ? "merged"
          : report.verdict === "pass"
            ? "verified"
            : report.verdict === "fail"
              ? "blocked"
              : "in_review";
      const nextTask: TaskRecord = { ...freshTask, status: nextStatus, updatedAt: Date.now() };
      ctx.db.upsertTask(nextTask);
      ctx.db.addInboxNotice(
        report.verdict === "pass" ? "info" : "action",
        `Verifier [${report.verifierProvider}/${report.verifierModel}${report.crossFamily ? " · cross-family" : ""}]: '${freshTask.title}' → ${report.verdict.toUpperCase()}`,
        { projectId: project.id },
      );
      return nextTask;
    });

    ctx.core.emitDirectEvent(`project:${project.id}:debates`, "verification.completed", report);
    if (updatedTask) {
      ctx.core.emitDirectEvent(`project:${project.id}:board`, "task.updated", updatedTask);
    }
    ctx.core.emitDirectEvent("global:status", "status.updated", ctx.getQuietStatusProjection());
    ctx.autonomyLoop.onVerificationCompleted(project.id, taskId, report);
  }

export function handleDebateOpen(ctx: EngineOperations, cmd: Extract<RpcCommand, { type: "debate.open" }>) {
    const project = ctx.db.getProject(cmd.projectId);
    if (!project) throw new Error(`Project not found: ${cmd.projectId}`);
    if (cmd.taskId) {
      const task = ctx.db.getTask(cmd.taskId);
      if (!task) throw new Error(`Task not found: ${cmd.taskId}`);
      if (task.projectId !== project.id) throw new Error("task_project_mismatch");
    }

    const uniqueParticipants = [...new Set(cmd.participantAgentIds)];
    for (const aid of uniqueParticipants) {
      const ag = ctx.db.getAgent(aid);
      if (!ag) throw new Error(`Agent not found: ${aid}`);
      if (ag.projectId !== project.id) throw new Error("agent_project_mismatch");
    }

    const hardCap = ctx.runtimeCfg.config.guardrails.maxDebateRounds;
    const maxRounds = Math.min(cmd.maxRounds ?? hardCap, hardCap);
    const now = Date.now();
    const debate: DebateRecord = {
      id: newId("dbt"),
      projectId: project.id,
      taskId: cmd.taskId ?? null,
      topic: ctx.scrubber.scrub(cmd.topic),
      reason: ctx.scrubber.scrub(cmd.reason),
      participantAgentIds: uniqueParticipants,
      status: "open",
      roundCount: 0,
      maxRounds,
      escalatedToAgentId: null,
      resolutionSummary: null,
      createdAt: now,
      updatedAt: now,
    };

    return ctx.core.commitCommand(cmd.commandId, cmd.type, () => ({
      result: { debate },
      applyProjections: () => {
        ctx.db.upsertDebate(debate);
        for (const aid of uniqueParticipants) {
          const ag = ctx.db.getAgent(aid);
          if (ag && ag.scope === "peer" && ag.status !== "stopped" && ag.status !== "paused") {
            ctx.db.updateAgentStatus(aid, "debating", { lastSummary: `Debate: ${debate.topic.slice(0, 60)}` });
          }
        }
        ctx.db.addInboxNotice("info", `Conflict debate opened: '${debate.topic}' (max ${maxRounds} rounds)`, {
          projectId: project.id,
        });
      },
      events: [
        { topic: `project:${project.id}:debates`, eventType: "debate.updated", payload: debate },
        { topic: "global:status", eventType: "status.updated", payload: ctx.getQuietStatusProjection() },
      ],
      effects: [],
    }));
  }

export function handleDebatePost(ctx: EngineOperations, cmd: Extract<RpcCommand, { type: "debate.post" }>) {
    const debate = ctx.db.getDebate(cmd.debateId);
    if (!debate) throw new Error(`Debate not found: ${cmd.debateId}`);
    if (debate.status !== "open") throw new Error(`debate_not_open:${debate.status}`);

    const agent = ctx.db.getAgent(cmd.agentId);
    if (!agent) throw new Error(`Agent not found: ${cmd.agentId}`);
    if (agent.projectId !== debate.projectId) throw new Error("agent_project_mismatch");
    if (!debate.participantAgentIds.includes(agent.id) && agent.scope !== "project") {
      throw new Error("agent_not_debate_participant");
    }

    const now = Date.now();
    const existingMessages = ctx.db.listDebateMessages(debate.id);
    const participantCount = Math.max(1, debate.participantAgentIds.length);
    const nextRound = Math.ceil((existingMessages.length + 1) / participantCount);
    const hitCap = existingMessages.length + 1 >= debate.maxRounds * participantCount;
    const inferredEngagementId = hitCap ? inferDebateEngagementId(ctx, debate) : null;
    const pm = hitCap ? resolveProjectPm(ctx.db, debate.projectId, inferredEngagementId) : null;

    const msg: DebateMessageRecord = {
      id: newId("dmsg"),
      debateId: debate.id,
      roundNum: nextRound,
      agentId: agent.id,
      position: ctx.scrubber.scrub(cmd.position),
      evidence: cmd.evidence ? ctx.scrubber.scrub(cmd.evidence) : null,
      createdAt: now,
    };

    const updatedDebate: DebateRecord = {
      ...debate,
      roundCount: nextRound,
      status: hitCap ? "escalated" : "open",
      escalatedToAgentId: hitCap ? (pm?.id ?? null) : null,
      updatedAt: now,
    };

    return ctx.core.commitCommand(cmd.commandId, cmd.type, () => ({
      result: { debate: updatedDebate, message: msg, escalated: hitCap },
      applyProjections: () => {
        ctx.db.appendDebateMessage(msg);
        ctx.db.upsertDebate(updatedDebate);
        if (hitCap) {
          ctx.db.addInboxNotice(
            "action",
            `Debate '${debate.topic}' reached round cap (${nextRound}/${debate.maxRounds}) → escalated to Project Manager`,
            { projectId: debate.projectId, agentId: pm?.id },
          );
        }
      },
      events: [
        { topic: `project:${debate.projectId}:debates`, eventType: "debate.message", payload: msg },
        { topic: `project:${debate.projectId}:debates`, eventType: "debate.updated", payload: updatedDebate },
        { topic: "global:status", eventType: "status.updated", payload: ctx.getQuietStatusProjection() },
      ],
      effects: hitCap
        ? [{ effectType: "debate.escalate.pm", payload: { projectId: debate.projectId, debateId: debate.id } }]
        : [],
    }));
  }

export async function executeDebatePmEscalation(ctx: EngineOperations, projectId: string, debateId: string): Promise<void> {
    const project = ctx.db.getProject(projectId);
    const debate = ctx.db.getDebate(debateId);
    if (!project || !debate) return;
    const pm =
      (debate.escalatedToAgentId ? ctx.db.getAgent(debate.escalatedToAgentId) : null) ??
      resolveProjectPm(ctx.db, project.id, inferDebateEngagementId(ctx, debate));
    if (!pm) return;
    const msgs = ctx.db.listDebateMessages(debate.id);
    const summaryLines = msgs.map((m) => `- Round ${m.roundNum} (${m.agentId}): ${m.position}`).join("\n");
    const turn = await ctx.runAgentTurn(
      pm.id,
      `Escalated Debate (${debate.id}): ${debate.topic}\nReason: ${debate.reason}\nRounds (${debate.roundCount}/${debate.maxRounds}):\n${summaryLines}\n\nProvide a clear tie-breaking recommendation for the operator/team.`,
      { emitTopic: `bot:${pm.id}:timeline`, namespace: `project:${project.slug}` },
    );
    if (!turn.ok) {
      ctx.recordTurnFailure({
        agentId: pm.id,
        projectId: project.id,
        emitTopic: `bot:${pm.id}:timeline`,
        eventType: "timeline.item",
        itemKind: "status",
        title: "Debate escalation turn failed",
        error: turn.error ?? "PM debate escalation failed",
        noticeLevel: "action",
        noticePrefix: `Debate escalation failed (${debate.topic})`,
      });
    }
  }

export function handleDebateResolve(ctx: EngineOperations, cmd: Extract<RpcCommand, { type: "debate.resolve" }>) {
    const debate = ctx.db.getDebate(cmd.debateId);
    if (!debate) throw new Error(`Debate not found: ${cmd.debateId}`);
    if (debate.status === "resolved") throw new Error("debate_already_resolved");
    if (cmd.resolvedByAgentId) {
      const resolver = ctx.db.getAgent(cmd.resolvedByAgentId);
      if (!resolver) throw new Error(`Agent not found: ${cmd.resolvedByAgentId}`);
      if (resolver.projectId !== null && resolver.projectId !== debate.projectId) {
        throw new Error("agent_project_mismatch");
      }
    }

    const cleanDecision = ctx.scrubber.scrub(cmd.decision);
    const updated: DebateRecord = {
      ...debate,
      status: "resolved",
      resolutionSummary: cleanDecision,
      updatedAt: Date.now(),
    };

    return ctx.core.commitCommand(cmd.commandId, cmd.type, () => ({
      result: { debate: updated },
      applyProjections: () => {
        ctx.db.upsertDebate(updated);
        for (const aid of debate.participantAgentIds) {
          const ag = ctx.db.getAgent(aid);
          if (ag && ag.status === "debating") {
            ctx.db.updateAgentStatus(aid, "idle", { lastSummary: `Debate resolved: ${cleanDecision.slice(0, 60)}` });
          }
        }
        ctx.db.addInboxNotice("info", `Debate '${debate.topic}' resolved: ${cleanDecision.slice(0, 80)}`, {
          projectId: debate.projectId,
        });
      },
      events: [
        { topic: `project:${debate.projectId}:debates`, eventType: "debate.updated", payload: updated },
        { topic: "global:status", eventType: "status.updated", payload: ctx.getQuietStatusProjection() },
      ],
      effects: [],
    }));
  }
