import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import {
  newId,
  type AgentRecord,
  type AutonomyLevel,
  type BotProfileRecord,
  type CrewRecord,
  type FailurePolicy,
  type ProjectRecord,
  type ReasoningEffort,
  type RpcCommand,
  type SubscriptionTopic,
  type TaskRecord,
  type TaskSpecNode,
  type TimelineItem,
} from "@bot-factory/shared";
import { createBotWorktree, listWorktreeChangedFiles, removeBotWorktree, runGit } from "../git/worktrees";
import { loadActivePluginBlocks } from "../phase3/selfMod";
import { expectDefined } from "../utils/assertions";
import type { EngineOperations } from "./engineContext";

const BLAST_RADIUS_MAX_FILES = 5;

export function matchesProtectedBlastRadiusGlob(filePath: string): boolean {
  const norm = filePath.trim().replace(/\\/g, "/").replace(/^\.\//, "");
  if (!norm) return false;
  const base = norm.split("/").pop() ?? norm;
  if (norm === "package.json" || norm.endsWith("/package.json")) return true;
  if (norm === "db/database.ts" || norm.endsWith("/db/database.ts")) return true;
  if (/(?:^|\/)migrations\//i.test(norm)) return true;
  if (/(?:^|\/)auth\//i.test(norm)) return true;
  if (/(?:^|\/)\.github\//i.test(norm)) return true;
  if (/^config/i.test(base)) return true;
  return false;
}

export async function collectTaskChangedFiles(
  cwd: string,
  project: ProjectRecord,
  task: TaskRecord,
): Promise<string[]> {
  const collected = new Set<string>();
  const wtChanged = await listWorktreeChangedFiles(cwd).catch(() => []);
  for (const f of wtChanged) collected.add(f.replace(/\\/g, "/"));

  if (task.baseCommitSha) {
    const branchDiff = await runGit(["diff", "--name-only", `${task.baseCommitSha}..HEAD`], cwd, { allowFail: true });
    if (branchDiff.code === 0 && branchDiff.stdout) {
      for (const line of branchDiff.stdout.split(/\r?\n/)) {
        const trimmed = line.trim().replace(/\\/g, "/");
        if (trimmed) collected.add(trimmed);
      }
    }
  }

  const safeTaskId = task.id.replace(/[^a-zA-Z0-9_-]/g, "-");
  const handoffJsonPath = join(project.rootPath, "handoffs", `${safeTaskId}.json`);
  if (existsSync(handoffJsonPath)) {
    try {
      const parsed = JSON.parse(readFileSync(handoffJsonPath, "utf8")) as { changedFiles?: unknown };
      if (Array.isArray(parsed.changedFiles)) {
        for (const f of parsed.changedFiles) {
          if (typeof f === "string" && f.trim()) {
            collected.add(f.trim().replace(/\\/g, "/"));
          }
        }
      }
    } catch {
      // Ignore malformed handoff json
    }
  }

  return [...collected].sort((a, b) => a.localeCompare(b));
}

export function handleProfileCreate(ctx: EngineOperations, cmd: Extract<RpcCommand, { type: "profile.create" }>) {
  const name = ctx.scrubber.scrub(cmd.name.trim());
  const role = ctx.scrubber.scrub(cmd.role.trim());
  if (!name || !role) throw new Error("profile_name_and_role_required");

  if (cmd.defaultProvider && cmd.defaultModel) {
    ctx.router.resolveTarget({ provider: cmd.defaultProvider, model: cmd.defaultModel });
  }

  const now = Date.now();
  const profileId = newId("prof");
  const profile: BotProfileRecord = {
    id: profileId,
    name,
    role,
    description: ctx.scrubber.scrub(cmd.description?.trim() ?? ""),
    purpose: cmd.purpose ? ctx.scrubber.scrub(cmd.purpose.trim()) : "",
    scope: cmd.scope ?? "peer",
    defaultProvider: cmd.defaultProvider?.trim() || null,
    defaultModel: cmd.defaultModel?.trim() || null,
    providerInstanceId: cmd.providerInstanceId?.trim() || null,
    harness: cmd.harness ?? null,
    autonomyLevel: cmd.autonomyLevel,
    reasoningEffort: cmd.reasoningEffort,
    systemPromptSuffix: cmd.systemPromptSuffix ? ctx.scrubber.scrub(cmd.systemPromptSuffix) : null,
    allowedTools: cmd.allowedTools ? [...new Set(cmd.allowedTools.map((t) => t.trim()).filter(Boolean))] : undefined,
    boundSkillIds: cmd.boundSkillIds ? [...new Set(cmd.boundSkillIds.map((s) => s.trim()).filter(Boolean))] : undefined,
    disabledSkills: cmd.disabledSkills
      ? [...new Set(cmd.disabledSkills.map((s) => s.trim()).filter(Boolean))]
      : undefined,
    boundMcpServerIds: cmd.boundMcpServerIds
      ? [...new Set(cmd.boundMcpServerIds.map((s) => s.trim()).filter(Boolean))]
      : undefined,
    memoryFilePath: ctx.botMemoryService.getMemoryPath(profileId),
    sealOrder: cmd.sealOrder ?? "round",
    sealSvgPath: cmd.sealSvgPath?.trim() || null,
    createdAt: now,
    updatedAt: now,
  };

  let savedProfile: BotProfileRecord = profile;
  const statusEvt = { topic: "global:status" as SubscriptionTopic, eventType: "status.updated", payload: null as unknown };
  return ctx.core.commitCommand(cmd.commandId, cmd.type, () => ({
    result: { profile: savedProfile },
    applyProjections: () => {
      ctx.db.upsertBotProfile(profile);
      const loaded = ctx.db.getBotProfile(profileId);
      if (loaded) {
        savedProfile = { ...loaded, memoryFilePath: profile.memoryFilePath };
      }
      statusEvt.payload = ctx.getQuietStatusProjection();
    },
    events: [
      { topic: "global:status", eventType: "profile.created", payload: profile },
      statusEvt,
    ],
    effects: [],
  }));
}

export function handleProfileList(ctx: EngineOperations, cmd: Extract<RpcCommand, { type: "profile.list" }>) {
  return ctx.core.commitCommand(cmd.commandId, cmd.type, () => ({
    result: { profiles: ctx.db.listBotProfiles() },
    applyProjections: () => {},
    events: [],
    effects: [],
  }));
}

export function handleCrewCreate(ctx: EngineOperations, cmd: Extract<RpcCommand, { type: "crew.create" }>) {
  const project = cmd.projectId ? ctx.db.getProject(cmd.projectId) : null;
  if (cmd.projectId && !project) {
    throw new Error(`Project not found: ${cmd.projectId}`);
  }
  const name = ctx.scrubber.scrub(cmd.name.trim());
  if (!name) throw new Error("crew_name_required");
  if (cmd.leadProfileId && !ctx.db.getBotProfile(cmd.leadProfileId)) {
    throw new Error(`bot_profile_not_found:${cmd.leadProfileId}`);
  }
  for (const member of cmd.members) {
    if (!ctx.db.getBotProfile(member.profileId)) {
      throw new Error(`bot_profile_not_found:${member.profileId}`);
    }
  }

  const now = Date.now();
  const crew: CrewRecord = {
    id: newId("crew"),
    projectId: project?.id ?? null,
    name,
    description: ctx.scrubber.scrub(cmd.description?.trim() ?? ""),
    leadProfileId: cmd.leadProfileId ?? null,
    members: cmd.members.map((m) => ({
      profileId: m.profileId,
      ...(m.roleLabel ? { roleLabel: ctx.scrubber.scrub(m.roleLabel) } : {}),
      ...(m.count !== undefined ? { count: m.count } : {}),
    })),
    defaultFailurePolicy: cmd.defaultFailurePolicy ?? "retry_then_escalate",
    defaultBudgetUsd: cmd.defaultBudgetUsd ?? null,
    createdAt: now,
    updatedAt: now,
  };

  const statusEvt = { topic: "global:status" as SubscriptionTopic, eventType: "status.updated", payload: null as unknown };
  return ctx.core.commitCommand(cmd.commandId, cmd.type, () => ({
    result: { crew },
    applyProjections: () => {
      ctx.db.upsertCrew(crew);
      statusEvt.payload = ctx.getQuietStatusProjection();
    },
    events: [
      { topic: "global:status", eventType: "crew.created", payload: crew },
      ...(project ? [{ topic: `project:${project.id}:board` as SubscriptionTopic, eventType: "crew.created", payload: crew }] : []),
      statusEvt,
    ],
    effects: [],
  }));
}

export function handleCrewList(ctx: EngineOperations, cmd: Extract<RpcCommand, { type: "crew.list" }>) {
  const project = cmd.projectId ? ctx.db.getProject(cmd.projectId) : null;
  if (cmd.projectId && !project) {
    throw new Error(`Project not found: ${cmd.projectId}`);
  }
  return ctx.core.commitCommand(cmd.commandId, cmd.type, () => ({
    result: { crews: ctx.db.listCrews(project?.id) },
    applyProjections: () => {},
    events: [],
    effects: [],
  }));
}

function validateBlueprintDag(
  projectId: string,
  nodes: TaskSpecNode[],
  ctx: EngineOperations,
): Map<string, string> {
  if (nodes.length === 0) {
    throw new Error("blueprint_tasks_required");
  }
  const keyToId = new Map<string, string>();
  const depsByKey = new Map<string, string[]>();

  for (const node of nodes) {
    const key = node.key.trim();
    if (!key) throw new Error("blueprint_task_key_required");
    if (keyToId.has(key)) throw new Error(`duplicate_blueprint_task_key:${key}`);
    if (!node.title.trim()) throw new Error(`blueprint_task_title_required:${key}`);
    if (!node.specMd.trim()) throw new Error(`blueprint_missing_spec:${key}`);
    const doneConditions = (node.doneConditions ?? []).map((c) => c.trim()).filter(Boolean);
    if (doneConditions.length === 0) {
      throw new Error(`blueprint_missing_done_conditions:${key}`);
    }
    const ext = node as TaskSpecNode & { verificationPlan?: string };
    const hasVerificationPlan =
      (typeof ext.verificationPlan === "string" && ext.verificationPlan.trim().length > 0) ||
      doneConditions.length > 0;
    if (!hasVerificationPlan) {
      throw new Error(`blueprint_missing_verification_plan:${key}`);
    }
    if (node.profileId && !ctx.db.getBotProfile(node.profileId)) {
      throw new Error(`bot_profile_not_found:${node.profileId}`);
    }
    keyToId.set(key, newId("tsk"));
    depsByKey.set(key, [...new Set((node.dependsOnKeys ?? []).map((d) => d.trim()).filter(Boolean))]);
  }

  for (const [key, deps] of depsByKey.entries()) {
    for (const dep of deps) {
      if (keyToId.has(dep)) continue;
      const existing = ctx.db.getTask(dep);
      if (!existing || existing.projectId !== projectId) {
        throw new Error(`unknown_blueprint_dependency:${key}:${dep}`);
      }
    }
  }

  const state = new Map<string, 1 | 2>();
  const visit = (key: string): void => {
    const s = state.get(key);
    if (s === 1) throw new Error(`blueprint_dependency_cycle:${key}`);
    if (s === 2) return;
    state.set(key, 1);
    for (const dep of depsByKey.get(key) ?? []) {
      if (keyToId.has(dep)) visit(dep);
    }
    state.set(key, 2);
  };
  for (const key of keyToId.keys()) {
    visit(key);
  }

  return keyToId;
}

function spawnSpecialistFromProfile(params: {
  ctx: EngineOperations;
  project: ProjectRecord;
  missionId: string;
  engagementId?: string | null;
  profile?: BotProfileRecord | null;
  nameHint: string;
  taskId?: string;
  providerOverride?: string;
  modelOverride?: string;
  autonomyLevel?: AutonomyLevel;
  reasoningEffort?: ReasoningEffort;
  existingNames: Set<string>;
}): { agent: AgentRecord; sessionSpec: Parameters<EngineOperations["db"]["createSession"]>[0]; createdWorktreePath: string | null } {
  const { ctx, project, missionId, profile } = params;
  let uniqueName = params.nameHint.trim() || profile?.name || "Specialist";
  let suffix = 2;
  while (params.existingNames.has(uniqueName.toLowerCase())) {
    uniqueName = `${params.nameHint.trim() || profile?.name || "Specialist"}-${suffix++}`;
  }
  params.existingNames.add(uniqueName.toLowerCase());

  const targetProvider = params.providerOverride ?? profile?.defaultProvider ?? undefined;
  const targetModel = params.modelOverride ?? profile?.defaultModel ?? undefined;
  const route =
    targetProvider && targetModel
      ? ctx.router.resolveTarget({ provider: targetProvider, model: targetModel })
      : ctx.router.resolveIntent("coding_parallel", { projectOverrides: project.routingOverrides });

  const agentId = newId("bot");
  const sessionId = newId("ses");
  const now = Date.now();
  const activeProjectPms = ctx.db
    .listAgents(project.id)
    .filter((a) => a.scope === "project" && a.status !== "stopped" && a.status !== "paused");
  let pm: AgentRecord | null = null;
  if (params.engagementId) {
    pm = activeProjectPms.find((a) => a.engagementId === params.engagementId) ?? null;
    if (!pm) {
      throw new Error(`engagement_pm_unavailable:${params.engagementId}`);
    }
  } else {
    pm =
      activeProjectPms[0] ??
      ctx.db.listAgents(project.id).find((a) => a.scope === "project" && a.status !== "stopped") ??
      null;
  }

  const wt = createBotWorktree({
    projectRoot: project.rootPath,
    repoPath: project.repoPath,
    agentId,
    taskId: params.taskId ?? newId("wk"),
    worktreesDir: ctx.runtimeCfg.worktreesDir,
  });
  const profileSuffix = profile?.systemPromptSuffix?.trim()
    ? `\n\nRole Specialization (${profile.role}):\n${profile.systemPromptSuffix.trim()}`
    : "";
  const botIdentityBrief = profile
    ? [
        `Profile: ${profile.name} (${profile.role})`,
        profile.purpose?.trim() ? `Purpose: ${profile.purpose.trim()}` : "",
        profile.systemPromptSuffix?.trim() ? `Directives:\n${profile.systemPromptSuffix.trim()}` : "",
      ]
        .filter(Boolean)
        .join("\n")
    : undefined;
  const botMemoryL1 = profile ? ctx.botMemoryService.readMemoryMd(profile.id) : undefined;
  const botProfileFacts = profile
    ? ctx.db.listLiveMemoryFacts(`bot:${profile.id}`, { isStatic: true, limit: 12 }).map((f) => f.factText)
    : undefined;
  const { systemPrompt, hash } = ctx.memory.buildFrozenSystemPrompt({
    identity: `You are autonomous peer specialist '${uniqueName}' (${profile?.role ?? "engineer"}) working on project '${project.name}' for mission '${missionId}'.`,
    toolsBrief:
      "Work cleanly inside your isolated Git worktree, respect ownedPaths, produce concise handoffs, and leave mission termination authority to the Team PM.",
    projectContext: `Project: ${project.name} (${project.slug})\nMission: ${missionId}${profileSuffix}`,
    worktreePath: wt.worktreePath,
    namespace: `project:${project.slug}`,
    projectRoot: project.rootPath,
    modelLabel: `${route.provider}/${route.model}`,
    skillsIndex: ctx.skillRegistry.renderSkillsIndex(profile ? { profileId: profile.id } : undefined),
    pluginBlocks: loadActivePluginBlocks(ctx.runtimeCfg.pluginsDir),
    botIdentityBrief,
    botMemoryL1,
    botProfileFacts,
  });

  const autonomyLevel = params.autonomyLevel ?? profile?.autonomyLevel ?? "high";
  const reasoningEffort = params.reasoningEffort ?? profile?.reasoningEffort;
  const agent: AgentRecord = {
    id: agentId,
    projectId: project.id,
    parentAgentId: pm?.id ?? null,
    scope: "peer",
    name: uniqueName,
    runtimeType: route.runtimeKind,
    provider: route.provider,
    model: route.model,
    status: "idle",
    worktreePath: wt.worktreePath,
    worktreeBranch: wt.branch,
    pid: null,
    activeSessionId: sessionId,
    lastSummary: `Specialist ready (${wt.branch})`,
    depth: 0,
    autonomyLevel,
    reasoningEffort,
    profileId: profile?.id ?? null,
    missionId,
    ...(params.engagementId ? { engagementId: params.engagementId } : {}),
    sealOrder: profile?.sealOrder ?? "round",
    sealSvgPath: profile?.sealSvgPath ?? null,
    updatedAt: now,
  };

  return {
    agent,
    sessionSpec: {
      id: sessionId,
      agentId,
      parentSessionId: null,
      systemPrompt,
      systemPromptHash: hash,
      generation: 1,
      tokenIn: 0,
      tokenOut: 0,
      status: "active",
      createdAt: now,
      updatedAt: now,
    },
    createdWorktreePath: wt.worktreePath,
  };
}

export function handleMissionBlueprintSpawn(
  ctx: EngineOperations,
  cmd: Extract<RpcCommand, { type: "mission.blueprint_spawn" }>,
) {
  const project = ctx.db.getProject(cmd.projectId);
  if (!project) throw new Error(`Project not found: ${cmd.projectId}`);

  const blueprint = cmd.blueprintId ? ctx.db.getTeamBlueprint(cmd.blueprintId) : null;
  if (cmd.blueprintId && !blueprint) {
    throw new Error(`blueprint_not_found:${cmd.blueprintId}`);
  }
  const crewId = cmd.crewId ?? blueprint?.crewId ?? null;
  const crew = crewId ? ctx.db.getCrew(crewId) : null;
  if (crewId && !crew) {
    throw new Error(`crew_not_found:${crewId}`);
  }

  const rawNodes = cmd.tasks && cmd.tasks.length > 0 ? cmd.tasks : (blueprint?.tasks ?? []);
  const keyToId = validateBlueprintDag(project.id, rawNodes, ctx);

  const projectPms = ctx.db.listAgents(project.id).filter((a) => a.scope === "project" && a.status !== "stopped");
  const pm =
    (cmd.engagementId ? projectPms.find((a) => a.engagementId === cmd.engagementId) : undefined) ?? projectPms[0];
  if (!pm) {
    throw new Error(`team_pm_required_for_mission:${project.id}`);
  }

  const now = Date.now();
  const goalId = newId("goal");
  const cleanGoal = ctx.scrubber.scrub(cmd.goal.trim());
  if (!cleanGoal) throw new Error("mission_goal_required");

  const budgetUsd = cmd.budgetUsd ?? blueprint?.defaultBudgetUsd ?? crew?.defaultBudgetUsd ?? null;
  const failurePolicy: FailurePolicy =
    cmd.failurePolicy ?? blueprint?.defaultFailurePolicy ?? crew?.defaultFailurePolicy ?? "retry_then_escalate";

  const existingAgents = ctx.db.listAgents(project.id);
  const existingNames = new Set(existingAgents.map((a) => a.name.toLowerCase()));
  const activePeers = existingAgents.filter((a) => a.scope === "peer" && a.status !== "stopped");
  const maxConcurrent = ctx.runtimeCfg.config.guardrails.maxConcurrentBotsPerProject;
  let peerSlotsRemaining = Math.max(0, maxConcurrent - activePeers.length);

  const allTasks = ctx.db.listTasks(project.id);
  const hasUnmergedWork = (agentId: string): boolean =>
    allTasks.some(
      (t) =>
        t.assignedAgentId === agentId &&
        (t.status === "claimed" || t.status === "in_review" || t.status === "verified" || t.status === "awaiting_human"),
    );

  const reusablePeers = activePeers.filter((a) => a.status === "idle" && !hasUnmergedWork(a.id));
  const spawnedBots: Array<{
    agent: AgentRecord;
    sessionSpec: Parameters<EngineOperations["db"]["createSession"]>[0];
    createdWorktreePath: string | null;
  }> = [];
  const profileToAgentId = new Map<string, string>();
  const createdWorktreePaths: Array<{ worktreePath: string; branch: string | null }> = [];

  try {
    const tasks: TaskRecord[] = rawNodes.map((node) => {
      const taskId = expectDefined(keyToId.get(node.key.trim()));
      const profile = node.profileId ? ctx.db.getBotProfile(node.profileId) : null;
      let assignedAgentId: string | null = null;

      if (profile) {
        const mapped = profileToAgentId.get(profile.id);
        if (mapped) {
          assignedAgentId = mapped;
        } else {
          const matchingIdle = reusablePeers.find((a) => a.profileId === profile.id);
          if (matchingIdle) {
            assignedAgentId = matchingIdle.id;
            profileToAgentId.set(profile.id, matchingIdle.id);
          } else if (peerSlotsRemaining > 0) {
            const spawned = spawnSpecialistFromProfile({
              ctx,
              project,
              missionId: goalId,
              engagementId: cmd.engagementId ?? null,
              profile,
              nameHint: profile.name,
              taskId,
              autonomyLevel: cmd.autonomyLevel,
              reasoningEffort: cmd.reasoningEffort,
              existingNames,
            });
            spawnedBots.push(spawned);
            if (spawned.createdWorktreePath) {
              createdWorktreePaths.push({
                worktreePath: spawned.createdWorktreePath,
                branch: spawned.agent.worktreeBranch,
              });
            }
            peerSlotsRemaining -= 1;
            assignedAgentId = spawned.agent.id;
            profileToAgentId.set(profile.id, spawned.agent.id);
          }
        }
      }

      const doneConditions = (node.doneConditions ?? []).map((c) => ctx.scrubber.scrub(c.trim())).filter(Boolean);
      const extNode = node as TaskSpecNode & { verificationPlan?: string };
      const verificationLines = [
        "## Done Conditions",
        ...doneConditions.map((d) => `- ${d}`),
        ...(extNode.verificationPlan?.trim()
          ? ["", "## Verification Plan", ctx.scrubber.scrub(extNode.verificationPlan.trim())]
          : (project.verifyChecks ?? []).length > 0
            ? ["", "## Verification Plan", ...(project.verifyChecks ?? []).map((vc) => `- Run \`${vc.cmd}\` (${vc.name})`)]
            : []),
      ].join("\n");

      return {
        id: taskId,
        projectId: project.id,
        parentTaskId: null,
        title: ctx.scrubber.scrub(node.title.trim()),
        specMd: `${ctx.scrubber.scrub(node.specMd.trim())}\n\n${verificationLines}`.trim(),
        status: "ready",
        priority: node.priority ?? 3,
        assignedAgentId,
        sourceAnnotationId: null,
        worktreeBranch: null,
        handoffPath: null,
        retryCount: 0,
        dependsOn: (node.dependsOnKeys ?? []).map((k) => keyToId.get(k.trim()) ?? k.trim()),
        autoRetryCount: 0,
        missionId: goalId,
        ...(cmd.engagementId ? { engagementId: cmd.engagementId } : {}),
        ownedPaths: node.ownedPaths,
        doneConditions,
        failurePolicy: node.failurePolicy ?? failurePolicy,
        createdAt: now,
        updatedAt: now,
      };
    });

    // If crew specifies additional lead/member profiles not yet spawned and slots remain, pre-spawn up to cap
    if (crew) {
      for (const member of crew.members) {
        if (peerSlotsRemaining <= 0) break;
        if (profileToAgentId.has(member.profileId)) continue;
        const profile = ctx.db.getBotProfile(member.profileId);
        if (profile?.scope !== "peer") continue;
        const spawned = spawnSpecialistFromProfile({
          ctx,
          project,
          missionId: goalId,
          engagementId: cmd.engagementId ?? null,
          profile,
          nameHint: member.roleLabel ?? profile.name,
          autonomyLevel: cmd.autonomyLevel,
          reasoningEffort: cmd.reasoningEffort,
          existingNames,
        });
        spawnedBots.push(spawned);
        if (spawned.createdWorktreePath) {
          createdWorktreePaths.push({
            worktreePath: spawned.createdWorktreePath,
            branch: spawned.agent.worktreeBranch,
          });
        }
        peerSlotsRemaining -= 1;
        profileToAgentId.set(profile.id, spawned.agent.id);
      }
    }

    const pmNotice: TimelineItem | null = pm.activeSessionId
      ? {
          id: newId("msg"),
          agentId: pm.id,
          sessionId: pm.activeSessionId,
          seq: 0,
          kind: "status",
          role: "system",
          senderAgentId: ctx.metaAgentId,
          senderRole: "orchestrator",
          title: `Crew Blueprint Mission (${goalId})`,
          content: `Team PM (${pm.name}) holds sole runtime termination authority for mission '${cleanGoal}' (${tasks.length} tasks, failurePolicy=${failurePolicy}).`,
          createdAt: now,
        }
      : null;

    const cardPayload = {
      id: newId("card"),
      projectId: project.id,
      goalId,
      kind: "delegation",
      lane: "crew",
      title: `Blueprint Mission Started: ${project.name}`,
      subtitle: `${cleanGoal.slice(0, 140)} · ${tasks.length} tasks · PM: ${pm.name}`,
      createdAt: now,
    };

    const boardEvt = {
      topic: `project:${project.id}:board` as SubscriptionTopic,
      eventType: "board.updated",
      payload: null as unknown,
    };
    const statusEvt = { topic: "global:status" as SubscriptionTopic, eventType: "status.updated", payload: null as unknown };

    const committed = ctx.core.commitCommand(cmd.commandId, cmd.type, () => ({
      result: {
        goalId,
        projectId: project.id,
        pmAgentId: pm.id,
        lane: "crew" as const,
        crewId,
        budgetUsd,
        failurePolicy,
        tasks,
        spawnedAgents: spawnedBots.map((s) => s.agent),
        keyToTaskId: Object.fromEntries(keyToId.entries()),
      },
      applyProjections: () => {
        for (const s of spawnedBots) {
          ctx.db.upsertAgent(s.agent);
          ctx.db.createSession(s.sessionSpec);
        }
        ctx.db.upsertTeamGoal({
          goalId,
          projectId: project.id,
          goal: cleanGoal,
          status: "active",
          autonomyLevel: cmd.autonomyLevel,
          reasoningEffort: cmd.reasoningEffort,
          taskIds: tasks.map((t) => t.id),
          reported: false,
          crewId,
          ...(cmd.engagementId ? { engagementId: cmd.engagementId } : {}),
          lane: "crew",
          budgetUsd,
          failurePolicy,
          createdAt: now,
          updatedAt: now,
        });
        for (const task of tasks) {
          ctx.db.upsertTask(task);
          ctx.db.markTaskAutonomousFlag(task.id, goalId);
        }
        if (budgetUsd !== null && budgetUsd !== undefined) {
          ctx.db.upsertBudgetPolicy({
            scopeType: "mission",
            scopeId: goalId,
            softUsd: budgetUsd * 0.8,
            hardUsd: budgetUsd,
            maxTurns: null,
            maxByosCallsPerHour: null,
            killSwitch: false,
            updatedAt: now,
          });
        }
        if (pmNotice) {
          ctx.db.appendMessage(pmNotice);
        }
        ctx.db.addInboxNotice("info", `Blueprint mission '${cleanGoal.slice(0, 60)}' started (${tasks.length} tasks)`, {
          projectId: project.id,
          agentId: pm.id,
        });
        boardEvt.payload = ctx.getProjectBoardSnapshot(project.id);
        statusEvt.payload = ctx.getQuietStatusProjection();
      },
      events: [
        { topic: "chat:meta", eventType: "chat.artifact_card", payload: cardPayload },
        ...spawnedBots.map((s) => ({
          topic: `project:${project.id}:board` as SubscriptionTopic,
          eventType: "agent.spawned",
          payload: s.agent,
        })),
        ...tasks.map((t) => ({
          topic: `project:${project.id}:board` as SubscriptionTopic,
          eventType: "task.created",
          payload: t,
        })),
        ...(pmNotice
          ? [{ topic: `bot:${pm.id}:timeline` as SubscriptionTopic, eventType: "timeline.item", payload: pmNotice }]
          : []),
        boardEvt,
        statusEvt,
      ],
      effects: [],
    }));

    ctx.autonomyLoop.dispatchUnblockedTasks(project.id, goalId);
    return committed;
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

export function handleMissionQuickRun(
  ctx: EngineOperations,
  cmd: Extract<RpcCommand, { type: "mission.quick_run" }>,
) {
  const project = ctx.db.getProject(cmd.projectId);
  if (!project) throw new Error(`Project not found: ${cmd.projectId}`);
  const cleanGoal = ctx.scrubber.scrub(cmd.goal.trim());
  if (!cleanGoal) throw new Error("quick_run_goal_required");

  const profile = cmd.profileId ? ctx.db.getBotProfile(cmd.profileId) : null;
  if (cmd.profileId && !profile) {
    throw new Error(`bot_profile_not_found:${cmd.profileId}`);
  }

  const now = Date.now();
  const goalId = newId("goal");
  const taskId = newId("tsk");

  const existingAgents = ctx.db.listAgents(project.id);
  const existingNames = new Set(existingAgents.map((a) => a.name.toLowerCase()));
  const allTasks = ctx.db.listTasks(project.id);
  const hasUnmergedWork = (agentId: string): boolean =>
    allTasks.some(
      (t) =>
        t.assignedAgentId === agentId &&
        (t.status === "claimed" || t.status === "in_review" || t.status === "verified" || t.status === "awaiting_human"),
    );

  const reusablePeer = existingAgents.find(
    (a) =>
      a.scope === "peer" &&
      a.status === "idle" &&
      !hasUnmergedWork(a.id) &&
      (!cmd.provider || a.provider === cmd.provider) &&
      (!cmd.model || a.model === cmd.model) &&
      (!profile || a.profileId === profile.id),
  );

  let spawned: ReturnType<typeof spawnSpecialistFromProfile> | null = null;
  let peer: AgentRecord;
  let recreatedWorktree: { worktreePath: string; branch: string } | null = null;

  if (reusablePeer) {
    peer = { ...reusablePeer, missionId: goalId, updatedAt: now };
    if (!peer.worktreePath) {
      recreatedWorktree = createBotWorktree({
        projectRoot: project.rootPath,
        repoPath: project.repoPath,
        agentId: peer.id,
        taskId,
        worktreesDir: ctx.runtimeCfg.worktreesDir,
      });
      peer = {
        ...peer,
        worktreePath: recreatedWorktree.worktreePath,
        worktreeBranch: recreatedWorktree.branch,
      };
    }
  } else {
    const activePeers = existingAgents.filter((a) => a.scope === "peer" && a.status !== "stopped");
    if (activePeers.length >= ctx.runtimeCfg.config.guardrails.maxConcurrentBotsPerProject) {
      throw new Error(`max_concurrent_bots_reached (${ctx.runtimeCfg.config.guardrails.maxConcurrentBotsPerProject})`);
    }
    spawned = spawnSpecialistFromProfile({
      ctx,
      project,
      missionId: goalId,
      engagementId: cmd.engagementId ?? null,
      profile,
      nameHint: profile?.name ?? `Quick-${goalId.slice(-4)}`,
      taskId,
      providerOverride: cmd.provider,
      modelOverride: cmd.model,
      autonomyLevel: cmd.autonomyLevel ?? "high",
      reasoningEffort: cmd.reasoningEffort,
      existingNames,
    });
    peer = spawned.agent;
  }

  const task: TaskRecord = {
    id: taskId,
    projectId: project.id,
    parentTaskId: null,
    title: cleanGoal.slice(0, 120),
    specMd: `${cleanGoal}\n\n## Verification Plan\n- Complete work cleanly inside your isolated worktree.\n- Produce a task handoff and pass blind cross-family verification.`,
    status: "claimed",
    priority: 1,
    assignedAgentId: peer.id,
    sourceAnnotationId: null,
    worktreeBranch: peer.worktreeBranch,
    handoffPath: null,
    retryCount: 0,
    dependsOn: [],
    autoRetryCount: 0,
    missionId: goalId,
    ...(cmd.engagementId ? { engagementId: cmd.engagementId } : {}),
    doneConditions: ["Handoff written and blind cross-family verification passes"],
    failurePolicy: "retry_then_escalate",
    createdAt: now,
    updatedAt: now,
  };

  const boardEvt = {
    topic: `project:${project.id}:board` as SubscriptionTopic,
    eventType: "board.updated",
    payload: null as unknown,
  };
  const statusEvt = { topic: "global:status" as SubscriptionTopic, eventType: "status.updated", payload: null as unknown };

  try {
    return ctx.core.commitCommand(cmd.commandId, cmd.type, () => ({
      result: {
        goalId,
        lane: "quick" as const,
        task,
        agent: peer,
        budgetUsd: cmd.budgetUsd ?? null,
        queued: true,
      },
      applyProjections: () => {
        if (spawned) {
          ctx.db.upsertAgent({ ...spawned.agent, status: "working", lastSummary: `Quick Run: ${task.title.slice(0, 50)}` });
          ctx.db.createSession(spawned.sessionSpec);
        } else {
          ctx.db.upsertAgent({ ...peer, status: "working", lastSummary: `Quick Run: ${task.title.slice(0, 50)}` });
        }
        ctx.db.upsertTeamGoal({
          goalId,
          projectId: project.id,
          goal: cleanGoal,
          status: "active",
          autonomyLevel: cmd.autonomyLevel,
          reasoningEffort: cmd.reasoningEffort,
          taskIds: [task.id],
          reported: false,
          ...(cmd.engagementId ? { engagementId: cmd.engagementId } : {}),
          lane: "quick",
          budgetUsd: cmd.budgetUsd ?? null,
          failurePolicy: "retry_then_escalate",
          createdAt: now,
          updatedAt: now,
        });
        ctx.db.upsertTask(task);
        ctx.db.markTaskAutonomousFlag(task.id, goalId);
        if (cmd.budgetUsd !== undefined) {
          ctx.db.upsertBudgetPolicy({
            scopeType: "mission",
            scopeId: goalId,
            softUsd: cmd.budgetUsd * 0.8,
            hardUsd: cmd.budgetUsd,
            maxTurns: null,
            maxByosCallsPerHour: null,
            killSwitch: false,
            updatedAt: now,
          });
        }
        ctx.db.addInboxNotice("info", `Quick Run started on '${project.name}': ${task.title.slice(0, 80)}`, {
          projectId: project.id,
          agentId: peer.id,
        });
        boardEvt.payload = ctx.getProjectBoardSnapshot(project.id);
        statusEvt.payload = ctx.getQuietStatusProjection();
      },
      events: [
        ...(spawned
          ? [{ topic: `project:${project.id}:board` as SubscriptionTopic, eventType: "agent.spawned", payload: spawned.agent }]
          : []),
        { topic: `project:${project.id}:board`, eventType: "task.created", payload: task },
        boardEvt,
        statusEvt,
      ],
      effects: [
        {
          effectType: "mission.quick.turn",
          payload: {
            projectId: project.id,
            goalId,
            taskId: task.id,
            agentId: peer.id,
            ...(cmd.budgetUsd !== undefined ? { budgetUsd: cmd.budgetUsd } : {}),
          },
        },
      ],
    }));
  } catch (err) {
    const wtToClean = spawned?.createdWorktreePath ?? recreatedWorktree?.worktreePath;
    const branchToClean = spawned?.agent.worktreeBranch ?? recreatedWorktree?.branch ?? null;
    if (wtToClean) {
      void removeBotWorktree(project.repoPath, wtToClean)
        .then(async () => {
          if (branchToClean && branchToClean !== "main" && branchToClean !== "master") {
            await runGit(["branch", "-D", branchToClean], project.repoPath, { allowFail: true });
          }
        })
        .catch(() => {});
    }
    throw err;
  }
}

export async function executeQuickRun(
  ctx: EngineOperations,
  params: { projectId: string; goalId: string; taskId: string; agentId: string },
): Promise<void> {
  const project = ctx.db.getProject(params.projectId);
  const initialTask = ctx.db.getTask(params.taskId);
  const agent = ctx.db.getAgent(params.agentId);
  if (!project || !initialTask || !agent) return;

  await ctx.executePeerTask(params.projectId, params.taskId, params.agentId);

  const taskAfterRun = ctx.db.getTask(params.taskId);
  if (taskAfterRun?.status !== "in_review") {
    const goalRow = ctx.db.listTeamGoals(params.projectId).find((g) => g.goalId === params.goalId);
    if (goalRow && taskAfterRun && taskAfterRun.status === "blocked") {
      ctx.db.upsertTeamGoal({
        ...goalRow,
        status: "blocked",
        reported: true,
        updatedAt: Date.now(),
      });
    }
    return;
  }

  const latestAgent = ctx.db.getAgent(params.agentId) ?? agent;
  const cwd = latestAgent.worktreePath ?? project.repoPath;
  const changedFiles = await collectTaskChangedFiles(cwd, project, taskAfterRun);
  const protectedHits = changedFiles.filter(matchesProtectedBlastRadiusGlob);
  const blastRadiusTriggered = changedFiles.length > BLAST_RADIUS_MAX_FILES || protectedHits.length > 0;

  let mergeEscalationId: string | null = null;
  if (blastRadiusTriggered) {
    const triggerReasons: string[] = [];
    if (changedFiles.length > BLAST_RADIUS_MAX_FILES) {
      triggerReasons.push(`changed_files=${changedFiles.length} > ${BLAST_RADIUS_MAX_FILES}`);
    }
    if (protectedHits.length > 0) {
      triggerReasons.push(`protected_paths=${protectedHits.join(", ")}`);
    }
    const esc = ctx.escalationService.createEscalation({
      kind: "merge_approval",
      projectId: project.id,
      missionId: params.goalId,
      taskId: taskAfterRun.id,
      agentId: latestAgent.id,
      sessionId: latestAgent.activeSessionId,
      riskTier: "high",
      title: `High-risk merge approval required: ${taskAfterRun.title}`,
      summary: `Blast-radius guard triggered (${triggerReasons.join("; ")}). Explicit human sign-off required before merging.`,
      resumePolicy: "manual",
      report: ctx.escalationService.buildDecisionReport({
        evidence: [
          `changedCount=${changedFiles.length}`,
          ...triggerReasons,
          ...changedFiles.slice(0, 20).map((f) => `file=${f}`),
        ],
        options: [
          {
            id: "approve_merge",
            label: "Approve & Merge",
            summary: "Sign off on the high-risk diff and merge the verified worktree branch into main.",
            riskTier: "high",
            pros: ["Lands the completed Quick Run changes into main."],
            cons: ["Modifies more than 5 files or protected configuration/database/auth paths."],
            reversibility: "partial",
          },
          {
            id: "reject_merge",
            label: "Hold / Reject Merge",
            summary: "Keep changes isolated on the worktree branch for manual review or follow-up edits.",
            riskTier: "low",
            pros: ["Prevents unintended changes to protected paths on main."],
            cons: ["Requires manual follow-up or a new task before landing."],
            reversibility: "reversible",
          },
        ],
        steelman: {
          approve_merge: "All automated verification checks passed and the touched files match the requested goal.",
          reject_merge: "Changes touch sensitive files or exceed normal single-task blast radius and warrant manual review.",
        },
        assumptions: [
          {
            id: "asm_blast_radius",
            statement: `Quick Run modified ${changedFiles.length} file(s) (${protectedHits.length} protected).`,
            confidence: "high",
            verified: true,
          },
        ],
      }),
    });
    mergeEscalationId = esc.id;
  }

  // Automatic blind cross-family verification
  await ctx.executeTaskVerification(project.id, taskAfterRun.id, []);

  const finalTask = ctx.db.getTask(taskAfterRun.id);
  const passed = finalTask?.status === "verified" || finalTask?.status === "merged";
  const goalRow = ctx.db.listTeamGoals(project.id).find((g) => g.goalId === params.goalId);
  const now = Date.now();
  if (goalRow) {
    ctx.db.upsertTeamGoal({
      ...goalRow,
      status: passed ? "completed" : "blocked",
      reported: true,
      completedAt: passed ? now : null,
      updatedAt: now,
    });
  }

  const card = {
    id: newId("card"),
    projectId: project.id,
    goalId: params.goalId,
    taskId: taskAfterRun.id,
    lane: "quick",
    kind: passed ? "review_merge" : "blocked",
    status: passed ? "completed" : "blocked",
    requiresMergeApproval: blastRadiusTriggered,
    mergeEscalationId,
    changedFiles,
    title: passed
      ? blastRadiusTriggered
        ? `Approval Required Before Merge: ${project.name}`
        : `Ready to Review & Merge: ${project.name}`
      : `Quick Run Blocked: ${project.name}`,
    subtitle: `${taskAfterRun.title} · ${changedFiles.length} file(s) changed${blastRadiusTriggered ? " · high-risk blast-radius escalation created" : ""}`,
    verifiedTaskIds: passed ? [taskAfterRun.id] : [],
    blockedReasons: passed ? [] : [`Task '${taskAfterRun.title}' did not pass independent verification.`],
    createdAt: now,
  };

  ctx.core.emitDirectEvent("chat:meta", "chat.artifact_card", card);
  ctx.core.emitDirectEvent(`project:${project.id}:board`, "board.updated", ctx.getProjectBoardSnapshot(project.id));
  ctx.core.emitDirectEvent("global:status", "status.updated", ctx.getQuietStatusProjection());
}
