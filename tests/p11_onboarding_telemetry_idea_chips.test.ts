import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newId } from "@bot-factory/shared";
import { startBotFactoryDaemon, type BotFactoryApp } from "../apps/daemon/src/index";
import { MAIN_MANAGER_TOOL_DEFS } from "../apps/daemon/src/orchestration/agentTools";
import { runDynamicIdeaBrainstorm } from "../apps/daemon/src/orchestration/ideaPipeline";
import {
  extractQuotaFromHeaders,
  globalProviderQuotaStore,
} from "../apps/daemon/src/runtimes/quotaTelemetry";
import {
  computeRecommendedConcurrency,
  probeMachineProfile,
} from "../apps/daemon/src/system/machineProfile";
import { describeSmartToken, extractSmartTokens } from "../apps/web/src/components/smartTokens";

setDefaultTimeout(30_000);

const tempDirs: string[] = [];
const apps: BotFactoryApp[] = [];

function makeTempDir(prefix = "bf-p11-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function waitUntil(predicate: () => boolean, timeoutMs = 10_000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error("waitUntil_timeout");
}

afterEach(() => {
  globalProviderQuotaStore.clear();
  while (apps.length > 0) {
    try {
      apps.pop()?.stop();
    } catch {
      // ignore teardown errors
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

describe("Phase P11 — Onboarding Profile, Honest Quota Telemetry, Dynamic /idea, Smart Chips & Dual-Delivery PM Sync", () => {
  it("probes local harnesses & host hardware into system/profile.json and applies recommended concurrency", async () => {
    process.env.BOT_FACTORY_OFFLINE_MOCK = "1";
    const rootDir = makeTempDir("bf-p11-prof-");
    const app = await startBotFactoryDaemon({ rootDir, port: 0 });
    apps.push(app);

    const lowSpec = computeRecommendedConcurrency(4, 6);
    const highSpec = computeRecommendedConcurrency(16, 64);
    expect(lowSpec.maxConcurrentPeers).toBe(2);
    expect(lowSpec.tier).toBe("compact");
    expect(highSpec.maxConcurrentPeers).toBe(6);
    expect(highSpec.maxSubagentsPerPeer).toBe(3);
    expect(highSpec.tier).toBe("workstation");

    const token = readFileSync(join(rootDir, "system", ".daemon-token"), "utf8").trim();
    const cfgRes = await fetch(`http://127.0.0.1:${app.port}/api/config`, {
      headers: { "x-bf-token": token },
    });
    const cfgData = (await cfgRes.json()) as { config: import("@bot-factory/shared").HubConfig };

    const probed = probeMachineProfile({
      rootDir,
      config: cfgData.config,
      whichFn: (cmd) => (cmd === "claude" || cmd === "git" ? `/usr/bin/${cmd}` : null),
      forceRefresh: true,
    });
    expect(existsSync(join(rootDir, "system", "profile.json"))).toBe(true);
    expect(probed.harnesses.find((h) => h.id === "claude")?.installed).toBe(true);
    expect(probed.harnesses.find((h) => h.id === "codex")?.installed).toBe(false);

    // Unauthenticated API request must fail closed with 401
    const unauth = await fetch(`http://127.0.0.1:${app.port}/api/system/profile`);
    expect(unauth.status).toBe(401);

    const authed = await fetch(`http://127.0.0.1:${app.port}/api/system/profile`, {
      headers: { "x-bf-token": token },
    });
    expect(authed.status).toBe(200);
    const body = (await authed.json()) as { profile: { schemaVersion: number; harnesses: unknown[] } };
    expect(body.profile.schemaVersion).toBe(1);
    expect(body.profile.harnesses.length).toBeGreaterThanOrEqual(8);

    // Apply recommended concurrency via RPC
    const applied = app.engine.executeCommand({
      commandId: newId("cmd"),
      type: "system.profile.apply_recommended",
    }) as { applied: { maxConcurrentPeers: number; maxSubagentsPerPeer: number } };
    const afterCfgRes = await fetch(`http://127.0.0.1:${app.port}/api/config`, {
      headers: { "x-bf-token": token },
    });
    const afterCfg = (await afterCfgRes.json()) as { config: import("@bot-factory/shared").HubConfig };
    expect(afterCfg.config.guardrails.maxConcurrentBotsPerProject).toBe(applied.applied.maxConcurrentPeers);
    expect(afterCfg.config.guardrails.maxSubagentsPerBot).toBe(applied.applied.maxSubagentsPerPeer);
  });

  it("captures real OpenAI & Anthropic rate-limit headers and honestly reports unexposed providers", async () => {
    const openaiHeaders = new Headers({
      "x-ratelimit-limit-requests": "100",
      "x-ratelimit-remaining-requests": "75",
      "x-ratelimit-limit-tokens": "200000",
      "x-ratelimit-remaining-tokens": "150000",
      "x-ratelimit-reset-requests": "12s",
    });
    const oai = extractQuotaFromHeaders("openai", openaiHeaders, 1000);
    expect(oai.exposed).toBe(true);
    expect(oai.requestsPercentRemaining).toBe(75);
    expect(oai.tokensPercentRemaining).toBe(75);
    expect(oai.statusLabel).toBe("Live header telemetry");

    const anthropicHeaders = new Headers({
      "anthropic-ratelimit-requests-limit": "50",
      "anthropic-ratelimit-requests-remaining": "40",
      "anthropic-ratelimit-tokens-limit": "100000",
      "anthropic-ratelimit-tokens-remaining": "90000",
    });
    const anth = extractQuotaFromHeaders("anthropic", anthropicHeaders, 2000);
    expect(anth.exposed).toBe(true);
    expect(anth.requestsPercentRemaining).toBe(80);
    expect(anth.tokensPercentRemaining).toBe(90);

    const silentHeaders = new Headers({ "content-type": "application/json" });
    const silent = extractQuotaFromHeaders("local-ollama", silentHeaders, 3000);
    expect(silent.exposed).toBe(false);
    expect(silent.requestsPercentRemaining).toBeNull();
    expect(silent.tokensPercentRemaining).toBeNull();
    expect(silent.statusLabel).toBe("Quota not exposed by provider");

    process.env.BOT_FACTORY_OFFLINE_MOCK = "1";
    const rootDir = makeTempDir("bf-p11-quota-");
    const app = await startBotFactoryDaemon({ rootDir, port: 0 });
    apps.push(app);
    globalProviderQuotaStore.recordHeaders("openai", openaiHeaders);

    const token = readFileSync(join(rootDir, "system", ".daemon-token"), "utf8").trim();
    const res = await fetch(`http://127.0.0.1:${app.port}/api/system/quotas`, {
      headers: { "x-bf-token": token },
    });
    expect(res.status).toBe(200);
    const data = (await res.json()) as { quotas: Array<{ provider: string; exposed: boolean; statusLabel: string }> };
    expect(data.quotas.find((q) => q.provider === "openai")?.exposed).toBe(true);
    const unexposed = data.quotas.find((q) => q.provider !== "openai");
    expect(unexposed?.exposed).toBe(false);
    expect(unexposed?.statusLabel).toBe("Quota not exposed by provider");
  });

  it("adapts dynamic /idea 3-bot specialists to prompt domains, saves Plan draft, and lexes smart tokens", async () => {
    const uiSec = runDynamicIdeaBrainstorm({
      prompt: "Build a dark-glass finance dashboard with strict auth and real-time charts",
    });
    const gameAi = runDynamicIdeaBrainstorm({
      prompt: "Create a 3D Roblox world with autonomous AI agents and a Rust desktop controller",
    });

    expect(uiSec.specialists).toHaveLength(3);
    expect(gameAi.specialists).toHaveLength(3);
    expect(uiSec.specialists.map((s) => s.handle)).toContain("@terra-ui");
    expect(uiSec.specialists.map((s) => s.handle)).toContain("@meteor-sec");
    expect(gameAi.specialists.map((s) => s.handle)).toContain("@terra-3d");
    expect(gameAi.specialists.map((s) => s.handle)).toContain("@chronos-ai");
    expect(gameAi.specialists.map((s) => s.handle)).toContain("@ares-sys");
    expect(uiSec.options).toHaveLength(3);

    // Smart interactive token lexer
    const tokens = extractSmartTokens(
      "Run /idea with @terra-ui and $design-sprint honoring DEC-014 (ignore user@example.com and /unknown-cmd)",
    );
    expect(tokens.map((t) => `${t.kind}:${t.value}`)).toEqual([
      "command:/idea",
      "mention:terra-ui",
      "skill:design-sprint",
      "decision:DEC-014",
    ]);
    for (const tok of tokens) {
      expect(describeSmartToken(tok).length).toBeGreaterThan(8);
    }

    // Main Agent tool registration + daemon RPC persistence
    expect(MAIN_MANAGER_TOOL_DEFS.some((t) => t.name === "bf_idea_brainstorm")).toBe(true);

    process.env.BOT_FACTORY_OFFLINE_MOCK = "1";
    const rootDir = makeTempDir("bf-p11-idea-");
    const app = await startBotFactoryDaemon({ rootDir, port: 0 });
    apps.push(app);

    const createdProj = app.engine.executeCommand({
      commandId: newId("cmd"),
      type: "project.create",
      name: "Idea Studio",
      seedDemoArtifacts: false,
    }) as { project: { id: string; repoPath: string } };

    const res = app.engine.executeCommand({
      commandId: newId("cmd"),
      type: "idea.brainstorm",
      projectId: createdProj.project.id,
      prompt: "Design a glassmorphic AI code review assistant with security audits",
    }) as { brainstorm: { savedDraftPath: string | null } };

    expect(res.brainstorm.savedDraftPath).not.toBeNull();
    expect(existsSync(join(createdProj.project.repoPath, res.brainstorm.savedDraftPath ?? ""))).toBe(true);
  });

  it("enforces Dual-Delivery PM Sync so direct worker DMs and worker replies both mirror into PM context", async () => {
    process.env.BOT_FACTORY_OFFLINE_MOCK = "1";
    const rootDir = makeTempDir("bf-p11-dm-");
    const app = await startBotFactoryDaemon({ rootDir, port: 0 });
    apps.push(app);

    const createdProj = app.engine.executeCommand({
      commandId: newId("cmd"),
      type: "project.create",
      name: "Dual Delivery Repo",
      seedDemoArtifacts: false,
    }) as { project: { id: string } };
    const projectId = createdProj.project.id;

    // project.create provisions the project's Team Lead PM automatically; spawn a peer worker alongside it
    const pmAgent = app.db.listAgents(projectId).find((a) => a.scope === "project");
    expect(pmAgent).toBeDefined();
    if (!pmAgent) throw new Error("missing_project_pm");

    const workerSpawn = app.engine.executeCommand({
      commandId: newId("cmd"),
      type: "bot.spawn",
      projectId,
      name: "Ares-Worker",
      scope: "peer",
    }) as { agent: { id: string } };

    const dmRes = app.engine.executeCommand({
      commandId: newId("cmd"),
      type: "bot.message",
      projectId,
      agentId: workerSpawn.agent.id,
      message: "Please switch the card border radius to 20px right away.",
    }) as { pmSyncedAgentId: string | null };

    expect(dmRes.pmSyncedAgentId).toBe(pmAgent.id);

    // Wait for offline mock worker turn to complete and mirror reply into PM timeline
    await waitUntil(() => {
      const pmTimeline = app.db.listAgentTimeline(pmAgent.id, 50);
      const hasPromptMirror = pmTimeline.some((m) =>
        m.content.includes("[Dual-Delivery DM to Ares-Worker]: Please switch the card border radius to 20px"),
      );
      const hasReplyMirror = pmTimeline.some((m) =>
        m.content.includes("[Dual-Delivery DM Reply from Ares-Worker]:"),
      );
      return hasPromptMirror && hasReplyMirror;
    }, 10_000);

    const pmTimeline = app.db.listAgentTimeline(pmAgent.id, 50);
    expect(pmTimeline.some((m) => m.title === "Dual-Delivery DM -> Ares-Worker")).toBe(true);
    expect(pmTimeline.some((m) => m.title === "Dual-Delivery DM Reply from Ares-Worker")).toBe(true);
  });
});
