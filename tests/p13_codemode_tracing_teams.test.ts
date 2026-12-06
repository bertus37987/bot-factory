import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newId, type TeamTemplateRecord } from "@bot-factory/shared";
import { SecretScrubber } from "../apps/daemon/src/config";
import { startBotFactoryDaemon, type BotFactoryApp } from "../apps/daemon/src/index";
import { runCodeModeEval, validateCodeModeSource } from "../apps/daemon/src/mcp/codeModeSandbox";

setDefaultTimeout(30_000);

const tempDirs: string[] = [];
const apps: BotFactoryApp[] = [];

function makeTempDir(prefix = "bf-p13-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (apps.length > 0) {
    try {
      apps.pop()?.stop();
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
      // Windows handle delay
    }
  }
});

describe("Phase P13 — CodeMode via MCP Bridge, Boundary Tracing & Reusable Persistent Bot Teams", () => {
  it("blocks disallowed host APIs, enforces recursion & timeout caps, and composes MCP tools in an isolated subprocess", async () => {
    expect(() => validateCodeModeSource("")).toThrow("codemode_empty_script");
    expect(() => validateCodeModeSource("return process.env;")).toThrow("codemode_disallowed_api:process");
    expect(() => validateCodeModeSource("return Bun.file('/etc/passwd');")).toThrow("codemode_disallowed_api:Bun");
    expect(() => validateCodeModeSource("return fetch('https://evil.example');")).toThrow("codemode_disallowed_api:fetch");
    expect(() => validateCodeModeSource("return require('fs');")).toThrow("codemode_disallowed_api:require");
    expect(() => validateCodeModeSource("return import('node:fs');")).toThrow("codemode_disallowed_api:dynamic_import");
    expect(() => validateCodeModeSource("return Function('return 1')();")).toThrow("codemode_disallowed_api:Function_ctor");

    const scrubber = new SecretScrubber({ TEST_KEY: "super-secret-token-xyz-999" });

    // Multi-step orchestration with secret scrubbing
    const evalRes = await runCodeModeEval({
      code: `
        const list = await tools.call("bf_task_list", {});
        console.log("leaked super-secret-token-xyz-999");
        return { count: list.tasks.length, names: list.tasks.map((t) => t.title) };
      `,
      scrubber,
      callTool: async (name) => {
        if (name === "bf_task_list") return { tasks: [{ title: "Alpha" }, { title: "Beta" }] };
        return { error: "unknown" };
      },
    });
    expect(evalRes.ok).toBe(true);
    expect(evalRes.toolCallsExecuted).toBe(1);
    expect(evalRes.result).toEqual({ count: 2, names: ["Alpha", "Beta"] });
    expect(evalRes.logs[0]).not.toContain("super-secret-token-xyz-999");

    // Recursion blocked cleanly
    const recRes = await runCodeModeEval({
      code: `return await tools.call("bf_codemode_eval", { code: "return 1;" });`,
      scrubber,
      callTool: async () => ({ unexpected: true }),
    });
    expect(recRes.ok).toBe(false);
    expect(recRes.error).toContain("codemode_recursion_blocked");

    // Timeout enforcement kills infinite loop cleanly
    const timeoutRes = await runCodeModeEval({
      code: `while (true) {}`,
      timeoutMs: 350,
      scrubber,
      callTool: async () => ({}),
    });
    expect(timeoutRes.ok).toBe(false);
    expect(timeoutRes.error).toContain("codemode_timeout");
  });

  it("executes bf_codemode_eval through daemon MCP handler and records codemode + mcp boundary traces", async () => {
    process.env.BOT_FACTORY_OFFLINE_MOCK = "1";
    const rootDir = makeTempDir("bf-p13-trace-");
    const app = await startBotFactoryDaemon({ rootDir, port: 0 });
    apps.push(app);
    const token = readFileSync(join(rootDir, "system", ".daemon-token"), "utf8").trim();

    const proj = app.engine.executeCommand({
      commandId: newId("cmd"),
      type: "project.create",
      name: "Trace Studio",
      seedDemoArtifacts: false,
    }) as { project: { id: string } };

    const worker = app.engine.executeCommand({
      commandId: newId("cmd"),
      type: "bot.spawn",
      projectId: proj.project.id,
      name: "Ares-CodeMode",
      scope: "peer",
    }) as { agent: { id: string } };

    app.engine.executeCommand({
      commandId: newId("cmd"),
      type: "task.create",
      projectId: proj.project.id,
      title: "Build tracing API",
      specMd: "Implement boundary span storage",
      priority: 2,
    });

    const mcpRes = (await app.engine.handleMcpToolCall("bf_codemode_eval", {
      projectId: proj.project.id,
      agentId: worker.agent.id,
      args: {
        code: `
          const res = await tools.call("bf_task_list", {});
          const titles = res.tasks.map((t) => t.title);
          return { total: res.tasks.length, hasTracingTask: titles.includes("Build tracing API") };
        `,
      },
    })) as { ok: boolean; result: { total: number; hasTracingTask: boolean } };

    expect(mcpRes.ok).toBe(true);
    expect(mcpRes.result.total).toBeGreaterThanOrEqual(1);
    expect(mcpRes.result.hasTracingTask).toBe(true);

    // Unauthenticated /api/traces fails closed
    const unauth = await fetch(`http://127.0.0.1:${app.port}/api/traces`);
    expect(unauth.status).toBe(401);

    const tracesRes = await fetch(`http://127.0.0.1:${app.port}/api/traces?projectId=${proj.project.id}`, {
      headers: { "x-bf-token": token },
    });
    expect(tracesRes.status).toBe(200);
    const tracesJson = (await tracesRes.json()) as {
      traces: Array<{ boundary: string; action: string; status: string }>;
    };
    expect(tracesJson.traces.some((t) => t.boundary === "codemode" && t.action === "bf_codemode_eval")).toBe(true);
    expect(tracesJson.traces.some((t) => t.boundary === "mcp" && t.action === "bf_task_list")).toBe(true);
  });

  it("saves, lists, instantiates, and deletes Reusable Persistent Bot Teams across projects", async () => {
    process.env.BOT_FACTORY_OFFLINE_MOCK = "1";
    const rootDir = makeTempDir("bf-p13-teams-");
    const app = await startBotFactoryDaemon({ rootDir, port: 0 });
    apps.push(app);
    const token = readFileSync(join(rootDir, "system", ".daemon-token"), "utf8").trim();

    const projA = app.engine.executeCommand({
      commandId: newId("cmd"),
      type: "project.create",
      name: "Origin Project",
      seedDemoArtifacts: false,
    }) as { project: { id: string } };

    const projB = app.engine.executeCommand({
      commandId: newId("cmd"),
      type: "project.create",
      name: "Target Project",
      seedDemoArtifacts: false,
    }) as { project: { id: string } };

    app.engine.executeCommand({
      commandId: newId("cmd"),
      type: "bot.spawn",
      projectId: projA.project.id,
      name: "Ares-Builder",
      scope: "peer",
    });
    app.engine.executeCommand({
      commandId: newId("cmd"),
      type: "bot.spawn",
      projectId: projA.project.id,
      name: "Meteor-Inspector",
      scope: "verifier",
    });

    const saved = app.engine.executeCommand({
      commandId: newId("cmd"),
      type: "team_template.save",
      name: "Verified Full-Stack Duo",
      description: "Builder + cross-family Verifier squad",
      sourceProjectId: projA.project.id,
    }) as { template: TeamTemplateRecord };

    expect(saved.template.members).toHaveLength(2);

    const listRes = await fetch(`http://127.0.0.1:${app.port}/api/team-templates`, {
      headers: { "x-bf-token": token },
    });
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as { templates: TeamTemplateRecord[] };
    expect(listJson.templates.some((t) => t.id === saved.template.id)).toBe(true);

    const inst = app.engine.executeCommand({
      commandId: newId("cmd"),
      type: "team_template.instantiate",
      templateId: saved.template.id,
      projectId: projB.project.id,
      namePrefix: "B",
    }) as { spawned: Array<{ name: string; scope: string }> };

    expect(inst.spawned).toHaveLength(2);
    expect(inst.spawned.map((a) => a.name).sort()).toEqual(["B-Ares-Builder", "B-Meteor-Inspector"]);

    const del = app.engine.executeCommand({
      commandId: newId("cmd"),
      type: "team_template.delete",
      templateId: saved.template.id,
    }) as { deleted: boolean };
    expect(del.deleted).toBe(true);
  });
});
