import {
  newId,
  type AgentRecord,
  type AnnotationRecord,
  type ArtifactEntry,
  type AutonomyLevel,
  type BotFeedbackRating,
  type BotFeedbackRecord,
  type BotFeedbackSourceRole,
  type CrossTeamAuditRecord,
  type DebateMessageRecord,
  type DebateRecord,
  type DecisionSecondOpinion,
  type ExplicitRouteOverride,
  type HubConfig,
  type PermissionRequestRecord,
  type ProjectEngagementRecord,
  type ProjectRecord,
  type QuietStatusProjection,
  type ReasoningEffort,
  type RpcCommand,
  type SubscriptionTopic,
  type SelfModProposalRecord,
  type TaskRecord,
  type TeamGoalRecord,
  type TimelineItem,
  type VerificationReportRecord,
} from "@bot-factory/shared";
import { BotEvolutionService, BotMemoryService } from "../bots";
import type { LoadedRuntimeConfig, SecretScrubber } from "../config";
import type { CommandCore } from "../core/commandCore";
import { CostLedgerService } from "../cost/costLedgerService";
import type { StateDatabase } from "../db/database";
import { TraceService } from "../diagnostics/traceService";
import { EscalationService } from "../escalations/escalationService";
import { captureCheckpoint } from "../git/worktrees";
import { DaemonKernel } from "../kernel";
import { McpServerRegistry } from "../mcp/mcpServerRegistry";
import type { LocalSuperHermesMemory } from "../memory/memoryEngine";
import { loadActivePluginBlocks, SelfModManager } from "../phase3/selfMod";
import { IndependentVerifier } from "../phase3/verifier";
import { PreviewService, resolveSafePreviewCwd, validateLoopbackUrl } from "../preview";
import type { AcpSubprocessRuntime, PendingAcpPermissionRecord } from "../runtimes/acpSubprocessRuntime";
import type { CliStreamRuntime } from "../runtimes/cliStreamRuntime";
import type { NativeHttpRuntime } from "../runtimes/nativeHttpRuntime";
import type { ModelRouter } from "../runtimes/router";
import type { AgentRuntime, RuntimeSessionHandle } from "../runtimes/types";
import { SchedulerService } from "../scheduler/schedulerService";
import { SkillForge, SkillMatcher, SkillRegistry } from "../skills";
import { AutonomyLoop } from "./autonomyLoop";
import {
  handleAnnotationCreate as handleAnnotationCreateImpl,
  handleAnnotationResolve as handleAnnotationResolveImpl,
} from "./engineAnnotationCommands";
import {
  handleMcpBindBot as handleMcpBindBotImpl,
  handleMcpDelete as handleMcpDeleteImpl,
  handleMcpList as handleMcpListImpl,
  handleMcpTest as handleMcpTestImpl,
  handleMcpUpsert as handleMcpUpsertImpl,
  handleProviderInstanceDelete as handleProviderInstanceDeleteImpl,
  handleProviderInstanceList as handleProviderInstanceListImpl,
  handleProviderInstanceTest as handleProviderInstanceTestImpl,
  handleProviderInstanceUpsert as handleProviderInstanceUpsertImpl,
} from "./engineByosMcpCommands";
import {
  handleBotMessage as handleBotMessageImpl,
  handleBotNewContext as handleBotNewContextImpl,
  handleBotResume as handleBotResumeImpl,
  handleBotUpdateModel as handleBotUpdateModelImpl,
  handlePermissionRespond as handlePermissionRespondImpl,
} from "./engineBotRuntimeCommands";
import {
  handleConfigUpdate as handleConfigUpdateImpl,
  handleMemoryL1Get as handleMemoryL1GetImpl,
  handleMemoryL1Update as handleMemoryL1UpdateImpl,
  handleRoutingSetOverride as handleRoutingSetOverrideImpl,
} from "./engineConfigMemoryCommands";
import type { EngineOperations } from "./engineContext";
import {
  executeEngagementCrossCheck as executeEngagementCrossCheckImpl,
  handleCrewDelete as handleCrewDeleteImpl,
  handleCrewUpdate as handleCrewUpdateImpl,
  handleEngagementAssign as handleEngagementAssignImpl,
  handleEngagementComplete as handleEngagementCompleteImpl,
  handleEngagementCrossCheck as handleEngagementCrossCheckImpl,
  handleEngagementList as handleEngagementListImpl,
  handleProfileBindSkill as handleProfileBindSkillImpl,
  handleProfileDelete as handleProfileDeleteImpl,
  handleProfileFeedback as handleProfileFeedbackImpl,
  handleProfileGetMemory as handleProfileGetMemoryImpl,
  handleProfileRollbackEvolution as handleProfileRollbackEvolutionImpl,
  handleProfileUnbindSkill as handleProfileUnbindSkillImpl,
  handleProfileUpdate as handleProfileUpdateImpl,
  handleProfileUpdateMemory as handleProfileUpdateMemoryImpl,
} from "./engineEngagementCommands";
import { ProjectMergeQueue } from "../git/mergeQueue";
import {
  cleanupUnusedWorktreeOnHardStop as cleanupUnusedWorktreeOnHardStopImpl,
  executeCheckpointRollback as executeCheckpointRollbackImpl,
  executeTaskMerge as executeTaskMergeImpl,
  handleCheckpointList as handleCheckpointListImpl,
  handleCheckpointRollback as handleCheckpointRollbackImpl,
  handleInboxDismiss as handleInboxDismissImpl,
  handleMergeQueueEnqueue as handleMergeQueueEnqueueImpl,
  handleMergeQueueStatus as handleMergeQueueStatusImpl,
  handleProjectArchive as handleProjectArchiveImpl,
  handleTaskCancel as handleTaskCancelImpl,
  handleTaskMerge as handleTaskMergeImpl,
} from "./engineGitOperations";
import {
  executeTeamChatTurn as executeTeamChatTurnImpl,
  handleTeamChatHistory as handleTeamChatHistoryImpl,
  handleTeamChatSend as handleTeamChatSendImpl,
  handleTeamPmMessage as handleTeamPmMessageImpl,
} from "./engineTeamChatCommands";
import { handleMcpToolCall as handleMcpToolCallImpl } from "./engineMcpTools";
import { registerOutboxHandlers as registerOutboxHandlersImpl } from "./engineOutbox";
import {
  findIdlePeerForRoute as findIdlePeerForRouteImpl,
  handleBotControl as handleBotControlImpl,
  handleBotSpawn as handleBotSpawnImpl,
  handleChatSend as handleChatSendImpl,
  handleProjectCreate as handleProjectCreateImpl,
} from "./engineProjectBotCommands";
import {
  buildConciseProjectSummary as buildConciseProjectSummaryImpl,
  getBotTimelineSnapshot as getBotTimelineSnapshotImpl,
  getGlobalSnapshot as getGlobalSnapshotImpl,
  getMetaChatSnapshot as getMetaChatSnapshotImpl,
  getProjectBoardSnapshot as getProjectBoardSnapshotImpl,
  getProjectDebatesSnapshot as getProjectDebatesSnapshotImpl,
  getProjectPreviewsSnapshot as getProjectPreviewsSnapshotImpl,
  getQuietStatusProjection as getQuietStatusProjectionImpl,
  getScrubbedConfigSnapshot as getScrubbedConfigSnapshotImpl,
  getSelfModSnapshot as getSelfModSnapshotImpl,
} from "./engineProjections";
import {
  handleSelfModPromote as handleSelfModPromoteImpl,
  handleSelfModPropose as handleSelfModProposeImpl,
  handleSelfModRollback as handleSelfModRollbackImpl,
  handleSelfModVerify as handleSelfModVerifyImpl,
  executeSelfModVerification as executeSelfModVerificationImpl,
  reloadLiveConfigFromDisk as reloadLiveConfigFromDiskImpl,
} from "./engineSelfModCommands";
import {
  handleTaskComplete as handleTaskCompleteImpl,
  handleTaskRequest as handleTaskRequestImpl,
  handleTaskTriageRequest as handleTaskTriageRequestImpl,
} from "./engineTaskCommands";
import {
  handleResolveUnknownAdmission as handleResolveUnknownAdmissionImpl,
  handleSteerSubmit as handleSteerSubmitImpl,
  handleTaskCreate as handleTaskCreateImpl,
  handleTaskDispatch as handleTaskDispatchImpl,
} from "./engineTaskSteerCommands";
import {
  executeQuickRun as executeQuickRunImpl,
  handleCrewCreate as handleCrewCreateImpl,
  handleCrewList as handleCrewListImpl,
  handleMissionBlueprintSpawn as handleMissionBlueprintSpawnImpl,
  handleMissionQuickRun as handleMissionQuickRunImpl,
  handleProfileCreate as handleProfileCreateImpl,
  handleProfileList as handleProfileListImpl,
} from "./engineTeamBlueprintCommands";
import {
  executePeerTask as executePeerTaskImpl,
  runAgentTurn as runAgentTurnImpl,
} from "./engineTurnExecution";
import {
  executeDebatePmEscalation as executeDebatePmEscalationImpl,
  executeTaskVerification as executeTaskVerificationImpl,
  handleDebateOpen as handleDebateOpenImpl,
  handleDebatePost as handleDebatePostImpl,
  handleDebateResolve as handleDebateResolveImpl,
  handleTaskVerify as handleTaskVerifyImpl,
} from "./engineVerificationDebate";
import { SubagentManager } from "./subagentManager";
import { TaskLeaseManager } from "./taskLeaseManager";

export class OrchestrationEngine {
  public readonly metaAgentId = "agent_meta_orchestrator";
  private readonly sessionHandles = new Map<string, RuntimeSessionHandle>();
  private readonly mcpTokens = new Map<
    string,
    {
      projectId: string | null;
      agentId: string;
      sessionId: string;
      scope: AgentRecord["scope"];
      engagementId: string | null;
    }
  >();
  private readonly agentTurnPrefs = new Map<string, { reasoningEffort?: ReasoningEffort; autonomyLevel?: AutonomyLevel }>();
  private readonly agentControlGen = new Map<string, number>();
  private readonly activeAgentTurns = new Map<string, number>();
  private lastTurnEndedAt = 0;
  private readonly activeAgentEffectIds = new Map<string, string>();
  private readonly activePmHandoverHops = new Map<string, { hop: number; setAt: number }>();
  private readonly kernel: DaemonKernel<EngineOperations>;
  private readonly costLedgerService: CostLedgerService;
  private readonly escalationService: EscalationService;
  private readonly schedulerService: SchedulerService;
  private readonly taskLeaseManager: TaskLeaseManager;
  private readonly verifier: IndependentVerifier;
  private readonly selfMod: SelfModManager;
  private readonly previewService: PreviewService;
  private readonly skillRegistry: SkillRegistry;
  private readonly skillMatcher: SkillMatcher;
  private readonly skillForge: SkillForge;
  private readonly traceService: TraceService;
  private readonly botMemoryService: BotMemoryService;
  private readonly botEvolutionService: BotEvolutionService;
  private readonly subagentManager: SubagentManager;
  private readonly autonomyLoop: AutonomyLoop;
  private readonly mergeQueue: ProjectMergeQueue;
  private readonly mcpServerRegistry: McpServerRegistry;
  private readonly ops: EngineOperations;
  private boundPort: number | null = null;
  private shuttingDown = false;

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
    this.kernel = new DaemonKernel<EngineOperations>("bot-factory-engine");
    this.kernel.provide("db", db);
    this.kernel.provide("core", core);
    this.kernel.provide("runtimeCfg", runtimeCfg);
    this.memory.setActivityGuard(() => this.getTurnActivityState());

    this.costLedgerService = new CostLedgerService(this.kernel.ctx.fork("costLedger", "pending"), {
      db,
      core,
      getConfig: () => this.runtimeCfg.config,
      onBudgetBreach: ({ entry, scope }) => {
        if (!entry.agentId) return;
        const ag = this.db.getAgent(entry.agentId);
        if (!ag || ag.status === "stopped" || ag.status === "paused") return;
        this.agentControlGen.set(ag.id, (this.agentControlGen.get(ag.id) ?? 0) + 1);
        this.core.commitCommand(newId("cmd"), "budget.auto_abort", () => ({
          result: { agentId: ag.id, aborted: true, scope },
          applyProjections: () => {
            this.db.updateAgentStatus(ag.id, "paused", {
              lastSummary: `Paused: budget breach (${scope.scopeType}:${scope.scopeId})`,
            });
            this.db.addInboxNotice(
              "action",
              `${ag.name} paused due to budget breach (${scope.scopeType}:${scope.scopeId})`,
              { projectId: entry.projectId ?? undefined, agentId: ag.id },
            );
          },
          events: [
            { topic: `bot:${ag.id}:timeline`, eventType: "agent.status", payload: { agentId: ag.id, status: "paused" } },
            { topic: "global:status", eventType: "status.updated", payload: this.getQuietStatusProjection() },
          ],
          effects: [{ effectType: "bot.abort", payload: { agentId: ag.id, mode: "pause" } }],
        }));
      },
    });

    this.escalationService = new EscalationService(this.kernel.ctx.fork("escalations", "pending"), {
      db,
      core,
      acpRuntime,
      channels: this.kernel.escalations,
      captureCheckpoint: async ({ agentId, cwd }) => {
        const nextTurn = this.db.incrementAgentTurnCounter(agentId);
        return await captureCheckpoint(this.db, { agentId, cwd, turnNum: nextTurn });
      },
      closeSubprocessForAgent: async (agentId) => {
        const ag = this.db.getAgent(agentId);
        if (ag) {
          await this.abortAndCloseAgentSession(ag, "pause");
        }
      },
      onCheckpointPark: () => {
        this.core.emitDirectEvent("global:status", "status.updated", this.getQuietStatusProjection());
      },
      getQuietStatusProjection: () => this.getQuietStatusProjection(),
    });

    this.schedulerService = new SchedulerService(this.kernel.ctx.fork("scheduler", "pending"), {
      db,
      core,
      onTriggerRun: async (schedule, run) => {
        this.core.commitCommand(newId("cmd"), "schedule.enqueue_dispatch", () => ({
          result: { queued: true, scheduleId: schedule.id, runId: run.id },
          applyProjections: () => {},
          events: [],
          effects: [
            {
              effectType: "schedule.dispatch",
              payload: {
                scheduleId: schedule.id,
                runId: run.id,
                projectId: schedule.projectId,
                ...(schedule.crewId ? { crewId: schedule.crewId } : {}),
                ...(schedule.blueprintId ? { blueprintId: schedule.blueprintId } : {}),
                promptTemplate: schedule.promptTemplate,
                ...(schedule.budgetUsd !== null && schedule.budgetUsd !== undefined ? { budgetUsd: schedule.budgetUsd } : {}),
              },
            },
          ],
        }));
        return { missionId: null };
      },
      onCancelPreviousRun: async (schedule, activeRuns) => {
        for (const activeRun of activeRuns) {
          if (!activeRun.missionId) continue;
          const agents = this.db
            .listAgents(schedule.projectId)
            .filter((a) => a.missionId === activeRun.missionId && a.status === "working");
          for (const ag of agents) {
            await this.abortAndCloseAgentSession(ag, "pause");
          }
        }
      },
    });

    this.taskLeaseManager = new TaskLeaseManager(this.kernel.ctx.fork("taskLeaseManager", "pending"), {
      db,
      core,
      getConfig: () => this.runtimeCfg.config,
      onLeaseExpiredAbort: async (task) => {
        if (!task.assignedAgentId) return;
        const ag = this.db.getAgent(task.assignedAgentId);
        if (ag) {
          await this.abortAndCloseAgentSession(ag, "pause");
        }
      },
      onTaskRequeued: (task) => {
        this.autonomyLoop.dispatchUnblockedTasks(task.projectId);
      },
      onMissionFailed: (missionId, _task, reason) => {
        this.db.runAtomicWrite(() => {
          this.db.addInboxNotice("action", `Mission ${missionId} failed: ${reason}`);
        });
      },
    });

    this.kernel
      .register(this.costLedgerService)
      .register(this.escalationService)
      .register(this.schedulerService)
      .register(this.taskLeaseManager);

    this.verifier = new IndependentVerifier(runtimeCfg, db, router, nativeRuntime, acpRuntime, scrubber, cliRuntime);
    this.selfMod = new SelfModManager(runtimeCfg, scrubber);
    this.skillRegistry = new SkillRegistry(runtimeCfg, db, scrubber);
    this.skillMatcher = new SkillMatcher(db, scrubber);
    this.skillForge = new SkillForge(runtimeCfg, db, scrubber, this.skillRegistry);
    this.traceService = new TraceService(db, scrubber);
    this.botMemoryService = new BotMemoryService(runtimeCfg, db, memory, scrubber);
    this.botEvolutionService = new BotEvolutionService({
      db,
      scrubber,
      botMemory: this.botMemoryService,
      skillRegistry: this.skillRegistry,
      traceService: this.traceService,
    });
    this.previewService = new PreviewService(db, scrubber, this.kernel.ctx.fork("previewService"));
    this.kernel.register({
      name: "previewService",
      start: () => {},
      stop: async () => {
        await this.previewService.dispose();
      },
      stopSync: () => {
        this.previewService.disposeSync();
      },
    });
    this.subagentManager = new SubagentManager(runtimeCfg, db, core, memory, router, scrubber, {
      getQuietStatusProjection: () => this.getQuietStatusProjection(),
      getProjectBoardSnapshot: (projectId) => this.getProjectBoardSnapshot(projectId),
      runAgentTurn: (agentId, userText, opts) => this.runAgentTurn(agentId, userText, opts),
      abortAndCloseAgentSession: (agent, mode) => this.abortAndCloseAgentSession(agent, mode),
      revokeMcpTokensForAgent: (agentId) => this.revokeMcpTokensForAgent(agentId),
      getSkillsIndex: () => this.skillRegistry.renderSkillsIndex(),
    });
    this.autonomyLoop = new AutonomyLoop(db, core, scrubber, {
      getConfig: () => this.runtimeCfg.config,
      getQuietStatusProjection: () => this.getQuietStatusProjection(),
      getProjectBoardSnapshot: (projectId) => this.getProjectBoardSnapshot(projectId),
      spawnPeerBot: ({ projectId, name, taskId, engagementId, autonomyLevel, reasoningEffort }) =>
        (
          this.handleBotSpawn({
            commandId: newId("cmd"),
            type: "bot.spawn",
            projectId,
            name,
            scope: "peer",
            taskId,
            ...(engagementId ? { engagementId } : {}),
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
        const projectPms = this.db.listAgents(project.id).filter((a) => a.scope === "project");
        const pm =
          (goal.engagementId
            ? projectPms.find((a) => a.engagementId === goal.engagementId && a.status !== "stopped")
            : undefined) ??
          projectPms.find((a) => a.status !== "stopped") ??
          projectPms[0];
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
      onTaskVerified: ({ projectId, task, author, report }) => {
        if (!author.profileId) return;
        const engagementId = task.engagementId ?? author.engagementId ?? null;
        this.core.commitCommand(newId("cmd"), "bot.evolution.enqueue_verified", () => ({
          result: { queued: true, taskId: task.id, profileId: author.profileId },
          applyProjections: () => {},
          events: [],
          effects: [
            {
              effectType: "bot.evolution.run",
              payload: {
                kind: "task_completed",
                profileId: author.profileId,
                agentId: author.id,
                projectId,
                ...(engagementId ? { engagementId } : {}),
                taskId: task.id,
                taskTitle: task.title,
                summary: report.summary,
              },
            },
          ],
        }));
      },
    });
    this.ops = {
      runtimeCfg: this.runtimeCfg,
      db: this.db,
      core: this.core,
      kernel: this.kernel,
      costLedgerService: this.costLedgerService,
      escalationService: this.escalationService,
      schedulerService: this.schedulerService,
      taskLeaseManager: this.taskLeaseManager,
      memory: this.memory,
      router: this.router,
      nativeRuntime: this.nativeRuntime,
      acpRuntime: this.acpRuntime,
      cliRuntime: this.cliRuntime,
      scrubber: this.scrubber,
      verifier: this.verifier,
      selfMod: this.selfMod,
      previewService: this.previewService,
      skillRegistry: this.skillRegistry,
      skillMatcher: this.skillMatcher,
      skillForge: this.skillForge,
      traceService: this.traceService,
      botMemoryService: this.botMemoryService,
      botEvolutionService: this.botEvolutionService,
      subagentManager: this.subagentManager,
      autonomyLoop: this.autonomyLoop,
      mergeQueue: (this.mergeQueue = new ProjectMergeQueue()),
      mcpServerRegistry: (this.mcpServerRegistry = new McpServerRegistry(
        this.db,
        () => this.runtimeCfg.secrets,
        this.scrubber,
      )),
      metaAgentId: this.metaAgentId,
      sessionHandles: this.sessionHandles,
      agentTurnPrefs: this.agentTurnPrefs,
      agentControlGen: this.agentControlGen,
      activeAgentEffectIds: this.activeAgentEffectIds,
      activePmHandoverHops: this.activePmHandoverHops,
      getBoundPort: () => this.boundPort,
      getDaemonUrl: () => this.getDaemonUrl(),
      mintMcpToken: (projectId, agentId, sessionId, scope, engagementId) =>
        this.mintMcpToken(projectId, agentId, sessionId, scope, engagementId),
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
      executePeerTask: (projectId, taskId, agentId, opts) => this.executePeerTask(projectId, taskId, agentId, opts),
      executeTaskVerification: (projectId, taskId, checks) => this.executeTaskVerification(projectId, taskId, checks),
      executeDebatePmEscalation: (projectId, debateId) => this.executeDebatePmEscalation(projectId, debateId),
      executeSelfModVerification: (proposalId) => this.executeSelfModVerification(proposalId),
      executeCheckpointRollback: (projectId, agentId, currentCwd, checkpointId) =>
        this.executeCheckpointRollback(projectId, agentId, currentCwd, checkpointId),
      executeTaskMerge: (params) => this.executeTaskMerge(params),
      executeTeamChatTurn: (params) => executeTeamChatTurnImpl(this.ops, params),
      executeQuickRun: (params) => executeQuickRunImpl(this.ops, params),
      executeEngagementCrossCheck: (params) => executeEngagementCrossCheckImpl(this.ops, params),
      executeBotEvolution: (payload) => this.executeBotEvolution(payload),
      executeScheduleDispatch: (params) => this.executeScheduleDispatch(params),
      executeEscalationSecondOpinion: (params) => this.executeEscalationSecondOpinion(params),
      handleBotSpawn: (cmd) => this.handleBotSpawn(cmd),
      handleDebatePost: (cmd) => this.handleDebatePost(cmd),
      findIdlePeerForRoute: (projectId, intent, route) => this.findIdlePeerForRoute(projectId, intent, route),
      reloadConfig: (newConfig) => this.reloadConfig(newConfig),
      reloadLiveConfigFromDisk: () => this.reloadLiveConfigFromDisk(),
    };
    this.acpRuntime.setPermissionGrantChecker?.(this.escalationService.createPermissionGrantChecker());
    this.acpRuntime.setOnSessionExit?.((sessionId) => {
      this.handleAcpSessionExit(sessionId);
    });
    this.acpRuntime.setOnPermissionRequest?.((req) => {
      this.handleAcpPermissionRequested(req);
    });
    this.ensureMetaOrchestrator();
    this.registerOutboxHandlers();
  }

  public getKernel(): DaemonKernel<EngineOperations> {
    return this.kernel;
  }

  public getMergeQueue(projectId: string) {
    return this.mergeQueue.getQueue(projectId);
  }

  public getMcpServerRegistry(): McpServerRegistry {
    return this.mcpServerRegistry;
  }

  public getTeamChatSnapshot(engagementId: string) {
    const engagement = this.db.getProjectEngagement(engagementId);
    if (!engagement) return { engagementId, messages: [] };
    return {
      projectId: engagement.projectId,
      engagementId: engagement.id,
      messages: this.db.listTeamChatMessages(engagement.projectId, engagement.id, 100),
    };
  }

  public getCostLedgerService(): CostLedgerService {
    return this.costLedgerService;
  }

  public getEscalationService(): EscalationService {
    return this.escalationService;
  }

  public getSchedulerService(): SchedulerService {
    return this.schedulerService;
  }

  public getTaskLeaseManager(): TaskLeaseManager {
    return this.taskLeaseManager;
  }

  public getSkillRegistry(): SkillRegistry {
    return this.skillRegistry;
  }

  public getSkillMatcher(): SkillMatcher {
    return this.skillMatcher;
  }

  public getSkillForge(): SkillForge {
    return this.skillForge;
  }

  public getTraceService(): TraceService {
    return this.traceService;
  }

  public getBotMemoryService(): BotMemoryService {
    return this.botMemoryService;
  }

  public getBotEvolutionService(): BotEvolutionService {
    return this.botEvolutionService;
  }

  public async startKernel(): Promise<void> {
    if (this.shuttingDown) return;
    try {
      await this.kernel.startAll();
    } catch (err) {
      if (this.shuttingDown) return;
      throw err;
    }
  }

  public getAutonomyLoop(): AutonomyLoop {
    return this.autonomyLoop;
  }

  public getSubagentManager(): SubagentManager {
    return this.subagentManager;
  }

  public getPreviewService(): PreviewService {
    return this.previewService;
  }

  public getTurnActivityState(): { activeTurns: number; lastTurnEndedAt: number } {
    let activeTurns = 0;
    for (const count of this.activeAgentTurns.values()) {
      activeTurns += count;
    }
    return { activeTurns, lastTurnEndedAt: this.lastTurnEndedAt };
  }

  private bumpActiveAgentTurns(agentId: string, delta: number): void {
    const next = Math.max(0, (this.activeAgentTurns.get(agentId) ?? 0) + delta);
    if (next === 0) this.activeAgentTurns.delete(agentId);
    else this.activeAgentTurns.set(agentId, next);
    if (delta < 0) {
      this.lastTurnEndedAt = Date.now();
    }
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
    this.skillRegistry.updateRuntimeConfig(this.runtimeCfg);
    this.botMemoryService.updateRuntimeConfig(this.runtimeCfg);
    this.reloadSecrets();
  }

  public setBoundPort(port: number): void {
    this.boundPort = port;
  }

  public getDaemonUrl(): string {
    const port = this.boundPort ?? this.runtimeCfg.config.hub.port;
    return `http://${this.runtimeCfg.config.hub.host}:${port}`;
  }

  public mintMcpToken(
    projectId: string | null,
    agentId: string,
    sessionId: string,
    scope: AgentRecord["scope"] = "peer",
    engagementId: string | null = null,
  ): string {
    const token = `bfmcp_${crypto.randomUUID().replace(/-/g, "")}`;
    this.mcpTokens.set(token, { projectId, agentId, sessionId, scope, engagementId });
    return token;
  }

  public resolveMcpToken(token: string): {
    projectId: string | null;
    agentId: string;
    sessionId: string;
    scope: AgentRecord["scope"];
    engagementId: string | null;
  } | null {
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
    this.shuttingDown = true;
    this.kernel.shutdownSync();
    this.acpRuntime.shutdownAllSync();
    this.nativeRuntime.shutdownAllSync();
    this.cliRuntime?.shutdownAllSync();
    this.sessionHandles.clear();
    this.mcpTokens.clear();
    this.activeAgentEffectIds.clear();
    this.activePmHandoverHops.clear();
  }

  public async shutdown(): Promise<void> {
    this.shuttingDown = true;
    await this.kernel.stopAll();
    await Promise.all([
      this.acpRuntime.shutdownAll(),
      this.nativeRuntime.shutdownAll(),
      this.cliRuntime ? this.cliRuntime.shutdownAll() : Promise.resolve(),
    ]);
    this.sessionHandles.clear();
    this.mcpTokens.clear();
    this.activeAgentEffectIds.clear();
    this.activePmHandoverHops.clear();
  }

  private getMetaPromptSpec(): { identity: string; toolsBrief: string } {
    return {
      identity:
        "You are the Bot-Factory Meta-Orchestrator. Keep the main Chat-Tab concise while managing projects, bots, tasks, teams, memory, skills, MCP bindings, and delegations.",
      toolsBrief: "Tools: bf_project_create, bf_config_get, bf_config_update, bf_bot_spawn, bf_bot_update_model, bf_bot_message, bf_task_list, bf_task_create, bf_task_update, bf_task_dispatch, bf_team_delegate, bf_team_status, bf_skill_draft, bf_selfmod_propose, bf_mcp_bind.",
    };
  }

  private buildAgentSystemPrompt(
    agent: Pick<
      AgentRecord,
      "scope" | "name" | "projectId" | "worktreePath" | "provider" | "model" | "profileId" | "engagementId"
    >,
  ): {
    systemPrompt: string;
    hash: string;
  } {
    const pluginBlocks = loadActivePluginBlocks(this.runtimeCfg.pluginsDir);
    const profile = agent.profileId ? this.db.getBotProfile(agent.profileId) : null;
    const skillsIndex = this.skillRegistry.renderSkillsIndex(profile ? { profileId: profile.id } : undefined);
    const botIdentityBrief = profile
      ? [
          `Profile: ${profile.name} (${profile.role})`,
          profile.purpose?.trim() ? `Purpose: ${profile.purpose.trim()}` : "",
          profile.systemPromptSuffix?.trim() ? `Directives:\n${profile.systemPromptSuffix.trim()}` : "",
        ]
          .filter(Boolean)
          .join("\n")
      : undefined;
    const botMemoryL1 = profile ? this.botMemoryService.readMemoryMd(profile.id) : undefined;
    const botProfileFacts = profile
      ? this.db.listLiveMemoryFacts(`bot:${profile.id}`, { isStatic: true, limit: 12 }).map((f) => f.factText)
      : undefined;
    const modelLabel = `${agent.provider}/${agent.model}`;
    if (agent.scope === "global") {
      const metaSpec = this.getMetaPromptSpec();
      return this.memory.buildFrozenSystemPrompt({
        identity: metaSpec.identity,
        toolsBrief: metaSpec.toolsBrief,
        namespace: "global",
        modelLabel,
        skillsIndex,
        pluginBlocks,
        botIdentityBrief,
        botMemoryL1,
        botProfileFacts,
      });
    }

    const project = agent.projectId ? this.db.getProject(agent.projectId) : null;
    const slug = project?.slug ?? "unknown";
    const projectName = project?.name ?? slug;
    const engagement = agent.engagementId ? this.db.getProjectEngagement(agent.engagementId) : null;
    const engagementLine = engagement ? `\nEngagement: ${engagement.name} (${engagement.role}, ${engagement.id})` : "";
    if (agent.scope === "project") {
      return this.memory.buildFrozenSystemPrompt({
        identity: `You are the Project Manager for '${projectName}' (${slug}). You own plans/, the Task Board, operator Steers, and Preview Annotations.`,
        toolsBrief: "Break goals into crisp tasks, translate steers/annotations into targeted fix tasks, and coordinate peer bots cleanly.",
        projectContext: `Project slug: ${slug}\nPlans dir: plans/\nArtifacts dir: artifacts/${engagementLine}`,
        worktreePath: agent.worktreePath ?? project?.repoPath,
        namespace: `project:${slug}`,
        projectRoot: project?.rootPath,
        modelLabel,
        skillsIndex,
        pluginBlocks,
        botIdentityBrief,
        botMemoryL1,
        botProfileFacts,
      });
    }

    return this.memory.buildFrozenSystemPrompt({
      identity: `You are autonomous ${agent.scope} bot '${agent.name}' working on project '${projectName}'.`,
      toolsBrief: "Work cleanly inside your isolated Git worktree, produce concise handoffs, and avoid unrelated changes.",
      projectContext: `Project: ${projectName} (${slug})${engagementLine}`,
      worktreePath: agent.worktreePath,
      namespace: `project:${slug}`,
      projectRoot: project?.rootPath,
      modelLabel,
      skillsIndex,
      pluginBlocks,
      botIdentityBrief,
      botMemoryL1,
      botProfileFacts,
    });
  }

  private ensureMetaOrchestrator(): AgentRecord {
    const existing = this.db.getAgent(this.metaAgentId);
    if (existing) {
      if (existing.activeSessionId) {
        const sess = this.db.getSession(existing.activeSessionId);
        if (sess && (!sess.systemPrompt.includes("bf_config_get") || !sess.systemPrompt.includes("bf_quick_run"))) {
          const metaSpec = this.getMetaPromptSpec();
          const rebuilt = this.memory.buildFrozenSystemPrompt({
            identity: metaSpec.identity,
            toolsBrief: metaSpec.toolsBrief,
            namespace: "global",
            modelLabel: `${existing.provider}/${existing.model}`,
            skillsIndex: this.skillRegistry.renderSkillsIndex(),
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
      skillsIndex: this.skillRegistry.renderSkillsIndex(),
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
    const agent = this.db.getAgent(req.agentId);
    this.db.runAtomicWrite(() => {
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
    void this.escalationService.requestPermissionEscalation(req, {
      projectId: agent?.projectId ?? null,
      missionId: agent?.missionId ?? null,
      cwd: agent?.worktreePath ?? null,
      effectId: this.activeAgentEffectIds.get(req.agentId),
    });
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
      case "budget.set":
        return this.costLedgerService.handleBudgetSet(cmd);
      case "budget.kill_switch":
        return this.costLedgerService.handleBudgetKillSwitch(cmd);
      case "budget.summary":
        return this.costLedgerService.handleBudgetSummary(cmd);
      case "escalation.respond":
        return this.handleEscalationRespond(cmd);
      case "escalation.second_opinion":
        return this.handleEscalationSecondOpinion(cmd);
      case "schedule.create":
        return this.schedulerService.handleScheduleCreate(cmd);
      case "schedule.update":
        return this.schedulerService.handleScheduleUpdate(cmd);
      case "schedule.pause":
        return this.schedulerService.handleSchedulePause(cmd);
      case "schedule.delete":
        return this.schedulerService.handleScheduleDelete(cmd);
      case "schedule.trigger_now":
        return this.handleScheduleTriggerNow(cmd);
      case "profile.create":
        return handleProfileCreateImpl(this.ops, cmd);
      case "profile.list":
        return handleProfileListImpl(this.ops, cmd);
      case "profile.update":
        return handleProfileUpdateImpl(this.ops, cmd);
      case "profile.delete":
        return handleProfileDeleteImpl(this.ops, cmd);
      case "profile.bind_skill":
        return handleProfileBindSkillImpl(this.ops, cmd);
      case "profile.unbind_skill":
        return handleProfileUnbindSkillImpl(this.ops, cmd);
      case "profile.get_memory":
        return handleProfileGetMemoryImpl(this.ops, cmd);
      case "profile.update_memory":
        return handleProfileUpdateMemoryImpl(this.ops, cmd);
      case "profile.feedback":
        return handleProfileFeedbackImpl(this.ops, cmd);
      case "profile.rollback_evolution":
        return handleProfileRollbackEvolutionImpl(this.ops, cmd);
      case "crew.create":
        return handleCrewCreateImpl(this.ops, cmd);
      case "crew.list":
        return handleCrewListImpl(this.ops, cmd);
      case "crew.update":
        return handleCrewUpdateImpl(this.ops, cmd);
      case "crew.delete":
        return handleCrewDeleteImpl(this.ops, cmd);
      case "engagement.assign":
        return handleEngagementAssignImpl(this.ops, cmd);
      case "engagement.list":
        return handleEngagementListImpl(this.ops, cmd);
      case "engagement.complete":
        return handleEngagementCompleteImpl(this.ops, cmd);
      case "engagement.cross_check":
        return handleEngagementCrossCheckImpl(this.ops, cmd);
      case "bot.new_context":
        return handleBotNewContextImpl(this.ops, cmd);
      case "task.request":
        return handleTaskRequestImpl(this.ops, cmd);
      case "task.triage_request":
        return handleTaskTriageRequestImpl(this.ops, cmd);
      case "task.complete":
        return handleTaskCompleteImpl(this.ops, cmd);
      case "mission.quick_run":
        return handleMissionQuickRunImpl(this.ops, cmd);
      case "mission.blueprint_spawn":
        return handleMissionBlueprintSpawnImpl(this.ops, cmd);
      case "preview.start":
        return this.handlePreviewStart(cmd);
      case "preview.stop":
        return this.handlePreviewStop(cmd);
      case "preview.status":
        return this.handlePreviewStatus(cmd);
      case "preview.visual_qa":
        return this.handlePreviewVisualQa(cmd);
      case "preview.inspect_at":
        return this.handlePreviewInspectAt(cmd);
      case "preview.whatif_apply":
        return this.handlePreviewWhatIfApply(cmd);
      case "skill.list":
        return this.handleSkillList(cmd);
      case "skill.create":
        return this.handleSkillCreate(cmd);
      case "skill.update":
        return this.handleSkillUpdate(cmd);
      case "skill.toggle":
        return this.handleSkillToggle(cmd);
      case "skill.delete":
        return this.handleSkillDelete(cmd);
      case "skill.forge_from_task":
        return this.handleSkillForgeFromTask(cmd);
      case "skill.scan":
        return this.handleSkillScan(cmd);
      case "team_chat.send":
        return handleTeamChatSendImpl(this.ops, cmd);
      case "team_chat.history":
        return handleTeamChatHistoryImpl(this.ops, cmd);
      case "team.pm_message":
        return handleTeamPmMessageImpl(this.ops, cmd);
      case "merge_queue.enqueue":
        return handleMergeQueueEnqueueImpl(this.ops, cmd);
      case "merge_queue.status":
        return handleMergeQueueStatusImpl(this.ops, cmd);
      case "task.cancel":
        return handleTaskCancelImpl(this.ops, cmd);
      case "provider_instance.list":
        return handleProviderInstanceListImpl(this.ops, cmd);
      case "provider_instance.upsert":
        return handleProviderInstanceUpsertImpl(this.ops, cmd);
      case "provider_instance.delete":
        return handleProviderInstanceDeleteImpl(this.ops, cmd);
      case "provider_instance.test":
        return handleProviderInstanceTestImpl(this.ops, cmd);
      case "mcp.list":
        return handleMcpListImpl(this.ops, cmd);
      case "mcp.upsert":
        return handleMcpUpsertImpl(this.ops, cmd);
      case "mcp.delete":
        return handleMcpDeleteImpl(this.ops, cmd);
      case "mcp.test":
        return handleMcpTestImpl(this.ops, cmd);
      case "mcp.bind_bot":
        return handleMcpBindBotImpl(this.ops, cmd);
      case "escalation.decide":
        return this.handleEscalationDecide(cmd);
      case "escalation.snooze":
        return this.escalationService.handleEscalationSnooze(cmd);
      default: {
        const _exhaustive: never = cmd;
        throw new Error(`unsupported_command:${String((_exhaustive as { type?: unknown })?.type ?? "unknown")}`);
      }
    }
  }

  private handleEscalationRespond(cmd: Extract<RpcCommand, { type: "escalation.respond" }>) {
    const res = this.escalationService.handleEscalationRespond(cmd);

    if (res.escalation.kind === "permission" && res.resumedMode === "live_wait" && res.escalation.agentId) {
      const ag = this.db.getAgent(res.escalation.agentId);
      if (ag && ag.status === "requires_action") {
        const summary = `Permission ${cmd.decision}: ${res.escalation.title.slice(0, 50)}`;
        this.db.runAtomicWrite(() => {
          this.db.updateAgentStatus(ag.id, "working", {
            lastSummary: summary,
          });
        });
        this.core.emitDirectEvent("global:status", "agent.status", {
          agentId: ag.id,
          status: "working",
          lastSummary: summary,
        });
      }
      const resolvedEvent = {
        permissionId: res.escalation.id,
        id: res.escalation.id,
        agentId: res.escalation.agentId,
        sessionId: res.escalation.sessionId ?? null,
        decision: cmd.decision,
        status: cmd.decision === "deny" ? ("denied" as const) : ("allowed" as const),
        resolvedAt: Date.now(),
      };
      this.core.emitDirectEvent("global:status", "permission.resolved", resolvedEvent);
      this.core.emitDirectEvent(`bot:${res.escalation.agentId}:timeline`, "permission.resolved", resolvedEvent);
      this.core.emitDirectEvent("global:status", "status.updated", this.getQuietStatusProjection());
    }

    if (res.resumedMode === "checkpoint_park" && res.resumeInfo) {
      const info = res.resumeInfo;
      if (info.agentId) {
        const ag = this.db.getAgent(info.agentId);
        if (ag && ag.status === "requires_action") {
          this.db.runAtomicWrite(() => {
            this.db.updateAgentStatus(ag.id, "idle", { lastSummary: "Resuming from Checkpoint-Park" });
          });
        }
      }
      try {
        this.handleTaskDispatch({
          commandId: newId("cmd"),
          type: "task.dispatch",
          projectId: info.projectId,
          taskId: info.taskId,
          agentId: info.agentId ?? undefined,
          autonomous: Boolean(info.missionId),
        });
      } catch {
        this.autonomyLoop.dispatchUnblockedTasks(info.projectId, info.missionId ?? undefined);
      }
    }

    if (
      (res.escalation.kind === "merge_approval" || res.escalation.kind === "pr_merge") &&
      res.escalation.taskId &&
      res.escalation.projectId
    ) {
      const norm = cmd.decision.trim().toLowerCase();
      if (norm === "approve_merge" || norm === "approve" || norm === "merge") {
        const task = this.db.getTask(res.escalation.taskId);
        if (task && task.status === "verified") {
          try {
            this.handleTaskMerge({
              commandId: newId("cmd"),
              type: "task.merge",
              projectId: res.escalation.projectId,
              taskId: res.escalation.taskId,
              strategy: "squash",
            });
          } catch {
            // Merge preconditions may require manual action if branch missing
          }
        }
      } else if (norm === "reject_merge" || norm === "reject" || norm === "deny") {
        const task = this.db.getTask(res.escalation.taskId);
        if (task && task.status !== "merged") {
          this.db.runAtomicWrite(() => {
            this.db.upsertTask({ ...task, status: "blocked", updatedAt: Date.now() });
            this.db.addInboxNotice("warn", `Merge rejected for '${task.title}'`, {
              projectId: task.projectId,
              agentId: res.escalation.agentId ?? undefined,
            });
          });
          this.core.emitDirectEvent(`project:${task.projectId}:board`, "task.updated", this.db.getTask(task.id));
          this.core.emitDirectEvent("global:status", "status.updated", this.getQuietStatusProjection());
        }
      }
    }

    return res;
  }

  private handleEscalationDecide(cmd: Extract<RpcCommand, { type: "escalation.decide" }>) {
    const res = this.escalationService.handleEscalationDecide(cmd);

    if (res.escalation.agentId) {
      const ag = this.db.getAgent(res.escalation.agentId);
      if (ag && ag.status === "requires_action") {
        const nextStatus = res.resumedMode === "live_wait" ? "working" : "idle";
        const summary = `Escalation ${cmd.decision}: ${res.escalation.title.slice(0, 50)}`;
        this.db.runAtomicWrite(() => {
          this.db.updateAgentStatus(ag.id, nextStatus, { lastSummary: summary });
        });
        this.core.emitDirectEvent("global:status", "agent.status", {
          agentId: ag.id,
          status: nextStatus,
          lastSummary: summary,
        });
        this.core.emitDirectEvent("global:status", "status.updated", this.getQuietStatusProjection());
      }
    }

    if (res.escalation.kind === "permission" && res.resumedMode === "live_wait" && res.escalation.agentId) {
      const resolvedEvent = {
        permissionId: res.escalation.id,
        id: res.escalation.id,
        agentId: res.escalation.agentId,
        sessionId: res.escalation.sessionId ?? null,
        decision: cmd.decision,
        status: cmd.decision === "deny" ? ("denied" as const) : ("allowed" as const),
        resolvedAt: Date.now(),
      };
      this.core.emitDirectEvent("global:status", "permission.resolved", resolvedEvent);
      this.core.emitDirectEvent(`bot:${res.escalation.agentId}:timeline`, "permission.resolved", resolvedEvent);
    }

    if (res.resumedMode === "checkpoint_park" && res.resumeInfo) {
      const info = res.resumeInfo;
      try {
        this.handleTaskDispatch({
          commandId: newId("cmd"),
          type: "task.dispatch",
          projectId: info.projectId,
          taskId: info.taskId,
          agentId: info.agentId ?? undefined,
          autonomous: Boolean(info.missionId),
        });
      } catch {
        this.autonomyLoop.dispatchUnblockedTasks(info.projectId, info.missionId ?? undefined);
      }
    }

    if (
      (res.escalation.kind === "merge_approval" || res.escalation.kind === "pr_merge") &&
      res.escalation.taskId &&
      res.escalation.projectId
    ) {
      const norm = cmd.decision.trim().toLowerCase();
      if (norm === "approve_merge" || norm === "approve" || norm === "merge") {
        const task = this.db.getTask(res.escalation.taskId);
        if (task && task.status === "verified") {
          try {
            this.handleTaskMerge({
              commandId: newId("cmd"),
              type: "task.merge",
              projectId: res.escalation.projectId,
              taskId: res.escalation.taskId,
              strategy: "squash",
            });
          } catch {
            // Merge preconditions may require manual action
          }
        }
      }
    }

    return res;
  }

  private handleEscalationSecondOpinion(cmd: Extract<RpcCommand, { type: "escalation.second_opinion" }>) {
    const esc = this.db.getEscalation(cmd.escalationId);
    if (!esc) {
      throw new Error(`escalation_not_found:${cmd.escalationId}`);
    }
    return this.core.commitCommand(cmd.commandId, cmd.type, () => ({
      result: { escalationId: esc.id, queued: true },
      applyProjections: () => {},
      events: [],
      effects: [
        {
          effectType: "escalation.second_opinion.run",
          payload: {
            escalationId: esc.id,
            ...(cmd.provider ? { provider: cmd.provider } : {}),
            ...(cmd.model ? { model: cmd.model } : {}),
          },
        },
      ],
    }));
  }

  private async executeEscalationSecondOpinion(params: {
    escalationId: string;
    provider?: string;
    model?: string;
  }): Promise<void> {
    const esc = this.db.getEscalation(params.escalationId);
    if (!esc) return;

    const origAgent = esc.agentId ? this.db.getAgent(esc.agentId) : null;
    const project = esc.projectId ? this.db.getProject(esc.projectId) : null;
    const route =
      params.provider && params.model
        ? this.router.resolveTarget({ provider: params.provider, model: params.model })
        : this.router.resolveIntent("verifier_default", {
            projectOverrides: project?.routingOverrides,
            excludeProvider: origAgent?.provider,
          });

    await this.escalationService.requestSecondOpinion(params.escalationId, async ({ escalation, blindReport }) => {
      const fallbackOption = blindReport.options[0]?.id ?? "deny";
      if (process.env.BOT_FACTORY_OFFLINE_MOCK === "1") {
        const lowestRisk =
          blindReport.options.find((o) => o.riskTier === "low") ?? blindReport.options[0];
        return {
          provider: route.provider,
          model: route.model,
          preferredOptionId: lowestRisk?.id ?? fallbackOption,
          critique: `Cross-family blind review (${route.provider}/${route.model}) evaluated ${blindReport.options.length} option(s) over ${blindReport.evidence.length} evidence item(s).`,
          blindSpots: blindReport.assumptions.filter((a) => !a.verified).map((a) => `Unverified assumption: ${a.statement}`),
          createdAt: Date.now(),
        };
      }

      const runtime = this.getRuntime(route.runtimeKind);
      const verAgentId = newId("ver");
      const verSessionId = newId("ses");
      const systemPrompt = [
        "You are an independent blind second-opinion evaluator. You receive only evidence, options, steelman arguments, and assumptions — never the prior recommendation.",
        'Reply with raw JSON: {"preferredOptionId":"<option_id>","critique":"<concise critique>","blindSpots":["<blind spot>"]}',
      ].join("\n\n");
      const userText = JSON.stringify(
        {
          title: escalation.title,
          summary: escalation.summary,
          kind: escalation.kind,
          riskTier: escalation.riskTier,
          evidence: blindReport.evidence,
          options: blindReport.options,
          steelman: blindReport.steelman,
          assumptions: blindReport.assumptions,
        },
        null,
        2,
      );

      let handle: RuntimeSessionHandle | null = null;
      let finalText = "";
      try {
        handle = await runtime.startSession({
          agentId: verAgentId,
          sessionId: verSessionId,
          provider: route.provider,
          model: route.model,
          cwd: project?.rootPath ?? this.runtimeCfg.rootDir,
          systemPrompt,
          autonomyLevel: "spec",
        });
        for await (const evt of runtime.sendTurn(handle, { history: [], userText, maxToolSteps: 0 })) {
          if (evt.type === "done") {
            finalText = evt.finalText;
          } else if (evt.type === "usage") {
            this.costLedgerService.recordTurnUsage({
              provider: route.provider,
              model: route.model,
              runtimeKind: route.runtimeKind,
              projectId: escalation.projectId ?? null,
              missionId: escalation.missionId ?? null,
              taskId: escalation.taskId ?? null,
              agentId: verAgentId,
              sessionId: verSessionId,
              tokenIn: evt.tokenIn,
              tokenOut: evt.tokenOut,
              cacheReadTokens: evt.cacheReadTokens,
              cacheWriteTokens: evt.cacheWriteTokens,
              reportedCostUsd: evt.reportedCostUsd,
            });
          }
        }
      } catch {
        // Fall through to structured fallback
      } finally {
        if (handle) {
          await runtime.closeSession(handle).catch(() => {});
        }
      }

      const validOptionIds = new Set(blindReport.options.map((o) => o.id));
      let preferredOptionId = fallbackOption;
      let critique = this.scrubber.scrub(finalText.trim()) || "Independent second-opinion evaluation completed.";
      let blindSpots: string[] = [];

      const jsonMatch = /\{[\s\S]*\}/.exec(finalText);
      if (jsonMatch) {
        try {
          const parsed = JSON.parse(jsonMatch[0]) as {
            preferredOptionId?: unknown;
            critique?: unknown;
            blindSpots?: unknown;
          };
          if (typeof parsed.preferredOptionId === "string" && validOptionIds.has(parsed.preferredOptionId)) {
            preferredOptionId = parsed.preferredOptionId;
          }
          if (typeof parsed.critique === "string" && parsed.critique.trim()) {
            critique = this.scrubber.scrub(parsed.critique.trim());
          }
          if (Array.isArray(parsed.blindSpots)) {
            blindSpots = parsed.blindSpots.map((b) => this.scrubber.scrub(String(b))).filter(Boolean);
          }
        } catch {
          // Use prose fallback
        }
      }

      const out: DecisionSecondOpinion = {
        provider: route.provider,
        model: route.model,
        preferredOptionId,
        critique,
        blindSpots,
        createdAt: Date.now(),
      };
      return out;
    });
  }

  private handleScheduleTriggerNow(cmd: Extract<RpcCommand, { type: "schedule.trigger_now" }>) {
    const sched = this.db.getSchedule(cmd.scheduleId);
    if (!sched) throw new Error(`schedule_not_found:${cmd.scheduleId}`);
    return this.core.commitCommand(cmd.commandId, cmd.type, () => ({
      result: { schedule: sched, queued: true },
      applyProjections: () => {},
      events: [],
      effects: [
        {
          effectType: "schedule.trigger_now.run",
          payload: { scheduleId: sched.id, commandId: cmd.commandId },
        },
      ],
    }));
  }

  private async executeScheduleDispatch(params: {
    scheduleId: string;
    runId: string;
    projectId: string;
    crewId?: string | null;
    blueprintId?: string | null;
    promptTemplate: string;
    budgetUsd?: number | null;
  }): Promise<void> {
    const now = Date.now();
    try {
      let missionId: string | null = null;
      const blueprint = params.blueprintId ? this.db.getTeamBlueprint(params.blueprintId) : null;

      if (blueprint && blueprint.tasks.length > 0) {
        const res = handleMissionBlueprintSpawnImpl(this.ops, {
          commandId: newId("cmd"),
          type: "mission.blueprint_spawn",
          projectId: params.projectId,
          blueprintId: blueprint.id,
          crewId: params.crewId ?? blueprint.crewId ?? undefined,
          goal: params.promptTemplate,
          budgetUsd: params.budgetUsd ?? undefined,
        }) as { goalId: string };
        missionId = res.goalId;
      } else {
        const res = handleMissionQuickRunImpl(this.ops, {
          commandId: newId("cmd"),
          type: "mission.quick_run",
          projectId: params.projectId,
          goal: params.promptTemplate,
          budgetUsd: params.budgetUsd ?? undefined,
        }) as { goalId: string };
        missionId = res.goalId;
      }

      if (missionId) {
        const goalRow = this.db.listTeamGoals(params.projectId).find((g) => g.goalId === missionId);
        if (goalRow) {
          this.db.upsertTeamGoal({ ...goalRow, scheduleId: params.scheduleId, updatedAt: now });
        }
        this.db.runAtomicWrite(() => {
          this.db.updateScheduleRunStatus(params.runId, {
            status: "running",
            missionId,
            startedAt: now,
          });
        });
      }
    } catch (err) {
      const msg = this.scrubber.scrub(err instanceof Error ? err.message : String(err));
      this.db.runAtomicWrite(() => {
        this.db.updateScheduleRunStatus(params.runId, {
          status: "failed",
          finishedAt: Date.now(),
          error: msg,
        });
        const sched = this.db.getSchedule(params.scheduleId);
        if (sched) {
          this.db.upsertSchedule({
            ...sched,
            lastRunStatus: "failed",
            lastError: msg,
            updatedAt: Date.now(),
          });
        }
      });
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

  private async executePeerTask(
    projectId: string,
    taskId: string,
    agentId: string,
    opts?: { explicitOverride?: ExplicitRouteOverride },
  ): Promise<void> {
    return executePeerTaskImpl(this.ops, projectId, taskId, agentId, opts);
  }

  private async runAgentTurn(
    agentId: string,
    userText: string,
    opts: {
      emitTopic: SubscriptionTopic;
      namespace: string;
      imageDataUrl?: string | null;
      projectId?: string;
      taskId?: string;
      missionId?: string;
      reasoningEffort?: ReasoningEffort;
      autonomyLevel?: AutonomyLevel;
      explicitOverride?: ExplicitRouteOverride;
    },
  ): Promise<{ ok: boolean; text: string; error?: string; aborted?: boolean }> {
    return runAgentTurnImpl(this.ops, agentId, userText, opts);
  }

  // --- MCP Bridge Tool Handler (for external ACP bots) ---

  public async handleMcpToolCall(
    toolName: string,
    body: { projectId: string | null; agentId: string; args?: Record<string, unknown>; scoped?: boolean },
  ) {
    return handleMcpToolCallImpl(this.ops, toolName, body);
  }

  private async executeBotEvolution(payload: Record<string, unknown>): Promise<void> {
    const kind = String(payload.kind ?? "");
    const profileId = typeof payload.profileId === "string" ? payload.profileId : "";
    const projectId = typeof payload.projectId === "string" && payload.projectId ? payload.projectId : null;
    if (!profileId) return;

    try {
      if (kind === "task_completed") {
        await this.botEvolutionService.onTaskCompleted({
          profileId,
          agentId: typeof payload.agentId === "string" ? payload.agentId : null,
          projectId,
          engagementId: typeof payload.engagementId === "string" ? payload.engagementId : null,
          taskId: typeof payload.taskId === "string" ? payload.taskId : null,
          taskTitle: String(payload.taskTitle ?? "Task completed"),
          summary: typeof payload.summary === "string" ? payload.summary : undefined,
          handoffMd: typeof payload.handoffMd === "string" ? payload.handoffMd : undefined,
        });
      } else if (kind === "feedback") {
        await this.botEvolutionService.applyFeedback({
          profileId,
          agentId: typeof payload.agentId === "string" ? payload.agentId : null,
          projectId,
          engagementId: typeof payload.engagementId === "string" ? payload.engagementId : null,
          taskId: typeof payload.taskId === "string" ? payload.taskId : null,
          sourceRole: (typeof payload.sourceRole === "string"
            ? payload.sourceRole
            : "user") as BotFeedbackSourceRole,
          sourceAgentId: typeof payload.sourceAgentId === "string" ? payload.sourceAgentId : null,
          rating: (typeof payload.rating === "string" ? payload.rating : "constructive") as BotFeedbackRating,
          feedbackMd: String(payload.feedbackMd ?? ""),
          applyEvolution: typeof payload.applyEvolution === "boolean" ? payload.applyEvolution : true,
        });
      } else if (kind === "rollback") {
        const evolutionId = typeof payload.evolutionId === "string" ? payload.evolutionId : "";
        if (!evolutionId) return;
        await this.botEvolutionService.rollbackEvolution(
          profileId,
          evolutionId,
          typeof payload.reason === "string" ? payload.reason : undefined,
        );
      }
    } finally {
      if (projectId) {
        this.core.emitDirectEvent(`project:${projectId}:board`, "board.updated", this.getProjectBoardSnapshot(projectId));
      }
      this.core.emitDirectEvent("global:status", "status.updated", this.getQuietStatusProjection());
    }
  }

  // --- Phase 3: Conflict Debates, Independent Verifier & Self-Modification ---

  private handleTaskVerify(cmd: Extract<RpcCommand, { type: "task.verify" }>) {
    return handleTaskVerifyImpl(this.ops, cmd);
  }

  private async executeTaskVerification(projectId: string, taskId: string, checks?: string[]): Promise<void> {
    const project = this.db.getProject(projectId);
    const hasActivePreview = Boolean(
      this.previewService.getRegisteredPort(projectId) !== null || this.previewService.devServerManager.getActiveUrl(projectId),
    );
    const options =
      hasActivePreview || (project?.verifyChecks?.length ?? 0) > 0
        ? { visualQaRunner: this.previewService.buildVisualQaRunner() }
        : undefined;
    return executeTaskVerificationImpl(this.ops, projectId, taskId, checks, options);
  }

  private handlePreviewStart(cmd: Extract<RpcCommand, { type: "preview.start" }>) {
    const project = this.db.getProject(cmd.projectId);
    if (!project) throw new Error(`Project not found: ${cmd.projectId}`);
    if (cmd.url) {
      validateLoopbackUrl(cmd.url);
    }
    if (cmd.cwd) {
      resolveSafePreviewCwd(project, cmd.cwd);
    }
    return this.core.commitCommand(cmd.commandId, cmd.type, () => ({
      result: { queued: true, projectId: project.id, mode: cmd.mode ?? "stream" },
      applyProjections: () => {},
      events: [],
      effects: [
        {
          effectType: "preview.start.run",
          payload: {
            projectId: project.id,
            ...(cmd.command ? { command: cmd.command } : {}),
            ...(cmd.url ? { url: cmd.url } : {}),
            ...(cmd.port !== undefined ? { port: cmd.port } : {}),
            ...(cmd.cwd ? { cwd: cmd.cwd } : {}),
            ...(cmd.mode ? { mode: cmd.mode } : {}),
          },
        },
      ],
    }));
  }

  private handlePreviewStop(cmd: Extract<RpcCommand, { type: "preview.stop" }>) {
    const project = this.db.getProject(cmd.projectId);
    if (!project) throw new Error(`Project not found: ${cmd.projectId}`);
    const status = this.previewService.stopPreviewSync(project.id, cmd.sessionId);
    return this.core.commitCommand(cmd.commandId, cmd.type, () => ({
      result: { stopped: true, status },
      applyProjections: () => {},
      events: status
        ? [{ topic: `project:${project.id}:previews`, eventType: "preview.status", payload: status }]
        : [],
      effects: [
        {
          effectType: "preview.stop.run",
          payload: {
            projectId: project.id,
            ...(cmd.sessionId ? { sessionId: cmd.sessionId } : {}),
          },
        },
      ],
    }));
  }

  private handlePreviewStatus(cmd: Extract<RpcCommand, { type: "preview.status" }>) {
    const project = this.db.getProject(cmd.projectId);
    if (!project) throw new Error(`Project not found: ${cmd.projectId}`);
    const status = this.previewService.getStatus(project.id);
    const logs = this.previewService.getLogsSince(project.id, cmd.logsCursor ?? 0);
    return this.core.commitCommand(cmd.commandId, cmd.type, () => ({
      result: { status, logs },
      applyProjections: () => {},
      events: [],
      effects: [],
    }));
  }

  private handlePreviewVisualQa(cmd: Extract<RpcCommand, { type: "preview.visual_qa" }>) {
    const project = this.db.getProject(cmd.projectId);
    if (!project) throw new Error(`Project not found: ${cmd.projectId}`);
    if (cmd.url) {
      validateLoopbackUrl(cmd.url);
    }
    return this.core.commitCommand(cmd.commandId, cmd.type, () => ({
      result: { queued: true, projectId: project.id, taskId: cmd.taskId ?? null },
      applyProjections: () => {},
      events: [],
      effects: [
        {
          effectType: "preview.visual_qa.run",
          payload: {
            projectId: project.id,
            ...(cmd.taskId ? { taskId: cmd.taskId } : {}),
            ...(cmd.url ? { url: cmd.url } : {}),
            ...(cmd.route ? { route: cmd.route } : {}),
            ...(cmd.viewports ? { viewports: cmd.viewports } : {}),
            ...(cmd.label ? { label: cmd.label } : {}),
          },
        },
      ],
    }));
  }

  private handlePreviewInspectAt(cmd: Extract<RpcCommand, { type: "preview.inspect_at" }>) {
    const project = this.db.getProject(cmd.projectId);
    if (!project) throw new Error(`Project not found: ${cmd.projectId}`);
    if (cmd.url) {
      validateLoopbackUrl(cmd.url);
    }
    return this.core.commitCommand(cmd.commandId, cmd.type, () => ({
      result: { queued: true, projectId: project.id },
      applyProjections: () => {},
      events: [],
      effects: [
        {
          effectType: "preview.inspect_at.run",
          payload: {
            projectId: project.id,
            x: cmd.x,
            y: cmd.y,
            ...(cmd.url ? { url: cmd.url } : {}),
            ...(cmd.viewport ? { viewport: cmd.viewport } : {}),
            ...(cmd.selector ? { selector: cmd.selector } : {}),
          },
        },
      ],
    }));
  }

  private handlePreviewWhatIfApply(cmd: Extract<RpcCommand, { type: "preview.whatif_apply" }>) {
    const project = this.db.getProject(cmd.projectId);
    if (!project) throw new Error(`Project not found: ${cmd.projectId}`);
    return this.core.commitCommand(cmd.commandId, cmd.type, () => ({
      result: { queued: true, projectId: project.id },
      applyProjections: () => {},
      events: [],
      effects: [
        {
          effectType: "preview.whatif_apply.run",
          payload: {
            projectId: project.id,
            edit: cmd.edit,
            ...(cmd.instruction ? { instruction: cmd.instruction } : {}),
            ...(cmd.agentId ? { agentId: cmd.agentId } : {}),
          },
        },
      ],
    }));
  }

  private handleSkillList(cmd: Extract<RpcCommand, { type: "skill.list" }>) {
    const skills = this.skillRegistry.listSkills({
      category: cmd.category,
      enabledOnly: cmd.enabledOnly,
      query: cmd.query,
    });
    const eventsBySkill = Object.fromEntries(skills.map((s) => [s.id, this.skillRegistry.listEvents(s.id, 30)]));
    return this.core.commitCommand(cmd.commandId, cmd.type, () => ({
      result: { skills, eventsBySkill, caps: this.skillRegistry.getCaps() },
      applyProjections: () => {},
      events: [],
      effects: [],
    }));
  }

  private handleSkillCreate(cmd: Extract<RpcCommand, { type: "skill.create" }>) {
    const created = this.skillRegistry.createSkill({
      slug: cmd.slug,
      name: cmd.name,
      description: cmd.description,
      category: cmd.category,
      contentMd: cmd.contentMd,
      source: cmd.source,
      enabled: cmd.enabled,
      metadata: cmd.metadata,
    });
    return this.core.commitCommand(cmd.commandId, cmd.type, () => ({
      result: created,
      applyProjections: () => {
        this.db.addInboxNotice("info", `Skill created: ${created.skill.slug}`, {});
      },
      events: [{ topic: "global:status", eventType: "status.updated", payload: this.getQuietStatusProjection() }],
      effects: [],
    }));
  }

  private handleSkillUpdate(cmd: Extract<RpcCommand, { type: "skill.update" }>) {
    const updated = this.skillRegistry.updateSkill({
      idOrSlug: cmd.idOrSlug,
      name: cmd.name,
      description: cmd.description,
      category: cmd.category,
      contentMd: cmd.contentMd,
      enabled: cmd.enabled,
      metadata: cmd.metadata,
    });
    return this.core.commitCommand(cmd.commandId, cmd.type, () => ({
      result: updated,
      applyProjections: () => {},
      events: [{ topic: "global:status", eventType: "status.updated", payload: this.getQuietStatusProjection() }],
      effects: [],
    }));
  }

  private handleSkillToggle(cmd: Extract<RpcCommand, { type: "skill.toggle" }>) {
    const toggled = this.skillRegistry.toggleSkill(cmd.idOrSlug, cmd.enabled);
    return this.core.commitCommand(cmd.commandId, cmd.type, () => ({
      result: toggled,
      applyProjections: () => {},
      events: [{ topic: "global:status", eventType: "status.updated", payload: this.getQuietStatusProjection() }],
      effects: [],
    }));
  }

  private handleSkillDelete(cmd: Extract<RpcCommand, { type: "skill.delete" }>) {
    const res = this.skillRegistry.deleteSkill(cmd.idOrSlug);
    if (!res.deleted) {
      throw new Error(`skill_not_found:${cmd.idOrSlug}`);
    }
    return this.core.commitCommand(cmd.commandId, cmd.type, () => ({
      result: res,
      applyProjections: () => {},
      events: [{ topic: "global:status", eventType: "status.updated", payload: this.getQuietStatusProjection() }],
      effects: [],
    }));
  }

  private handleSkillForgeFromTask(cmd: Extract<RpcCommand, { type: "skill.forge_from_task" }>) {
    const forged = this.skillForge.forgeFromTask({
      taskId: cmd.taskId,
      slug: cmd.slug,
      autoPromote: cmd.autoPromote,
      authorAgentId: cmd.authorAgentId ?? null,
    });
    return this.core.commitCommand(cmd.commandId, cmd.type, () => ({
      result: forged,
      applyProjections: () => {
        this.db.addInboxNotice(
          "info",
          `Forged skill '${forged.skill?.slug ?? forged.proposal.targetId}' from task ${cmd.taskId}`,
          {},
        );
      },
      events: [
        { topic: "global:selfmod", eventType: "selfmod.updated", payload: forged.proposal },
        { topic: "global:status", eventType: "status.updated", payload: this.getQuietStatusProjection() },
      ],
      effects: [],
    }));
  }

  private handleSkillScan(cmd: Extract<RpcCommand, { type: "skill.scan" }>) {
    const scan = this.skillRegistry.scanContent(cmd.contentMd, cmd.slug);
    return this.core.commitCommand(cmd.commandId, cmd.type, () => ({
      result: { scan },
      applyProjections: () => {},
      events: [],
      effects: [],
    }));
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
    engagements: ProjectEngagementRecord[];
    crossTeamAudits: CrossTeamAuditRecord[];
    botFeedback: BotFeedbackRecord[];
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
