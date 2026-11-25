import {
  newId,
  type AgentRecord,
  type AnnotationRecord,
  type ArtifactEntry,
  type AutonomyLevel,
  type DebateMessageRecord,
  type DebateRecord,
  type HubConfig,
  type PermissionRequestRecord,
  type ProjectRecord,
  type QuietStatusProjection,
  type ReasoningEffort,
  type RpcCommand,
  type SelfModProposalRecord,
  type SubscriptionTopic,
  type TaskRecord,
  type TeamGoalRecord,
  type TimelineItem,
  type VerificationReportRecord,
} from "@bot-factory/shared";
import type { LoadedRuntimeConfig, SecretScrubber } from "../config";
import type { CommandCore } from "../core/commandCore";
import type { StateDatabase } from "../db/database";
import type { LocalSuperHermesMemory } from "../memory/memoryEngine";
import { loadActivePluginBlocks, SelfModManager } from "../phase3/selfMod";
import { IndependentVerifier } from "../phase3/verifier";
import type { AcpSubprocessRuntime, PendingAcpPermissionRecord } from "../runtimes/acpSubprocessRuntime";
import type { CliStreamRuntime } from "../runtimes/cliStreamRuntime";
import type { NativeHttpRuntime } from "../runtimes/nativeHttpRuntime";
import type { ModelRouter } from "../runtimes/router";
import type { AgentRuntime, RuntimeSessionHandle } from "../runtimes/types";
import { AutonomyLoop } from "./autonomyLoop";
import type { EngineOperations } from "./engineContext";
import {
  executePeerTask as executePeerTaskImpl,
  runAgentTurn as runAgentTurnImpl,
} from "./engineTurnExecution";
import { registerOutboxHandlers as registerOutboxHandlersImpl } from "./engineOutbox";
import {
  handleChatSend as handleChatSendImpl,
  handleProjectCreate as handleProjectCreateImpl,
  findIdlePeerForRoute as findIdlePeerForRouteImpl,
  handleBotSpawn as handleBotSpawnImpl,
  handleBotControl as handleBotControlImpl,
} from "./engineProjectBotCommands";
import {
  handleSteerSubmit as handleSteerSubmitImpl,
  handleTaskCreate as handleTaskCreateImpl,
  handleTaskDispatch as handleTaskDispatchImpl,
  handleResolveUnknownAdmission as handleResolveUnknownAdmissionImpl,
} from "./engineTaskSteerCommands";
import {
  handleAnnotationCreate as handleAnnotationCreateImpl,
  handleAnnotationResolve as handleAnnotationResolveImpl,
} from "./engineAnnotationCommands";
import { handleMcpToolCall as handleMcpToolCallImpl } from "./engineMcpTools";
import {
  handleTaskVerify as handleTaskVerifyImpl,
  executeTaskVerification as executeTaskVerificationImpl,
  handleDebateOpen as handleDebateOpenImpl,
  handleDebatePost as handleDebatePostImpl,
  executeDebatePmEscalation as executeDebatePmEscalationImpl,
  handleDebateResolve as handleDebateResolveImpl,
} from "./engineVerificationDebate";
import {
  handleSelfModPropose as handleSelfModProposeImpl,
  handleSelfModVerify as handleSelfModVerifyImpl,
  executeSelfModVerification as executeSelfModVerificationImpl,
  reloadLiveConfigFromDisk as reloadLiveConfigFromDiskImpl,
  handleSelfModPromote as handleSelfModPromoteImpl,
  handleSelfModRollback as handleSelfModRollbackImpl,
} from "./engineSelfModCommands";
import {
  handlePermissionRespond as handlePermissionRespondImpl,
  handleBotResume as handleBotResumeImpl,
  handleBotUpdateModel as handleBotUpdateModelImpl,
  handleBotMessage as handleBotMessageImpl,
} from "./engineBotRuntimeCommands";
import {
  handleConfigUpdate as handleConfigUpdateImpl,
  handleRoutingSetOverride as handleRoutingSetOverrideImpl,
  handleMemoryL1Get as handleMemoryL1GetImpl,
  handleMemoryL1Update as handleMemoryL1UpdateImpl,
} from "./engineConfigMemoryCommands";
import {
  cleanupUnusedWorktreeOnHardStop as cleanupUnusedWorktreeOnHardStopImpl,
  handleCheckpointList as handleCheckpointListImpl,
  handleCheckpointRollback as handleCheckpointRollbackImpl,
  executeCheckpointRollback as executeCheckpointRollbackImpl,
  handleTaskMerge as handleTaskMergeImpl,
  executeTaskMerge as executeTaskMergeImpl,
  handleProjectArchive as handleProjectArchiveImpl,
  handleInboxDismiss as handleInboxDismissImpl,
} from "./engineGitOperations";
import {
  buildConciseProjectSummary as buildConciseProjectSummaryImpl,
  getScrubbedConfigSnapshot as getScrubbedConfigSnapshotImpl,
  getQuietStatusProjection as getQuietStatusProjectionImpl,
  getGlobalSnapshot as getGlobalSnapshotImpl,
  getMetaChatSnapshot as getMetaChatSnapshotImpl,
  getProjectBoardSnapshot as getProjectBoardSnapshotImpl,
  getProjectPreviewsSnapshot as getProjectPreviewsSnapshotImpl,
  getProjectDebatesSnapshot as getProjectDebatesSnapshotImpl,
  getSelfModSnapshot as getSelfModSnapshotImpl,
  getBotTimelineSnapshot as getBotTimelineSnapshotImpl,
} from "./engineProjections";
import { SubagentManager } from "./subagentManager";

export class OrchestrationEngine {
  public readonly metaAgentId = "agent_meta_orchestrator";
  private readonly sessionHandles = new Map<string, RuntimeSessionHandle>();
  private readonly mcpTokens = new Map<string, { projectId: string; agentId: string; sessionId: string }>();
  private readonly agentTurnPrefs = new Map<string, { reasoningEffort?: ReasoningEffort; autonomyLevel?: AutonomyLevel }>();
  private readonly agentControlGen = new Map<string, number>();
  private readonly activeAgentTurns = new Map<string, number>();
  private readonly verifier: IndependentVerifier;
  private readonly selfMod: SelfModManager;
  private readonly subagentManager: SubagentManager;
  private readonly autonomyLoop: AutonomyLoop;
  private readonly ops: EngineOperations;
  private boundPort: number | null = null;

  constructor(
    private readonly runtimeCfg: LoadedRuntimeConfig,
    private readonly db: StateDatabase,
    private readonly core: CommandCore,
    private readonly memory: LocalSuperHermesMemory,
    private readonly router: ModelRouter,
    private readonly nativeRuntime: NativeHttpRuntime,
    private readonly acpRuntime: AcpSubprocessRuntime,
    private readonly scrubber: SecretScrubber,
    private readonly cliRuntime?: CliStreamRuntime,
  ) {
    this.verifier = new IndependentVerifier(runtimeCfg, db, router, nativeRuntime, acpRuntime, scrubber, cliRuntime);
    this.selfMod = new SelfModManager(runtimeCfg, scrubber);
    this.subagentManager = new SubagentManager(runtimeCfg, db, core, memory, router, scrubber, {
      getQuietStatusProjection: () => this.getQuietStatusProjection(),
      getProjectBoardSnapshot: (projectId) => this.getProjectBoardSnapshot(projectId),
      runAgentTurn: (agentId, userText, opts) => this.runAgentTurn(agentId, userText, opts),
      abortAndCloseAgentSession: (agent, mode) => this.abortAndCloseAgentSession(agent, mode),
      revokeMcpTokensForAgent: (agentId) => this.revokeMcpTokensForAgent(agentId),
    });
    this.autonomyLoop = new AutonomyLoop(db, core, scrubber, {
      getConfig: () => this.runtimeCfg.config,
      getQuietStatusProjection: () => this.getQuietStatusProjection(),
      getProjectBoardSnapshot: (projectId) => this.getProjectBoardSnapshot(projectId),
      spawnPeerBot: ({ projectId, name, taskId, autonomyLevel, reasoningEffort }) =>
        (
          this.handleBotSpawn({
            commandId: newId("cmd"),
            type: "bot.spawn",
            projectId,
            name,
            scope: "peer",
            taskId,
            autonomyLevel,
            reasoningEffort,
          }) as { agent: AgentRecord }
        ).agent,
      dispatchTask: ({ projectId, taskId, agentId, autonomous }) => {
        this.handleTaskDispatch({
          commandId: newId("cmd"),
          type: "task.dispatch",
          projectId,
          taskId,
          agentId,
          autonomous,
        });
      },
      runAgentTurn: (agentId, userText, opts) => this.runAgentTurn(agentId, userText, opts),
      onGoalReportFallback: async ({ project, goal, status, summary, verifiedTaskIds, blockedReasons }) => {
        const pm = this.db.listAgents(project.id).find((a) => a.scope === "project");
        if (!pm) return;
        this.autonomyLoop.markGoalReported(project.id, status, goal.goalId);
        const reportPayload = {
          projectId: project.id,
          projectName: project.name,
          pmAgentId: pm.id,
          goalId: goal.goalId,
          status,
          summary,
          verifiedTaskIds,
          blockedReasons,
          reportedAt: Date.now(),
        };
        this.core.commitCommand(newId("cmd"), "pm.report_to_manager_auto", () => ({
          result: { ok: true, ...reportPayload },
          applyProjections: () => {
            this.db.addInboxNotice(
              status === "blocked" ? "action" : "info",
              `${project.name} Team Lead reported '${status}': ${summary.slice(0, 120)}`,
              { projectId: project.id, agentId: pm.id },
            );
          },
          events: [
            { topic: `project:${project.id}:board`, eventType: "goal.reported", payload: reportPayload },
            { topic: `project:${project.id}:board`, eventType: "board.updated", payload: this.getProjectBoardSnapshot(project.id) },
            { topic: "global:status", eventType: "status.updated", payload: this.getQuietStatusProjection() },
          ],
          effects: [{ effectType: "meta.team_report", payload: reportPayload }],
        }));
      },
    });
    this.ops = {
      runtimeCfg: this.runtimeCfg,
      db: this.db,
      core: this.core,
      memory: this.memory,
      router: this.router,
      nativeRuntime: this.nativeRuntime,
      acpRuntime: this.acpRuntime,
      cliRuntime: this.cliRuntime,
      scrubber: this.scrubber,
      verifier: this.verifier,
      selfMod: this.selfMod,
      subagentManager: this.subagentManager,
      autonomyLoop: this.autonomyLoop,
      metaAgentId: this.metaAgentId,
      sessionHandles: this.sessionHandles,
      agentTurnPrefs: this.agentTurnPrefs,
      agentControlGen: this.agentControlGen,
      getBoundPort: () => this.boundPort,
      getDaemonUrl: () => this.getDaemonUrl(),
      mintMcpToken: (projectId, agentId, sessionId) => this.mintMcpToken(projectId, agentId, sessionId),
      revokeMcpTokensForAgent: (agentId) => this.revokeMcpTokensForAgent(agentId),
      getRuntime: (kind) => this.getRuntime(kind),
      toPermissionRequestRecord: (req) => this.toPermissionRequestRecord(req),
      bumpActiveAgentTurns: (agentId, delta) => this.bumpActiveAgentTurns(agentId, delta),
      evictAgentControlStateIfInactive: (agentId) => this.evictAgentControlStateIfInactive(agentId),
      abortAndCloseAgentSession: (agent, mode) => this.abortAndCloseAgentSession(agent, mode),
      ensureMetaOrchestrator: () => this.ensureMetaOrchestrator(),
      buildAgentSystemPrompt: (agent) => this.buildAgentSystemPrompt(agent),
      buildConciseProjectSummary: (projectId) => this.buildConciseProjectSummary(projectId),
      getScrubbedConfigSnapshot: () => this.getScrubbedConfigSnapshot(),
      getQuietStatusProjection: () => this.getQuietStatusProjection(),
      getProjectBoardSnapshot: (projectId) => this.getProjectBoardSnapshot(projectId),
      executeCommand: (cmd) => this.executeCommand(cmd),
      runAgentTurn: (agentId, userText, opts) => this.runAgentTurn(agentId, userText, opts),
      recordTurnFailure: (params) => this.recordTurnFailure(params),
      cleanupUnusedWorktreeOnHardStop: (agentId) => this.cleanupUnusedWorktreeOnHardStop(agentId),
      executePeerTask: (projectId, taskId, agentId) => this.executePeerTask(projectId, taskId, agentId),
      executeTaskVerification: (projectId, taskId, checks) => this.executeTaskVerification(projectId, taskId, checks),
      executeDebatePmEscalation: (projectId, debateId) => this.executeDebatePmEscalation(projectId, debateId),
      executeSelfModVerification: (proposalId) => this.executeSelfModVerification(proposalId),
      executeCheckpointRollback: (projectId, agentId, currentCwd, checkpointId) =>
        this.executeCheckpointRollback(projectId, agentId, currentCwd, checkpointId),
      executeTaskMerge: (params) => this.executeTaskMerge(params),
      handleBotSpawn: (cmd) => this.handleBotSpawn(cmd),
      handleDebatePost: (cmd) => this.handleDebatePost(cmd),
      findIdlePeerForRoute: (projectId, intent, route) => this.findIdlePeerForRoute(projectId, intent, route),
      reloadConfig: (newConfig) => this.reloadConfig(newConfig),
      reloadLiveConfigFromDisk: () => this.reloadLiveConfigFromDisk(),
    };
    this.acpRuntime.setOnSessionExit?.((sessionId) => {
      this.handleAcpSessionExit(sessionId);
    });
    this.acpRuntime.setOnPermissionRequest?.((req) => {
      this.handleAcpPermissionRequested(req);
    });
    this.ensureMetaOrchestrator();
    this.registerOutboxHandlers();
  }

  public getAutonomyLoop(): AutonomyLoop {
    return this.autonomyLoop;
  }

  public getSubagentManager(): SubagentManager {
    return this.subagentManager;
  }

  private bumpActiveAgentTurns(agentId: string, delta: number): void {
    const next = Math.max(0, (this.activeAgentTurns.get(agentId) ?? 0) + delta);
    if (next === 0) this.activeAgentTurns.delete(agentId);
    else this.activeAgentTurns.set(agentId, next);
  }

  private evictAgentControlStateIfInactive(agentId: string): void {
    if ((this.activeAgentTurns.get(agentId) ?? 0) > 0) return;
    const agent = this.db.getAgent(agentId);
    if (agent?.status === "working") return;
    this.agentControlGen.delete(agentId);
    this.agentTurnPrefs.delete(agentId);
  }

  private async abortAndCloseAgentSession(agent: AgentRecord, mode: "pause" | "hard_stop"): Promise<void> {
    this.agentControlGen.set(agent.id, (this.agentControlGen.get(agent.id) ?? 0) + 1);
    this.revokeMcpTokensForAgent(agent.id);
    try {
      const handle = this.sessionHandles.get(agent.activeSessionId ?? "");
      if (!handle) return;
      const runtime = this.getRuntime(handle.runtimeKind);
      try {
        await runtime.abort(handle, mode);
      } catch {
        // Best-effort runtime abort
      }
      if (mode === "hard_stop") {
        this.sessionHandles.delete(handle.sessionId);
        try {
          await runtime.closeSession(handle);
        } catch {
          // Best-effort close
        }
      }
    } finally {
      if (mode === "hard_stop") {
        this.evictAgentControlStateIfInactive(agent.id);
      }
    }
  }

  public reloadSecrets(): void {
    this.scrubber.updateSecrets(this.runtimeCfg.secrets);
    this.nativeRuntime.updateSecrets(this.runtimeCfg.secrets);
    this.cliRuntime?.updateSecrets(this.runtimeCfg.secrets);
  }

  public reloadConfig(newConfig: HubConfig): void {
    this.runtimeCfg.config = newConfig;
    this.router.setConfig(newConfig);
    this.nativeRuntime.setConfig(newConfig);
    this.acpRuntime.setConfig(newConfig);
    this.cliRuntime?.setConfig(newConfig);
    this.memory.setConfig(newConfig);
    this.reloadSecrets();
  }

  public setBoundPort(port: number): void {
    this.boundPort = port;
  }

  public getDaemonUrl(): string {
    const port = this.boundPort ?? this.runtimeCfg.config.hub.port;
    return `http://${this.runtimeCfg.config.hub.host}:${port}`;
  }

  public mintMcpToken(projectId: string, agentId: string, sessionId: string): string {
    const token = `bfmcp_${crypto.randomUUID().replace(/-/g, "")}`;
    this.mcpTokens.set(token, { projectId, agentId, sessionId });
    return token;
  }

  public resolveMcpToken(token: string): { projectId: string; agentId: string; sessionId: string } | null {
    if (!token) return null;
    return this.mcpTokens.get(token) ?? null;
  }

  public revokeMcpTokensForAgent(agentId: string): void {
    for (const [token, info] of this.mcpTokens.entries()) {
      if (info.agentId === agentId) {
        this.mcpTokens.delete(token);
      }
    }
  }

  private handleAcpSessionExit(sessionId: string): void {
    const handle = this.sessionHandles.get(sessionId);
    this.sessionHandles.delete(sessionId);
    for (const [token, info] of this.mcpTokens.entries()) {
      if (info.sessionId === sessionId) {
        this.mcpTokens.delete(token);
      }
    }
    if (handle) {
      const agent = this.db.getAgent(handle.agentId);
      if (agent && agent.activeSessionId === sessionId && agent.pid !== null && agent.status === "idle") {
        this.db.runAtomicWrite(() => {
          const latest = this.db.getAgent(handle.agentId);
          if (latest && latest.activeSessionId === sessionId && latest.pid !== null && latest.status === "idle") {
            this.db.updateAgentStatus(handle.agentId, "idle", { pid: null });
          }
        });
      }
    }
  }

  public shutdownSync(): void {
    this.acpRuntime.shutdownAllSync();
    this.nativeRuntime.shutdownAllSync();
    this.cliRuntime?.shutdownAllSync();
    this.sessionHandles.clear();
    this.mcpTokens.clear();
  }

  public async shutdown(): Promise<void> {
    await Promise.all([
      this.acpRuntime.shutdownAll(),
      this.nativeRuntime.shutdownAll(),
      this.cliRuntime ? this.cliRuntime.shutdownAll() : Promise.resolve(),
    ]);
    this.sessionHandles.clear();
    this.mcpTokens.clear();
  }

  private getMetaPromptSpec(): { identity: string; toolsBrief: string } {
    return {
      identity:
        "You are the Bot-Factory Meta-Orchestrator (Main Managing Agent). You keep the human's main Chat-Tab calm, concise, and strategic while directly managing projects, runtime configuration, bots, task boards, and Team Lead delegations.",
      toolsBrief: [
        "Direct management tools available to you:",
        "- Projects: `bf_projects_list`, `bf_project_create` (provision projects under ~/bot-factory/projects/<slug>/ with optional externalRepoPath & verifyChecks).",
        "- Config & Routing: `bf_config_get` (inspect scrubbed providers, models, routing defaults, hub host/port, memory & guardrails), `bf_config_update` (hot-reload config patches and per-project routing overrides).",
        "- Bots: `bf_bot_spawn` (spawn project, peer, sidekick, or verifier bots), `bf_bot_update_model` (switch a bot's provider & model), `bf_bot_message` (send a direct orchestrator message to any project bot).",
        "- Tasks & Teams: `bf_task_list` (inspect project tasks, assignees & DAG dependencies), `bf_task_create`, `bf_task_update` (status/spec/priority/assignee), `bf_task_dispatch` (dispatch ready tasks), `bf_team_delegate` (delegate high-level goals to the Team Lead), `bf_team_status` (inspect teams, tasks, goals, verifications, and open debates).",
        "- Memory: `bf_memory_search`, `bf_memory_remember`, `bf_memory_update_l1`, `bf_memory_forget`.",
        "Use these tools directly when asked rather than claiming you cannot inspect or update config, bots, or tasks.",
      ].join("\n"),
    };
  }

  private buildAgentSystemPrompt(agent: Pick<AgentRecord, "scope" | "name" | "projectId" | "worktreePath" | "provider" | "model">): {
    systemPrompt: string;
    hash: string;
  } {
    const pluginBlocks = loadActivePluginBlocks(this.runtimeCfg.pluginsDir);
    const modelLabel = `${agent.provider}/${agent.model}`;
    if (agent.scope === "global") {
      const metaSpec = this.getMetaPromptSpec();
      return this.memory.buildFrozenSystemPrompt({
        identity: metaSpec.identity,
        toolsBrief: metaSpec.toolsBrief,
        namespace: "global",
        modelLabel,
        pluginBlocks,
      });
    }

    const project = agent.projectId ? this.db.getProject(agent.projectId) : null;
    const slug = project?.slug ?? "unknown";
    const projectName = project?.name ?? slug;
    if (agent.scope === "project") {
      return this.memory.buildFrozenSystemPrompt({
        identity: `You are the Project Manager for '${projectName}' (${slug}). You own plans/, the Task Board, operator Steers, and Preview Annotations.`,
        toolsBrief: "Break goals into crisp tasks, translate steers/annotations into targeted fix tasks, and coordinate peer bots cleanly.",
        projectContext: `Project slug: ${slug}\nPlans dir: plans/\nArtifacts dir: artifacts/`,
        worktreePath: agent.worktreePath ?? project?.repoPath,
        namespace: `project:${slug}`,
        projectRoot: project?.rootPath,
        modelLabel,
        pluginBlocks,
      });
    }

    return this.memory.buildFrozenSystemPrompt({
      identity: `You are autonomous ${agent.scope} bot '${agent.name}' working on project '${projectName}'.`,
      toolsBrief: "Work cleanly inside your isolated Git worktree, produce concise handoffs, and avoid unrelated changes.",
      projectContext: `Project: ${projectName} (${slug})`,
      worktreePath: agent.worktreePath,
      namespace: `project:${slug}`,
      projectRoot: project?.rootPath,
      modelLabel,
      pluginBlocks,
    });
  }

  private ensureMetaOrchestrator(): AgentRecord {
    const existing = this.db.getAgent(this.metaAgentId);
    if (existing) {
      if (existing.activeSessionId) {
        const sess = this.db.getSession(existing.activeSessionId);
        if (sess && !sess.systemPrompt.includes("bf_config_get")) {
          const metaSpec = this.getMetaPromptSpec();
          const rebuilt = this.memory.buildFrozenSystemPrompt({
            identity: metaSpec.identity,
            toolsBrief: metaSpec.toolsBrief,
            namespace: "global",
            modelLabel: `${existing.provider}/${existing.model}`,
            pluginBlocks: loadActivePluginBlocks(this.runtimeCfg.pluginsDir),
          });
          this.db.runAtomicWrite(() => {
            this.db.updateSessionSystemPrompt(sess.id, rebuilt.systemPrompt, rebuilt.hash);
          });
        }
      }
      return existing;
    }

    const route = this.router.resolveIntent("meta_orchestrator");
    const now = Date.now();
    const sessionId = newId("ses");
    const metaSpec = this.getMetaPromptSpec();
    const { systemPrompt, hash } = this.memory.buildFrozenSystemPrompt({
      identity: metaSpec.identity,
      toolsBrief: metaSpec.toolsBrief,
      namespace: "global",
      modelLabel: `${route.provider}/${route.model}`,
      pluginBlocks: loadActivePluginBlocks(this.runtimeCfg.pluginsDir),
    });

    const meta: AgentRecord = {
      id: this.metaAgentId,
      projectId: null,
      parentAgentId: null,
      scope: "global",
      name: "Meta-Orchestrator",
      runtimeType: route.runtimeKind,
      provider: route.provider,
      model: route.model,
      status: "idle",
      worktreePath: this.runtimeCfg.rootDir,
      worktreeBranch: null,
      pid: null,
      activeSessionId: sessionId,
      lastSummary: "Ready on local hub (127.0.0.1).",
      updatedAt: now,
    };

    this.db.runAtomicWrite(() => {
      this.db.upsertAgent(meta);
      this.db.createSession({
        id: sessionId,
        agentId: meta.id,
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
    });

    return meta;
  }

  private getRuntime(kind: AgentRecord["runtimeType"]): AgentRuntime {
    if (kind === "acp_stdio") return this.acpRuntime;
    if (kind === "cli_stream") {
      if (!this.cliRuntime) {
        throw new Error("cli_stream_runtime_unavailable");
      }
      return this.cliRuntime;
    }
    return this.nativeRuntime;
  }

  private toPermissionRequestRecord(req: PendingAcpPermissionRecord): PermissionRequestRecord {
    const agent = this.db.getAgent(req.agentId);
    return {
      id: req.permissionId,
      agentId: req.agentId,
      sessionId: req.sessionId,
      projectId: agent?.projectId ?? null,
      agentName: agent?.name,
      title: req.title,
      commandOrPath: req.commandOrPath,
      reason: req.reason,
      status: "pending",
      decision: null,
      createdAt: req.createdAt,
      expiresAt: req.expiresAt,
    };
  }

  private handleAcpPermissionRequested(req: PendingAcpPermissionRecord): void {
    const record = this.toPermissionRequestRecord(req);
    this.db.runAtomicWrite(() => {
      const agent = this.db.getAgent(req.agentId);
      if (agent && agent.status !== "paused" && agent.status !== "stopped") {
        this.db.updateAgentStatus(agent.id, "requires_action", {
          lastSummary: `Awaiting permission: ${record.title.slice(0, 60)}`,
        });
      }
      this.db.addInboxNotice(
        "action",
        `Permission requested (${record.agentName ?? record.agentId}): ${record.title} — ${record.commandOrPath}`.slice(0, 200),
        { projectId: record.projectId ?? undefined, agentId: record.agentId },
      );
    });
    this.core.emitDirectEvent(`bot:${req.agentId}:timeline`, "permission.requested", record);
    this.core.emitDirectEvent("global:status", "permission.requested", record);
    this.core.emitDirectEvent("global:status", "status.updated", this.getQuietStatusProjection());
  }

  private recordTurnFailure(params: {
    agentId: string;
    projectId?: string;
    emitTopic: SubscriptionTopic;
    eventType: "chat.message" | "timeline.item";
    itemKind: "message" | "status";
    title: string;
    error: string;
    noticeLevel: "warn" | "action";
    noticePrefix: string;
  }): void {
    const cleanErr = this.scrubber.scrub(params.error);
    const agent = this.db.getAgent(params.agentId);
    if (!agent || agent.status === "paused" || agent.status === "stopped") return;

    const item: TimelineItem = {
      id: newId("msg"),
      agentId: agent.id,
      sessionId: agent.activeSessionId ?? newId("ses"),
      seq: 0,
      kind: params.itemKind,
      role: "system",
      title: params.title,
      content: `Error: ${cleanErr}`,
      createdAt: Date.now(),
    };

    this.db.runAtomicWrite(() => {
      if (agent.activeSessionId) {
        this.db.appendMessage(item);
      }
      this.db.addInboxNotice(params.noticeLevel, `${params.noticePrefix}: ${cleanErr.slice(0, 120)}`, {
        projectId: params.projectId,
        agentId: agent.id,
      });
    });

    this.core.emitDirectEvent(params.emitTopic, params.eventType, item);
    this.core.emitDirectEvent("global:status", "status.updated", this.getQuietStatusProjection());
  }

  private registerOutboxHandlers(): void {
    registerOutboxHandlersImpl(this.ops);
  }

  public executeCommand(cmd: RpcCommand): unknown {
    // Receipt short-circuit BEFORE any pre-commit I/O (T3 idempotency invariant)
    const existingReceipt = this.db.getCommandReceipt(cmd.commandId);
    if (existingReceipt !== null) {
      return existingReceipt;
    }

    switch (cmd.type) {
      case "chat.send":
        return this.handleChatSend(cmd);
      case "project.create":
        return this.handleProjectCreate(cmd);
      case "project.archive":
        return this.handleProjectArchive(cmd);
      case "bot.spawn":
        return this.handleBotSpawn(cmd);
      case "bot.pause":
        return this.handleBotControl(cmd.commandId, cmd.agentId, "pause");
      case "bot.stop":
        return this.handleBotControl(cmd.commandId, cmd.agentId, "hard_stop");
      case "bot.resume":
        return this.handleBotResume(cmd);
      case "bot.update_model":
        return this.handleBotUpdateModel(cmd);
      case "bot.message":
        return this.handleBotMessage(cmd);
      case "permission.respond":
        return this.handlePermissionRespond(cmd);
      case "steer.submit":
        return this.handleSteerSubmit(cmd);
      case "task.create":
        return this.handleTaskCreate(cmd);
      case "task.dispatch":
        return this.handleTaskDispatch(cmd);
      case "task.verify":
        return this.handleTaskVerify(cmd);
      case "task.merge":
        return this.handleTaskMerge(cmd);
      case "annotation.create":
        return this.handleAnnotationCreate(cmd);
      case "annotation.resolve":
        return this.handleAnnotationResolve(cmd);
      case "session.resolve_unknown":
        return this.handleResolveUnknownAdmission(cmd);
      case "debate.open":
        return this.handleDebateOpen(cmd);
      case "debate.post":
        return this.handleDebatePost(cmd);
      case "debate.resolve":
        return this.handleDebateResolve(cmd);
      case "selfmod.propose":
        return this.handleSelfModPropose(cmd);
      case "selfmod.verify":
        return this.handleSelfModVerify(cmd);
      case "selfmod.promote":
        return this.handleSelfModPromote(cmd);
      case "selfmod.rollback":
        return this.handleSelfModRollback(cmd);
      case "config.update":
        return this.handleConfigUpdate(cmd);
      case "routing.set_override":
        return this.handleRoutingSetOverride(cmd);
      case "memory.l1.get":
        return this.handleMemoryL1Get(cmd);
      case "memory.l1.update":
        return this.handleMemoryL1Update(cmd);
      case "checkpoint.list":
        return this.handleCheckpointList(cmd);
      case "checkpoint.rollback":
        return this.handleCheckpointRollback(cmd);
      case "inbox.dismiss":
        return this.handleInboxDismiss(cmd);
      default: {
        const _exhaustive: never = cmd;
        throw new Error(`unsupported_command:${String((_exhaustive as { type?: unknown })?.type ?? "unknown")}`);
      }
    }
  }

  private handleChatSend(cmd: Extract<RpcCommand, { type: "chat.send" }>) {
    return handleChatSendImpl(this.ops, cmd);
  }

  private handleProjectCreate(cmd: Extract<RpcCommand, { type: "project.create" }>) {
    return handleProjectCreateImpl(this.ops, cmd);
  }

  private findIdlePeerForRoute(
    projectId: string,
    intent: string,
    route: { provider: string; model: string },
  ): AgentRecord | undefined {
    return findIdlePeerForRouteImpl(this.ops, projectId, intent, route);
  }

  private handleBotSpawn(cmd: Extract<RpcCommand, { type: "bot.spawn" }>) {
    return handleBotSpawnImpl(this.ops, cmd);
  }

  private handleBotControl(commandId: string, agentId: string, mode: "pause" | "hard_stop") {
    return handleBotControlImpl(this.ops, commandId, agentId, mode);
  }

  private handleSteerSubmit(cmd: Extract<RpcCommand, { type: "steer.submit" }>) {
    return handleSteerSubmitImpl(this.ops, cmd);
  }

  private handleTaskCreate(cmd: Extract<RpcCommand, { type: "task.create" }>) {
    return handleTaskCreateImpl(this.ops, cmd);
  }

  private handleTaskDispatch(cmd: Extract<RpcCommand, { type: "task.dispatch" }>) {
    return handleTaskDispatchImpl(this.ops, cmd);
  }

  private handleAnnotationCreate(cmd: Extract<RpcCommand, { type: "annotation.create" }>) {
    return handleAnnotationCreateImpl(this.ops, cmd);
  }

  private handleAnnotationResolve(cmd: Extract<RpcCommand, { type: "annotation.resolve" }>) {
    return handleAnnotationResolveImpl(this.ops, cmd);
  }

  private handleResolveUnknownAdmission(cmd: Extract<RpcCommand, { type: "session.resolve_unknown" }>) {
    return handleResolveUnknownAdmissionImpl(this.ops, cmd);
  }

  private async cleanupUnusedWorktreeOnHardStop(agentId: string): Promise<void> {
    return cleanupUnusedWorktreeOnHardStopImpl(this.ops, agentId);
  }

  private async executePeerTask(projectId: string, taskId: string, agentId: string): Promise<void> {
    return executePeerTaskImpl(this.ops, projectId, taskId, agentId);
  }

  private async runAgentTurn(
    agentId: string,
    userText: string,
    opts: {
      emitTopic: SubscriptionTopic;
      namespace: string;
      imageDataUrl?: string | null;
      projectId?: string;
      reasoningEffort?: ReasoningEffort;
      autonomyLevel?: AutonomyLevel;
    },
  ): Promise<{ ok: boolean; text: string; error?: string; aborted?: boolean }> {
    return runAgentTurnImpl(this.ops, agentId, userText, opts);
  }

  // --- MCP Bridge Tool Handler (for external ACP bots) ---

  public async handleMcpToolCall(
    toolName: string,
    body: { projectId: string; agentId: string; args?: Record<string, unknown>; scoped?: boolean },
  ) {
    return handleMcpToolCallImpl(this.ops, toolName, body);
  }

  // --- Phase 3: Conflict Debates, Independent Verifier & Self-Modification ---

  private handleTaskVerify(cmd: Extract<RpcCommand, { type: "task.verify" }>) {
    return handleTaskVerifyImpl(this.ops, cmd);
  }

  private async executeTaskVerification(projectId: string, taskId: string, checks?: string[]): Promise<void> {
    return executeTaskVerificationImpl(this.ops, projectId, taskId, checks);
  }

  private handleDebateOpen(cmd: Extract<RpcCommand, { type: "debate.open" }>) {
    return handleDebateOpenImpl(this.ops, cmd);
  }

  private handleDebatePost(cmd: Extract<RpcCommand, { type: "debate.post" }>) {
    return handleDebatePostImpl(this.ops, cmd);
  }

  private async executeDebatePmEscalation(projectId: string, debateId: string): Promise<void> {
    return executeDebatePmEscalationImpl(this.ops, projectId, debateId);
  }

  private handleDebateResolve(cmd: Extract<RpcCommand, { type: "debate.resolve" }>) {
    return handleDebateResolveImpl(this.ops, cmd);
  }

  private handleSelfModPropose(cmd: Extract<RpcCommand, { type: "selfmod.propose" }>) {
    return handleSelfModProposeImpl(this.ops, cmd);
  }

  private handleSelfModVerify(cmd: Extract<RpcCommand, { type: "selfmod.verify" }>) {
    return handleSelfModVerifyImpl(this.ops, cmd);
  }

  private async executeSelfModVerification(proposalId: string): Promise<void> {
    return executeSelfModVerificationImpl(this.ops, proposalId);
  }

  private reloadLiveConfigFromDisk(): void {
    reloadLiveConfigFromDiskImpl(this.ops);
  }

  private handleSelfModPromote(cmd: Extract<RpcCommand, { type: "selfmod.promote" }>) {
    return handleSelfModPromoteImpl(this.ops, cmd);
  }

  private handleSelfModRollback(cmd: Extract<RpcCommand, { type: "selfmod.rollback" }>) {
    return handleSelfModRollbackImpl(this.ops, cmd);
  }

  // --- Phase 2: Operator Controls, Config Hot-Reload, L1 Memory & Checkpoints ---

  private handlePermissionRespond(cmd: Extract<RpcCommand, { type: "permission.respond" }>) {
    return handlePermissionRespondImpl(this.ops, cmd);
  }

  private handleBotResume(cmd: Extract<RpcCommand, { type: "bot.resume" }>) {
    return handleBotResumeImpl(this.ops, cmd);
  }

  private handleBotUpdateModel(cmd: Extract<RpcCommand, { type: "bot.update_model" }>) {
    return handleBotUpdateModelImpl(this.ops, cmd);
  }

  private handleBotMessage(cmd: Extract<RpcCommand, { type: "bot.message" }>) {
    return handleBotMessageImpl(this.ops, cmd);
  }

  private handleConfigUpdate(cmd: Extract<RpcCommand, { type: "config.update" }>) {
    return handleConfigUpdateImpl(this.ops, cmd);
  }

  private handleRoutingSetOverride(cmd: Extract<RpcCommand, { type: "routing.set_override" }>) {
    return handleRoutingSetOverrideImpl(this.ops, cmd);
  }

  private handleMemoryL1Get(cmd: Extract<RpcCommand, { type: "memory.l1.get" }>) {
    return handleMemoryL1GetImpl(this.ops, cmd);
  }

  private handleMemoryL1Update(cmd: Extract<RpcCommand, { type: "memory.l1.update" }>) {
    return handleMemoryL1UpdateImpl(this.ops, cmd);
  }

  private handleCheckpointList(cmd: Extract<RpcCommand, { type: "checkpoint.list" }>) {
    return handleCheckpointListImpl(this.ops, cmd);
  }

  private handleCheckpointRollback(cmd: Extract<RpcCommand, { type: "checkpoint.rollback" }>) {
    return handleCheckpointRollbackImpl(this.ops, cmd);
  }

  private async executeCheckpointRollback(
    projectId: string,
    agentId: string,
    currentCwd: string,
    checkpointId: string,
  ): Promise<void> {
    return executeCheckpointRollbackImpl(this.ops, projectId, agentId, currentCwd, checkpointId);
  }

  private handleTaskMerge(cmd: Extract<RpcCommand, { type: "task.merge" }>) {
    return handleTaskMergeImpl(this.ops, cmd);
  }

  private async executeTaskMerge(params: {
    projectId: string;
    taskId: string;
    agentId: string | null;
    worktreePath: string;
    branch: string;
    strategy: "squash" | "merge_commit";
    commitMessage: string;
  }): Promise<void> {
    return executeTaskMergeImpl(this.ops, params);
  }

  private handleProjectArchive(cmd: Extract<RpcCommand, { type: "project.archive" }>) {
    return handleProjectArchiveImpl(this.ops, cmd);
  }

  private handleInboxDismiss(cmd: Extract<RpcCommand, { type: "inbox.dismiss" }>) {
    return handleInboxDismissImpl(this.ops, cmd);
  }

  private buildConciseProjectSummary(projectId: string): string {
    return buildConciseProjectSummaryImpl(this.ops, projectId);
  }

  // --- Read Projections for Scoped Subscriptions ---

  private getScrubbedConfigSnapshot() {
    return getScrubbedConfigSnapshotImpl(this.ops);
  }

  public getQuietStatusProjection(): QuietStatusProjection {
    return getQuietStatusProjectionImpl(this.ops);
  }

  public getGlobalSnapshot() {
    return getGlobalSnapshotImpl(this.ops);
  }

  public getMetaChatSnapshot() {
    return getMetaChatSnapshotImpl(this.ops);
  }

  public getProjectBoardSnapshot(projectId: string): {
    project: ProjectRecord | null;
    agents: AgentRecord[];
    tasks: TaskRecord[];
    goals: TeamGoalRecord[];
  } {
    return getProjectBoardSnapshotImpl(this.ops, projectId);
  }

  public getProjectPreviewsSnapshot(projectId: string): {
    project: ProjectRecord | null;
    artifacts: ArtifactEntry[];
    annotations: AnnotationRecord[];
  } {
    return getProjectPreviewsSnapshotImpl(this.ops, projectId);
  }

  public getProjectDebatesSnapshot(projectId: string): {
    project: ProjectRecord | null;
    debates: DebateRecord[];
    messagesByDebate: Record<string, DebateMessageRecord[]>;
    verifications: VerificationReportRecord[];
  } {
    return getProjectDebatesSnapshotImpl(this.ops, projectId);
  }

  public getSelfModSnapshot(): { proposals: SelfModProposalRecord[]; verifications: VerificationReportRecord[] } {
    return getSelfModSnapshotImpl(this.ops);
  }

  public getBotTimelineSnapshot(agentId: string) {
    return getBotTimelineSnapshotImpl(this.ops, agentId);
  }
}
