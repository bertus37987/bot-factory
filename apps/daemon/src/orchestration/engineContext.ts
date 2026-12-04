import type {
  AgentRecord,
  AutonomyLevel,
  ExplicitRouteOverride,
  HubConfig,
  PermissionRequestRecord,
  QuietStatusProjection,
  ReasoningEffort,
  RpcCommand,
  SubscriptionTopic,
} from "@bot-factory/shared";
import type { LoadedRuntimeConfig, SecretScrubber } from "../config";
import type { BotEvolutionService, BotMemoryService } from "../bots";
import type { CommandCore } from "../core/commandCore";
import type { CostLedgerService } from "../cost/costLedgerService";
import type { StateDatabase } from "../db/database";
import type { TraceService } from "../diagnostics/traceService";
import type { EscalationService } from "../escalations/escalationService";
import type { ProjectMergeQueue } from "../git/mergeQueue";
import type { DaemonKernel } from "../kernel";
import type { McpServerRegistry } from "../mcp/mcpServerRegistry";
import type { LocalSuperHermesMemory } from "../memory/memoryEngine";
import type { SelfModManager } from "../phase3/selfMod";
import type { IndependentVerifier } from "../phase3/verifier";
import type { PreviewService } from "../preview/previewService";
import type { AcpSubprocessRuntime, PendingAcpPermissionRecord } from "../runtimes/acpSubprocessRuntime";
import type { CliStreamRuntime } from "../runtimes/cliStreamRuntime";
import type { NativeHttpRuntime } from "../runtimes/nativeHttpRuntime";
import type { ModelRouter } from "../runtimes/router";
import type { AgentRuntime, RuntimeSessionHandle } from "../runtimes/types";
import type { SchedulerService } from "../scheduler/schedulerService";
import type { SkillForge, SkillMatcher, SkillRegistry } from "../skills";
import type { AutonomyLoop } from "./autonomyLoop";
import type { SubagentManager } from "./subagentManager";
import type { TaskLeaseManager } from "./taskLeaseManager";

export interface RunAgentTurnOptions {
  emitTopic: SubscriptionTopic;
  namespace: string;
  imageDataUrl?: string | null;
  projectId?: string;
  taskId?: string;
  missionId?: string;
  reasoningEffort?: ReasoningEffort;
  autonomyLevel?: AutonomyLevel;
  explicitOverride?: ExplicitRouteOverride;
}

export interface RunAgentTurnResult {
  ok: boolean;
  text: string;
  error?: string;
  aborted?: boolean;
}

export interface RecordTurnFailureParams {
  agentId: string;
  projectId?: string;
  emitTopic: SubscriptionTopic;
  eventType: "chat.message" | "timeline.item";
  itemKind: "message" | "status";
  title: string;
  error: string;
  noticeLevel: "warn" | "action";
  noticePrefix: string;
}

export interface ExecuteTaskMergeParams {
  projectId: string;
  taskId: string;
  agentId: string | null;
  worktreePath: string;
  branch: string;
  strategy: "squash" | "merge_commit";
  commitMessage: string;
}

/**
 * Internal operations surface shared by the extracted orchestration modules.
 * The engine owns all state and constructs these callbacks once; extracted
 * modules remain behavior-preserving implementations rather than parallel owners.
 */
export interface EngineOperations {
  runtimeCfg: LoadedRuntimeConfig;
  db: StateDatabase;
  core: CommandCore;
  kernel: DaemonKernel<EngineOperations>;
  costLedgerService: CostLedgerService;
  escalationService: EscalationService;
  schedulerService: SchedulerService;
  taskLeaseManager: TaskLeaseManager;
  memory: LocalSuperHermesMemory;
  router: ModelRouter;
  nativeRuntime: NativeHttpRuntime;
  acpRuntime: AcpSubprocessRuntime;
  cliRuntime?: CliStreamRuntime;
  scrubber: SecretScrubber;
  verifier: IndependentVerifier;
  selfMod: SelfModManager;
  previewService: PreviewService;
  skillRegistry: SkillRegistry;
  skillMatcher: SkillMatcher;
  skillForge: SkillForge;
  traceService: TraceService;
  botMemoryService: BotMemoryService;
  botEvolutionService: BotEvolutionService;
  subagentManager: SubagentManager;
  autonomyLoop: AutonomyLoop;
  mergeQueue: ProjectMergeQueue;
  mcpServerRegistry: McpServerRegistry;
  metaAgentId: string;
  sessionHandles: Map<string, RuntimeSessionHandle>;
  agentTurnPrefs: Map<string, { reasoningEffort?: ReasoningEffort; autonomyLevel?: AutonomyLevel }>;
  agentControlGen: Map<string, number>;
  activeAgentEffectIds: Map<string, string>;
  activePmHandoverHops: Map<string, { hop: number; setAt: number }>;

  getBoundPort(): number | null;
  getDaemonUrl(): string;
  mintMcpToken(
    projectId: string | null,
    agentId: string,
    sessionId: string,
    scope?: AgentRecord["scope"],
    engagementId?: string | null,
  ): string;
  revokeMcpTokensForAgent(agentId: string): void;
  getRuntime(kind: AgentRecord["runtimeType"]): AgentRuntime;
  toPermissionRequestRecord(req: PendingAcpPermissionRecord): PermissionRequestRecord;
  bumpActiveAgentTurns(agentId: string, delta: number): void;
  evictAgentControlStateIfInactive(agentId: string): void;
  abortAndCloseAgentSession(agent: AgentRecord, mode: "pause" | "hard_stop"): Promise<void>;

  ensureMetaOrchestrator(): AgentRecord;
  buildAgentSystemPrompt(
    agent: Pick<
      AgentRecord,
      "scope" | "name" | "projectId" | "worktreePath" | "provider" | "model" | "profileId" | "engagementId"
    >,
  ): { systemPrompt: string; hash: string };
  buildConciseProjectSummary(projectId: string): string;
  getScrubbedConfigSnapshot(): unknown;
  getQuietStatusProjection(): QuietStatusProjection;
  getProjectBoardSnapshot(projectId: string): unknown;

  executeCommand(cmd: RpcCommand): unknown;
  runAgentTurn(agentId: string, userText: string, opts: RunAgentTurnOptions): Promise<RunAgentTurnResult>;
  recordTurnFailure(params: RecordTurnFailureParams): void;
  cleanupUnusedWorktreeOnHardStop(agentId: string): Promise<void>;
  executePeerTask(
    projectId: string,
    taskId: string,
    agentId: string,
    opts?: { explicitOverride?: ExplicitRouteOverride },
  ): Promise<void>;
  executeTaskVerification(projectId: string, taskId: string, checks?: string[]): Promise<void>;
  executeDebatePmEscalation(projectId: string, debateId: string): Promise<void>;
  executeSelfModVerification(proposalId: string): Promise<void>;
  executeCheckpointRollback(projectId: string, agentId: string, currentCwd: string, checkpointId: string): Promise<void>;
  executeTaskMerge(params: ExecuteTaskMergeParams): Promise<void>;
  executeTeamChatTurn(params: {
    projectId: string;
    engagementId: string;
    agentId: string;
    pmAgentId: string | null;
    message: string;
    isDirectMention: boolean;
    reasoningEffort?: ReasoningEffort;
    autonomyLevel?: AutonomyLevel;
  }): Promise<void>;
  executeQuickRun(params: { projectId: string; goalId: string; taskId: string; agentId: string }): Promise<void>;
  executeEngagementCrossCheck(params: {
    auditId: string;
    projectId: string;
    builderEngagementId: string;
    reviewerEngagementId: string;
  }): Promise<void>;
  executeBotEvolution(payload: Record<string, unknown>): Promise<void>;
  executeScheduleDispatch(params: {
    scheduleId: string;
    runId: string;
    projectId: string;
    crewId?: string | null;
    blueprintId?: string | null;
    promptTemplate: string;
    budgetUsd?: number | null;
  }): Promise<void>;
  executeEscalationSecondOpinion(params: {
    escalationId: string;
    provider?: string;
    model?: string;
  }): Promise<void>;

  handleBotSpawn(cmd: Extract<RpcCommand, { type: "bot.spawn" }>): unknown;
  handleDebatePost(cmd: Extract<RpcCommand, { type: "debate.post" }>): unknown;
  findIdlePeerForRoute(
    projectId: string,
    intent: string,
    route: { provider: string; model: string },
  ): AgentRecord | undefined;
  reloadConfig(newConfig: HubConfig): void;
  reloadLiveConfigFromDisk(): void;
}
