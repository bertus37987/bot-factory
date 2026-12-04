// --- Hub & Provider Config ---

export type RuntimeKind = "native_http" | "acp_stdio" | "cli_stream";

export type ProviderProtocol = "openai_compatible" | "google_gemini" | "anthropic";

export type CliStreamAdapter = "claude" | "codex" | "gemini" | "opencode" | "antigravity";

export type ProviderInstanceDriver =
  | "claude_cli"
  | "codex_cli"
  | "gemini_cli"
  | "opencode_cli"
  | "acp_stdio"
  | "native_http";

export type ProviderInstanceAuthMode = "cli_login" | "api_key";

export type ProviderInstanceAuthStatus = "unknown" | "ready" | "login_required" | "missing_binary" | "error";

export interface ProviderInstanceConfig {
  id: string;
  label: string;
  driver: ProviderInstanceDriver;
  command?: string | null;
  args?: string[];
  configDir?: string | null;
  defaultModel?: string | null;
  providerKey?: string | null;
  authMode: ProviderInstanceAuthMode;
  authStatus: ProviderInstanceAuthStatus;
  envOverrides?: Record<string, string>;
  createdAt: number;
  updatedAt: number;
}

export interface ExplicitRouteOverride {
  providerInstanceId?: string;
  harness?: ProviderInstanceDriver | CliStreamAdapter;
  provider?: string;
  model?: string;
}

export type McpServerTransport = "stdio" | "http" | "sse";

export interface McpToolSchemaEntry {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
}

export interface McpServerConfigRecord {
  id: string;
  name: string;
  transport: McpServerTransport;
  command?: string | null;
  args?: string[];
  url?: string | null;
  env?: Record<string, string>;
  headers?: Record<string, string>;
  /** Maps env/header key -> secret key name stored in Bot Factory secrets store (never plaintext in SQLite). */
  secretRefs?: Record<string, string>;
  enabled: boolean;
  cachedTools?: McpToolSchemaEntry[];
  lastTestedAt?: number | null;
  lastStatus?: "ok" | "error" | "unknown";
  lastError?: string | null;
  createdAt: number;
  updatedAt: number;
}

export type AutonomyLevel = "spec" | "low" | "medium" | "high";

export type ReasoningEffort = "low" | "medium" | "high" | "max";

export type SubagentMode = "readonly" | "code";

export type BillingMode = "byok_metered" | "byos_subscription" | "local_free";

export interface ModelPricing {
  inputPer1M: number;
  outputPer1M: number;
  cacheReadPer1M?: number;
  cacheWritePer1M?: number;
}

export interface ModelEntry {
  id: string;
  capabilities: string[];
  tier: "flagship" | "balanced" | "fast";
  pricing?: ModelPricing;
}

export interface ProviderConfig {
  runtime: RuntimeKind;
  protocol?: ProviderProtocol;
  adapter?: CliStreamAdapter;
  billingMode?: BillingMode;
  baseUrl?: string;
  apiKeyEnv?: string;
  command?: string;
  args?: string[];
  env?: Record<string, string>;
  embeddingModel?: string;
  models: Record<string, ModelEntry>;
}

export interface RouteTarget {
  provider: string;
  model: string;
}

export interface L1FileSpec {
  file: string;
  maxChars: number;
}

export interface SkillIndexCaps {
  maxEntries: number;
  maxDescChars: number;
  maxTotalBytes: number;
}

export type SkillSource = "local" | "forge" | "builtin" | "remote";

export interface SkillRecord {
  id: string;
  slug: string;
  name: string;
  description: string;
  category: string;
  contentMd: string;
  source: SkillSource;
  enabled: boolean;
  metadata: Record<string, unknown>;
  createdAt: number;
  updatedAt: number;
}

export interface SkillEventRecord {
  id: string;
  skillId: string;
  eventType: string;
  projectId?: string | null;
  agentId?: string | null;
  taskId?: string | null;
  detail: Record<string, unknown>;
  createdAt: number;
}

export interface SkillScanFinding {
  code: string;
  severity: "error" | "warn";
  message: string;
  line?: number;
}

export interface SkillScanResult {
  safe: boolean;
  findings: SkillScanFinding[];
  frontmatter?: {
    name: string;
    description: string;
    category?: string;
    version?: string;
  };
}

export interface HubConfig {
  version: string;
  hub: {
    rootDir: string;
    host: "127.0.0.1";
    port: number;
    dbPath: string;
    secretsEnvPath: string;
    defaultProjectsDir: string;
  };
  providers: Record<string, ProviderConfig>;
  routing: {
    policy: "task_adaptive" | "manual";
    allowPerProjectOverride: boolean;
    allowPerTaskOverride: boolean;
    defaultsByIntent: Record<string, RouteTarget>;
    crossFamilyVerification: boolean;
  };
  memory: {
    provider: string;
    l1Files: {
      globalUser: L1FileSpec;
      globalMemory: L1FileSpec;
      projectMemory: L1FileSpec;
    };
    pluginPromptCaps: {
      maxCharsPerBlock: number;
      maxCharsTotal: number;
    };
    dreaming: {
      mode: "dynamic" | "instant";
      debounceSeconds: number;
      maxBatchDocs: number;
      modelIntent: string;
    };
    graphMaxHops: number;
    defaultDecaySweepIntervalMinutes: number;
    embeddings?: {
      provider: string;
      model: string;
    };
  };
  guardrails: {
    maxConcurrentBotsPerProject: number;
    maxDebateRounds: number;
    maxAnnotationFixRetries: number;
    maxTaskAutoRetries: number;
    maxSubagentsPerBot: number;
    autoCompactThresholdTokens: number;
    permissionRequestTimeoutSeconds: number;
    acpWorktreeBoundaryEnforced: boolean;
    redactSecretsInLogsAndMemory: boolean;
    selfModRequiresStagingAndVerifier: boolean;
  };
  skillIndexCaps?: SkillIndexCaps;
}

// --- Core Domain Models ---

export type AgentScope = "global" | "project" | "peer" | "sidekick" | "verifier";

export type AgentStatus =
  | "idle"
  | "working"
  | "waiting_review"
  | "debating"
  | "requires_action"
  | "paused"
  | "stopped"
  | "error";

export type TaskStatus =
  | "backlog"
  | "ready"
  | "claimed"
  | "in_review"
  | "completed"
  | "verified"
  | "merged"
  | "blocked"
  | "awaiting_human";

export type SealOrder = "nous" | "octal" | "round" | "draft";

export type FailurePolicy = "retry_then_escalate" | "degrade_partial" | "fail_mission";

export type AnnotationStatus = "open" | "in_progress" | "resolved_pending_review" | "approved";

export type MemoryRelation = "updates" | "extends" | "derives";

export type MemoryKind = "fact" | "preference" | "decision" | "episode";

export type DebateStatus = "open" | "escalated" | "resolved";

export type VerificationVerdict = "pass" | "fail" | "needs_human";

export type SelfModKind = "plugin" | "config_patch";

export type SelfModStatus = "staged" | "verifying" | "verified" | "rejected" | "promoted" | "rolled_back";

export interface DocAnchor {
  kind: "doc";
  filePath: string;
  blockId: string;
  contentHash: string;
  quote: string;
}

export interface ImageAnchor {
  kind: "image";
  filePath: string;
  pin?: { x: number; y: number };
  rect?: { x: number; y: number; w: number; h: number };
}

export interface Model3DAnchor {
  kind: "model_3d";
  filePath: string;
  meshName: string;
  point: [number, number, number];
  normal: [number, number, number];
  camera: {
    pos: [number, number, number];
    target: [number, number, number];
    fov: number;
  };
}

export interface WebAnchor {
  kind: "web";
  filePath: string;
  url: string;
  route?: string;
  viewport?: { width: number; height: number };
  rect?: { x: number; y: number; w: number; h: number };
  selector?: string;
  sourceLocation?: string;
}

export type AnnotationAnchor = DocAnchor | ImageAnchor | Model3DAnchor | WebAnchor;

export interface ImageAttachment {
  dataUrl: string;
  label?: string;
  mimeType?: string;
}

export interface VisualQaAssertion {
  id: string;
  timestampMs: number;
  label: string;
  viewport: "desktop" | "mobile";
  passed: boolean;
  detail: string;
  screenshotPath?: string;
  domSnapshotPath?: string;
}

export interface VisualQaReport {
  taskId: string;
  url: string;
  passed: boolean;
  assertions: VisualQaAssertion[];
  screenshots: Array<{ viewport: "desktop" | "mobile"; path: string; dataUrl?: string }>;
  consoleErrors: string[];
  failedRequests: string[];
  overflowIssues: string[];
  brokenImages: string[];
  createdAt: number;
}

export interface ElementGroundedEdit {
  sourceLocation?: string;
  selector: string;
  tagName: string;
  computedStyles: Record<string, string>;
  cropDataUrl?: string;
  rect: { x: number; y: number; w: number; h: number };
  whatIfOverrides?: Record<string, string>;
}

export interface PreviewVerificationGateResult {
  gate: string;
  passed: boolean;
  detail: string;
}

export interface PreviewSessionStatus {
  sessionId: string;
  projectId: string;
  url: string;
  mode: "embed" | "stream";
  running: boolean;
  pid: number | null;
  logsCursor: number;
}

export interface VerifyCheck {
  name: string;
  cmd: string;
  timeoutMs?: number;
}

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
  profileId?: string | null;
  providerInstanceId?: string | null;
  harness?: ProviderInstanceDriver | null;
  missionId?: string | null;
  engagementId?: string | null;
  sealSvgPath?: string | null;
  sealOrder?: SealOrder;
  /** Epoch milliseconds when the agent's currently claimed task was claimed; null when no task-backed turn is active. */
  turnStartedAt?: number | null;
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
  worktreePath?: string | null;
  worktreeBranch: string | null;
  handoffPath: string | null;
  retryCount: number;
  dependsOn?: string[];
  autoRetryCount?: number;
  missionId?: string | null;
  engagementId?: string | null;
  requestedByAgentId?: string | null;
  requestStatus?: "approved" | "pending_triage" | "rejected" | null;
  triageNote?: string | null;
  leaseOwnerAgentId?: string | null;
  leaseToken?: string | null;
  leaseExpiresAt?: number | null;
  lastHeartbeatAt?: number | null;
  baseCommitSha?: string | null;
  checkpointSha?: string | null;
  ownedPaths?: string[];
  doneConditions?: string[];
  failurePolicy?: FailurePolicy;
  /** Epoch milliseconds when this task entered the claimed state; null for pre-migration rows. */
  claimedAt?: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface AnnotationRecord {
  id: string;
  projectId: string;
  targetType: "doc" | "image" | "model_3d" | "web";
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
  /** Persisted DB event/timeline sequence number (distinct from WS transport broadcastSeq). */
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
  /** Epoch milliseconds when the tool call or assistant turn started; null for pre-migration rows. */
  startedAt?: number | null;
  /** Epoch milliseconds when the terminal tool state or assistant turn completed; null while running. */
  finishedAt?: number | null;
  /** Wall-clock runtime in milliseconds for tool calls and completed assistant turns; null until finished. */
  durationMs?: number | null;
  createdAt: number;
}

/** Filtered main-chat tool-state payload emitted as eventType "chat.tool_call" on topic "chat:meta". */
export interface ChatToolCallEvent {
  id: string;
  agentId: string;
  sessionId: string;
  kind: "tool_call";
  role: "tool";
  title?: string;
  toolCallId: string;
  toolStatus: NonNullable<TimelineItem["toolStatus"]>;
  exitCode: number | null;
  filePath?: string;
  startedAt: number | null;
  finishedAt: number | null;
  durationMs: number | null;
  createdAt: number;
}

/** Filtered tool-call row exposed on the main-chat snapshot for reload hydration. */
export interface MetaChatToolCall {
  id: string;
  toolCallId: string;
  toolStatus: NonNullable<TimelineItem["toolStatus"]>;
  title?: string;
  filePath?: string;
  startedAt: number | null;
  finishedAt: number | null;
  durationMs: number | null;
}

/** Durable main-chat event emitted as "chat.turn_completed" after a successful assistant turn. */
export interface ChatTurnCompletionEvent {
  agentId: string;
  sessionId: string;
  messageId: string;
  startedAt: number;
  finishedAt: number;
  durationMs: number;
}

/** Hydrated snapshot payload returned for the "chat:meta" topic. */
export interface MetaChatSnapshot {
  agent: AgentRecord | null;
  messages: TimelineItem[];
  toolCalls: MetaChatToolCall[];
  turnCompletions: ChatTurnCompletionEvent[];
  cards: unknown[];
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

export type PermissionDecision = "allow_once" | "allow_session" | "deny";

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

export type MemoryL1Target = "user" | "global" | "project";

export interface MemoryL1Snapshot {
  target: MemoryL1Target;
  projectId?: string | null;
  filePath: string;
  content: string;
  usedChars: number;
  maxChars: number;
  gaugeHeader: string;
}

export type UsageCostStatus =
  | "priced"
  | "reported"
  | "estimated"
  | "byos_included"
  | "local_free"
  | "unpriced";

export interface UsageLedgerRecord {
  id: string;
  ts: number;
  provider: string;
  model: string;
  runtimeKind: RuntimeKind;
  billingMode?: BillingMode | null;
  projectId?: string | null;
  missionId?: string | null;
  scheduleId?: string | null;
  taskId?: string | null;
  agentId?: string | null;
  sessionId?: string | null;
  tokenIn: number;
  tokenOut: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  costUsd: number;
  costStatus: UsageCostStatus;
  meta?: Record<string, unknown>;
}

export type BudgetScopeType = "global_daily" | "project" | "schedule" | "mission" | "task";

export interface BudgetPolicyRecord {
  scopeType: BudgetScopeType;
  scopeId: string;
  softUsd?: number | null;
  hardUsd?: number | null;
  maxTurns?: number | null;
  maxByosCallsPerHour?: number | null;
  killSwitch: boolean;
  updatedAt: number;
}

export interface BudgetBreachNotice {
  scopeType: BudgetScopeType;
  scopeId: string;
  kind: "soft" | "hard" | "byos_rate" | "kill_switch";
  currentValue: number;
  limitValue: number;
}

export interface BudgetSummaryProjection {
  killSwitchActive: boolean;
  globalDailyUsd: number;
  globalDailySoftUsd?: number | null;
  globalDailyHardUsd?: number | null;
  byProjectUsd?: Record<string, number>;
  byProviderUsd?: Record<string, number>;
  byosCallsLastHour?: number;
  totalTokensIn?: number;
  totalTokensOut?: number;
  totalCacheReadTokens?: number;
  totalCacheWriteTokens?: number;
  policies?: BudgetPolicyRecord[];
  breachedScopes?: BudgetBreachNotice[];
  updatedAt: number;
}

export type EscalationKind =
  | "decision"
  | "pr_merge"
  | "permission"
  | "report_fyi"
  | "merge_approval"
  | "verifier_needs_human"
  | "unknown_admission"
  | "budget_breach"
  | "mission_blocked";

export interface TypedEscalationOption {
  id: string;
  label: string;
  description?: string;
}

export type RiskTier = "low" | "medium" | "high" | "critical";

export type EscalationState = "pending" | "decided" | "expired" | "cancelled";

export type EscalationResumePolicy = "resume_turn" | "checkpoint_park" | "manual" | "none";

export interface DecisionOption {
  id: string;
  label: string;
  summary: string;
  riskTier: RiskTier;
  pros: string[];
  cons: string[];
  reversibility: "reversible" | "partial" | "irreversible";
  estimatedCostUsd?: number;
}

export interface DecisionAssumption {
  id: string;
  statement: string;
  confidence: "high" | "medium" | "low";
  verified: boolean;
  evidenceRef?: string;
}

export interface DecisionRecommendation {
  optionId: string;
  rationale: string;
  confidence: number;
}

export interface DecisionSecondOpinion {
  provider: string;
  model: string;
  preferredOptionId: string;
  critique: string;
  blindSpots: string[];
  createdAt: number;
}

export interface DecisionReport {
  evidence: string[];
  options: DecisionOption[];
  steelman: Record<string, string>;
  assumptions: DecisionAssumption[];
  recommendation?: DecisionRecommendation | null;
  secondOpinion?: DecisionSecondOpinion | null;
}

export interface EscalationRecord {
  id: string;
  kind: EscalationKind;
  projectId?: string | null;
  missionId?: string | null;
  taskId?: string | null;
  agentId?: string | null;
  sessionId?: string | null;
  riskTier: RiskTier;
  title: string;
  summary: string;
  report: DecisionReport;
  state: EscalationState;
  decision?: string | null;
  decidedBy?: string | null;
  channel?: string | null;
  nonceHash?: string | null;
  resumePolicy: EscalationResumePolicy;
  recommendedOption?: string | null;
  options?: TypedEscalationOption[];
  snoozeUntil?: number | null;
  engagementId?: string | null;
  customReply?: string | null;
  createdAt: number;
  expiresAt?: number | null;
  decidedAt?: number | null;
}

export type PermissionGrantScope = "once" | "session" | "mission" | "project";

export interface PermissionGrantRecord {
  id: string;
  projectId?: string | null;
  missionId?: string | null;
  agentId?: string | null;
  permClassKey: string;
  commandHash?: string | null;
  scope: PermissionGrantScope;
  grantedBy?: string | null;
  escalationId?: string | null;
  expiresAt?: number | null;
  createdAt: number;
}

export type ScheduleKind = "cron" | "once";

export type ScheduleMisfirePolicy = "skip" | "run_once_latest" | "catch_up_bounded";

export type ScheduleOverlapPolicy = "skip_if_running" | "queue" | "cancel_prev";

export type ScheduleStatus = "active" | "paused" | "completed" | "error";

export type ScheduleRunStatus = "queued" | "running" | "completed" | "failed" | "skipped" | "cancelled";

export interface ScheduleRecord {
  id: string;
  projectId: string;
  name: string;
  kind: ScheduleKind;
  cronExpr?: string | null;
  runAt?: number | null;
  timezone: string;
  misfirePolicy: ScheduleMisfirePolicy;
  overlapPolicy: ScheduleOverlapPolicy;
  maxCatchUpRuns: number;
  status: ScheduleStatus;
  crewId?: string | null;
  blueprintId?: string | null;
  promptTemplate: string;
  budgetUsd?: number | null;
  nextRunAt?: number | null;
  lastRunAt?: number | null;
  lastRunStatus?: ScheduleRunStatus | null;
  lastError?: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface ScheduleRunRecord {
  id: string;
  scheduleId: string;
  projectId: string;
  missionId?: string | null;
  idempotencyKey: string;
  scheduledFor: number;
  startedAt?: number | null;
  finishedAt?: number | null;
  status: ScheduleRunStatus;
  error?: string | null;
  createdAt: number;
}

export interface BotProfileRecord {
  id: string;
  name: string;
  role: string;
  description: string;
  purpose?: string;
  scope: AgentScope;
  defaultProvider?: string | null;
  defaultModel?: string | null;
  providerInstanceId?: string | null;
  harness?: ProviderInstanceDriver | null;
  autonomyLevel?: AutonomyLevel;
  reasoningEffort?: ReasoningEffort;
  systemPromptSuffix?: string | null;
  allowedTools?: string[];
  boundSkillIds?: string[];
  disabledSkills?: string[];
  boundMcpServerIds?: string[];
  tasksCompleted?: number;
  evolutionCount?: number;
  memoryFilePath?: string | null;
  sealOrder: SealOrder;
  sealSvgPath?: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface CrewMemberSpec {
  profileId: string;
  roleLabel?: string;
  count?: number;
}

export interface CrewRecord {
  id: string;
  projectId?: string | null;
  name: string;
  description: string;
  leadProfileId?: string | null;
  members: CrewMemberSpec[];
  defaultFailurePolicy: FailurePolicy;
  defaultBudgetUsd?: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface TaskSpecNode {
  key: string;
  title: string;
  specMd: string;
  priority?: number;
  dependsOnKeys?: string[];
  profileId?: string;
  ownedPaths?: string[];
  doneConditions?: string[];
  verificationPlan?: string;
  failurePolicy?: FailurePolicy;
}

export interface TeamBlueprintRecord {
  id: string;
  projectId?: string | null;
  name: string;
  description: string;
  crewId?: string | null;
  tasks: TaskSpecNode[];
  defaultFailurePolicy: FailurePolicy;
  defaultBudgetUsd?: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface ArtifactLeaseRecord {
  resourceKey: string;
  projectId: string;
  taskId: string;
  agentId: string;
  leaseToken: string;
  acquiredAt: number;
  heartbeatAt: number;
  expiresAt: number;
}

export type TeamGoalStatus = "active" | "completed" | "blocked";

export interface TeamGoalRecord {
  goalId: string;
  projectId: string;
  goal: string;
  status: TeamGoalStatus;
  taskIds: string[];
  crewId?: string | null;
  engagementId?: string | null;
  lane?: "quick" | "crew";
  scheduleId?: string | null;
  budgetUsd?: number | null;
  failurePolicy?: FailurePolicy;
  completedAt?: number | null;
  updatedAt: number;
}

export type EngagementRole = "primary" | "reviewer" | "parallel";

export type ProjectEngagementStatus = "active" | "completed" | "archived";

export interface ProjectEngagementRecord {
  id: string;
  projectId: string;
  crewId: string | null;
  name: string;
  role: EngagementRole;
  leadAgentId: string | null;
  status: ProjectEngagementStatus;
  worktreePrefix: string | null;
  allowPeerDirectComplete: boolean;
  createdAt: number;
  updatedAt: number;
}

export type BotFeedbackSourceRole = "user" | "main_agent" | "project_manager" | "cross_team";

export type BotFeedbackRating = "positive" | "constructive" | "corrective";

export interface BotFeedbackRecord {
  id: string;
  profileId: string;
  agentId: string | null;
  projectId: string | null;
  engagementId: string | null;
  taskId: string | null;
  sourceRole: BotFeedbackSourceRole;
  sourceAgentId: string | null;
  rating: BotFeedbackRating;
  feedbackMd: string;
  appliedEvolutionId: string | null;
  createdAt: number;
}

export interface BotEvolutionSnapshot {
  botMemoryMd: string;
  systemPromptSuffix: string | null;
  boundSkillIds: string[];
}

export type BotEvolutionTriggerKind = "task_completed" | "feedback" | "rollback";

export interface BotEvolutionRecord {
  id: string;
  profileId: string;
  triggerKind: BotEvolutionTriggerKind;
  triggerRefId: string | null;
  summary: string;
  prevSnapshot: BotEvolutionSnapshot;
  nextSnapshot: BotEvolutionSnapshot;
  scannerSafe: boolean;
  regressionFlagged: boolean;
  rolledBackAt: number | null;
  createdAt: number;
}

export type CrossTeamAuditStatus = "queued" | "running" | "passed" | "changes_requested";

export interface CrossTeamAuditRecord {
  id: string;
  projectId: string;
  builderEngagementId: string;
  reviewerEngagementId: string;
  scopeSummary: string;
  status: CrossTeamAuditStatus;
  verdict: string | null;
  findingsMd: string;
  feedbackDispatched: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface TeamChatMessageRecord {
  id: string;
  projectId: string;
  engagementId: string;
  senderType: "user" | "agent" | "system";
  senderAgentId: string | null;
  senderName: string;
  content: string;
  mentionedAgentIds: string[];
  routedAgentIds: string[];
  pmAgentId: string | null;
  createdAt: number;
}

export type MergeQueueEntryStatus = "queued" | "rebasing" | "merging" | "merged" | "conflict" | "failed";

export interface MergeQueueEntry {
  id: string;
  projectId: string;
  taskId: string;
  agentId: string | null;
  branch: string;
  worktreePath: string;
  strategy: "squash" | "merge_commit";
  commitMessage: string;
  status: MergeQueueEntryStatus;
  attempts: number;
  rebased: boolean;
  mergeCommitSha: string | null;
  preMergeRef: string | null;
  conflicts: string[];
  escalationId: string | null;
  error: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface HtirSpanRecord {
  id: string;
  traceId: string;
  parentSpanId: string | null;
  projectId: string | null;
  missionId: string | null;
  taskId: string | null;
  agentId: string | null;
  sessionId: string | null;
  profileId: string | null;
  engagementId: string | null;
  evolutionId: string | null;
  name: string;
  kind: string;
  status: string;
  startTs: number;
  endTs: number | null;
  attributes: Record<string, unknown>;
}

export interface BotPerformanceMetrics {
  profileId: string;
  totalTasks: number;
  completedTasks: number;
  verifiedPassCount: number;
  verifiedFailCount: number;
  verifiedPassRate: number;
  avgRetries: number;
  totalToolCalls: number;
  failedToolCalls: number;
  toolErrorRate: number;
  avgTurnLatencyMs: number;
  totalCostUsd: number;
  recentFailurePatterns: string[];
}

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
  pendingEscalations?: EscalationRecord[];
  costSummary?: BudgetSummaryProjection;
  activeSchedulesCount?: number;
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

// --- Typed WebSocket RPC & Scoped Subscriptions ---

export type SubscriptionTopic =
  | "global:status"
  | "global:selfmod"
  | "chat:meta"
  | `project:${string}:board`
  | `project:${string}:previews`
  | `project:${string}:debates`
  | `team:${string}:chat`
  | `bot:${string}:timeline`;

export type RpcCommand =
  | {
      commandId: string;
      type: "chat.send";
      text: string;
      projectId?: string;
      reasoningEffort?: ReasoningEffort;
      autonomyLevel?: AutonomyLevel;
    }
  | {
      commandId: string;
      type: "project.create";
      name: string;
      slug?: string;
      externalRepoPath?: string;
      seedDemoArtifacts?: boolean;
      verifyChecks?: VerifyCheck[];
    }
  | {
      commandId: string;
      type: "project.archive";
      projectId: string;
      status: "active" | "paused" | "archived";
    }
  | {
      commandId: string;
      type: "bot.spawn";
      projectId: string;
      name: string;
      scope: AgentScope;
      provider?: string;
      model?: string;
      taskId?: string;
      parentAgentId?: string;
      profileId?: string;
      engagementId?: string;
      autonomyLevel?: AutonomyLevel;
      reasoningEffort?: ReasoningEffort;
    }
  | {
      commandId: string;
      type: "bot.pause";
      agentId: string;
    }
  | {
      commandId: string;
      type: "bot.stop";
      agentId: string;
    }
  | {
      commandId: string;
      type: "bot.resume";
      agentId: string;
    }
  | {
      commandId: string;
      type: "bot.update_model";
      agentId: string;
      provider: string;
      model: string;
    }
  | {
      commandId: string;
      type: "bot.message";
      projectId: string;
      agentId: string;
      message: string;
      senderAgentId?: string;
      senderRole?: "user" | "orchestrator";
    }
  | {
      commandId: string;
      type: "permission.respond";
      permissionId: string;
      decision: PermissionDecision;
    }
  | {
      commandId: string;
      type: "steer.submit";
      projectId: string;
      engagementId?: string;
      message: string;
      reasoningEffort?: ReasoningEffort;
      autonomyLevel?: AutonomyLevel;
    }
  | {
      commandId: string;
      type: "task.create";
      projectId: string;
      title: string;
      specMd: string;
      priority: number;
      dependsOn?: string[];
      engagementId?: string;
    }
  | {
      commandId: string;
      type: "task.dispatch";
      projectId: string;
      taskId: string;
      agentId?: string;
      autonomous?: boolean;
      explicitOverride?: ExplicitRouteOverride;
    }
  | {
      commandId: string;
      type: "task.verify";
      projectId: string;
      taskId: string;
      checks?: string[];
    }
  | {
      commandId: string;
      type: "task.merge";
      projectId: string;
      taskId: string;
      strategy: "squash" | "merge_commit";
      commitMessage?: string;
      overrideReason?: string;
    }
  | {
      commandId: string;
      type: "annotation.create";
      projectId: string;
      anchor: AnnotationAnchor;
      comment: string;
      snapshotDataUrl?: string;
      requestFixNow: boolean;
    }
  | {
      commandId: string;
      type: "annotation.resolve";
      annotationId: string;
      status: AnnotationStatus;
    }
  | {
      commandId: string;
      type: "session.resolve_unknown";
      admissionId: string;
      expectedGeneration: number;
    }
  | {
      commandId: string;
      type: "debate.open";
      projectId: string;
      engagementId?: string;
      taskId?: string;
      topic: string;
      reason: string;
      participantAgentIds: string[];
      maxRounds?: number;
    }
  | {
      commandId: string;
      type: "debate.post";
      debateId: string;
      agentId: string;
      position: string;
      evidence?: string;
    }
  | {
      commandId: string;
      type: "debate.resolve";
      debateId: string;
      decision: string;
      resolvedByAgentId?: string;
    }
  | {
      commandId: string;
      type: "selfmod.propose";
      kind: SelfModKind;
      targetId: string;
      title: string;
      rationale: string;
      content: string;
      authorAgentId?: string;
      autoVerify: boolean;
    }
  | {
      commandId: string;
      type: "selfmod.verify";
      proposalId: string;
    }
  | {
      commandId: string;
      type: "selfmod.promote";
      proposalId: string;
    }
  | {
      commandId: string;
      type: "selfmod.rollback";
      proposalId: string;
      reason?: string;
    }
  | {
      commandId: string;
      type: "config.update";
      patchJson: string;
    }
  | {
      commandId: string;
      type: "routing.set_override";
      projectId: string;
      intent: string;
      target: RouteTarget | null;
    }
  | {
      commandId: string;
      type: "memory.l1.get";
      target: MemoryL1Target;
      projectId?: string;
    }
  | {
      commandId: string;
      type: "memory.l1.update";
      target: MemoryL1Target;
      projectId?: string;
      content: string;
    }
  | {
      commandId: string;
      type: "checkpoint.list";
      projectId: string;
      agentId?: string;
    }
  | {
      commandId: string;
      type: "checkpoint.rollback";
      projectId: string;
      checkpointId: string;
    }
  | {
      commandId: string;
      type: "inbox.dismiss";
      noticeId: string;
    }
  | {
      commandId: string;
      type: "budget.set";
      scopeType: BudgetScopeType;
      scopeId: string;
      softUsd?: number | null;
      hardUsd?: number | null;
      maxTurns?: number | null;
      maxByosCallsPerHour?: number | null;
      killSwitch?: boolean;
    }
  | {
      commandId: string;
      type: "budget.kill_switch";
      enabled: boolean;
      scopeType?: BudgetScopeType;
      scopeId?: string;
      reason?: string;
    }
  | {
      commandId: string;
      type: "budget.summary";
      projectId?: string;
      missionId?: string;
    }
  | {
      commandId: string;
      type: "escalation.respond";
      escalationId: string;
      decision: string;
      customReply?: string;
      decidedBy?: string;
      channel?: string;
    }
  | {
      commandId: string;
      type: "escalation.decide";
      escalationId: string;
      decision: string;
      customReply?: string;
      decidedBy?: string;
      channel?: string;
    }
  | {
      commandId: string;
      type: "escalation.snooze";
      escalationId: string;
      snoozeMs?: number;
      snoozeUntil?: number;
      reason?: string;
    }
  | {
      commandId: string;
      type: "escalation.second_opinion";
      escalationId: string;
      provider?: string;
      model?: string;
    }
  | {
      commandId: string;
      type: "schedule.create";
      projectId: string;
      name: string;
      kind: ScheduleKind;
      cronExpr?: string;
      runAt?: number;
      timezone?: string;
      misfirePolicy?: ScheduleMisfirePolicy;
      overlapPolicy?: ScheduleOverlapPolicy;
      maxCatchUpRuns?: number;
      crewId?: string;
      blueprintId?: string;
      promptTemplate: string;
      budgetUsd?: number;
    }
  | {
      commandId: string;
      type: "schedule.update";
      scheduleId: string;
      name?: string;
      cronExpr?: string | null;
      runAt?: number | null;
      timezone?: string;
      misfirePolicy?: ScheduleMisfirePolicy;
      overlapPolicy?: ScheduleOverlapPolicy;
      maxCatchUpRuns?: number;
      status?: ScheduleStatus;
      crewId?: string | null;
      blueprintId?: string | null;
      promptTemplate?: string;
      budgetUsd?: number | null;
    }
  | {
      commandId: string;
      type: "schedule.pause";
      scheduleId: string;
      paused?: boolean;
    }
  | {
      commandId: string;
      type: "schedule.delete";
      scheduleId: string;
    }
  | {
      commandId: string;
      type: "schedule.trigger_now";
      scheduleId: string;
    }
  | {
      commandId: string;
      type: "profile.create";
      name: string;
      role: string;
      description?: string;
      purpose?: string;
      scope?: AgentScope;
      defaultProvider?: string;
      defaultModel?: string;
      providerInstanceId?: string;
      harness?: ProviderInstanceDriver;
      autonomyLevel?: AutonomyLevel;
      reasoningEffort?: ReasoningEffort;
      systemPromptSuffix?: string;
      allowedTools?: string[];
      boundSkillIds?: string[];
      disabledSkills?: string[];
      boundMcpServerIds?: string[];
      sealOrder?: SealOrder;
      sealSvgPath?: string;
    }
  | {
      commandId: string;
      type: "profile.list";
    }
  | {
      commandId: string;
      type: "profile.update";
      profileId: string;
      name?: string;
      role?: string;
      description?: string;
      purpose?: string;
      scope?: AgentScope;
      defaultProvider?: string | null;
      defaultModel?: string | null;
      providerInstanceId?: string | null;
      harness?: ProviderInstanceDriver | null;
      autonomyLevel?: AutonomyLevel;
      reasoningEffort?: ReasoningEffort;
      systemPromptSuffix?: string | null;
      allowedTools?: string[] | null;
      boundSkillIds?: string[];
      disabledSkills?: string[] | null;
      boundMcpServerIds?: string[];
      sealOrder?: SealOrder;
      sealSvgPath?: string | null;
    }
  | {
      commandId: string;
      type: "profile.delete";
      profileId: string;
    }
  | {
      commandId: string;
      type: "profile.bind_skill";
      profileId: string;
      skillId: string;
      priority?: number;
    }
  | {
      commandId: string;
      type: "profile.unbind_skill";
      profileId: string;
      skillId: string;
    }
  | {
      commandId: string;
      type: "profile.get_memory";
      profileId: string;
    }
  | {
      commandId: string;
      type: "profile.update_memory";
      profileId: string;
      content: string;
    }
  | {
      commandId: string;
      type: "profile.feedback";
      profileId: string;
      agentId?: string;
      projectId?: string;
      engagementId?: string;
      taskId?: string;
      sourceRole?: BotFeedbackSourceRole;
      sourceAgentId?: string;
      rating: BotFeedbackRating;
      feedbackMd: string;
      applyEvolution?: boolean;
    }
  | {
      commandId: string;
      type: "profile.rollback_evolution";
      profileId: string;
      evolutionId: string;
      reason?: string;
    }
  | {
      commandId: string;
      type: "crew.create";
      projectId?: string;
      name: string;
      description?: string;
      leadProfileId?: string;
      members: CrewMemberSpec[];
      defaultFailurePolicy?: FailurePolicy;
      defaultBudgetUsd?: number;
    }
  | {
      commandId: string;
      type: "crew.list";
      projectId?: string;
    }
  | {
      commandId: string;
      type: "crew.update";
      crewId: string;
      projectId?: string | null;
      name?: string;
      description?: string;
      leadProfileId?: string | null;
      members?: CrewMemberSpec[];
      defaultFailurePolicy?: FailurePolicy;
      defaultBudgetUsd?: number | null;
    }
  | {
      commandId: string;
      type: "crew.delete";
      crewId: string;
    }
  | {
      commandId: string;
      type: "engagement.assign";
      projectId: string;
      engagementId?: string;
      crewId?: string | null;
      name: string;
      role?: EngagementRole;
      leadAgentId?: string | null;
      worktreePrefix?: string | null;
      allowPeerDirectComplete?: boolean;
    }
  | {
      commandId: string;
      type: "engagement.list";
      projectId?: string;
    }
  | {
      commandId: string;
      type: "engagement.complete";
      engagementId: string;
      status?: "completed" | "archived";
    }
  | {
      commandId: string;
      type: "engagement.cross_check";
      projectId: string;
      builderEngagementId: string;
      reviewerEngagementId?: string;
      scopeSummary?: string;
    }
  | {
      commandId: string;
      type: "bot.new_context";
      agentId: string;
      preserveSummary?: boolean;
      reason?: string;
    }
  | {
      commandId: string;
      type: "task.request";
      projectId: string;
      engagementId?: string;
      requestedByAgentId: string;
      title: string;
      specMd?: string;
      priority?: number;
      dependsOn?: string[];
    }
  | {
      commandId: string;
      type: "task.triage_request";
      projectId: string;
      taskId: string;
      decision: "approved" | "rejected";
      triageNote?: string;
      assignAgentId?: string;
    }
  | {
      commandId: string;
      type: "task.complete";
      projectId: string;
      taskId: string;
      agentId?: string;
      summary?: string;
      handoffPath?: string;
    }
  | {
      commandId: string;
      type: "mission.quick_run";
      projectId: string;
      goal: string;
      profileId?: string;
      engagementId?: string;
      provider?: string;
      model?: string;
      autonomyLevel?: AutonomyLevel;
      reasoningEffort?: ReasoningEffort;
      budgetUsd?: number;
    }
  | {
      commandId: string;
      type: "mission.blueprint_spawn";
      projectId: string;
      blueprintId?: string;
      crewId?: string;
      engagementId?: string;
      goal: string;
      tasks?: TaskSpecNode[];
      budgetUsd?: number;
      failurePolicy?: FailurePolicy;
      autonomyLevel?: AutonomyLevel;
      reasoningEffort?: ReasoningEffort;
    }
  | {
      commandId: string;
      type: "preview.start";
      projectId: string;
      command?: string;
      url?: string;
      port?: number;
      cwd?: string;
      mode?: "embed" | "stream";
    }
  | {
      commandId: string;
      type: "preview.stop";
      projectId: string;
      sessionId?: string;
    }
  | {
      commandId: string;
      type: "preview.status";
      projectId: string;
      logsCursor?: number;
    }
  | {
      commandId: string;
      type: "preview.visual_qa";
      projectId: string;
      taskId?: string;
      url?: string;
      route?: string;
      viewports?: Array<"desktop" | "mobile">;
      label?: string;
    }
  | {
      commandId: string;
      type: "preview.inspect_at";
      projectId: string;
      url?: string;
      x: number;
      y: number;
      viewport?: { width: number; height: number };
      selector?: string;
    }
  | {
      commandId: string;
      type: "preview.whatif_apply";
      projectId: string;
      edit: ElementGroundedEdit;
      instruction?: string;
      agentId?: string;
    }
  | {
      commandId: string;
      type: "skill.list";
      category?: string;
      enabledOnly?: boolean;
      query?: string;
    }
  | {
      commandId: string;
      type: "skill.create";
      slug?: string;
      name?: string;
      description?: string;
      category?: string;
      contentMd: string;
      source?: SkillSource;
      enabled?: boolean;
      metadata?: Record<string, unknown>;
    }
  | {
      commandId: string;
      type: "skill.update";
      idOrSlug: string;
      name?: string;
      description?: string;
      category?: string;
      contentMd?: string;
      enabled?: boolean;
      metadata?: Record<string, unknown>;
    }
  | {
      commandId: string;
      type: "skill.toggle";
      idOrSlug: string;
      enabled: boolean;
    }
  | {
      commandId: string;
      type: "skill.delete";
      idOrSlug: string;
    }
  | {
      commandId: string;
      type: "skill.forge_from_task";
      taskId: string;
      slug?: string;
      autoPromote?: boolean;
      authorAgentId?: string;
    }
  | {
      commandId: string;
      type: "skill.scan";
      contentMd: string;
      slug?: string;
    }
  | {
      commandId: string;
      type: "team_chat.send";
      projectId: string;
      engagementId: string;
      text: string;
      senderAgentId?: string;
      senderName?: string;
      reasoningEffort?: ReasoningEffort;
      autonomyLevel?: AutonomyLevel;
    }
  | {
      commandId: string;
      type: "team_chat.history";
      projectId: string;
      engagementId: string;
      limit?: number;
    }
  | {
      commandId: string;
      type: "team.pm_message";
      projectId: string;
      fromAgentId: string;
      toEngagementId?: string;
      toAgentId?: string;
      subject?: string;
      message: string;
      triggerTurn?: boolean;
      hopCount?: number;
    }
  | {
      commandId: string;
      type: "merge_queue.enqueue";
      projectId: string;
      taskId: string;
      strategy?: "squash" | "merge_commit";
      commitMessage?: string;
      overrideReason?: string;
    }
  | {
      commandId: string;
      type: "merge_queue.status";
      projectId: string;
    }
  | {
      commandId: string;
      type: "task.cancel";
      projectId: string;
      taskId: string;
      reason?: string;
    }
  | {
      commandId: string;
      type: "provider_instance.list";
    }
  | {
      commandId: string;
      type: "provider_instance.upsert";
      id?: string;
      label: string;
      driver: ProviderInstanceDriver;
      command?: string | null;
      args?: string[];
      configDir?: string | null;
      defaultModel?: string | null;
      providerKey?: string | null;
      authMode?: ProviderInstanceAuthMode;
      envOverrides?: Record<string, string>;
    }
  | {
      commandId: string;
      type: "provider_instance.delete";
      id: string;
    }
  | {
      commandId: string;
      type: "provider_instance.test";
      id: string;
    }
  | {
      commandId: string;
      type: "mcp.list";
    }
  | {
      commandId: string;
      type: "mcp.upsert";
      id?: string;
      name: string;
      transport: McpServerTransport;
      command?: string | null;
      args?: string[];
      url?: string | null;
      env?: Record<string, string>;
      headers?: Record<string, string>;
      secretRefs?: Record<string, string>;
      enabled?: boolean;
    }
  | {
      commandId: string;
      type: "mcp.delete";
      id: string;
    }
  | {
      commandId: string;
      type: "mcp.test";
      id: string;
    }
  | {
      commandId: string;
      type: "mcp.bind_bot";
      profileId: string;
      serverId: string;
      bound: boolean;
    };

export type WsClientMessage =
  | { kind: "subscribe"; topic: SubscriptionTopic }
  | { kind: "unsubscribe"; topic: SubscriptionTopic }
  | { kind: "command"; payload: RpcCommand }
  | { kind: "ping"; ts: number };

export type WsServerMessage =
  | { kind: "ack"; commandId: string; ok: boolean; result?: unknown; error?: string }
  | { kind: "snapshot"; topic: SubscriptionTopic; data: unknown; seq: number }
  | { kind: "event"; topic: SubscriptionTopic; eventType: string; data: unknown; seq: number }
  | { kind: "pong"; ts: number };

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
