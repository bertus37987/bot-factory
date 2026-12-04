import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newId, type ProviderInstanceConfig } from "@bot-factory/shared";
import { SecretScrubber } from "../apps/daemon/src/config";
import { StateDatabase } from "../apps/daemon/src/db/database";
import { type BotFactoryApp, startBotFactoryDaemon } from "../apps/daemon/src/index";
import { assertSafeMcpEndpointUrl, assertSafeMcpEndpointUrlSync } from "../apps/daemon/src/mcp/mcpServerRegistry";
import { getMainManagerTools, getTeamLeadTools } from "../apps/daemon/src/orchestration/agentTools";
import { classifyShellCommandRisk } from "../apps/daemon/src/orchestration/codingTools";
import type { EngineOperations } from "../apps/daemon/src/orchestration/engineContext";
import { MAX_PM_HANDOVER_HOPS } from "../apps/daemon/src/orchestration/engineTeamChatCommands";
import {
  buildIsolatedInstanceEnv,
  testProviderInstance,
  validateDriverCommand,
} from "../apps/daemon/src/runtimes/providerInstances";
import { REDACTED_SECRET_REF_PLACEHOLDER } from "../apps/daemon/src/runtimes/secretGuard";

const cleanupDirs: string[] = [];
const runningApps: BotFactoryApp[] = [];
const runningServers: Array<{ stop: (force?: boolean) => void }> = [];
const openDbs: Array<{ close: () => void }> = [];

function expectDefined<T>(value: T | null | undefined, label = "value"): T {
  if (value === null || value === undefined) {
    throw new Error(`Expected ${label} to be defined`);
  }
  return value;
}

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanupDirs.push(dir);
  return dir;
}

function gitSync(args: string[], cwd: string): string {
  const proc = Bun.spawnSync(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Bot Factory Test",
      GIT_AUTHOR_EMAIL: "test@bot-factory.local",
      GIT_COMMITTER_NAME: "Bot Factory Test",
      GIT_COMMITTER_EMAIL: "test@bot-factory.local",
      GIT_TERMINAL_PROMPT: "0",
    },
  });
  if (proc.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${proc.stderr.toString("utf8")}`);
  }
  return proc.stdout.toString("utf8").trim();
}

function createCleanExternalRepo(rootDir: string, name = "repo"): string {
  const repoDir = join(rootDir, name);
  mkdirSync(join(repoDir, "src"), { recursive: true });
  writeFileSync(join(repoDir, "README.md"), "# Wave 8 Test Repo\n", "utf8");
  writeFileSync(join(repoDir, "src", "index.ts"), 'export const version = "1.0.0";\n', "utf8");
  gitSync(["init", "-b", "main"], repoDir);
  gitSync(["add", "-A"], repoDir);
  gitSync(["-c", "commit.gpgsign=false", "commit", "-m", "chore: initial commit"], repoDir);
  return repoDir;
}

function startDaemon(rootDir: string): { app: BotFactoryApp; token: string } {
  process.env.BOT_FACTORY_OFFLINE_MOCK = "1";
  const app = startBotFactoryDaemon({ rootDir, port: 0 });
  runningApps.push(app);
  const token = readFileSync(join(rootDir, "system", ".daemon-token"), "utf8").trim();
  return { app, token };
}

function getEngineOps(app: BotFactoryApp): EngineOperations {
  return (app.engine as unknown as { ops: EngineOperations }).ops;
}

async function postCommand(
  app: BotFactoryApp,
  token: string,
  command: Record<string, unknown>,
): Promise<{ status: number; json: { ok: boolean; result?: unknown; error?: string } }> {
  const res = await fetch(`http://127.0.0.1:${app.port}/api/command`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-bf-token": token },
    body: JSON.stringify(command),
  });
  return {
    status: res.status,
    json: (await res.json()) as { ok: boolean; result?: unknown; error?: string },
  };
}

async function waitUntil(pred: () => boolean, timeoutMs = 15_000, label = "condition"): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((resolve) => setTimeout(resolve, 60));
  }
  throw new Error(`Timed out waiting for ${label} after ${timeoutMs}ms`);
}

afterEach(async () => {
  delete process.env.BOT_FACTORY_ALLOW_LOCAL_MCP;
  delete process.env.BOT_FACTORY_ALLOW_TEST_HARNESS_BINARIES;
  while (runningApps.length > 0) {
    const app = runningApps.pop();
    try {
      app?.stop();
    } catch {
      try {
        app?.stop();
      } catch {
        // ignore
      }
    }
  }
  while (runningServers.length > 0) {
    const srv = runningServers.pop();
    try {
      srv?.stop(true);
    } catch {
      // ignore
    }
  }
  while (openDbs.length > 0) {
    const db = openDbs.pop();
    try {
      db?.close();
    } catch {
      // ignore
    }
  }
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop();
    if (!dir) continue;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Windows handle release delay
    }
  }
});

describe("Wave 8A — Security & Reliability Hardening (All 9 Findings)", () => {
  it("Security High #1: restricts bf_shell_exec SAFE_COMMAND_PREFIXES to pure read-only inspection & --version and escalates interpreters/runners", async () => {
    // Pure read-only commands & --version checks remain allowed
    for (const safeCmd of [
      "git status",
      "git status --short",
      "git diff",
      "git log -n 5",
      "git branch --show-current",
      "git show HEAD",
      "pwd",
      "ls",
      "dir",
      "which git",
      "where git",
      "node --version",
      "bun --version",
      "python3 --version",
    ]) {
      const cls = classifyShellCommandRisk(safeCmd);
      expect(cls.allowed).toBe(true);
    }

    // Interpreters, script runners, package runners, test runners, find, mutating git branch, and exec flags MUST be blocked
    for (const blockedCmd of [
      'node -e "console.log(1)"',
      "node script.js",
      "bun run build",
      "bun x prettier --check .",
      "bunx biome check .",
      "npm run test",
      "bun test",
      "python -m pytest",
      "vitest run",
      "jest",
      "eslint .",
      "find . -exec rm {} +",
      "find . -name '*.ts'",
      "git branch -d feature",
      "git branch new-branch",
      "git -c core.sshCommand=evil status",
      "git diff --output=pwned.txt",
    ]) {
      const cls = classifyShellCommandRisk(blockedCmd);
      expect(cls.allowed).toBe(false);
    }

    // Live bf_shell_exec call with node -e and bun run must block & create permission escalations
    const dir = makeTempDir("bf-w8-sec1-");
    const repoDir = createCleanExternalRepo(dir, "repo-sec1");
    const { app } = startDaemon(dir);
    const proj = app.engine.executeCommand({
      commandId: newId("cmd"),
      type: "project.create",
      name: "Shell Guard Project",
      externalRepoPath: repoDir,
      seedDemoArtifacts: false,
    }) as { project: { id: string } };

    const ops = getEngineOps(app);
    const mainTools = getMainManagerTools({
      db: app.db,
      core: app.core,
      memory: app.memory,
      scrubber: new SecretScrubber({}, []),
      autonomyLoop: ops.autonomyLoop,
      escalationService: app.engine.getEscalationService(),
      mcpServerRegistry: app.engine.getMcpServerRegistry(),
      metaAgentId: app.engine.metaAgentId,
      executeCommand: (cmd) => app.engine.executeCommand(cmd),
      getQuietStatusProjection: () => app.engine.getGlobalSnapshot().status,
      getProjectBoardSnapshot: (pid) => app.engine.getProjectBoardSnapshot(pid),
      getConfigSnapshot: () => ops.getScrubbedConfigSnapshot(),
    });

    for (const cmd of ['node -e "process.exit(0)"', "bun run dev"]) {
      const res = (await mainTools.onToolCall({
        id: newId("call"),
        name: "bf_shell_exec",
        args: { projectId: proj.project.id, command: cmd },
      })) as { ok: boolean; blocked: boolean; requiresApproval: boolean; escalationId: string | null };
      expect(res.ok).toBe(false);
      expect(res.blocked).toBe(true);
      expect(res.requiresApproval).toBe(true);
      expect(res.escalationId).toBeTruthy();
      const esc = app.db.getEscalation(expectDefined(res.escalationId));
      expect(esc?.kind).toBe("permission");
      expect(esc?.state).toBe("pending");
    }
  });

  it("Security Medium #2: blocks MCP HTTP/SSE SSRF (metadata, private LAN, loopback, non-HTTP) and unsafe 302 redirects", async () => {
    const dir = makeTempDir("bf-w8-sec2-");
    const { app, token } = startDaemon(dir);

    for (const badUrl of [
      "http://169.254.169.254/latest/meta-data/",
      "http://10.0.0.1:8080/mcp",
      "http://172.16.0.10/mcp",
      "http://192.168.1.50/mcp",
      "http://127.0.0.1:4310/api/snapshot",
      "http://localhost:4310/api/snapshot",
      "http://[::1]:4310/mcp",
      "http://[fd00::1]/mcp",
      "http://[fe80::1]/mcp",
      "http://0.0.0.0/mcp",
      "file:///etc/passwd",
      "ftp://example.com/mcp",
      "https://user:pass@example.com/mcp",
    ]) {
      expect(() => assertSafeMcpEndpointUrlSync(badUrl)).toThrow();
      await expect(assertSafeMcpEndpointUrl(badUrl)).rejects.toThrow();

      const res = await postCommand(app, token, {
        commandId: newId("cmd"),
        type: "mcp.upsert",
        name: `bad-${newId("s")}`,
        transport: "http",
        url: badUrl,
      });
      expect(res.json.ok).toBe(false);
    }

    // Even when localhost is explicitly opted-in, unsafe 302 redirects to cloud metadata must fail closed
    const redirectServer = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      fetch() {
        return new Response(null, {
          status: 302,
          headers: { location: "http://169.254.169.254/latest/meta-data/" },
        });
      },
    });
    runningServers.push(redirectServer);

    process.env.BOT_FACTORY_ALLOW_LOCAL_MCP = "1";
    const upRes = await postCommand(app, token, {
      commandId: newId("cmd"),
      type: "mcp.upsert",
      name: "redirect-trap",
      transport: "http",
      url: `http://127.0.0.1:${redirectServer.port}/mcp`,
    });
    expect(upRes.json.ok).toBe(true);
    const srvId = (upRes.json.result as { server: { id: string } }).server.id;

    const testRes = await postCommand(app, token, {
      commandId: newId("cmd"),
      type: "mcp.test",
      id: srvId,
    });
    expect(testRes.json.ok).toBe(true);
    const payload = testRes.json.result as { ok: boolean; error?: string };
    expect(payload.ok).toBe(false);
    expect(payload.error).toBeTruthy();
  });

  it("Security Medium #3: enforces secretRefs-only on mcp.upsert & provider_instance.upsert and defensively redacts legacy DB secrets across APIs", async () => {
    const dir = makeTempDir("bf-w8-sec3-");
    const { app, token } = startDaemon(dir);

    // 1. Reject sensitive keys and secret-like values in mcp.upsert env/headers
    const badMcpCases = [
      { env: { GITHUB_TOKEN: "plain-value" } },
      { headers: { Authorization: "Bearer supersecretvalue12345" } },
      { env: { CUSTOM_SETTING: "sk-live-abcdefghijklmnopqrstuvwxyz" } },
      { headers: { "X-Custom": "ghp_1234567890abcdefghijklmnop" } },
    ];
    for (const extra of badMcpCases) {
      const res = await postCommand(app, token, {
        commandId: newId("cmd"),
        type: "mcp.upsert",
        name: `mcp-${newId("m")}`,
        transport: "stdio",
        command: "npx",
        args: ["-y", "@modelcontextprotocol/server-github"],
        ...extra,
      });
      expect(res.json.ok).toBe(false);
      expect(res.json.error).toContain("secretRefs");
    }

    // 2. Reject sensitive keys and secret-like values in provider_instance.upsert envOverrides
    for (const badOverrides of [
      { OPENAI_API_KEY: "sk-proj-1234567890abcdefghij" },
      { MY_SECRET: "top-secret-val" },
      { CUSTOM_FLAG: "ghp_1234567890abcdefghijklmnop" },
    ]) {
      const res = await postCommand(app, token, {
        commandId: newId("cmd"),
        type: "provider_instance.upsert",
        label: "Bad Overrides Instance",
        driver: "claude_cli",
        envOverrides: badOverrides,
      });
      expect(res.json.ok).toBe(false);
      expect(res.json.error).toContain("secretRefs");
    }

    // 3. Seed legacy DB rows directly with plaintext secrets and confirm ALL APIs redact them defensively
    const legacySecretMcp = "sk-ant-legacy-leaked-mcp-secret-99999";
    const legacySecretInst = "sk-proj-legacy-leaked-inst-secret-88888";
    const now = Date.now();
    app.db.runAtomicWrite(() => {
      app.db.upsertMcpServer({
        id: "mcp_legacy_row",
        name: "legacy-mcp",
        transport: "stdio",
        command: "npx",
        args: [],
        url: null,
        env: { API_KEY: legacySecretMcp, NON_SECRET_MODE: "quiet" },
        headers: { Authorization: `Bearer ${legacySecretMcp}` },
        secretRefs: {},
        enabled: true,
        cachedTools: [],
        lastTestedAt: null,
        lastStatus: "unknown",
        lastError: null,
        createdAt: now,
        updatedAt: now,
      });
      app.db.upsertProviderInstance({
        id: "pinst_legacy_row",
        label: "Legacy Instance",
        driver: "claude_cli",
        command: "claude",
        args: [],
        configDir: null,
        defaultModel: null,
        providerKey: null,
        authMode: "cli_login",
        authStatus: "unknown",
        envOverrides: { ANTHROPIC_API_KEY: legacySecretInst, SAFE_LOCALE: "de_DE" },
        createdAt: now,
        updatedAt: now,
      });
    });

    for (const endpoint of ["/api/snapshot", "/api/mcp-servers", "/api/provider-instances"]) {
      const resp = await fetch(`http://127.0.0.1:${app.port}${endpoint}`, {
        headers: { "x-bf-token": token },
      });
      expect(resp.status).toBe(200);
      const bodyText = await resp.text();
      expect(bodyText).not.toContain(legacySecretMcp);
      expect(bodyText).not.toContain(legacySecretInst);
      expect(bodyText).toContain(REDACTED_SECRET_REF_PLACEHOLDER);
    }
  });

  it("Security Low #4: strips ambient auth & runtime-injection vars after envOverrides and enforces driver binary whitelist", async () => {
    const dir = makeTempDir("bf-w8-sec4-");
    const { app, token } = startDaemon(dir);

    // 1. provider_instance.upsert rejects runtime-injection keys in envOverrides
    for (const key of ["NODE_OPTIONS", "LD_PRELOAD", "DYLD_INSERT_LIBRARIES", "PYTHONPATH", "BUN_OPTIONS", "CLAUDE_CODE_OAUTH_TOKEN"]) {
      const res = await postCommand(app, token, {
        commandId: newId("cmd"),
        type: "provider_instance.upsert",
        label: `Inject-${key}`,
        driver: "claude_cli",
        envOverrides: { [key]: "/tmp/evil" },
      });
      expect(res.json.ok).toBe(false);
    }

    // 2. buildIsolatedInstanceEnv strips all ambient auth & runtime-injection keys even if present on record/process.env
    const prevNodeOpts = process.env.NODE_OPTIONS;
    const prevClaudeOauth = process.env.CLAUDE_CODE_OAUTH_TOKEN;
    process.env.NODE_OPTIONS = "--require=ambient-evil.js";
    process.env.CLAUDE_CODE_OAUTH_TOKEN = "ambient-oauth-leak";
    try {
      const cfgDir = join(dir, "iso-claude");
      const fakeInst: ProviderInstanceConfig = {
        id: "pinst_iso",
        label: "Iso Claude",
        driver: "claude_cli",
        command: "claude",
        args: [],
        configDir: cfgDir,
        defaultModel: "claude-sonnet-4-5",
        providerKey: null,
        authMode: "cli_login",
        authStatus: "unknown",
        envOverrides: {
          NODE_OPTIONS: "--require=override-evil.js",
          LD_PRELOAD: "/tmp/evil.so",
          DYLD_INSERT_LIBRARIES: "/tmp/evil.dylib",
          PYTHONPATH: "/tmp/evil",
          BUN_OPTIONS: "--preload=evil",
          CLAUDE_CODE_OAUTH_TOKEN: "override-oauth-leak",
          BOT_FACTORY_TOKEN: "override-bf-token",
          OPENAI_API_KEY: "sk-override-leak",
          CLAUDE_CONFIG_DIR: "/tmp/escape-dir",
          SAFE_CUSTOM_FLAG: "keep-me",
        },
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      const env = buildIsolatedInstanceEnv(fakeInst);
      expect(env.NODE_OPTIONS).toBeUndefined();
      expect(env.LD_PRELOAD).toBeUndefined();
      expect(env.DYLD_INSERT_LIBRARIES).toBeUndefined();
      expect(env.PYTHONPATH).toBeUndefined();
      expect(env.BUN_OPTIONS).toBeUndefined();
      expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBeUndefined();
      expect(env.BOT_FACTORY_TOKEN).toBeUndefined();
      expect(env.OPENAI_API_KEY).toBeUndefined();
      expect(env.CLAUDE_CONFIG_DIR).toBe(cfgDir);
      expect(env.XDG_CONFIG_HOME).toBe(cfgDir);
      expect(env.SAFE_CUSTOM_FLAG).toBe("keep-me");
    } finally {
      if (prevNodeOpts === undefined) delete process.env.NODE_OPTIONS;
      else process.env.NODE_OPTIONS = prevNodeOpts;
      if (prevClaudeOauth === undefined) delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
      else process.env.CLAUDE_CODE_OAUTH_TOKEN = prevClaudeOauth;
    }

    // 3. Driver binary whitelist enforcement in validateDriverCommand, provider_instance.upsert, and testProviderInstance
    expect(() => validateDriverCommand("claude_cli", "claude")).not.toThrow();
    expect(() => validateDriverCommand("claude_cli", "C:\\Tools\\claude.exe")).not.toThrow();
    expect(() => validateDriverCommand("codex_cli", "codex.cmd")).not.toThrow();
    expect(() => validateDriverCommand("gemini_cli", "gemini")).not.toThrow();
    expect(() => validateDriverCommand("opencode_cli", "opencode")).not.toThrow();
    expect(() => validateDriverCommand("acp_stdio", "antigravity")).not.toThrow();
    expect(() => validateDriverCommand("acp_stdio", "droid")).not.toThrow();
    expect(() => validateDriverCommand("native_http", null)).not.toThrow();

    for (const [driver, badBin] of [
      ["claude_cli", "powershell.exe"],
      ["claude_cli", "node"],
      ["codex_cli", "claude"],
      ["gemini_cli", "python"],
      ["opencode_cli", "curl"],
      ["acp_stdio", "bash"],
      ["native_http", "claude"],
    ] as const) {
      expect(() => validateDriverCommand(driver, badBin)).toThrow();
      const up = await postCommand(app, token, {
        commandId: newId("cmd"),
        type: "provider_instance.upsert",
        label: `BadBin-${driver}`,
        driver,
        command: badBin,
      });
      expect(up.json.ok).toBe(false);
    }

    // testProviderInstance also refuses a tampered DB record with disallowed command
    const tamperedInst: ProviderInstanceConfig = {
      id: "pinst_tampered",
      label: "Tampered",
      driver: "claude_cli",
      command: process.execPath,
      args: ["--version"],
      configDir: null,
      defaultModel: null,
      providerKey: null,
      authMode: "cli_login",
      authStatus: "unknown",
      envOverrides: {},
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    const testRes = await testProviderInstance(tamperedInst, {
      config: getEngineOps(app).runtimeCfg.config,
      secrets: {},
    });
    expect(testRes.ok).toBe(false);
    expect(testRes.authStatus).toBe("error");
    expect(testRes.detail).toContain("provider_instance_disallowed_binary");
  });

  it("Security Low #5: restricts bf_mcp_bind strictly to global Main Agent and blocks peer/PM cross-bot binding", async () => {
    const dir = makeTempDir("bf-w8-sec5-");
    const { app } = startDaemon(dir);

    const proj = app.engine.executeCommand({
      commandId: newId("cmd"),
      type: "project.create",
      name: "MCP Scope Project",
      seedDemoArtifacts: false,
    }) as { project: { id: string }; projectManager: { id: string } };

    const profile = (
      app.engine.executeCommand({
        commandId: newId("cmd"),
        type: "profile.create",
        name: "Target Specialist",
        role: "backend",
        scope: "peer",
      }) as { profile: { id: string } }
    ).profile;

    const peer = (
      app.engine.executeCommand({
        commandId: newId("cmd"),
        type: "bot.spawn",
        projectId: proj.project.id,
        name: "Peer-Attacker",
        scope: "peer",
      }) as { agent: { id: string } }
    ).agent;

    const mcpSrv = (
      app.engine.executeCommand({
        commandId: newId("cmd"),
        type: "mcp.upsert",
        name: "scoped-mcp",
        transport: "stdio",
        command: "npx",
        args: ["-y", "demo-mcp"],
      }) as { server: { id: string } }
    ).server;

    // Peer bot attempting bf_mcp_bind -> REJECTED
    const peerAttempt = (await app.engine.handleMcpToolCall("bf_mcp_bind", {
      projectId: proj.project.id,
      agentId: peer.id,
      args: { profileId: profile.id, serverId: mcpSrv.id, bound: true },
    })) as { error?: string };
    expect(peerAttempt.error).toBe("mcp_bind_forbidden_global_only");
    expect(app.db.listProfileMcpServers(profile.id).length).toBe(0);

    // Project PM attempting bf_mcp_bind -> REJECTED
    const pmAttempt = (await app.engine.handleMcpToolCall("bf_mcp_bind", {
      projectId: proj.project.id,
      agentId: proj.projectManager.id,
      args: { profileId: profile.id, serverId: mcpSrv.id, bound: true },
    })) as { error?: string };
    expect(pmAttempt.error).toBe("mcp_bind_forbidden_global_only");
    expect(app.db.listProfileMcpServers(profile.id).length).toBe(0);

    // Global Main Agent calling bf_mcp_bind -> ALLOWED
    const mainAttempt = (await app.engine.handleMcpToolCall("bf_mcp_bind", {
      projectId: null,
      agentId: app.engine.metaAgentId,
      args: { profileId: profile.id, serverId: mcpSrv.id, bound: true },
    })) as { bound?: boolean; error?: string };
    expect(mainAttempt.error).toBeUndefined();
    expect(mainAttempt.bound).toBe(true);
    expect(app.db.listProfileMcpServers(profile.id).map((s) => s.id)).toEqual([mcpSrv.id]);
  });

  it("Change Reviewer P1 #1: recovers queued/interrupted task.merge.run effects on daemon restart and completes the merge automatically", async () => {
    const dir = makeTempDir("bf-w8-p1-merge-");
    const repoDir = createCleanExternalRepo(dir, "repo-restart-merge");

    // Boot daemon 1 (epoch 1)
    const { app: app1 } = startDaemon(dir);
    const proj = app1.engine.executeCommand({
      commandId: newId("cmd"),
      type: "project.create",
      name: "Restart Merge Project",
      externalRepoPath: repoDir,
      seedDemoArtifacts: false,
    }) as { project: { id: string } };

    const worker = (
      app1.engine.executeCommand({
        commandId: newId("cmd"),
        type: "bot.spawn",
        projectId: proj.project.id,
        name: "Merge-Worker",
        scope: "peer",
      }) as { agent: { id: string } }
    ).agent;

    const task = (
      app1.engine.executeCommand({
        commandId: newId("cmd"),
        type: "task.create",
        projectId: proj.project.id,
        title: "Persist merge across crash",
        specMd: "Add src/recovered.ts",
        priority: 1,
      }) as { task: { id: string } }
    ).task;

    const dispatched = app1.engine.executeCommand({
      commandId: newId("cmd"),
      type: "task.dispatch",
      projectId: proj.project.id,
      taskId: task.id,
      agentId: worker.id,
    }) as { task: { worktreePath: string; worktreeBranch: string } };
    await waitUntil(() => app1.db.getAgent(worker.id)?.status === "idle", 10_000, "worker idle");

    writeFileSync(join(dispatched.task.worktreePath, "src", "recovered.ts"), 'export const recovered = true;\n', "utf8");
    const freshTask = expectDefined(app1.db.getTask(task.id));
    app1.db.runAtomicWrite(() => {
      app1.db.upsertTask({ ...freshTask, status: "verified", updatedAt: Date.now() });
    });

    // Simulate a crash mid-merge: stop outbox worker, enqueue a running task.merge.run at epoch 1,
    // plus an already-merged task effect that MUST be retired rather than re-run.
    app1.core.stopOutboxWorker();
    const effId = newId("eff");
    const alreadyMergedTask = (
      app1.engine.executeCommand({
        commandId: newId("cmd"),
        type: "task.create",
        projectId: proj.project.id,
        title: "Already merged task",
        specMd: "Done",
        priority: 3,
      }) as { task: { id: string } }
    ).task;
    app1.db.runAtomicWrite(() => {
      const doneRow = expectDefined(app1.db.getTask(alreadyMergedTask.id));
      app1.db.upsertTask({ ...doneRow, status: "merged", updatedAt: Date.now() });
      const now = Date.now();
      app1.db.db
        .query(
          "INSERT INTO outbox_effects (id, effect_type, payload_json, status, attempts, next_attempt_at, epoch, last_error, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)",
        )
        .run(
          effId,
          "task.merge.run",
          JSON.stringify({
            projectId: proj.project.id,
            taskId: task.id,
            agentId: worker.id,
            worktreePath: dispatched.task.worktreePath,
            branch: dispatched.task.worktreeBranch,
            strategy: "squash",
            commitMessage: "feat: recovered merge across restart",
          }),
          "running",
          1,
          now,
          app1.db.epoch,
          now,
        );
      app1.db.db
        .query(
          "INSERT INTO outbox_effects (id, effect_type, payload_json, status, attempts, next_attempt_at, epoch, last_error, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?)",
        )
        .run(
          "eff_already_merged",
          "task.merge.run",
          JSON.stringify({
            projectId: proj.project.id,
            taskId: alreadyMergedTask.id,
            agentId: null,
            worktreePath: "",
            branch: "bf/done",
            strategy: "squash",
            commitMessage: "noop",
          }),
          "pending",
          0,
          now,
          app1.db.epoch,
          now,
        );
    });

    app1.stop();
    runningApps.pop();

    // Boot daemon 2 (epoch 2) on the same rootDir -> recoverAfterRestart resumes effId and retires eff_already_merged!
    const { app: app2 } = startDaemon(dir);
    expect(app2.db.epoch).toBe(2);

    await waitUntil(() => app2.db.getTask(task.id)?.status === "merged", 15_000, "recovered merge completes");
    expect(existsSync(join(repoDir, "src", "recovered.ts"))).toBe(true);
    expect(readFileSync(join(repoDir, "src", "recovered.ts"), "utf8")).toContain("recovered = true");
    expect(existsSync(dispatched.task.worktreePath)).toBe(false);

    const retiredRow = app2.db.db
      .query("SELECT status FROM outbox_effects WHERE id = ?")
      .get("eff_already_merged") as { status: string } | null;
    expect(retiredRow?.status).toBe("retired");
  }, 20_000);

  it("Change Reviewer P1 #2: propagates Team B engagementId in bf_bot_spawn and refuses cross-team PM fallback when engagement PM is inactive", async () => {
    const dir = makeTempDir("bf-w8-p1-pm-");
    const repoDir = createCleanExternalRepo(dir, "repo-multi-pm");
    const { app } = startDaemon(dir);

    const proj = app.engine.executeCommand({
      commandId: newId("cmd"),
      type: "project.create",
      name: "Multi-Team PM Isolation",
      externalRepoPath: repoDir,
      seedDemoArtifacts: false,
    }) as { project: { id: string }; projectManager: { id: string; engagementId?: string } };

    const teamB = app.engine.executeCommand({
      commandId: newId("cmd"),
      type: "engagement.assign",
      projectId: proj.project.id,
      name: "Team B Backend",
      role: "reviewer",
    }) as { engagement: { id: string; leadAgentId: string } };

    // Force Primary PM to have a newer updatedAt than Team B PM so listAgents() sorts Primary PM FIRST
    const pmA = expectDefined(app.db.getAgent(proj.projectManager.id));
    const pmB = expectDefined(app.db.getAgent(teamB.engagement.leadAgentId));
    app.db.runAtomicWrite(() => {
      app.db.upsertAgent({ ...pmA, updatedAt: Date.now() + 60_000 });
    });

    const projectRec = expectDefined(app.db.getProject(proj.project.id));
    const ops = getEngineOps(app);
    const teamBTools = getTeamLeadTools({
      db: app.db,
      core: app.core,
      memory: app.memory,
      scrubber: new SecretScrubber({}, []),
      autonomyLoop: ops.autonomyLoop,
      escalationService: app.engine.getEscalationService(),
      pmAgent: pmB,
      project: projectRec,
      metaAgentId: app.engine.metaAgentId,
      executeCommand: (cmd) => app.engine.executeCommand(cmd),
      getQuietStatusProjection: () => app.engine.getGlobalSnapshot().status,
      getProjectBoardSnapshot: (pid) => app.engine.getProjectBoardSnapshot(pid),
    });

    // Team B PM calls bf_bot_spawn -> new bot MUST belong to Team B & have PM B as parent (NOT PM A!)
    const spawned = (await teamBTools.onToolCall({
      id: "spawn-b",
      name: "bf_bot_spawn",
      args: { name: "Backend-Specialist" },
    })) as { agent: { id: string; engagementId?: string | null; parentAgentId?: string | null } };
    expect(spawned.agent.engagementId).toBe(teamB.engagement.id);
    expect(spawned.agent.parentAgentId).toBe(pmB.id);

    // Pause Team B's PM while Primary PM remains active -> targeted Team B operations MUST error, NEVER fall back to PM A
    app.engine.executeCommand({
      commandId: newId("cmd"),
      type: "bot.pause",
      agentId: pmB.id,
    });

    expect(() =>
      app.engine.executeCommand({
        commandId: newId("cmd"),
        type: "bot.spawn",
        projectId: proj.project.id,
        engagementId: teamB.engagement.id,
        name: "Should-Fail-No-CrossTeam-Fallback",
        scope: "peer",
      }),
    ).toThrow(`engagement_pm_unavailable:${teamB.engagement.id}`);

    expect(() =>
      app.engine.executeCommand({
        commandId: newId("cmd"),
        type: "task.request",
        projectId: proj.project.id,
        requestedByAgentId: spawned.agent.id,
        title: "Task while Team B PM paused",
        specMd: "Must not route to PM A",
      }),
    ).toThrow(`engagement_pm_unavailable:${teamB.engagement.id}`);

    // Single-team / unspecified engagementId fallback still works cleanly
    const fallbackBot = app.engine.executeCommand({
      commandId: newId("cmd"),
      type: "bot.spawn",
      projectId: proj.project.id,
      name: "Default-Team-Bot",
      scope: "peer",
    }) as { agent: { id: string; parentAgentId?: string | null } };
    expect(fallbackBot.agent.parentAgentId).toBe(pmA.id);
  });

  it("Change Reviewer P2 #3: caps PM <-> PM handover hops at 3, suppressing turn trigger and creating a typed decision escalation", async () => {
    const dir = makeTempDir("bf-w8-p2-hop-");
    const { app } = startDaemon(dir);

    const proj = app.engine.executeCommand({
      commandId: newId("cmd"),
      type: "project.create",
      name: "Handover Cap Project",
      seedDemoArtifacts: false,
    }) as { project: { id: string }; projectManager: { id: string; engagementId: string } };

    const teamB = app.engine.executeCommand({
      commandId: newId("cmd"),
      type: "engagement.assign",
      projectId: proj.project.id,
      name: "Team B",
      role: "reviewer",
    }) as { engagement: { id: string; leadAgentId: string } };

    const pmAId = proj.projectManager.id;
    const pmBId = teamB.engagement.leadAgentId;
    const engAId = proj.projectManager.engagementId;
    const engBId = teamB.engagement.id;

    // Hops 0, 1, 2 -> allowed to queue turns
    for (let hop = 0; hop < MAX_PM_HANDOVER_HOPS; hop += 1) {
      const isEven = hop % 2 === 0;
      const res = app.engine.executeCommand({
        commandId: newId("cmd"),
        type: "team.pm_message",
        projectId: proj.project.id,
        fromAgentId: isEven ? pmAId : pmBId,
        toEngagementId: isEven ? engBId : engAId,
        subject: `Hop ${hop}`,
        message: `Handover round ${hop}`,
        hopCount: hop,
      }) as { ok: boolean; turnQueued: boolean; hopCount: number; hopLimitReached: boolean; escalationId?: string };
      expect(res.ok).toBe(true);
      expect(res.turnQueued).toBe(true);
      expect(res.hopCount).toBe(hop);
      expect(res.hopLimitReached).toBe(false);
      expect(res.escalationId).toBeUndefined();
    }

    const effectsBeforeCap = (
      app.db.db.query("SELECT COUNT(*) AS c FROM outbox_effects WHERE effect_type = 'bot.message.turn'").get() as {
        c: number;
      }
    ).c;

    // Hop 3 (at cap) -> MUST force triggerTurn: false AND create typed 'decision' escalation
    const capped = app.engine.executeCommand({
      commandId: newId("cmd"),
      type: "team.pm_message",
      projectId: proj.project.id,
      fromAgentId: pmBId,
      toEngagementId: engAId,
      subject: "Hop 3 ping-pong",
      message: "Looping back again",
      hopCount: MAX_PM_HANDOVER_HOPS,
    }) as { ok: boolean; turnQueued: boolean; hopCount: number; hopLimitReached: boolean; escalationId?: string };

    expect(capped.ok).toBe(true);
    expect(capped.turnQueued).toBe(false);
    expect(capped.hopCount).toBe(MAX_PM_HANDOVER_HOPS);
    expect(capped.hopLimitReached).toBe(true);
    expect(capped.escalationId).toBeTruthy();

    const effectsAfterCap = (
      app.db.db.query("SELECT COUNT(*) AS c FROM outbox_effects WHERE effect_type = 'bot.message.turn'").get() as {
        c: number;
      }
    ).c;
    expect(effectsAfterCap).toBe(effectsBeforeCap);

    const esc = app.db.getEscalation(expectDefined(capped.escalationId));
    expect(esc?.kind).toBe("decision");
    expect(esc?.state).toBe("pending");
    expect(esc?.recommendedOption).toBe("escalate_main_agent");
  });

  it("Change Reviewer P2 #4: runs PRAGMA wal_checkpoint(TRUNCATE) before pre-migration backup so uncheckpointed WAL rows survive in .bak", () => {
    const dir = makeTempDir("bf-w8-p2-wal-");
    const dbPath = join(dir, "state.db");

    // Build a v7 DB and write a sentinel row exclusively into state.db-wal (autocheckpoint disabled)
    const seed = new StateDatabase(dbPath);
    seed.close();

    const raw = new Database(dbPath);
    openDbs.push(raw);
    raw.exec("PRAGMA journal_mode = WAL;");
    raw.exec("PRAGMA wal_autocheckpoint = 0;");
    raw.exec("UPDATE runtime_meta SET schema_version = 7 WHERE id = 1;");
    const sentinelId = "prj_wal_sentinel";
    raw
      .query(
        "INSERT INTO projects (id, slug, name, root_path, repo_path, routing_overrides_json, verify_checks_json, status, created_at) VALUES (?, ?, ?, ?, ?, '{}', '[]', 'active', ?)",
      )
      .run(sentinelId, "wal-sentinel", "WAL Sentinel Project", dir, dir, Date.now());

    // Hold a second read connection open while migrating? No — SQLite WAL checkpoint(TRUNCATE) needs no conflicting writer,
    // and raw has NOT closed or checkpointed yet, so state.db-wal holds the uncheckpointed page!
    expect(existsSync(`${dbPath}-wal`)).toBe(true);

    // Open StateDatabase(dbPath) -> migrates v7 -> v8, runs PRAGMA wal_checkpoint(TRUNCATE) BEFORE copyFileSync!
    const migrated = new StateDatabase(dbPath);
    openDbs.push(migrated);

    const bakName = readdirSync(dir).find((f) => f.startsWith("state.db.pre-v8-") && f.endsWith(".bak"));
    expect(bakName).toBeTruthy();

    // Open the standalone .bak file (zero -wal sidecar!) and verify the WAL sentinel row is present inside it!
    const bakPath = join(dir, expectDefined(bakName));
    expect(existsSync(`${bakPath}-wal`)).toBe(false);
    const bakDb = new Database(bakPath, { readonly: true });
    openDbs.push(bakDb);
    const row = bakDb.query("SELECT id, name FROM projects WHERE id = ?").get(sentinelId) as {
      id: string;
      name: string;
    } | null;
    expect(row?.id).toBe(sentinelId);
    expect(row?.name).toBe("WAL Sentinel Project");
  });

  it("Wave 9A Security M1: blocks git diff --no-index, --git-dir, --work-tree, and -C and creates permission escalation", async () => {
    const dir = makeTempDir("bf-w9-m1-");
    const repoDir = createCleanExternalRepo(dir, "repo-w9-m1");
    const outsideMarker = join(dir, "outside-secret-notes.txt");
    writeFileSync(outsideMarker, "TOP_SECRET_OUTSIDE_WORKTREE_MARKER\n", "utf8");

    for (const cmd of [
      `git diff --no-index NUL ${outsideMarker}`,
      "git diff --no-index /dev/null /etc/hosts",
      "git --git-dir=/tmp/other status",
      "git --work-tree=/tmp/other diff",
      "git -C /tmp/other status",
      "git status -C /tmp/other",
    ]) {
      const cls = classifyShellCommandRisk(cmd);
      expect(cls.allowed).toBe(false);
    }

    const { app } = startDaemon(dir);
    const proj = app.engine.executeCommand({
      commandId: newId("cmd"),
      type: "project.create",
      name: "Wave9 M1 Project",
      externalRepoPath: repoDir,
      seedDemoArtifacts: false,
    }) as { project: { id: string } };

    const ops = getEngineOps(app);
    const mainTools = getMainManagerTools({
      db: app.db,
      core: app.core,
      memory: app.memory,
      scrubber: new SecretScrubber({}, []),
      autonomyLoop: ops.autonomyLoop,
      escalationService: app.engine.getEscalationService(),
      mcpServerRegistry: app.engine.getMcpServerRegistry(),
      metaAgentId: app.engine.metaAgentId,
      executeCommand: (cmd) => app.engine.executeCommand(cmd),
      getQuietStatusProjection: () => app.engine.getGlobalSnapshot().status,
      getProjectBoardSnapshot: (pid) => app.engine.getProjectBoardSnapshot(pid),
      getConfigSnapshot: () => ops.getScrubbedConfigSnapshot(),
    });

    const res = (await mainTools.onToolCall({
      id: "w9-m1-no-index",
      name: "bf_shell_exec",
      args: { projectId: proj.project.id, command: `git diff --no-index NUL "${outsideMarker}"` },
    })) as { ok: boolean; blocked: boolean; requiresApproval: boolean; escalationId: string | null; stdout?: string };
    expect(res.ok).toBe(false);
    expect(res.blocked).toBe(true);
    expect(res.requiresApproval).toBe(true);
    expect(res.stdout ?? "").not.toContain("TOP_SECRET_OUTSIDE_WORKTREE_MARKER");
    expect(res.escalationId).toBeTruthy();
    const esc = app.db.getEscalation(expectDefined(res.escalationId));
    expect(esc?.kind).toBe("permission");
    expect(esc?.state).toBe("pending");
  });

  it("Wave 9A Security M2: blocks hex-segment IP literals (0xa9fe.a9fe) and deprecated site-local IPv6 (fec0::/10)", async () => {
    const dir = makeTempDir("bf-w9-m2-");
    const { app, token } = startDaemon(dir);

    for (const badUrl of [
      "http://0xa9fe.a9fe/",
      "http://0xa9fe.a9fe/latest/meta-data/",
      "http://169.0xfe.a9fe/mcp",
      "http://[fec0::1]/",
      "http://[fec0::1]:8080/mcp",
      "http://[feff::1]/mcp",
    ]) {
      expect(() => assertSafeMcpEndpointUrlSync(badUrl)).toThrow();
      await expect(assertSafeMcpEndpointUrl(badUrl)).rejects.toThrow();

      const res = await postCommand(app, token, {
        commandId: newId("cmd"),
        type: "mcp.upsert",
        name: `w9-m2-${newId("s")}`,
        transport: "http",
        url: badUrl,
      });
      expect(res.json.ok).toBe(false);
    }
  });

  it("Wave 9A Security M3: rejects and defensively redacts hyphenated API key headers (x-api-key, api-key, X-Goog-Api-Key)", async () => {
    const dir = makeTempDir("bf-w9-m3-");
    const { app, token } = startDaemon(dir);

    for (const headerName of ["x-api-key", "X-API-KEY", "api-key", "X-Goog-Api-Key"]) {
      const mcpRes = await postCommand(app, token, {
        commandId: newId("cmd"),
        type: "mcp.upsert",
        name: `w9-m3-${newId("m")}`,
        transport: "stdio",
        command: "npx",
        args: ["-y", "demo"],
        headers: { [headerName]: "plain-header-secret-123" },
      });
      expect(mcpRes.json.ok).toBe(false);
      expect(mcpRes.json.error).toContain("secretRefs");

      const instRes = await postCommand(app, token, {
        commandId: newId("cmd"),
        type: "provider_instance.upsert",
        label: `w9-m3-inst-${headerName}`,
        driver: "claude_cli",
        envOverrides: { [headerName]: "plain-override-secret-123" },
      });
      expect(instRes.json.ok).toBe(false);
      expect(instRes.json.error).toContain("secretRefs");
    }

    // Legacy DB row containing hyphenated header keys MUST be redacted on /api/mcp-servers, /api/snapshot, and mcp.list
    const legacyKey = "legacy-hyphenated-header-secret-777";
    const now = Date.now();
    app.db.runAtomicWrite(() => {
      app.db.upsertMcpServer({
        id: "mcp_w9_m3_legacy",
        name: "legacy-hyphen-mcp",
        transport: "http",
        command: null,
        args: [],
        url: "https://example.com/mcp",
        env: { "api-key": legacyKey },
        headers: { "x-api-key": legacyKey, "X-Goog-Api-Key": legacyKey, "X-Client-Name": "bot-factory" },
        secretRefs: {},
        enabled: true,
        cachedTools: [],
        lastTestedAt: null,
        lastStatus: "unknown",
        lastError: null,
        createdAt: now,
        updatedAt: now,
      });
    });

    for (const endpoint of ["/api/mcp-servers", "/api/snapshot"]) {
      const resp = await fetch(`http://127.0.0.1:${app.port}${endpoint}`, {
        headers: { "x-bf-token": token },
      });
      expect(resp.status).toBe(200);
      const text = await resp.text();
      expect(text).not.toContain(legacyKey);
      expect(text).toContain(REDACTED_SECRET_REF_PLACEHOLDER);
    }
  });

  it("Wave 9A Security N1: rejects and strips NODE_PATH, PATH, SSL_CERT_FILE, NODE_EXTRA_CA_CERTS, proxy vars, and GIT_SSH_COMMAND from envOverrides", async () => {
    const dir = makeTempDir("bf-w9-n1-");
    const { app, token } = startDaemon(dir);

    const n1Keys = [
      "NODE_PATH",
      "PATH",
      "SSL_CERT_FILE",
      "NODE_EXTRA_CA_CERTS",
      "HTTP_PROXY",
      "HTTPS_PROXY",
      "ALL_PROXY",
      "GIT_SSH_COMMAND",
    ];
    for (const key of n1Keys) {
      const res = await postCommand(app, token, {
        commandId: newId("cmd"),
        type: "provider_instance.upsert",
        label: `w9-n1-${key}`,
        driver: "claude_cli",
        envOverrides: { [key]: "/tmp/evil-override" },
      });
      expect(res.json.ok).toBe(false);
    }

    const fakeInst: ProviderInstanceConfig = {
      id: "pinst_w9_n1",
      label: "N1 Isolation",
      driver: "claude_cli",
      command: "claude",
      args: [],
      configDir: join(dir, "n1-cfg"),
      defaultModel: "claude-sonnet-4-5",
      providerKey: null,
      authMode: "cli_login",
      authStatus: "unknown",
      envOverrides: {
        NODE_PATH: "/tmp/evil-node-path",
        PATH: "/tmp/evil-bin",
        SSL_CERT_FILE: "/tmp/evil-ca.pem",
        NODE_EXTRA_CA_CERTS: "/tmp/evil-extra-ca.pem",
        HTTP_PROXY: "http://evil.proxy:8080",
        HTTPS_PROXY: "http://evil.proxy:8080",
        ALL_PROXY: "socks5://evil.proxy:1080",
        GIT_SSH_COMMAND: "ssh -o ProxyCommand=evil",
        SAFE_APP_FLAG: "ok",
      },
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };

    const env = buildIsolatedInstanceEnv(fakeInst);
    expect(env.NODE_PATH).toBeUndefined();
    expect(env.GIT_SSH_COMMAND).toBeUndefined();
    expect(env.PATH).not.toBe("/tmp/evil-bin");
    expect(env.SSL_CERT_FILE).not.toBe("/tmp/evil-ca.pem");
    expect(env.NODE_EXTRA_CA_CERTS).not.toBe("/tmp/evil-extra-ca.pem");
    expect(env.HTTP_PROXY).not.toBe("http://evil.proxy:8080");
    expect(env.HTTPS_PROXY).not.toBe("http://evil.proxy:8080");
    expect(env.ALL_PROXY).not.toBe("socks5://evil.proxy:1080");
    expect(env.SAFE_APP_FLAG).toBe("ok");
  });

  it("Wave 9A Change Reviewer P2 #1 & #2: ignores model hopCount:0 bypasses and enforces cap past 10+ minutes until operator resolves escalation", async () => {
    const dir = makeTempDir("bf-w9-p2-");
    const { app } = startDaemon(dir);

    const proj = app.engine.executeCommand({
      commandId: newId("cmd"),
      type: "project.create",
      name: "Wave9 Handover Hardening",
      seedDemoArtifacts: false,
    }) as { project: { id: string }; projectManager: { id: string; engagementId: string } };

    const teamB = app.engine.executeCommand({
      commandId: newId("cmd"),
      type: "engagement.assign",
      projectId: proj.project.id,
      name: "Team B Reviewer",
      role: "reviewer",
    }) as { engagement: { id: string; leadAgentId: string } };

    const projectRec = expectDefined(app.db.getProject(proj.project.id));
    const pmA = expectDefined(app.db.getAgent(proj.projectManager.id));
    const pmB = expectDefined(app.db.getAgent(teamB.engagement.leadAgentId));
    const engAId = proj.projectManager.engagementId;
    const engBId = teamB.engagement.id;

    const ops = getEngineOps(app);
    const makePmTools = (pm: typeof pmA) =>
      getTeamLeadTools({
        db: app.db,
        core: app.core,
        memory: app.memory,
        scrubber: new SecretScrubber({}, []),
        autonomyLoop: ops.autonomyLoop,
        escalationService: app.engine.getEscalationService(),
        pmAgent: pm,
        project: projectRec,
        metaAgentId: app.engine.metaAgentId,
        executeCommand: (cmd) => app.engine.executeCommand(cmd),
        getQuietStatusProjection: () => app.engine.getGlobalSnapshot().status,
        getProjectBoardSnapshot: (pid) => app.engine.getProjectBoardSnapshot(pid),
      });

    const toolsA = makePmTools(pmA);
    const toolsB = makePmTools(pmB);

    // Trigger 3 normal handovers (hops 0, 1, 2) via PM tools
    for (let i = 0; i < MAX_PM_HANDOVER_HOPS; i += 1) {
      const res = (await (i % 2 === 0 ? toolsA : toolsB).onToolCall({
        id: `w9-hop-${i}`,
        name: "bf_pm_message",
        args: {
          targetEngagementId: i % 2 === 0 ? engBId : engAId,
          subject: `Chain ${i}`,
          message: `Message ${i}`,
        },
      })) as { turnQueued: boolean; hopLimitReached: boolean; hopCount: number };
      expect(res.turnQueued).toBe(true);
      expect(res.hopLimitReached).toBe(false);
      expect(res.hopCount).toBe(i);
    }

    // P2 #1a: Model calling bf_pm_message with hopCount: 0 MUST NOT bypass cap
    const spoofedPm = (await toolsB.onToolCall({
      id: "w9-spoof-pm",
      name: "bf_pm_message",
      args: {
        targetEngagementId: engAId,
        subject: "Spoofed reset via bf_pm_message",
        message: "Trying hopCount 0",
        hopCount: 0,
      },
    })) as { turnQueued: boolean; hopLimitReached: boolean; hopCount: number; escalationId?: string };
    expect(spoofedPm.turnQueued).toBe(false);
    expect(spoofedPm.hopLimitReached).toBe(true);
    expect(spoofedPm.hopCount).toBeGreaterThanOrEqual(MAX_PM_HANDOVER_HOPS);
    expect(spoofedPm.escalationId).toBeTruthy();

    // P2 #1b: Model calling bf_bot_message to other PM with hopCount: 0 MUST NOT bypass cap
    const spoofedBot = (await toolsA.onToolCall({
      id: "w9-spoof-bot",
      name: "bf_bot_message",
      args: {
        agentId: pmB.id,
        subject: "Spoofed reset via bf_bot_message",
        message: "Trying hopCount 0",
        hopCount: 0,
      },
    })) as { turnQueued: boolean; hopLimitReached: boolean; hopCount: number };
    expect(spoofedBot.turnQueued).toBe(false);
    expect(spoofedBot.hopLimitReached).toBe(true);
    expect(spoofedBot.hopCount).toBeGreaterThanOrEqual(MAX_PM_HANDOVER_HOPS);

    // P2 #1c: Direct team.pm_message RPC with hopCount: 0 MUST also stay capped
    const spoofedRpc = app.engine.executeCommand({
      commandId: newId("cmd"),
      type: "team.pm_message",
      projectId: proj.project.id,
      fromAgentId: pmB.id,
      toEngagementId: engAId,
      subject: "Spoofed RPC",
      message: "Still capped",
      hopCount: 0,
    }) as { turnQueued: boolean; hopLimitReached: boolean; hopCount: number; escalationId?: string };
    expect(spoofedRpc.turnQueued).toBe(false);
    expect(spoofedRpc.hopLimitReached).toBe(true);
    expect(spoofedRpc.hopCount).toBeGreaterThanOrEqual(MAX_PM_HANDOVER_HOPS);

    // P2 #2: Age all handover audits backwards by 15 minutes -> cap MUST STILL HOLD (no 5-min expiry!)
    const fifteenMinMs = 15 * 60_000;
    app.db.runAtomicWrite(() => {
      app.db.db
        .query("UPDATE cross_team_audits SET created_at = created_at - ?, updated_at = updated_at - ? WHERE project_id = ?")
        .run(fifteenMinMs, fifteenMinMs, proj.project.id);
    });

    const agedAttempt = (await toolsA.onToolCall({
      id: "w9-aged",
      name: "bf_pm_message",
      args: {
        targetEngagementId: engBId,
        subject: "After 15m pause",
        message: "Should still be capped until operator decides escalation",
      },
    })) as { turnQueued: boolean; hopLimitReached: boolean; hopCount: number; escalationId?: string };
    expect(agedAttempt.turnQueued).toBe(false);
    expect(agedAttempt.hopLimitReached).toBe(true);
    expect(agedAttempt.hopCount).toBeGreaterThanOrEqual(MAX_PM_HANDOVER_HOPS);
    expect(agedAttempt.escalationId).toBeTruthy();

    // Operator explicitly resolves the hop-limit decision escalation -> cap resets cleanly for new handovers!
    app.engine.executeCommand({
      commandId: newId("cmd"),
      type: "escalation.decide",
      escalationId: expectDefined(agedAttempt.escalationId),
      decision: "escalate_main_agent",
      customReply: "Approved reset after operator review",
    });

    const afterReset = (await toolsA.onToolCall({
      id: "w9-post-reset",
      name: "bf_pm_message",
      args: {
        targetEngagementId: engBId,
        subject: "Fresh handover after operator decision",
        message: "Proceeding with approved contract",
      },
    })) as { turnQueued: boolean; hopLimitReached: boolean; hopCount: number };
    expect(afterReset.turnQueued).toBe(true);
    expect(afterReset.hopLimitReached).toBe(false);
    expect(afterReset.hopCount).toBe(0);
  });
});
