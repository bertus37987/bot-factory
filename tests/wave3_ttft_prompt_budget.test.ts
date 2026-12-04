import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadHubConfig, SecretScrubber } from "../apps/daemon/src/config";
import { CommandCore } from "../apps/daemon/src/core/commandCore";
import { StateDatabase } from "../apps/daemon/src/db/database";
import { DreamingWorker } from "../apps/daemon/src/memory/dreamingWorker";
import {
  DEFAULT_TURN_RECALL_BUDGET_MS,
  LocalSuperHermesMemory,
} from "../apps/daemon/src/memory/memoryEngine";
import { MAIN_MANAGER_TOOL_DEFS, TEAM_LEAD_TOOL_DEFS } from "../apps/daemon/src/orchestration/agentTools";
import { OrchestrationEngine } from "../apps/daemon/src/orchestration/engine";
import { AcpSubprocessRuntime } from "../apps/daemon/src/runtimes/acpSubprocessRuntime";
import {
  buildPromptCacheKey,
  estimateSerializedPromptTokens,
  NativeHttpRuntime,
  resolveOpenAiPromptCacheStrategy,
} from "../apps/daemon/src/runtimes/nativeHttpRuntime";
import { ModelRouter } from "../apps/daemon/src/runtimes/router";

const tempDirs: string[] = [];
const openDbs: StateDatabase[] = [];
const activeMemories: LocalSuperHermesMemory[] = [];
const activeServers: Array<ReturnType<typeof Bun.serve>> = [];

function makeTempDir(prefix = "bf-w3-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (activeMemories.length > 0) {
    activeMemories.pop()?.stop();
  }
  while (activeServers.length > 0) {
    activeServers.pop()?.stop(true);
  }
  while (openDbs.length > 0) {
    try {
      openDbs.pop()?.close();
    } catch {
      // ignore
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (!dir) continue;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Windows handle release delay
    }
  }
});

describe("Wave 3 — Real-world TTFT, Dreaming Turn-Yield, and Prompt/Tool Budget", () => {
  it("caps slow embedding recall to budgetMs, falls back to FTS5 without blocking TTFT, warms cache in background, and traces skip on live engine turn", async () => {
    const rootDir = makeTempDir("bf-w3-recall-");
    const runtimeCfg = loadHubConfig({ rootDir, port: 0 });
    const scrubber = new SecretScrubber(runtimeCfg.secrets, [runtimeCfg.sessionToken]);
    const db = new StateDatabase(runtimeCfg.dbPath);
    openDbs.push(db);

    let queryEmbedCalls = 0;
    const slowEmbedder = async (text: string) => {
      if (text === "incremental markdown") {
        queryEmbedCalls += 1;
      }
      await new Promise((r) => setTimeout(r, 450));
      return { model: "slow-test-emb", vector: [1, 0, 0, 0] };
    };

    const memory = new LocalSuperHermesMemory(
      db,
      runtimeCfg.config,
      runtimeCfg.memoryDir,
      scrubber,
      undefined,
      slowEmbedder,
    );
    activeMemories.push(memory);

    const fact = memory.rememberFact({
      namespace: "global",
      factText: "Architecture decision: use incremental markdown rendering for streaming.",
      kind: "decision",
      entity: "frontend",
      isStatic: false,
    });
    db.upsertMemoryEmbedding(fact.id, "slow-test-emb", [1, 0, 0, 0]);

    // 1. Slow embedder (450ms) must be cut off by 80ms budget and still return fast FTS5 match.
    const t0 = Date.now();
    const res1 = await memory.recallForTurnWithBudget("global", "incremental markdown", 6, undefined, {
      budgetMs: 80,
    });
    const elapsed1 = Date.now() - t0;
    expect(res1.timedOut).toBe(true);
    expect(res1.usedEmbeddings).toBe(false);
    expect(res1.block).toContain("incremental markdown rendering");
    expect(elapsed1).toBeLessThan(260);
    expect(queryEmbedCalls).toBe(1);

    // Wait for background pre-warm to settle into queryEmbeddingCache.
    await new Promise((r) => setTimeout(r, 450));

    // 2. Subsequent recall for same query hits warm embedding cache instantaneously without calling embedder again.
    const t1 = Date.now();
    const res2 = await memory.recallForTurnWithBudget("global", "incremental markdown", 6, undefined, {
      budgetMs: 80,
    });
    const elapsed2 = Date.now() - t1;
    expect(res2.timedOut).toBe(false);
    expect(res2.usedEmbeddings).toBe(true);
    expect(res2.block).toContain("incremental markdown rendering");
    expect(elapsed2).toBeLessThan(60);
    expect(queryEmbedCalls).toBe(1);

    // 3. End-to-end OrchestrationEngine turn with a 900ms embedder completes fast and records memory.recall trace span.
    const mockHttp = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async () =>
        new Response(
          `data: ${JSON.stringify({ choices: [{ delta: { content: "Fast turn completed." } }] })}\n\ndata: [DONE]\n\n`,
          { headers: { "content-type": "text/event-stream" } },
        ),
    });
    activeServers.push(mockHttp);

    runtimeCfg.config.providers["w3-http"] = {
      runtime: "native_http",
      protocol: "openai_compatible",
      baseUrl: `http://127.0.0.1:${mockHttp.port}/v1`,
      models: { "w3-fast": { id: "w3-fast", capabilities: ["reasoning"], tier: "fast" } },
    };
    runtimeCfg.config.routing.defaultsByIntent.meta_orchestrator = { provider: "w3-http", model: "w3-fast" };

    const slowEngineEmbedder = async () => {
      await new Promise((r) => setTimeout(r, 900));
      return { model: "slow-900", vector: [1, 0, 0, 0] };
    };
    const core = new CommandCore(db);
    const router = new ModelRouter(runtimeCfg.config);
    const nativeRuntime = new NativeHttpRuntime(runtimeCfg.config, runtimeCfg.secrets, scrubber);
    const acpRuntime = new AcpSubprocessRuntime(runtimeCfg.config, runtimeCfg.logsDir, scrubber);
    const mem2 = new LocalSuperHermesMemory(
      db,
      runtimeCfg.config,
      runtimeCfg.memoryDir,
      scrubber,
      undefined,
      slowEngineEmbedder,
    );
    activeMemories.push(mem2);

    const engine = new OrchestrationEngine(
      runtimeCfg,
      db,
      core,
      mem2,
      router,
      nativeRuntime,
      acpRuntime,
      scrubber,
    );
    const prevOffline = process.env.BOT_FACTORY_OFFLINE_MOCK;
    delete process.env.BOT_FACTORY_OFFLINE_MOCK;
    try {
      const turnStart = Date.now();
      engine.executeCommand({
        commandId: "w3_fast_chat",
        type: "chat.send",
        text: "Check non-blocking recall budget",
      });
      await core.drainOutboxOnce();
      const turnElapsed = Date.now() - turnStart;
      // 900ms embedder was bounded by DEFAULT_TURN_RECALL_BUDGET_MS (180ms), so full turn stays well below 750ms.
      expect(DEFAULT_TURN_RECALL_BUDGET_MS).toBeLessThanOrEqual(200);
      expect(turnElapsed).toBeLessThan(750);

      const recallSpans = db.db
        .query("SELECT name, status, attributes_json FROM htir_spans WHERE name = 'memory.recall'")
        .all() as Array<{ name: string; status: string; attributes_json: string }>;
      expect(recallSpans.length).toBeGreaterThanOrEqual(1);
      const firstSpan = recallSpans[0];
      expect(firstSpan).toBeDefined();
      const attrs = JSON.parse(firstSpan?.attributes_json ?? "{}") as Record<string, unknown>;
      expect(attrs.skippedByBudget).toBe(true);
    } finally {
      if (prevOffline === undefined) delete process.env.BOT_FACTORY_OFFLINE_MOCK;
      else process.env.BOT_FACTORY_OFFLINE_MOCK = prevOffline;
      engine.shutdownSync();
    }
  });

  it("defers background dreaming while a turn is active and during post-turn cooldown on both LocalSuperHermesMemory and DreamingWorker", async () => {
    const rootDir = makeTempDir("bf-w3-dream-");
    const runtimeCfg = loadHubConfig({ rootDir, port: 0 });
    runtimeCfg.config.memory.dreaming.debounceSeconds = 1;
    const scrubber = new SecretScrubber(runtimeCfg.secrets, [runtimeCfg.sessionToken]);
    const db = new StateDatabase(runtimeCfg.dbPath);
    openDbs.push(db);

    let extractorRuns = 0;
    const memory = new LocalSuperHermesMemory(
      db,
      runtimeCfg.config,
      runtimeCfg.memoryDir,
      scrubber,
      async () => {
        extractorRuns += 1;
        return {
          newFacts: [{ entity: "perf", factText: "Deferred dreaming ran after cooldown.", kind: "fact" }],
        };
      },
    );
    activeMemories.push(memory);

    let activeTurns = 1;
    let lastTurnEndedAt = 0;
    memory.setActivityGuard(() => ({ activeTurns, lastTurnEndedAt }), {
      cooldownMs: 120,
      retryDelayMs: 40,
    });

    await memory.ingestDocument({
      docId: "doc_defer_test",
      namespace: "global",
      content: "Decision: defer background dreaming during active turns.",
    });

    // Trigger immediate guarded batch while a turn is active -> must defer!
    const processedWhileActive = await memory.runDreamBatch("global", { respectTurnGuard: true });
    expect(processedWhileActive).toBe(0);
    expect(extractorRuns).toBe(0);
    expect(memory.getDeferredDreamCount()).toBeGreaterThanOrEqual(1);
    expect(memory.shouldDeferDreaming().reason).toBe("active_turn");

    // End turn -> enters post-turn cooldown window (120ms) -> still deferred!
    activeTurns = 0;
    lastTurnEndedAt = Date.now();
    expect(memory.shouldDeferDreaming(lastTurnEndedAt + 20).reason).toBe("post_turn_cooldown");

    // After cooldown elapses, scheduled retry executes dreaming cleanly.
    await new Promise((r) => setTimeout(r, 240));
    expect(extractorRuns).toBe(1);

    // Also verify DreamingWorker yields during active turn and post-turn cooldown.
    db.db
      .query(
        `INSERT INTO documents (id, namespace, content, metadata_json, status, dream_status, updated_at)
         VALUES ('doc_worker_defer', 'ns_worker', 'Decision: DreamingWorker yields to active turns.', '{}', 'done', 'pending', ?)`,
      )
      .run(Date.now());

    let workerActive = true;
    let workerLastEnded = 0;
    const worker = new DreamingWorker({
      db,
      namespace: "ns_worker",
      isTurnActive: () => workerActive,
      getLastTurnEndedAt: () => workerLastEnded,
      postTurnCooldownMs: 2_000,
    });

    const rActive = await worker.runOnce({ nowMs: 10_000 });
    expect(rActive.deferred).toBe(true);
    expect(rActive.deferReason).toBe("active_turn");
    expect(rActive.processedDocuments).toBe(0);

    workerActive = false;
    workerLastEnded = 9_500;
    const rCooldown = await worker.runOnce({ nowMs: 10_000 });
    expect(rCooldown.deferred).toBe(true);
    expect(rCooldown.deferReason).toBe("post_turn_cooldown");
    expect(rCooldown.processedDocuments).toBe(0);

    const rIdle = await worker.runOnce({ nowMs: 12_500 });
    expect(rIdle.deferred).toBeUndefined();
    expect(rIdle.processedDocuments).toBe(1);
  });

  it("keeps serialized prompt + tool definitions well below 12k tokens and emits provider-native prompt caching with graceful fallback", async () => {
    const rootDir = makeTempDir("bf-w3-prompt-");
    const runtimeCfg = loadHubConfig({ rootDir, port: 0 });
    const scrubber = new SecretScrubber(runtimeCfg.secrets, [runtimeCfg.sessionToken]);
    const db = new StateDatabase(runtimeCfg.dbPath);
    openDbs.push(db);

    const memory = new LocalSuperHermesMemory(db, runtimeCfg.config, runtimeCfg.memoryDir, scrubber);
    activeMemories.push(memory);
    const core = new CommandCore(db);
    const router = new ModelRouter(runtimeCfg.config);
    const nativeRuntime = new NativeHttpRuntime(runtimeCfg.config, runtimeCfg.secrets, scrubber);
    const acpRuntime = new AcpSubprocessRuntime(runtimeCfg.config, runtimeCfg.logsDir, scrubber);
    const engine = new OrchestrationEngine(
      runtimeCfg,
      db,
      core,
      memory,
      router,
      nativeRuntime,
      acpRuntime,
      scrubber,
    );
    try {
      const meta = db.getAgent(engine.metaAgentId);
      if (!meta) throw new Error("expected meta agent");
      const metaPrompt = (
        engine as unknown as {
          buildAgentSystemPrompt: (a: typeof meta) => { systemPrompt: string; hash: string };
        }
      ).buildAgentSystemPrompt(meta);

      const mainBudget = estimateSerializedPromptTokens({
        systemPrompt: metaPrompt.systemPrompt,
        tools: MAIN_MANAGER_TOOL_DEFS,
      });
      const teamBudget = estimateSerializedPromptTokens({
        systemPrompt: "Team Lead system prompt",
        tools: TEAM_LEAD_TOOL_DEFS,
      });

      expect(MAIN_MANAGER_TOOL_DEFS.length).toBe(51);
      expect(TEAM_LEAD_TOOL_DEFS.length).toBe(17);
      expect(mainBudget.estimatedTokens).toBeLessThan(12_000);
      expect(mainBudget.estimatedTokens).toBeLessThan(4_500);
      expect(teamBudget.estimatedTokens).toBeLessThan(2_000);
    } finally {
      engine.shutdownSync();
    }

    // Strategy detection across cache-capable providers
    expect(resolveOpenAiPromptCacheStrategy("https://api.openai.com/v1", "gpt-5.1")).toBe("openai_prompt_cache_key");
    expect(resolveOpenAiPromptCacheStrategy("https://openrouter.ai/api/v1", "anthropic/claude-sonnet-4")).toBe(
      "openrouter_cache_control",
    );
    expect(resolveOpenAiPromptCacheStrategy("https://openrouter.ai/api/v1", "google/gemini-2.5-pro")).toBe(
      "openrouter_cache_control",
    );
    expect(resolveOpenAiPromptCacheStrategy("http://127.0.0.1:11434/v1", "qwen2.5-coder")).toBe("prefix_only");

    // Deterministic prompt_cache_key stability
    const k1 = buildPromptCacheKey("gpt-5.1", "System prompt", MAIN_MANAGER_TOOL_DEFS);
    const k2 = buildPromptCacheKey("gpt-5.1", "System prompt", MAIN_MANAGER_TOOL_DEFS);
    expect(k1).toBe(k2);
    expect(k1).toMatch(/^bf_[0-9a-f]{24}$/);

    // Verify wire payloads + 400 fallback for both openai_prompt_cache_key and openrouter_cache_control
    const capturedBodies: Array<Record<string, unknown>> = [];
    let failOnceWith400 = false;
    const mockServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async (req) => {
        const body = (await req.json()) as Record<string, unknown>;
        capturedBodies.push(body);
        if (failOnceWith400) {
          failOnceWith400 = false;
          return new Response(JSON.stringify({ error: { message: "unknown field prompt_cache_key" } }), {
            status: 400,
          });
        }
        return new Response(
          `data: ${JSON.stringify({ choices: [{ delta: { content: "ok" } }] })}\n\ndata: [DONE]\n\n`,
          { headers: { "content-type": "text/event-stream" } },
        );
      },
    });
    activeServers.push(mockServer);

    runtimeCfg.config.providers["cache-test"] = {
      runtime: "native_http",
      protocol: "openai_compatible",
      baseUrl: `http://127.0.0.1:${mockServer.port}/v1`,
      models: { "m1": { id: "m1", capabilities: ["reasoning"], tier: "fast" } },
    };

    const prevOffline = process.env.BOT_FACTORY_OFFLINE_MOCK;
    delete process.env.BOT_FACTORY_OFFLINE_MOCK;
    try {
      // 1) OpenAI prompt_cache_key + graceful retry when rejected with 400
      failOnceWith400 = true;
      const rtOpenAi = new NativeHttpRuntime(runtimeCfg.config, runtimeCfg.secrets, scrubber, {
        forceOpenAiPromptCacheStrategy: "openai_prompt_cache_key",
      });
      const h1 = await rtOpenAi.startSession({
        agentId: "agt_c1",
        sessionId: "sess_c1",
        provider: "cache-test",
        model: "m1",
        cwd: rootDir,
        systemPrompt: "Frozen system prompt",
      });
      for await (const _evt of rtOpenAi.sendTurn(h1, {
        userText: "hello",
        history: [],
        tools: MAIN_MANAGER_TOOL_DEFS.slice(0, 2),
        onToolCall: async () => ({ output: "ok" }),
      })) {
        // consume stream
      }
      expect(capturedBodies.length).toBe(2);
      expect(typeof capturedBodies[0]?.prompt_cache_key).toBe("string");
      expect(capturedBodies[1]?.prompt_cache_key).toBeUndefined();

      // 2) OpenRouter cache_control on system content block
      capturedBodies.length = 0;
      const rtOpenRouter = new NativeHttpRuntime(runtimeCfg.config, runtimeCfg.secrets, scrubber, {
        forceOpenAiPromptCacheStrategy: "openrouter_cache_control",
      });
      const h2 = await rtOpenRouter.startSession({
        agentId: "agt_c2",
        sessionId: "sess_c2",
        provider: "cache-test",
        model: "m1",
        cwd: rootDir,
        systemPrompt: "Frozen system prompt",
      });
      for await (const _evt of rtOpenRouter.sendTurn(h2, {
        userText: "hello",
        history: [],
      })) {
        // consume stream
      }
      expect(capturedBodies.length).toBe(1);
      const sysMsg = (capturedBodies[0]?.messages as Array<{ role: string; content: unknown }>)?.[0];
      expect(sysMsg?.role).toBe("system");
      expect(Array.isArray(sysMsg?.content)).toBe(true);
      expect((sysMsg?.content as Array<Record<string, unknown>>)?.[0]?.cache_control).toEqual({ type: "ephemeral" });
    } finally {
      if (prevOffline === undefined) delete process.env.BOT_FACTORY_OFFLINE_MOCK;
      else process.env.BOT_FACTORY_OFFLINE_MOCK = prevOffline;
    }
  });
});
