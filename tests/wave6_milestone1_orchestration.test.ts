import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type HubConfig, newId } from "@bot-factory/shared";
import { loadHubConfig, SecretScrubber, saveHubConfig } from "../apps/daemon/src/config";
import { type BotFactoryApp, startBotFactoryDaemon } from "../apps/daemon/src/index";
import { handleMcpJsonRpcRequest } from "../apps/daemon/src/mcp/mcpBridge";
import { getMainManagerTools, getTeamLeadTools } from "../apps/daemon/src/orchestration/agentTools";
import { classifyShellCommandRisk } from "../apps/daemon/src/orchestration/codingTools";
import type { EngineOperations } from "../apps/daemon/src/orchestration/engineContext";
import { evaluateAutonomyPermission } from "../apps/daemon/src/runtimes/acpSubprocessRuntime";
import { expectDefined } from "../apps/daemon/src/utils/assertions";

function getEngineOps(app: BotFactoryApp): EngineOperations {
  return (app.engine as unknown as { ops: EngineOperations }).ops;
}

const tempDirs: string[] = [];
const runningApps: BotFactoryApp[] = [];
const activeServers: Array<{ stop: (closeAll?: boolean) => void }> = [];
const savedEnv = new Map<string, string | undefined>();

function rememberEnv(key: string): void {
  if (!savedEnv.has(key)) {
    savedEnv.set(key, process.env[key]);
  }
}

function makeTempDir(prefix = "bf-w6m1-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function startTestDaemon(rootDir: string, configure?: (cfg: HubConfig) => void): { app: BotFactoryApp; token: string } {
  const loaded = loadHubConfig({ rootDir, port: 0 });
  const cfg = structuredClone(loaded.config);
  if (configure) {
    configure(cfg);
    saveHubConfig(loaded.configPath, cfg);
  }
  const app = startBotFactoryDaemon({
    configPath: loaded.configPath,
    rootDir,
    dbPath: loaded.dbPath,
    port: 0,
  });
  runningApps.push(app);
  const reloaded = loadHubConfig({ configPath: loaded.configPath, rootDir });
  return { app, token: reloaded.sessionToken };
}

async function waitUntil(predicate: () => boolean, timeoutMs = 15_000, label = "condition"): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, 40));
  }
  throw new Error(`waitUntil_timeout:${label}`);
}

function gitSync(args: string[], cwd: string): string {
  const proc = Bun.spawnSync(["git", "-c", "core.longpaths=true", ...args], {
    cwd,
    env: {
      ...process.env,
      GIT_TERMINAL_PROMPT: "0",
      GIT_AUTHOR_NAME: "Bot Factory Test",
      GIT_AUTHOR_EMAIL: "test@bot-factory.local",
      GIT_COMMITTER_NAME: "Bot Factory Test",
      GIT_COMMITTER_EMAIL: "test@bot-factory.local",
    },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  if (proc.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${proc.stderr.toString() || proc.stdout.toString()}`);
  }
  return proc.stdout.toString().trim();
}

function createCleanExternalRepo(root: string, name: string): string {
  const repoDir = join(root, name);
  mkdirSync(repoDir, { recursive: true });
  gitSync(["init", "-b", "main"], repoDir);
  writeFileSync(join(repoDir, "README.md"), "# Test Repo\n", "utf8");
  mkdirSync(join(repoDir, "src"), { recursive: true });
  writeFileSync(join(repoDir, "src", "index.ts"), 'export const version = "0.1.0";\n', "utf8");
  gitSync(["add", "-A"], repoDir);
  gitSync(["-c", "commit.gpgsign=false", "commit", "-m", "initial commit"], repoDir);
  return repoDir;
}

beforeAll(() => {
  rememberEnv("BOT_FACTORY_OFFLINE_MOCK");
  process.env.BOT_FACTORY_OFFLINE_MOCK = "1";
});

afterEach(() => {
  while (runningApps.length > 0) {
    const app = runningApps.pop();
    try {
      app?.stop();
    } catch {
      // ignore teardown errors
    }
  }
  while (activeServers.length > 0) {
    const srv = activeServers.pop();
    try {
      srv?.stop(true);
    } catch {
      // ignore
    }
  }
  process.env.BOT_FACTORY_OFFLINE_MOCK = "1";
});

afterAll(() => {
  for (const [k, v] of savedEnv.entries()) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  while (tempDirs.length > 0) {
    const d = tempDirs.pop();
    if (d && existsSync(d)) {
      try {
        rmSync(d, { recursive: true, force: true });
      } catch {
        // ignore Windows handle cleanup delays
      }
    }
  }
});

describe("Wave 6 Milestone 1 — Coding Tools, Peer native_http Parity, Multi-Team PMs, Team Chat, PM↔PM & Merge Queue", () => {
  it("(a) equips Main Agent with full coding tools and escalates destructive shell commands without self-approval", async () => {
    const root = makeTempDir("bf-m1-a-");
    const repoDir = createCleanExternalRepo(root, "repo-a");
    const { app } = startTestDaemon(root);

    const created = app.engine.executeCommand({
      commandId: newId("cmd"),
      type: "project.create",
      name: "Coding App",
      externalRepoPath: repoDir,
      seedDemoArtifacts: false,
    }) as { project: { id: string; repoPath: string } };
    const projectId = created.project.id;

    const mainTools = getMainManagerTools({
      db: app.db,
      core: app.core,
      memory: app.memory,
      scrubber: new SecretScrubber({}, []),
      autonomyLoop: (app.engine as unknown as { autonomyLoop: never }).autonomyLoop,
      escalationService: app.engine.getEscalationService(),
      metaAgentId: app.engine.metaAgentId,
      executeCommand: (cmd) => app.engine.executeCommand(cmd),
      getQuietStatusProjection: () => app.engine.getGlobalSnapshot().status,
      getProjectBoardSnapshot: (pid) => app.engine.getProjectBoardSnapshot(pid),
      getConfigSnapshot: () => getEngineOps(app).getScrubbedConfigSnapshot(),
    });

    const toolNames = new Set(mainTools.tools.map((t) => t.name));
    for (const expected of [
      "bf_file_read",
      "bf_file_write",
      "bf_file_edit",
      "bf_file_search",
      "bf_repo_tree",
      "bf_git_status",
      "bf_git_diff",
      "bf_git_commit",
      "bf_shell_exec",
    ]) {
      expect(toolNames.has(expected)).toBe(true);
    }

    // Write real .ts code file (not limited to .md/.txt/.json/.svg)
    const writeRes = (await mainTools.onToolCall({
      id: "c1",
      name: "bf_file_write",
      args: { projectId, path: "src/math.ts", content: "export function add(a: number, b: number) {\n  return a + b;\n}\n" },
    })) as { ok: boolean; path: string };
    expect(writeRes.ok).toBe(true);
    expect(writeRes.path).toBe("src/math.ts");

    // Edit real .ts file
    const editRes = (await mainTools.onToolCall({
      id: "c2",
      name: "bf_file_edit",
      args: { projectId, path: "src/math.ts", oldText: "return a + b;", newText: "return a + b + 0;" },
    })) as { ok: boolean; replacements: number };
    expect(editRes.ok).toBe(true);
    expect(editRes.replacements).toBe(1);

    // Read & Search
    const readRes = (await mainTools.onToolCall({
      id: "c3",
      name: "bf_file_read",
      args: { projectId, path: "src/math.ts" },
    })) as { ok: boolean; content: string };
    expect(readRes.ok).toBe(true);
    expect(readRes.content).toContain("return a + b + 0;");

    const searchRes = (await mainTools.onToolCall({
      id: "c4",
      name: "bf_file_search",
      args: { projectId, query: "function add" },
    })) as { ok: boolean; matches: Array<{ path: string; line: number }> };
    expect(searchRes.ok).toBe(true);
    expect(searchRes.matches.some((m) => m.path === "src/math.ts")).toBe(true);

    // Path traversal & sensitive file guards
    await expect(
      mainTools.onToolCall({
        id: "c-trav",
        name: "bf_file_write",
        args: { projectId, path: "../../escape.ts", content: "nope" },
      }),
    ).rejects.toThrow("path_traversal_blocked");
    await expect(
      mainTools.onToolCall({
        id: "c-sens",
        name: "bf_file_write",
        args: { projectId, path: ".env", content: "SECRET=1" },
      }),
    ).rejects.toThrow("sensitive_path_blocked");

    // Git status & commit
    const statusBefore = (await mainTools.onToolCall({
      id: "c5",
      name: "bf_git_status",
      args: { projectId },
    })) as { ok: boolean; clean: boolean; entries: Array<{ path: string }> };
    expect(statusBefore.ok).toBe(true);
    expect(statusBefore.clean).toBe(false);
    expect(statusBefore.entries.some((e) => e.path === "src/math.ts")).toBe(true);

    const commitRes = (await mainTools.onToolCall({
      id: "c6",
      name: "bf_git_commit",
      args: { projectId, message: "feat: add math helper" },
    })) as { ok: boolean; commitSha: string };
    expect(commitRes.ok).toBe(true);
    expect(commitRes.commitSha.length).toBeGreaterThanOrEqual(7);

    // Safe allowlisted shell command runs inside project cwd
    const safeShell = (await mainTools.onToolCall({
      id: "c7",
      name: "bf_shell_exec",
      args: { projectId, command: "git status --short" },
    })) as { ok: boolean; exitCode: number };
    expect(safeShell.ok).toBe(true);
    expect(safeShell.exitCode).toBe(0);

    // Destructive shell command is BLOCKED & escalated for human approval (never self-approved)
    expect(classifyShellCommandRisk("rm -rf .").allowed).toBe(false);
    expect(classifyShellCommandRisk("git push --force origin main").allowed).toBe(false);

    const riskyShell = (await mainTools.onToolCall({
      id: "c8",
      name: "bf_shell_exec",
      args: { projectId, command: "rm -rf src" },
    })) as { ok: boolean; blocked: boolean; requiresApproval: boolean; escalationId: string | null; risk: string };
    expect(riskyShell.ok).toBe(false);
    expect(riskyShell.blocked).toBe(true);
    expect(riskyShell.requiresApproval).toBe(true);
    expect(riskyShell.risk).toBe("destructive");
    expect(riskyShell.escalationId).toBeTruthy();
    expect(existsSync(join(repoDir, "src", "math.ts"))).toBe(true);

    const esc = app.db.getEscalation(expectDefined(riskyShell.escalationId));
    expect(esc).toBeTruthy();
    expect(esc?.kind).toBe("permission");
    expect(esc?.state).toBe("pending");
  });

  it("(b) arms Peer Bots with coding tools on native_http and enforces allowed_tools_json uniformly across runtimes", async () => {
    const root = makeTempDir("bf-m1-b-");
    const repoDir = createCleanExternalRepo(root, "repo-b");

    // Local mock OpenAI-compatible server that captures exposed tools and triggers tool calls
    let seenToolNames: string[] = [];
    let callStep = 0;
    let restrictedSeenTools: string[] = [];
    let restrictedStep = 0;
    let mode: "full" | "restricted" = "full";

    const mockServer = Bun.serve({
      port: 0,
      async fetch(req) {
        const body = (await req.json()) as {
          tools?: Array<{ function?: { name?: string } }>;
          messages?: Array<{ role: string; content?: string }>;
        };
        const names = (body.tools ?? []).map((t) => t.function?.name ?? "").filter(Boolean);

        if (mode === "full") {
          if (callStep === 0) {
            seenToolNames = names;
            callStep += 1;
            return Response.json({
              id: "chatcmpl-1",
              object: "chat.completion",
              choices: [
                {
                  index: 0,
                  finish_reason: "tool_calls",
                  message: {
                    role: "assistant",
                    content: null,
                    tool_calls: [
                      {
                        id: "tc_write_1",
                        type: "function",
                        function: {
                          name: "bf_file_write",
                          arguments: JSON.stringify({
                            path: "src/peer_feature.ts",
                            content: "export const peerReady = true;\n",
                          }),
                        },
                      },
                    ],
                  },
                },
              ],
              usage: { prompt_tokens: 100, completion_tokens: 20 },
            });
          }
          callStep += 1;
          return Response.json({
            id: "chatcmpl-2",
            object: "chat.completion",
            choices: [
              {
                index: 0,
                finish_reason: "stop",
                message: { role: "assistant", content: "Created src/peer_feature.ts via native_http coding tool." },
              },
            ],
            usage: { prompt_tokens: 120, completion_tokens: 15 },
          });
        }

        // Restricted mode: attempt calling a disallowed tool (`bf_file_write`) even though it is not in allowedTools
        if (restrictedStep === 0) {
          restrictedSeenTools = names;
          restrictedStep += 1;
          return Response.json({
            id: "chatcmpl-r1",
            object: "chat.completion",
            choices: [
              {
                index: 0,
                finish_reason: "tool_calls",
                message: {
                  role: "assistant",
                  content: null,
                  tool_calls: [
                    {
                      id: "tc_disallowed_1",
                      type: "function",
                      function: {
                        name: "bf_file_write",
                        arguments: JSON.stringify({
                          path: "src/should_not_exist.ts",
                          content: "blocked",
                        }),
                      },
                    },
                  ],
                },
              },
            ],
            usage: { prompt_tokens: 80, completion_tokens: 15 },
          });
        }
        const lastToolMsg = [...(body.messages ?? [])].reverse().find((m) => m.role === "tool");
        restrictedStep += 1;
        return Response.json({
          id: "chatcmpl-r2",
          object: "chat.completion",
          choices: [
            {
              index: 0,
              finish_reason: "stop",
              message: { role: "assistant", content: `Blocked result: ${lastToolMsg?.content ?? ""}` },
            },
          ],
          usage: { prompt_tokens: 90, completion_tokens: 15 },
        });
      },
    });
    activeServers.push(mockServer);

    rememberEnv("MOCK_LOCAL_KEY");
    process.env.MOCK_LOCAL_KEY = "test-local-key";
    process.env.BOT_FACTORY_OFFLINE_MOCK = "0";
    const { app } = startTestDaemon(root, (cfg) => {
      cfg.providers.mock_local = {
        runtime: "native_http",
        protocol: "openai_compatible",
        baseUrl: `http://127.0.0.1:${mockServer.port}/v1`,
        apiKeyEnv: "MOCK_LOCAL_KEY",
        models: {
          "mock-coder": {
            id: "mock-coder",
            capabilities: ["code", "tools"],
            tier: "balanced",
          },
        },
      };
      cfg.routing.defaultsByIntent.coding_parallel = { provider: "mock_local", model: "mock-coder" };
      cfg.routing.defaultsByIntent.project_manager = { provider: "mock_local", model: "mock-coder" };
      cfg.routing.defaultsByIntent.meta_orchestrator = { provider: "mock_local", model: "mock-coder" };
    });

    const created = app.engine.executeCommand({
      commandId: newId("cmd"),
      type: "project.create",
      name: "Peer Parity App",
      externalRepoPath: repoDir,
      seedDemoArtifacts: false,
    }) as { project: { id: string } };

    // 1. Unrestricted Peer Bot on native_http gets coding tools and writes real code file
    const spawnedFull = app.engine.executeCommand({
      commandId: newId("cmd"),
      type: "bot.spawn",
      projectId: created.project.id,
      name: "Full-Coder",
      scope: "peer",
      provider: "mock_local",
      model: "mock-coder",
    }) as { agent: { id: string; worktreePath: string } };

    const turnFull = await getEngineOps(app).runAgentTurn(spawnedFull.agent.id, "Create src/peer_feature.ts", {
      emitTopic: `bot:${spawnedFull.agent.id}:timeline`,
      namespace: "project:peer-parity-app",
      projectId: created.project.id,
    });
    expect(turnFull.ok).toBe(true);
    expect(seenToolNames.length).toBeGreaterThanOrEqual(10);
    expect(seenToolNames).toContain("bf_file_write");
    expect(seenToolNames).toContain("bf_file_edit");
    expect(seenToolNames).toContain("bf_shell_exec");
    expect(existsSync(join(spawnedFull.agent.worktreePath, "src", "peer_feature.ts"))).toBe(true);

    // 2. Restricted Peer Bot with allowed_tools_json = ["bf_file_read", "bf_git_status"]
    mode = "restricted";
    const profRes = app.engine.executeCommand({
      commandId: newId("cmd"),
      type: "profile.create",
      name: "ReadOnly-Peer",
      role: "Code inspector",
      scope: "peer",
      defaultProvider: "mock_local",
      defaultModel: "mock-coder",
      allowedTools: ["bf_file_read", "bf_git_status"],
    }) as { profile: { id: string } };

    const spawnedRestricted = app.engine.executeCommand({
      commandId: newId("cmd"),
      type: "bot.spawn",
      projectId: created.project.id,
      name: "Restricted-Peer",
      scope: "peer",
      profileId: profRes.profile.id,
    }) as { agent: { id: string; worktreePath: string } };

    const turnRestricted = await getEngineOps(app).runAgentTurn(spawnedRestricted.agent.id, "Try writing a file", {
      emitTopic: `bot:${spawnedRestricted.agent.id}:timeline`,
      namespace: "project:peer-parity-app",
      projectId: created.project.id,
    });
    expect(turnRestricted.ok).toBe(true);
    expect(restrictedSeenTools).toEqual(["bf_file_read", "bf_git_status"]);
    expect(turnRestricted.text).toContain("tool_not_allowed_for_bot_profile:bf_file_write");
    expect(existsSync(join(spawnedRestricted.agent.worktreePath, "src", "should_not_exist.ts"))).toBe(false);

    // 3. Universal allowedTools enforcement on MCP Bridge & ACP permission evaluator
    const mcpList = await handleMcpJsonRpcRequest(
      { jsonrpc: "2.0", id: 1, method: "tools/list" },
      async () => ({}),
      { scope: "peer", allowedTools: ["bf_file_read", "bf_git_status"] },
    );
    const listedNames = ((mcpList?.result as { tools?: Array<{ name: string }> } | undefined)?.tools ?? []).map((t) => t.name);
    expect(listedNames).toEqual(["bf_file_read", "bf_git_status"]);

    const mcpBlockedCall = await handleMcpJsonRpcRequest(
      { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "bf_file_write", arguments: {} } },
      async () => ({ ok: true }),
      { scope: "peer", allowedTools: ["bf_file_read", "bf_git_status"] },
    );
    expect(Boolean(mcpBlockedCall?.error) || Boolean((mcpBlockedCall?.result as { isError?: boolean } | undefined)?.isError)).toBe(true);

    const acpDenied = evaluateAutonomyPermission(
      { toolCall: { title: "bf_file_write src/a.ts", kind: "edit", locations: [{ path: "src/a.ts" }] } },
      repoDir,
      "high",
      [],
      true,
      ["bf_file_read", "bf_git_status"],
    );
    expect(acpDenied.decision).toBe("deny");
    expect(acpDenied.reason).toContain("tool_not_allowed_for_bot_profile");
  });

  it("(c, d, e) runs flagship 3-Teams / 11-Bots project with engagementId routing, Team Group Chat, and PM↔PM cross-team handover", async () => {
    const root = makeTempDir("bf-m1-cde-");
    const repoDir = createCleanExternalRepo(root, "repo-flagship");
    const { app, token } = startTestDaemon(root);

    // 1 project created by Main Agent
    const created = app.engine.executeCommand({
      commandId: newId("cmd"),
      type: "project.create",
      name: "Flagship Software Factory",
      externalRepoPath: repoDir,
      seedDemoArtifacts: false,
    }) as { project: { id: string; slug: string } };
    const projectId = created.project.id;

    // Create bot profiles for 3 Teams = 11 Bots total:
    // - UI Team (4 bots): UI-PM + UI-Designer + UI-Frontend + UI-CSS
    // - Backend Team (4 bots): Backend-PM + API-Engineer + DB-Engineer + Auth-Engineer
    // - Research & Testing Team (3 bots): QA-PM + Research-Analyst + E2E-Tester
    const mkProfile = (name: string, role: string, scope: "project" | "peer" | "verifier") =>
      (
        app.engine.executeCommand({
          commandId: newId("cmd"),
          type: "profile.create",
          name,
          role,
          scope,
        }) as { profile: { id: string } }
      ).profile.id;

    const uiPmProf = mkProfile("UI-PM", "UI Team PM", "project");
    const uiDesProf = mkProfile("UI-Designer", "UI Design", "peer");
    const uiFeProf = mkProfile("UI-Frontend", "React Frontend", "peer");
    const uiCssProf = mkProfile("UI-CSS", "CSS Polish", "peer");

    const bePmProf = mkProfile("Backend-PM", "Backend Team PM", "project");
    const beApiProf = mkProfile("Backend-API", "API Engineer", "peer");
    const beDbProf = mkProfile("Backend-DB", "Database Engineer", "peer");
    const beAuthProf = mkProfile("Backend-Auth", "Security & Auth", "peer");

    const qaPmProf = mkProfile("QA-PM", "Research & Testing PM", "project");
    const qaResProf = mkProfile("Research-Analyst", "Researcher", "peer");
    const qaTestProf = mkProfile("E2E-Tester", "QA Verifier", "verifier");

    const mkCrew = (name: string, leadProfileId: string, memberIds: string[]) =>
      (
        app.engine.executeCommand({
          commandId: newId("cmd"),
          type: "crew.create",
          name,
          leadProfileId,
          members: memberIds.map((profileId) => ({ profileId, count: 1 })),
        }) as { crew: { id: string } }
      ).crew.id;

    const uiCrewId = mkCrew("UI Crew", uiPmProf, [uiDesProf, uiFeProf, uiCssProf]);
    const beCrewId = mkCrew("Backend Crew", bePmProf, [beApiProf, beDbProf, beAuthProf]);
    const qaCrewId = mkCrew("Research & Testing Crew", qaPmProf, [qaResProf, qaTestProf]);

    const uiEng = (
      app.engine.executeCommand({
        commandId: newId("cmd"),
        type: "engagement.assign",
        projectId,
        crewId: uiCrewId,
        name: "UI Team",
        role: "parallel",
      }) as { engagement: { id: string; leadAgentId: string }; spawnedAgents: Array<{ id: string; name: string; scope: string }> }
    );

    const beEng = (
      app.engine.executeCommand({
        commandId: newId("cmd"),
        type: "engagement.assign",
        projectId,
        crewId: beCrewId,
        name: "Backend Team",
        role: "parallel",
      }) as { engagement: { id: string; leadAgentId: string }; spawnedAgents: Array<{ id: string; name: string; scope: string }> }
    );

    const qaEng = (
      app.engine.executeCommand({
        commandId: newId("cmd"),
        type: "engagement.assign",
        projectId,
        crewId: qaCrewId,
        name: "Research & Testing Team",
        role: "reviewer",
      }) as { engagement: { id: string; leadAgentId: string }; spawnedAgents: Array<{ id: string; name: string; scope: string }> }
    );

    // Verify 3 Teams = 11 bots total, with 3 distinct PM Bots
    const teamAgents = [
      ...uiEng.spawnedAgents,
      ...beEng.spawnedAgents,
      ...qaEng.spawnedAgents,
    ];
    expect(teamAgents.length).toBe(11);
    expect(new Set([uiEng.engagement.leadAgentId, beEng.engagement.leadAgentId, qaEng.engagement.leadAgentId]).size).toBe(3);

    // (c) Main Agent delegates targeted goals via engagementId to each of the 3 PMs independently
    const mainTools = getMainManagerTools({
      db: app.db,
      core: app.core,
      memory: app.memory,
      scrubber: new SecretScrubber({}, []),
      autonomyLoop: (app.engine as unknown as { autonomyLoop: never }).autonomyLoop,
      escalationService: app.engine.getEscalationService(),
      metaAgentId: app.engine.metaAgentId,
      executeCommand: (cmd) => app.engine.executeCommand(cmd),
      getQuietStatusProjection: () => app.engine.getGlobalSnapshot().status,
      getProjectBoardSnapshot: (pid) => app.engine.getProjectBoardSnapshot(pid),
      getConfigSnapshot: () => getEngineOps(app).getScrubbedConfigSnapshot(),
    });

    const delUi = (await mainTools.onToolCall({
      id: "d1",
      name: "bf_team_delegate",
      args: { projectId, engagementId: uiEng.engagement.id, goal: "Build responsive dashboard cards" },
    })) as { ok: boolean; pmAgentId: string; engagementId: string };
    const delBe = (await mainTools.onToolCall({
      id: "d2",
      name: "bf_team_delegate",
      args: { projectId, engagementId: beEng.engagement.id, goal: "Implement /api/metrics endpoint" },
    })) as { ok: boolean; pmAgentId: string; engagementId: string };
    const delQa = (await mainTools.onToolCall({
      id: "d3",
      name: "bf_team_delegate",
      args: { projectId, engagementId: qaEng.engagement.id, goal: "Write latency & contract test plan" },
    })) as { ok: boolean; pmAgentId: string; engagementId: string };

    expect(delUi.pmAgentId).toBe(uiEng.engagement.leadAgentId);
    expect(delBe.pmAgentId).toBe(beEng.engagement.leadAgentId);
    expect(delQa.pmAgentId).toBe(qaEng.engagement.leadAgentId);

    // bf_team_status honors engagementId
    const beStatus = (await mainTools.onToolCall({
      id: "st1",
      name: "bf_team_status",
      args: { projectId, engagementId: beEng.engagement.id },
    })) as { teams: Array<{ pm: { id: string }; peers: Array<{ id: string }> }> };
    expect(beStatus.teams[0]?.pm.id).toBe(beEng.engagement.leadAgentId);
    expect(beStatus.teams[0]?.peers.length).toBe(3);

    // steer.submit honors engagementId
    const steerRes = app.engine.executeCommand({
      commandId: newId("cmd"),
      type: "steer.submit",
      projectId,
      engagementId: qaEng.engagement.id,
      message: "Prioritize p95 latency checks",
    }) as { pmAgentId: string };
    expect(steerRes.pmAgentId).toBe(qaEng.engagement.leadAgentId);

    // Wait for delegated PM turns to settle before team chat checks
    await waitUntil(
      () =>
        app.db.getAgent(uiEng.engagement.leadAgentId)?.status === "idle" &&
        app.db.getAgent(beEng.engagement.leadAgentId)?.status === "idle" &&
        app.db.getAgent(qaEng.engagement.leadAgentId)?.status === "idle",
      15_000,
      "delegated PM turns settle",
    );

    // (d) Team Group Chat:
    // 1) Plain message (no @mention) -> routed directly to UI-PM
    const plainChat = app.engine.executeCommand({
      commandId: newId("cmd"),
      type: "team_chat.send",
      projectId,
      engagementId: uiEng.engagement.id,
      text: "Please align spacing on the sidebar nav.",
    }) as { routedAgentIds: string[]; mentionedAgentIds: string[]; pmAgentId: string; pmNotifiedInContext: boolean };
    expect(plainChat.mentionedAgentIds).toEqual([]);
    expect(plainChat.routedAgentIds).toEqual([uiEng.engagement.leadAgentId]);
    expect(plainChat.pmAgentId).toBe(uiEng.engagement.leadAgentId);

    await waitUntil(
      () =>
        app.db
          .listTeamChatMessages(projectId, uiEng.engagement.id)
          .some((m) => m.senderType === "agent" && m.senderAgentId === uiEng.engagement.leadAgentId),
      10_000,
      "UI-PM replied in team chat",
    );

    // 2) @BotName mention -> routes directly to UI-Frontend AND notifies UI-PM in context
    const uiFrontendBot = expectDefined(uiEng.spawnedAgents.find((a) => a.name === "UI-Frontend"));
    expect(uiFrontendBot).toBeTruthy();

    const mentionChat = app.engine.executeCommand({
      commandId: newId("cmd"),
      type: "team_chat.send",
      projectId,
      engagementId: uiEng.engagement.id,
      text: "@UI-Frontend please check the focus ring contrast on pill buttons.",
    }) as { routedAgentIds: string[]; mentionedAgentIds: string[]; pmAgentId: string; pmNotifiedInContext: boolean };
    expect(mentionChat.mentionedAgentIds).toEqual([uiFrontendBot.id]);
    expect(mentionChat.routedAgentIds).toEqual([uiFrontendBot.id]);
    expect(mentionChat.pmNotifiedInContext).toBe(true);

    // Verify UI-PM received the context notification in its timeline
    const uiPmTimeline = app.engine.getBotTimelineSnapshot(uiEng.engagement.leadAgentId).timeline;
    expect(
      uiPmTimeline.some(
        (m) => m.kind === "status" && m.title?.includes("@UI-Frontend") && m.content.includes("focus ring contrast"),
      ),
    ).toBe(true);

    await waitUntil(
      () =>
        app.db
          .listTeamChatMessages(projectId, uiEng.engagement.id)
          .some((m) => m.senderType === "agent" && m.senderAgentId === uiFrontendBot.id),
      10_000,
      "UI-Frontend replied in team chat",
    );

    // HTTP GET team chat endpoint returns persisted team-scoped messages only
    const httpChatRes = await fetch(
      `http://127.0.0.1:${app.port}/api/projects/${encodeURIComponent(projectId)}/engagements/${encodeURIComponent(uiEng.engagement.id)}/chat`,
      { headers: { "x-bf-token": token } },
    );
    expect(httpChatRes.status).toBe(200);
    const httpChatJson = (await httpChatRes.json()) as { ok: boolean; messages: Array<{ engagementId: string }> };
    expect(httpChatJson.ok).toBe(true);
    expect(httpChatJson.messages.length).toBeGreaterThanOrEqual(4);
    expect(httpChatJson.messages.every((m) => m.engagementId === uiEng.engagement.id)).toBe(true);
    expect(app.db.listTeamChatMessages(projectId, beEng.engagement.id).length).toBe(0);

    // (e) PM ↔ PM direct cross-team handover: UI-PM -> Backend-PM via bf_pm_message
    const uiPmAgent = expectDefined(app.db.getAgent(uiEng.engagement.leadAgentId));
    const project = expectDefined(app.db.getProject(projectId));
    const uiPmTools = getTeamLeadTools({
      db: app.db,
      core: app.core,
      memory: app.memory,
      scrubber: new SecretScrubber({}, []),
      autonomyLoop: (app.engine as unknown as { autonomyLoop: never }).autonomyLoop,
      escalationService: app.engine.getEscalationService(),
      pmAgent: uiPmAgent,
      project,
      metaAgentId: app.engine.metaAgentId,
      executeCommand: (cmd) => app.engine.executeCommand(cmd),
      getQuietStatusProjection: () => app.engine.getGlobalSnapshot().status,
      getProjectBoardSnapshot: (pid) => app.engine.getProjectBoardSnapshot(pid),
    });

    const handoverRes = (await uiPmTools.onToolCall({
      id: "pm1",
      name: "bf_pm_message",
      args: {
        targetEngagementId: beEng.engagement.id,
        subject: "Dashboard Metrics Contract",
        message: "Need GET /api/metrics to return { p50Ms, p95Ms, activeBots }.",
      },
    })) as { ok: boolean; audit: { id: string; verdict: string }; toAgentId: string; toEngagementId: string };

    expect(handoverRes.ok).toBe(true);
    expect(handoverRes.toAgentId).toBe(beEng.engagement.leadAgentId);
    expect(handoverRes.toEngagementId).toBe(beEng.engagement.id);
    expect(handoverRes.audit.verdict).toBe("pm_handover");

    // Logged in cross_team_audits and both PM timelines
    const audits = app.db.listCrossTeamAudits(projectId);
    expect(
      audits.some(
        (a) =>
          a.id === handoverRes.audit.id &&
          a.builderEngagementId === uiEng.engagement.id &&
          a.reviewerEngagementId === beEng.engagement.id &&
          a.verdict === "pm_handover",
      ),
    ).toBe(true);
    expect(
      app.engine
        .getBotTimelineSnapshot(beEng.engagement.leadAgentId)
        .timeline.some((m) => m.kind === "handoff" && m.content.includes("/api/metrics")),
    ).toBe(true);

    // Wait for Backend-PM turn triggered by handover to settle
    await waitUntil(
      () => app.db.getAgent(beEng.engagement.leadAgentId)?.status === "idle",
      10_000,
      "Backend-PM processed PM↔PM handover",
    );
  });

  it("(f) isolates Worktree-per-Task, serializes Merge Queue with Rebase-Retry, escalates real conflict cleanly, and auto-cleans worktrees", async () => {
    const root = makeTempDir("bf-m1-f-");
    const repoDir = createCleanExternalRepo(root, "repo-mq");
    const { app, token } = startTestDaemon(root);

    const created = app.engine.executeCommand({
      commandId: newId("cmd"),
      type: "project.create",
      name: "Merge Queue App",
      externalRepoPath: repoDir,
      seedDemoArtifacts: false,
    }) as { project: { id: string; repoPath: string } };
    const projectId = created.project.id;

    // Spawn 2 peer bots
    const bot1 = (
      app.engine.executeCommand({
        commandId: newId("cmd"),
        type: "bot.spawn",
        projectId,
        name: "Worker-Alpha",
        scope: "peer",
      }) as { agent: { id: string } }
    ).agent;
    const bot2 = (
      app.engine.executeCommand({
        commandId: newId("cmd"),
        type: "bot.spawn",
        projectId,
        name: "Worker-Beta",
        scope: "peer",
      }) as { agent: { id: string } }
    ).agent;

    // Create 2 independent tasks and dispatch them -> each gets its own task worktree
    const t1 = (
      app.engine.executeCommand({
        commandId: newId("cmd"),
        type: "task.create",
        projectId,
        title: "Add alpha module",
        specMd: "Create src/alpha.ts",
        priority: 1,
      }) as { task: { id: string } }
    ).task;
    const t2 = (
      app.engine.executeCommand({
        commandId: newId("cmd"),
        type: "task.create",
        projectId,
        title: "Add beta module",
        specMd: "Create src/beta.ts",
        priority: 1,
      }) as { task: { id: string } }
    ).task;

    const disp1 = app.engine.executeCommand({
      commandId: newId("cmd"),
      type: "task.dispatch",
      projectId,
      taskId: t1.id,
      agentId: bot1.id,
    }) as { task: { id: string; worktreePath: string; worktreeBranch: string } };
    const disp2 = app.engine.executeCommand({
      commandId: newId("cmd"),
      type: "task.dispatch",
      projectId,
      taskId: t2.id,
      agentId: bot2.id,
    }) as { task: { id: string; worktreePath: string; worktreeBranch: string } };

    // Wait for mock turns to settle
    await waitUntil(
      () => app.db.getAgent(bot1.id)?.status === "idle" && app.db.getAgent(bot2.id)?.status === "idle",
      15_000,
      "task turns settle",
    );

    const wt1 = disp1.task.worktreePath;
    const wt2 = disp2.task.worktreePath;
    expect(wt1).toBeTruthy();
    expect(wt2).toBeTruthy();
    expect(wt1).not.toBe(wt2);
    expect(existsSync(wt1)).toBe(true);
    expect(existsSync(wt2)).toBe(true);

    // Write non-conflicting files in each isolated task worktree
    writeFileSync(join(wt1, "src", "alpha.ts"), 'export const alpha = "from-task-1";\n', "utf8");
    writeFileSync(join(wt2, "src", "beta.ts"), 'export const beta = "from-task-2";\n', "utf8");

    // Mark both tasks verified
    for (const tid of [t1.id, t2.id]) {
      const fresh = expectDefined(app.db.getTask(tid));
      app.db.runAtomicWrite(() => {
        app.db.upsertTask({ ...fresh, status: "verified", updatedAt: Date.now() });
      });
    }

    // Enqueue BOTH concurrently into the serialized project Merge Queue
    app.engine.executeCommand({
      commandId: newId("cmd"),
      type: "merge_queue.enqueue",
      projectId,
      taskId: t1.id,
      strategy: "squash",
      commitMessage: "feat: merge alpha",
    });
    app.engine.executeCommand({
      commandId: newId("cmd"),
      type: "merge_queue.enqueue",
      projectId,
      taskId: t2.id,
      strategy: "squash",
      commitMessage: "feat: merge beta",
    });

    await waitUntil(
      () => app.db.getTask(t1.id)?.status === "merged" && app.db.getTask(t2.id)?.status === "merged",
      15_000,
      "both non-conflicting tasks merged sequentially",
    );

    // Both files landed on main, both worktrees auto-cleaned, and the 2nd merge rebased onto the 1st!
    expect(readFileSync(join(repoDir, "src", "alpha.ts"), "utf8")).toContain("from-task-1");
    expect(readFileSync(join(repoDir, "src", "beta.ts"), "utf8")).toContain("from-task-2");
    expect(existsSync(wt1)).toBe(false);
    expect(existsSync(wt2)).toBe(false);

    const mqRes = app.engine.executeCommand({
      commandId: newId("cmd"),
      type: "merge_queue.status",
      projectId,
    }) as { entries: Array<{ taskId: string; status: string; rebased: boolean }> };
    const mergedEntries = mqRes.entries.filter((e) => e.taskId === t1.id || e.taskId === t2.id);
    expect(mergedEntries.length).toBe(2);
    expect(mergedEntries.every((e) => e.status === "merged")).toBe(true);
    expect(mergedEntries.some((e) => e.rebased === true)).toBe(true);

    // Now test TRUE MERGE CONFLICT: task 3 branches from current main, then main edits the same line,
    // and task 3 edits the same line differently -> rebase-retry aborts cleanly, base stays clean, escalation created!
    const t3 = (
      app.engine.executeCommand({
        commandId: newId("cmd"),
        type: "task.create",
        projectId,
        title: "Conflicting alpha edit",
        specMd: "Modify src/alpha.ts",
        priority: 1,
      }) as { task: { id: string } }
    ).task;

    const disp3 = app.engine.executeCommand({
      commandId: newId("cmd"),
      type: "task.dispatch",
      projectId,
      taskId: t3.id,
      agentId: bot1.id,
    }) as { task: { id: string; worktreePath: string; worktreeBranch: string } };
    await waitUntil(() => app.db.getAgent(bot1.id)?.status === "idle", 15_000, "task 3 turn settles");

    // Conflicting edit on base main
    writeFileSync(join(repoDir, "src", "alpha.ts"), 'export const alpha = "main-upstream-change";\n', "utf8");
    gitSync(["add", "src/alpha.ts"], repoDir);
    gitSync(["-c", "commit.gpgsign=false", "commit", "-m", "chore: main upstream edit"], repoDir);

    // Conflicting edit in task 3 worktree
    writeFileSync(join(disp3.task.worktreePath, "src", "alpha.ts"), 'export const alpha = "task-3-conflict";\n', "utf8");
    const freshT3 = expectDefined(app.db.getTask(t3.id));
    app.db.runAtomicWrite(() => {
      app.db.upsertTask({ ...freshT3, status: "verified", updatedAt: Date.now() });
    });

    app.engine.executeCommand({
      commandId: newId("cmd"),
      type: "merge_queue.enqueue",
      projectId,
      taskId: t3.id,
      strategy: "squash",
      commitMessage: "feat: conflicting alpha",
    });

    await waitUntil(
      () => {
        const q = app.engine.getMergeQueue(projectId);
        return q.some((e) => e.taskId === t3.id && e.status === "conflict");
      },
      15_000,
      "task 3 conflict recorded in merge queue",
    );

    const conflictEntry = expectDefined(app.engine.getMergeQueue(projectId).find((e) => e.taskId === t3.id));
    expect(conflictEntry.status).toBe("conflict");
    expect(conflictEntry.conflicts).toContain("src/alpha.ts");
    expect(conflictEntry.escalationId).toBeTruthy();

    // Base repo must be 100% clean and uncorrupted!
    expect(gitSync(["status", "--porcelain"], repoDir)).toBe("");
    expect(readFileSync(join(repoDir, "src", "alpha.ts"), "utf8")).toContain("main-upstream-change");

    // Conflict created a real pending merge_approval escalation
    const conflictEsc = app.db.getEscalation(expectDefined(conflictEntry.escalationId));
    expect(conflictEsc).toBeTruthy();
    expect(conflictEsc?.kind).toBe("pr_merge");
    expect(conflictEsc?.state).toBe("pending");

    // HTTP GET /api/projects/:id/merge-queue returns queue entries
    const httpMq = await fetch(`http://127.0.0.1:${app.port}/api/projects/${encodeURIComponent(projectId)}/merge-queue`, {
      headers: { "x-bf-token": token },
    });
    expect(httpMq.status).toBe(200);
    const httpMqJson = (await httpMq.json()) as { ok: boolean; entries: Array<{ taskId: string }> };
    expect(httpMqJson.ok).toBe(true);
    expect(httpMqJson.entries.length).toBe(3);

    // task.cancel auto-cleans the task's worktree
    app.engine.executeCommand({
      commandId: newId("cmd"),
      type: "task.cancel",
      projectId,
      taskId: t3.id,
      reason: "Superseded by upstream main change",
    });
    await waitUntil(() => !existsSync(disp3.task.worktreePath), 10_000, "cancelled task worktree auto-cleaned");
    expect(app.db.getTask(t3.id)?.worktreePath ?? null).toBeNull();
  }, 20_000);
});
