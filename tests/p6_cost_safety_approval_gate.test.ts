import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AgentRecord, CostApprovalRecord, ProjectRecord } from "@bot-factory/shared";
import { HubConfigSchema } from "@bot-factory/shared";
import { loadHubConfig, saveHubConfig, SecretScrubber } from "../apps/daemon/src/config";
import { startBotFactoryDaemon, type BotFactoryApp } from "../apps/daemon/src/index";
import { getMainManagerTools } from "../apps/daemon/src/orchestration/agentTools";

setDefaultTimeout(30_000);

const tempDirs: string[] = [];
const runningApps: BotFactoryApp[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (runningApps.length > 0) {
    runningApps.pop()?.stop();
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

describe("Phase P6 — Cost-Safe Approval Gate for Firing Bots & Model Swapping", () => {
  it("defaults requireApprovalForModelSwap and requireApprovalForBotFire to true in HubConfigSchema", () => {
    const parsed = HubConfigSchema.shape.guardrails.parse({});
    expect(parsed.requireApprovalForModelSwap).toBe(true);
    expect(parsed.requireApprovalForBotFire).toBe(true);
  });

  it("gates agent-initiated model swaps and bot firing behind approval.respond while allowing direct operator commands and blocking agent guardrail tampering", async () => {
    process.env.BOT_FACTORY_OFFLINE_MOCK = "1";
    const rootDir = makeTempDir("bf-p6-gate-");
    const cfg = loadHubConfig({ rootDir });
    cfg.config.providers["tier-expensive"] = {
      runtime: "native_http",
      protocol: "openai_compatible",
      baseUrl: "http://127.0.0.1:19999/v1",
      models: {
        "flagship-ultra": { id: "flagship-ultra", capabilities: ["reasoning"], tier: "flagship" },
      },
    };
    saveHubConfig(cfg.configPath, cfg.config);

    const app = startBotFactoryDaemon({ rootDir, port: 0 });
    runningApps.push(app);

    const { project } = app.engine.executeCommand({
      commandId: "cmd_p6_proj",
      type: "project.create",
      name: "Cost Safety Demo",
      seedDemoArtifacts: false,
    }) as { project: ProjectRecord };

    const { agent: worker } = app.engine.executeCommand({
      commandId: "cmd_p6_spawn",
      type: "bot.spawn",
      projectId: project.id,
      name: "Frontend Worker",
      scope: "peer",
    }) as { agent: AgentRecord };
    const origProvider = worker.provider;
    const origModel = worker.model;

    // 1. Agent-initiated model swap MUST pause behind pending approval without mutating the bot!
    const swapReq = app.engine.executeCommand({
      commandId: "cmd_p6_swap_agent",
      type: "bot.update_model",
      agentId: worker.id,
      provider: "tier-expensive",
      model: "flagship-ultra",
      initiatedBy: "agent",
      requestedByAgentId: app.engine.metaAgentId,
      reason: "Upgrade to flagship tier for complex CSS.",
    }) as { approvalRequired: boolean; status: string; approval: CostApprovalRecord };

    expect(swapReq.approvalRequired).toBe(true);
    expect(swapReq.status).toBe("pending_approval");
    expect(swapReq.approval.kind).toBe("model_swap");
    expect(app.db.getAgent(worker.id)?.model).toBe(origModel);
    expect(app.engine.getQuietStatusProjection().pendingApprovalsCount).toBe(1);

    // Deny leaves bot unchanged!
    const deniedSwap = app.engine.executeCommand({
      commandId: "cmd_p6_deny_swap",
      type: "approval.respond",
      approvalId: swapReq.approval.id,
      decision: "deny",
      note: "Too expensive for CSS work.",
    }) as { approval: CostApprovalRecord; executed: boolean };
    expect(deniedSwap.executed).toBe(false);
    expect(deniedSwap.approval.status).toBe("denied");
    expect(app.db.getAgent(worker.id)?.model).toBe(origModel);
    expect(app.engine.getQuietStatusProjection().pendingApprovalsCount).toBe(0);

    // Double-respond fails closed!
    expect(() =>
      app.engine.executeCommand({
        commandId: "cmd_p6_deny_dup",
        type: "approval.respond",
        approvalId: swapReq.approval.id,
        decision: "approve",
      }),
    ).toThrow(/approval_already_resolved/);

    // Second swap request -> Approve executes atomically!
    const swapReq2 = app.engine.executeCommand({
      commandId: "cmd_p6_swap_agent_2",
      type: "bot.update_model",
      agentId: worker.id,
      provider: "tier-expensive",
      model: "flagship-ultra",
      initiatedBy: "agent",
      requestedByAgentId: app.engine.metaAgentId,
      reason: "Approved tier upgrade.",
    }) as { approval: CostApprovalRecord };

    const approvedSwap = app.engine.executeCommand({
      commandId: "cmd_p6_approve_swap",
      type: "approval.respond",
      approvalId: swapReq2.approval.id,
      decision: "approve",
    }) as { approval: CostApprovalRecord; executed: boolean; agent: AgentRecord };
    expect(approvedSwap.executed).toBe(true);
    expect(approvedSwap.approval.status).toBe("approved");
    expect(app.db.getAgent(worker.id)?.provider).toBe("tier-expensive");
    expect(app.db.getAgent(worker.id)?.model).toBe("flagship-ultra");

    // 2. Agent-initiated bot fire (`bot.stop` with initiatedBy="agent") MUST pause behind approval!
    const fireReq = app.engine.executeCommand({
      commandId: "cmd_p6_fire_agent",
      type: "bot.stop",
      agentId: worker.id,
      initiatedBy: "agent",
      requestedByAgentId: app.engine.metaAgentId,
      reason: "Worker finished its sprint.",
    }) as { approvalRequired: boolean; approval: CostApprovalRecord };
    expect(fireReq.approvalRequired).toBe(true);
    expect(fireReq.approval.kind).toBe("bot_fire");
    expect(app.db.getAgent(worker.id)?.status).not.toBe("stopped");

    // Approve fire -> bot stops!
    const approvedFire = app.engine.executeCommand({
      commandId: "cmd_p6_approve_fire",
      type: "approval.respond",
      approvalId: fireReq.approval.id,
      decision: "approve",
    }) as { approval: CostApprovalRecord; executed: boolean; status: string };
    expect(approvedFire.executed).toBe(true);
    expect(approvedFire.status).toBe("stopped");
    expect(app.db.getAgent(worker.id)?.status).toBe("stopped");

    // 3. Direct operator `bot.update_model` (no initiatedBy="agent") succeeds immediately without self-gating!
    const directRes = app.engine.executeCommand({
      commandId: "cmd_p6_direct_swap",
      type: "bot.update_model",
      agentId: worker.id,
      provider: origProvider,
      model: origModel,
    }) as { agent: AgentRecord };
    expect(directRes.agent.model).toBe(origModel);

    // 4. Security boundary: Main Agent tool `bf_config_update` CANNOT disable cost-safety guardrails!
    const scrubber = new SecretScrubber(cfg.secrets);
    const { onToolCall } = getMainManagerTools({
      db: app.db,
      core: app.core,
      memory: app.memory,
      scrubber,
      metaAgentId: app.engine.metaAgentId,
      autonomyLoop: {} as never,
      executeCommand: (cmd) => app.engine.executeCommand(cmd),
      getQuietStatusProjection: () => app.engine.getQuietStatusProjection(),
      getProjectBoardSnapshot: (pid) => app.engine.getProjectBoardSnapshot(pid),
      getConfigSnapshot: () => ({}),
    });

    await expect(
      onToolCall({
        id: "tc_p6_1",
        name: "bf_config_update",
        args: { patch: { guardrails: { requireApprovalForModelSwap: false } } },
      }),
    ).rejects.toThrow(/cost_safety_guardrail_operator_only/);

    await expect(
      onToolCall({
        id: "tc_p6_2",
        name: "bf_config_update",
        args: { patch: { guardrails: { requireApprovalForBotFire: false } } },
      }),
    ).rejects.toThrow(/cost_safety_guardrail_operator_only/);

    // 5. Operator `config.update` CAN explicitly opt out, after which agent `bf_bot_update_model` executes immediately.
    app.engine.executeCommand({
      commandId: "cmd_p6_optout",
      type: "config.update",
      patchJson: JSON.stringify({ guardrails: { requireApprovalForModelSwap: false } }),
    });
    const immediateAgentSwap = (await onToolCall({
      id: "tc_p6_3",
      name: "bf_bot_update_model",
      args: { agentId: worker.id, provider: "tier-expensive", model: "flagship-ultra", reason: "Opt-out active" },
    })) as { agent?: AgentRecord; approvalRequired?: boolean };
    expect(immediateAgentSwap.approvalRequired).toBeUndefined();
    expect(immediateAgentSwap.agent?.model).toBe("flagship-ultra");
  });
});
