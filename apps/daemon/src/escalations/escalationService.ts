import { createHash } from "node:crypto";
import {
  newId,
  type DecisionAssumption,
  type DecisionOption,
  type DecisionRecommendation,
  type DecisionReport,
  type DecisionSecondOpinion,
  type EscalationKind,
  type EscalationRecord,
  type EscalationResumePolicy,
  type PermissionGrantRecord,
  type PermissionGrantScope,
  type QuietStatusProjection,
  type RiskTier,
  type RpcCommand,
  type SubscriptionTopic,
  type TypedEscalationOption,
} from "@bot-factory/shared";
import type { CommandCore } from "../core/commandCore";
import type { StateDatabase } from "../db/database";
import type { Context } from "../kernel/context";
import type { EscalationChannelRegistry, EscalationNotificationPayload } from "../kernel/registries";
import { Service } from "../kernel/service";
import type { AcpSubprocessRuntime, PendingAcpPermissionRecord } from "../runtimes/acpSubprocessRuntime";

const DEFAULT_HOT_WAIT_MS = 180_000;
const DEFAULT_MAX_PARKED_PER_PROJECT = 2;
const DEFAULT_CHECKPOINT_PARK_TTL_MS = 24 * 60 * 60_000;
const EXPIRY_SWEEP_INTERVAL_MS = 60_000;

export interface BuildDecisionReportInput {
  evidence: string[];
  options: DecisionOption[];
  steelman: Record<string, string>;
  assumptions: DecisionAssumption[];
  recommendation?: DecisionRecommendation | null;
  secondOpinion?: DecisionSecondOpinion | null;
  rng?: () => number;
}

export interface EscalationServiceDeps {
  db: StateDatabase;
  core: CommandCore;
  acpRuntime: AcpSubprocessRuntime;
  channels?: EscalationChannelRegistry;
  hotWaitMs?: number;
  maxParkedPerProject?: number;
  checkpointParkTtlMs?: number;
  captureCheckpoint?: (params: {
    agentId: string;
    cwd: string;
    taskId?: string | null;
    projectId?: string | null;
  }) => Promise<{ commitSha: string; refName?: string } | null>;
  closeSubprocessForAgent?: (agentId: string, sessionId?: string | null) => Promise<void> | void;
  onCheckpointPark?: (escalation: EscalationRecord) => void;
  getQuietStatusProjection?: () => QuietStatusProjection;
}

export interface RequestPermissionEscalationOpts {
  projectId?: string | null;
  missionId?: string | null;
  taskId?: string | null;
  cwd?: string | null;
  effectId?: string;
  riskTier?: RiskTier;
  recommendation?: DecisionRecommendation | null;
}

export interface RespondToEscalationInput {
  commandId?: string;
  escalationId: string;
  decision: string;
  customReply?: string;
  decidedBy?: string;
  channel?: string;
}

export interface EscalationResumeInfo {
  taskId: string;
  checkpointSha: string | null;
  projectId: string;
  agentId: string | null;
  missionId: string | null;
}

export interface RespondToEscalationResult {
  escalation: EscalationRecord;
  resumedMode: "live_wait" | "checkpoint_park" | EscalationResumePolicy;
  permissionGrant: PermissionGrantRecord | null;
  resumeInfo: EscalationResumeInfo | null;
}

export type CrossFamilyEvaluatorFn = (input: {
  escalation: EscalationRecord;
  blindReport: Omit<DecisionReport, "recommendation">;
}) => Promise<DecisionSecondOpinion>;

interface HotWaitEntry {
  escalationId: string;
  permissionId: string;
  agentId: string;
  sessionId: string;
  projectId: string | null;
  missionId: string | null;
  taskId: string | null;
  cwd: string | null;
  permClassKey: string;
  commandOrPath: string;
  commandHash: string;
  yieldedEffectId?: string;
  yieldedSlot: boolean;
  cancelTimer: () => void;
  parkingPromise?: Promise<void>;
}

function hashCommandOrPath(commandOrPath: string): string {
  return createHash("sha256").update(commandOrPath.trim()).digest("hex").slice(0, 24);
}

function shuffleWithRng<T>(items: readonly T[], rng?: () => number): T[] {
  const out = [...items];
  const nextRand =
    rng ??
    (() => {
      const arr = new Uint32Array(1);
      crypto.getRandomValues(arr);
      return (arr[0] ?? 0) / 0x1_0000_0000;
    });
  for (let i = out.length - 1; i > 0; i -= 1) {
    const j = Math.min(i, Math.max(0, Math.floor(nextRand() * (i + 1))));
    const a = out[i];
    const b = out[j];
    if (a !== undefined && b !== undefined) {
      out[i] = b;
      out[j] = a;
    }
  }
  return out;
}

function mapDecisionToGrantScope(decision: string): PermissionGrantScope | null {
  const norm = decision.trim().toLowerCase();
  if (norm === "allow_once" || norm === "allow" || norm === "approve" || norm === "approved") return "once";
  if (norm === "allow_session") return "session";
  if (norm === "allow_mission") return "mission";
  if (norm === "allow_project") return "project";
  return null;
}

function mapDecisionToAcp(decision: string): "allow_once" | "allow_session" | "deny" {
  const norm = decision.trim().toLowerCase();
  if (norm === "allow_session" || norm === "allow_mission" || norm === "allow_project") {
    return "allow_session";
  }
  if (norm === "allow_once" || norm === "allow" || norm === "approve" || norm === "approved") {
    return "allow_once";
  }
  return "deny";
}

function toChannelPayload(esc: EscalationRecord): EscalationNotificationPayload {
  return {
    id: esc.id,
    kind: esc.kind,
    projectId: esc.projectId ?? null,
    missionId: esc.missionId ?? null,
    taskId: esc.taskId ?? null,
    agentId: esc.agentId ?? null,
    sessionId: esc.sessionId ?? null,
    riskTier: esc.riskTier,
    title: esc.title,
    summary: esc.summary,
    state: esc.state,
    decision: esc.decision ?? null,
    createdAt: esc.createdAt,
    expiresAt: esc.expiresAt ?? null,
  };
}

/**
 * Control-plane Kernel Service managing durable escalations, permission grants,
 * 2-phase hot-wait -> checkpoint-park anti-starvation, and anti-anchoring DecisionReports.
 */
export class EscalationService extends Service {
  private readonly db: StateDatabase;
  private readonly core: CommandCore;
  private readonly acpRuntime: AcpSubprocessRuntime;
  private readonly channels?: EscalationChannelRegistry;
  private readonly hotWaitMs: number;
  private readonly maxParkedPerProject: number;
  private readonly checkpointParkTtlMs: number;
  private readonly captureCheckpoint?: EscalationServiceDeps["captureCheckpoint"];
  private readonly closeSubprocessForAgent?: EscalationServiceDeps["closeSubprocessForAgent"];
  private readonly onCheckpointPark?: EscalationServiceDeps["onCheckpointPark"];
  private readonly getQuietStatusProjection?: EscalationServiceDeps["getQuietStatusProjection"];
  private readonly hotWaits = new Map<string, HotWaitEntry>();

  constructor(ctx: Context, deps: EscalationServiceDeps) {
    super(ctx, { name: "escalations", provide: "escalations" });
    this.db = deps.db;
    this.core = deps.core;
    this.acpRuntime = deps.acpRuntime;
    this.channels = deps.channels;
    this.hotWaitMs = Math.max(10, Math.trunc(deps.hotWaitMs ?? DEFAULT_HOT_WAIT_MS));
    this.maxParkedPerProject = Math.max(1, Math.trunc(deps.maxParkedPerProject ?? DEFAULT_MAX_PARKED_PER_PROJECT));
    this.checkpointParkTtlMs = Math.max(1_000, Math.trunc(deps.checkpointParkTtlMs ?? DEFAULT_CHECKPOINT_PARK_TTL_MS));
    this.captureCheckpoint = deps.captureCheckpoint;
    this.closeSubprocessForAgent = deps.closeSubprocessForAgent;
    this.onCheckpointPark = deps.onCheckpointPark;
    this.getQuietStatusProjection = deps.getQuietStatusProjection;
  }

  protected override onStart(): void {
    const unregisterTick = this.core.registerTick(EXPIRY_SWEEP_INTERVAL_MS, () => {
      this.expireStaleEscalations();
    });
    this.ctx.effect(() => {
      unregisterTick();
    });
  }

  protected override async onStop(): Promise<void> {
    const entries = [...this.hotWaits.values()];
    for (const entry of entries) {
      entry.cancelTimer();
    }
    await Promise.allSettled(entries.map((entry) => this.transitionToCheckpointPark(entry.escalationId, "daemon_shutdown")));
    this.hotWaits.clear();
  }

  protected override onStopSync(): void {
    const entries = [...this.hotWaits.values()];
    this.hotWaits.clear();
    const now = Date.now();
    const parkExpiresAt = now + this.checkpointParkTtlMs;
    for (const entry of entries) {
      entry.cancelTimer();
      try {
        this.acpRuntime.parkPendingPermissionsForAgent(entry.agentId);
      } catch {
        // Best-effort runtime park
      }
      try {
        this.db.runAtomicWrite(() => {
          this.db.db
            .query(
              "UPDATE escalations SET resume_policy = 'checkpoint_park', expires_at = ? WHERE id = ? AND state = 'pending'",
            )
            .run(parkExpiresAt, entry.escalationId);
          if (entry.taskId) {
            const task = this.db.getTask(entry.taskId);
            if (task && task.status !== "merged" && task.status !== "verified") {
              this.db.upsertTask({ ...task, status: "awaiting_human", updatedAt: now });
            }
          }
        });
      } catch {
        // Best-effort sync shutdown persistence
      }
    }
  }

  public buildDecisionReport(input: BuildDecisionReportInput): DecisionReport {
    if (input.options.length === 0) {
      throw new Error("decision_report_requires_options");
    }
    for (const opt of input.options) {
      const sm = input.steelman[opt.id];
      if (!sm?.trim()) {
        throw new Error(`decision_report_missing_steelman:${opt.id}`);
      }
    }

    const randomizedOptions = shuffleWithRng(input.options, input.rng);
    const orderedSteelman: Record<string, string> = {};
    for (const opt of randomizedOptions) {
      const sm = input.steelman[opt.id];
      if (sm !== undefined) {
        orderedSteelman[opt.id] = sm.trim();
      }
    }

    return {
      evidence: [...input.evidence],
      options: randomizedOptions,
      steelman: orderedSteelman,
      assumptions: [...input.assumptions],
      recommendation: input.recommendation ?? null,
      secondOpinion: input.secondOpinion ?? null,
    };
  }

  public redactDecisionReport(report: DecisionReport, revealRecommendation = false): DecisionReport {
    return {
      evidence: [...report.evidence],
      options: [...report.options],
      steelman: { ...report.steelman },
      assumptions: [...report.assumptions],
      recommendation: revealRecommendation ? (report.recommendation ?? null) : null,
      secondOpinion: report.secondOpinion ?? null,
    };
  }

  public getEscalationView(id: string, opts?: { revealRecommendation?: boolean }): EscalationRecord | null {
    const esc = this.db.getEscalation(id);
    if (!esc) return null;
    return {
      ...esc,
      report: this.redactDecisionReport(esc.report, Boolean(opts?.revealRecommendation)),
    };
  }

  public listPendingEscalationsView(opts?: {
    projectId?: string;
    missionId?: string;
    agentId?: string;
    limit?: number;
    revealRecommendation?: boolean;
  }): EscalationRecord[] {
    return this.db.listPendingEscalations(opts).map((esc) => ({
      ...esc,
      report: this.redactDecisionReport(esc.report, Boolean(opts?.revealRecommendation)),
    }));
  }

  public createPermissionGrantChecker(): (params: {
    agentId: string;
    permClassKey: string;
    commandOrPath: string;
  }) => boolean {
    return (params) => this.checkAndConsumePermissionGrant(params);
  }

  public checkAndConsumePermissionGrant(params: {
    agentId: string;
    permClassKey: string;
    commandOrPath: string;
    now?: number;
  }): boolean {
    const now = params.now ?? Date.now();
    const agent = this.db.getAgent(params.agentId);
    const commandHash = params.commandOrPath ? hashCommandOrPath(params.commandOrPath) : null;
    const grant = this.db.findActivePermissionGrant({
      agentId: params.agentId,
      missionId: agent?.missionId ?? null,
      projectId: agent?.projectId ?? null,
      permClassKey: params.permClassKey,
      commandHash,
      now,
    });
    if (!grant) return false;
    if (grant.scope === "once") {
      try {
        this.db.runAtomicWrite(() => {
          this.db.db.query("DELETE FROM permission_grants WHERE id = ?").run(grant.id);
        });
      } catch {
        // Best-effort consumption of one-shot grant
      }
    }
    return true;
  }

  public countHotWaitForProject(projectId: string | null): number {
    let count = 0;
    for (const entry of this.hotWaits.values()) {
      if (entry.projectId === projectId) {
        count += 1;
      }
    }
    return count;
  }

  public createEscalation(params: {
    id?: string;
    kind: EscalationKind;
    projectId?: string | null;
    missionId?: string | null;
    taskId?: string | null;
    agentId?: string | null;
    sessionId?: string | null;
    riskTier?: RiskTier;
    title: string;
    summary: string;
    report: DecisionReport;
    resumePolicy?: EscalationResumePolicy;
    recommendedOption?: string | null;
    options?: TypedEscalationOption[];
    snoozeUntil?: number | null;
    engagementId?: string | null;
    customReply?: string | null;
    expiresAt?: number | null;
  }): EscalationRecord {
    const now = Date.now();
    const derivedOptions: TypedEscalationOption[] =
      params.options ??
      (params.report.options ?? []).map((o) => ({
        id: o.id,
        label: o.label,
        description: o.summary,
      }));
    const derivedRec = params.recommendedOption ?? params.report.recommendation?.optionId ?? null;
    const record: EscalationRecord = {
      id: params.id ?? newId("esc"),
      kind: params.kind,
      projectId: params.projectId ?? null,
      missionId: params.missionId ?? null,
      taskId: params.taskId ?? null,
      agentId: params.agentId ?? null,
      sessionId: params.sessionId ?? null,
      riskTier: params.riskTier ?? "medium",
      title: params.title,
      summary: params.summary,
      report: params.report,
      state: "pending",
      decision: null,
      decidedBy: null,
      channel: null,
      nonceHash: null,
      resumePolicy: params.resumePolicy ?? "manual",
      recommendedOption: derivedRec,
      options: derivedOptions,
      snoozeUntil: params.snoozeUntil ?? null,
      engagementId: params.engagementId ?? null,
      customReply: params.customReply ?? null,
      createdAt: now,
      expiresAt: params.expiresAt ?? now + this.checkpointParkTtlMs,
      decidedAt: null,
    };

    this.db.runAtomicWrite(() => {
      this.db.insertEscalation(record);
    });
    this.emitEscalationCreated(record);
    return record;
  }

  public async requestPermissionEscalation(
    req: PendingAcpPermissionRecord,
    opts?: RequestPermissionEscalationOpts,
  ): Promise<EscalationRecord> {
    const now = Date.now();
    const agent = this.db.getAgent(req.agentId);
    const projectId = opts?.projectId ?? agent?.projectId ?? null;
    const missionId = opts?.missionId ?? agent?.missionId ?? null;
    const cwd = opts?.cwd ?? agent?.worktreePath ?? null;
    const permClassKey = req.permClassKey?.trim() || "tool";
    const commandHash = hashCommandOrPath(req.commandOrPath || req.title);

    let taskId = opts?.taskId ?? null;
    if (!taskId && projectId) {
      const claimed = this.db
        .listTasks(projectId)
        .find((t) => t.assignedAgentId === req.agentId && (t.status === "claimed" || t.status === "awaiting_human"));
      taskId = claimed?.id ?? null;
    }

    const options: DecisionOption[] = [
      {
        id: "allow_once",
        label: "Allow Once",
        summary: `Permit this specific '${permClassKey}' operation once.`,
        riskTier: opts?.riskTier ?? "medium",
        pros: ["Minimal privilege expansion; applies only to this single operation."],
        cons: ["Agent will ask again if a similar gated operation is needed."],
        reversibility: "partial",
      },
      {
        id: "allow_session",
        label: "Allow For Session",
        summary: `Permit '${permClassKey}' operations for the rest of this agent session.`,
        riskTier: "medium",
        pros: ["Avoids repeated interruptions during multi-step edits or checks."],
        cons: ["Broader grant within the current session."],
        reversibility: "reversible",
      },
      ...(missionId
        ? [
            {
              id: "allow_mission",
              label: "Allow For Mission",
              summary: `Permit '${permClassKey}' operations across this mission (${missionId}).`,
              riskTier: "high" as RiskTier,
              pros: ["Keeps all mission workers unblocked for this capability."],
              cons: ["Applies to all agents in the mission until mission completion."],
              reversibility: "reversible" as const,
            },
          ]
        : []),
      {
        id: "deny",
        label: "Deny Operation",
        summary: `Block this '${permClassKey}' request and keep the boundary closed.`,
        riskTier: "low",
        pros: ["Zero risk of unintended side effects outside policy."],
        cons: ["The current step may fail or require an alternative approach."],
        reversibility: "reversible",
      },
    ];

    const steelman: Record<string, string> = {
      allow_once: "Best balance of progress and least-privilege safety when only one gated action is needed.",
      allow_session: "Reduces operator fatigue when the agent needs several related operations in one session.",
      ...(missionId
        ? {
            allow_mission:
              "Prevents repeated interruptions across a multi-task mission that legitimately requires this capability.",
          }
        : {}),
      deny: "Enforces strict safety boundaries when the action's target, command, or necessity is uncertain.",
    };

    const report = this.buildDecisionReport({
      evidence: [
        `permClassKey=${permClassKey}`,
        `commandHash=${commandHash}`,
        `commandOrPath=${req.commandOrPath}`,
        `reason=${req.reason}`,
        `agentId=${req.agentId}`,
        ...(cwd ? [`cwd=${cwd}`] : []),
      ],
      options,
      steelman,
      assumptions: [
        {
          id: "asm_perm_scope",
          statement: `Granting '${permClassKey}' applies to '${req.commandOrPath || req.title}'.`,
          confidence: "high",
          verified: true,
          evidenceRef: `perm:${permClassKey}:${commandHash}`,
        },
      ],
      recommendation: opts?.recommendation ?? null,
    });

    const overCap = this.countHotWaitForProject(projectId) >= this.maxParkedPerProject;
    const escalation: EscalationRecord = {
      id: req.permissionId,
      kind: "permission",
      projectId,
      missionId,
      taskId,
      agentId: req.agentId,
      sessionId: req.sessionId,
      riskTier: opts?.riskTier ?? "medium",
      title: req.title,
      summary: req.reason,
      report,
      state: "pending",
      decision: null,
      decidedBy: null,
      channel: null,
      nonceHash: null,
      resumePolicy: "resume_turn",
      createdAt: now,
      expiresAt: now + this.hotWaitMs,
      decidedAt: null,
    };

    this.db.runAtomicWrite(() => {
      this.db.insertEscalation(escalation);
      this.db.addInboxNotice("action", `Approval needed (${permClassKey}): ${req.title.slice(0, 100)}`, {
        projectId: projectId ?? undefined,
        agentId: req.agentId,
      });
    });

    const entry: HotWaitEntry = {
      escalationId: escalation.id,
      permissionId: req.permissionId,
      agentId: req.agentId,
      sessionId: req.sessionId,
      projectId,
      missionId,
      taskId,
      cwd,
      permClassKey,
      commandOrPath: req.commandOrPath,
      commandHash,
      yieldedEffectId: opts?.effectId,
      yieldedSlot: false,
      cancelTimer: () => {},
    };
    this.hotWaits.set(escalation.id, entry);

    if (overCap) {
      await this.transitionToCheckpointPark(escalation.id, "parked_subprocess_cap");
      return this.db.getEscalation(escalation.id) ?? escalation;
    }

    entry.yieldedSlot = this.core.yieldWorkSlot(opts?.effectId);
    entry.cancelTimer = this.ctx.setTimeout(() => {
      void this.transitionToCheckpointPark(escalation.id, "hot_wait_timeout");
    }, this.hotWaitMs);

    this.emitEscalationCreated(escalation);
    return escalation;
  }

  public async transitionToCheckpointPark(escalationId: string, reason = "hot_wait_timeout"): Promise<EscalationRecord | null> {
    const entry = this.hotWaits.get(escalationId);
    if (!entry) {
      return this.db.getEscalation(escalationId);
    }
    if (entry.parkingPromise) {
      await entry.parkingPromise;
      return this.db.getEscalation(escalationId);
    }

    const doPark = async (): Promise<void> => {
      entry.cancelTimer();
      this.hotWaits.delete(escalationId);

      const current = this.db.getEscalation(escalationId);
      if (current?.state !== "pending") {
        return;
      }

      const agent = this.db.getAgent(entry.agentId);
      const cwd = entry.cwd ?? agent?.worktreePath ?? null;
      let checkpointSha: string | null = null;
      if (this.captureCheckpoint && cwd) {
        try {
          const snap = await this.captureCheckpoint({
            agentId: entry.agentId,
            cwd,
            taskId: entry.taskId,
            projectId: entry.projectId,
          });
          checkpointSha = snap?.commitSha ?? null;
        } catch {
          // Non-git or unavailable cwd falls back cleanly
        }
      }

      try {
        this.acpRuntime.parkPendingPermissionsForAgent(entry.agentId);
      } catch {
        // Ignore if runtime already cleared
      }

      if (this.closeSubprocessForAgent) {
        try {
          await this.closeSubprocessForAgent(entry.agentId, entry.sessionId);
        } catch {
          // Best-effort subprocess close
        }
      }

      const now = Date.now();
      const parkExpiresAt = now + this.checkpointParkTtlMs;

      const updatedEsc = this.db.runAtomicWrite(() => {
        const fresh = this.db.getEscalation(escalationId);
        if (fresh?.state !== "pending") return fresh;

        this.db.db
          .query(
            "UPDATE escalations SET resume_policy = 'checkpoint_park', expires_at = ? WHERE id = ? AND state = 'pending'",
          )
          .run(parkExpiresAt, escalationId);

        if (entry.taskId) {
          const task = this.db.getTask(entry.taskId);
          if (task && task.status !== "merged" && task.status !== "verified") {
            this.db.upsertTask({
              ...task,
              status: "awaiting_human",
              checkpointSha: checkpointSha ?? task.checkpointSha ?? null,
              updatedAt: now,
            });
          }
        }

        if (agent && agent.status !== "stopped") {
          this.db.updateAgentStatus(agent.id, "requires_action", {
            pid: null,
            lastSummary: `Checkpoint-parked (${reason}): ${fresh.title.slice(0, 60)}`,
          });
        }

        return this.db.getEscalation(escalationId);
      });

      if (updatedEsc) {
        this.core.emitDirectEvent("global:status", "escalation.parked", {
          escalation: this.redactEscalation(updatedEsc),
          reason,
          checkpointSha,
        });
        if (updatedEsc.projectId && entry.taskId) {
          const task = this.db.getTask(entry.taskId);
          if (task) {
            this.core.emitDirectEvent(`project:${updatedEsc.projectId}:board`, "task.updated", task);
          }
        }
        this.core.emitDirectEvent("global:status", "status.updated", { parkedEscalationId: updatedEsc.id });
        try {
          this.onCheckpointPark?.(updatedEsc);
        } catch {
          // Isolate callback errors
        }
      }
    };

    entry.parkingPromise = doPark();
    await entry.parkingPromise;
    return this.db.getEscalation(escalationId);
  }

  public respondToEscalation(cmd: RespondToEscalationInput): RespondToEscalationResult {
    const commandId = cmd.commandId ?? newId("cmd");

    return this.core.commitCommand(commandId, "escalation.respond", () => {
      const claimed = this.db.claimEscalationDecision({
        id: cmd.escalationId,
        decision: cmd.decision,
        customReply: cmd.customReply ?? null,
        decidedBy: cmd.decidedBy ?? "operator",
        channel: cmd.channel ?? "rpc",
      });
      if (!claimed) {
        const existing = this.db.getEscalation(cmd.escalationId);
        if (existing) {
          throw new Error("escalation_not_pending");
        }
        throw new Error(`escalation_not_found:${cmd.escalationId}`);
      }

      const wait = this.hotWaits.get(claimed.id);
      let grant: PermissionGrantRecord | null = null;
      let resumeInfo: EscalationResumeInfo | null = null;
      let resumedMode: RespondToEscalationResult["resumedMode"] = claimed.resumePolicy;

      const grantScope = mapDecisionToGrantScope(cmd.decision);
      const { permClassKey, commandHash } = this.extractPermissionMeta(claimed, wait);

      if (wait) {
        this.hotWaits.delete(claimed.id);
        wait.cancelTimer();
        if (wait.yieldedSlot) {
          this.core.reclaimWorkSlot(wait.yieldedEffectId);
        }
        resumedMode = "live_wait";
        this.acpRuntime.resolvePermission(wait.permissionId, mapDecisionToAcp(cmd.decision));

        if (grantScope && grantScope !== "once") {
          grant = this.persistGrant({
            escalation: claimed,
            scope: grantScope,
            permClassKey,
            commandHash,
            grantedBy: cmd.decidedBy ?? "operator",
          });
        }
      } else if (claimed.resumePolicy === "checkpoint_park") {
        resumedMode = "checkpoint_park";
        if (grantScope) {
          grant = this.persistGrant({
            escalation: claimed,
            scope: grantScope,
            permClassKey,
            commandHash,
            grantedBy: cmd.decidedBy ?? "operator",
          });
          if (claimed.taskId) {
            const task = this.db.getTask(claimed.taskId);
            if (task) {
              const readyTask =
                task.status === "awaiting_human"
                  ? { ...task, status: "ready" as const, updatedAt: Date.now() }
                  : task;
              if (readyTask !== task) {
                this.db.upsertTask(readyTask);
              }
              resumeInfo = {
                taskId: readyTask.id,
                checkpointSha: readyTask.checkpointSha ?? null,
                projectId: claimed.projectId ?? readyTask.projectId,
                agentId: claimed.agentId ?? readyTask.assignedAgentId ?? null,
                missionId: claimed.missionId ?? readyTask.missionId ?? null,
              };
            }
          }
        } else if (claimed.taskId) {
          const task = this.db.getTask(claimed.taskId);
          if (task && task.status === "awaiting_human") {
            this.db.upsertTask({ ...task, status: "blocked", updatedAt: Date.now() });
          }
        }
      }

      const redacted = this.redactEscalation(claimed);
      const events: Array<{ topic: SubscriptionTopic; eventType: string; payload: unknown }> = [
        { topic: "global:status", eventType: "escalation.decided", payload: redacted },
      ];

      // Clear agent requires_action immediately when no pending escalations remain for this agent
      // (covers manual resumePolicy and non-live_wait approvals that previously left rows stuck in "needs").
      if (claimed.agentId && !wait) {
        const agent = this.db.getAgent(claimed.agentId);
        if (agent && agent.status === "requires_action") {
          const remainingForAgent = this.db
            .listPendingEscalations({ agentId: claimed.agentId })
            .length > 0;
          if (!remainingForAgent) {
            const summary = `Escalation ${cmd.decision}: ${claimed.title.slice(0, 50)}`;
            this.db.updateAgentStatus(agent.id, "idle", { lastSummary: summary });
            events.push({
              topic: "global:status",
              eventType: "agent.status",
              payload: { agentId: agent.id, status: "idle", lastSummary: summary },
            });
          }
        }
      }

      if (claimed.projectId && claimed.taskId) {
        const latestTask = this.db.getTask(claimed.taskId);
        if (latestTask) {
          events.push({ topic: `project:${claimed.projectId}:board`, eventType: "task.updated", payload: latestTask });
        }
      }

      events.push({ topic: "global:status", eventType: "status.updated", payload: this.buildQuietStatusPayload() });

      if (this.channels) {
        void this.channels.notifyResolvedAll({
          ...toChannelPayload(redacted),
          decision: claimed.decision ?? null,
          state: claimed.state,
        });
      }

      return {
        result: {
          escalation: redacted,
          resumedMode,
          permissionGrant: grant,
          resumeInfo,
        },
        applyProjections: () => {},
        events,
        effects: [],
      };
    });
  }

  public handleEscalationRespond(cmd: Extract<RpcCommand, { type: "escalation.respond" }>): RespondToEscalationResult {
    return this.respondToEscalation({
      commandId: cmd.commandId,
      escalationId: cmd.escalationId,
      decision: cmd.decision,
      customReply: cmd.customReply,
      decidedBy: cmd.decidedBy,
      channel: cmd.channel,
    });
  }

  public handleEscalationDecide(cmd: Extract<RpcCommand, { type: "escalation.decide" }>): RespondToEscalationResult {
    return this.respondToEscalation({
      commandId: cmd.commandId,
      escalationId: cmd.escalationId,
      decision: cmd.decision,
      customReply: cmd.customReply,
      decidedBy: cmd.decidedBy,
      channel: cmd.channel ?? "escalation.decide",
    });
  }

  public handleEscalationSnooze(cmd: Extract<RpcCommand, { type: "escalation.snooze" }>): {
    escalation: EscalationRecord;
    snoozeUntil: number;
  } {
    const snoozeUntil = cmd.snoozeUntil ?? Date.now() + (cmd.snoozeMs ?? 15 * 60 * 1000);
    return this.core.commitCommand(cmd.commandId, cmd.type, () => {
      const updated = this.db.snoozeEscalation(cmd.escalationId, snoozeUntil);
      if (!updated) {
        const existing = this.db.getEscalation(cmd.escalationId);
        if (existing) throw new Error("escalation_not_pending");
        throw new Error(`escalation_not_found:${cmd.escalationId}`);
      }
      const redacted = this.redactEscalation(updated);
      return {
        result: { escalation: redacted, snoozeUntil },
        applyProjections: () => {},
        events: [
          { topic: "global:status", eventType: "escalation.snoozed", payload: redacted },
          { topic: "global:status", eventType: "status.updated", payload: this.buildQuietStatusPayload() },
        ],
        effects: [],
      };
    });
  }

  public async requestSecondOpinion(
    escalationId: string,
    runCrossFamilyFn: CrossFamilyEvaluatorFn,
  ): Promise<EscalationRecord> {
    const esc = this.db.getEscalation(escalationId);
    if (!esc) {
      throw new Error(`escalation_not_found:${escalationId}`);
    }

    const blindReport: Omit<DecisionReport, "recommendation"> = {
      evidence: [...esc.report.evidence],
      options: [...esc.report.options],
      steelman: { ...esc.report.steelman },
      assumptions: [...esc.report.assumptions],
      secondOpinion: esc.report.secondOpinion ?? null,
    };
    const blindEscalation: EscalationRecord = {
      ...esc,
      report: {
        ...blindReport,
        recommendation: null,
      },
    };

    const secondOpinion = await runCrossFamilyFn({
      escalation: blindEscalation,
      blindReport,
    });

    const updated = this.db.updateEscalationSecondOpinion(escalationId, secondOpinion);
    if (!updated) {
      throw new Error(`escalation_not_found:${escalationId}`);
    }
    const redacted = this.redactEscalation(updated);
    this.core.emitDirectEvent("global:status", "escalation.second_opinion", redacted);
    return redacted;
  }

  public expireStaleEscalations(now = Date.now()): EscalationRecord[] {
    const expired = this.db.expirePendingEscalations(now);
    for (const esc of expired) {
      const wait = this.hotWaits.get(esc.id);
      if (wait) {
        this.hotWaits.delete(esc.id);
        wait.cancelTimer();
        if (wait.yieldedSlot) {
          this.core.reclaimWorkSlot(wait.yieldedEffectId);
        }
        this.acpRuntime.cancelPendingPermission(wait.permissionId, "escalation_expired");
      }
      if (esc.taskId) {
        const task = this.db.getTask(esc.taskId);
        if (task && task.status === "awaiting_human") {
          this.db.runAtomicWrite(() => {
            this.db.upsertTask({ ...task, status: "blocked", updatedAt: now });
          });
        }
      }
      this.core.emitDirectEvent("global:status", "escalation.expired", this.redactEscalation(esc));
    }
    if (expired.length > 0) {
      this.core.emitDirectEvent("global:status", "status.updated", this.buildQuietStatusPayload());
    }
    return expired;
  }

  private buildQuietStatusPayload(): Partial<QuietStatusProjection> {
    if (this.getQuietStatusProjection) {
      return this.getQuietStatusProjection();
    }
    const pendingEscalations = this.db
      .listPendingEscalations()
      .map((esc) => this.redactEscalation(esc));
    return {
      ...this.db.getQuietStatusCounts(),
      pendingEscalations,
    };
  }

  private redactEscalation(esc: EscalationRecord): EscalationRecord {
    return {
      ...esc,
      report: this.redactDecisionReport(esc.report, false),
    };
  }

  private emitEscalationCreated(esc: EscalationRecord): void {
    const redacted = this.redactEscalation(esc);
    this.core.emitDirectEvent("global:status", "escalation.created", redacted);
    this.core.emitDirectEvent("global:status", "status.updated", this.buildQuietStatusPayload());
    if (this.channels) {
      void this.channels.notifyAll(toChannelPayload(redacted));
    }
  }

  private extractPermissionMeta(
    esc: EscalationRecord,
    wait?: HotWaitEntry,
  ): { permClassKey: string; commandHash: string | null } {
    if (wait) {
      return { permClassKey: wait.permClassKey, commandHash: wait.commandHash };
    }
    let permClassKey = "tool";
    let commandHash: string | null = null;
    for (const line of esc.report.evidence) {
      if (line.startsWith("permClassKey=")) {
        permClassKey = line.slice("permClassKey=".length).trim() || permClassKey;
      } else if (line.startsWith("commandHash=")) {
        commandHash = line.slice("commandHash=".length).trim() || null;
      }
    }
    for (const asm of esc.report.assumptions) {
      if (asm.evidenceRef?.startsWith("perm:")) {
        const parts = asm.evidenceRef.split(":");
        if (parts[1]) permClassKey = parts[1];
        if (parts[2]) commandHash = parts[2];
      }
    }
    return { permClassKey, commandHash };
  }

  private persistGrant(params: {
    escalation: EscalationRecord;
    scope: PermissionGrantScope;
    permClassKey: string;
    commandHash: string | null;
    grantedBy: string;
  }): PermissionGrantRecord {
    const now = Date.now();
    const grant: PermissionGrantRecord = {
      id: newId("prm"),
      projectId: params.escalation.projectId ?? null,
      missionId: params.escalation.missionId ?? null,
      agentId: params.escalation.agentId ?? null,
      permClassKey: params.permClassKey,
      commandHash: params.commandHash,
      scope: params.scope,
      grantedBy: params.grantedBy,
      escalationId: params.escalation.id,
      expiresAt: params.scope === "once" ? now + 60 * 60_000 : null,
      createdAt: now,
    };
    this.db.insertPermissionGrant(grant);
    return grant;
  }
}
