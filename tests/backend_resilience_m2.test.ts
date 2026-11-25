import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadHubConfig, SecretScrubber } from "../apps/daemon/src/config";
import { CURRENT_SCHEMA_VERSION, StateDatabase } from "../apps/daemon/src/db/database";
import { startBotFactoryDaemon, type BotFactoryApp } from "../apps/daemon/src/index";
import { handleMcpJsonRpcRequest } from "../apps/daemon/src/mcp/mcpBridge";
import { chunkTextSemantically } from "../apps/daemon/src/memory/memoryEngine";
import { NativeHttpRuntime } from "../apps/daemon/src/runtimes/nativeHttpRuntime";

const tempDirs: string[] = [];
const runningApps: BotFactoryApp[] = [];
const mockServers: Array<ReturnType<typeof Bun.serve>> = [];

function makeTempDir(prefix = "bf-m2-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (runningApps.length > 0) runningApps.pop()?.stop();
  while (mockServers.length > 0) mockServers.pop()?.stop(true);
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

describe("Milestone M2 — Backend Persistence, DAG & Runtime Resilience", () => {
  it("BE-02 & BE-13: persists team_goals, autonomous task flags, and agent autonomyLevel/reasoningEffort across daemon restart", () => {
    process.env.BOT_FACTORY_OFFLINE_MOCK = "1";
    const rootDir = makeTempDir();
    const app1 = startBotFactoryDaemon({ rootDir, port: 0 });
    runningApps.push(app1);

    const proj = (
      app1.engine.executeCommand({ commandId: "m2_p1", type: "project.create", name: "Persist Studio", seedDemoArtifacts: false }) as {
        project: { id: string };
      }
    ).project;

    const peer = (
      app1.engine.executeCommand({
        commandId: "m2_bot1",
        type: "bot.spawn",
        projectId: proj.id,
        name: "Peer-Persist",
        scope: "peer",
        autonomyLevel: "high",
        reasoningEffort: "max",
      }) as { agent: { id: string } }
    ).agent;

    const task = (
      app1.engine.executeCommand({
        commandId: "m2_t1",
        type: "task.create",
        projectId: proj.id,
        title: "Durable DAG Task",
        specMd: "Survive restart",
        priority: 1,
      }) as { task: { id: string } }
    ).task;

    const goal = app1.engine.getAutonomyLoop().startGoal({
      projectId: proj.id,
      goal: "Ship durable autonomous DAG",
      autonomyLevel: "high",
      reasoningEffort: "high",
    });
    app1.engine.getAutonomyLoop().attachTasks(proj.id, [task.id], goal.goalId);

    // BE-09: bot.spawn must reject unisolated sidekicks
    expect(() =>
      app1.engine.executeCommand({
        commandId: "m2_bad_sidekick",
        type: "bot.spawn",
        projectId: proj.id,
        name: "Illegal-Sidekick",
        scope: "sidekick",
      }),
    ).toThrow("sidekick_must_use_subagent_manager");

    app1.stop();
    runningApps.pop();

    // Restart daemon on same rootDir
    const app2 = startBotFactoryDaemon({ rootDir, port: 0 });
    runningApps.push(app2);

    const rehydratedPeer = app2.db.getAgent(peer.id);
    expect(rehydratedPeer?.autonomyLevel).toBe("high");
    expect(rehydratedPeer?.reasoningEffort).toBe("max");

    const rehydratedGoal = app2.engine.getAutonomyLoop().getGoal(goal.goalId);
    expect(rehydratedGoal).not.toBeNull();
    expect(rehydratedGoal?.goal).toBe("Ship durable autonomous DAG");
    expect(rehydratedGoal?.taskIds).toEqual([task.id]);
    expect(app2.engine.getAutonomyLoop().isAutonomousTask(task.id)).toBe(true);
  });

  it("BE-10 & BE-11 & BE-12: chunks oversized single paragraphs without truncation, sets mcpBridge isError on { error }, and retries 429 with backoff", async () => {
    // BE-10: Oversized paragraph sliding window preserves tail content
    const longPara = `${"A".repeat(1000)}MIDDLE_SENTINEL${"B".repeat(1000)}TAIL_SENTINEL`;
    const chunks = chunkTextSemantically(longPara, 500, 80);
    expect(chunks.length).toBeGreaterThanOrEqual(4);
    expect(chunks.join("")).toContain("MIDDLE_SENTINEL");
    expect(chunks[chunks.length - 1]).toContain("TAIL_SENTINEL");

    // BE-12: mcpBridge sets isError: true when daemon returns HTTP 200 with { error }
    const errResp = await handleMcpJsonRpcRequest(
      { jsonrpc: "2.0", id: 7, method: "tools/call", params: { name: "bf_task_claim", arguments: {} } },
      async () => ({ error: "task_dependencies_unmet" }),
    );
    expect((errResp?.result as { isError?: boolean })?.isError).toBe(true);

    // BE-12: NativeHttpRuntime retries transient 429 and succeeds
    const prevOffline = process.env.BOT_FACTORY_OFFLINE_MOCK;
    delete process.env.BOT_FACTORY_OFFLINE_MOCK;
    let calls = 0;
    const srv = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => {
        calls += 1;
        if (calls === 1) {
          return new Response("rate limited", { status: 429 });
        }
        return Response.json({
          choices: [{ message: { content: "Recovered after 429 backoff" } }],
          usage: { prompt_tokens: 10, completion_tokens: 5 },
        });
      },
    });
    mockServers.push(srv);
    try {
      const cfg = structuredClone(loadHubConfig({ rootDir: makeTempDir(), port: 0 }).config);
      cfg.providers["retry-http"] = {
        runtime: "native_http",
        protocol: "openai_compatible",
        baseUrl: `http://127.0.0.1:${srv.port}`,
        models: { m1: { id: "m1", capabilities: ["coding"], tier: "fast" } },
      };
      const rt = new NativeHttpRuntime(cfg, {}, new SecretScrubber({}));
      const h = await rt.startSession({
        agentId: "bot_retry",
        sessionId: "ses_retry",
        provider: "retry-http",
        model: "m1",
        cwd: tmpdir(),
        systemPrompt: "sys",
      });
      let doneText = "";
      for await (const ev of rt.sendTurn(h, { history: [], userText: "hi" })) {
        if (ev.type === "done") doneText = ev.finalText;
      }
      expect(calls).toBe(2);
      expect(doneText).toBe("Recovered after 429 backoff");
    } finally {
      if (prevOffline === undefined) delete process.env.BOT_FACTORY_OFFLINE_MOCK;
      else process.env.BOT_FACTORY_OFFLINE_MOCK = prevOffline;
    }

    // BE-11: Schema v4 indexes exist on fresh DB
    const dbDir = makeTempDir("bf-db-idx-");
    const db = new StateDatabase(join(dbDir, "state.db"));
    try {
      expect(CURRENT_SCHEMA_VERSION).toBe(4);
      const idxs = new Set(
        (db.db.query("SELECT name FROM sqlite_master WHERE type = 'index'").all() as Array<{ name: string }>).map(
          (r) => r.name,
        ),
      );
      expect(idxs.has("idx_team_goals_project")).toBe(true);
      expect(idxs.has("idx_inbox_notices_dismissed_created")).toBe(true);
      expect(idxs.has("idx_events_topic_type_seq")).toBe(true);
      expect(idxs.has("idx_session_admissions_status")).toBe(true);
      expect(idxs.has("idx_checkpoints_agent_created")).toBe(true);
    } finally {
      db.close();
    }
  });
});
