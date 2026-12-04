import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type HubConfig, newId, RpcCommandSchema } from "@bot-factory/shared";
import { loadHubConfig, SecretScrubber } from "../apps/daemon/src/config";
import { CommandCore } from "../apps/daemon/src/core/commandCore";
import { CostLedgerService } from "../apps/daemon/src/cost/costLedgerService";
import { CURRENT_SCHEMA_VERSION, StateDatabase } from "../apps/daemon/src/db/database";
import { EscalationService } from "../apps/daemon/src/escalations/escalationService";
import { captureCheckpoint } from "../apps/daemon/src/git/worktrees";
import { type BotFactoryApp, startBotFactoryDaemon } from "../apps/daemon/src/index";
import { type Context, DaemonKernel, Service } from "../apps/daemon/src/kernel";
import { createMainManagerToolExecutor, MAIN_MANAGER_TOOL_DEFS } from "../apps/daemon/src/orchestration/agentTools";
import { applyObservationMasking } from "../apps/daemon/src/orchestration/engineTurnExecution";
import { TaskLeaseManager } from "../apps/daemon/src/orchestration/taskLeaseManager";
import { AcpSubprocessRuntime } from "../apps/daemon/src/runtimes/acpSubprocessRuntime";
import { nextCronRunAfter, SchedulerService } from "../apps/daemon/src/scheduler/schedulerService";
import { expectDefined } from "../apps/daemon/src/utils/assertions";

const tempDirs: string[] = [];
const runningApps: BotFactoryApp[] = [];
const openDbs: StateDatabase[] = [];
const mockServers: Array<ReturnType<typeof Bun.serve>> = [];
const savedEnv = new Map<string, string | undefined>();

function rememberEnv(key: string): void {
  if (!savedEnv.has(key)) {
    savedEnv.set(key, process.env[key]);
  }
}

function makeTempDir(prefix = "bf-w1-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeOpenDb(dir: string, filename = "state.db"): StateDatabase {
  const db = new StateDatabase(join(dir, filename));
  openDbs.push(db);
  return db;
}

async function waitUntil(predicate: () => boolean, timeoutMs = 10_000, label = "condition"): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`waitUntil_timeout:${label}`);
}

function encodeOpenAiUsageAndTextSse(opts: {
  text: string;
  promptTokens: number;
  completionTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
}): Uint8Array {
  const chunks: string[] = [
    `data: ${JSON.stringify({ choices: [{ delta: { content: opts.text } }] })}\n\n`,
    `data: ${JSON.stringify({
      choices: [],
      usage: {
        prompt_tokens: opts.promptTokens,
        completion_tokens: opts.completionTokens,
        ...(opts.cacheReadTokens !== undefined
          ? { prompt_tokens_details: { cached_tokens: opts.cacheReadTokens } }
          : {}),
        ...(opts.cacheWriteTokens !== undefined ? { cache_creation_input_tokens: opts.cacheWriteTokens } : {}),
      },
    })}\n\n`,
    "data: [DONE]\n\n",
  ];
  return new TextEncoder().encode(chunks.join(""));
}

afterEach(() => {
  for (const [key, val] of savedEnv.entries()) {
    if (val === undefined) delete process.env[key];
    else process.env[key] = val;
  }
  savedEnv.clear();

  while (runningApps.length > 0) {
    runningApps.pop()?.stop();
  }
  while (openDbs.length > 0) {
    openDbs.pop()?.close();
  }
  while (mockServers.length > 0) {
    mockServers.pop()?.stop(true);
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (!dir) continue;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Windows handle delay
    }
  }
});

describe("Wave 1 — Control-Plane Kernel, Budgets, Escalations, Scheduler, Leases, Crews & Schema v6", () => {
  it("1. Cordis-style DaemonKernel: fiber lifecycle, topological inject/provide, timer/listener cleanup & reverse-order shutdownSync", async () => {
    const startLog: string[] = [];
    const stopLog: string[] = [];
    let intervalTicks = 0;
    let timeoutFired = false;
    let listenerDisposed = false;

    class AlphaService extends Service {
      constructor(ctx: Context) {
        super(ctx, { name: "alpha", provide: "token.alpha" });
      }
      protected override onStart(): void {
        startLog.push("alpha");
        this.ctx.provide("token.alpha", { label: "alpha-ready" });
        this.ctx.setInterval(() => {
          intervalTicks += 1;
        }, 15);
        this.ctx.setTimeout(() => {
          timeoutFired = true;
        }, 500);
        this.ctx.on("dispose", () => {
          listenerDisposed = true;
        });
      }
      protected override onStopSync(): void {
        stopLog.push("alpha");
      }
    }

    class BetaService extends Service {
      constructor(ctx: Context) {
        super(ctx, { name: "beta", inject: ["token.alpha"], provide: "token.beta" });
      }
      protected override onStart(): void {
        const alpha = this.ctx.require<{ label: string }>("token.alpha");
        expect(alpha.label).toBe("alpha-ready");
        startLog.push("beta");
        this.ctx.provide("token.beta", { label: "beta-ready" });
      }
      protected override onStopSync(): void {
        stopLog.push("beta");
      }
    }

    class GammaService extends Service {
      constructor(ctx: Context) {
        super(ctx, { name: "gamma", inject: ["token.beta"] });
      }
      protected override onStart(): void {
        expect(this.ctx.require<{ label: string }>("token.beta").label).toBe("beta-ready");
        startLog.push("gamma");
      }
      protected override onStopSync(): void {
        stopLog.push("gamma");
      }
    }

    // Register out of dependency order (gamma -> beta -> alpha) to verify topological sort
    const kernel = new DaemonKernel("test-kernel");
    const gamma = new GammaService(kernel.ctx.fork("gamma", "pending"));
    const beta = new BetaService(kernel.ctx.fork("beta", "pending"));
    const alpha = new AlphaService(kernel.ctx.fork("alpha", "pending"));

    expect(alpha.state).toBe("pending");
    expect(beta.state).toBe("pending");
    expect(gamma.state).toBe("pending");

    kernel.register(gamma).register(beta).register(alpha);
    await kernel.startAll();

    expect(startLog).toEqual(["alpha", "beta", "gamma"]);
    expect(kernel.getFiberState("alpha")).toBe("active");
    expect(kernel.getFiberState("beta")).toBe("active");
    expect(kernel.getFiberState("gamma")).toBe("active");

    await new Promise((r) => setTimeout(r, 40));
    expect(intervalTicks).toBeGreaterThanOrEqual(1);

    kernel.shutdownSync();
    const ticksAtShutdown = intervalTicks;

    expect(stopLog).toEqual(["gamma", "beta", "alpha"]);
    expect(listenerDisposed).toBe(true);
    expect(kernel.getFiberState("alpha")).toBe("disposed");
    expect(kernel.getFiberState("beta")).toBe("disposed");
    expect(kernel.getFiberState("gamma")).toBe("disposed");
    expect(kernel.ctx.disposed).toBe(true);

    await new Promise((r) => setTimeout(r, 60));
    expect(intervalTicks).toBe(ticksAtShutdown);
    expect(timeoutFired).toBe(false);

    // Circular dependency & missing dependency rejection
    const cyclicKernel = new DaemonKernel("cyclic");
    cyclicKernel
      .register({ name: "svcA", inject: ["tokB"], provide: "tokA", start: () => "a" })
      .register({ name: "svcB", inject: ["tokA"], provide: "tokB", start: () => "b" });
    await expect(cyclicKernel.startAll()).rejects.toThrow("Circular service dependency detected");

    const missingKernel = new DaemonKernel("missing");
    missingKernel.register({ name: "svcNeeds", inject: ["nonexistent.token"], start: () => {} });
    await expect(missingKernel.startAll()).rejects.toThrow("requires missing dependency 'nonexistent.token'");
  });

  it("2. USD Cost Ledger, Kill Switch, mid-turn budget breach abort & BYOS 2x rate-limit cooldown deferral", async () => {
    rememberEnv("BOT_FACTORY_OFFLINE_MOCK");
    const rootDir = makeTempDir("bf-w1-cost-");
    const loaded = loadHubConfig({ rootDir, port: 0 });
    const cfg: HubConfig = structuredClone(loaded.config);
    cfg.providers["priced-http"] = {
      runtime: "native_http",
      protocol: "openai_compatible",
      billingMode: "byok_metered",
      baseUrl: "http://127.0.0.1:9",
      models: {
        m1: {
          id: "m1",
          capabilities: ["coding"],
          tier: "balanced",
          pricing: {
            inputPer1M: 10,
            outputPer1M: 30,
            cacheReadPer1M: 1,
            cacheWritePer1M: 5,
          },
        },
      },
    };
    cfg.providers["byos-sub"] = {
      runtime: "native_http",
      protocol: "openai_compatible",
      billingMode: "byos_subscription",
      baseUrl: "http://127.0.0.1:9",
      models: {
        sub1: { id: "sub1", capabilities: ["coding"], tier: "balanced" },
      },
    };

    const db = makeOpenDb(rootDir);
    const core = new CommandCore(db);
    const kernel = new DaemonKernel("cost-kernel");
    const ledger = new CostLedgerService(kernel.ctx.fork("costLedger", "pending"), {
      db,
      core,
      getConfig: () => cfg,
    });
    kernel.register(ledger);
    await kernel.startAll();

    // Seed project + agent for scope resolution
    const now = Date.now();
    db.insertProject({
      id: "prj_cost",
      slug: "cost-proj",
      name: "Cost Proj",
      rootPath: rootDir,
      repoPath: rootDir,
      routingOverrides: {},
      verifyChecks: [],
      status: "active",
      createdAt: now,
    });
    db.upsertAgent({
      id: "bot_cost",
      projectId: "prj_cost",
      parentAgentId: null,
      scope: "peer",
      name: "CostBot",
      runtimeType: "native_http",
      provider: "priced-http",
      model: "m1",
      status: "idle",
      worktreePath: rootDir,
      worktreeBranch: null,
      pid: null,
      activeSessionId: null,
      lastSummary: null,
      updatedAt: now,
    });

    // Separate cacheReadTokens & cacheWriteTokens pricing calculation
    const usageRes = ledger.recordTurnUsage({
      provider: "priced-http",
      model: "m1",
      runtimeKind: "native_http",
      projectId: "prj_cost",
      agentId: "bot_cost",
      tokenIn: 100_000, // 0.1M * 10 = $1.00
      tokenOut: 50_000, // 0.05M * 30 = $1.50
      cacheReadTokens: 200_000, // 0.2M * 1 = $0.20
      cacheWriteTokens: 40_000, // 0.04M * 5 = $0.20
      now,
    });
    expect(usageRes.accuracy).toBe("exact");
    expect(usageRes.entry.costStatus).toBe("priced");
    expect(usageRes.entry.cacheReadTokens).toBe(200_000);
    expect(usageRes.entry.cacheWriteTokens).toBe(40_000);
    expect(usageRes.entry.costUsd).toBeCloseTo(2.9, 6);

    const summary = ledger.handleBudgetSummary({
      commandId: newId("cmd"),
      type: "budget.summary",
      projectId: "prj_cost",
    });
    expect(summary.totalTokensIn).toBe(100_000);
    expect(summary.totalTokensOut).toBe(50_000);
    expect(summary.totalCacheReadTokens).toBe(200_000);
    expect(summary.totalCacheWriteTokens).toBe(40_000);
    expect(summary.byProjectUsd?.prj_cost).toBeCloseTo(2.9, 6);

    // BYOS usage records unknown_byos / byos_included
    const byosRes = ledger.recordTurnUsage({
      provider: "byos-sub",
      model: "sub1",
      runtimeKind: "native_http",
      projectId: "prj_cost",
      tokenIn: 1000,
      tokenOut: 500,
      now,
    });
    expect(byosRes.accuracy).toBe("unknown_byos");
    expect(byosRes.entry.costStatus).toBe("byos_included");
    expect(byosRes.entry.costUsd).toBe(0);

    // Register work + control outbox handlers to test EffectGuard pre-dispatch gating
    let workRuns = 0;
    let controlRuns = 0;
    core.registerEffectHandler(
      "task.run",
      async () => {
        workRuns += 1;
      },
      { lane: "work" },
    );
    core.registerEffectHandler(
      "bot.abort",
      async () => {
        controlRuns += 1;
      },
      { lane: "control" },
    );

    // Kill switch blocks work effects while NEVER blocking control lane
    ledger.handleBudgetKillSwitch({
      commandId: newId("cmd"),
      type: "budget.kill_switch",
      enabled: true,
      reason: "emergency halt",
    });
    core.commitCommand(newId("cmd"), "test.enqueue_both", () => ({
      result: { ok: true },
      applyProjections: () => {},
      events: [],
      effects: [
        { effectType: "task.run", payload: { projectId: "prj_cost", agentId: "bot_cost" } },
        { effectType: "bot.abort", payload: { agentId: "bot_cost", mode: "pause" } },
      ],
    }));
    await core.waitForIdle();
    await core.drainOutboxOnce();

    expect(controlRuns).toBe(1);
    expect(workRuns).toBe(0);
    const listAllPendingEffects = () =>
      db.db
        .query("SELECT id, effect_type, payload_json, status, last_error, next_attempt_at FROM outbox_effects WHERE status = 'pending'")
        .all() as Array<{
        id: string;
        effect_type: string;
        payload_json: string;
        status: string;
        last_error: string | null;
        next_attempt_at: number;
      }>;
    const pendingAfterKill = listAllPendingEffects();
    expect(pendingAfterKill).toHaveLength(1);
    expect(pendingAfterKill[0]?.status).toBe("pending");
    expect(pendingAfterKill[0]?.last_error).toBe("budget_kill_switch_active");
    expect(pendingAfterKill[0]?.next_attempt_at).toBeGreaterThan(Date.now());

    // Disable kill switch, then set breached hard_usd on project -> still blocks work effect
    ledger.handleBudgetKillSwitch({
      commandId: newId("cmd"),
      type: "budget.kill_switch",
      enabled: false,
    });
    ledger.handleBudgetSet({
      commandId: newId("cmd"),
      type: "budget.set",
      scopeType: "project",
      scopeId: "prj_cost",
      hardUsd: 2.0,
    });
    db.db.query("UPDATE outbox_effects SET next_attempt_at = 0 WHERE status = 'pending'").run();
    await core.drainOutboxOnce();
    expect(workRuns).toBe(0);
    const pendingAfterCap = listAllPendingEffects();
    expect(pendingAfterCap[0]?.last_error).toBe("budget_hard_usd_exceeded:project:prj_cost");

    // Raise hard_usd cap above spend, then trip BYOS 2x rate-limit cooldown -> defers pending instead of dead-lettering
    ledger.handleBudgetSet({
      commandId: newId("cmd"),
      type: "budget.set",
      scopeType: "project",
      scopeId: "prj_cost",
      hardUsd: 50.0,
    });
    db.upsertAgent({
      id: "bot_byos",
      projectId: "prj_cost",
      parentAgentId: null,
      scope: "peer",
      name: "ByosBot",
      runtimeType: "native_http",
      provider: "byos-sub",
      model: "sub1",
      status: "idle",
      worktreePath: rootDir,
      worktreeBranch: null,
      pid: null,
      activeSessionId: null,
      lastSummary: null,
      updatedAt: now,
    });
    const hit1 = ledger.recordRateLimit("byos-sub", undefined, now);
    expect(hit1.coolingDown).toBe(false);
    const hit2 = ledger.recordRateLimit("byos-sub", undefined, now + 1000);
    expect(hit2.coolingDown).toBe(true);
    expect(hit2.hitsInWindow).toBe(2);

    core.commitCommand(newId("cmd"), "test.enqueue_byos", () => ({
      result: { ok: true },
      applyProjections: () => {},
      events: [],
      effects: [{ effectType: "task.run", payload: { projectId: "prj_cost", agentId: "bot_byos" } }],
    }));
    await core.drainOutboxOnce();

    const byosPending = listAllPendingEffects().find((e) => e.payload_json.includes("bot_byos"));
    expect(byosPending).toBeDefined();
    expect(byosPending?.status).toBe("pending");
    expect(byosPending?.last_error).toBe("byos_rate_limit_cooldown:byos-sub");
    expect((byosPending?.next_attempt_at ?? 0) > Date.now()).toBe(true);
    const deadLetters = db.db.query("SELECT count(*) AS c FROM outbox_effects WHERE status = 'dead_letter'").get() as {
      c: number;
    };
    expect(deadLetters.c).toBe(0);

    kernel.shutdownSync();

    // End-to-end mid-turn budget breach abort + budget_breach escalation on full OrchestrationEngine
    delete process.env.BOT_FACTORY_OFFLINE_MOCK;
    const sseServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () =>
        new Response(
          encodeOpenAiUsageAndTextSse({
            text: "Mid-turn output",
            promptTokens: 500_000,
            completionTokens: 200_000,
            cacheReadTokens: 100_000,
            cacheWriteTokens: 50_000,
          }),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        ),
    });
    mockServers.push(sseServer);

    const e2eRoot = makeTempDir("bf-w1-midbreach-");
    const app = startBotFactoryDaemon({ rootDir: e2eRoot, port: 0 });
    runningApps.push(app);

    const updatedCfg = structuredClone(loadHubConfig({ rootDir: e2eRoot, port: 0 }).config);
    updatedCfg.providers["mock-metered"] = {
      runtime: "native_http",
      protocol: "openai_compatible",
      billingMode: "byok_metered",
      baseUrl: `http://127.0.0.1:${sseServer.port}`,
      models: {
        m1: {
          id: "m1",
          capabilities: ["coding"],
          tier: "balanced",
          pricing: { inputPer1M: 10, outputPer1M: 20, cacheReadPer1M: 1, cacheWritePer1M: 4 },
        },
      },
    };
    app.engine.reloadConfig(updatedCfg);

    const projRes = app.engine.executeCommand({
      commandId: newId("cmd"),
      type: "project.create",
      name: "MidBreach Project",
      seedDemoArtifacts: false,
    }) as { project: { id: string } };
    const botRes = app.engine.executeCommand({
      commandId: newId("cmd"),
      type: "bot.spawn",
      projectId: projRes.project.id,
      name: "BreachPeer",
      scope: "peer",
      provider: "mock-metered",
      model: "m1",
    }) as { agent: { id: string } };
    const taskRes = app.engine.executeCommand({
      commandId: newId("cmd"),
      type: "task.create",
      projectId: projRes.project.id,
      title: "Breach Task",
      specMd: "Trigger mid-turn cap",
      priority: 1,
    }) as { task: { id: string } };

    app.engine.executeCommand({
      commandId: newId("cmd"),
      type: "budget.set",
      scopeType: "project",
      scopeId: projRes.project.id,
      hardUsd: 1.0,
    });

    app.engine.executeCommand({
      commandId: newId("cmd"),
      type: "task.dispatch",
      projectId: projRes.project.id,
      taskId: taskRes.task.id,
      agentId: botRes.agent.id,
    });

    await waitUntil(() => {
      const escs = app.db.listPendingEscalations({ projectId: projRes.project.id });
      const ag = app.db.getAgent(botRes.agent.id);
      return escs.some((e) => e.kind === "budget_breach") && ag?.status === "paused";
    }, 10_000, "mid-turn budget breach pause + escalation");

    const breachEsc = app.db
      .listPendingEscalations({ projectId: projRes.project.id })
      .find((e) => e.kind === "budget_breach");
    expect(breachEsc).toBeDefined();
    expect(breachEsc?.riskTier).toBe("high");
    expect(app.db.getAgent(botRes.agent.id)?.status).toBe("paused");
  });

  it("3. Durable Escalations + Checkpoint-Park across restart, atomic claim, DecisionReport redaction & cross-family second opinion", async () => {
    process.env.BOT_FACTORY_OFFLINE_MOCK = "1";
    const rootDir = makeTempDir("bf-w1-esc-");
    const app1 = startBotFactoryDaemon({ rootDir, port: 0 });
    runningApps.push(app1);

    const projRes = app1.engine.executeCommand({
      commandId: newId("cmd"),
      type: "project.create",
      name: "Escalation Studio",
      seedDemoArtifacts: false,
    }) as { project: { id: string; rootPath: string } };
    const peerRes = app1.engine.executeCommand({
      commandId: newId("cmd"),
      type: "bot.spawn",
      projectId: projRes.project.id,
      name: "ParkPeer",
      scope: "peer",
    }) as { agent: { id: string; activeSessionId: string; worktreePath: string; provider: string } };
    const taskRes = app1.engine.executeCommand({
      commandId: newId("cmd"),
      type: "task.create",
      projectId: projRes.project.id,
      title: "Needs Approval",
      specMd: "Run gated action",
      priority: 1,
    }) as { task: { id: string } };

    // Mark task claimed by peer as during turn execution
    app1.db.upsertTask({
      ...expectDefined(app1.db.getTask(taskRes.task.id)),
      status: "claimed",
      assignedAgentId: peerRes.agent.id,
      updatedAt: Date.now(),
    });

    // Test isolated Hot-Wait -> Checkpoint-Park subprocess closure & state transition
    const closedAgents: string[] = [];
    const loaded = loadHubConfig({ rootDir, port: 0 });
    const acpMock = new AcpSubprocessRuntime(loaded.config, loaded.logsDir, new SecretScrubber({}));
    const parkKernel = new DaemonKernel("park-test");
    const parkEscSvc = new EscalationService(parkKernel.ctx.fork("escalations", "pending"), {
      db: app1.db,
      core: app1.core,
      acpRuntime: acpMock,
      hotWaitMs: 30,
      captureCheckpoint: async ({ agentId, cwd }) => {
        const turnNum = app1.db.incrementAgentTurnCounter(agentId);
        return await captureCheckpoint(app1.db, { agentId, cwd, turnNum });
      },
      closeSubprocessForAgent: (agentId) => {
        closedAgents.push(agentId);
      },
    });
    parkKernel.register(parkEscSvc);
    await parkKernel.startAll();

    const permId = newId("perm");
    await parkEscSvc.requestPermissionEscalation(
      {
        permissionId: permId,
        agentId: peerRes.agent.id,
        sessionId: peerRes.agent.activeSessionId,
        title: "Run deploy script",
        commandOrPath: "bun run deploy.ts",
        reason: "Requires human approval",
        createdAt: Date.now(),
        expiresAt: Date.now() + 30,
        timeoutMs: 30,
      },
      {
        projectId: projRes.project.id,
        taskId: taskRes.task.id,
        cwd: peerRes.agent.worktreePath,
        recommendation: {
          optionId: "allow_once",
          rationale: "Single deployment check is safe.",
          confidence: 0.88,
        },
      },
    );

    // Wait for hotWaitMs (30ms) -> Checkpoint-Park transition
    await waitUntil(() => {
      const esc = app1.db.getEscalation(permId);
      const t = app1.db.getTask(taskRes.task.id);
      return esc?.resumePolicy === "checkpoint_park" && t?.status === "awaiting_human";
    }, 5000, "hot-wait to checkpoint-park");

    expect(closedAgents).toContain(peerRes.agent.id);
    expect(app1.db.getAgent(peerRes.agent.id)?.status).toBe("requires_action");

    // DecisionReport redacts recommendation until explicitly revealed
    const redactedView = parkEscSvc.getEscalationView(permId);
    expect(redactedView?.report.recommendation).toBeNull();
    const revealedView = parkEscSvc.getEscalationView(permId, { revealRecommendation: true });
    expect(revealedView?.report.recommendation?.optionId).toBe("allow_once");

    // List view also redacts recommendation
    const pendingList = parkEscSvc.listPendingEscalationsView({ projectId: projRes.project.id });
    expect(pendingList.find((e) => e.id === permId)?.report.recommendation).toBeNull();

    parkKernel.shutdownSync();

    // Simulate full daemon/DB restart while escalation is pending & task is awaiting_human
    app1.stop();
    runningApps.pop();

    const app2 = startBotFactoryDaemon({ rootDir, port: 0 });
    runningApps.push(app2);

    const persistedEsc = app2.db.getEscalation(permId);
    const persistedTask = app2.db.getTask(taskRes.task.id);
    expect(persistedEsc?.state).toBe("pending");
    expect(persistedEsc?.resumePolicy).toBe("checkpoint_park");
    expect(persistedTask?.status).toBe("awaiting_human");

    // Cross-family second opinion (blindReport never includes recommendation)
    app2.engine.executeCommand({
      commandId: newId("cmd"),
      type: "escalation.second_opinion",
      escalationId: permId,
    });
    await waitUntil(() => Boolean(app2.db.getEscalation(permId)?.report.secondOpinion), 8000, "secondOpinion populated");
    const withOpinion = expectDefined(app2.db.getEscalation(permId));
    expect(withOpinion.report.secondOpinion?.provider).not.toBe(peerRes.agent.provider);
    expect(withOpinion.report.secondOpinion?.critique.length).toBeGreaterThan(0);

    // escalation.respond atomically claims, writes permission_grants, resumes task cleanly
    const resp = app2.engine.executeCommand({
      commandId: newId("cmd"),
      type: "escalation.respond",
      escalationId: permId,
      decision: "allow_once",
      decidedBy: "tester",
      channel: "rpc",
    }) as {
      escalation: { state: string; decision: string | null };
      resumedMode: string;
      permissionGrant: { id: string; scope: string; permClassKey: string } | null;
      resumeInfo: { taskId: string } | null;
    };
    expect(resp.escalation.state).toBe("decided");
    expect(resp.escalation.decision).toBe("allow_once");
    expect(resp.resumedMode).toBe("checkpoint_park");
    expect(resp.permissionGrant?.scope).toBe("once");
    expect(resp.resumeInfo?.taskId).toBe(taskRes.task.id);

    // Double claim must fail with escalation_not_pending
    expect(() =>
      app2.engine.executeCommand({
        commandId: newId("cmd"),
        type: "escalation.respond",
        escalationId: permId,
        decision: "deny",
      }),
    ).toThrow("escalation_not_pending");

    // Permission grant exists and is consumed on first check ('once' scope)
    const checker = app2.engine.getEscalationService().createPermissionGrantChecker();
    expect(checker({ agentId: peerRes.agent.id, permClassKey: "tool", commandOrPath: "bun run deploy.ts" })).toBe(true);
    expect(checker({ agentId: peerRes.agent.id, permClassKey: "tool", commandOrPath: "bun run deploy.ts" })).toBe(false);

    // Task resumed from awaiting_human and ran to completion/in_review
    await waitUntil(() => {
      const t = app2.db.getTask(taskRes.task.id);
      return t?.status === "in_review" || t?.status === "verified" || t?.status === "claimed";
    }, 8000, "checkpoint-park task resumed");
  });

  it("4. Cron / One-Shot Scheduler: nextCronRunAfter, idempotency_key dedup, 24h sleep catch-up, skip_if_running & once completion", async () => {
    const dir = makeTempDir("bf-w1-sched-");
    const db = makeOpenDb(dir);
    const core = new CommandCore(db);
    const kernel = new DaemonKernel("sched-kernel");
    const triggered: Array<{ scheduleId: string; runId: string; scheduledFor: number }> = [];
    const scheduler = new SchedulerService(kernel.ctx.fork("scheduler", "pending"), {
      db,
      core,
      onTriggerRun: async (schedule, run) => {
        triggered.push({ scheduleId: schedule.id, runId: run.id, scheduledFor: run.scheduledFor });
        return { missionId: null };
      },
    });
    kernel.register(scheduler);
    await kernel.startAll();

    db.insertProject({
      id: "prj_sch",
      slug: "sch-proj",
      name: "Sched Proj",
      rootPath: dir,
      repoPath: dir,
      routingOverrides: {},
      verifyChecks: [],
      status: "active",
      createdAt: Date.now(),
    });

    // Standard cron parsing
    const baseMs = Date.UTC(2026, 0, 1, 10, 0, 0); // 2026-01-01T10:00:00Z (Thursday)
    const next5 = nextCronRunAfter("*/5 * * * *", baseMs, "UTC");
    expect(next5).toBe(Date.UTC(2026, 0, 1, 10, 5, 0));
    const nextDaily = nextCronRunAfter("@daily", baseMs, "UTC");
    expect(nextDaily).toBe(Date.UTC(2026, 0, 2, 0, 0, 0));

    // Windows sleep catch-up: hourly cron missed 5 hours -> run_once_latest collapses into at most 1 firing within 24h
    const createdCron = scheduler.handleScheduleCreate({
      commandId: newId("cmd"),
      type: "schedule.create",
      projectId: "prj_sch",
      name: "Hourly Health",
      kind: "cron",
      cronExpr: "0 * * * *",
      timezone: "UTC",
      misfirePolicy: "run_once_latest",
      overlapPolicy: "skip_if_running",
      promptTemplate: "Run hourly health check",
    });

    const dueStart = Date.UTC(2026, 0, 1, 1, 0, 0);
    const wakeAt = Date.UTC(2026, 0, 1, 6, 15, 0); // 5h 15m asleep -> missed 01:00..06:00 -> fires ONLY latest (06:00)
    db.upsertSchedule({ ...createdCron.schedule, nextRunAt: dueStart });

    const catchUpRuns = await scheduler.tick(wakeAt);
    expect(catchUpRuns).toHaveLength(1);
    expect(catchUpRuns[0]?.scheduledFor).toBe(Date.UTC(2026, 0, 1, 6, 0, 0));
    expect(db.getSchedule(createdCron.schedule.id)?.nextRunAt).toBe(Date.UTC(2026, 0, 1, 7, 0, 0));

    // idempotency_key deduplication blocks duplicate firing for the same scheduledFor tick
    const dupInserted = db.insertScheduleRunIfAbsent({
      id: newId("srun"),
      scheduleId: createdCron.schedule.id,
      projectId: "prj_sch",
      missionId: null,
      idempotencyKey: `sched:${createdCron.schedule.id}:${Date.UTC(2026, 0, 1, 6, 0, 0)}`,
      scheduledFor: Date.UTC(2026, 0, 1, 6, 0, 0),
      startedAt: wakeAt,
      finishedAt: null,
      status: "queued",
      error: null,
      createdAt: wakeAt,
    });
    expect(dupInserted).toBe(false);

    // Double tick at same timestamp fires nothing new
    const secondTick = await scheduler.tick(wakeAt);
    expect(secondTick).toHaveLength(0);

    // overlap_policy='skip_if_running': since catchUpRuns[0] is still 'running', advancing to 07:00 records 'skipped'
    const atSeven = Date.UTC(2026, 0, 1, 7, 0, 10);
    const skippedRuns = await scheduler.tick(atSeven);
    expect(skippedRuns).toHaveLength(1);
    expect(skippedRuns[0]?.status).toBe("skipped");
    expect(skippedRuns[0]?.error).toBe("overlap_skip_if_running");
    // Total actual trigger callbacks remains 1
    expect(triggered).toHaveLength(1);

    // Sleep > 24h drops stale ticks beyond maxCatchUpMs
    scheduler.handleSchedulePause({
      commandId: newId("cmd"),
      type: "schedule.pause",
      scheduleId: createdCron.schedule.id,
      paused: true,
    });
    const staleSched = scheduler.handleScheduleCreate({
      commandId: newId("cmd"),
      type: "schedule.create",
      projectId: "prj_sch",
      name: "Stale Once",
      kind: "once",
      runAt: baseMs - 48 * 60 * 60_000,
      misfirePolicy: "run_once_latest",
      promptTemplate: "Should be skipped because >24h old",
    });
    const staleRuns = await scheduler.tick(baseMs);
    expect(staleRuns).toHaveLength(0);
    expect(db.getSchedule(staleSched.schedule.id)?.status).toBe("completed");

    // Normal one-shot schedule fires once and marks status='completed' with nextRunAt=null
    const onceRunAt = baseMs + 30_000;
    const onceSched = scheduler.handleScheduleCreate({
      commandId: newId("cmd"),
      type: "schedule.create",
      projectId: "prj_sch",
      name: "One-Shot Deploy",
      kind: "once",
      runAt: onceRunAt,
      promptTemplate: "Run one-shot check",
    });
    const onceFired = await scheduler.tick(onceRunAt + 5_000);
    expect(onceFired).toHaveLength(1);
    expect(onceFired[0]?.status).toBe("running");
    const afterOnce = db.getSchedule(onceSched.schedule.id);
    expect(afterOnce?.status).toBe("completed");
    expect(afterOnce?.nextRunAt).toBeNull();
    expect(await scheduler.tick(onceRunAt + 20_000)).toHaveLength(0);

    kernel.shutdownSync();
  });

  it("5. Fenced Task Leases, single-writer artifact_leases, heartbeat renewal, expiry reaper & checkpoint-SHA restore", async () => {
    const dir = makeTempDir("bf-w1-lease-");
    const repoDir = join(dir, "repo");
    mkdirSync(join(repoDir, "src"), { recursive: true });

    const git = (args: string[]) => {
      const p = Bun.spawnSync(["git", "-c", "core.longpaths=true", ...args], {
        cwd: repoDir,
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
        stdout: "pipe",
        stderr: "pipe",
      });
      if (p.exitCode !== 0) {
        throw new Error(`git ${args.join(" ")} failed: ${p.stderr.toString()}`);
      }
      return p.stdout.toString().trim();
    };

    git(["init", "-b", "main"]);
    git(["config", "core.longpaths", "true"]);
    git(["config", "core.autocrlf", "false"]);
    git(["config", "user.name", "Tester"]);
    git(["config", "user.email", "test@local"]);
    git(["config", "commit.gpgsign", "false"]);
    writeFileSync(join(repoDir, "src", "app.ts"), "export const v = 1;\n", "utf8");
    git(["add", "-A"]);
    git(["commit", "-m", "init"]);

    const db = makeOpenDb(dir);
    const core = new CommandCore(db);
    const loaded = loadHubConfig({ rootDir: dir, port: 0 });
    const abortedTasks: string[] = [];
    const requeuedTasks: string[] = [];
    const failedMissions: string[] = [];
    const escalatedIds: string[] = [];

    const kernel = new DaemonKernel("lease-kernel");
    const leaseMgr = new TaskLeaseManager(kernel.ctx.fork("taskLeaseManager", "pending"), {
      db,
      core,
      getConfig: () => loaded.config,
      onLeaseExpiredAbort: (task) => {
        abortedTasks.push(task.id);
      },
      onTaskRequeued: (task) => {
        requeuedTasks.push(task.id);
      },
      onMissionFailed: (missionId) => {
        failedMissions.push(missionId);
      },
      onEscalationCreated: (esc) => {
        escalatedIds.push(esc.id);
      },
    });
    kernel.register(leaseMgr);
    await kernel.startAll();

    const now = Date.now();
    db.insertProject({
      id: "prj_lse",
      slug: "lease-proj",
      name: "Lease Proj",
      rootPath: dir,
      repoPath: repoDir,
      routingOverrides: {},
      verifyChecks: [],
      status: "active",
      createdAt: now,
    });
    for (const id of ["bot_a", "bot_b"]) {
      db.upsertAgent({
        id,
        projectId: "prj_lse",
        parentAgentId: null,
        scope: "peer",
        name: id,
        runtimeType: "native_http",
        provider: "mistral-hosted",
        model: "glm-5.3",
        status: "idle",
        worktreePath: repoDir,
        worktreeBranch: "main",
        pid: null,
        activeSessionId: null,
        lastSummary: null,
        updatedAt: now,
      });
    }
    db.upsertTeamGoal({
      goalId: "goal_lse",
      projectId: "prj_lse",
      goal: "Lease Mission",
      status: "active",
      taskIds: ["tsk_1", "tsk_2", "tsk_3"],
      reported: false,
      createdAt: now,
      updatedAt: now,
    });
    db.upsertTask({
      id: "tsk_1",
      projectId: "prj_lse",
      parentTaskId: null,
      title: "Task 1",
      specMd: "Edit src/app.ts",
      status: "ready",
      priority: 1,
      assignedAgentId: null,
      sourceAnnotationId: null,
      worktreeBranch: null,
      handoffPath: null,
      retryCount: 0,
      dependsOn: [],
      autoRetryCount: 0,
      missionId: "goal_lse",
      failurePolicy: "retry_then_escalate",
      createdAt: now,
      updatedAt: now,
    });
    db.upsertTask({
      id: "tsk_2",
      projectId: "prj_lse",
      parentTaskId: null,
      title: "Task 2",
      specMd: "Overlap src",
      status: "ready",
      priority: 1,
      assignedAgentId: null,
      sourceAnnotationId: null,
      worktreeBranch: null,
      handoffPath: null,
      retryCount: 0,
      dependsOn: [],
      autoRetryCount: 0,
      missionId: "goal_lse",
      failurePolicy: "fail_mission",
      createdAt: now,
      updatedAt: now,
    });
    db.upsertTask({
      id: "tsk_3",
      projectId: "prj_lse",
      parentTaskId: null,
      title: "Task 3",
      specMd: "Disjoint file",
      status: "ready",
      priority: 1,
      assignedAgentId: null,
      sourceAnnotationId: null,
      worktreeBranch: null,
      handoffPath: null,
      retryCount: 0,
      dependsOn: [],
      autoRetryCount: 0,
      missionId: "goal_lse",
      createdAt: now,
      updatedAt: now,
    });

    // Single-writer artifact_leases: prefix overlap throws artifact_lock_conflict, disjoint succeeds
    const l1 = leaseMgr.acquireLease("prj_lse", "tsk_1", "bot_a", ["src/app.ts"], 10_000);
    expect(() => leaseMgr.acquireLease("prj_lse", "tsk_2", "bot_b", ["src"], 10_000)).toThrow("artifact_lock_conflict");
    const l3 = leaseMgr.acquireLease("prj_lse", "tsk_3", "bot_b", ["docs/readme.md"], 10_000);
    expect(l3.leases).toHaveLength(1);
    leaseMgr.releaseLease("tsk_3", l3.leaseToken);

    // Modify worktree and capture checkpoint, then renew heartbeat with checkpointSha
    writeFileSync(join(repoDir, "src", "app.ts"), "export const v = 2;\n", "utf8");
    const cp = await captureCheckpoint(db, { agentId: "bot_a", cwd: repoDir, turnNum: 1 });
    expect(leaseMgr.renewHeartbeat("tsk_1", "wrong-token")).toBe(false);
    expect(
      leaseMgr.renewHeartbeat("tsk_1", l1.leaseToken, {
        ttlMs: 30_000,
        checkpointSha: cp.commitSha,
        now: now + 5_000,
      }),
    ).toBe(true);
    const renewedTask = db.getTask("tsk_1");
    expect(renewedTask?.checkpointSha).toBe(cp.commitSha);
    expect(renewedTask?.leaseExpiresAt).toBe(now + 35_000);

    // Expire lease and run reaper -> triggers abort + failure_policy + checkpoint capture
    db.db.query("UPDATE tasks SET lease_expires_at = ? WHERE id = 'tsk_1'").run(now - 100);

    const outcomes1 = await leaseMgr.reapExpiredLeases(now + 1000);
    expect(outcomes1).toHaveLength(1);
    expect(outcomes1[0]?.action).toBe("requeued");
    expect(outcomes1[0]?.checkpointSha).toBeTruthy();
    expect(abortedTasks).toContain("tsk_1");
    expect(requeuedTasks).toContain("tsk_1");
    expect(db.getTask("tsk_1")?.status).toBe("ready");
    expect(db.getTask("tsk_1")?.autoRetryCount).toBe(1);

    // Corrupt working tree AFTER checkpoint capture and verify restoreFromCheckpointIfPresent restores v = 2 & cleans untracked junk
    writeFileSync(join(repoDir, "src", "app.ts"), "export const v = 999;\n", "utf8");
    writeFileSync(join(repoDir, "untracked-crash.tmp"), "crash junk", "utf8");
    const restored = await leaseMgr.restoreFromCheckpointIfPresent({
      taskId: "tsk_1",
      agentId: "bot_a",
      currentCwd: repoDir,
    });
    expect(restored.restored).toBe(true);
    expect(readFileSync(join(repoDir, "src", "app.ts"), "utf8")).toBe("export const v = 2;\n");
    expect(existsSync(join(repoDir, "untracked-crash.tmp"))).toBe(false);

    // Test fail_mission failurePolicy on expired lease
    const l2 = leaseMgr.acquireLease("prj_lse", "tsk_2", "bot_b", ["src/other.ts"], 1_000);
    expect(l2.leaseToken).toBeTruthy();
    db.db.query("UPDATE tasks SET lease_expires_at = ? WHERE id = 'tsk_2'").run(now - 50);
    const outcomes2 = await leaseMgr.reapExpiredLeases(now + 2000);
    expect(outcomes2).toHaveLength(1);
    expect(outcomes2[0]?.action).toBe("mission_failed");
    expect(failedMissions).toContain("goal_lse");
    expect(escalatedIds).toHaveLength(1);
    expect(db.getTask("tsk_2")?.status).toBe("blocked");
    const goalRow = db.listTeamGoals("prj_lse").find((g) => g.goalId === "goal_lse");
    expect(goalRow?.status).toBe("blocked");

    kernel.shutdownSync();
  });

  it("6. 4-Tier Crews / Blueprints DAG validation, Quick Lane Blast-Radius Promotion Guard & Main Agent Read-Only Repo Tools", async () => {
    process.env.BOT_FACTORY_OFFLINE_MOCK = "1";
    const rootDir = makeTempDir("bf-w1-crews-");
    const app = startBotFactoryDaemon({ rootDir, port: 0 });
    runningApps.push(app);

    const projRes = app.engine.executeCommand({
      commandId: newId("cmd"),
      type: "project.create",
      name: "Crew Studio",
      seedDemoArtifacts: true,
    }) as { project: { id: string; rootPath: string; repoPath: string } };

    // Create bot profiles & crew
    const specProf = (
      app.engine.executeCommand({
        commandId: newId("cmd"),
        type: "profile.create",
        name: "Backend-Spec",
        role: "backend_engineer",
        scope: "peer",
        autonomyLevel: "high",
        sealOrder: "octal",
      }) as { profile: { id: string } }
    ).profile;

    const crew = (
      app.engine.executeCommand({
        commandId: newId("cmd"),
        type: "crew.create",
        projectId: projRes.project.id,
        name: "Core Engineering Crew",
        members: [{ profileId: specProf.id, roleLabel: "API Owner" }],
        defaultFailurePolicy: "retry_then_escalate",
        defaultBudgetUsd: 5.0,
      }) as { crew: { id: string } }
    ).crew;

    const profList = app.engine.executeCommand({ commandId: newId("cmd"), type: "profile.list" }) as {
      profiles: Array<{ id: string }>;
    };
    expect(profList.profiles.some((p) => p.id === specProf.id)).toBe(true);
    const crewList = app.engine.executeCommand({
      commandId: newId("cmd"),
      type: "crew.list",
      projectId: projRes.project.id,
    }) as { crews: Array<{ id: string }> };
    expect(crewList.crews.some((c) => c.id === crew.id)).toBe(true);

    // Blueprint DAG cycle rejection
    expect(() =>
      app.engine.executeCommand({
        commandId: newId("cmd"),
        type: "mission.blueprint_spawn",
        projectId: projRes.project.id,
        crewId: crew.id,
        goal: "Reject cycle",
        tasks: [
          {
            key: "a",
            title: "Task A",
            specMd: "Spec A",
            dependsOnKeys: ["b"],
            doneConditions: ["Tests pass"],
          },
          {
            key: "b",
            title: "Task B",
            specMd: "Spec B",
            dependsOnKeys: ["a"],
            doneConditions: ["Tests pass"],
          },
        ],
      }),
    ).toThrow("blueprint_dependency_cycle");

    // Reject missing doneConditions
    expect(() =>
      app.engine.executeCommand({
        commandId: newId("cmd"),
        type: "mission.blueprint_spawn",
        projectId: projRes.project.id,
        goal: "Missing done conditions",
        tasks: [{ key: "x", title: "Task X", specMd: "Spec X", doneConditions: [] }],
      }),
    ).toThrow("blueprint_missing_done_conditions");

    // Valid blueprint spawn creates team_goal(lane='crew') + specialist bot + DAG tasks
    const bpSpawn = app.engine.executeCommand({
      commandId: newId("cmd"),
      type: "mission.blueprint_spawn",
      projectId: projRes.project.id,
      crewId: crew.id,
      goal: "Build feature via crew blueprint",
      budgetUsd: 4.0,
      failurePolicy: "degrade_partial",
      tasks: [
        {
          key: "schema",
          title: "Define Schema",
          specMd: "Add types",
          profileId: specProf.id,
          ownedPaths: ["src/schema.ts"],
          doneConditions: ["Types compile"],
          verificationPlan: "Run tsc",
        },
        {
          key: "impl",
          title: "Implement Handler",
          specMd: "Wire handler",
          dependsOnKeys: ["schema"],
          ownedPaths: ["src/handler.ts"],
          doneConditions: ["Unit tests pass"],
        },
      ],
    }) as { goalId: string; lane: string; tasks: Array<{ id: string; dependsOn: string[] }>; keyToTaskId: Record<string, string> };

    expect(bpSpawn.lane).toBe("crew");
    expect(bpSpawn.tasks).toHaveLength(2);
    expect(bpSpawn.tasks[1]?.dependsOn).toEqual([expectDefined(bpSpawn.keyToTaskId.schema)]);
    const crewGoal = app.db.listTeamGoals(projRes.project.id).find((g) => g.goalId === bpSpawn.goalId);
    expect(crewGoal?.lane).toBe("crew");
    expect(crewGoal?.crewId).toBe(crew.id);
    expect(crewGoal?.failurePolicy).toBe("degrade_partial");

    // Main Agent tools: repo inspection, orchestration, and Wave 6 coding tools (approval-gated shell)
    const toolNames = MAIN_MANAGER_TOOL_DEFS.map((t) => t.name);
    expect(toolNames).toContain("bf_repo_tree");
    expect(toolNames).toContain("bf_repo_read");
    expect(toolNames).toContain("bf_repo_diff");
    expect(toolNames).toContain("bf_artifact_write");
    expect(toolNames).toContain("bf_schedule_create");
    expect(toolNames).toContain("bf_quick_run");
    expect(toolNames).toContain("bf_blueprint_spawn");
    expect(toolNames).toContain("bf_file_read");
    expect(toolNames).toContain("bf_file_write");
    expect(toolNames).toContain("bf_file_edit");
    expect(toolNames).toContain("bf_shell_exec");

    // Seed a repo file + sensitive .env to verify redaction / exclusion
    writeFileSync(join(projRes.project.repoPath, "README.md"), "# Crew Studio\nLine 2\n", "utf8");
    writeFileSync(join(projRes.project.repoPath, ".env"), "SECRET_KEY=supersecret\n", "utf8");

    const mainExec = createMainManagerToolExecutor({
      db: app.db,
      core: app.core,
      memory: app.memory,
      scrubber: new SecretScrubber({}),
      autonomyLoop: app.engine.getAutonomyLoop(),
      metaAgentId: app.engine.metaAgentId,
      executeCommand: (c) => app.engine.executeCommand(c),
      getQuietStatusProjection: () => app.engine.getQuietStatusProjection(),
      getProjectBoardSnapshot: (pid) => app.engine.getProjectBoardSnapshot(pid),
      getConfigSnapshot: () => ({}),
    });

    const treeOut = (await mainExec({
      id: "tc1",
      name: "bf_repo_tree",
      args: { projectId: projRes.project.id },
    })) as { entries: Array<{ path: string }> };
    expect(treeOut.entries.some((e) => e.path === "README.md")).toBe(true);
    expect(treeOut.entries.some((e) => e.path === ".env")).toBe(false);

    const readOut = (await mainExec({
      id: "tc2",
      name: "bf_repo_read",
      args: { projectId: projRes.project.id, path: "README.md", startLine: 1, endLine: 2 },
    })) as { content: string };
    expect(readOut.content).toContain("# Crew Studio");
    await expect(
      mainExec({
        id: "tc3",
        name: "bf_repo_read",
        args: { projectId: projRes.project.id, path: ".env" },
      }),
    ).rejects.toThrow();

    const diffOut = (await mainExec({
      id: "tc4",
      name: "bf_repo_diff",
      args: { projectId: projRes.project.id },
    })) as { files?: unknown[] };
    expect(diffOut).toBeDefined();

    // bf_artifact_write allows plans/ under project.rootPath and rejects repo root writes
    const artRes = (await mainExec({
      id: "tc5",
      name: "bf_artifact_write",
      args: { projectId: projRes.project.id, path: "plans/w1-plan.md", content: "# Wave 1 Plan\n" },
    })) as { ok: boolean; path: string };
    expect(artRes.ok).toBe(true);
    expect(readFileSync(join(projRes.project.rootPath, "plans", "w1-plan.md"), "utf8")).toBe("# Wave 1 Plan\n");
    await expect(
      mainExec({
        id: "tc6",
        name: "bf_artifact_write",
        args: { projectId: projRes.project.id, path: "package.json", content: "{}" },
      }),
    ).rejects.toThrow("artifact_scope_restricted");

    // Quick Lane Mechanical Blast-Radius Promotion Guard (>5 files or protected glob like package.json)
    const quickProj = (
      app.engine.executeCommand({
        commandId: newId("cmd"),
        type: "project.create",
        name: "Quick Guard Studio",
        seedDemoArtifacts: false,
      }) as { project: { id: string; rootPath: string } }
    ).project;
    const quickPeer = (
      app.engine.executeCommand({
        commandId: newId("cmd"),
        type: "bot.spawn",
        projectId: quickProj.id,
        name: "QuickGuardPeer",
        scope: "peer",
      }) as { agent: { id: string; worktreePath: string } }
    ).agent;

    // Seed protected file edit (package.json) inside peer's isolated worktree
    writeFileSync(join(quickPeer.worktreePath, "package.json"), '{"name":"touched"}\n', "utf8");

    const quickRes = app.engine.executeCommand({
      commandId: newId("cmd"),
      type: "mission.quick_run",
      projectId: quickProj.id,
      goal: "Update package metadata safely",
      budgetUsd: 2.0,
    }) as { goalId: string; lane: string; task: { id: string } };

    expect(quickRes.lane).toBe("quick");
    await waitUntil(() => {
      const g = app.db.listTeamGoals(quickProj.id).find((x) => x.goalId === quickRes.goalId);
      const escs = app.db.listPendingEscalations({ projectId: quickProj.id });
      return g?.status === "completed" && escs.some((e) => e.kind === "merge_approval");
    }, 10_000, "quick_run blast radius merge_approval escalation");

    const mergeEsc = app.db
      .listPendingEscalations({ projectId: quickProj.id })
      .find((e) => e.kind === "merge_approval");
    expect(mergeEsc).toBeDefined();
    expect(mergeEsc?.riskTier).toBe("high");
    expect(mergeEsc?.taskId).toBe(quickRes.task.id);
    expect(mergeEsc?.report.evidence.some((line) => line.includes("package.json"))).toBe(true);

    // Observation masking keeps last 10 observations intact and masks older large observations
    const obsHistory = Array.from({ length: 13 }, (_, idx) => ({
      role: "assistant" as const,
      kind: "tool_call",
      isObservation: true,
      content: `Tool output #${idx}: ${"X".repeat(650)}`,
    }));
    const masked = applyObservationMasking(obsHistory, {
      keepRecent: 10,
      spillDir: join(quickProj.rootPath, "artifacts", "observations"),
    });
    expect(masked).toHaveLength(13);
    expect(masked[0]?.content).toContain("[Observation masked");
    expect(masked[0]?.content).toContain("artifacts/observations/obs-");
    expect(masked[2]?.content).toContain("[Observation masked");
    expect(masked[3]?.content).toBe(expectDefined(obsHistory[3]).content);
    expect(masked[12]?.content).toBe(expectDefined(obsHistory[12]).content);
  });

  it("7. Schema v6 migration & RpcCommandSchema validation for all Wave 1 tables, columns & commands", () => {
    expect(CURRENT_SCHEMA_VERSION).toBe(8);

    const dir = makeTempDir("bf-w1-v6-");
    const db = makeOpenDb(dir);

    const tables = (
      db.db.query("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>
    ).map((r) => r.name);
    for (const requiredTable of [
      "usage_ledger",
      "budget_policies",
      "escalations",
      "permission_grants",
      "schedules",
      "schedule_runs",
      "bot_profiles",
      "crews",
      "team_blueprints",
      "artifact_leases",
      "skills",
      "skill_events",
      "htir_spans",
      "tracked_pids",
    ]) {
      expect(tables).toContain(requiredTable);
    }

    const colSet = (table: string) =>
      new Set((db.db.query(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name));

    const taskCols = colSet("tasks");
    for (const col of [
      "mission_id",
      "lease_owner_agent_id",
      "lease_token",
      "lease_expires_at",
      "last_heartbeat_at",
      "base_commit_sha",
      "checkpoint_sha",
      "owned_paths_json",
      "done_conditions_json",
      "failure_policy",
    ]) {
      expect(taskCols.has(col)).toBe(true);
    }

    const goalCols = colSet("team_goals");
    for (const col of ["crew_id", "lane", "schedule_id", "budget_usd", "failure_policy", "completed_at"]) {
      expect(goalCols.has(col)).toBe(true);
    }

    const agentCols = colSet("agents");
    for (const col of ["profile_id", "mission_id", "seal_svg_path", "seal_order"]) {
      expect(agentCols.has(col)).toBe(true);
    }

    // Verify RpcCommandSchema accepts all 16 new Wave 1 command types
    const sampleCommands = [
      { commandId: "c1", type: "budget.set", scopeType: "project", scopeId: "prj_1", hardUsd: 10 },
      { commandId: "c2", type: "budget.kill_switch", enabled: true },
      { commandId: "c3", type: "budget.summary" },
      { commandId: "c4", type: "escalation.respond", escalationId: "esc_1", decision: "allow_once" },
      { commandId: "c5", type: "escalation.second_opinion", escalationId: "esc_1" },
      {
        commandId: "c6",
        type: "schedule.create",
        projectId: "prj_1",
        name: "Nightly",
        kind: "cron",
        cronExpr: "0 0 * * *",
        promptTemplate: "Run nightly",
      },
      { commandId: "c7", type: "schedule.update", scheduleId: "sch_1", status: "paused" },
      { commandId: "c8", type: "schedule.pause", scheduleId: "sch_1", paused: true },
      { commandId: "c9", type: "schedule.delete", scheduleId: "sch_1" },
      { commandId: "c10", type: "schedule.trigger_now", scheduleId: "sch_1" },
      { commandId: "c11", type: "profile.create", name: "QA", role: "qa" },
      { commandId: "c12", type: "profile.list" },
      { commandId: "c13", type: "crew.create", name: "Alpha", members: [{ profileId: "prof_1" }] },
      { commandId: "c14", type: "crew.list" },
      { commandId: "c15", type: "mission.quick_run", projectId: "prj_1", goal: "Fix bug" },
      { commandId: "c16", type: "mission.blueprint_spawn", projectId: "prj_1", goal: "Ship feature" },
    ];
    for (const cmd of sampleCommands) {
      expect(RpcCommandSchema.safeParse(cmd).success).toBe(true);
    }

    // Also verify schema v5 -> v6 DB upgrade retains rows & sets schema_version = 6
    const migPath = join(dir, "legacy-v5.db");
    const raw = new Database(migPath, { create: true });
    raw.exec(`
      CREATE TABLE runtime_meta (
        id INTEGER PRIMARY KEY CHECK(id = 1),
        epoch INTEGER NOT NULL DEFAULT 0,
        schema_version INTEGER NOT NULL DEFAULT 5,
        instance_id TEXT NOT NULL,
        daemon_pid INTEGER NOT NULL,
        fts_stale INTEGER NOT NULL DEFAULT 0,
        started_at INTEGER NOT NULL
      );
      INSERT INTO runtime_meta VALUES (1, 1, 5, 'inst_5', 111, 0, 1700000000000);
    `);
    raw.close();

    const upgraded = makeOpenDb(dir, "legacy-v5.db");
    const meta = upgraded.db.query("SELECT schema_version FROM runtime_meta WHERE id = 1").get() as {
      schema_version: number;
    };
    expect(meta.schema_version).toBe(8);
  });
});
