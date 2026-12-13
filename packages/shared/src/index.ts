import { z } from "zod";

// --- Hub & Provider Config ---

export const RuntimeKindSchema = z.enum(["native_http", "acp_stdio", "cli_stream"]);
export type RuntimeKind = z.infer<typeof RuntimeKindSchema>;

export const ProviderProtocolSchema = z.enum(["openai_compatible", "google_gemini", "anthropic"]);
export type ProviderProtocol = z.infer<typeof ProviderProtocolSchema>;

export const CliStreamAdapterSchema = z.enum(["claude", "codex"]);
export type CliStreamAdapter = z.infer<typeof CliStreamAdapterSchema>;

export const AutonomyLevelSchema = z.enum(["spec", "low", "medium", "high"]);
export type AutonomyLevel = z.infer<typeof AutonomyLevelSchema>;

export const ReasoningEffortSchema = z.enum(["low", "medium", "high", "max"]);
export type ReasoningEffort = z.infer<typeof ReasoningEffortSchema>;

export const SubagentModeSchema = z.enum(["readonly", "code"]);
export type SubagentMode = z.infer<typeof SubagentModeSchema>;

export const ModelEntrySchema = z.object({
  id: z.string().min(1),
  capabilities: z.array(z.string()).default([]),
  tier: z.enum(["flagship", "balanced", "fast"]).default("balanced"),
});
export type ModelEntry = z.infer<typeof ModelEntrySchema>;

export const ProviderConfigSchema = z.object({
  runtime: RuntimeKindSchema,
  protocol: ProviderProtocolSchema.optional(),
  adapter: CliStreamAdapterSchema.optional(),
  baseUrl: z
    .string()
    .url()
    .refine(
      (val) => {
        try {
          const parsed = new URL(val);
          return parsed.protocol === "http:" || parsed.protocol === "https:";
        } catch {
          return false;
        }
      },
      { message: "baseUrl must use http:// or https://" },
    )
    .optional(),
  /**
   * Name of the environment variable that carries this provider's credential, for example
   * `OPENAI_API_KEY`. The CLI-stream runtime copies it from `secrets.env` or from the daemon's own
   * environment into the harness process it spawns, so the value never has to sit in config.json.
   */
  apiKeyEnv: z.string().optional(),
  command: z.string().optional(),
  args: z.array(z.string()).optional(),
  env: z.record(z.string(), z.string()).optional(),
  embeddingModel: z.string().optional(),
  models: z.record(z.string(), ModelEntrySchema),
});
export type ProviderConfig = z.infer<typeof ProviderConfigSchema>;

export const RouteTargetSchema = z.object({
  provider: z.string().min(1),
  model: z.string().min(1),
});
export type RouteTarget = z.infer<typeof RouteTargetSchema>;

export const HubConfigSchema = z.object({
  version: z.string().default("1.0"),
  hub: z.object({
    rootDir: z.string().default("~/bot-factory"),
    host: z.literal("127.0.0.1").default("127.0.0.1"),
    port: z
      .number()
      .int()
      .refine((p) => p === 0 || (p >= 1024 && p <= 65535), {
        message: "Port must be 0 (ephemeral) or between 1024 and 65535",
      })
      .default(4310),
    dbPath: z.string().default("~/bot-factory/system/state.db"),
    secretsEnvPath: z.string().default("~/bot-factory/system/secrets.env"),
    defaultProjectsDir: z.string().default("~/bot-factory/projects"),
  }),
  providers: z.record(z.string(), ProviderConfigSchema),
  routing: z.object({
    policy: z.enum(["task_adaptive", "manual"]).default("task_adaptive"),
    allowPerProjectOverride: z.boolean().default(true),
    allowPerTaskOverride: z.boolean().default(true),
    defaultsByIntent: z.record(z.string(), RouteTargetSchema),
    crossFamilyVerification: z.boolean().default(true),
  }),
  memory: z.object({
    provider: z.string().default("local_sqlite_superhermes"),
    l1Files: z.object({
      globalUser: z.object({ file: z.string(), maxChars: z.number().int().positive() }),
      globalMemory: z.object({ file: z.string(), maxChars: z.number().int().positive() }),
      projectMemory: z.object({ file: z.string(), maxChars: z.number().int().positive() }),
    }),
    pluginPromptCaps: z.object({
      maxCharsPerBlock: z.number().int().positive().default(4000),
      maxCharsTotal: z.number().int().positive().default(8000),
    }),
    dreaming: z.object({
      mode: z.enum(["dynamic", "instant"]).default("dynamic"),
      debounceSeconds: z.number().int().min(1).default(20),
      maxBatchDocs: z.number().int().min(1).default(8),
      modelIntent: z.string().default("memory_dreaming"),
    }),
    graphMaxHops: z.number().int().min(1).max(3).default(3),
    defaultDecaySweepIntervalMinutes: z.number().int().min(1).default(30),
    embeddings: z
      .object({
        provider: z.string().min(1),
        model: z.string().min(1),
      })
      .optional(),
  }),
  guardrails: z.object({
    maxConcurrentBotsPerProject: z.number().int().min(1).default(4),
    maxDebateRounds: z.number().int().min(1).max(10).default(3),
    maxAnnotationFixRetries: z.number().int().min(1).max(5).default(2),
    maxTaskAutoRetries: z.number().int().min(0).max(5).default(2),
    maxSubagentsPerBot: z.number().int().min(1).max(6).default(3),
    autoCompactThresholdTokens: z.number().int().min(4000).default(60000),
    permissionRequestTimeoutSeconds: z.number().int().min(5).default(120),
    acpWorktreeBoundaryEnforced: z.boolean().default(true),
    redactSecretsInLogsAndMemory: z.boolean().default(true),
    selfModRequiresStagingAndVerifier: z.boolean().default(true),
    requireApprovalForModelSwap: z.boolean().default(true),
    requireApprovalForBotFire: z.boolean().default(true),
  }),
});
export type HubConfig = z.infer<typeof HubConfigSchema>;

// --- Core Domain Models ---

export const AgentScopeSchema = z.enum(["global", "project", "peer", "sidekick", "verifier"]);
export type AgentScope = z.infer<typeof AgentScopeSchema>;

export const AgentStatusSchema = z.enum([
  "idle",
  "working",
  "waiting_review",
  "debating",
  "requires_action",
  "paused",
  "stopped",
  "error",
]);
export type AgentStatus = z.infer<typeof AgentStatusSchema>;

export const TaskStatusSchema = z.enum([
  "backlog",
  "ready",
  "claimed",
  "in_review",
  "verified",
  "merged",
  "blocked",
]);
export type TaskStatus = z.infer<typeof TaskStatusSchema>;

/**
 * Task statuses an agent may write through its own tools (`bf_task_update`).
 *
 * `verified` and `merged` are deliberately excluded. They are gate outcomes: only
 * `IndependentVerifier` (a fresh cross-family session with no author history) may
 * produce `verified`, and only the merge handler may produce `merged`. Leaving them
 * agent-writable let a worker certify its own work, which defeats the review gate
 * entirely and makes the board claim merges that never ran.
 *
 * Reading and filtering by any `TaskStatus` stays legal, so `bf_task_list` keeps the
 * full enum.
 */
export const AgentWritableTaskStatusSchema = z.enum([
  "backlog",
  "ready",
  "claimed",
  "in_review",
  "blocked",
]);
export type AgentWritableTaskStatus = z.infer<typeof AgentWritableTaskStatusSchema>;

/** True when an agent may set `status` itself. Gate outcomes return false. */
export function isAgentWritableTaskStatus(status: TaskStatus): status is AgentWritableTaskStatus {
  return AgentWritableTaskStatusSchema.safeParse(status).success;
}

export const AnnotationStatusSchema = z.enum([
  "open",
  "in_progress",
  "resolved_pending_review",
  "approved",
]);
export type AnnotationStatus = z.infer<typeof AnnotationStatusSchema>;

export const MemoryRelationSchema = z.enum(["updates", "extends", "derives"]);
export type MemoryRelation = z.infer<typeof MemoryRelationSchema>;

export const MemoryKindSchema = z.enum(["fact", "preference", "decision", "episode"]);
export type MemoryKind = z.infer<typeof MemoryKindSchema>;

export const DebateStatusSchema = z.enum(["open", "escalated", "resolved"]);
export type DebateStatus = z.infer<typeof DebateStatusSchema>;

export const VerificationVerdictSchema = z.enum(["pass", "fail", "needs_human"]);
export type VerificationVerdict = z.infer<typeof VerificationVerdictSchema>;

export const SelfModKindSchema = z.enum(["plugin", "config_patch"]);
export type SelfModKind = z.infer<typeof SelfModKindSchema>;

export const MergeAuthorityModeSchema = z.enum(["review_team", "single_bot", "pm", "manual"]);
export type MergeAuthorityMode = z.infer<typeof MergeAuthorityModeSchema>;

export interface ProjectMergePolicy {
  projectId: string;
  mode: MergeAuthorityMode;
  autoMergeOnPass: boolean;
  requireCleanChecks: boolean;
  updatedBy: "setup" | "main_agent" | "operator";
  updatedAt: number;
}

export const SelfReviewCategorySchema = z.enum(["failure_mode", "style", "verification", "tooling"]);
export type SelfReviewCategory = z.infer<typeof SelfReviewCategorySchema>;

export const SelfReviewSeveritySchema = z.enum(["low", "medium", "high"]);
export type SelfReviewSeverity = z.infer<typeof SelfReviewSeveritySchema>;

export interface BotSelfReviewRecord {
  id: string;
  projectId: string;
  agentId: string;
  personaRole: string;
  category: SelfReviewCategory;
  lesson: string;
  severity: SelfReviewSeverity;
  status: "active" | "pruned";
  prunedBy: string | null;
  pruneReason: string | null;
  createdAt: number;
  updatedAt: number;
}

export const SelfModStatusSchema = z.enum(["staged", "verifying", "verified", "rejected", "promoted", "rolled_back"]);
export type SelfModStatus = z.infer<typeof SelfModStatusSchema>;

export const DocAnchorSchema = z.object({
  kind: z.literal("doc"),
  filePath: z.string(),
  blockId: z.string(),
  contentHash: z.string(),
  quote: z.string(),
});

export const ImageAnchorSchema = z.object({
  kind: z.literal("image"),
  filePath: z.string(),
  pin: z.object({ x: z.number().min(0).max(1), y: z.number().min(0).max(1) }).optional(),
  rect: z
    .object({
      x: z.number().min(0).max(1),
      y: z.number().min(0).max(1),
      w: z.number().min(0).max(1),
      h: z.number().min(0).max(1),
    })
    .optional(),
});

export const Model3DAnchorSchema = z.object({
  kind: z.literal("model_3d"),
  filePath: z.string(),
  meshName: z.string(),
  point: z.tuple([z.number(), z.number(), z.number()]),
  normal: z.tuple([z.number(), z.number(), z.number()]),
  camera: z.object({
    pos: z.tuple([z.number(), z.number(), z.number()]),
    target: z.tuple([z.number(), z.number(), z.number()]),
    fov: z.number().positive(),
  }),
});

export const AnnotationAnchorSchema = z.discriminatedUnion("kind", [
  DocAnchorSchema,
  ImageAnchorSchema,
  Model3DAnchorSchema,
]);
export type AnnotationAnchor = z.infer<typeof AnnotationAnchorSchema>;

export const VerifyCheckSchema = z.object({
  name: z.string().min(1),
  cmd: z.string().min(1),
  timeoutMs: z.number().int().positive().optional(),
});
export type VerifyCheck = z.infer<typeof VerifyCheckSchema>;

export interface ProjectRecord {
  id: string;
  slug: string;
  name: string;
  rootPath: string;
  repoPath: string;
  routingOverrides: Record<string, RouteTarget>;
  verifyChecks?: VerifyCheck[];
  status: "active" | "paused" | "archived";
  createdAt: number;
}

export interface RepoFileEntry {
  relativePath: string;
  name: string;
  sizeBytes: number;
  ext: string;
}

export interface GitDiffFileSummary {
  path: string;
  status: "modified" | "added" | "deleted" | "untracked" | "renamed";
  added: number;
  removed: number;
  patch: string;
}

export interface GitDiffResponse {
  branch: string;
  filesChanged: number;
  insertions: number;
  deletions: number;
  files: GitDiffFileSummary[];
}

export interface AgentRecord {
  id: string;
  projectId: string | null;
  parentAgentId: string | null;
  scope: AgentScope;
  name: string;
  runtimeType: RuntimeKind;
  provider: string;
  model: string;
  status: AgentStatus;
  worktreePath: string | null;
  worktreeBranch: string | null;
  pid: number | null;
  activeSessionId: string | null;
  lastSummary: string | null;
  turnCounter?: number;
  depth?: number;
  subagentMode?: SubagentMode | null;
  autonomyLevel?: AutonomyLevel;
  reasoningEffort?: ReasoningEffort;
  updatedAt: number;
}

export interface TaskRecord {
  id: string;
  projectId: string;
  parentTaskId: string | null;
  title: string;
  specMd: string;
  status: TaskStatus;
  priority: number;
  assignedAgentId: string | null;
  sourceAnnotationId: string | null;
  worktreeBranch: string | null;
  handoffPath: string | null;
  retryCount: number;
  dependsOn?: string[];
  autoRetryCount?: number;
  pmApprovedAt?: number | null;
  pmApprovedBy?: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface AnnotationRecord {
  id: string;
  projectId: string;
  targetType: "doc" | "image" | "model_3d";
  filePath: string;
  anchor: AnnotationAnchor;
  comment: string;
  snapshotDataUrl: string | null;
  status: AnnotationStatus;
  linkedTaskId: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface TimelineItem {
  id: string;
  agentId: string;
  sessionId: string;
  seq: number;
  kind: "message" | "thought" | "plan" | "tool_call" | "terminal" | "steer" | "handoff" | "status";
  role: "user" | "assistant" | "system" | "tool";
  senderAgentId?: string | null;
  senderRole?: "user" | "orchestrator" | "bot" | "system";
  title?: string;
  content: string;
  toolCallId?: string;
  toolStatus?: "pending" | "in_progress" | "completed" | "failed";
  exitCode?: number | null;
  filePath?: string;
  diffPreview?: string;
  checkpointRef?: string | null;
  createdAt: number;
}

export interface ArtifactEntry {
  projectId: string;
  relativePath: string;
  name: string;
  kind: "doc" | "image" | "model_3d" | "handoff" | "other";
  sizeBytes: number;
  updatedAt: number;
}

export interface MemoryFactRecord {
  id: string;
  namespace: string;
  docId: string | null;
  entity: string;
  factText: string;
  kind: MemoryKind;
  version: number;
  isLatest: boolean;
  isForgotten: boolean;
  isInference: boolean;
  isStatic: boolean;
  confidence: number;
  validFrom: number;
  forgetAfter: number | null;
  forgetReason: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface DebateRecord {
  id: string;
  projectId: string;
  taskId: string | null;
  topic: string;
  reason: string;
  participantAgentIds: string[];
  status: DebateStatus;
  roundCount: number;
  maxRounds: number;
  escalatedToAgentId: string | null;
  resolutionSummary: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface DebateMessageRecord {
  id: string;
  debateId: string;
  roundNum: number;
  agentId: string;
  position: string;
  evidence: string | null;
  createdAt: number;
}

export interface VerificationCheckResult {
  name: string;
  passed: boolean;
  detail: string;
}

export interface VerificationReportRecord {
  id: string;
  projectId: string | null;
  targetKind: "task" | "selfmod";
  targetId: string;
  authorAgentId: string | null;
  authorProvider: string | null;
  verifierAgentId: string;
  verifierSessionId: string;
  verifierProvider: string;
  verifierModel: string;
  crossFamily: boolean;
  verdict: VerificationVerdict;
  summary: string;
  checks: VerificationCheckResult[];
  findings: string[];
  createdAt: number;
}

export interface SelfModProposalRecord {
  id: string;
  kind: SelfModKind;
  targetId: string;
  title: string;
  rationale: string;
  authorAgentId: string | null;
  stagingPath: string;
  livePath: string;
  backupPath: string | null;
  contentSha256: string;
  status: SelfModStatus;
  verificationId: string | null;
  verificationSummary: string | null;
  createdAt: number;
  updatedAt: number;
}

export const PermissionDecisionSchema = z.enum(["allow_once", "allow_session", "deny"]);
export type PermissionDecision = z.infer<typeof PermissionDecisionSchema>;

export interface PermissionRequestRecord {
  id: string;
  agentId: string;
  sessionId: string;
  projectId?: string | null;
  agentName?: string;
  title: string;
  commandOrPath: string;
  reason: string;
  status: "pending" | "allowed" | "denied" | "timed_out";
  decision?: PermissionDecision | null;
  createdAt: number;
  expiresAt: number;
}

export interface CheckpointRecord {
  id: string;
  scopeKey: string;
  agentId: string;
  cwd: string;
  turnNum: number;
  refName: string;
  commitSha: string;
  createdAt: number;
}

export const MemoryL1TargetSchema = z.enum(["user", "global", "project"]);
export type MemoryL1Target = z.infer<typeof MemoryL1TargetSchema>;

export interface MemoryL1Snapshot {
  target: MemoryL1Target;
  projectId?: string | null;
  filePath: string;
  content: string;
  usedChars: number;
  maxChars: number;
  gaugeHeader: string;
}

export const TeamGoalStatusSchema = z.enum(["active", "completed", "blocked"]);
export type TeamGoalStatus = z.infer<typeof TeamGoalStatusSchema>;

export interface TeamGoalRecord {
  goalId: string;
  projectId: string;
  goal: string;
  status: TeamGoalStatus;
  taskIds: string[];
  updatedAt: number;
}

export const DecisionStatusSchema = z.enum(["locked", "superseded"]);
export type DecisionStatus = z.infer<typeof DecisionStatusSchema>;

export const DecisionSourceKindSchema = z.enum([
  "chat",
  "idea",
  "choice_card",
  "choice_widget",
  "variant_picker",
  "annotation",
  "manual",
]);
export type DecisionSourceKind = z.infer<typeof DecisionSourceKindSchema>;

export const DecisionRecordSchema = z.object({
  id: z.string().regex(/^DEC-\d{3,}$/),
  projectId: z.string().min(1),
  seqNum: z.number().int().positive(),
  title: z.string().min(1).max(200),
  summary: z.string().min(1).max(4000),
  category: z.string().min(1).max(64).default("general"),
  tags: z.array(z.string().min(1).max(48)).max(16).default([]),
  status: DecisionStatusSchema.default("locked"),
  supersededBy: z.string().nullable().default(null),
  sourceKind: DecisionSourceKindSchema.default("manual"),
  sourceMessageId: z.string().nullable().default(null),
  sourceWidgetId: z.string().nullable().default(null),
  sourceAnnotationId: z.string().nullable().default(null),
  artifactSnippet: z.string().max(64000).nullable().default(null),
  userComments: z.string().max(4000).nullable().default(null),
  createdBy: z.string().min(1).default("user"),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
});
export type DecisionRecord = z.infer<typeof DecisionRecordSchema>;

export const ConflictResolutionChoiceSchema = z.enum(["keep_exact", "adjust_decision", "discuss"]);
export type ConflictResolutionChoice = z.infer<typeof ConflictResolutionChoiceSchema>;

export const ConflictStatusSchema = z.enum(["open", "resolved"]);
export type ConflictStatus = z.infer<typeof ConflictStatusSchema>;

export const DecisionConflictRecordSchema = z.object({
  id: z.string().min(1),
  projectId: z.string().min(1),
  decisionId: z.string().regex(/^DEC-\d{3,}$/),
  decisionTitle: z.string().min(1).max(200),
  agentId: z.string().nullable().default(null),
  taskId: z.string().nullable().default(null),
  reason: z.string().min(1).max(2000),
  proposedAlternative: z.string().min(1).max(2000),
  tradeOffSummary: z.string().min(1).max(2000),
  status: ConflictStatusSchema.default("open"),
  resolution: ConflictResolutionChoiceSchema.nullable().default(null),
  resolutionNote: z.string().max(2000).nullable().default(null),
  supersededByDecisionId: z.string().nullable().default(null),
  resolvedAt: z.number().int().nullable().default(null),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
});
export type DecisionConflictRecord = z.infer<typeof DecisionConflictRecordSchema>;

export const CostApprovalKindSchema = z.enum(["model_swap", "bot_fire"]);
export type CostApprovalKind = z.infer<typeof CostApprovalKindSchema>;

export const CostApprovalStatusSchema = z.enum(["pending", "approved", "denied"]);
export type CostApprovalStatus = z.infer<typeof CostApprovalStatusSchema>;

export const CostApprovalRecordSchema = z.object({
  id: z.string().min(1),
  kind: CostApprovalKindSchema,
  projectId: z.string().nullable().default(null),
  agentId: z.string().min(1),
  agentName: z.string().min(1),
  requestedByAgentId: z.string().min(1),
  reason: z.string().max(1000).default(""),
  currentProvider: z.string(),
  currentModel: z.string(),
  targetProvider: z.string().nullable().default(null),
  targetModel: z.string().nullable().default(null),
  status: CostApprovalStatusSchema.default("pending"),
  resolutionNote: z.string().max(1000).nullable().default(null),
  createdAt: z.number().int(),
  updatedAt: z.number().int(),
});
export type CostApprovalRecord = z.infer<typeof CostApprovalRecordSchema>;

export interface QuietStatusProjection {
  activeProjects: number;
  runningBots: number;
  waitingReviews: number;
  openAnnotations: number;
  activeDebates: number;
  stagedSelfMods: number;
  unknownAdmissions?: Array<{
    id: string;
    sessionId: string;
    agentId: string;
    executionGeneration: number;
    createdAt: number;
  }>;
  pendingPermissionsCount?: number;
  pendingPermissions?: PermissionRequestRecord[];
  openConflictsCount?: number;
  openConflicts?: DecisionConflictRecord[];
  pendingApprovalsCount?: number;
  pendingApprovals?: CostApprovalRecord[];
  activeGoals?: TeamGoalRecord[];
  inboxNotices: Array<{
    id: string;
    level: "info" | "warn" | "action";
    projectId?: string;
    agentId?: string;
    message: string;
    createdAt: number;
  }>;
}

// --- Phase P10: Visual & Interactive Multiple-Choice Decision Cards & Design System Sprint ---

export const ChoiceCardOptionKindSchema = z.enum(["text", "image", "widget"]);
export type ChoiceCardOptionKind = z.infer<typeof ChoiceCardOptionKindSchema>;

export const DesignSprintStepSchema = z.enum(["layout", "typography", "surfaces", "buttons", "data"]);
export type DesignSprintStep = z.infer<typeof DesignSprintStepSchema>;

export const ChoiceCardOptionSchema = z.object({
  id: z.string().min(1).max(64),
  label: z.string().min(1).max(160),
  description: z.string().max(1200).optional(),
  kind: ChoiceCardOptionKindSchema.default("text"),
  imageDataUrl: z.string().max(500_000).optional(),
  widgetHtml: z.string().max(48_000).optional(),
  tokens: z.record(z.string(), z.string().max(240)).optional(),
  codeSnippet: z.string().max(12_000).optional(),
  /** Author-side hint that this option is the suggested pick. Advisory only. */
  recommended: z.boolean().optional(),
});
export type ChoiceCardOption = z.infer<typeof ChoiceCardOptionSchema>;

export const ChoiceCardResponsePayloadSchema = z.object({
  selectedOptionIds: z.array(z.string().min(1).max(64)).min(1).max(8),
  commentsByOption: z.record(z.string(), z.string().max(2000)).default({}),
  customReply: z.string().max(4000).optional(),
  extractedTokens: z.record(z.string(), z.string().max(240)).default({}),
  extractedCode: z.string().max(16_000).optional(),
  frozenSnapshots: z.record(z.string(), z.string().max(24_000)).default({}),
  decisionId: z.string().max(64).optional(),
});
export type ChoiceCardResponsePayload = z.infer<typeof ChoiceCardResponsePayloadSchema>;

export const ChoiceCardRecordSchema = z.object({
  id: z.string(),
  projectId: z.string().nullable(),
  agentId: z.string().nullable(),
  title: z.string(),
  prompt: z.string(),
  category: z.string().default("design"),
  multiSelect: z.boolean().default(false),
  sprintId: z.string().nullable().default(null),
  sprintStep: DesignSprintStepSchema.nullable().default(null),
  sprintStepIndex: z.number().int().min(0).max(4).nullable().default(null),
  sprintTotalSteps: z.number().int().min(1).max(5).nullable().default(null),
  options: z.array(ChoiceCardOptionSchema).min(2).max(6),
  status: z.enum(["open", "answered", "dismissed"]).default("open"),
  response: ChoiceCardResponsePayloadSchema.nullable().default(null),
  createdAt: z.number(),
  answeredAt: z.number().nullable().default(null),
});
export type ChoiceCardRecord = z.infer<typeof ChoiceCardRecordSchema>;

// --- Phase P13: Boundary Tracing & Reusable Persistent Bot Teams ---

export const BoundaryTraceKindSchema = z.enum([
  "acp",
  "cli",
  "mcp",
  "git",
  "browser",
  "desktop",
  "handoff",
  "codemode",
  "team",
]);
export type BoundaryTraceKind = z.infer<typeof BoundaryTraceKindSchema>;

export const BoundaryTraceRecordSchema = z.object({
  id: z.string(),
  projectId: z.string().nullable(),
  agentId: z.string().nullable(),
  boundary: BoundaryTraceKindSchema,
  action: z.string(),
  status: z.enum(["ok", "error"]),
  durationMs: z.number(),
  detailJson: z.string(),
  createdAt: z.number(),
});
export type BoundaryTraceRecord = z.infer<typeof BoundaryTraceRecordSchema>;

export const TeamTemplateMemberSchema = z.object({
  name: z.string().min(1).max(80),
  scope: z.enum(["peer", "verifier"]).default("peer"),
  roleHint: z.string().max(120).optional(),
  provider: z.string().max(80).optional(),
  model: z.string().max(120).optional(),
  autonomyLevel: AutonomyLevelSchema.optional(),
  reasoningEffort: ReasoningEffortSchema.optional(),
  skills: z.array(z.string().max(64)).max(12).optional(),
});
export type TeamTemplateMember = z.infer<typeof TeamTemplateMemberSchema>;

export const TeamTemplateRecordSchema = z.object({
  id: z.string(),
  name: z.string().min(1).max(120),
  description: z.string().max(600).default(""),
  sourceProjectId: z.string().nullable().default(null),
  members: z.array(TeamTemplateMemberSchema).min(1).max(8),
  createdAt: z.number(),
  updatedAt: z.number(),
});
export type TeamTemplateRecord = z.infer<typeof TeamTemplateRecordSchema>;

// --- Phase P11: Machine Profile Contract (single source of truth) ---
//
// The profile is produced by `apps/daemon/src/system/machineProfile.ts`, served by
// `GET /api/system/profile`, persisted at `<rootDir>/system/profile.json`, and read by
// the Studio onboarding wizard and settings view. These schemas are the ONE definition
// of its field names: a field renamed here breaks the producer and every consumer at
// typecheck time instead of surfacing as `undefined` in the UI.

export const DetectedHarnessEntrySchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  command: z.string().min(1),
  category: z.enum(["acp_cli", "toolchain"]),
  installed: z.boolean(),
  /** Absolute path resolved from PATH, or null when the harness is absent. */
  resolvedPath: z.string().nullable(),
});
export type DetectedHarnessEntry = z.infer<typeof DetectedHarnessEntrySchema>;

export const ProviderCredentialSummarySchema = z.object({
  provider: z.string().min(1),
  kind: z.string().min(1),
  configured: z.boolean(),
  modelCount: z.number().int().nonnegative(),
});
export type ProviderCredentialSummary = z.infer<typeof ProviderCredentialSummarySchema>;

export const MachineProfileRecommendationsSchema = z.object({
  maxConcurrentPeers: z.number().int().positive(),
  maxSubagentsPerPeer: z.number().int().positive(),
  tier: z.enum(["compact", "standard", "workstation"]),
  /** Human-readable justification of the numbers, rendered verbatim by onboarding. */
  rationale: z.string().min(1),
});
export type MachineProfileRecommendations = z.infer<typeof MachineProfileRecommendationsSchema>;

/**
 * Memory-pressure policy the profile applies to concurrency. Swap itself is not
 * probed (that would need shell execution), so the rule is derived from RAM and
 * stated explicitly instead of being implied by the recommendation numbers.
 */
export const MachineProfileSwapRulesSchema = z.object({
  /** RAM (GiB) at or above which the full recommendation is safe to honour. */
  minRamGbForFullConcurrency: z.number().nonnegative(),
  /** Peers allowed below that threshold, matching the compact tier. */
  degradedMaxConcurrentPeers: z.number().int().positive(),
  swapPressureRisk: z.enum(["low", "elevated", "high"]),
});
export type MachineProfileSwapRules = z.infer<typeof MachineProfileSwapRulesSchema>;

export const MachineProfileSchema = z.object({
  schemaVersion: z.literal(1),
  probedAt: z.string().min(1),
  host: z.object({
    platform: z.string(),
    arch: z.string(),
    osRelease: z.string(),
    cpuCount: z.number().int().positive(),
    /** Total physical RAM in GiB, rounded. */
    totalRamGb: z.number().nonnegative(),
  }),
  recommendations: MachineProfileRecommendationsSchema,
  /** Absolute daemon root the profile describes; makes onboarding UIs self-contained. */
  workspaceRoot: z.string().optional(),
  swapRules: MachineProfileSwapRulesSchema.optional(),
  harnesses: z.array(DetectedHarnessEntrySchema),
  providers: z.array(ProviderCredentialSummarySchema),
});
export type MachineProfile = z.infer<typeof MachineProfileSchema>;

export const MachineProfileResponseSchema = z.object({
  profile: MachineProfileSchema,
  firstRun: z.boolean(),
});

// --- Typed WebSocket RPC & Scoped Subscriptions ---

/**
 * Runtime form of the scoped subscription topic space. The templated members of
 * `SubscriptionTopic` cannot be expressed as a zod enum, so the pattern mirrors
 * them exactly: a colon-delimited `scope:id` plus a known channel.
 */
const SUBSCRIPTION_TOPIC_PATTERN =
  /^(?:global:(?:status|selfmod)|chat:meta|project:[^:]+:(?:board|previews|debates)|bot:[^:]+:timeline)$/;

export type SubscriptionTopic =
  | "global:status"
  | "global:selfmod"
  | "chat:meta"
  | `project:${string}:board`
  | `project:${string}:previews`
  | `project:${string}:debates`
  | `bot:${string}:timeline`;

export const RpcCommandSchema = z.discriminatedUnion("type", [
  z.object({
    commandId: z.string(),
    type: z.literal("chat.send"),
    text: z.string().min(1),
    projectId: z.string().optional(),
    reasoningEffort: ReasoningEffortSchema.optional(),
    autonomyLevel: AutonomyLevelSchema.optional(),
  }),
  z.object({
    commandId: z.string(),
    type: z.literal("project.create"),
    name: z.string().min(1),
    slug: z.string().optional(),
    externalRepoPath: z.string().optional(),
    seedDemoArtifacts: z.boolean().optional(),
    verifyChecks: z.array(VerifyCheckSchema).optional(),
  }),
  z.object({
    commandId: z.string(),
    type: z.literal("project.archive"),
    projectId: z.string().min(1),
    status: z.enum(["active", "paused", "archived"]),
  }),
  z.object({
    commandId: z.string(),
    type: z.literal("bot.spawn"),
    projectId: z.string(),
    name: z.string().min(1),
    scope: AgentScopeSchema.default("peer"),
    provider: z.string().optional(),
    model: z.string().optional(),
    taskId: z.string().optional(),
    parentAgentId: z.string().optional(),
    autonomyLevel: AutonomyLevelSchema.optional(),
    reasoningEffort: ReasoningEffortSchema.optional(),
  }),
  z.object({
    commandId: z.string(),
    type: z.literal("bot.pause"),
    agentId: z.string(),
  }),
  z.object({
    commandId: z.string(),
    type: z.literal("bot.stop"),
    agentId: z.string(),
    initiatedBy: z.enum(["user", "agent"]).optional(),
    requestedByAgentId: z.string().optional(),
    reason: z.string().max(1000).optional(),
  }),
  z.object({
    commandId: z.string(),
    type: z.literal("bot.resume"),
    agentId: z.string().min(1),
  }),
  z.object({
    commandId: z.string(),
    type: z.literal("bot.update_model"),
    agentId: z.string().min(1),
    provider: z.string().min(1),
    model: z.string().min(1),
    initiatedBy: z.enum(["user", "agent"]).optional(),
    requestedByAgentId: z.string().optional(),
    reason: z.string().max(1000).optional(),
  }),
  z.object({
    commandId: z.string(),
    type: z.literal("bot.message"),
    projectId: z.string().min(1),
    agentId: z.string().min(1),
    message: z.string().min(1),
    senderAgentId: z.string().optional(),
    senderRole: z.enum(["user", "orchestrator"]).optional(),
  }),
  z.object({
    commandId: z.string(),
    type: z.literal("permission.respond"),
    permissionId: z.string().min(1),
    decision: PermissionDecisionSchema,
  }),
  z.object({
    commandId: z.string(),
    type: z.literal("steer.submit"),
    projectId: z.string(),
    message: z.string().min(1),
    reasoningEffort: ReasoningEffortSchema.optional(),
    autonomyLevel: AutonomyLevelSchema.optional(),
  }),
  z.object({
    commandId: z.string(),
    type: z.literal("task.create"),
    projectId: z.string(),
    title: z.string().min(1),
    specMd: z.string().default(""),
    priority: z.number().int().min(1).max(5).default(3),
    dependsOn: z.array(z.string().min(1)).optional(),
  }),
  z.object({
    commandId: z.string(),
    type: z.literal("task.dispatch"),
    projectId: z.string(),
    taskId: z.string(),
    agentId: z.string().optional(),
    autonomous: z.boolean().optional(),
  }),
  z.object({
    commandId: z.string(),
    type: z.literal("task.verify"),
    projectId: z.string(),
    taskId: z.string(),
    checks: z.array(z.string().min(1)).max(8).optional(),
  }),
  z.object({
    commandId: z.string(),
    type: z.literal("task.merge"),
    projectId: z.string().min(1),
    taskId: z.string().min(1),
    strategy: z.enum(["squash", "merge_commit"]).default("squash"),
    commitMessage: z.string().optional(),
    overrideReason: z.string().optional(),
  }),
  z.object({
    commandId: z.string(),
    type: z.literal("annotation.create"),
    projectId: z.string(),
    anchor: AnnotationAnchorSchema,
    comment: z.string().min(1),
    snapshotDataUrl: z.string().max(2_500_000).optional(),
    requestFixNow: z.boolean().default(true),
  }),
  z.object({
    commandId: z.string(),
    type: z.literal("annotation.resolve"),
    annotationId: z.string(),
    status: AnnotationStatusSchema,
  }),
  z.object({
    commandId: z.string(),
    type: z.literal("session.resolve_unknown"),
    admissionId: z.string(),
    expectedGeneration: z.number().int().positive(),
  }),
  z.object({
    commandId: z.string(),
    type: z.literal("debate.open"),
    projectId: z.string(),
    taskId: z.string().optional(),
    topic: z.string().min(1).max(200),
    reason: z.string().min(1).max(1000),
    participantAgentIds: z.array(z.string().min(1)).min(1).max(6),
    maxRounds: z.number().int().min(1).max(10).optional(),
  }),
  z.object({
    commandId: z.string(),
    type: z.literal("debate.post"),
    debateId: z.string(),
    agentId: z.string(),
    position: z.string().min(1).max(4000),
    evidence: z.string().max(4000).optional(),
  }),
  z.object({
    commandId: z.string(),
    type: z.literal("debate.resolve"),
    debateId: z.string(),
    decision: z.string().min(1).max(4000),
    resolvedByAgentId: z.string().optional(),
  }),
  z.object({
    commandId: z.string(),
    type: z.literal("selfmod.propose"),
    kind: SelfModKindSchema,
    targetId: z.string().min(1).max(64),
    title: z.string().min(1).max(160),
    rationale: z.string().min(1).max(2000),
    content: z.string().min(1).max(200_000),
    authorAgentId: z.string().optional(),
    autoVerify: z.boolean().default(false),
  }),
  z.object({
    commandId: z.string(),
    type: z.literal("selfmod.verify"),
    proposalId: z.string(),
  }),
  z.object({
    commandId: z.string(),
    type: z.literal("selfmod.promote"),
    proposalId: z.string(),
  }),
  z.object({
    commandId: z.string(),
    type: z.literal("selfmod.rollback"),
    proposalId: z.string(),
    reason: z.string().max(500).optional(),
  }),
  z.object({
    commandId: z.string(),
    type: z.literal("config.update"),
    patchJson: z.string().min(1),
  }),
  z.object({
    commandId: z.string(),
    type: z.literal("routing.set_override"),
    projectId: z.string().min(1),
    intent: z.string().min(1),
    target: RouteTargetSchema.nullable(),
  }),
  z.object({
    commandId: z.string(),
    type: z.literal("memory.l1.get"),
    target: MemoryL1TargetSchema,
    projectId: z.string().optional(),
  }),
  z.object({
    commandId: z.string(),
    type: z.literal("memory.l1.update"),
    target: MemoryL1TargetSchema,
    projectId: z.string().optional(),
    content: z.string(),
  }),
  z.object({
    commandId: z.string(),
    type: z.literal("checkpoint.list"),
    projectId: z.string().min(1),
    agentId: z.string().optional(),
  }),
  z.object({
    commandId: z.string(),
    type: z.literal("checkpoint.rollback"),
    projectId: z.string().min(1),
    checkpointId: z.string().min(1),
  }),
  z.object({
    commandId: z.string(),
    type: z.literal("inbox.dismiss"),
    noticeId: z.string().min(1),
  }),
  z.object({
    commandId: z.string(),
    type: z.literal("decision.lock"),
    projectId: z.string().min(1),
    title: z.string().min(1).max(200),
    summary: z.string().min(1).max(4000),
    category: z.string().min(1).max(64).optional(),
    tags: z.array(z.string().min(1).max(48)).max(16).optional(),
    sourceKind: DecisionSourceKindSchema.optional(),
    sourceMessageId: z.string().optional(),
    sourceWidgetId: z.string().optional(),
    sourceAnnotationId: z.string().max(128).optional(),
    artifactSnippet: z.string().max(64000).optional(),
    userComments: z.string().max(4000).optional(),
    createdBy: z.string().min(1).max(128).optional(),
  }),
  z.object({
    commandId: z.string(),
    type: z.literal("decision.supersede"),
    projectId: z.string().min(1),
    decisionId: z.string().regex(/^DEC-\d{3,}$/),
    newTitle: z.string().min(1).max(200).optional(),
    newSummary: z.string().min(1).max(4000),
    category: z.string().min(1).max(64).optional(),
    tags: z.array(z.string().min(1).max(48)).max(16).optional(),
    artifactSnippet: z.string().max(64000).optional(),
    userComments: z.string().max(4000).optional(),
    createdBy: z.string().min(1).max(128).optional(),
  }),
  z.object({
    commandId: z.string(),
    type: z.literal("decision.list"),
    projectId: z.string().min(1),
    includeSuperseded: z.boolean().optional(),
  }),
  z.object({
    commandId: z.string(),
    type: z.literal("decision.conflict.open"),
    projectId: z.string().min(1),
    decisionId: z.string().regex(/^DEC-\d{3,}$/),
    decisionTitle: z.string().min(1).max(200).optional(),
    agentId: z.string().optional(),
    taskId: z.string().optional(),
    reason: z.string().min(1).max(2000),
    proposedAlternative: z.string().min(1).max(2000),
    tradeOffSummary: z.string().min(1).max(2000),
  }),
  z.object({
    commandId: z.string(),
    type: z.literal("decision.conflict.resolve"),
    projectId: z.string().min(1),
    conflictId: z.string().min(1),
    resolution: ConflictResolutionChoiceSchema,
    note: z.string().max(2000).optional(),
    adjustedSummary: z.string().max(4000).optional(),
  }),
  z.object({
    commandId: z.string(),
    type: z.literal("approval.respond"),
    approvalId: z.string().min(1),
    decision: z.enum(["approve", "deny"]),
    note: z.string().max(1000).optional(),
  }),
  z.object({
    commandId: z.string(),
    type: z.literal("project.set_merge_authority"),
    projectId: z.string().min(1),
    mode: MergeAuthorityModeSchema,
    autoMergeOnPass: z.boolean().default(true),
    requireCleanChecks: z.boolean().default(true),
    updatedBy: z.enum(["setup", "main_agent", "operator"]).default("operator"),
  }),
  z.object({
    commandId: z.string(),
    type: z.literal("bot.self_review.record"),
    projectId: z.string().min(1),
    agentId: z.string().min(1),
    category: SelfReviewCategorySchema.default("failure_mode"),
    lesson: z.string().min(4).max(600),
    severity: SelfReviewSeveritySchema.default("medium"),
  }),
  z.object({
    commandId: z.string(),
    type: z.literal("bot.self_review.prune"),
    reviewId: z.string().min(1),
    prunedBy: z.string().min(1).max(80).default("manager"),
    reason: z.string().min(1).max(300).default("Pruned by manager as obsolete or noisy"),
  }),
  z.object({
    commandId: z.string(),
    type: z.literal("choice_card.create"),
    projectId: z.string().optional(),
    agentId: z.string().optional(),
    title: z.string().min(1).max(160),
    prompt: z.string().min(1).max(2000),
    category: z.string().min(1).max(64).optional(),
    multiSelect: z.boolean().optional(),
    sprintId: z.string().optional(),
    sprintStep: DesignSprintStepSchema.optional(),
    sprintStepIndex: z.number().int().min(0).max(4).optional(),
    sprintTotalSteps: z.number().int().min(1).max(5).optional(),
    options: z.array(ChoiceCardOptionSchema).min(2).max(6),
  }),
  z.object({
    commandId: z.string(),
    type: z.literal("choice_card.respond"),
    cardId: z.string().min(1),
    selectedOptionIds: z.array(z.string().min(1).max(64)).min(1).max(8),
    commentsByOption: z.record(z.string(), z.string().max(2000)).optional(),
    customReply: z.string().max(4000).optional(),
    frozenSnapshots: z.record(z.string(), z.string().max(24_000)).optional(),
  }),
  z.object({
    commandId: z.string(),
    type: z.literal("design_sprint.start"),
    projectId: z.string().optional(),
    title: z.string().min(1).max(160).optional(),
  }),
  z.object({
    commandId: z.string(),
    type: z.literal("idea.brainstorm"),
    prompt: z.string().min(1).max(4000),
    projectId: z.string().optional(),
  }),
  z.object({
    commandId: z.string(),
    type: z.literal("system.profile.apply_recommended"),
  }),
  z.object({
    commandId: z.string(),
    type: z.literal("team_template.save"),
    name: z.string().min(1).max(120),
    description: z.string().max(600).optional(),
    sourceProjectId: z.string().optional(),
    members: z.array(TeamTemplateMemberSchema).min(1).max(8).optional(),
  }),
  z.object({
    commandId: z.string(),
    type: z.literal("team_template.instantiate"),
    templateId: z.string().min(1),
    projectId: z.string().min(1),
    namePrefix: z.string().max(32).optional(),
  }),
  z.object({
    commandId: z.string(),
    type: z.literal("task.pm_approve_merge"),
    projectId: z.string().min(1),
    taskId: z.string().min(1),
    approvedBy: z.string().min(1).max(80).default("pm"),
    note: z.string().max(400).optional(),
  }),
  z.object({
    commandId: z.string(),
    type: z.literal("team_template.delete"),
    templateId: z.string().min(1),
  }),
]);
export type RpcCommand = z.infer<typeof RpcCommandSchema>;

export const SubscriptionTopicSchema = z.custom<SubscriptionTopic>(
  (value) => typeof value === "string" && SUBSCRIPTION_TOPIC_PATTERN.test(value),
  { message: "invalid_subscription_topic" },
);

export const WsClientMessageSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("subscribe"),
    topic: SubscriptionTopicSchema,
    /**
     * Highest sequence the client already holds for this topic. A reconnecting
     * client replays from here instead of taking a fresh snapshot, so an open
     * event window survives a socket drop.
     */
    afterSeq: z.number().int().nonnegative().optional(),
  }),
  z.object({ kind: z.literal("unsubscribe"), topic: SubscriptionTopicSchema }),
  z.object({ kind: z.literal("command"), payload: RpcCommandSchema }),
  z.object({ kind: z.literal("ping"), ts: z.number() }),
]);
export type WsClientMessage = z.infer<typeof WsClientMessageSchema>;

export const WsServerMessageSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("ack"),
    commandId: z.string(),
    ok: z.boolean(),
    result: z.unknown().optional(),
    error: z.string().optional(),
  }),
  z.object({ kind: z.literal("snapshot"), topic: SubscriptionTopicSchema, data: z.unknown(), seq: z.number() }),
  z.object({
    kind: z.literal("event"),
    topic: SubscriptionTopicSchema,
    eventType: z.string(),
    data: z.unknown(),
    seq: z.number(),
  }),
  /**
   * The requested `afterSeq` window has been evicted. `fromSeq`..`toSeq` is gone,
   * so a client must refetch this topic rather than assume a continuous replay.
   */
  z.object({
    kind: z.literal("gap"),
    topic: SubscriptionTopicSchema,
    fromSeq: z.number().int().nonnegative(),
    toSeq: z.number().int().nonnegative(),
  }),
  z.object({ kind: z.literal("pong"), ts: z.number() }),
]);
export type WsServerMessage = z.infer<typeof WsServerMessageSchema>;

export function slugify(input: string): string {
  const cleaned = input
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32);
  return cleaned || "project";
}

export function newId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
}

// --- Standalone typed HTTP/WS client SDK ---

export * from "./apiClient";
