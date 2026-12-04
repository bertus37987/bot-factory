import {
  newId,
  type AgentRecord,
  type AutonomyLevel,
  type CrossTeamAuditRecord,
  type ReasoningEffort,
  type RpcCommand,
  type SubscriptionTopic,
  type TeamChatMessageRecord,
  type TimelineItem,
} from "@bot-factory/shared";
import { resolveProjectPm } from "./agentTools";
import type { EngineOperations } from "./engineContext";

/**
 * Extracts @BotName mentions from a team chat message against the engagement's
 * active agents. Supports @"Bot Name", @BotName, and case-insensitive longest
 * name prefix matching after `@`.
 */
export function resolveTeamChatMentions(text: string, engagementAgents: AgentRecord[]): AgentRecord[] {
  if (!text.includes("@") || engagementAgents.length === 0) return [];
  const sorted = [...engagementAgents].sort((a, b) => b.name.length - a.name.length);
  const matched = new Map<string, AgentRecord>();
  const lowerText = text.toLowerCase();

  for (let i = 0; i < text.length; i += 1) {
    if (text[i] !== "@") continue;
    // Ignore email-like tokens (`foo@bar`)
    if (i > 0 && /[a-z0-9._-]/i.test(text[i - 1] ?? "")) continue;

    const rest = lowerText.slice(i + 1);
    const quoted = rest.startsWith('"') ? /^"([^"]+)"/.exec(rest) : null;
    if (quoted?.[1]) {
      const target = quoted[1].trim();
      const hit = sorted.find((a) => a.name.toLowerCase() === target);
      if (hit) matched.set(hit.id, hit);
      continue;
    }

    let hit: AgentRecord | undefined;
    for (const agent of sorted) {
      const lowerName = agent.name.toLowerCase();
      if (rest.startsWith(lowerName)) {
        const boundary = rest[lowerName.length];
        if (boundary === undefined || /[\s,.:;!?()[\]{}"']/.test(boundary)) {
          hit = agent;
          break;
        }
      }
      // Also allow hyphenated/slugged mention form (e.g. @UI-Dev for "UI Dev")
      const slugName = lowerName.replace(/\s+/g, "-");
      if (slugName !== lowerName && rest.startsWith(slugName)) {
        const boundary = rest[slugName.length];
        if (boundary === undefined || /[\s,.:;!?()[\]{}"']/.test(boundary)) {
          hit = agent;
          break;
        }
      }
    }

    if (!hit) {
      const tokenMatch = /^([a-z0-9_-]+)/i.exec(rest);
      const token = tokenMatch?.[1]?.toLowerCase();
      if (token) {
        const exactTokenMatches = sorted.filter(
          (a) => a.id.toLowerCase() === token || a.name.toLowerCase().split(/\s+/)[0] === token,
        );
        if (exactTokenMatches.length === 1) {
          hit = exactTokenMatches[0];
        }
      }
    }

    if (hit) {
      matched.set(hit.id, hit);
    }
  }

  return [...matched.values()];
}

export function handleTeamChatSend(ctx: EngineOperations, cmd: Extract<RpcCommand, { type: "team_chat.send" }>) {
  const project = ctx.db.getProject(cmd.projectId);
  if (!project) throw new Error(`Project not found: ${cmd.projectId}`);

  const engagement = ctx.db.getProjectEngagement(cmd.engagementId);
  if (!engagement) throw new Error(`engagement_not_found:${cmd.engagementId}`);
  if (engagement.projectId !== project.id) throw new Error("engagement_project_mismatch");

  const pm = resolveProjectPm(ctx.db, project.id, engagement.id);
  const engagementAgents = ctx.db
    .listAgents(project.id)
    .filter((a) => a.engagementId === engagement.id && a.status !== "stopped");

  const cleanText = ctx.scrubber.scrub(cmd.text.trim());
  if (!cleanText) throw new Error("team_chat_message_empty");

  const mentioned = resolveTeamChatMentions(cleanText, engagementAgents);
  const routedAgents: AgentRecord[] = mentioned.length > 0 ? mentioned : pm ? [pm] : [];
  if (routedAgents.length === 0) {
    throw new Error(`engagement_pm_missing:${engagement.id}`);
  }

  for (const target of routedAgents) {
    if (target.status === "paused" || target.status === "stopped") {
      throw new Error(`agent_unavailable:${target.id}:${target.status}`);
    }
    if (!target.activeSessionId) {
      throw new Error(`agent_session_missing:${target.id}`);
    }
  }

  const now = Date.now();
  const senderAgent = cmd.senderAgentId ? ctx.db.getAgent(cmd.senderAgentId) : null;
  const senderName = ctx.scrubber.scrub(cmd.senderName?.trim() || senderAgent?.name || "Operator");
  const senderType: TeamChatMessageRecord["senderType"] = senderAgent ? "agent" : "user";

  const chatMsg: TeamChatMessageRecord = {
    id: newId("tmsg"),
    projectId: project.id,
    engagementId: engagement.id,
    senderType,
    senderAgentId: senderAgent?.id ?? null,
    senderName,
    content: cleanText,
    mentionedAgentIds: mentioned.map((a) => a.id),
    routedAgentIds: routedAgents.map((a) => a.id),
    pmAgentId: pm?.id ?? null,
    createdAt: now,
  };

  const timelineItems: TimelineItem[] = [];
  for (const target of routedAgents) {
    if (!target.activeSessionId) continue;
    timelineItems.push({
      id: newId("msg"),
      agentId: target.id,
      sessionId: target.activeSessionId,
      seq: 0,
      kind: "message",
      role: "user",
      senderAgentId: senderAgent?.id ?? null,
      senderRole: senderAgent ? "bot" : "user",
      title:
        mentioned.length > 0
          ? `Team Chat @mention (${engagement.name})`
          : `Team Chat (${engagement.name})`,
      content: cleanText,
      createdAt: now,
    });
  }

  // Keep Team PM in context whenever a non-PM bot is directly @mentioned
  let pmContextItem: TimelineItem | null = null;
  const pmDirectlyMentioned = Boolean(pm && routedAgents.some((a) => a.id === pm.id));
  if (pm?.activeSessionId && mentioned.length > 0 && !pmDirectlyMentioned) {
    const mentionedNames = mentioned.map((m) => `@${m.name}`).join(", ");
    pmContextItem = {
      id: newId("msg"),
      agentId: pm.id,
      sessionId: pm.activeSessionId,
      seq: 0,
      kind: "status",
      role: "system",
      senderAgentId: senderAgent?.id ?? null,
      senderRole: senderAgent ? "bot" : "user",
      title: `Team Chat Context (${mentionedNames})`,
      content: `[Team Chat · ${engagement.name}] ${senderName} addressed ${mentionedNames}: ${cleanText}`,
      createdAt: now,
    };
  }

  const boardEvt = {
    topic: `project:${project.id}:board` as SubscriptionTopic,
    eventType: "board.updated",
    payload: null as unknown,
  };
  const statusEvt = {
    topic: "global:status" as SubscriptionTopic,
    eventType: "status.updated",
    payload: null as unknown,
  };

  return ctx.core.commitCommand(cmd.commandId, cmd.type, () => ({
    result: {
      message: chatMsg,
      routedAgentIds: chatMsg.routedAgentIds,
      mentionedAgentIds: chatMsg.mentionedAgentIds,
      pmAgentId: pm?.id ?? null,
      pmNotifiedInContext: Boolean(pmContextItem),
    },
    applyProjections: () => {
      ctx.db.appendTeamChatMessage(chatMsg);
      for (const item of timelineItems) {
        ctx.db.appendMessage(item);
        ctx.db.updateAgentStatus(item.agentId, "working", {
          lastSummary: `Team chat (${engagement.name}): ${cleanText.slice(0, 60)}`,
        });
      }
      if (pmContextItem) {
        ctx.db.appendMessage(pmContextItem);
      }
      boardEvt.payload = ctx.getProjectBoardSnapshot(project.id);
      statusEvt.payload = ctx.getQuietStatusProjection();
    },
    events: [
      { topic: `team:${engagement.id}:chat`, eventType: "team_chat.message", payload: chatMsg },
      { topic: `project:${project.id}:board`, eventType: "team_chat.message", payload: chatMsg },
      ...timelineItems.map((item) => ({
        topic: `bot:${item.agentId}:timeline` as SubscriptionTopic,
        eventType: "timeline.item",
        payload: item,
      })),
      ...(pmContextItem
        ? [
            {
              topic: `bot:${pmContextItem.agentId}:timeline` as SubscriptionTopic,
              eventType: "timeline.item",
              payload: pmContextItem,
            },
          ]
        : []),
      boardEvt,
      statusEvt,
    ],
    effects: routedAgents.map((target) => ({
      effectType: "team_chat.turn",
      payload: {
        projectId: project.id,
        engagementId: engagement.id,
        agentId: target.id,
        pmAgentId: pm?.id ?? null,
        message: cleanText,
        isDirectMention: mentioned.length > 0,
        ...(cmd.reasoningEffort ? { reasoningEffort: cmd.reasoningEffort } : {}),
        ...(cmd.autonomyLevel ? { autonomyLevel: cmd.autonomyLevel } : {}),
      },
    })),
  }));
}

export function handleTeamChatHistory(ctx: EngineOperations, cmd: Extract<RpcCommand, { type: "team_chat.history" }>) {
  const project = ctx.db.getProject(cmd.projectId);
  if (!project) throw new Error(`Project not found: ${cmd.projectId}`);
  const engagement = ctx.db.getProjectEngagement(cmd.engagementId);
  if (!engagement) throw new Error(`engagement_not_found:${cmd.engagementId}`);
  if (engagement.projectId !== project.id) throw new Error("engagement_project_mismatch");

  const messages = ctx.db.listTeamChatMessages(project.id, engagement.id, cmd.limit ?? 100);
  return ctx.core.commitCommand(cmd.commandId, cmd.type, () => ({
    result: { projectId: project.id, engagementId: engagement.id, messages },
    applyProjections: () => {},
    events: [],
    effects: [],
  }));
}

export async function executeTeamChatTurn(
  ctx: EngineOperations,
  params: {
    projectId: string;
    engagementId: string;
    agentId: string;
    pmAgentId: string | null;
    message: string;
    isDirectMention: boolean;
    reasoningEffort?: ReasoningEffort;
    autonomyLevel?: AutonomyLevel;
  },
): Promise<void> {
  const project = ctx.db.getProject(params.projectId);
  const engagement = ctx.db.getProjectEngagement(params.engagementId);
  const agent = ctx.db.getAgent(params.agentId);
  if (!project || !engagement || !agent) return;

  const prompt = params.isDirectMention
    ? `[Team Chat · ${engagement.name}] You were directly @mentioned:\n${params.message}\n\nRespond clearly to the team chat. Your Team PM is kept in context.`
    : `[Team Chat · ${engagement.name}] Incoming team message for you as Team PM:\n${params.message}\n\nTriage, respond, or delegate to your team bots as needed.`;

  const turn = await ctx.runAgentTurn(agent.id, prompt, {
    emitTopic: `bot:${agent.id}:timeline`,
    namespace: `project:${project.slug}`,
    projectId: project.id,
    reasoningEffort: params.reasoningEffort,
    autonomyLevel: params.autonomyLevel,
  });

  if (!turn.ok) {
    ctx.recordTurnFailure({
      agentId: agent.id,
      projectId: project.id,
      emitTopic: `bot:${agent.id}:timeline`,
      eventType: "timeline.item",
      itemKind: "status",
      title: "Team chat turn failed",
      error: turn.error ?? "Team chat turn failed",
      noticeLevel: "warn",
      noticePrefix: `Team chat turn failed (${agent.name})`,
    });
    return;
  }

  const replyText = ctx.scrubber.scrub(turn.text.trim());
  if (!replyText) return;

  const now = Date.now();
  const replyMsg: TeamChatMessageRecord = {
    id: newId("tmsg"),
    projectId: project.id,
    engagementId: engagement.id,
    senderType: "agent",
    senderAgentId: agent.id,
    senderName: agent.name,
    content: replyText,
    mentionedAgentIds: [],
    routedAgentIds: [],
    pmAgentId: params.pmAgentId,
    createdAt: now,
  };

  let pmFollowupItem: TimelineItem | null = null;
  if (params.pmAgentId && params.pmAgentId !== agent.id) {
    const pm = ctx.db.getAgent(params.pmAgentId);
    if (pm?.activeSessionId) {
      pmFollowupItem = {
        id: newId("msg"),
        agentId: pm.id,
        sessionId: pm.activeSessionId,
        seq: 0,
        kind: "status",
        role: "system",
        senderAgentId: agent.id,
        senderRole: "bot",
        title: `Team Chat Reply (${agent.name})`,
        content: `[Team Chat · ${engagement.name}] ${agent.name} replied: ${replyText.slice(0, 800)}`,
        createdAt: now,
      };
    }
  }

  ctx.db.runAtomicWrite(() => {
    ctx.db.appendTeamChatMessage(replyMsg);
    if (pmFollowupItem) {
      ctx.db.appendMessage(pmFollowupItem);
    }
  });

  ctx.core.emitDirectEvent(`team:${engagement.id}:chat`, "team_chat.message", replyMsg);
  ctx.core.emitDirectEvent(`project:${project.id}:board`, "team_chat.message", replyMsg);
  if (pmFollowupItem) {
    ctx.core.emitDirectEvent(`bot:${pmFollowupItem.agentId}:timeline`, "timeline.item", pmFollowupItem);
  }
}

export const MAX_PM_HANDOVER_HOPS = 3;

export function handleTeamPmMessage(ctx: EngineOperations, cmd: Extract<RpcCommand, { type: "team.pm_message" }>) {
  const project = ctx.db.getProject(cmd.projectId);
  if (!project) throw new Error(`Project not found: ${cmd.projectId}`);

  const fromPm = ctx.db.getAgent(cmd.fromAgentId);
  if (!fromPm) throw new Error(`Agent not found: ${cmd.fromAgentId}`);
  if (fromPm.projectId !== project.id) throw new Error("agent_project_mismatch");
  if (fromPm.scope !== "project") throw new Error("sender_not_pm");

  const fromEngagementId = fromPm.engagementId ?? null;
  if (!fromEngagementId) throw new Error("sender_engagement_missing");
  const fromEngagement = ctx.db.getProjectEngagement(fromEngagementId);
  if (!fromEngagement || fromEngagement.projectId !== project.id) {
    throw new Error(`engagement_not_found:${fromEngagementId}`);
  }

  let toPm: AgentRecord | null = null;
  let toEngagementId: string | null = cmd.toEngagementId?.trim() || null;

  if (cmd.toAgentId?.trim()) {
    const candidate = ctx.db.getAgent(cmd.toAgentId.trim());
    if (!candidate) throw new Error(`Agent not found: ${cmd.toAgentId}`);
    if (candidate.projectId !== project.id) throw new Error("agent_project_mismatch");
    if (candidate.scope !== "project") throw new Error("target_not_pm");
    toPm = candidate;
    toEngagementId = toEngagementId ?? candidate.engagementId ?? null;
  } else if (toEngagementId) {
    toPm = resolveProjectPm(ctx.db, project.id, toEngagementId);
  } else {
    throw new Error("target_engagement_or_pm_required");
  }

  if (!toPm) throw new Error(`target_pm_not_found:${toEngagementId ?? cmd.toAgentId ?? ""}`);
  if (toPm.status === "stopped" || toPm.status === "paused") {
    throw new Error(`agent_unavailable:${toPm.status}`);
  }
  if (!toPm.activeSessionId) throw new Error("agent_session_missing");
  if (toPm.id === fromPm.id) throw new Error("cannot_message_self");

  const resolvedToEngId = toEngagementId ?? toPm.engagementId ?? null;
  if (!resolvedToEngId) throw new Error("target_engagement_missing");
  if (resolvedToEngId === fromEngagementId) throw new Error("cross_team_requires_distinct_engagements");

  const toEngagement = ctx.db.getProjectEngagement(resolvedToEngId);
  if (!toEngagement || toEngagement.projectId !== project.id) {
    throw new Error(`engagement_not_found:${resolvedToEngId}`);
  }

  const cleanMsg = ctx.scrubber.scrub(cmd.message.trim());
  if (!cleanMsg) throw new Error("message_required");
  const cleanSubject = ctx.scrubber.scrub(cmd.subject?.trim() || `PM ↔ PM Handover (${fromEngagement.name} → ${toEngagement.name})`);
  const lastResetAt = ctx.db.getLastDecidedPmHandoverEscalationAt(
    project.id,
    fromEngagement.id,
    toEngagement.id,
  );
  const rawNow = Date.now();
  const now = lastResetAt > 0 && rawNow <= lastResetAt ? lastResetAt + 1 : rawNow;

  const audit: CrossTeamAuditRecord = {
    id: newId("aud"),
    projectId: project.id,
    builderEngagementId: fromEngagement.id,
    reviewerEngagementId: toEngagement.id,
    scopeSummary: cleanSubject,
    status: "passed",
    verdict: "pm_handover",
    findingsMd: `From ${fromPm.name} (${fromEngagement.name}) → ${toPm.name} (${toEngagement.name}):\n\n${cleanMsg}`,
    feedbackDispatched: false,
    createdAt: now,
    updatedAt: now,
  };

  const toItem: TimelineItem = {
    id: newId("msg"),
    agentId: toPm.id,
    sessionId: toPm.activeSessionId,
    seq: 0,
    kind: "handoff",
    role: "user",
    senderAgentId: fromPm.id,
    senderRole: "bot",
    title: `PM ↔ PM Handover from ${fromPm.name} (${fromEngagement.name}): ${cleanSubject}`,
    content: cleanMsg,
    createdAt: now,
  };

  const fromItem: TimelineItem | null = fromPm.activeSessionId
    ? {
        id: newId("msg"),
        agentId: fromPm.id,
        sessionId: fromPm.activeSessionId,
        seq: 0,
        kind: "handoff",
        role: "assistant",
        senderAgentId: fromPm.id,
        senderRole: "bot",
        title: `PM ↔ PM Handover sent to ${toPm.name} (${toEngagement.name}): ${cleanSubject}`,
        content: cleanMsg,
        createdAt: now,
      }
    : null;

  // P2 #1 & #2: Derive hop count strictly from daemon state (turn counter + persisted pair audits
  // since the last operator-decided hop-limit escalation, with NO 5-minute expiry window).
  // Any supplied cmd.hopCount can only raise — never lower or reset — the daemon-derived count.
  const activeTurnEntry = ctx.activePmHandoverHops.get(fromPm.id);
  const activeTurnHop = activeTurnEntry && activeTurnEntry.setAt > lastResetAt ? activeTurnEntry.hop : 0;
  const persistedPairHops = ctx.db
    .listCrossTeamAudits(project.id)
    .filter(
      (a) =>
        a.verdict === "pm_handover" &&
        a.createdAt > lastResetAt &&
        ((a.builderEngagementId === fromEngagement.id && a.reviewerEngagementId === toEngagement.id) ||
          (a.builderEngagementId === toEngagement.id && a.reviewerEngagementId === fromEngagement.id)),
    ).length;
  const derivedHopCount = Math.max(activeTurnHop, persistedPairHops);
  const suppliedHopCount =
    typeof cmd.hopCount === "number" && Number.isFinite(cmd.hopCount)
      ? Math.max(0, Math.trunc(cmd.hopCount))
      : 0;
  const effectiveHopCount = Math.max(suppliedHopCount, derivedHopCount);
  const hopLimitReached = effectiveHopCount >= MAX_PM_HANDOVER_HOPS;
  const triggerTurn = hopLimitReached ? false : cmd.triggerTurn !== false;

  const boardEvt = {
    topic: `project:${project.id}:board` as SubscriptionTopic,
    eventType: "board.updated",
    payload: null as unknown,
  };
  const statusEvt = {
    topic: "global:status" as SubscriptionTopic,
    eventType: "status.updated",
    payload: null as unknown,
  };

  let escalationId: string | null = null;
  if (hopLimitReached) {
    const esc = ctx.escalationService.createEscalation({
      kind: "decision",
      projectId: project.id,
      agentId: fromPm.id,
      engagementId: fromEngagement.id,
      riskTier: "medium",
      title: `PM ↔ PM handover hop limit reached (${effectiveHopCount}/${MAX_PM_HANDOVER_HOPS})`,
      summary: ctx.scrubber.scrub(
        `Stopped automatic turn trigger between ${fromEngagement.name} (${fromPm.name}) and ${toEngagement.name} (${toPm.name}) after ${effectiveHopCount} chained handovers. Decide whether to route to Main Agent or pause.`,
      ),
      recommendedOption: "escalate_main_agent",
      options: [
        {
          id: "escalate_main_agent",
          label: "Escalate to Main Agent",
          description: "Have the global Main Agent arbitrate scope between both teams",
        },
        {
          id: "pause_handover",
          label: "Keep handover paused",
          description: "Leave message logged without starting another PM turn",
        },
      ],
      report: ctx.escalationService.buildDecisionReport({
        evidence: [
          `pm_handover_hop_limit: hops=${effectiveHopCount}, cap=${MAX_PM_HANDOVER_HOPS}, from=${fromEngagement.id}, to=${toEngagement.id}`,
          `subject: ${cleanSubject}`,
        ],
        options: [
          {
            id: "escalate_main_agent",
            label: "Escalate to Main Agent",
            summary: "Arbitrate cross-team disagreement via the Main Orchestrator",
            riskTier: "low",
            pros: ["Breaks PM ping-pong loop", "Single source of truth for cross-team contracts"],
            cons: ["Requires orchestrator review"],
            reversibility: "reversible",
          },
          {
            id: "pause_handover",
            label: "Keep handover paused",
            summary: "Do not trigger an automatic reply turn",
            riskTier: "low",
            pros: ["Zero extra token spend"],
            cons: ["Teams await manual guidance"],
            reversibility: "reversible",
          },
        ],
        steelman: {
          escalate_main_agent: "Main Agent owns cross-team conflict resolution per D2.",
          pause_handover: "Halting turns immediately stops token burn while preserving audit history.",
        },
        assumptions: [
          {
            id: "a_hop_loop",
            statement: "More than 3 chained PM handovers indicates an unresolved scope loop",
            confidence: "high",
            verified: true,
          },
        ],
        recommendation: {
          optionId: "escalate_main_agent",
          rationale: "Per D2, unresolved cross-team loops should be escalated rather than ping-ponging.",
          confidence: 0.9,
        },
      }),
    });
    escalationId = esc.id;
  }

  return ctx.core.commitCommand(cmd.commandId, cmd.type, () => ({
    result: {
      ok: true,
      audit,
      fromAgentId: fromPm.id,
      fromEngagementId: fromEngagement.id,
      toAgentId: toPm.id,
      toEngagementId: toEngagement.id,
      messageId: toItem.id,
      turnQueued: triggerTurn,
      hopCount: effectiveHopCount,
      hopLimitReached,
      ...(escalationId ? { escalationId } : {}),
    },
    applyProjections: () => {
      ctx.db.upsertCrossTeamAudit(audit);
      ctx.db.appendMessage(toItem);
      if (fromItem) ctx.db.appendMessage(fromItem);
      if (triggerTurn) {
        ctx.db.updateAgentStatus(toPm.id, "working", {
          lastSummary: `PM handover from ${fromEngagement.name}: ${cleanSubject.slice(0, 50)}`,
        });
      }
      ctx.db.addInboxNotice(
        hopLimitReached ? "action" : "info",
        hopLimitReached
          ? `PM ↔ PM Handover hop limit (${MAX_PM_HANDOVER_HOPS}) reached between ${fromEngagement.name} and ${toEngagement.name}; turn suppressed.`
          : `PM ↔ PM Handover: ${fromEngagement.name} → ${toEngagement.name} (${cleanSubject.slice(0, 60)})`,
        { projectId: project.id, agentId: toPm.id },
      );
      boardEvt.payload = ctx.getProjectBoardSnapshot(project.id);
      statusEvt.payload = ctx.getQuietStatusProjection();
    },
    events: [
      { topic: `bot:${toPm.id}:timeline`, eventType: "timeline.item", payload: toItem },
      ...(fromItem
        ? [{ topic: `bot:${fromPm.id}:timeline` as SubscriptionTopic, eventType: "timeline.item", payload: fromItem }]
        : []),
      { topic: `project:${project.id}:board`, eventType: "audit.updated", payload: audit },
      boardEvt,
      statusEvt,
    ],
    effects: triggerTurn
      ? [
          {
            effectType: "bot.message.turn",
            payload: {
              projectId: project.id,
              agentId: toPm.id,
              handoverHopCount: effectiveHopCount + 1,
              message: `[PM ↔ PM Cross-Team Handover from ${fromPm.name} (${fromEngagement.name}) — ${cleanSubject}]\n${cleanMsg}`,
            },
          },
        ]
      : [],
  }));
}
