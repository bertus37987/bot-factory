import { z } from "zod";
import type { HubConfig, RpcCommand } from "./types";

// --- Hub & Provider Config Schemas ---

export const RuntimeKindSchema = z.enum(["native_http", "acp_stdio", "cli_stream"]);

export const ProviderProtocolSchema = z.enum(["openai_compatible", "google_gemini", "anthropic"]);

export const CliStreamAdapterSchema = z.enum(["claude", "codex", "gemini", "opencode", "antigravity"]);

export const ProviderInstanceDriverSchema = z.enum([
  "claude_cli",
  "codex_cli",
  "gemini_cli",
  "opencode_cli",
  "acp_stdio",
  "native_http",
]);

export const ProviderInstanceAuthModeSchema = z.enum(["cli_login", "api_key"]);

export const McpServerTransportSchema = z.enum(["stdio", "http", "sse"]);

export const ExplicitRouteOverrideSchema = z.object({
  providerInstanceId: z.string().min(1).max(128).optional(),
  harness: z.union([ProviderInstanceDriverSchema, CliStreamAdapterSchema]).optional(),
  provider: z.string().min(1).max(128).optional(),
  model: z.string().min(1).max(200).optional(),
});

export const AutonomyLevelSchema = z.enum(["spec", "low", "medium", "high"]);

export const ReasoningEffortSchema = z.enum(["low", "medium", "high", "max"]);

export const SubagentModeSchema = z.enum(["readonly", "code"]);

export const BillingModeSchema = z.enum(["byok_metered", "byos_subscription", "local_free"]);

export const ModelPricingSchema = z.object({
  inputPer1M: z.number().nonnegative(),
  outputPer1M: z.number().nonnegative(),
  cacheReadPer1M: z.number().nonnegative().optional(),
  cacheWritePer1M: z.number().nonnegative().optional(),
});

export const ModelEntrySchema = z.object({
  id: z.string().min(1),
  capabilities: z.array(z.string()).default([]),
  tier: z.enum(["flagship", "balanced", "fast"]).default("balanced"),
  pricing: ModelPricingSchema.optional(),
});

export const ProviderConfigSchema = z.object({
  runtime: RuntimeKindSchema,
  protocol: ProviderProtocolSchema.optional(),
  adapter: CliStreamAdapterSchema.optional(),
  billingMode: BillingModeSchema.optional(),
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
  apiKeyEnv: z.string().optional(),
  command: z.string().optional(),
  args: z.array(z.string()).optional(),
  env: z.record(z.string(), z.string()).optional(),
  embeddingModel: z.string().optional(),
  models: z.record(z.string(), ModelEntrySchema),
});

export const RouteTargetSchema = z.object({
  provider: z.string().min(1),
  model: z.string().min(1),
});

export const L1FileSpecSchema = z.object({
  file: z
    .string()
    .regex(/^[A-Za-z0-9._-]+\.md$/, "L1 file must be a single .md filename without path separators")
    .refine((v) => !v.includes(".."), "L1 file must not contain '..'"),
  maxChars: z.number().int().positive().max(32_000),
});

export const SkillIndexCapsSchema = z.object({
  maxEntries: z.number().int().min(1).max(500).default(100),
  maxDescChars: z.number().int().min(16).max(2000).default(200),
  maxTotalBytes: z.number().int().min(256).max(65_536).default(8192),
});

export const SkillSourceSchema = z.enum(["local", "forge", "builtin", "remote"]);

export const SkillRecordSchema = z.object({
  id: z.string().min(1),
  slug: z.string().min(1).max(128),
  name: z.string().min(1).max(200),
  description: z.string().max(2000),
  category: z.string().min(1).max(128).default("general"),
  contentMd: z.string(),
  source: SkillSourceSchema.default("local"),
  enabled: z.boolean().default(true),
  metadata: z.record(z.string(), z.unknown()).default({}),
  createdAt: z.number(),
  updatedAt: z.number(),
});

export const SkillEventRecordSchema = z.object({
  id: z.string().min(1),
  skillId: z.string().min(1),
  eventType: z.string().min(1),
  projectId: z.string().nullable().optional(),
  agentId: z.string().nullable().optional(),
  taskId: z.string().nullable().optional(),
  detail: z.record(z.string(), z.unknown()).default({}),
  createdAt: z.number(),
});

export const SkillScanFindingSchema = z.object({
  code: z.string(),
  severity: z.enum(["error", "warn"]),
  message: z.string(),
  line: z.number().int().positive().optional(),
});

export const SkillScanResultSchema = z.object({
  safe: z.boolean(),
  findings: z.array(SkillScanFindingSchema),
  frontmatter: z
    .object({
      name: z.string(),
      description: z.string(),
      category: z.string().optional(),
      version: z.string().optional(),
    })
    .optional(),
});

export const HubConfigSchema: z.ZodType<HubConfig> = z.object({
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
      globalUser: L1FileSpecSchema,
      globalMemory: L1FileSpecSchema,
      projectMemory: L1FileSpecSchema,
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
  }),
  skillIndexCaps: SkillIndexCapsSchema.default({
    maxEntries: 100,
    maxDescChars: 200,
    maxTotalBytes: 8192,
  }),
});

// --- Core Domain Model Schemas ---

export const AgentScopeSchema = z.enum(["global", "project", "peer", "sidekick", "verifier"]);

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

export const TaskStatusSchema = z.enum([
  "backlog",
  "ready",
  "claimed",
  "in_review",
  "completed",
  "verified",
  "merged",
  "blocked",
  "awaiting_human",
]);

export const SealOrderSchema = z.enum(["nous", "octal", "round", "draft"]);

export const FailurePolicySchema = z.enum(["retry_then_escalate", "degrade_partial", "fail_mission"]);

export const AnnotationStatusSchema = z.enum([
  "open",
  "in_progress",
  "resolved_pending_review",
  "approved",
]);

export const MemoryRelationSchema = z.enum(["updates", "extends", "derives"]);

export const MemoryKindSchema = z.enum(["fact", "preference", "decision", "episode"]);

export const DebateStatusSchema = z.enum(["open", "escalated", "resolved"]);

export const VerificationVerdictSchema = z.enum(["pass", "fail", "needs_human"]);

export const SelfModKindSchema = z.enum(["plugin", "config_patch"]);

export const SelfModStatusSchema = z.enum(["staged", "verifying", "verified", "rejected", "promoted", "rolled_back"]);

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

export const WebAnchorSchema = z.object({
  kind: z.literal("web"),
  filePath: z.string(),
  url: z.string().min(1),
  route: z.string().optional(),
  viewport: z.object({ width: z.number().positive(), height: z.number().positive() }).optional(),
  rect: z
    .object({
      x: z.number(),
      y: z.number(),
      w: z.number().nonnegative(),
      h: z.number().nonnegative(),
    })
    .optional(),
  selector: z.string().optional(),
  sourceLocation: z.string().optional(),
});

export const AnnotationAnchorSchema = z.discriminatedUnion("kind", [
  DocAnchorSchema,
  ImageAnchorSchema,
  Model3DAnchorSchema,
  WebAnchorSchema,
]);

export const ImageAttachmentSchema = z.object({
  dataUrl: z.string().min(1),
  label: z.string().optional(),
  mimeType: z.string().optional(),
});

export const VisualQaAssertionSchema = z.object({
  id: z.string().min(1),
  timestampMs: z.number().int().nonnegative(),
  label: z.string().min(1),
  viewport: z.enum(["desktop", "mobile"]),
  passed: z.boolean(),
  detail: z.string(),
  screenshotPath: z.string().optional(),
  domSnapshotPath: z.string().optional(),
});

export const VisualQaReportSchema = z.object({
  taskId: z.string().min(1),
  url: z.string().min(1),
  passed: z.boolean(),
  assertions: z.array(VisualQaAssertionSchema),
  screenshots: z.array(
    z.object({
      viewport: z.enum(["desktop", "mobile"]),
      path: z.string().min(1),
      dataUrl: z.string().optional(),
    }),
  ),
  consoleErrors: z.array(z.string()),
  failedRequests: z.array(z.string()),
  overflowIssues: z.array(z.string()),
  brokenImages: z.array(z.string()),
  createdAt: z.number().int().nonnegative(),
});

export const ElementGroundedEditSchema = z.object({
  sourceLocation: z.string().optional(),
  selector: z.string().min(1),
  tagName: z.string().min(1),
  computedStyles: z.record(z.string(), z.string()),
  cropDataUrl: z.string().optional(),
  rect: z.object({
    x: z.number(),
    y: z.number(),
    w: z.number().nonnegative(),
    h: z.number().nonnegative(),
  }),
  whatIfOverrides: z.record(z.string(), z.string()).optional(),
});

export const PreviewVerificationGateResultSchema = z.object({
  gate: z.string().min(1),
  passed: z.boolean(),
  detail: z.string(),
});

export const PreviewSessionStatusSchema = z.object({
  sessionId: z.string().min(1),
  projectId: z.string().min(1),
  url: z.string(),
  mode: z.enum(["embed", "stream"]),
  running: z.boolean(),
  pid: z.number().int().nullable(),
  logsCursor: z.number().int().nonnegative(),
});

export const VerifyCheckSchema = z.object({
  name: z.string().min(1),
  cmd: z.string().min(1),
  timeoutMs: z.number().int().positive().optional(),
});

export const PermissionDecisionSchema = z.enum(["allow_once", "allow_session", "deny"]);

export const MemoryL1TargetSchema = z.enum(["user", "global", "project"]);

export const TeamGoalStatusSchema = z.enum(["active", "completed", "blocked"]);

// --- Wave 1 Domain Schemas ---

export const UsageCostStatusSchema = z.enum([
  "priced",
  "reported",
  "estimated",
  "byos_included",
  "local_free",
  "unpriced",
]);

export const UsageLedgerRecordSchema = z.object({
  id: z.string().min(1),
  ts: z.number().int().nonnegative(),
  provider: z.string().min(1),
  model: z.string().min(1),
  runtimeKind: RuntimeKindSchema,
  billingMode: BillingModeSchema.nullable().optional(),
  projectId: z.string().nullable().optional(),
  missionId: z.string().nullable().optional(),
  scheduleId: z.string().nullable().optional(),
  taskId: z.string().nullable().optional(),
  agentId: z.string().nullable().optional(),
  sessionId: z.string().nullable().optional(),
  tokenIn: z.number().int().nonnegative(),
  tokenOut: z.number().int().nonnegative(),
  cacheReadTokens: z.number().int().nonnegative(),
  cacheWriteTokens: z.number().int().nonnegative(),
  costUsd: z.number().nonnegative(),
  costStatus: UsageCostStatusSchema,
  meta: z.record(z.string(), z.unknown()).optional(),
});

export const BudgetScopeTypeSchema = z.enum(["global_daily", "project", "schedule", "mission", "task"]);

export const BudgetPolicyRecordSchema = z.object({
  scopeType: BudgetScopeTypeSchema,
  scopeId: z.string().min(1),
  softUsd: z.number().nonnegative().nullable().optional(),
  hardUsd: z.number().nonnegative().nullable().optional(),
  maxTurns: z.number().int().positive().nullable().optional(),
  maxByosCallsPerHour: z.number().int().positive().nullable().optional(),
  killSwitch: z.boolean(),
  updatedAt: z.number().int().nonnegative(),
});

export const BudgetBreachNoticeSchema = z.object({
  scopeType: BudgetScopeTypeSchema,
  scopeId: z.string().min(1),
  kind: z.enum(["soft", "hard", "byos_rate", "kill_switch"]),
  currentValue: z.number().nonnegative(),
  limitValue: z.number().nonnegative(),
});

export const BudgetSummaryProjectionSchema = z.object({
  killSwitchActive: z.boolean(),
  globalDailyUsd: z.number().nonnegative(),
  globalDailySoftUsd: z.number().nonnegative().nullable().optional(),
  globalDailyHardUsd: z.number().nonnegative().nullable().optional(),
  byProjectUsd: z.record(z.string(), z.number()).optional(),
  byProviderUsd: z.record(z.string(), z.number()).optional(),
  byosCallsLastHour: z.number().int().nonnegative().optional(),
  totalTokensIn: z.number().int().nonnegative().optional(),
  totalTokensOut: z.number().int().nonnegative().optional(),
  totalCacheReadTokens: z.number().int().nonnegative().optional(),
  totalCacheWriteTokens: z.number().int().nonnegative().optional(),
  policies: z.array(BudgetPolicyRecordSchema).optional(),
  breachedScopes: z.array(BudgetBreachNoticeSchema).optional(),
  updatedAt: z.number().int().nonnegative(),
});

export const EscalationKindSchema = z.enum([
  "decision",
  "pr_merge",
  "permission",
  "report_fyi",
  "merge_approval",
  "verifier_needs_human",
  "unknown_admission",
  "budget_breach",
  "mission_blocked",
]);

export const RiskTierSchema = z.enum(["low", "medium", "high", "critical"]);

export const EscalationStateSchema = z.enum(["pending", "decided", "expired", "cancelled"]);

export const EscalationResumePolicySchema = z.enum(["resume_turn", "checkpoint_park", "manual", "none"]);

export const DecisionOptionSchema = z.object({
  id: z.string().min(1),
  label: z.string().min(1),
  summary: z.string(),
  riskTier: RiskTierSchema,
  pros: z.array(z.string()),
  cons: z.array(z.string()),
  reversibility: z.enum(["reversible", "partial", "irreversible"]),
  estimatedCostUsd: z.number().nonnegative().optional(),
});

export const DecisionAssumptionSchema = z.object({
  id: z.string().min(1),
  statement: z.string().min(1),
  confidence: z.enum(["high", "medium", "low"]),
  verified: z.boolean(),
  evidenceRef: z.string().optional(),
});

export const DecisionRecommendationSchema = z.object({
  optionId: z.string().min(1),
  rationale: z.string().min(1),
  confidence: z.number().min(0).max(1),
});

export const DecisionSecondOpinionSchema = z.object({
  provider: z.string().min(1),
  model: z.string().min(1),
  preferredOptionId: z.string().min(1),
  critique: z.string(),
  blindSpots: z.array(z.string()),
  createdAt: z.number().int().nonnegative(),
});

export const DecisionReportSchema = z.object({
  evidence: z.array(z.string()),
  options: z.array(DecisionOptionSchema),
  steelman: z.record(z.string(), z.string()),
  assumptions: z.array(DecisionAssumptionSchema),
  recommendation: DecisionRecommendationSchema.nullable().optional(),
  secondOpinion: DecisionSecondOpinionSchema.nullable().optional(),
});

export const EscalationRecordSchema = z.object({
  id: z.string().min(1),
  kind: EscalationKindSchema,
  projectId: z.string().nullable().optional(),
  missionId: z.string().nullable().optional(),
  taskId: z.string().nullable().optional(),
  agentId: z.string().nullable().optional(),
  sessionId: z.string().nullable().optional(),
  riskTier: RiskTierSchema,
  title: z.string().min(1),
  summary: z.string(),
  report: DecisionReportSchema,
  state: EscalationStateSchema,
  decision: z.string().nullable().optional(),
  decidedBy: z.string().nullable().optional(),
  channel: z.string().nullable().optional(),
  nonceHash: z.string().nullable().optional(),
  resumePolicy: EscalationResumePolicySchema,
  createdAt: z.number().int().nonnegative(),
  expiresAt: z.number().int().nonnegative().nullable().optional(),
  decidedAt: z.number().int().nonnegative().nullable().optional(),
});

export const PermissionGrantScopeSchema = z.enum(["once", "session", "mission", "project"]);

export const PermissionGrantRecordSchema = z.object({
  id: z.string().min(1),
  projectId: z.string().nullable().optional(),
  missionId: z.string().nullable().optional(),
  agentId: z.string().nullable().optional(),
  permClassKey: z.string().min(1),
  commandHash: z.string().nullable().optional(),
  scope: PermissionGrantScopeSchema,
  grantedBy: z.string().nullable().optional(),
  escalationId: z.string().nullable().optional(),
  expiresAt: z.number().int().nonnegative().nullable().optional(),
  createdAt: z.number().int().nonnegative(),
});

export const ScheduleKindSchema = z.enum(["cron", "once"]);

export const ScheduleMisfirePolicySchema = z.enum(["skip", "run_once_latest", "catch_up_bounded"]);

export const ScheduleOverlapPolicySchema = z.enum(["skip_if_running", "queue", "cancel_prev"]);

export const ScheduleStatusSchema = z.enum(["active", "paused", "completed", "error"]);

export const ScheduleRunStatusSchema = z.enum(["queued", "running", "completed", "failed", "skipped", "cancelled"]);

export const ScheduleRecordSchema = z.object({
  id: z.string().min(1),
  projectId: z.string().min(1),
  name: z.string().min(1),
  kind: ScheduleKindSchema,
  cronExpr: z.string().nullable().optional(),
  runAt: z.number().int().nonnegative().nullable().optional(),
  timezone: z.string().min(1),
  misfirePolicy: ScheduleMisfirePolicySchema,
  overlapPolicy: ScheduleOverlapPolicySchema,
  maxCatchUpRuns: z.number().int().min(0),
  status: ScheduleStatusSchema,
  crewId: z.string().nullable().optional(),
  blueprintId: z.string().nullable().optional(),
  promptTemplate: z.string(),
  budgetUsd: z.number().nonnegative().nullable().optional(),
  nextRunAt: z.number().int().nonnegative().nullable().optional(),
  lastRunAt: z.number().int().nonnegative().nullable().optional(),
  lastRunStatus: ScheduleRunStatusSchema.nullable().optional(),
  lastError: z.string().nullable().optional(),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
});

export const ScheduleRunRecordSchema = z.object({
  id: z.string().min(1),
  scheduleId: z.string().min(1),
  projectId: z.string().min(1),
  missionId: z.string().nullable().optional(),
  idempotencyKey: z.string().min(1),
  scheduledFor: z.number().int().nonnegative(),
  startedAt: z.number().int().nonnegative().nullable().optional(),
  finishedAt: z.number().int().nonnegative().nullable().optional(),
  status: ScheduleRunStatusSchema,
  error: z.string().nullable().optional(),
  createdAt: z.number().int().nonnegative(),
});

export const BotProfileRecordSchema = z.object({
  id: z.string().min(1),
  name: z.string().min(1),
  role: z.string().min(1),
  description: z.string(),
  purpose: z.string().optional(),
  scope: AgentScopeSchema,
  defaultProvider: z.string().nullable().optional(),
  defaultModel: z.string().nullable().optional(),
  autonomyLevel: AutonomyLevelSchema.optional(),
  reasoningEffort: ReasoningEffortSchema.optional(),
  systemPromptSuffix: z.string().nullable().optional(),
  allowedTools: z.array(z.string()).optional(),
  boundSkillIds: z.array(z.string()).optional(),
  tasksCompleted: z.number().int().nonnegative().optional(),
  evolutionCount: z.number().int().nonnegative().optional(),
  memoryFilePath: z.string().nullable().optional(),
  sealOrder: SealOrderSchema,
  sealSvgPath: z.string().nullable().optional(),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
});

export const CrewMemberSpecSchema = z.object({
  profileId: z.string().min(1),
  roleLabel: z.string().optional(),
  count: z.number().int().positive().optional(),
});

export const CrewRecordSchema = z.object({
  id: z.string().min(1),
  projectId: z.string().nullable().optional(),
  name: z.string().min(1),
  description: z.string(),
  leadProfileId: z.string().nullable().optional(),
  members: z.array(CrewMemberSpecSchema),
  defaultFailurePolicy: FailurePolicySchema,
  defaultBudgetUsd: z.number().nonnegative().nullable().optional(),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
});

export const TaskSpecNodeSchema = z.object({
  key: z.string().min(1),
  title: z.string().min(1).max(512),
  specMd: z.string().max(65_536),
  priority: z.number().int().min(1).max(5).optional(),
  dependsOnKeys: z.array(z.string().min(1)).optional(),
  profileId: z.string().optional(),
  ownedPaths: z.array(z.string()).optional(),
  doneConditions: z.array(z.string()).optional(),
  verificationPlan: z.string().optional(),
  failurePolicy: FailurePolicySchema.optional(),
});

export const TeamBlueprintRecordSchema = z.object({
  id: z.string().min(1),
  projectId: z.string().nullable().optional(),
  name: z.string().min(1),
  description: z.string(),
  crewId: z.string().nullable().optional(),
  tasks: z.array(TaskSpecNodeSchema),
  defaultFailurePolicy: FailurePolicySchema,
  defaultBudgetUsd: z.number().nonnegative().nullable().optional(),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
});

export const ArtifactLeaseRecordSchema = z.object({
  resourceKey: z.string().min(1),
  projectId: z.string().min(1),
  taskId: z.string().min(1),
  agentId: z.string().min(1),
  leaseToken: z.string().min(1),
  acquiredAt: z.number().int().nonnegative(),
  heartbeatAt: z.number().int().nonnegative(),
  expiresAt: z.number().int().nonnegative(),
});

// --- Wave 6 Domain Schemas ---

export const EngagementRoleSchema = z.enum(["primary", "reviewer", "parallel"]);

export const ProjectEngagementStatusSchema = z.enum(["active", "completed", "archived"]);

export const ProjectEngagementRecordSchema = z.object({
  id: z.string().min(1),
  projectId: z.string().min(1),
  crewId: z.string().nullable(),
  name: z.string().min(1),
  role: EngagementRoleSchema,
  leadAgentId: z.string().nullable(),
  status: ProjectEngagementStatusSchema,
  worktreePrefix: z.string().nullable(),
  allowPeerDirectComplete: z.boolean(),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
});

export const BotFeedbackSourceRoleSchema = z.enum(["user", "main_agent", "project_manager", "cross_team"]);

export const BotFeedbackRatingSchema = z.enum(["positive", "constructive", "corrective"]);

export const BotFeedbackRecordSchema = z.object({
  id: z.string().min(1),
  profileId: z.string().min(1),
  agentId: z.string().nullable(),
  projectId: z.string().nullable(),
  engagementId: z.string().nullable(),
  taskId: z.string().nullable(),
  sourceRole: BotFeedbackSourceRoleSchema,
  sourceAgentId: z.string().nullable(),
  rating: BotFeedbackRatingSchema,
  feedbackMd: z.string(),
  appliedEvolutionId: z.string().nullable(),
  createdAt: z.number().int().nonnegative(),
});

export const BotEvolutionSnapshotSchema = z.object({
  botMemoryMd: z.string(),
  systemPromptSuffix: z.string().nullable(),
  boundSkillIds: z.array(z.string()),
});

export const BotEvolutionTriggerKindSchema = z.enum(["task_completed", "feedback", "rollback"]);

export const BotEvolutionRecordSchema = z.object({
  id: z.string().min(1),
  profileId: z.string().min(1),
  triggerKind: BotEvolutionTriggerKindSchema,
  triggerRefId: z.string().nullable(),
  summary: z.string(),
  prevSnapshot: BotEvolutionSnapshotSchema,
  nextSnapshot: BotEvolutionSnapshotSchema,
  scannerSafe: z.boolean(),
  regressionFlagged: z.boolean(),
  rolledBackAt: z.number().int().nonnegative().nullable(),
  createdAt: z.number().int().nonnegative(),
});

export const CrossTeamAuditStatusSchema = z.enum(["queued", "running", "passed", "changes_requested"]);

export const CrossTeamAuditRecordSchema = z.object({
  id: z.string().min(1),
  projectId: z.string().min(1),
  builderEngagementId: z.string().min(1),
  reviewerEngagementId: z.string().min(1),
  scopeSummary: z.string(),
  status: CrossTeamAuditStatusSchema,
  verdict: z.string().nullable(),
  findingsMd: z.string(),
  feedbackDispatched: z.boolean(),
  createdAt: z.number().int().nonnegative(),
  updatedAt: z.number().int().nonnegative(),
});

export const HtirSpanRecordSchema = z.object({
  id: z.string().min(1),
  traceId: z.string().min(1),
  parentSpanId: z.string().nullable(),
  projectId: z.string().nullable(),
  missionId: z.string().nullable(),
  taskId: z.string().nullable(),
  agentId: z.string().nullable(),
  sessionId: z.string().nullable(),
  profileId: z.string().nullable(),
  engagementId: z.string().nullable(),
  evolutionId: z.string().nullable(),
  name: z.string().min(1),
  kind: z.string().min(1),
  status: z.string().min(1),
  startTs: z.number().int().nonnegative(),
  endTs: z.number().int().nonnegative().nullable(),
  attributes: z.record(z.string(), z.unknown()),
});

export const BotPerformanceMetricsSchema = z.object({
  profileId: z.string().min(1),
  totalTasks: z.number().int().nonnegative(),
  completedTasks: z.number().int().nonnegative(),
  verifiedPassCount: z.number().int().nonnegative(),
  verifiedFailCount: z.number().int().nonnegative(),
  verifiedPassRate: z.number().min(0).max(1),
  avgRetries: z.number().nonnegative(),
  totalToolCalls: z.number().int().nonnegative(),
  failedToolCalls: z.number().int().nonnegative(),
  toolErrorRate: z.number().min(0).max(1),
  avgTurnLatencyMs: z.number().nonnegative(),
  totalCostUsd: z.number().nonnegative(),
  recentFailurePatterns: z.array(z.string()),
});

// --- Typed WebSocket RPC Command Schema ---

export const RpcCommandSchema: z.ZodType<RpcCommand> = z.discriminatedUnion("type", [
  z.object({
    commandId: z.string().max(128),
    type: z.literal("chat.send"),
    text: z.string().min(1).max(65_536),
    projectId: z.string().optional(),
    reasoningEffort: ReasoningEffortSchema.optional(),
    autonomyLevel: AutonomyLevelSchema.optional(),
  }),
  z.object({
    commandId: z.string().max(128),
    type: z.literal("project.create"),
    name: z.string().min(1).max(160),
    slug: z.string().optional(),
    externalRepoPath: z.string().optional(),
    seedDemoArtifacts: z.boolean().optional(),
    verifyChecks: z.array(VerifyCheckSchema).optional(),
  }),
  z.object({
    commandId: z.string().max(128),
    type: z.literal("project.archive"),
    projectId: z.string().min(1),
    status: z.enum(["active", "paused", "archived"]),
  }),
  z.object({
    commandId: z.string().max(128),
    type: z.literal("bot.spawn"),
    projectId: z.string(),
    name: z.string().min(1).max(120),
    scope: AgentScopeSchema.default("peer"),
    provider: z.string().optional(),
    model: z.string().optional(),
    taskId: z.string().optional(),
    parentAgentId: z.string().optional(),
    profileId: z.string().min(1).optional(),
    engagementId: z.string().min(1).optional(),
    autonomyLevel: AutonomyLevelSchema.optional(),
    reasoningEffort: ReasoningEffortSchema.optional(),
  }),
  z.object({
    commandId: z.string().max(128),
    type: z.literal("bot.pause"),
    agentId: z.string(),
  }),
  z.object({
    commandId: z.string().max(128),
    type: z.literal("bot.stop"),
    agentId: z.string(),
  }),
  z.object({
    commandId: z.string().max(128),
    type: z.literal("bot.resume"),
    agentId: z.string().min(1),
  }),
  z.object({
    commandId: z.string().max(128),
    type: z.literal("bot.update_model"),
    agentId: z.string().min(1),
    provider: z.string().min(1),
    model: z.string().min(1),
  }),
  z.object({
    commandId: z.string().max(128),
    type: z.literal("bot.message"),
    projectId: z.string().min(1),
    agentId: z.string().min(1),
    message: z.string().min(1).max(65_536),
    senderAgentId: z.string().optional(),
    senderRole: z.enum(["user", "orchestrator"]).optional(),
  }),
  z.object({
    commandId: z.string().max(128),
    type: z.literal("permission.respond"),
    permissionId: z.string().min(1),
    decision: PermissionDecisionSchema,
  }),
  z.object({
    commandId: z.string().max(128),
    type: z.literal("steer.submit"),
    projectId: z.string(),
    engagementId: z.string().min(1).optional(),
    message: z.string().min(1).max(65_536),
    reasoningEffort: ReasoningEffortSchema.optional(),
    autonomyLevel: AutonomyLevelSchema.optional(),
  }),
  z.object({
    commandId: z.string().max(128),
    type: z.literal("task.create"),
    projectId: z.string(),
    title: z.string().min(1).max(512),
    specMd: z.string().max(65_536).default(""),
    priority: z.number().int().min(1).max(5).default(3),
    dependsOn: z.array(z.string().min(1)).optional(),
    engagementId: z.string().min(1).optional(),
  }),
  z.object({
    commandId: z.string().max(128),
    type: z.literal("task.dispatch"),
    projectId: z.string(),
    taskId: z.string(),
    agentId: z.string().optional(),
    autonomous: z.boolean().optional(),
    explicitOverride: ExplicitRouteOverrideSchema.optional(),
  }),
  z.object({
    commandId: z.string().max(128),
    type: z.literal("task.verify"),
    projectId: z.string(),
    taskId: z.string(),
    checks: z.array(z.string().min(1)).max(8).optional(),
  }),
  z.object({
    commandId: z.string().max(128),
    type: z.literal("task.merge"),
    projectId: z.string().min(1),
    taskId: z.string().min(1),
    strategy: z.enum(["squash", "merge_commit"]).default("squash"),
    commitMessage: z.string().optional(),
    overrideReason: z.string().optional(),
  }),
  z.object({
    commandId: z.string().max(128),
    type: z.literal("annotation.create"),
    projectId: z.string(),
    anchor: AnnotationAnchorSchema,
    comment: z.string().min(1).max(8_192),
    snapshotDataUrl: z.string().max(2_500_000).optional(),
    requestFixNow: z.boolean().default(true),
  }),
  z.object({
    commandId: z.string().max(128),
    type: z.literal("annotation.resolve"),
    annotationId: z.string(),
    status: AnnotationStatusSchema,
  }),
  z.object({
    commandId: z.string().max(128),
    type: z.literal("session.resolve_unknown"),
    admissionId: z.string(),
    expectedGeneration: z.number().int().positive(),
  }),
  z.object({
    commandId: z.string().max(128),
    type: z.literal("debate.open"),
    projectId: z.string(),
    engagementId: z.string().min(1).optional(),
    taskId: z.string().optional(),
    topic: z.string().min(1).max(200),
    reason: z.string().min(1).max(1000),
    participantAgentIds: z.array(z.string().min(1)).min(1).max(6),
    maxRounds: z.number().int().min(1).max(10).optional(),
  }),
  z.object({
    commandId: z.string().max(128),
    type: z.literal("debate.post"),
    debateId: z.string(),
    agentId: z.string(),
    position: z.string().min(1).max(4000),
    evidence: z.string().max(4000).optional(),
  }),
  z.object({
    commandId: z.string().max(128),
    type: z.literal("debate.resolve"),
    debateId: z.string(),
    decision: z.string().min(1).max(4000),
    resolvedByAgentId: z.string().optional(),
  }),
  z.object({
    commandId: z.string().max(128),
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
    commandId: z.string().max(128),
    type: z.literal("selfmod.verify"),
    proposalId: z.string(),
  }),
  z.object({
    commandId: z.string().max(128),
    type: z.literal("selfmod.promote"),
    proposalId: z.string(),
  }),
  z.object({
    commandId: z.string().max(128),
    type: z.literal("selfmod.rollback"),
    proposalId: z.string(),
    reason: z.string().max(500).optional(),
  }),
  z.object({
    commandId: z.string().max(128),
    type: z.literal("config.update"),
    patchJson: z.string().min(1).max(262_144),
  }),
  z.object({
    commandId: z.string().max(128),
    type: z.literal("routing.set_override"),
    projectId: z.string().min(1),
    intent: z.string().min(1),
    target: RouteTargetSchema.nullable(),
  }),
  z.object({
    commandId: z.string().max(128),
    type: z.literal("memory.l1.get"),
    target: MemoryL1TargetSchema,
    projectId: z.string().optional(),
  }),
  z.object({
    commandId: z.string().max(128),
    type: z.literal("memory.l1.update"),
    target: MemoryL1TargetSchema,
    projectId: z.string().optional(),
    content: z.string().max(400_000),
  }),
  z.object({
    commandId: z.string().max(128),
    type: z.literal("checkpoint.list"),
    projectId: z.string().min(1),
    agentId: z.string().optional(),
  }),
  z.object({
    commandId: z.string().max(128),
    type: z.literal("checkpoint.rollback"),
    projectId: z.string().min(1),
    checkpointId: z.string().min(1),
  }),
  z.object({
    commandId: z.string().max(128),
    type: z.literal("inbox.dismiss"),
    noticeId: z.string().min(1),
  }),
  z.object({
    commandId: z.string().max(128),
    type: z.literal("budget.set"),
    scopeType: BudgetScopeTypeSchema,
    scopeId: z.string().min(1),
    softUsd: z.number().nonnegative().nullable().optional(),
    hardUsd: z.number().nonnegative().nullable().optional(),
    maxTurns: z.number().int().positive().nullable().optional(),
    maxByosCallsPerHour: z.number().int().positive().nullable().optional(),
    killSwitch: z.boolean().optional(),
  }),
  z.object({
    commandId: z.string().max(128),
    type: z.literal("budget.kill_switch"),
    enabled: z.boolean(),
    scopeType: BudgetScopeTypeSchema.optional(),
    scopeId: z.string().min(1).optional(),
    reason: z.string().max(500).optional(),
  }),
  z.object({
    commandId: z.string().max(128),
    type: z.literal("budget.summary"),
    projectId: z.string().optional(),
    missionId: z.string().optional(),
  }),
  z.object({
    commandId: z.string().max(128),
    type: z.literal("escalation.respond"),
    escalationId: z.string().min(1),
    decision: z.string().min(1).max(512),
    customReply: z.string().max(4000).optional(),
    decidedBy: z.string().max(128).optional(),
    channel: z.string().max(64).optional(),
  }),
  z.object({
    commandId: z.string().max(128),
    type: z.literal("escalation.decide"),
    escalationId: z.string().min(1),
    decision: z.string().min(1).max(512),
    customReply: z.string().max(4000).optional(),
    decidedBy: z.string().max(128).optional(),
    channel: z.string().max(64).optional(),
  }),
  z.object({
    commandId: z.string().max(128),
    type: z.literal("escalation.snooze"),
    escalationId: z.string().min(1),
    snoozeMs: z.number().int().min(1_000).max(7 * 24 * 60 * 60 * 1000).optional(),
    snoozeUntil: z.number().int().positive().optional(),
    reason: z.string().max(500).optional(),
  }),
  z.object({
    commandId: z.string().max(128),
    type: z.literal("escalation.second_opinion"),
    escalationId: z.string().min(1),
    provider: z.string().min(1).optional(),
    model: z.string().min(1).optional(),
  }),
  z.object({
    commandId: z.string().max(128),
    type: z.literal("schedule.create"),
    projectId: z.string().min(1),
    name: z.string().min(1).max(160),
    kind: ScheduleKindSchema,
    cronExpr: z.string().max(120).optional(),
    runAt: z.number().int().nonnegative().optional(),
    timezone: z.string().min(1).max(64).optional(),
    misfirePolicy: ScheduleMisfirePolicySchema.optional(),
    overlapPolicy: ScheduleOverlapPolicySchema.optional(),
    maxCatchUpRuns: z.number().int().min(0).max(20).optional(),
    crewId: z.string().optional(),
    blueprintId: z.string().optional(),
    promptTemplate: z.string().min(1).max(65_536),
    budgetUsd: z.number().nonnegative().optional(),
  }),
  z.object({
    commandId: z.string().max(128),
    type: z.literal("schedule.update"),
    scheduleId: z.string().min(1),
    name: z.string().min(1).max(160).optional(),
    cronExpr: z.string().max(120).nullable().optional(),
    runAt: z.number().int().nonnegative().nullable().optional(),
    timezone: z.string().min(1).max(64).optional(),
    misfirePolicy: ScheduleMisfirePolicySchema.optional(),
    overlapPolicy: ScheduleOverlapPolicySchema.optional(),
    maxCatchUpRuns: z.number().int().min(0).max(20).optional(),
    status: ScheduleStatusSchema.optional(),
    crewId: z.string().nullable().optional(),
    blueprintId: z.string().nullable().optional(),
    promptTemplate: z.string().min(1).max(65_536).optional(),
    budgetUsd: z.number().nonnegative().nullable().optional(),
  }),
  z.object({
    commandId: z.string().max(128),
    type: z.literal("schedule.pause"),
    scheduleId: z.string().min(1),
    paused: z.boolean().optional(),
  }),
  z.object({
    commandId: z.string().max(128),
    type: z.literal("schedule.delete"),
    scheduleId: z.string().min(1),
  }),
  z.object({
    commandId: z.string().max(128),
    type: z.literal("schedule.trigger_now"),
    scheduleId: z.string().min(1),
  }),
  z.object({
    commandId: z.string().max(128),
    type: z.literal("profile.create"),
    name: z.string().min(1).max(120),
    role: z.string().min(1).max(120),
    description: z.string().max(2000).optional(),
    purpose: z.string().max(4000).optional(),
    scope: AgentScopeSchema.optional(),
    defaultProvider: z.string().min(1).optional(),
    defaultModel: z.string().min(1).optional(),
    providerInstanceId: z.string().min(1).max(128).optional(),
    harness: ProviderInstanceDriverSchema.optional(),
    autonomyLevel: AutonomyLevelSchema.optional(),
    reasoningEffort: ReasoningEffortSchema.optional(),
    systemPromptSuffix: z.string().max(16_384).optional(),
    allowedTools: z.array(z.string().min(1)).optional(),
    boundSkillIds: z.array(z.string().min(1)).optional(),
    disabledSkills: z.array(z.string().min(1)).optional(),
    boundMcpServerIds: z.array(z.string().min(1)).optional(),
    sealOrder: SealOrderSchema.optional(),
    sealSvgPath: z.string().max(256).optional(),
  }),
  z.object({
    commandId: z.string().max(128),
    type: z.literal("profile.list"),
  }),
  z.object({
    commandId: z.string().max(128),
    type: z.literal("profile.update"),
    profileId: z.string().min(1),
    name: z.string().min(1).max(120).optional(),
    role: z.string().min(1).max(120).optional(),
    description: z.string().max(2000).optional(),
    purpose: z.string().max(4000).optional(),
    scope: AgentScopeSchema.optional(),
    defaultProvider: z.string().min(1).nullable().optional(),
    defaultModel: z.string().min(1).nullable().optional(),
    providerInstanceId: z.string().min(1).max(128).nullable().optional(),
    harness: ProviderInstanceDriverSchema.nullable().optional(),
    autonomyLevel: AutonomyLevelSchema.optional(),
    reasoningEffort: ReasoningEffortSchema.optional(),
    systemPromptSuffix: z.string().max(16_384).nullable().optional(),
    allowedTools: z.array(z.string().min(1)).nullable().optional(),
    boundSkillIds: z.array(z.string().min(1)).optional(),
    disabledSkills: z.array(z.string().min(1)).nullable().optional(),
    boundMcpServerIds: z.array(z.string().min(1)).optional(),
    sealOrder: SealOrderSchema.optional(),
    sealSvgPath: z.string().max(256).nullable().optional(),
  }),
  z.object({
    commandId: z.string().max(128),
    type: z.literal("profile.delete"),
    profileId: z.string().min(1),
  }),
  z.object({
    commandId: z.string().max(128),
    type: z.literal("profile.bind_skill"),
    profileId: z.string().min(1),
    skillId: z.string().min(1),
    priority: z.number().int().optional(),
  }),
  z.object({
    commandId: z.string().max(128),
    type: z.literal("profile.unbind_skill"),
    profileId: z.string().min(1),
    skillId: z.string().min(1),
  }),
  z.object({
    commandId: z.string().max(128),
    type: z.literal("profile.get_memory"),
    profileId: z.string().min(1),
  }),
  z.object({
    commandId: z.string().max(128),
    type: z.literal("profile.update_memory"),
    profileId: z.string().min(1),
    content: z.string().max(400_000),
  }),
  z.object({
    commandId: z.string().max(128),
    type: z.literal("profile.feedback"),
    profileId: z.string().min(1),
    agentId: z.string().min(1).optional(),
    projectId: z.string().min(1).optional(),
    engagementId: z.string().min(1).optional(),
    taskId: z.string().min(1).optional(),
    sourceRole: BotFeedbackSourceRoleSchema.optional(),
    sourceAgentId: z.string().min(1).optional(),
    rating: BotFeedbackRatingSchema,
    feedbackMd: z.string().min(1).max(32_000),
    applyEvolution: z.boolean().optional(),
  }),
  z.object({
    commandId: z.string().max(128),
    type: z.literal("profile.rollback_evolution"),
    profileId: z.string().min(1),
    evolutionId: z.string().min(1),
    reason: z.string().max(500).optional(),
  }),
  z.object({
    commandId: z.string().max(128),
    type: z.literal("crew.create"),
    projectId: z.string().min(1).optional(),
    name: z.string().min(1).max(120),
    description: z.string().max(2000).optional(),
    leadProfileId: z.string().min(1).optional(),
    members: z.array(CrewMemberSpecSchema).min(1),
    defaultFailurePolicy: FailurePolicySchema.optional(),
    defaultBudgetUsd: z.number().nonnegative().optional(),
  }),
  z.object({
    commandId: z.string().max(128),
    type: z.literal("crew.list"),
    projectId: z.string().min(1).optional(),
  }),
  z.object({
    commandId: z.string().max(128),
    type: z.literal("crew.update"),
    crewId: z.string().min(1),
    projectId: z.string().min(1).nullable().optional(),
    name: z.string().min(1).max(120).optional(),
    description: z.string().max(2000).optional(),
    leadProfileId: z.string().min(1).nullable().optional(),
    members: z.array(CrewMemberSpecSchema).min(1).optional(),
    defaultFailurePolicy: FailurePolicySchema.optional(),
    defaultBudgetUsd: z.number().nonnegative().nullable().optional(),
  }),
  z.object({
    commandId: z.string().max(128),
    type: z.literal("crew.delete"),
    crewId: z.string().min(1),
  }),
  z.object({
    commandId: z.string().max(128),
    type: z.literal("engagement.assign"),
    projectId: z.string().min(1),
    engagementId: z.string().min(1).optional(),
    crewId: z.string().min(1).nullable().optional(),
    name: z.string().min(1).max(160),
    role: EngagementRoleSchema.optional(),
    leadAgentId: z.string().min(1).nullable().optional(),
    worktreePrefix: z.string().max(128).nullable().optional(),
    allowPeerDirectComplete: z.boolean().optional(),
  }),
  z.object({
    commandId: z.string().max(128),
    type: z.literal("engagement.list"),
    projectId: z.string().min(1).optional(),
  }),
  z.object({
    commandId: z.string().max(128),
    type: z.literal("engagement.complete"),
    engagementId: z.string().min(1),
    status: z.enum(["completed", "archived"]).optional(),
  }),
  z.object({
    commandId: z.string().max(128),
    type: z.literal("engagement.cross_check"),
    projectId: z.string().min(1),
    builderEngagementId: z.string().min(1),
    reviewerEngagementId: z.string().min(1).optional(),
    scopeSummary: z.string().max(16_384).optional(),
  }),
  z.object({
    commandId: z.string().max(128),
    type: z.literal("bot.new_context"),
    agentId: z.string().min(1),
    preserveSummary: z.boolean().optional(),
    reason: z.string().max(500).optional(),
  }),
  z.object({
    commandId: z.string().max(128),
    type: z.literal("task.request"),
    projectId: z.string().min(1),
    engagementId: z.string().min(1).optional(),
    requestedByAgentId: z.string().min(1),
    title: z.string().min(1).max(512),
    specMd: z.string().max(65_536).optional(),
    priority: z.number().int().min(1).max(5).optional(),
    dependsOn: z.array(z.string().min(1)).optional(),
  }),
  z.object({
    commandId: z.string().max(128),
    type: z.literal("task.triage_request"),
    projectId: z.string().min(1),
    taskId: z.string().min(1),
    decision: z.enum(["approved", "rejected"]),
    triageNote: z.string().max(4000).optional(),
    assignAgentId: z.string().min(1).optional(),
  }),
  z.object({
    commandId: z.string().max(128),
    type: z.literal("task.complete"),
    projectId: z.string().min(1),
    taskId: z.string().min(1),
    agentId: z.string().min(1).optional(),
    summary: z.string().max(16_384).optional(),
    handoffPath: z.string().max(1024).optional(),
  }),
  z.object({
    commandId: z.string().max(128),
    type: z.literal("mission.quick_run"),
    projectId: z.string().min(1),
    goal: z.string().min(1).max(65_536),
    profileId: z.string().min(1).optional(),
    engagementId: z.string().min(1).optional(),
    provider: z.string().min(1).optional(),
    model: z.string().min(1).optional(),
    autonomyLevel: AutonomyLevelSchema.optional(),
    reasoningEffort: ReasoningEffortSchema.optional(),
    budgetUsd: z.number().nonnegative().optional(),
  }),
  z.object({
    commandId: z.string().max(128),
    type: z.literal("mission.blueprint_spawn"),
    projectId: z.string().min(1),
    blueprintId: z.string().min(1).optional(),
    crewId: z.string().min(1).optional(),
    engagementId: z.string().min(1).optional(),
    goal: z.string().min(1).max(65_536),
    tasks: z.array(TaskSpecNodeSchema).optional(),
    budgetUsd: z.number().nonnegative().optional(),
    failurePolicy: FailurePolicySchema.optional(),
    autonomyLevel: AutonomyLevelSchema.optional(),
    reasoningEffort: ReasoningEffortSchema.optional(),
  }),
  z.object({
    commandId: z.string().max(128),
    type: z.literal("preview.start"),
    projectId: z.string().min(1),
    command: z.string().max(4096).optional(),
    url: z.string().max(2048).optional(),
    port: z.number().int().min(1).max(65535).optional(),
    cwd: z.string().max(2048).optional(),
    mode: z.enum(["embed", "stream"]).optional(),
  }),
  z.object({
    commandId: z.string().max(128),
    type: z.literal("preview.stop"),
    projectId: z.string().min(1),
    sessionId: z.string().min(1).optional(),
  }),
  z.object({
    commandId: z.string().max(128),
    type: z.literal("preview.status"),
    projectId: z.string().min(1),
    logsCursor: z.number().int().nonnegative().optional(),
  }),
  z.object({
    commandId: z.string().max(128),
    type: z.literal("preview.visual_qa"),
    projectId: z.string().min(1),
    taskId: z.string().min(1).optional(),
    url: z.string().max(2048).optional(),
    route: z.string().max(2048).optional(),
    viewports: z.array(z.enum(["desktop", "mobile"])).min(1).max(2).optional(),
    label: z.string().max(256).optional(),
  }),
  z.object({
    commandId: z.string().max(128),
    type: z.literal("preview.inspect_at"),
    projectId: z.string().min(1),
    url: z.string().max(2048).optional(),
    x: z.number(),
    y: z.number(),
    viewport: z.object({ width: z.number().positive(), height: z.number().positive() }).optional(),
    selector: z.string().max(1024).optional(),
  }),
  z.object({
    commandId: z.string().max(128),
    type: z.literal("preview.whatif_apply"),
    projectId: z.string().min(1),
    edit: ElementGroundedEditSchema,
    instruction: z.string().max(65_536).optional(),
    agentId: z.string().min(1).optional(),
  }),
  z.object({
    commandId: z.string().max(128),
    type: z.literal("skill.list"),
    category: z.string().max(128).optional(),
    enabledOnly: z.boolean().optional(),
    query: z.string().max(512).optional(),
  }),
  z.object({
    commandId: z.string().max(128),
    type: z.literal("skill.create"),
    slug: z.string().max(128).optional(),
    name: z.string().max(200).optional(),
    description: z.string().max(2000).optional(),
    category: z.string().max(128).optional(),
    contentMd: z.string().min(1).max(262_144),
    source: SkillSourceSchema.optional(),
    enabled: z.boolean().optional(),
    metadata: z.record(z.string(), z.unknown()).optional(),
  }),
  z.object({
    commandId: z.string().max(128),
    type: z.literal("skill.update"),
    idOrSlug: z.string().min(1).max(128),
    name: z.string().max(200).optional(),
    description: z.string().max(2000).optional(),
    category: z.string().max(128).optional(),
    contentMd: z.string().min(1).max(262_144).optional(),
    enabled: z.boolean().optional(),
    metadata: z.record(z.string(), z.unknown()).optional(),
  }),
  z.object({
    commandId: z.string().max(128),
    type: z.literal("skill.toggle"),
    idOrSlug: z.string().min(1).max(128),
    enabled: z.boolean(),
  }),
  z.object({
    commandId: z.string().max(128),
    type: z.literal("skill.delete"),
    idOrSlug: z.string().min(1).max(128),
  }),
  z.object({
    commandId: z.string().max(128),
    type: z.literal("skill.forge_from_task"),
    taskId: z.string().min(1).max(128),
    slug: z.string().max(128).optional(),
    autoPromote: z.boolean().optional(),
    authorAgentId: z.string().min(1).max(128).optional(),
  }),
  z.object({
    commandId: z.string().max(128),
    type: z.literal("skill.scan"),
    contentMd: z.string().max(262_144),
    slug: z.string().max(128).optional(),
  }),
  z.object({
    commandId: z.string().max(128),
    type: z.literal("team_chat.send"),
    projectId: z.string().min(1),
    engagementId: z.string().min(1),
    text: z.string().min(1).max(65_536),
    senderAgentId: z.string().min(1).optional(),
    senderName: z.string().max(128).optional(),
    reasoningEffort: ReasoningEffortSchema.optional(),
    autonomyLevel: AutonomyLevelSchema.optional(),
  }),
  z.object({
    commandId: z.string().max(128),
    type: z.literal("team_chat.history"),
    projectId: z.string().min(1),
    engagementId: z.string().min(1),
    limit: z.number().int().min(1).max(500).optional(),
  }),
  z.object({
    commandId: z.string().max(128),
    type: z.literal("team.pm_message"),
    projectId: z.string().min(1),
    fromAgentId: z.string().min(1),
    toEngagementId: z.string().min(1).optional(),
    toAgentId: z.string().min(1).optional(),
    subject: z.string().max(256).optional(),
    message: z.string().min(1).max(65_536),
    triggerTurn: z.boolean().optional(),
    hopCount: z.number().int().min(0).max(20).optional(),
  }),
  z.object({
    commandId: z.string().max(128),
    type: z.literal("merge_queue.enqueue"),
    projectId: z.string().min(1),
    taskId: z.string().min(1),
    strategy: z.enum(["squash", "merge_commit"]).optional(),
    commitMessage: z.string().max(512).optional(),
    overrideReason: z.string().max(1000).optional(),
  }),
  z.object({
    commandId: z.string().max(128),
    type: z.literal("merge_queue.status"),
    projectId: z.string().min(1),
  }),
  z.object({
    commandId: z.string().max(128),
    type: z.literal("task.cancel"),
    projectId: z.string().min(1),
    taskId: z.string().min(1),
    reason: z.string().max(1000).optional(),
  }),
  z.object({
    commandId: z.string().max(128),
    type: z.literal("provider_instance.list"),
  }),
  z.object({
    commandId: z.string().max(128),
    type: z.literal("provider_instance.upsert"),
    id: z.string().min(1).max(128).optional(),
    label: z.string().min(1).max(160),
    driver: ProviderInstanceDriverSchema,
    command: z.string().max(512).nullable().optional(),
    args: z.array(z.string().max(512)).max(64).optional(),
    configDir: z.string().max(1024).nullable().optional(),
    defaultModel: z.string().max(200).nullable().optional(),
    providerKey: z.string().max(128).nullable().optional(),
    authMode: ProviderInstanceAuthModeSchema.optional(),
    envOverrides: z.record(z.string(), z.string()).optional(),
  }),
  z.object({
    commandId: z.string().max(128),
    type: z.literal("provider_instance.delete"),
    id: z.string().min(1).max(128),
  }),
  z.object({
    commandId: z.string().max(128),
    type: z.literal("provider_instance.test"),
    id: z.string().min(1).max(128),
  }),
  z.object({
    commandId: z.string().max(128),
    type: z.literal("mcp.list"),
  }),
  z.object({
    commandId: z.string().max(128),
    type: z.literal("mcp.upsert"),
    id: z.string().min(1).max(128).optional(),
    name: z.string().min(1).max(128),
    transport: McpServerTransportSchema,
    command: z.string().max(512).nullable().optional(),
    args: z.array(z.string().max(512)).max(64).optional(),
    url: z.string().max(1024).nullable().optional(),
    env: z.record(z.string(), z.string()).optional(),
    headers: z.record(z.string(), z.string()).optional(),
    secretRefs: z.record(z.string(), z.string()).optional(),
    enabled: z.boolean().optional(),
  }),
  z.object({
    commandId: z.string().max(128),
    type: z.literal("mcp.delete"),
    id: z.string().min(1).max(128),
  }),
  z.object({
    commandId: z.string().max(128),
    type: z.literal("mcp.test"),
    id: z.string().min(1).max(128),
  }),
  z.object({
    commandId: z.string().max(128),
    type: z.literal("mcp.bind_bot"),
    profileId: z.string().min(1).max(128),
    serverId: z.string().min(1).max(128),
    bound: z.boolean(),
  }),
]);
