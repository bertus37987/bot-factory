import {
  newId,
  type BillingMode,
  type BudgetBreachNotice,
  type BudgetPolicyRecord,
  type BudgetScopeType,
  type BudgetSummaryProjection,
  type DecisionOption,
  type EscalationRecord,
  type HubConfig,
  type ModelPricing,
  type RpcCommand,
  type RuntimeKind,
  type SubscriptionTopic,
  type UsageCostStatus,
  type UsageLedgerRecord,
} from "@bot-factory/shared";
import type { CommandCore, EffectGuardResult } from "../core/commandCore";
import type { OutboxEffectRow, StateDatabase } from "../db/database";
import type { Context } from "../kernel/context";
import { Service } from "../kernel/service";

const GUARDED_LLM_EFFECTS = new Set([
  "task.run",
  "pm.goal.turn",
  "subagent.run",
  "bot.message.turn",
  "task.verify.run",
  "mission.quick.turn",
]);

const DEFAULT_RATE_LIMIT_COOLDOWN_MS = 5 * 60_000;
const RATE_LIMIT_WINDOW_MS = 5 * 60_000;
const RATE_LIMIT_TRIP_COUNT = 2;
const CAP_BLOCK_RETRY_MS = 30_000;

export type CostAccuracy = "exact" | "estimated" | "unknown_byos";

export interface CostLedgerServiceDeps {
  db: StateDatabase;
  core: CommandCore;
  getConfig: () => HubConfig;
  onBudgetBreach?: (event: {
    entry: UsageLedgerRecord;
    scope: BudgetBreachNotice;
    escalation: EscalationRecord;
  }) => void;
}

export interface RecordTurnUsageInput {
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
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  reportedCostUsd?: number | null;
  tokensEstimated?: boolean;
  meta?: Record<string, unknown>;
  now?: number;
}

export interface RecordTurnUsageResult {
  entry: UsageLedgerRecord;
  accuracy: CostAccuracy;
  breached: boolean;
  softBreached: boolean;
  notices: BudgetBreachNotice[];
  scope?: BudgetBreachNotice;
  escalation?: EscalationRecord;
}

export interface RateLimitState {
  provider: string;
  hitsInWindow: number;
  coolingDown: boolean;
  cooldownUntil: number | null;
}

interface ResolvedScopes {
  projectId?: string;
  missionId?: string;
  scheduleId?: string;
  taskId?: string;
  agentId?: string;
  provider?: string;
}

function nonNegInt(value: number | undefined | null): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return 0;
  return Math.trunc(value);
}

function startOfUtcDayMs(now = Date.now()): number {
  const d = new Date(now);
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

/**
 * Control-plane Kernel Service owning usage_ledger accounting, hierarchical budget
 * cap enforcement (global_daily -> schedule -> project -> mission -> task),
 * global kill-switch gating, and BYOS rate-limit circuit-breaker cooldowns.
 */
export class CostLedgerService extends Service {
  private readonly db: StateDatabase;
  private readonly core: CommandCore;
  private readonly getConfig: () => HubConfig;
  private readonly onBudgetBreach?: CostLedgerServiceDeps["onBudgetBreach"];
  private readonly rateLimitHits = new Map<string, number[]>();
  private readonly providerCooldownUntil = new Map<string, number>();

  constructor(ctx: Context, deps: CostLedgerServiceDeps) {
    super(ctx, { name: "costLedger", provide: "costLedger" });
    this.db = deps.db;
    this.core = deps.core;
    this.getConfig = deps.getConfig;
    this.onBudgetBreach = deps.onBudgetBreach;
  }

  protected override onStart(): void {
    const unregisterGuard = this.core.registerEffectGuard((eff) => this.evaluateEffectGuard(eff));
    this.ctx.effect(() => {
      unregisterGuard();
    });
  }

  protected override onStop(): void {
    this.rateLimitHits.clear();
    this.providerCooldownUntil.clear();
  }

  protected override onStopSync(): void {
    this.rateLimitHits.clear();
    this.providerCooldownUntil.clear();
  }

  public resolveModelCost(params: {
    provider: string;
    model: string;
    billingMode?: BillingMode | null;
    tokenIn: number;
    tokenOut: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
    reportedCostUsd?: number | null;
    tokensEstimated?: boolean;
  }): {
    costUsd: number;
    costStatus: UsageCostStatus;
    billingMode: BillingMode | null;
    accuracy: CostAccuracy;
  } {
    const cfg = this.getConfig();
    const providerCfg = cfg.providers[params.provider];
    const billingMode: BillingMode | null = params.billingMode ?? providerCfg?.billingMode ?? null;

    if (
      typeof params.reportedCostUsd === "number" &&
      Number.isFinite(params.reportedCostUsd) &&
      params.reportedCostUsd >= 0
    ) {
      return {
        costUsd: params.reportedCostUsd,
        costStatus: "reported",
        billingMode,
        accuracy: "exact",
      };
    }

    if (billingMode === "local_free") {
      return {
        costUsd: 0,
        costStatus: "local_free",
        billingMode,
        accuracy: "exact",
      };
    }

    if (billingMode === "byos_subscription") {
      return {
        costUsd: 0,
        costStatus: "byos_included",
        billingMode,
        accuracy: "unknown_byos",
      };
    }

    const pricing = this.lookupModelPricing(params.provider, params.model);
    if (pricing) {
      const costUsd =
        (params.tokenIn / 1_000_000) * pricing.inputPer1M +
        (params.tokenOut / 1_000_000) * pricing.outputPer1M +
        (params.cacheReadTokens / 1_000_000) * (pricing.cacheReadPer1M ?? 0) +
        (params.cacheWriteTokens / 1_000_000) * (pricing.cacheWritePer1M ?? 0);
      const estimated = Boolean(params.tokensEstimated);
      return {
        costUsd,
        costStatus: estimated ? "estimated" : "priced",
        billingMode,
        accuracy: estimated ? "estimated" : "exact",
      };
    }

    return {
      costUsd: 0,
      costStatus: "unpriced",
      billingMode,
      accuracy: "unknown_byos",
    };
  }

  private lookupModelPricing(provider: string, model: string): ModelPricing | undefined {
    const providerCfg = this.getConfig().providers[provider];
    if (!providerCfg) return undefined;
    const direct = providerCfg.models[model];
    if (direct?.pricing) return direct.pricing;
    for (const entry of Object.values(providerCfg.models)) {
      if (entry.id === model && entry.pricing) {
        return entry.pricing;
      }
    }
    return undefined;
  }

  private resolveEffectScopes(eff: OutboxEffectRow): ResolvedScopes {
    const payload = eff.payload;
    let projectId = nonEmptyString(payload.projectId);
    let missionId = nonEmptyString(payload.missionId) ?? nonEmptyString(payload.goalId);
    let scheduleId = nonEmptyString(payload.scheduleId);
    const taskId = nonEmptyString(payload.taskId);
    const agentId =
      nonEmptyString(payload.agentId) ??
      nonEmptyString(payload.pmAgentId) ??
      nonEmptyString(payload.subagentId);
    let provider = nonEmptyString(payload.provider);

    if (taskId) {
      const task = this.db.getTask(taskId);
      if (task) {
        projectId = projectId ?? task.projectId;
        missionId = missionId ?? nonEmptyString(task.missionId);
      }
    }

    if (agentId) {
      const agent = this.db.getAgent(agentId);
      if (agent) {
        projectId = projectId ?? nonEmptyString(agent.projectId);
        missionId = missionId ?? nonEmptyString(agent.missionId);
        provider = provider ?? nonEmptyString(agent.provider);
      }
    }

    if (missionId && !scheduleId) {
      const row = this.db.db
        .query("SELECT schedule_id FROM team_goals WHERE id = ?")
        .get(missionId) as { schedule_id?: string | null } | null;
      scheduleId = nonEmptyString(row?.schedule_id);
    }

    return { projectId, missionId, scheduleId, taskId, agentId, provider };
  }

  public evaluateEffectGuard(eff: OutboxEffectRow, now = Date.now()): EffectGuardResult {
    if (!GUARDED_LLM_EFFECTS.has(eff.effectType)) {
      return { allow: true };
    }

    const globalPolicy = this.db.getBudgetPolicy("global_daily", "global");
    if (globalPolicy?.killSwitch) {
      return {
        allow: false,
        reason: "budget_kill_switch_active",
        retryAt: now + CAP_BLOCK_RETRY_MS,
      };
    }

    const scopes = this.resolveEffectScopes(eff);

    if (scopes.provider) {
      const cb = this.isProviderCoolingDown(scopes.provider, now);
      if (cb.coolingDown) {
        return {
          allow: false,
          reason: `byos_rate_limit_cooldown:${scopes.provider}`,
          retryAt: cb.retryAt ?? now + DEFAULT_RATE_LIMIT_COOLDOWN_MS,
        };
      }
    }

    const chain = this.buildScopeChain(scopes);
    const cfg = this.getConfig();
    const isByosProvider = Boolean(
      scopes.provider && cfg.providers[scopes.provider]?.billingMode === "byos_subscription",
    );

    for (const item of chain) {
      const policy = this.db.getBudgetPolicy(item.scopeType, item.scopeId);
      if (!policy) continue;
      if (policy.killSwitch) {
        return {
          allow: false,
          reason: `budget_kill_switch_active:${item.scopeType}:${item.scopeId}`,
          retryAt: now + CAP_BLOCK_RETRY_MS,
        };
      }

      const totals = this.db.getUsageTotalsForScope(
        item.scopeType,
        item.scopeId,
        item.scopeType === "global_daily" ? startOfUtcDayMs(now) : undefined,
      );

      if (policy.hardUsd !== null && policy.hardUsd !== undefined && totals.costUsd >= policy.hardUsd) {
        return {
          allow: false,
          reason: `budget_hard_usd_exceeded:${item.scopeType}:${item.scopeId}`,
          retryAt: now + CAP_BLOCK_RETRY_MS,
        };
      }

      if (policy.maxTurns !== null && policy.maxTurns !== undefined && totals.count >= policy.maxTurns) {
        return {
          allow: false,
          reason: `budget_max_turns_exceeded:${item.scopeType}:${item.scopeId}`,
          retryAt: now + CAP_BLOCK_RETRY_MS,
        };
      }

      if (
        isByosProvider &&
        policy.maxByosCallsPerHour !== null &&
        policy.maxByosCallsPerHour !== undefined
      ) {
        const calls = this.db.countByosCallsSince(now - 3_600_000, {
          ...(item.scopeType === "project" ? { projectId: item.scopeId } : {}),
          ...(item.scopeType === "mission" ? { missionId: item.scopeId } : {}),
        });
        if (calls >= policy.maxByosCallsPerHour) {
          return {
            allow: false,
            reason: `byos_hourly_cap_exceeded:${item.scopeType}:${item.scopeId}`,
            retryAt: now + 60_000,
          };
        }
      }
    }

    return { allow: true };
  }

  private buildScopeChain(scopes: {
    scheduleId?: string | null;
    projectId?: string | null;
    missionId?: string | null;
    taskId?: string | null;
  }): Array<{ scopeType: BudgetScopeType; scopeId: string }> {
    const chain: Array<{ scopeType: BudgetScopeType; scopeId: string }> = [
      { scopeType: "global_daily", scopeId: "global" },
    ];
    if (scopes.scheduleId) chain.push({ scopeType: "schedule", scopeId: scopes.scheduleId });
    if (scopes.projectId) chain.push({ scopeType: "project", scopeId: scopes.projectId });
    if (scopes.missionId) chain.push({ scopeType: "mission", scopeId: scopes.missionId });
    if (scopes.taskId) chain.push({ scopeType: "task", scopeId: scopes.taskId });
    return chain;
  }

  public recordTurnUsage(input: RecordTurnUsageInput): RecordTurnUsageResult {
    const now = input.now ?? Date.now();
    const tokenIn = nonNegInt(input.tokenIn);
    const tokenOut = nonNegInt(input.tokenOut);
    const cacheReadTokens = nonNegInt(input.cacheReadTokens);
    const cacheWriteTokens = nonNegInt(input.cacheWriteTokens);

    const resolved = this.resolveModelCost({
      provider: input.provider,
      model: input.model,
      billingMode: input.billingMode,
      tokenIn,
      tokenOut,
      cacheReadTokens,
      cacheWriteTokens,
      reportedCostUsd: input.reportedCostUsd,
      tokensEstimated: input.tokensEstimated,
    });

    let projectId = input.projectId ?? null;
    let missionId = input.missionId ?? null;
    let scheduleId = input.scheduleId ?? null;
    if (input.taskId && (!projectId || !missionId)) {
      const task = this.db.getTask(input.taskId);
      if (task) {
        projectId = projectId ?? task.projectId;
        missionId = missionId ?? task.missionId ?? null;
      }
    }
    if (missionId && !scheduleId) {
      const row = this.db.db
        .query("SELECT schedule_id FROM team_goals WHERE id = ?")
        .get(missionId) as { schedule_id?: string | null } | null;
      scheduleId = row?.schedule_id ?? null;
    }

    const entry: UsageLedgerRecord = {
      id: newId("usg"),
      ts: now,
      provider: input.provider,
      model: input.model,
      runtimeKind: input.runtimeKind,
      billingMode: resolved.billingMode,
      projectId,
      missionId,
      scheduleId,
      taskId: input.taskId ?? null,
      agentId: input.agentId ?? null,
      sessionId: input.sessionId ?? null,
      tokenIn,
      tokenOut,
      cacheReadTokens,
      cacheWriteTokens,
      costUsd: resolved.costUsd,
      costStatus: resolved.costStatus,
      meta: {
        ...(input.meta ?? {}),
        accuracy: resolved.accuracy,
      },
    };

    const notices: BudgetBreachNotice[] = [];
    let hardBreachScope: BudgetBreachNotice | undefined;
    let escalation: EscalationRecord | undefined;
    let softBreached = false;

    this.db.runAtomicWrite(() => {
      this.db.insertUsageLedger(entry);

      const chain = this.buildScopeChain({ scheduleId, projectId, missionId, taskId: input.taskId });
      for (const item of chain) {
        const policy = this.db.getBudgetPolicy(item.scopeType, item.scopeId);
        if (!policy) continue;

        const totals = this.db.getUsageTotalsForScope(
          item.scopeType,
          item.scopeId,
          item.scopeType === "global_daily" ? startOfUtcDayMs(now) : undefined,
        );

        if (policy.killSwitch) {
          const notice: BudgetBreachNotice = {
            scopeType: item.scopeType,
            scopeId: item.scopeId,
            kind: "kill_switch",
            currentValue: totals.costUsd,
            limitValue: 0,
          };
          notices.push(notice);
          hardBreachScope = hardBreachScope ?? notice;
          continue;
        }

        if (policy.hardUsd !== null && policy.hardUsd !== undefined && totals.costUsd >= policy.hardUsd) {
          const notice: BudgetBreachNotice = {
            scopeType: item.scopeType,
            scopeId: item.scopeId,
            kind: "hard",
            currentValue: totals.costUsd,
            limitValue: policy.hardUsd,
          };
          notices.push(notice);
          hardBreachScope = hardBreachScope ?? notice;
          continue;
        }

        if (policy.maxTurns !== null && policy.maxTurns !== undefined && totals.count >= policy.maxTurns) {
          const notice: BudgetBreachNotice = {
            scopeType: item.scopeType,
            scopeId: item.scopeId,
            kind: "hard",
            currentValue: totals.count,
            limitValue: policy.maxTurns,
          };
          notices.push(notice);
          hardBreachScope = hardBreachScope ?? notice;
          continue;
        }

        if (
          resolved.billingMode === "byos_subscription" &&
          policy.maxByosCallsPerHour !== null &&
          policy.maxByosCallsPerHour !== undefined
        ) {
          const byosCalls = this.db.countByosCallsSince(now - 3_600_000, {
            ...(item.scopeType === "project" ? { projectId: item.scopeId } : {}),
            ...(item.scopeType === "mission" ? { missionId: item.scopeId } : {}),
          });
          if (byosCalls >= policy.maxByosCallsPerHour) {
            const notice: BudgetBreachNotice = {
              scopeType: item.scopeType,
              scopeId: item.scopeId,
              kind: "byos_rate",
              currentValue: byosCalls,
              limitValue: policy.maxByosCallsPerHour,
            };
            notices.push(notice);
            hardBreachScope = hardBreachScope ?? notice;
            continue;
          }
        }

        if (policy.softUsd !== null && policy.softUsd !== undefined && totals.costUsd >= policy.softUsd) {
          softBreached = true;
          const notice: BudgetBreachNotice = {
            scopeType: item.scopeType,
            scopeId: item.scopeId,
            kind: "soft",
            currentValue: totals.costUsd,
            limitValue: policy.softUsd,
          };
          notices.push(notice);
          this.db.addInboxNotice(
            "warn",
            `Soft budget threshold reached for ${item.scopeType}:${item.scopeId} ($${totals.costUsd.toFixed(4)} / $${policy.softUsd.toFixed(2)})`,
            {
              projectId: projectId ?? undefined,
              agentId: input.agentId ?? undefined,
            },
          );
        }
      }

      if (hardBreachScope) {
        escalation = this.createOrReuseBudgetEscalation(entry, hardBreachScope, now);
      }
    });

    if (hardBreachScope && escalation) {
      this.core.emitDirectEvent("global:status", "budget.breached", {
        scope: hardBreachScope,
        escalation,
        entryId: entry.id,
      });
      this.core.emitDirectEvent("global:status", "escalation.created", escalation);
      try {
        this.onBudgetBreach?.({ entry, scope: hardBreachScope, escalation });
      } catch {
        // Isolate observer callback failures
      }
    }

    return {
      entry,
      accuracy: resolved.accuracy,
      breached: Boolean(hardBreachScope),
      softBreached,
      notices,
      ...(hardBreachScope ? { scope: hardBreachScope } : {}),
      ...(escalation ? { escalation } : {}),
    };
  }

  private createOrReuseBudgetEscalation(
    entry: UsageLedgerRecord,
    breach: BudgetBreachNotice,
    now: number,
  ): EscalationRecord {
    const existing = this.db
      .listPendingEscalations({
        projectId: entry.projectId ?? undefined,
        missionId: entry.missionId ?? undefined,
        agentId: entry.agentId ?? undefined,
        limit: 50,
      })
      .find(
        (e) =>
          e.kind === "budget_breach" &&
          e.report.evidence.some((line) => line.includes(`${breach.scopeType}:${breach.scopeId}`)),
      );
    if (existing) return existing;

    const options: DecisionOption[] = [
      {
        id: "raise_cap_50pct",
        label: "Raise Cap & Resume",
        summary: `Increase the ${breach.scopeType} (${breach.scopeId}) cap and allow execution to continue.`,
        riskTier: "medium",
        pros: ["Unblocks in-flight work immediately without losing progress."],
        cons: ["Increases total spend beyond the previously configured limit."],
        reversibility: "reversible",
      },
      {
        id: "keep_paused",
        label: "Keep Paused & Review",
        summary: "Leave the affected work paused so the operator can inspect spend and adjust scope manually.",
        riskTier: "low",
        pros: ["Guarantees zero additional spend until explicit operator action."],
        cons: ["Delays mission/task completion until resumed."],
        reversibility: "reversible",
      },
    ];

    const esc: EscalationRecord = {
      id: newId("esc"),
      kind: "budget_breach",
      projectId: entry.projectId ?? null,
      missionId: entry.missionId ?? null,
      taskId: entry.taskId ?? null,
      agentId: entry.agentId ?? null,
      sessionId: entry.sessionId ?? null,
      riskTier: "high",
      title: `Budget cap reached (${breach.scopeType}:${breach.scopeId})`,
      summary: `Scope ${breach.scopeType}:${breach.scopeId} reached ${breach.currentValue.toFixed(4)} (limit ${breach.limitValue}).`,
      report: {
        evidence: [
          `scope=${breach.scopeType}:${breach.scopeId}`,
          `breachKind=${breach.kind}`,
          `currentValue=${breach.currentValue}`,
          `limitValue=${breach.limitValue}`,
          `provider=${entry.provider}`,
          `model=${entry.model}`,
        ],
        options,
        steelman: {
          raise_cap_50pct: "Preserves momentum when the remaining work is small and higher-value than the marginal spend.",
          keep_paused: "Protects against runaway loops or unexpected pricing spikes while keeping checkpoints intact.",
        },
        assumptions: [
          {
            id: "asm_ledger_accurate",
            statement: `Usage ledger status '${entry.costStatus}' accurately reflects spend for ${entry.provider}/${entry.model}.`,
            confidence: entry.costStatus === "priced" || entry.costStatus === "reported" ? "high" : "medium",
            verified: entry.costStatus === "priced" || entry.costStatus === "reported",
            evidenceRef: entry.id,
          },
        ],
        recommendation: null,
        secondOpinion: null,
      },
      state: "pending",
      decision: null,
      decidedBy: null,
      channel: null,
      nonceHash: null,
      resumePolicy: "manual",
      createdAt: now,
      expiresAt: now + 24 * 60 * 60_000,
      decidedAt: null,
    };

    this.db.insertEscalation(esc);
    this.db.addInboxNotice(
      "action",
      `Budget breach (${breach.scopeType}:${breach.scopeId}): ${breach.currentValue.toFixed(4)} >= ${breach.limitValue}`,
      {
        projectId: entry.projectId ?? undefined,
        agentId: entry.agentId ?? undefined,
      },
    );
    return esc;
  }

  public recordRateLimit(provider: string, retryAfterMs?: number, now = Date.now()): RateLimitState {
    const recent = (this.rateLimitHits.get(provider) ?? []).filter((ts) => now - ts <= RATE_LIMIT_WINDOW_MS);
    recent.push(now);
    this.rateLimitHits.set(provider, recent);

    const existingUntil = this.providerCooldownUntil.get(provider) ?? 0;
    let cooldownUntil = existingUntil > now ? existingUntil : 0;

    if (typeof retryAfterMs === "number" && Number.isFinite(retryAfterMs) && retryAfterMs > 0) {
      cooldownUntil = Math.max(cooldownUntil, now + Math.trunc(retryAfterMs));
    }
    if (recent.length >= RATE_LIMIT_TRIP_COUNT) {
      cooldownUntil = Math.max(cooldownUntil, now + DEFAULT_RATE_LIMIT_COOLDOWN_MS);
    }

    if (cooldownUntil > now) {
      this.providerCooldownUntil.set(provider, cooldownUntil);
      this.core.emitDirectEvent("global:status", "budget.rate_limited", {
        provider,
        hitsInWindow: recent.length,
        cooldownUntil,
      });
    }

    return {
      provider,
      hitsInWindow: recent.length,
      coolingDown: cooldownUntil > now,
      cooldownUntil: cooldownUntil > now ? cooldownUntil : null,
    };
  }

  public isProviderCoolingDown(
    provider: string,
    now = Date.now(),
  ): { coolingDown: boolean; retryAt?: number; hitsInWindow: number } {
    const until = this.providerCooldownUntil.get(provider) ?? 0;
    const recent = (this.rateLimitHits.get(provider) ?? []).filter((ts) => now - ts <= RATE_LIMIT_WINDOW_MS);
    if (recent.length === 0) {
      this.rateLimitHits.delete(provider);
    } else {
      this.rateLimitHits.set(provider, recent);
    }

    if (until > now) {
      return { coolingDown: true, retryAt: until, hitsInWindow: recent.length };
    }
    if (until > 0) {
      this.providerCooldownUntil.delete(provider);
    }
    return { coolingDown: false, hitsInWindow: recent.length };
  }

  public clearRateLimitCooldown(provider: string): void {
    this.rateLimitHits.delete(provider);
    this.providerCooldownUntil.delete(provider);
  }

  public getBudgetSummary(opts?: { projectId?: string; missionId?: string; now?: number }): BudgetSummaryProjection {
    const now = opts?.now ?? Date.now();
    const dayStart = startOfUtcDayMs(now);
    const policies = this.db.listBudgetPolicies();
    const globalPolicy = policies.find((p) => p.scopeType === "global_daily" && p.scopeId === "global") ?? null;
    const globalTotals = this.db.getUsageTotalsForScope("global_daily", "global", dayStart);

    const projectRows = this.db.db
      .query(
        "SELECT project_id, coalesce(sum(cost_usd), 0) AS total_usd FROM usage_ledger WHERE project_id IS NOT NULL AND ts >= ? GROUP BY project_id",
      )
      .all(dayStart) as Array<{ project_id: string; total_usd: number }>;
    const byProjectUsd: Record<string, number> = {};
    for (const r of projectRows) {
      byProjectUsd[String(r.project_id)] = Number(r.total_usd ?? 0);
    }

    const providerRows = this.db.db
      .query(
        "SELECT provider, coalesce(sum(cost_usd), 0) AS total_usd FROM usage_ledger WHERE ts >= ? GROUP BY provider",
      )
      .all(dayStart) as Array<{ provider: string; total_usd: number }>;
    const byProviderUsd: Record<string, number> = {};
    for (const r of providerRows) {
      byProviderUsd[String(r.provider)] = Number(r.total_usd ?? 0);
    }

    const byosCallsLastHour = this.db.countByosCallsSince(now - 3_600_000, {
      ...(opts?.projectId ? { projectId: opts.projectId } : {}),
      ...(opts?.missionId ? { missionId: opts.missionId } : {}),
    });

    const breachedScopes: BudgetBreachNotice[] = [];
    for (const policy of policies) {
      if (policy.killSwitch) {
        breachedScopes.push({
          scopeType: policy.scopeType,
          scopeId: policy.scopeId,
          kind: "kill_switch",
          currentValue: 0,
          limitValue: 0,
        });
        continue;
      }
      const totals = this.db.getUsageTotalsForScope(
        policy.scopeType,
        policy.scopeId,
        policy.scopeType === "global_daily" ? dayStart : undefined,
      );
      if (policy.hardUsd !== null && policy.hardUsd !== undefined && totals.costUsd >= policy.hardUsd) {
        breachedScopes.push({
          scopeType: policy.scopeType,
          scopeId: policy.scopeId,
          kind: "hard",
          currentValue: totals.costUsd,
          limitValue: policy.hardUsd,
        });
      } else if (policy.softUsd !== null && policy.softUsd !== undefined && totals.costUsd >= policy.softUsd) {
        breachedScopes.push({
          scopeType: policy.scopeType,
          scopeId: policy.scopeId,
          kind: "soft",
          currentValue: totals.costUsd,
          limitValue: policy.softUsd,
        });
      }
    }

    return {
      killSwitchActive: Boolean(globalPolicy?.killSwitch),
      globalDailyUsd: globalTotals.costUsd,
      globalDailySoftUsd: globalPolicy?.softUsd ?? null,
      globalDailyHardUsd: globalPolicy?.hardUsd ?? null,
      byProjectUsd,
      byProviderUsd,
      byosCallsLastHour,
      totalTokensIn: globalTotals.tokenIn,
      totalTokensOut: globalTotals.tokenOut,
      totalCacheReadTokens: globalTotals.cacheReadTokens,
      totalCacheWriteTokens: globalTotals.cacheWriteTokens,
      policies,
      breachedScopes,
      updatedAt: now,
    };
  }

  public handleBudgetSet(cmd: Extract<RpcCommand, { type: "budget.set" }>): {
    policy: BudgetPolicyRecord;
    summary: BudgetSummaryProjection;
  } {
    if (!cmd.scopeId.trim()) {
      throw new Error("invalid_budget_scope_id");
    }
    for (const num of [cmd.softUsd, cmd.hardUsd]) {
      if (num !== undefined && num !== null && (!Number.isFinite(num) || num < 0)) {
        throw new Error("invalid_budget_usd_amount");
      }
    }
    if (cmd.maxTurns !== undefined && cmd.maxTurns !== null && (!Number.isInteger(cmd.maxTurns) || cmd.maxTurns < 1)) {
      throw new Error("invalid_budget_max_turns");
    }
    if (
      cmd.maxByosCallsPerHour !== undefined &&
      cmd.maxByosCallsPerHour !== null &&
      (!Number.isInteger(cmd.maxByosCallsPerHour) || cmd.maxByosCallsPerHour < 1)
    ) {
      throw new Error("invalid_budget_max_byos_calls");
    }

    const existing = this.db.getBudgetPolicy(cmd.scopeType, cmd.scopeId);
    const now = Date.now();
    const policy: BudgetPolicyRecord = {
      scopeType: cmd.scopeType,
      scopeId: cmd.scopeId,
      softUsd: cmd.softUsd !== undefined ? cmd.softUsd : (existing?.softUsd ?? null),
      hardUsd: cmd.hardUsd !== undefined ? cmd.hardUsd : (existing?.hardUsd ?? null),
      maxTurns: cmd.maxTurns !== undefined ? cmd.maxTurns : (existing?.maxTurns ?? null),
      maxByosCallsPerHour:
        cmd.maxByosCallsPerHour !== undefined ? cmd.maxByosCallsPerHour : (existing?.maxByosCallsPerHour ?? null),
      killSwitch: cmd.killSwitch !== undefined ? cmd.killSwitch : (existing?.killSwitch ?? false),
      updatedAt: now,
    };

    const statusEvt = {
      topic: "global:status" as SubscriptionTopic,
      eventType: "budget.updated",
      payload: null as unknown,
    };

    return this.core.commitCommand(cmd.commandId, cmd.type, () => {
      let summary!: BudgetSummaryProjection;
      return {
        result: { policy, get summary() { return summary; } },
        applyProjections: () => {
          this.db.upsertBudgetPolicy(policy);
          summary = this.getBudgetSummary();
          statusEvt.payload = summary;
        },
        events: [statusEvt],
        effects: [],
      };
    });
  }

  public handleBudgetKillSwitch(cmd: Extract<RpcCommand, { type: "budget.kill_switch" }>): {
    killSwitchActive: boolean;
    scopeType: BudgetScopeType;
    scopeId: string;
    summary: BudgetSummaryProjection;
  } {
    const scopeType: BudgetScopeType = cmd.scopeType ?? "global_daily";
    const scopeId = cmd.scopeId ?? "global";
    const now = Date.now();
    const statusEvt = {
      topic: "global:status" as SubscriptionTopic,
      eventType: "budget.kill_switch",
      payload: null as unknown,
    };

    return this.core.commitCommand(cmd.commandId, cmd.type, () => {
      let summary!: BudgetSummaryProjection;
      return {
        result: {
          killSwitchActive: cmd.enabled,
          scopeType,
          scopeId,
          get summary() {
            return summary;
          },
        },
        applyProjections: () => {
          if (scopeType === "global_daily" && scopeId === "global") {
            this.db.setGlobalKillSwitch(cmd.enabled);
          } else {
            const existing = this.db.getBudgetPolicy(scopeType, scopeId);
            this.db.upsertBudgetPolicy({
              scopeType,
              scopeId,
              softUsd: existing?.softUsd ?? null,
              hardUsd: existing?.hardUsd ?? null,
              maxTurns: existing?.maxTurns ?? null,
              maxByosCallsPerHour: existing?.maxByosCallsPerHour ?? null,
              killSwitch: cmd.enabled,
              updatedAt: now,
            });
          }
          if (cmd.enabled) {
            this.db.addInboxNotice(
              "action",
              `Budget kill-switch enabled (${scopeType}:${scopeId})${cmd.reason ? `: ${cmd.reason}` : ""}`,
            );
          }
          summary = this.getBudgetSummary();
          statusEvt.payload = { enabled: cmd.enabled, scopeType, scopeId, reason: cmd.reason ?? null, summary };
        },
        events: [statusEvt],
        effects: [],
      };
    });
  }

  public handleBudgetSummary(cmd: Extract<RpcCommand, { type: "budget.summary" }>): BudgetSummaryProjection {
    return this.core.commitCommand(cmd.commandId, cmd.type, () => ({
      result: this.getBudgetSummary({ projectId: cmd.projectId, missionId: cmd.missionId }),
      applyProjections: () => {},
      events: [],
      effects: [],
    }));
  }
}
