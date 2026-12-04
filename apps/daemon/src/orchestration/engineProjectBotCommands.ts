import {
  newId,
  slugify,
  type AgentRecord,
  type ProjectRecord,
  type RpcCommand,
  type TaskRecord,
  type TimelineItem,
} from "@bot-factory/shared";
import { createBotWorktree, provisionProjectWorkspace, removeBotWorktree, runGit } from "../git/worktrees";
import { loadActivePluginBlocks } from "../phase3/selfMod";
import { expectDefined } from "../utils/assertions";
import type { EngineOperations } from "./engineContext";


export function handleChatSend(ctx: EngineOperations, cmd: Extract<RpcCommand, { type: "chat.send" }>) {
    const meta = ctx.ensureMetaOrchestrator();
    const sessionId = expectDefined(meta.activeSessionId);
    const now = Date.now();
    const cleanText = ctx.scrubber.scrub(cmd.text);
    if (cmd.projectId && !ctx.db.getProject(cmd.projectId)) {
      throw new Error(`Project not found: ${cmd.projectId}`);
    }

    const userMsg: TimelineItem = {
      id: newId("msg"),
      agentId: meta.id,
      sessionId,
      seq: 0,
      kind: "message",
      role: "user",
      content: cleanText,
      createdAt: now,
    };

    return ctx.core.commitCommand(cmd.commandId, cmd.type, () => ({
      result: { messageId: userMsg.id },
      applyProjections: () => {
        ctx.db.appendMessage(userMsg);
        ctx.db.updateAgentStatus(meta.id, "working");
      },
      events: [
        { topic: "chat:meta", eventType: "chat.message", payload: userMsg },
        { topic: "global:status", eventType: "status.updated", payload: ctx.getQuietStatusProjection() },
      ],
      effects: [
        {
          effectType: "meta.chat.turn",
          payload: {
            text: cleanText,
            ...(cmd.projectId ? { projectId: cmd.projectId } : {}),
            ...(cmd.reasoningEffort ? { reasoningEffort: cmd.reasoningEffort } : {}),
            ...(cmd.autonomyLevel ? { autonomyLevel: cmd.autonomyLevel } : {}),
          },
        },
      ],
    }));
  }

export function handleProjectCreate(ctx: EngineOperations, cmd: Extract<RpcCommand, { type: "project.create" }>) {
    const baseSlug = slugify(cmd.slug ?? cmd.name);
    let slug = baseSlug;
    let suffix = 2;
    while (ctx.db.getProject(slug)) {
      slug = `${baseSlug}-${suffix++}`;
    }

    const provisioned = provisionProjectWorkspace({
      projectsDir: ctx.runtimeCfg.projectsDir,
      slug,
      name: cmd.name,
      externalRepoPath: cmd.externalRepoPath,
      seedDemoArtifacts: cmd.seedDemoArtifacts ?? true,
      worktreesDir: ctx.runtimeCfg.worktreesDir,
    });

    const projectId = newId("prj");
    const primaryEngagementId = newId("eng");
    const pmId = newId("bot");
    const pmSessionId = newId("ses");
    const pmRoute = ctx.router.resolveIntent("project_manager");
    const now = Date.now();

    const project: ProjectRecord = {
      id: projectId,
      slug,
      name: cmd.name,
      rootPath: provisioned.rootPath,
      repoPath: provisioned.repoPath,
      routingOverrides: {},
      verifyChecks: cmd.verifyChecks ?? [],
      status: "active",
      createdAt: now,
    };

    const { systemPrompt, hash } = ctx.memory.buildFrozenSystemPrompt({
      identity: `You are the Project Manager for '${cmd.name}' (${slug}). You own plans/, the Task Board, operator Steers, and Preview Annotations.`,
      toolsBrief: "Break goals into crisp tasks, translate steers/annotations into targeted fix tasks, and coordinate peer bots cleanly.",
      projectContext: `Project slug: ${slug}\nPlans dir: plans/\nArtifacts dir: artifacts/`,
      worktreePath: provisioned.repoPath,
      namespace: `project:${slug}`,
      projectRoot: provisioned.rootPath,
      modelLabel: `${pmRoute.provider}/${pmRoute.model}`,
      skillsIndex: ctx.skillRegistry.renderSkillsIndex(),
      pluginBlocks: loadActivePluginBlocks(ctx.runtimeCfg.pluginsDir),
    });

    const pmAgent: AgentRecord = {
      id: pmId,
      projectId,
      parentAgentId: ctx.metaAgentId,
      scope: "project",
      name: `${cmd.name} PM`,
      runtimeType: pmRoute.runtimeKind,
      provider: pmRoute.provider,
      model: pmRoute.model,
      status: "idle",
      worktreePath: provisioned.repoPath,
      worktreeBranch: "main",
      pid: null,
      activeSessionId: pmSessionId,
      lastSummary: `Project workspace ready at ${provisioned.rootPath}`,
      engagementId: primaryEngagementId,
      updatedAt: now,
    };

    const starterTask: TaskRecord = {
      id: newId("tsk"),
      projectId,
      parentTaskId: null,
      title: `Review initial roadmap & artifacts for ${cmd.name}`,
      specMd: "Inspect plans/roadmap.md and verify repository bootstrap.",
      status: "ready",
      priority: 2,
      assignedAgentId: null,
      sourceAnnotationId: null,
      worktreeBranch: null,
      handoffPath: null,
      retryCount: 0,
      engagementId: primaryEngagementId,
      createdAt: now,
      updatedAt: now,
    };

    return ctx.core.commitCommand(cmd.commandId, cmd.type, () => ({
      result: { project, projectManager: pmAgent, starterTask },
      applyProjections: () => {
        ctx.db.insertProject(project);
        ctx.db.upsertAgent(pmAgent);
        ctx.db.upsertProjectEngagement({
          id: primaryEngagementId,
          projectId,
          crewId: null,
          name: "Primary Team",
          role: "primary",
          leadAgentId: pmId,
          status: "active",
          worktreePrefix: null,
          allowPeerDirectComplete: false,
          createdAt: now,
          updatedAt: now,
        });
        ctx.db.createSession({
          id: pmSessionId,
          agentId: pmId,
          parentSessionId: null,
          systemPrompt,
          systemPromptHash: hash,
          generation: 1,
          tokenIn: 0,
          tokenOut: 0,
          status: "active",
          createdAt: now,
          updatedAt: now,
        });
        ctx.db.upsertTask(starterTask);
        ctx.db.addInboxNotice("info", `Project '${project.name}' provisioned (${slug})`, { projectId });
      },
      events: [
        { topic: "global:status", eventType: "project.created", payload: { project, projectManager: pmAgent } },
        {
          topic: "chat:meta",
          eventType: "chat.artifact_card",
          payload: {
            id: newId("card"),
            projectId,
            title: `Project provisioned: ${project.name}`,
            subtitle: `~/bot-factory/projects/${slug}/ · PM ready · Preview artifacts seeded`,
            artifactPath: "plans/roadmap.md",
            createdAt: now,
          },
        },
      ],
      effects: [],
    }));
  }

export function hasMultimodalCapability(ctx: EngineOperations, provider: string, model: string): boolean {
    const caps = ctx.runtimeCfg.config.providers[provider]?.models[model]?.capabilities ?? [];
    return caps.includes("multimodal") || caps.includes("vision");
  }

export function findIdlePeerForRoute(
    ctx: EngineOperations,
    projectId: string,
    intent: string,
    route: { provider: string; model: string },
  ): AgentRecord | undefined {
    const idlePeers = ctx.db.listAgents(projectId).filter((a) => a.scope === "peer" && a.status === "idle");
    const exact = idlePeers.find((a) => a.provider === route.provider && a.model === route.model);
    if (exact) return exact;
    if (intent === "vision_fix") {
      return idlePeers.find((a) => hasMultimodalCapability(ctx, a.provider, a.model));
    }
    return idlePeers[0];
  }

export function handleBotSpawn(ctx: EngineOperations, cmd: Extract<RpcCommand, { type: "bot.spawn" }>) {
    const project = ctx.db.getProject(cmd.projectId);
    if (!project) throw new Error(`Project not found: ${cmd.projectId}`);

    const existingAgents = ctx.db.listAgents(project.id);
    if (cmd.scope === "global") {
      throw new Error("duplicate_global_agent_not_allowed");
    }
    if (cmd.scope === "sidekick") {
      throw new Error("sidekick_must_use_subagent_manager");
    }
    if (cmd.scope === "project") {
      const hasDuplicatePm = cmd.engagementId
        ? existingAgents.some(
            (a) => a.scope === "project" && a.engagementId === cmd.engagementId && a.status !== "stopped",
          )
        : existingAgents.some((a) => a.scope === "project" && a.status !== "stopped");
      if (hasDuplicatePm) {
        throw new Error("duplicate_project_agent");
      }
    }

    const profile = cmd.profileId ? ctx.db.getBotProfile(cmd.profileId) : null;
    if (cmd.profileId && !profile) {
      throw new Error(`bot_profile_not_found:${cmd.profileId}`);
    }

    const existingPeers = existingAgents.filter((a) => a.scope === "peer" && a.status !== "stopped");
    if (cmd.scope === "peer" && existingPeers.length >= ctx.runtimeCfg.config.guardrails.maxConcurrentBotsPerProject) {
      throw new Error(`max_concurrent_bots_reached (${ctx.runtimeCfg.config.guardrails.maxConcurrentBotsPerProject})`);
    }

    const existingNames = new Set(existingAgents.map((a) => a.name.toLowerCase()));
    let uniqueBotName = cmd.name;
    let nameSuffix = 2;
    while (existingNames.has(uniqueBotName.toLowerCase())) {
      uniqueBotName = `${cmd.name}-${nameSuffix++}`;
    }

    const intent = cmd.scope === "verifier" ? "verifier_default" : cmd.scope === "project" ? "project_manager" : "coding_parallel";
    const resolvedProvider = cmd.provider ?? profile?.defaultProvider ?? undefined;
    const resolvedModel = cmd.model ?? profile?.defaultModel ?? undefined;
    const route =
      resolvedProvider && resolvedModel
        ? ctx.router.resolveTarget({ provider: resolvedProvider, model: resolvedModel })
        : ctx.router.resolveIntent(intent, { projectOverrides: project.routingOverrides });

    const agentId = newId("bot");
    const sessionId = newId("ses");
    const now = Date.now();

    let worktreePath = project.repoPath;
    let worktreeBranch: string | null = "main";
    let createdWorktreePath: string | null = null;
    if (cmd.scope === "peer") {
      const wt = createBotWorktree({
        projectRoot: project.rootPath,
        repoPath: project.repoPath,
        agentId,
        taskId: cmd.taskId ?? newId("wk"),
        worktreesDir: ctx.runtimeCfg.worktreesDir,
      });
      worktreePath = wt.worktreePath;
      worktreeBranch = wt.branch;
      createdWorktreePath = wt.worktreePath;
    }

    let pm: AgentRecord | undefined;
    if (cmd.engagementId) {
      pm = existingAgents.find(
        (a) =>
          a.scope === "project" &&
          a.engagementId === cmd.engagementId &&
          a.status !== "stopped" &&
          a.status !== "paused",
      );
      if (!pm && cmd.scope !== "project") {
        throw new Error(`engagement_pm_unavailable:${cmd.engagementId}`);
      }
    } else {
      pm =
        existingAgents.find((a) => a.scope === "project" && a.status !== "stopped" && a.status !== "paused") ??
        existingAgents.find((a) => a.scope === "project" && a.status !== "stopped") ??
        existingAgents.find((a) => a.scope === "project");
    }
    let parentAgentId: string | null = pm?.id ?? null;
    if (cmd.scope === "project") {
      parentAgentId = ctx.metaAgentId;
    }

    const effectiveEngagementId = cmd.engagementId ?? (cmd.scope !== "project" ? pm?.engagementId : undefined) ?? null;

    const { systemPrompt, hash } = ctx.buildAgentSystemPrompt({
      scope: cmd.scope,
      name: uniqueBotName,
      projectId: project.id,
      worktreePath,
      provider: route.provider,
      model: route.model,
      profileId: profile?.id ?? null,
      engagementId: effectiveEngagementId,
    });

    const effectiveAutonomy = cmd.autonomyLevel ?? profile?.autonomyLevel;
    const effectiveReasoning = cmd.reasoningEffort ?? profile?.reasoningEffort;
    if (effectiveAutonomy || effectiveReasoning) {
      ctx.agentTurnPrefs.set(agentId, {
        autonomyLevel: effectiveAutonomy,
        reasoningEffort: effectiveReasoning,
      });
    }

    const bot: AgentRecord = {
      id: agentId,
      projectId: project.id,
      parentAgentId,
      scope: cmd.scope,
      name: uniqueBotName,
      runtimeType: route.runtimeKind,
      provider: route.provider,
      model: route.model,
      status: "idle",
      worktreePath,
      worktreeBranch,
      pid: null,
      activeSessionId: sessionId,
      lastSummary: `Worktree ready (${worktreeBranch})`,
      ...(effectiveAutonomy ? { autonomyLevel: effectiveAutonomy } : {}),
      ...(effectiveReasoning ? { reasoningEffort: effectiveReasoning } : {}),
      ...(profile
        ? {
            profileId: profile.id,
            providerInstanceId: profile.providerInstanceId ?? null,
            harness: profile.harness ?? null,
            sealOrder: profile.sealOrder,
            sealSvgPath: profile.sealSvgPath ?? null,
          }
        : {}),
      ...(effectiveEngagementId ? { engagementId: effectiveEngagementId } : {}),
      updatedAt: now,
    };

    try {
      return ctx.core.commitCommand(cmd.commandId, cmd.type, () => ({
        result: { agent: bot },
        applyProjections: () => {
          ctx.db.upsertAgent(bot);
          ctx.db.createSession({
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
          });
        },
        events: [
          { topic: "global:status", eventType: "agent.spawned", payload: bot },
          { topic: `project:${project.id}:board`, eventType: "agent.spawned", payload: bot },
        ],
        effects: [],
      }));
    } catch (err) {
      if (createdWorktreePath) {
        void removeBotWorktree(project.repoPath, createdWorktreePath)
          .then(async () => {
            if (worktreeBranch && worktreeBranch !== "main" && worktreeBranch !== "master") {
              await runGit(["branch", "-D", worktreeBranch], project.repoPath, { allowFail: true });
            }
          })
          .catch(() => {
            // Best-effort orphan worktree/branch cleanup
          });
      }
      throw err;
    }
  }

export function handleBotControl(ctx: EngineOperations, commandId: string, agentId: string, mode: "pause" | "hard_stop") {
    const agent = ctx.db.getAgent(agentId);
    if (!agent) throw new Error(`Agent not found: ${agentId}`);
    const nextStatus = mode === "pause" ? "paused" : "stopped";

    return ctx.core.commitCommand(commandId, mode === "pause" ? "bot.pause" : "bot.stop", () => ({
      result: { agentId, status: nextStatus },
      applyProjections: () => {
        ctx.db.updateAgentStatus(agentId, nextStatus, {
          pid: mode === "hard_stop" ? null : undefined,
          lastSummary: mode === "pause" ? "Paused by operator" : "Hard-stopped by operator",
        });
      },
      events: [
        { topic: `bot:${agentId}:timeline`, eventType: "agent.status", payload: { agentId, status: nextStatus } },
        { topic: "global:status", eventType: "status.updated", payload: ctx.getQuietStatusProjection() },
      ],
      effects: [{ effectType: "bot.abort", payload: { agentId, mode } }],
    }));
  }
