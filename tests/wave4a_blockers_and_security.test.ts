import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentRecord, ChatToolCallEvent, QuietStatusProjection } from "@bot-factory/shared";
import { loadHubConfig, SecretScrubber, scrubToolCallTitle } from "../apps/daemon/src/config";
import { CommandCore } from "../apps/daemon/src/core/commandCore";
import { StateDatabase } from "../apps/daemon/src/db/database";
import { LocalSuperHermesMemory } from "../apps/daemon/src/memory/memoryEngine";
import { OrchestrationEngine } from "../apps/daemon/src/orchestration/engine";
import { AcpSubprocessRuntime } from "../apps/daemon/src/runtimes/acpSubprocessRuntime";
import { formatToolTitle, NativeHttpRuntime } from "../apps/daemon/src/runtimes/nativeHttpRuntime";
import { ModelRouter } from "../apps/daemon/src/runtimes/router";
import { reconcileEscalationRemoval } from "../apps/web/src/client/useBotFactory";

const tempDirs: string[] = [];
const openDbs: StateDatabase[] = [];
const activeMemories: LocalSuperHermesMemory[] = [];
const activeServers: Array<{ stop: (closeActiveConnections?: boolean) => void }> = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const srv of activeServers.splice(0)) {
    try {
      srv.stop(true);
    } catch {
      // ignore
    }
  }
  for (const mem of activeMemories.splice(0)) {
    try {
      mem.stop();
    } catch {
      // ignore
    }
  }
  for (const db of openDbs.splice(0)) {
    try {
      db.close();
    } catch {
      // ignore
    }
  }
  for (const dir of tempDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

describe("Wave 4A — Escalation Live-Clearing & Tool-Call Title Scrubbing", () => {
  it("clears manual-policy escalation state immediately on daemon (escalation.decided + agent.status + status.updated) and in client reducer", () => {
    const rootDir = makeTempDir("bf-w4a-esc-");
    const runtimeCfg = loadHubConfig({ rootDir, port: 0 });
    const scrubber = new SecretScrubber(runtimeCfg.secrets, [runtimeCfg.sessionToken]);
    const db = new StateDatabase(runtimeCfg.dbPath);
    openDbs.push(db);
    const core = new CommandCore(db);
    const memory = new LocalSuperHermesMemory(db, runtimeCfg.config, runtimeCfg.memoryDir, scrubber);
    activeMemories.push(memory);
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
      const created = engine.executeCommand({
        commandId: "w4a_proj_create",
        type: "project.create",
        name: "Escalation Clear Project",
        seedDemoArtifacts: false,
      }) as { project: { id: string }; projectManager: AgentRecord };

      const botId = created.projectManager.id;
      db.runAtomicWrite(() => {
        db.updateAgentStatus(botId, "requires_action", { lastSummary: "Waiting on manual approval" });
      });

      const escService = engine.getEscalationService();
      const report = escService.buildDecisionReport({
        evidence: ["Manual approval requested for deployment step."],
        options: [
          {
            id: "allow_once",
            label: "Freigeben",
            summary: "Run once",
            riskTier: "low",
            pros: ["Unblocks delivery"],
            cons: ["Runs lint command"],
            reversibility: "reversible",
          },
          {
            id: "deny",
            label: "Ablehnen",
            summary: "Abort step",
            riskTier: "low",
            pros: ["Zero side effects"],
            cons: ["Leaves step pending"],
            reversibility: "reversible",
          },
        ],
        steelman: { allow_once: "Unblocks delivery.", deny: "Zero side effects." },
        assumptions: [
          {
            id: "a1",
            statement: "Manual resume policy applies.",
            confidence: "high",
            verified: true,
          },
        ],
      });

      const esc = escService.createEscalation({
        kind: "permission",
        projectId: created.project.id,
        agentId: botId,
        riskTier: "medium",
        title: "Approve production lint step",
        summary: "Bot requires one-time approval.",
        report,
        resumePolicy: "manual",
      });

      expect(engine.getQuietStatusProjection().pendingEscalations?.length ?? 0).toBe(1);

      const capturedEvents: Array<{ eventType: string; payload: unknown }> = [];
      const unsubscribe = core.onPostCommit((topic, eventType, payload) => {
        if (topic === "global:status") {
          capturedEvents.push({ eventType, payload });
        }
      });

      try {
        engine.executeCommand({
          commandId: "w4a_esc_approve",
          type: "escalation.respond",
          escalationId: esc.id,
          decision: "allow_once",
          decidedBy: "operator",
          channel: "rpc",
        });
      } finally {
        unsubscribe();
      }

      // Daemon must emit escalation.decided, agent.status -> idle, and status.updated with 0 pending escalations.
      const decidedEvt = capturedEvents.find((e) => e.eventType === "escalation.decided");
      expect(decidedEvt).toBeDefined();

      const agentStatusEvt = capturedEvents.find(
        (e) =>
          e.eventType === "agent.status" &&
          (e.payload as { agentId?: string; status?: string })?.agentId === botId,
      );
      expect(agentStatusEvt).toBeDefined();
      expect((agentStatusEvt?.payload as { status?: string })?.status).toBe("idle");

      const statusUpdatedEvt = capturedEvents.find((e) => e.eventType === "status.updated");
      expect(statusUpdatedEvt).toBeDefined();
      const statusPayload = statusUpdatedEvt?.payload as Partial<QuietStatusProjection>;
      expect(statusPayload.pendingEscalations ?? []).toHaveLength(0);

      // Persisted DB state must also reflect cleared requires_action.
      const updatedAgent = db.getAgent(botId);
      expect(updatedAgent?.status).toBe("idle");
      expect(engine.getQuietStatusProjection().pendingEscalations ?? []).toHaveLength(0);

      // Client reconciler must clear data-state="needs" when last escalation is decided,
      // and keep requires_action if another pending escalation remains for the same agent.
      const esc2 = { ...esc, id: "esc_second" };
      const prevStatus: QuietStatusProjection = {
        activeProjects: 1,
        runningBots: 1,
        waitingReviews: 0,
        openAnnotations: 0,
        activeDebates: 0,
        stagedSelfMods: 0,
        pendingPermissionsCount: 0,
        pendingEscalations: [esc, esc2],
        inboxNotices: [],
      };
      const needsAgent: AgentRecord = { ...created.projectManager, status: "requires_action" };

      const afterFirst = reconcileEscalationRemoval(prevStatus, [needsAgent], {
        id: esc.id,
        agentId: botId,
      });
      expect(afterFirst.nextStatus.pendingEscalations ?? []).toHaveLength(1);
      expect(afterFirst.nextAgents[0]?.status).toBe("requires_action");

      const afterSecond = reconcileEscalationRemoval(afterFirst.nextStatus, afterFirst.nextAgents, {
        id: esc2.id,
        agentId: botId,
      });
      expect(afterSecond.nextStatus.pendingEscalations ?? []).toHaveLength(0);
      expect(afterSecond.nextAgents[0]?.status).toBe("idle");
    } finally {
      engine.shutdownSync();
    }
  });

  it("scrubs secrets, API keys, bearer tokens, and passwords from tool-call titles, ChatToolCallEvent, and getMetaChatSnapshot().toolCalls", async () => {
    const pinnedSecret = "bf_pinned_vault_secret_value_99887766";
    const apiKeySecret = "sk-ant-api03-1234567890abcdef1234567890abcdef";
    const bearerSecret = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.payloadsecret999";
    const shortPassword = "hunter2_pw";

    const scrubber = new SecretScrubber({ TEST_SECRET: pinnedSecret }, [pinnedSecret]);

    // 1. Direct formatter & scrubber checks (sensitive keys, long secrets before truncation, ACP-style shell commands).
    const t1 = formatToolTitle(
      "bf_config_update",
      { api_key: apiKeySecret, password: shortPassword },
      scrubber,
    );
    expect(t1).not.toContain(apiKeySecret);
    expect(t1).not.toContain("sk-ant-api03");
    expect(t1).not.toContain(shortPassword);
    expect(t1).toContain("api_key=[REDACTED]");
    expect(t1).toContain("password=[REDACTED]");

    const t2 = formatToolTitle(
      "bf_memory_search",
      { query: `prefix ${pinnedSecret} Bearer ${bearerSecret}` },
      scrubber,
    );
    expect(t2).not.toContain(pinnedSecret);
    expect(t2).not.toContain(bearerSecret);
    expect(t2).not.toContain("eyJhbGciOi");

    const acpTitle = scrubToolCallTitle(
      `curl -H "Authorization: Bearer ${bearerSecret}" https://deploy:${shortPassword}@internal.local/hook --token=${pinnedSecret}`,
      scrubber,
    );
    expect(acpTitle).not.toContain(bearerSecret);
    expect(acpTitle).not.toContain(shortPassword);
    expect(acpTitle).not.toContain(pinnedSecret);

    // 2. End-to-end OrchestrationEngine main-chat turn: verify ChatToolCallEvent.title and getMetaChatSnapshot().toolCalls.
    const rootDir = makeTempDir("bf-w4a-scrub-");
    const runtimeCfg = loadHubConfig({ rootDir, port: 0 });
    runtimeCfg.secrets.CUSTOM_VAULT_SECRET = pinnedSecret;
    const engineScrubber = new SecretScrubber(runtimeCfg.secrets, [runtimeCfg.sessionToken, pinnedSecret]);
    const db = new StateDatabase(runtimeCfg.dbPath);
    openDbs.push(db);
    const core = new CommandCore(db);
    const memory = new LocalSuperHermesMemory(db, runtimeCfg.config, runtimeCfg.memoryDir, engineScrubber);
    activeMemories.push(memory);

    let step = 0;
    const mockHttp = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: async () => {
        step += 1;
        if (step === 1) {
          const toolArgs = JSON.stringify({
            query: `Bearer ${bearerSecret} ${apiKeySecret} ${pinnedSecret}`,
            password: shortPassword,
          });
          const sse = [
            `data: ${JSON.stringify({
              choices: [
                {
                  delta: {
                    tool_calls: [
                      {
                        index: 0,
                        id: "tc_secret_1",
                        type: "function",
                        function: { name: "bf_memory_search", arguments: toolArgs },
                      },
                    ],
                  },
                },
              ],
            })}`,
            `data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: "tool_calls" }] })}`,
            "data: [DONE]",
          ].join("\n\n");
          return new Response(`${sse}\n\n`, { headers: { "content-type": "text/event-stream" } });
        }
        return new Response(
          `data: ${JSON.stringify({ choices: [{ delta: { content: "Search done." }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
          { headers: { "content-type": "text/event-stream" } },
        );
      },
    });
    activeServers.push(mockHttp);

    runtimeCfg.config.providers["w4a-http"] = {
      runtime: "native_http",
      protocol: "openai_compatible",
      baseUrl: `http://127.0.0.1:${mockHttp.port}/v1`,
      models: { "w4a-m1": { id: "w4a-m1", capabilities: ["reasoning"], tier: "fast" } },
    };
    runtimeCfg.config.routing.defaultsByIntent.meta_orchestrator = {
      provider: "w4a-http",
      model: "w4a-m1",
    };

    const router = new ModelRouter(runtimeCfg.config);
    const nativeRuntime = new NativeHttpRuntime(runtimeCfg.config, runtimeCfg.secrets, engineScrubber);
    const acpRuntime = new AcpSubprocessRuntime(runtimeCfg.config, runtimeCfg.logsDir, engineScrubber);
    const engine = new OrchestrationEngine(
      runtimeCfg,
      db,
      core,
      memory,
      router,
      nativeRuntime,
      acpRuntime,
      engineScrubber,
    );

    const emittedToolCalls: ChatToolCallEvent[] = [];
    const unsubscribe = core.onPostCommit((topic, eventType, payload) => {
      if (topic === "chat:meta" && eventType === "chat.tool_call") {
        emittedToolCalls.push(payload as ChatToolCallEvent);
      }
    });

    const prevOffline = process.env.BOT_FACTORY_OFFLINE_MOCK;
    delete process.env.BOT_FACTORY_OFFLINE_MOCK;
    try {
      engine.executeCommand({
        commandId: "w4a_scrub_chat",
        type: "chat.send",
        text: "Run a memory search check",
      });
      await core.drainOutboxOnce();

      expect(emittedToolCalls.length).toBeGreaterThanOrEqual(1);
      for (const tc of emittedToolCalls) {
        const title = tc.title ?? "";
        expect(title).not.toContain(pinnedSecret);
        expect(title).not.toContain(apiKeySecret);
        expect(title).not.toContain("sk-ant-api03");
        expect(title).not.toContain(bearerSecret);
        expect(title).not.toContain("eyJhbGciOi");
        expect(title).not.toContain(shortPassword);
      }

      const snap = engine.getMetaChatSnapshot();
      expect(snap.toolCalls.length).toBeGreaterThanOrEqual(1);
      for (const tc of snap.toolCalls) {
        const title = tc.title ?? "";
        expect(title).not.toContain(pinnedSecret);
        expect(title).not.toContain(apiKeySecret);
        expect(title).not.toContain("sk-ant-api03");
        expect(title).not.toContain(bearerSecret);
        expect(title).not.toContain("eyJhbGciOi");
        expect(title).not.toContain(shortPassword);
      }
    } finally {
      unsubscribe();
      if (prevOffline === undefined) delete process.env.BOT_FACTORY_OFFLINE_MOCK;
      else process.env.BOT_FACTORY_OFFLINE_MOCK = prevOffline;
      engine.shutdownSync();
    }
  });
});
