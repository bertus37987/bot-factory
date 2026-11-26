import { z } from "zod";
import type { HubConfig, RpcCommand } from "./types";

// --- Hub & Provider Config Schemas ---

export const RuntimeKindSchema = z.enum(["native_http", "acp_stdio", "cli_stream"]);

export const ProviderProtocolSchema = z.enum(["openai_compatible", "google_gemini", "anthropic"]);

export const CliStreamAdapterSchema = z.enum(["claude", "codex"]);

export const AutonomyLevelSchema = z.enum(["spec", "low", "medium", "high"]);

export const ReasoningEffortSchema = z.enum(["low", "medium", "high", "max"]);

export const SubagentModeSchema = z.enum(["readonly", "code"]);

export const ModelEntrySchema = z.object({
  id: z.string().min(1),
  capabilities: z.array(z.string()).default([]),
  tier: z.enum(["flagship", "balanced", "fast"]).default("balanced"),
});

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
  "verified",
  "merged",
  "blocked",
]);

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

export const AnnotationAnchorSchema = z.discriminatedUnion("kind", [
  DocAnchorSchema,
  ImageAnchorSchema,
  Model3DAnchorSchema,
]);

export const VerifyCheckSchema = z.object({
  name: z.string().min(1),
  cmd: z.string().min(1),
  timeoutMs: z.number().int().positive().optional(),
});

export const PermissionDecisionSchema = z.enum(["allow_once", "allow_session", "deny"]);

export const MemoryL1TargetSchema = z.enum(["user", "global", "project"]);

export const TeamGoalStatusSchema = z.enum(["active", "completed", "blocked"]);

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
  }),
  z.object({
    commandId: z.string().max(128),
    type: z.literal("task.dispatch"),
    projectId: z.string(),
    taskId: z.string(),
    agentId: z.string().optional(),
    autonomous: z.boolean().optional(),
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
]);
