import { existsSync, readFileSync } from "node:fs";
import {
  newId,
  type AgentRecord,
  type BotFeedbackRating,
  type BotFeedbackSourceRole,
  type BotProfileRecord,
  type CrewRecord,
  type CrossTeamAuditRecord,
  type ProjectEngagementRecord,
  type ProjectRecord,
  type RpcCommand,
  type SubscriptionTopic,
  type TaskRecord,
} from "@bot-factory/shared";
import {
  computeWorkspaceGitDiff,
  createBotWorktree,
  listProjectArtifacts,
  removeBotWorktree,
  runGit,
} from "../git/worktrees";
import { isPathStrictlyWithinRoot } from "../runtimes/nativeHttpRuntime";
import { expectDefined } from "../utils/assertions";
import type { EngineOperations } from "./engineContext";
import { collectTaskChangedFiles } from "./engineTeamBlueprintCommands";

const MAX_DIFF_EXCERPT_CHARS = 6000;
const MAX_HANDOFF_EXCERPT_CHARS = 3000;

function buildUniqueBotName(existingNames: Set<string>, baseName: string): string {
  const cleanBase = baseName.trim() || "Bot";
  let candidate = cleanBase;
  let suffix = 2;
  while (existingNames.has(candidate.toLowerCase())) {
    candidate = `${cleanBase}-${suffix++}`;
  }
  existingNames.add(candidate.toLowerCase());
  return candidate;
}

function resolveProfileRoute(
  ctx: EngineOperations,
  project: ProjectRecord,
  scope: AgentRecord["scope"],
  profile?: BotProfileRecord | null,
) {
  if (profile?.defaultProvider && profile?.defaultModel) {
    return ctx.router.resolveTarget({ provider: profile.defaultProvider, model: profile.defaultModel });
  }
  const intent =
    scope === "project"
      ? "project_manager"
      : scope === "verifier"
        ? "verifier_default"
        : "coding_parallel";
  return ctx.router.resolveIntent(intent, { projectOverrides: project.routingOverrides });
}

function parseCrossCheckVerdict(
  rawText: string,
): { verdict: "passed" | "changes_requested"; findingsMd: string } {
  const trimmed = rawText.trim();
  const verdictMatch = /^\s*VERDICT:\s*(PASS|PASSED|FAIL|CHANGES_REQUESTED)\s*$/im.exec(trimmed);
  const findingLines = trimmed
    .split(/\r?\n/)
    .filter((line) => /^\s*[-*]?\s*FINDING:/i.test(line))
    .map((line) => line.trim());

  let verdict: "passed" | "changes_requested" = "changes_requested";
  if (verdictMatch?.[1]) {
    const token = verdictMatch[1].toUpperCase();
    verdict = token === "PASS" || token === "PASSED" ? "passed" : "changes_requested";
  } else if (findingLines.length === 0 && trimmed.length > 0 && !/\b(fail|changes_requested|issue|bug|error)\b/i.test(trimmed)) {
    verdict = "passed";
  }

  const findingsMd = trimmed || (verdict === "passed" ? "Blind cross-team audit passed." : "Cross-team audit requested changes.");
  return { verdict, findingsMd };
}

export function handleProfileUpdate(ctx: EngineOperations, cmd: Extract<RpcCommand, { type: "profile.update" }>) {
  const existing = ctx.db.getBotProfile(cmd.profileId);
  if (!existing) {
    throw new Error(`bot_profile_not_found:${cmd.profileId}`);
  }

  const nextName = cmd.name !== undefined ? ctx.scrubber.scrub(cmd.name.trim()) : existing.name;
  const nextRole = cmd.role !== undefined ? ctx.scrubber.scrub(cmd.role.trim()) : existing.role;
  if (!nextName || !nextRole) {
    throw new Error("profile_name_and_role_required");
  }

  const nextDefaultProvider =
    cmd.defaultProvider === null
      ? null
      : cmd.defaultProvider !== undefined
        ? cmd.defaultProvider.trim() || null
        : (existing.defaultProvider ?? null);
  const nextDefaultModel =
    cmd.defaultModel === null
      ? null
      : cmd.defaultModel !== undefined
        ? cmd.defaultModel.trim() || null
        : (existing.defaultModel ?? null);

  if (nextDefaultProvider && nextDefaultModel) {
    ctx.router.resolveTarget({ provider: nextDefaultProvider, model: nextDefaultModel });
  }

  const nextAllowedTools =
    cmd.allowedTools === null
      ? undefined
      : cmd.allowedTools !== undefined
        ? [...new Set(cmd.allowedTools.map((t) => t.trim()).filter(Boolean))]
        : existing.allowedTools;

  const updated: BotProfileRecord = {
    ...existing,
    name: nextName,
    role: nextRole,
    description: cmd.description !== undefined ? ctx.scrubber.scrub(cmd.description.trim()) : existing.description,
    purpose: cmd.purpose !== undefined ? ctx.scrubber.scrub(cmd.purpose.trim()) : (existing.purpose ?? ""),
    scope: cmd.scope ?? existing.scope,
    defaultProvider: nextDefaultProvider,
    defaultModel: nextDefaultModel,
    providerInstanceId:
      cmd.providerInstanceId === null
        ? null
        : cmd.providerInstanceId !== undefined
          ? cmd.providerInstanceId.trim() || null
          : (existing.providerInstanceId ?? null),
    harness:
      cmd.harness === null
        ? null
        : cmd.harness !== undefined
          ? cmd.harness
          : (existing.harness ?? null),
    autonomyLevel: cmd.autonomyLevel ?? existing.autonomyLevel,
    reasoningEffort: cmd.reasoningEffort ?? existing.reasoningEffort,
    systemPromptSuffix:
      cmd.systemPromptSuffix === null
        ? null
        : cmd.systemPromptSuffix !== undefined
          ? ctx.scrubber.scrub(cmd.systemPromptSuffix)
          : (existing.systemPromptSuffix ?? null),
    ...(nextAllowedTools && nextAllowedTools.length > 0 ? { allowedTools: nextAllowedTools } : { allowedTools: undefined }),
    boundSkillIds:
      cmd.boundSkillIds !== undefined
        ? [...new Set(cmd.boundSkillIds.map((s) => s.trim()).filter(Boolean))]
        : existing.boundSkillIds,
    disabledSkills:
      cmd.disabledSkills === null
        ? []
        : cmd.disabledSkills !== undefined
          ? [...new Set(cmd.disabledSkills.map((s) => s.trim()).filter(Boolean))]
          : existing.disabledSkills,
    boundMcpServerIds:
      cmd.boundMcpServerIds !== undefined
        ? [...new Set(cmd.boundMcpServerIds.map((s) => s.trim()).filter(Boolean))]
        : existing.boundMcpServerIds,
    sealOrder: cmd.sealOrder ?? existing.sealOrder,
    sealSvgPath:
      cmd.sealSvgPath === null
        ? null
        : cmd.sealSvgPath !== undefined
          ? cmd.sealSvgPath.trim() || null
          : (existing.sealSvgPath ?? null),
    updatedAt: Date.now(),
  };

  let persisted: BotProfileRecord = updated;
  const statusEvt = { topic: "global:status" as SubscriptionTopic, eventType: "status.updated", payload: null as unknown };

  return ctx.core.commitCommand(cmd.commandId, cmd.type, () => ({
    result: { profile: persisted },
    applyProjections: () => {
      ctx.db.upsertBotProfile(updated);
      persisted = ctx.db.getBotProfile(updated.id) ?? updated;
      statusEvt.payload = ctx.getQuietStatusProjection();
    },
    events: [
      { topic: "global:status", eventType: "profile.updated", payload: updated },
      statusEvt,
    ],
    effects: [],
  }));
}

export function handleProfileDelete(ctx: EngineOperations, cmd: Extract<RpcCommand, { type: "profile.delete" }>) {
  const existing = ctx.db.getBotProfile(cmd.profileId);
  if (!existing) {
    throw new Error(`bot_profile_not_found:${cmd.profileId}`);
  }
  const statusEvt = { topic: "global:status" as SubscriptionTopic, eventType: "status.updated", payload: null as unknown };
  return ctx.core.commitCommand(cmd.commandId, cmd.type, () => ({
    result: { deleted: true, profileId: existing.id },
    applyProjections: () => {
      ctx.db.deleteBotProfile(existing.id);
      statusEvt.payload = ctx.getQuietStatusProjection();
    },
    events: [
      { topic: "global:status", eventType: "profile.deleted", payload: { profileId: existing.id } },
      statusEvt,
    ],
    effects: [],
  }));
}

export function handleProfileBindSkill(ctx: EngineOperations, cmd: Extract<RpcCommand, { type: "profile.bind_skill" }>) {
  const profile = ctx.db.getBotProfile(cmd.profileId);
  if (!profile) {
    throw new Error(`bot_profile_not_found:${cmd.profileId}`);
  }
  const skill = ctx.db.getSkill(cmd.skillId);
  if (!skill) {
    throw new Error(`skill_not_found:${cmd.skillId}`);
  }

  let updatedProfile: BotProfileRecord | null = null;
  const resObj: { profile: BotProfileRecord | null; boundSkillIds: string[] } = {
    profile: null,
    boundSkillIds: [],
  };
  const statusEvt = { topic: "global:status" as SubscriptionTopic, eventType: "status.updated", payload: null as unknown };

  return ctx.core.commitCommand(cmd.commandId, cmd.type, () => ({
    result: resObj,
    applyProjections: () => {
      ctx.db.bindSkillToProfile(profile.id, skill.id, cmd.priority ?? 0);
      updatedProfile = ctx.db.getBotProfile(profile.id);
      resObj.profile = updatedProfile;
      resObj.boundSkillIds = updatedProfile?.boundSkillIds ?? [];
      statusEvt.payload = ctx.getQuietStatusProjection();
    },
    events: [
      {
        topic: "global:status",
        eventType: "profile.updated",
        payload: { profileId: profile.id, skillId: skill.id, action: "bind_skill" },
      },
      statusEvt,
    ],
    effects: [],
  }));
}

export function handleProfileUnbindSkill(
  ctx: EngineOperations,
  cmd: Extract<RpcCommand, { type: "profile.unbind_skill" }>,
) {
  const profile = ctx.db.getBotProfile(cmd.profileId);
  if (!profile) {
    throw new Error(`bot_profile_not_found:${cmd.profileId}`);
  }
  const skill = ctx.db.getSkill(cmd.skillId);
  const resObj: { profile: BotProfileRecord | null; unbound: boolean; boundSkillIds: string[] } = {
    profile: null,
    unbound: false,
    boundSkillIds: [],
  };
  const statusEvt = { topic: "global:status" as SubscriptionTopic, eventType: "status.updated", payload: null as unknown };

  return ctx.core.commitCommand(cmd.commandId, cmd.type, () => ({
    result: resObj,
    applyProjections: () => {
      let unbound = ctx.db.unbindSkillFromProfile(profile.id, skill?.id ?? cmd.skillId);
      if (!unbound && skill && skill.id !== cmd.skillId) {
        unbound = ctx.db.unbindSkillFromProfile(profile.id, cmd.skillId);
      }
      const updated = ctx.db.getBotProfile(profile.id);
      resObj.profile = updated;
      resObj.unbound = unbound;
      resObj.boundSkillIds = updated?.boundSkillIds ?? [];
      statusEvt.payload = ctx.getQuietStatusProjection();
    },
    events: [
      {
        topic: "global:status",
        eventType: "profile.updated",
        payload: { profileId: profile.id, skillId: skill?.id ?? cmd.skillId, action: "unbind_skill" },
      },
      statusEvt,
    ],
    effects: [],
  }));
}

export function handleProfileGetMemory(ctx: EngineOperations, cmd: Extract<RpcCommand, { type: "profile.get_memory" }>) {
  const profile = ctx.db.getBotProfile(cmd.profileId);
  if (!profile) {
    throw new Error(`bot_profile_not_found:${cmd.profileId}`);
  }
  const path = ctx.botMemoryService.getMemoryPath(profile.id);
  const content = ctx.botMemoryService.readMemoryMd(profile.id);
  const facts = ctx.db.listLiveMemoryFacts(`bot:${profile.id}`, { limit: 100 });
  return ctx.core.commitCommand(cmd.commandId, cmd.type, () => ({
    result: { profileId: profile.id, path, content, facts },
    applyProjections: () => {},
    events: [],
    effects: [],
  }));
}

export function handleProfileUpdateMemory(
  ctx: EngineOperations,
  cmd: Extract<RpcCommand, { type: "profile.update_memory" }>,
) {
  const profile = ctx.db.getBotProfile(cmd.profileId);
  if (!profile) {
    throw new Error(`bot_profile_not_found:${cmd.profileId}`);
  }
  const written = ctx.botMemoryService.writeMemoryMd(profile.id, cmd.content);
  const statusEvt = { topic: "global:status" as SubscriptionTopic, eventType: "status.updated", payload: null as unknown };

  return ctx.core.commitCommand(cmd.commandId, cmd.type, () => ({
    result: { profileId: profile.id, path: written.path, content: written.content },
    applyProjections: () => {
      statusEvt.payload = ctx.getQuietStatusProjection();
    },
    events: [
      {
        topic: "global:status",
        eventType: "profile.updated",
        payload: { profileId: profile.id, memoryUpdated: true },
      },
      statusEvt,
    ],
    effects: [],
  }));
}

export function handleProfileFeedback(ctx: EngineOperations, cmd: Extract<RpcCommand, { type: "profile.feedback" }>) {
  const profile = ctx.db.getBotProfile(cmd.profileId);
  if (!profile) {
    throw new Error(`bot_profile_not_found:${cmd.profileId}`);
  }
  const cleanFeedbackMd = ctx.scrubber.scrub(cmd.feedbackMd.trim());
  if (!cleanFeedbackMd) {
    throw new Error("feedback_content_required");
  }
  const sourceRole: BotFeedbackSourceRole = cmd.sourceRole ?? "user";
  const applyEvolution = cmd.applyEvolution ?? true;

  return ctx.core.commitCommand(cmd.commandId, cmd.type, () => ({
    result: {
      queued: true,
      profileId: profile.id,
      rating: cmd.rating,
      sourceRole,
      applyEvolution,
    },
    applyProjections: () => {
      ctx.db.addInboxNotice(
        "info",
        `Feedback (${cmd.rating}, ${sourceRole}) queued for bot profile '${profile.name}'`,
        {
          ...(cmd.projectId ? { projectId: cmd.projectId } : {}),
          ...(cmd.agentId ? { agentId: cmd.agentId } : {}),
        },
      );
    },
    events: [{ topic: "global:status", eventType: "status.updated", payload: ctx.getQuietStatusProjection() }],
    effects: [
      {
        effectType: "bot.evolution.run",
        payload: {
          kind: "feedback",
          profileId: profile.id,
          ...(cmd.agentId ? { agentId: cmd.agentId } : {}),
          ...(cmd.projectId ? { projectId: cmd.projectId } : {}),
          ...(cmd.engagementId ? { engagementId: cmd.engagementId } : {}),
          ...(cmd.taskId ? { taskId: cmd.taskId } : {}),
          sourceRole,
          ...(cmd.sourceAgentId ? { sourceAgentId: cmd.sourceAgentId } : {}),
          rating: cmd.rating,
          feedbackMd: cmd.feedbackMd,
          applyEvolution,
        },
      },
    ],
  }));
}

export function handleProfileRollbackEvolution(
  ctx: EngineOperations,
  cmd: Extract<RpcCommand, { type: "profile.rollback_evolution" }>,
) {
  const profile = ctx.db.getBotProfile(cmd.profileId);
  if (!profile) {
    throw new Error(`bot_profile_not_found:${cmd.profileId}`);
  }
  const evo = ctx.db.getBotEvolution(cmd.evolutionId);
  if (!evo) {
    throw new Error(`bot_evolution_not_found:${cmd.evolutionId}`);
  }
  if (evo.profileId !== profile.id) {
    throw new Error(`bot_evolution_profile_mismatch:${cmd.evolutionId}`);
  }
  if (evo.rolledBackAt !== null && evo.rolledBackAt !== undefined) {
    throw new Error(`bot_evolution_already_rolled_back:${cmd.evolutionId}`);
  }

  return ctx.core.commitCommand(cmd.commandId, cmd.type, () => ({
    result: { queued: true, profileId: profile.id, evolutionId: evo.id },
    applyProjections: () => {},
    events: [{ topic: "global:status", eventType: "status.updated", payload: ctx.getQuietStatusProjection() }],
    effects: [
      {
        effectType: "bot.evolution.run",
        payload: {
          kind: "rollback",
          profileId: profile.id,
          evolutionId: evo.id,
          ...(cmd.reason ? { reason: cmd.reason } : {}),
        },
      },
    ],
  }));
}

export function handleCrewUpdate(ctx: EngineOperations, cmd: Extract<RpcCommand, { type: "crew.update" }>) {
  const existing = ctx.db.getCrew(cmd.crewId);
  if (!existing) {
    throw new Error(`crew_not_found:${cmd.crewId}`);
  }

  const nextProjectId =
    cmd.projectId === null
      ? null
      : cmd.projectId !== undefined
        ? cmd.projectId
        : (existing.projectId ?? null);
  if (nextProjectId && !ctx.db.getProject(nextProjectId)) {
    throw new Error(`Project not found: ${nextProjectId}`);
  }

  const nextName = cmd.name !== undefined ? ctx.scrubber.scrub(cmd.name.trim()) : existing.name;
  if (!nextName) {
    throw new Error("crew_name_required");
  }

  const nextLeadProfileId =
    cmd.leadProfileId === null
      ? null
      : cmd.leadProfileId !== undefined
        ? cmd.leadProfileId
        : (existing.leadProfileId ?? null);
  if (nextLeadProfileId && !ctx.db.getBotProfile(nextLeadProfileId)) {
    throw new Error(`bot_profile_not_found:${nextLeadProfileId}`);
  }

  const nextMembers =
    cmd.members !== undefined
      ? cmd.members.map((m) => {
          if (!ctx.db.getBotProfile(m.profileId)) {
            throw new Error(`bot_profile_not_found:${m.profileId}`);
          }
          return {
            profileId: m.profileId,
            ...(m.roleLabel ? { roleLabel: ctx.scrubber.scrub(m.roleLabel) } : {}),
            ...(m.count !== undefined ? { count: m.count } : {}),
          };
        })
      : existing.members;

  const updated: CrewRecord = {
    ...existing,
    projectId: nextProjectId,
    name: nextName,
    description: cmd.description !== undefined ? ctx.scrubber.scrub(cmd.description.trim()) : existing.description,
    leadProfileId: nextLeadProfileId,
    members: nextMembers,
    defaultFailurePolicy: cmd.defaultFailurePolicy ?? existing.defaultFailurePolicy,
    defaultBudgetUsd:
      cmd.defaultBudgetUsd === null
        ? null
        : cmd.defaultBudgetUsd !== undefined
          ? cmd.defaultBudgetUsd
          : (existing.defaultBudgetUsd ?? null),
    updatedAt: Date.now(),
  };

  const statusEvt = { topic: "global:status" as SubscriptionTopic, eventType: "status.updated", payload: null as unknown };
  return ctx.core.commitCommand(cmd.commandId, cmd.type, () => ({
    result: { crew: updated },
    applyProjections: () => {
      ctx.db.upsertCrew(updated);
      statusEvt.payload = ctx.getQuietStatusProjection();
    },
    events: [
      { topic: "global:status", eventType: "crew.updated", payload: updated },
      ...(updated.projectId
        ? [{ topic: `project:${updated.projectId}:board` as SubscriptionTopic, eventType: "crew.updated", payload: updated }]
        : []),
      statusEvt,
    ],
    effects: [],
  }));
}

export function handleCrewDelete(ctx: EngineOperations, cmd: Extract<RpcCommand, { type: "crew.delete" }>) {
  const existing = ctx.db.getCrew(cmd.crewId);
  if (!existing) {
    throw new Error(`crew_not_found:${cmd.crewId}`);
  }
  const statusEvt = { topic: "global:status" as SubscriptionTopic, eventType: "status.updated", payload: null as unknown };
  return ctx.core.commitCommand(cmd.commandId, cmd.type, () => ({
    result: { deleted: true, crewId: existing.id },
    applyProjections: () => {
      ctx.db.deleteCrew(existing.id);
      statusEvt.payload = ctx.getQuietStatusProjection();
    },
    events: [
      { topic: "global:status", eventType: "crew.deleted", payload: { crewId: existing.id } },
      statusEvt,
    ],
    effects: [],
  }));
}

export function handleEngagementAssign(ctx: EngineOperations, cmd: Extract<RpcCommand, { type: "engagement.assign" }>) {
  const project = ctx.db.getProject(cmd.projectId);
  if (!project) {
    throw new Error(`Project not found: ${cmd.projectId}`);
  }

  const crew = cmd.crewId ? ctx.db.getCrew(cmd.crewId) : null;
  if (cmd.crewId && !crew) {
    throw new Error(`crew_not_found:${cmd.crewId}`);
  }

  const now = Date.now();
  const engagementId = cmd.engagementId?.trim() || newId("eng");
  const engagementName = ctx.scrubber.scrub(cmd.name.trim());
  if (!engagementName) {
    throw new Error("engagement_name_required");
  }
  const role = cmd.role ?? "primary";
  const worktreePrefix = cmd.worktreePrefix?.trim() || `eng-${engagementId.slice(-6)}`;
  const allowPeerDirectComplete = cmd.allowPeerDirectComplete ?? false;

  const existingAgents = ctx.db.listAgents(project.id);
  const existingNames = new Set(existingAgents.map((a) => a.name.toLowerCase()));

  let existingLead: AgentRecord | null = null;
  if (cmd.leadAgentId) {
    const candidate = ctx.db.getAgent(cmd.leadAgentId);
    if (!candidate) throw new Error(`Agent not found: ${cmd.leadAgentId}`);
    if (candidate.projectId !== project.id) throw new Error("agent_project_mismatch");
    existingLead = candidate;
  }

  const createdAgents: Array<{
    agent: AgentRecord;
    sessionSpec: Parameters<EngineOperations["db"]["createSession"]>[0];
    createdWorktreePath: string | null;
  }> = [];
  const createdWorktreePaths: Array<{ worktreePath: string; branch: string | null }> = [];

  try {
    let leadAgent: AgentRecord;
    if (existingLead) {
      leadAgent = {
        ...existingLead,
        engagementId,
        updatedAt: now,
      };
    } else {
      const leadProfile = crew?.leadProfileId ? ctx.db.getBotProfile(crew.leadProfileId) : null;
      const pmRoute = resolveProfileRoute(ctx, project, "project", leadProfile);
      const pmId = newId("bot");
      const pmSessionId = newId("ses");
      const pmName = buildUniqueBotName(existingNames, leadProfile?.name ?? `${engagementName} PM`);
      const draftPm: AgentRecord = {
        id: pmId,
        projectId: project.id,
        parentAgentId: ctx.metaAgentId,
        scope: "project",
        name: pmName,
        runtimeType: pmRoute.runtimeKind,
        provider: pmRoute.provider,
        model: pmRoute.model,
        status: "idle",
        worktreePath: project.repoPath,
        worktreeBranch: "main",
        pid: null,
        activeSessionId: pmSessionId,
        lastSummary: `Engagement '${engagementName}' (${role}) PM ready`,
        autonomyLevel: leadProfile?.autonomyLevel,
        reasoningEffort: leadProfile?.reasoningEffort,
        profileId: leadProfile?.id ?? null,
        providerInstanceId: leadProfile?.providerInstanceId ?? null,
        harness: leadProfile?.harness ?? null,
        engagementId,
        sealOrder: leadProfile?.sealOrder ?? "round",
        sealSvgPath: leadProfile?.sealSvgPath ?? null,
        updatedAt: now,
      };
      const builtPmPrompt = ctx.buildAgentSystemPrompt(draftPm);
      createdAgents.push({
        agent: draftPm,
        sessionSpec: {
          id: pmSessionId,
          agentId: pmId,
          parentSessionId: null,
          systemPrompt: builtPmPrompt.systemPrompt,
          systemPromptHash: builtPmPrompt.hash,
          generation: 1,
          tokenIn: 0,
          tokenOut: 0,
          status: "active",
          createdAt: now,
          updatedAt: now,
        },
        createdWorktreePath: null,
      });
      leadAgent = draftPm;
    }

    if (crew) {
      let memberIdx = 0;
      for (const member of crew.members) {
        const profile = ctx.db.getBotProfile(member.profileId);
        if (!profile) {
          throw new Error(`bot_profile_not_found:${member.profileId}`);
        }
        if (profile.id === crew.leadProfileId && profile.scope === "project") {
          continue;
        }
        const count = Math.max(1, Math.min(member.count ?? 1, 8));
        for (let i = 0; i < count; i += 1) {
          memberIdx += 1;
          const specialistScope: AgentRecord["scope"] =
            profile.scope === "verifier" ? "verifier" : "peer";
          const route = resolveProfileRoute(ctx, project, specialistScope, profile);
          const botId = newId("bot");
          const sessionId = newId("ses");
          const botName = buildUniqueBotName(existingNames, member.roleLabel ?? profile.name);

          let worktreePath: string | null = project.repoPath;
          let worktreeBranch: string | null = "main";
          let createdWorktreePath: string | null = null;
          if (specialistScope === "peer") {
            const wt = createBotWorktree({
              projectRoot: project.rootPath,
              repoPath: project.repoPath,
              agentId: botId,
              taskId: `${worktreePrefix}-${memberIdx}`,
              worktreesDir: ctx.runtimeCfg.worktreesDir,
            });
            worktreePath = wt.worktreePath;
            worktreeBranch = wt.branch;
            createdWorktreePath = wt.worktreePath;
            createdWorktreePaths.push({ worktreePath: wt.worktreePath, branch: wt.branch });
          }

          const draftBot: AgentRecord = {
            id: botId,
            projectId: project.id,
            parentAgentId: leadAgent.id,
            scope: specialistScope,
            name: botName,
            runtimeType: route.runtimeKind,
            provider: route.provider,
            model: route.model,
            status: "idle",
            worktreePath,
            worktreeBranch,
            pid: null,
            activeSessionId: sessionId,
            lastSummary: `Assigned to '${engagementName}' (${worktreeBranch})`,
            autonomyLevel: profile.autonomyLevel ?? "high",
            reasoningEffort: profile.reasoningEffort,
            profileId: profile.id,
            providerInstanceId: profile.providerInstanceId ?? null,
            harness: profile.harness ?? null,
            engagementId,
            sealOrder: profile.sealOrder,
            sealSvgPath: profile.sealSvgPath ?? null,
            updatedAt: now,
          };

          const builtPrompt = ctx.buildAgentSystemPrompt(draftBot);
          createdAgents.push({
            agent: draftBot,
            sessionSpec: {
              id: sessionId,
              agentId: botId,
              parentSessionId: null,
              systemPrompt: builtPrompt.systemPrompt,
              systemPromptHash: builtPrompt.hash,
              generation: 1,
              tokenIn: 0,
              tokenOut: 0,
              status: "active",
              createdAt: now,
              updatedAt: now,
            },
            createdWorktreePath,
          });
        }
      }
    }

    const engagement: ProjectEngagementRecord = {
      id: engagementId,
      projectId: project.id,
      crewId: crew?.id ?? null,
      name: engagementName,
      role,
      leadAgentId: leadAgent.id,
      status: "active",
      worktreePrefix,
      allowPeerDirectComplete,
      createdAt: now,
      updatedAt: now,
    };

    const boardEvt = {
      topic: `project:${project.id}:board` as SubscriptionTopic,
      eventType: "board.updated",
      payload: null as unknown,
    };
    const statusEvt = { topic: "global:status" as SubscriptionTopic, eventType: "status.updated", payload: null as unknown };

    return ctx.core.commitCommand(cmd.commandId, cmd.type, () => ({
      result: {
        engagement,
        leadAgent,
        spawnedAgents: createdAgents.map((c) => c.agent),
      },
      applyProjections: () => {
        if (existingLead) {
          ctx.db.upsertAgent(leadAgent);
        }
        for (const item of createdAgents) {
          ctx.db.upsertAgent(item.agent);
          ctx.db.createSession(item.sessionSpec);
        }
        ctx.db.upsertProjectEngagement(engagement);
        ctx.db.addInboxNotice(
          "info",
          `Engagement '${engagement.name}' (${engagement.role}) assigned to '${project.name}' (${createdAgents.length} agent(s))`,
          { projectId: project.id, agentId: leadAgent.id },
        );
        boardEvt.payload = ctx.getProjectBoardSnapshot(project.id);
        statusEvt.payload = ctx.getQuietStatusProjection();
      },
      events: [
        { topic: `project:${project.id}:board`, eventType: "engagement.assigned", payload: engagement },
        ...createdAgents.map((c) => ({
          topic: `project:${project.id}:board` as SubscriptionTopic,
          eventType: "agent.spawned",
          payload: c.agent,
        })),
        boardEvt,
        statusEvt,
      ],
      effects: [],
    }));
  } catch (err) {
    for (const wt of createdWorktreePaths) {
      void removeBotWorktree(project.repoPath, wt.worktreePath)
        .then(async () => {
          if (wt.branch && wt.branch !== "main" && wt.branch !== "master") {
            await runGit(["branch", "-D", wt.branch], project.repoPath, { allowFail: true });
          }
        })
        .catch(() => {});
    }
    throw err;
  }
}

export function handleEngagementList(ctx: EngineOperations, cmd: Extract<RpcCommand, { type: "engagement.list" }>) {
  if (cmd.projectId && !ctx.db.getProject(cmd.projectId)) {
    throw new Error(`Project not found: ${cmd.projectId}`);
  }
  return ctx.core.commitCommand(cmd.commandId, cmd.type, () => ({
    result: { engagements: ctx.db.listProjectEngagements(cmd.projectId) },
    applyProjections: () => {},
    events: [],
    effects: [],
  }));
}

export function handleEngagementComplete(
  ctx: EngineOperations,
  cmd: Extract<RpcCommand, { type: "engagement.complete" }>,
) {
  const existing = ctx.db.getProjectEngagement(cmd.engagementId);
  if (!existing) {
    throw new Error(`engagement_not_found:${cmd.engagementId}`);
  }
  const nextStatus = cmd.status ?? "completed";
  const updated: ProjectEngagementRecord = {
    ...existing,
    status: nextStatus,
    updatedAt: Date.now(),
  };

  const boardEvt = {
    topic: `project:${existing.projectId}:board` as SubscriptionTopic,
    eventType: "board.updated",
    payload: null as unknown,
  };
  const statusEvt = { topic: "global:status" as SubscriptionTopic, eventType: "status.updated", payload: null as unknown };

  return ctx.core.commitCommand(cmd.commandId, cmd.type, () => ({
    result: { engagement: updated },
    applyProjections: () => {
      ctx.db.upsertProjectEngagement(updated);
      ctx.db.addInboxNotice("info", `Engagement '${updated.name}' marked ${updated.status}`, {
        projectId: updated.projectId,
        ...(updated.leadAgentId ? { agentId: updated.leadAgentId } : {}),
      });
      boardEvt.payload = ctx.getProjectBoardSnapshot(updated.projectId);
      statusEvt.payload = ctx.getQuietStatusProjection();
    },
    events: [
      { topic: `project:${updated.projectId}:board`, eventType: "engagement.updated", payload: updated },
      boardEvt,
      statusEvt,
    ],
    effects: [],
  }));
}

export function handleEngagementCrossCheck(
  ctx: EngineOperations,
  cmd: Extract<RpcCommand, { type: "engagement.cross_check" }>,
) {
  const project = ctx.db.getProject(cmd.projectId);
  if (!project) {
    throw new Error(`Project not found: ${cmd.projectId}`);
  }
  const builderEng = ctx.db.getProjectEngagement(cmd.builderEngagementId);
  if (!builderEng) {
    throw new Error(`engagement_not_found:${cmd.builderEngagementId}`);
  }
  if (builderEng.projectId !== project.id) {
    throw new Error("engagement_project_mismatch");
  }

  let reviewerEng: ProjectEngagementRecord | null = null;
  if (cmd.reviewerEngagementId) {
    const candidate = ctx.db.getProjectEngagement(cmd.reviewerEngagementId);
    if (!candidate) {
      throw new Error(`engagement_not_found:${cmd.reviewerEngagementId}`);
    }
    if (candidate.projectId !== project.id) {
      throw new Error("engagement_project_mismatch");
    }
    if (candidate.id === builderEng.id) {
      throw new Error("cross_check_requires_distinct_reviewer_engagement");
    }
    reviewerEng = candidate;
  } else {
    reviewerEng =
      ctx.db
        .listProjectEngagements(project.id)
        .find((e) => e.id !== builderEng.id && e.role === "reviewer" && e.status === "active") ?? null;
  }

  const now = Date.now();
  let createdReviewerEng: ProjectEngagementRecord | null = null;
  let createdReviewerPm: {
    agent: AgentRecord;
    sessionSpec: Parameters<EngineOperations["db"]["createSession"]>[0];
  } | null = null;

  if (!reviewerEng) {
    const revId = newId("eng");
    const pmId = newId("bot");
    const pmSessionId = newId("ses");
    const existingAgents = ctx.db.listAgents(project.id);
    const existingNames = new Set(existingAgents.map((a) => a.name.toLowerCase()));
    const pmName = buildUniqueBotName(existingNames, "Cross-Team Reviewer PM");
    const builderLead = builderEng.leadAgentId ? ctx.db.getAgent(builderEng.leadAgentId) : null;
    const pmRoute = ctx.router.resolveIntent("verifier_default", {
      projectOverrides: project.routingOverrides,
      excludeProvider: builderLead?.provider,
    });
    const draftPm: AgentRecord = {
      id: pmId,
      projectId: project.id,
      parentAgentId: ctx.metaAgentId,
      scope: "project",
      name: pmName,
      runtimeType: pmRoute.runtimeKind,
      provider: pmRoute.provider,
      model: pmRoute.model,
      status: "idle",
      worktreePath: project.repoPath,
      worktreeBranch: "main",
      pid: null,
      activeSessionId: pmSessionId,
      lastSummary: "Blind Cross-Team Reviewer ready",
      engagementId: revId,
      updatedAt: now,
    };
    const builtPrompt = ctx.buildAgentSystemPrompt(draftPm);
    createdReviewerPm = {
      agent: draftPm,
      sessionSpec: {
        id: pmSessionId,
        agentId: pmId,
        parentSessionId: null,
        systemPrompt: builtPrompt.systemPrompt,
        systemPromptHash: builtPrompt.hash,
        generation: 1,
        tokenIn: 0,
        tokenOut: 0,
        status: "active",
        createdAt: now,
        updatedAt: now,
      },
    };
    createdReviewerEng = {
      id: revId,
      projectId: project.id,
      crewId: null,
      name: "Cross-Team Reviewer",
      role: "reviewer",
      leadAgentId: pmId,
      status: "active",
      worktreePrefix: `rev-${revId.slice(-6)}`,
      allowPeerDirectComplete: false,
      createdAt: now,
      updatedAt: now,
    };
    reviewerEng = createdReviewerEng;
  }

  const audit: CrossTeamAuditRecord = {
    id: newId("aud"),
    projectId: project.id,
    builderEngagementId: builderEng.id,
    reviewerEngagementId: expectDefined(reviewerEng).id,
    scopeSummary: ctx.scrubber.scrub(
      cmd.scopeSummary?.trim() || `Blind cross-team audit of '${builderEng.name}' by '${expectDefined(reviewerEng).name}'`,
    ),
    status: "queued",
    verdict: null,
    findingsMd: "",
    feedbackDispatched: false,
    createdAt: now,
    updatedAt: now,
  };

  const boardEvt = {
    topic: `project:${project.id}:board` as SubscriptionTopic,
    eventType: "board.updated",
    payload: null as unknown,
  };
  const statusEvt = { topic: "global:status" as SubscriptionTopic, eventType: "status.updated", payload: null as unknown };

  return ctx.core.commitCommand(cmd.commandId, cmd.type, () => ({
    result: {
      audit,
      reviewerEngagement: reviewerEng,
      queued: true,
    },
    applyProjections: () => {
      if (createdReviewerPm) {
        ctx.db.upsertAgent(createdReviewerPm.agent);
        ctx.db.createSession(createdReviewerPm.sessionSpec);
      }
      if (createdReviewerEng) {
        ctx.db.upsertProjectEngagement(createdReviewerEng);
      }
      ctx.db.upsertCrossTeamAudit(audit);
      ctx.db.addInboxNotice(
        "info",
        `Blind Cross-Team Audit queued: '${builderEng.name}' -> '${expectDefined(reviewerEng).name}'`,
        { projectId: project.id },
      );
      boardEvt.payload = ctx.getProjectBoardSnapshot(project.id);
      statusEvt.payload = ctx.getQuietStatusProjection();
    },
    events: [
      ...(createdReviewerEng
        ? [{ topic: `project:${project.id}:board` as SubscriptionTopic, eventType: "engagement.assigned", payload: createdReviewerEng }]
        : []),
      ...(createdReviewerPm
        ? [{ topic: `project:${project.id}:board` as SubscriptionTopic, eventType: "agent.spawned", payload: createdReviewerPm.agent }]
        : []),
      { topic: `project:${project.id}:board`, eventType: "audit.created", payload: audit },
      boardEvt,
      statusEvt,
    ],
    effects: [
      {
        effectType: "engagement.cross_check.run",
        payload: {
          auditId: audit.id,
          projectId: project.id,
          builderEngagementId: builderEng.id,
          reviewerEngagementId: expectDefined(reviewerEng).id,
        },
      },
    ],
  }));
}

export async function executeEngagementCrossCheck(
  ctx: EngineOperations,
  params: {
    auditId: string;
    projectId: string;
    builderEngagementId: string;
    reviewerEngagementId: string;
  },
): Promise<void> {
  const initialAudit = ctx.db.getCrossTeamAudit(params.auditId);
  const project = ctx.db.getProject(params.projectId);
  const builderEng = ctx.db.getProjectEngagement(params.builderEngagementId);
  const reviewerEng = ctx.db.getProjectEngagement(params.reviewerEngagementId);
  if (!initialAudit || !project || !builderEng || !reviewerEng) return;

  const runningAudit: CrossTeamAuditRecord = {
    ...initialAudit,
    status: "running",
    updatedAt: Date.now(),
  };
  ctx.db.runAtomicWrite(() => {
    ctx.db.upsertCrossTeamAudit(runningAudit);
  });
  ctx.core.emitDirectEvent(`project:${project.id}:board`, "audit.updated", runningAudit);

  // BLIND INVARIANT: collect ONLY git diffs, changed files, handoffs, Visual QA & artifacts
  // for Builder Team — NEVER builder agent messages, chat, or thoughts.
  const allProjectTasks = ctx.db.listTasks(project.id);
  const builderTasks = allProjectTasks.filter((t) => t.engagementId === builderEng.id);
  const builderTaskIds = new Set(builderTasks.map((t) => t.id));
  const builderAgents = ctx.db.listAgents(project.id).filter((a) => a.engagementId === builderEng.id);

  const worktreeRoots = new Set<string>([project.repoPath]);
  for (const ag of builderAgents) {
    if (ag.worktreePath && existsSync(ag.worktreePath)) {
      worktreeRoots.add(ag.worktreePath);
    }
  }

  const changedFileSet = new Set<string>();
  const diffBlocks: string[] = [];
  for (const wtRoot of worktreeRoots) {
    const diff = await computeWorkspaceGitDiff(wtRoot, (t) => ctx.scrubber.scrub(t)).catch(() => null);
    if (diff && diff.filesChanged > 0) {
      for (const f of diff.files) {
        changedFileSet.add(f.path);
      }
      const patchText = diff.files
        .map((f) => `### ${f.path} (${f.status}, +${f.added}/-${f.removed})\n${f.patch}`)
        .join("\n\n")
        .slice(0, MAX_DIFF_EXCERPT_CHARS);
      diffBlocks.push(`Branch: ${diff.branch} (${diff.filesChanged} file(s))\n${patchText}`);
    }
  }

  const handoffExcerpts: string[] = [];
  for (const t of builderTasks) {
    const firstAgent = t.assignedAgentId ? ctx.db.getAgent(t.assignedAgentId) : null;
    const taskCwd = firstAgent?.worktreePath ?? project.repoPath;
    const files = await collectTaskChangedFiles(taskCwd, project, t).catch(() => []);
    for (const f of files) changedFileSet.add(f);

    if (t.handoffPath) {
      const check = isPathStrictlyWithinRoot(project.rootPath, t.handoffPath);
      if (check.ok && existsSync(check.absTarget)) {
        try {
          const content = ctx.scrubber.scrub(readFileSync(check.absTarget, "utf8")).slice(0, MAX_HANDOFF_EXCERPT_CHARS);
          handoffExcerpts.push(`### Task ${t.id}: ${t.title} (${t.status})\n${content}`);
        } catch {
          // Ignore unreadable handoff
        }
      }
    }
  }

  const artifacts = listProjectArtifacts(project.id, project.rootPath);
  const builderVerifications = ctx.db
    .listVerifications({ projectId: project.id })
    .filter((v) => v.targetKind === "task" && builderTaskIds.has(v.targetId));

  const blindEvidenceBundle = ctx.scrubber.scrub(
    [
      `# Blind Cross-Team Audit`,
      `Project: ${project.name} (${project.slug})`,
      `Builder Engagement: ${builderEng.name} (${builderEng.id})`,
      `Reviewer Engagement: ${reviewerEng.name} (${reviewerEng.id})`,
      `Scope: ${initialAudit.scopeSummary}`,
      "",
      `## Builder Tasks (${builderTasks.length})`,
      builderTasks.length > 0
        ? builderTasks.map((t) => `- [${t.status}] ${t.title} (${t.id})`).join("\n")
        : "- (none)",
      "",
      `## Changed Files (${changedFileSet.size})`,
      changedFileSet.size > 0 ? [...changedFileSet].sort().map((f) => `- ${f}`).join("\n") : "- (none)",
      "",
      `## Git Diffs`,
      diffBlocks.length > 0 ? diffBlocks.join("\n\n") : "(no uncommitted diffs detected)",
      "",
      `## Task Handoffs`,
      handoffExcerpts.length > 0 ? handoffExcerpts.join("\n\n") : "(no handoffs found)",
      "",
      `## Artifacts & Visual QA (${artifacts.length} artifact(s), ${builderVerifications.length} verification(s))`,
      artifacts.slice(0, 30).map((a) => `- [${a.kind}] ${a.relativePath} (${a.sizeBytes} bytes)`).join("\n") || "- (none)",
      builderVerifications
        .slice(0, 10)
        .map(
          (v) =>
            `- Verification ${v.id} on ${v.targetId}: ${v.verdict.toUpperCase()} — ${v.summary.slice(0, 300)}`,
        )
        .join("\n"),
    ]
      .filter(Boolean)
      .join("\n"),
  );

  const reviewerAgents = ctx.db.listAgents(project.id).filter((a) => a.engagementId === reviewerEng.id);
  const reviewerActor =
    reviewerAgents.find((a) => (a.scope === "peer" || a.scope === "verifier") && a.status !== "stopped") ??
    reviewerAgents.find((a) => a.scope === "project" && a.status !== "stopped") ??
    (reviewerEng.leadAgentId ? ctx.db.getAgent(reviewerEng.leadAgentId) : null);

  const now = Date.now();
  const reviewTask: TaskRecord = {
    id: newId("tsk"),
    projectId: project.id,
    parentTaskId: null,
    title: `Blind Audit: ${builderEng.name}`,
    specMd: blindEvidenceBundle,
    status: "in_review",
    priority: 1,
    assignedAgentId: reviewerActor?.id ?? null,
    sourceAnnotationId: null,
    worktreeBranch: reviewerActor?.worktreeBranch ?? null,
    handoffPath: null,
    retryCount: 0,
    dependsOn: [],
    autoRetryCount: 0,
    engagementId: reviewerEng.id,
    createdAt: now,
    updatedAt: now,
  };

  ctx.db.runAtomicWrite(() => {
    ctx.db.upsertTask(reviewTask);
  });
  ctx.core.emitDirectEvent(`project:${project.id}:board`, "task.created", reviewTask);

  let verdict: "passed" | "changes_requested" = "passed";
  let findingsMd = "";

  if (process.env.BOT_FACTORY_OFFLINE_MOCK === "1") {
    const blockedTasks = builderTasks.filter((t) => t.status === "blocked");
    const failedVerifs = builderVerifications.filter((v) => v.verdict === "fail");
    if (blockedTasks.length > 0 || failedVerifs.length > 0) {
      verdict = "changes_requested";
      const lines = [
        ...blockedTasks.map((t) => `- FINDING: Builder task '${t.title}' (${t.id}) is blocked.`),
        ...failedVerifs.map((v) => `- FINDING: Verification '${v.id}' failed: ${v.summary.slice(0, 200)}`),
        "",
        "VERDICT: CHANGES_REQUESTED",
      ];
      findingsMd = lines.join("\n");
    } else {
      verdict = "passed";
      findingsMd = [
        `Blind audit reviewed ${builderTasks.length} task(s), ${changedFileSet.size} changed file(s), ${handoffExcerpts.length} handoff(s), and ${artifacts.length} artifact(s).`,
        "VERDICT: PASS",
      ].join("\n\n");
    }
  } else {
    const builderProvider = builderAgents.find((a) => a.provider)?.provider;
    const route = reviewerActor
      ? ctx.router.resolveTarget({ provider: reviewerActor.provider, model: reviewerActor.model })
      : ctx.router.resolveIntent("verifier_default", {
          projectOverrides: project.routingOverrides,
          excludeProvider: builderProvider,
        });
    const runtime = ctx.getRuntime(route.runtimeKind);
    const auditAgentId = reviewerActor?.id ?? newId("audbot");
    const auditSessionId = newId("ses");
    const systemPrompt = [
      "You are an independent Blind Cross-Team Auditor.",
      "Review ONLY the provided diffs, changed files, handoffs, Visual QA evidence, and artifacts. Never speculate about internal builder chat.",
      'Conclude with any "- FINDING: ..." bullets and a standalone final line: "VERDICT: PASS" or "VERDICT: CHANGES_REQUESTED".',
    ].join("\n\n");

    let handle: Awaited<ReturnType<typeof runtime.startSession>> | null = null;
    let rawReply = "";
    try {
      handle = await runtime.startSession({
        agentId: auditAgentId,
        sessionId: auditSessionId,
        provider: route.provider,
        model: route.model,
        cwd: reviewerActor?.worktreePath ?? project.repoPath,
        systemPrompt,
        autonomyLevel: "spec",
      });
      for await (const evt of runtime.sendTurn(handle, {
        history: [],
        userText: blindEvidenceBundle,
        maxToolSteps: 0,
      })) {
        if (evt.type === "done") {
          rawReply = evt.finalText;
        } else if (evt.type === "text_delta") {
          rawReply += evt.text;
        }
      }
    } catch (err) {
      rawReply = `- FINDING: Audit evaluator error: ${err instanceof Error ? err.message : String(err)}\nVERDICT: CHANGES_REQUESTED`;
    } finally {
      if (handle) {
        await runtime.closeSession(handle).catch(() => {});
      }
    }

    const parsed = parseCrossCheckVerdict(rawReply);
    verdict = parsed.verdict;
    findingsMd = parsed.findingsMd;
  }

  findingsMd = ctx.scrubber.scrub(findingsMd);
  const completedReviewTask: TaskRecord = {
    ...reviewTask,
    status: verdict === "passed" ? "verified" : "completed",
    updatedAt: Date.now(),
  };

  let fixTask: TaskRecord | null = null;
  if (verdict === "changes_requested") {
    fixTask = {
      id: newId("tsk"),
      projectId: project.id,
      parentTaskId: null,
      title: `Fix Cross-Team Audit Findings (${initialAudit.id.slice(-6)})`,
      specMd: `Address the blind cross-team audit findings from '${reviewerEng.name}':\n\n${findingsMd}`,
      status: "ready",
      priority: 1,
      assignedAgentId: null,
      sourceAnnotationId: null,
      worktreeBranch: null,
      handoffPath: null,
      retryCount: 0,
      dependsOn: [],
      autoRetryCount: 0,
      engagementId: builderEng.id,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
  }

  const finishedAudit: CrossTeamAuditRecord = {
    ...runningAudit,
    status: verdict === "passed" ? "passed" : "changes_requested",
    verdict,
    findingsMd,
    feedbackDispatched: false,
    updatedAt: Date.now(),
  };

  ctx.db.runAtomicWrite(() => {
    ctx.db.upsertTask(completedReviewTask);
    if (fixTask) {
      ctx.db.upsertTask(fixTask);
    }
    ctx.db.upsertCrossTeamAudit(finishedAudit);
    ctx.db.addInboxNotice(
      verdict === "passed" ? "info" : "action",
      `Cross-team audit '${builderEng.name}' -> '${reviewerEng.name}': ${verdict.toUpperCase()}`,
      { projectId: project.id },
    );
  });

  // Queue cross_team feedback into Builder Team bots' BotEvolutionService
  const seenProfiles = new Set<string>();
  const feedbackRating: BotFeedbackRating = verdict === "passed" ? "positive" : "corrective";
  let dispatchedAny = false;
  for (const bot of builderAgents) {
    if (!bot.profileId || seenProfiles.has(bot.profileId)) continue;
    seenProfiles.add(bot.profileId);
    try {
      await ctx.botEvolutionService.applyFeedback({
        profileId: bot.profileId,
        agentId: bot.id,
        projectId: project.id,
        engagementId: builderEng.id,
        taskId: fixTask?.id ?? builderTasks[0]?.id ?? null,
        sourceRole: "cross_team",
        sourceAgentId: reviewerActor?.id ?? reviewerEng.leadAgentId ?? null,
        rating: feedbackRating,
        feedbackMd: `Cross-Team Audit (${finishedAudit.id}) verdict: ${verdict}\n\n${findingsMd}`,
        applyEvolution: true,
      });
      dispatchedAny = true;
    } catch {
      // Fail-open on per-profile feedback dispatch
    }
  }

  if (dispatchedAny) {
    finishedAudit.feedbackDispatched = true;
    finishedAudit.updatedAt = Date.now();
    ctx.db.runAtomicWrite(() => {
      ctx.db.upsertCrossTeamAudit(finishedAudit);
    });
  }

  ctx.core.emitDirectEvent("chat:meta", "chat.artifact_card", {
    id: newId("card"),
    projectId: project.id,
    kind: verdict === "passed" ? "milestone" : "blocked",
    status: verdict === "passed" ? "completed" : "blocked",
    title: `Blind Cross-Team Audit (${verdict.toUpperCase()}): ${project.name}`,
    subtitle: `${builderEng.name} audited by ${reviewerEng.name} · ${changedFileSet.size} file(s)`,
    createdAt: Date.now(),
  });
  ctx.core.emitDirectEvent(`project:${project.id}:board`, "task.updated", completedReviewTask);
  if (fixTask) {
    ctx.core.emitDirectEvent(`project:${project.id}:board`, "task.created", fixTask);
  }
  ctx.core.emitDirectEvent(`project:${project.id}:board`, "audit.updated", finishedAudit);
  ctx.core.emitDirectEvent(`project:${project.id}:board`, "board.updated", ctx.getProjectBoardSnapshot(project.id));
  ctx.core.emitDirectEvent("global:status", "status.updated", ctx.getQuietStatusProjection());
}
