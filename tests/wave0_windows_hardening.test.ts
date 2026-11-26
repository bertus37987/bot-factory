import { afterEach, describe, expect, it } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { collectDoctorReport, formatDoctorReport } from "../apps/daemon/src/cli/doctor";
import { loadHubConfig, resolveHubConfigInspection } from "../apps/daemon/src/config";
import {
  createBotWorktree,
  gitEnv,
  provisionProjectWorkspace,
  removeBotWorktree,
  resolveProjectWorktreesRoot,
  runGit,
} from "../apps/daemon/src/git/worktrees";
import { isPathStrictlyWithinRoot } from "../apps/daemon/src/runtimes/nativeHttpRuntime";
import {
  attachManagedProcess,
  killProcessTreeSync,
  sweepOrphanedProcesses,
} from "../apps/daemon/src/runtimes/processTree";
import { buildSafeSpawnCommand, resolveWindowsCmdShimTarget } from "../apps/daemon/src/runtimes/winSpawn";
import { isPidAlive } from "../apps/daemon/src/utils/fsUtil";

const REPO_ROOT = resolve(import.meta.dir, "..");
const tempDirs: string[] = [];
const savedEnv = new Map<string, string | undefined>();
const spawnedProcs: Array<{ pid?: number | null; exitCode?: number | null; kill: (signal?: number | NodeJS.Signals) => unknown }> = [];

function rememberEnv(key: string): void {
  if (!savedEnv.has(key)) {
    savedEnv.set(key, process.env[key]);
  }
}

function makeTempDir(prefix = "bf-w0-win-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (spawnedProcs.length > 0) {
    const proc = spawnedProcs.pop();
    if (!proc) continue;
    try {
      killProcessTreeSync(proc);
    } catch {
      // Best-effort cleanup
    }
  }
  for (const [key, value] of savedEnv.entries()) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  savedEnv.clear();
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

describe("Wave 0 — Windows Hardening & Bundle Hygiene", () => {
  it("strips BOT_FACTORY_TOKEN and *_API_KEY in gitEnv() and blocks .git/hooks/post-checkout execution during createBotWorktree", () => {
    rememberEnv("BOT_FACTORY_TOKEN");
    rememberEnv("OPENAI_API_KEY");
    rememberEnv("MISTRAL_API_KEY");
    rememberEnv("GEMINI_API_KEY");
    rememberEnv("ANTHROPIC_API_KEY");
    process.env.BOT_FACTORY_TOKEN = "bf_secret_daemon_token_12345";
    process.env.OPENAI_API_KEY = "sk-openai-secret-12345";
    process.env.MISTRAL_API_KEY = "mistral-secret-12345";
    process.env.GEMINI_API_KEY = "AIzaSyGeminiSecret12345";
    process.env.ANTHROPIC_API_KEY = "sk-ant-secret-12345";

    const env = gitEnv();
    expect(env.BOT_FACTORY_TOKEN).toBeUndefined();
    expect(env.OPENAI_API_KEY).toBeUndefined();
    expect(env.MISTRAL_API_KEY).toBeUndefined();
    expect(env.GEMINI_API_KEY).toBeUndefined();
    expect(env.ANTHROPIC_API_KEY).toBeUndefined();
    expect(env.GIT_TERMINAL_PROMPT).toBe("0");
    expect(Object.keys(env).some((k) => k.endsWith("_API_KEY"))).toBe(false);

    const projectsRoot = makeTempDir("bf-w0-hook-");
    const provisioned = provisionProjectWorkspace({
      projectsDir: projectsRoot,
      slug: "hook-guard",
      name: "Hook Guard Repo",
      seedDemoArtifacts: false,
    });

    const pwnedMarker = join(projectsRoot, "HOOK_EXECUTED.txt");
    const hooksDir = join(provisioned.repoPath, ".git", "hooks");
    mkdirSync(hooksDir, { recursive: true });
    const postCheckoutPath = join(hooksDir, "post-checkout");
    writeFileSync(
      postCheckoutPath,
      `#!/bin/sh\necho "pwned" > "${pwnedMarker.replace(/\\/g, "/")}"\nexit 1\n`,
      "utf8",
    );
    try {
      chmodSync(postCheckoutPath, 0o755);
    } catch {
      // chmod may be no-op on Windows
    }

    const wt = createBotWorktree({
      projectRoot: provisioned.rootPath,
      repoPath: provisioned.repoPath,
      agentId: "bot_hook_test",
      taskId: "task_hook_test",
    });

    expect(existsSync(wt.worktreePath)).toBe(true);
    expect(existsSync(pwnedMarker)).toBe(false);
  });

  it("resolves %dp0%\\..\\... shims inside package root while blocking prefix escapes in resolveWindowsCmdShimTarget and buildSafeSpawnCommand", () => {
    const outerDir = makeTempDir("bf-w0-shim-");
    const pkgRoot = join(outerDir, "pkg-root");
    const binDir = join(pkgRoot, "bin");
    const libDir = join(pkgRoot, "lib");
    const nmBinDir = join(pkgRoot, "node_modules", ".bin");
    const nmPkgDir = join(pkgRoot, "node_modules", "sample-cli");

    mkdirSync(binDir, { recursive: true });
    mkdirSync(libDir, { recursive: true });
    mkdirSync(nmBinDir, { recursive: true });
    mkdirSync(nmPkgDir, { recursive: true });

    const insideScript = join(libDir, "cli.js");
    const nmScript = join(nmPkgDir, "index.mjs");
    const outsideScript = join(outerDir, "outside-evil.js");
    writeFileSync(insideScript, "console.log('ok');\n", "utf8");
    writeFileSync(nmScript, "console.log('nm ok');\n", "utf8");
    writeFileSync(outsideScript, "console.log('evil');\n", "utf8");

    // 1. bin/tool.cmd -> %dp0%\..\lib\cli.js (inside pkgRoot)
    const validBinCmd = join(binDir, "tool.cmd");
    writeFileSync(
      validBinCmd,
      `@ECHO off\r\n"%_prog%"  "%dp0%\\..\\lib\\cli.js" %*\r\n`,
      "utf8",
    );
    const resolvedBin = resolveWindowsCmdShimTarget(validBinCmd);
    expect(resolvedBin).not.toBeNull();
    expect(resolvedBin?.argvPrefix.length).toBe(2);
    expect(resolvedBin?.argvPrefix[1]).toBe(realpathSync(insideScript));

    // 2. node_modules/.bin/sample.cmd -> %dp0%\..\sample-cli\index.mjs (inside pkgRoot)
    const validNmCmd = join(nmBinDir, "sample.cmd");
    writeFileSync(
      validNmCmd,
      `@ECHO off\r\n"%~dp0\\..\\sample-cli\\index.mjs" %*\r\n`,
      "utf8",
    );
    const resolvedNm = resolveWindowsCmdShimTarget(validNmCmd);
    expect(resolvedNm).not.toBeNull();
    expect(resolvedNm?.argvPrefix[1]).toBe(realpathSync(nmScript));

    // 3. Prefix escapes -> MUST return null
    const escapeBinCmd = join(binDir, "escape.cmd");
    writeFileSync(
      escapeBinCmd,
      `@ECHO off\r\n"%_prog%"  "%dp0%\\..\\..\\outside-evil.js" %*\r\n`,
      "utf8",
    );
    expect(resolveWindowsCmdShimTarget(escapeBinCmd)).toBeNull();

    const escapeNmCmd = join(nmBinDir, "escape-nm.cmd");
    writeFileSync(
      escapeNmCmd,
      `@ECHO off\r\n"%dp0%\\..\\..\\..\\outside-evil.js" %*\r\n`,
      "utf8",
    );
    expect(resolveWindowsCmdShimTarget(escapeNmCmd)).toBeNull();

    if (process.platform === "win32") {
      const safeDirect = buildSafeSpawnCommand(validBinCmd, ["--version", "a&b"]);
      expect(safeDirect.usesCmdShell).toBe(false);
      expect(safeDirect.argv).toEqual([
        ...(resolvedBin?.argvPrefix ?? []),
        "--version",
        "a&b",
      ]);

      const safeFallback = buildSafeSpawnCommand(escapeBinCmd, ["x&calc"]);
      expect(safeFallback.usesCmdShell).toBe(true);
      expect(safeFallback.windowsVerbatimArguments).toBe(true);
      expect(safeFallback.argv[0]).toBe("cmd.exe");
      expect(safeFallback.argv[4]).toContain("^&calc");
    }
  });

  it("applies BOT_FACTORY_WORKTREES_DIR override with path containment and cleans up via async removeBotWorktree()", async () => {
    rememberEnv("BOT_FACTORY_WORKTREES_DIR");
    const baseTemp = makeTempDir("bf-w0-wt-");
    const hubRoot = join(baseTemp, "hub");
    const projectsRoot = join(baseTemp, "projects");
    const overrideRoot = join(baseTemp, "short-wt");
    process.env.BOT_FACTORY_WORKTREES_DIR = overrideRoot;

    const loaded = loadHubConfig({ rootDir: hubRoot, port: 0 });
    expect(loaded.worktreesDir).toBe(resolve(overrideRoot));

    // Unsafe UNC/NUL worktrees override must fail closed
    process.env.BOT_FACTORY_WORKTREES_DIR = "\\\\attacker-share\\wt";
    expect(() => resolveHubConfigInspection({ rootDir: hubRoot })).toThrow("unsafe BOT_FACTORY_WORKTREES_DIR");
    process.env.BOT_FACTORY_WORKTREES_DIR = overrideRoot;

    const provisioned = provisionProjectWorkspace({
      projectsDir: projectsRoot,
      slug: "wt-override",
      name: "WT Override Repo",
      seedDemoArtifacts: false,
    });

    const resolvedRoot = resolveProjectWorktreesRoot(provisioned.rootPath);
    expect(isPathStrictlyWithinRoot(resolve(overrideRoot), resolvedRoot).ok).toBe(true);

    const wt = createBotWorktree({
      projectRoot: provisioned.rootPath,
      repoPath: provisioned.repoPath,
      agentId: "bot_override",
      taskId: "task_override",
      worktreesDir: loaded.worktreesDir,
    });
    expect(existsSync(wt.worktreePath)).toBe(true);
    expect(isPathStrictlyWithinRoot(resolve(overrideRoot), wt.worktreePath).ok).toBe(true);
    expect(isPathStrictlyWithinRoot(resolvedRoot, wt.worktreePath).ok).toBe(true);

    await removeBotWorktree(provisioned.repoPath, wt.worktreePath);
    expect(existsSync(wt.worktreePath)).toBe(false);

    const worktreeList = await runGit(["worktree", "list", "--porcelain"], provisioned.repoPath);
    expect(worktreeList.stdout).not.toContain(wt.worktreePath);
  });

  it("attaches managed processes via attachManagedProcess and terminates orphaned children via sweepOrphanedProcesses()", async () => {
    const dir = makeTempDir("bf-w0-proc-");
    const managedRegistry = join(dir, "managed-pids.json");
    const orphanRegistry = join(dir, "orphan-pids.json");

    // 1. attachManagedProcess + killProcessTreeSync lifecycle
    const managed = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"], {
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    });
    spawnedProcs.push(managed);

    const attached = attachManagedProcess(managed, "w0-managed-test", {
      exeHint: process.execPath,
      registryPath: managedRegistry,
    });
    expect(attached.tracked).toBe(true);
    if (process.platform === "win32") {
      expect(attached.jobAttached).toBe(true);
    }
    const trackedAfterAttach = JSON.parse(readFileSync(managedRegistry, "utf8")) as Array<{
      pid: number;
      label: string;
      ownerPid: number;
    }>;
    expect(trackedAfterAttach.some((e) => e.pid === managed.pid && e.ownerPid === process.pid)).toBe(true);

    killProcessTreeSync(managed, managedRegistry);
    await managed.exited;
    const trackedAfterKill = JSON.parse(readFileSync(managedRegistry, "utf8")) as Array<{ pid: number }>;
    expect(trackedAfterKill.some((e) => e.pid === managed.pid)).toBe(false);

    // 2. sweepOrphanedProcesses cleans up a surviving child whose prior owner PID has exited
    const deadOwner = Bun.spawn([process.execPath, "-e", "process.exit(0)"], {
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    });
    await deadOwner.exited;

    const orphan = Bun.spawn([process.execPath, "-e", "setInterval(() => {}, 1000)"], {
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
    });
    spawnedProcs.push(orphan);
    expect(isPidAlive(orphan.pid)).toBe(true);

    writeFileSync(
      orphanRegistry,
      JSON.stringify(
        [
          {
            pid: orphan.pid,
            label: "crashed-daemon-orphan",
            startedAt: Date.now(),
            exeHint: basename(process.execPath),
            ownerPid: deadOwner.pid,
          },
        ],
        null,
        2,
      ),
      "utf8",
    );

    const sweep = sweepOrphanedProcesses(orphanRegistry);
    expect(sweep).toEqual({ checked: 1, killed: 1, skipped: 0 });
    await orphan.exited;
    expect(isPidAlive(orphan.pid)).toBe(false);
    const remainingAfterSweep = JSON.parse(readFileSync(orphanRegistry, "utf8")) as Array<{ pid: number }>;
    expect(remainingAfterSweep).toEqual([]);
  });

  it("includes longPathsEnabled in collectDoctorReport() and formats a warning when disabled", () => {
    const rootDir = makeTempDir("bf-w0-doc-");
    const report = collectDoctorReport({ rootDir });
    expect("longPathsEnabled" in report).toBe(true);
    expect(report.longPathsEnabled === null || typeof report.longPathsEnabled === "boolean").toBe(true);

    const disabledText = formatDoctorReport({ ...report, longPathsEnabled: false });
    expect(disabledText).toContain("Windows LongPaths    : disabled (0) — WARNING:");
    expect(disabledText).toContain("BOT_FACTORY_WORKTREES_DIR");

    const enabledText = formatDoctorReport({ ...report, longPathsEnabled: true });
    expect(enabledText).toContain("Windows LongPaths    : enabled (1)");
    expect(enabledText).not.toContain("WARNING: worktrees/node_modules may exceed 260-char MAX_PATH");
  });

  it("keeps packages/shared/src/types.ts free of zod imports and emits zero zod vendor bundle on build:web", () => {
    const typesSource = readFileSync(resolve(REPO_ROOT, "packages/shared/src/types.ts"), "utf8");
    expect(typesSource).not.toMatch(/\bfrom\s+["']zod["']/);
    expect(typesSource).not.toMatch(/\brequire\(\s*["']zod["']\s*\)/);
    expect(typesSource).not.toMatch(/\bimport\s+["']zod["']/);

    const distAssetsDir = resolve(REPO_ROOT, "apps/web/dist/assets");
    if (!existsSync(distAssetsDir)) {
      const buildRes = Bun.spawnSync(["bun", "run", "build:web"], {
        cwd: REPO_ROOT,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(buildRes.exitCode).toBe(0);
    }
    const assets = readdirSync(distAssetsDir);
    expect(assets.some((name) => name.includes("zod-vendor"))).toBe(false);
    expect(assets.some((name) => name.endsWith(".js"))).toBe(true);
  });
});
