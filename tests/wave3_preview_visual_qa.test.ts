import { Database } from "bun:sqlite";
import { afterAll, afterEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  newId,
  type PreviewVerificationGateResult,
  type ProjectRecord,
  type TaskRecord,
  type VisualQaReport,
} from "@bot-factory/shared";
import { loadHubConfig, SecretScrubber } from "../apps/daemon/src/config";
import { StateDatabase } from "../apps/daemon/src/db/database";
import { type BotFactoryApp, startBotFactoryDaemon } from "../apps/daemon/src/index";
import { IndependentVerifier, type VisualQaEvidence } from "../apps/daemon/src/phase3/verifier";
import { DevServerManager, PreviewService } from "../apps/daemon/src/preview";
import { AcpSubprocessRuntime } from "../apps/daemon/src/runtimes/acpSubprocessRuntime";
import type { NativeHttpRuntime } from "../apps/daemon/src/runtimes/nativeHttpRuntime";
import { ModelRouter } from "../apps/daemon/src/runtimes/router";
import type {
  AgentRuntime,
  NormalizedAgentEvent,
  RuntimeSessionHandle,
  RuntimeSessionSpec,
  TurnInput,
} from "../apps/daemon/src/runtimes/types";
import { expectDefined } from "../apps/daemon/src/utils/assertions";
import { isPidAlive } from "../apps/daemon/src/utils/fsUtil";
import {
  bfPreviewInspectorPlugin,
  injectDataBfSrc,
  verifyNoDataBfSrcInDist,
} from "../packages/preview-inspector/vite";

const REPO_ROOT = resolve(import.meta.dir, "..");
const tempDirs: string[] = [];
const runningApps: BotFactoryApp[] = [];
const openDbs: StateDatabase[] = [];
const activeManagers: DevServerManager[] = [];
const activePreviewServices: PreviewService[] = [];
const savedEnv = new Map<string, string | undefined>();

function rememberEnv(key: string): void {
  if (!savedEnv.has(key)) {
    savedEnv.set(key, process.env[key]);
  }
}

function makeTempDir(prefix = "bf-w3-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeOpenDb(dbPath: string): StateDatabase {
  const db = new StateDatabase(dbPath);
  openDbs.push(db);
  return db;
}

async function isLoopbackPortFree(port: number): Promise<boolean> {
  return await new Promise<boolean>((resolvePort) => {
    const srv = createServer();
    srv.unref();
    srv.once("error", () => resolvePort(false));
    srv.listen(port, "127.0.0.1", () => {
      srv.close(() => resolvePort(true));
    });
  });
}

async function waitUntil(predicate: () => boolean | Promise<boolean>, timeoutMs = 8000, label = "condition"): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 30));
  }
  throw new Error(`waitUntil_timeout:${label}`);
}

function runGitSync(args: string[], cwd: string): void {
  const nullHooks = process.platform === "win32" ? "NUL" : "/dev/null";
  const proc = Bun.spawnSync(
    ["git", "-c", `core.hooksPath=${nullHooks}`, "-c", "core.fsmonitor=false", ...args],
    {
      cwd,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  if (proc.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed (${proc.exitCode}): ${proc.stderr.toString()}`);
  }
}

function cleanupResources(): void {
  for (const [key, val] of savedEnv.entries()) {
    if (val === undefined) delete process.env[key];
    else process.env[key] = val;
  }
  savedEnv.clear();

  while (activePreviewServices.length > 0) {
    activePreviewServices.pop()?.disposeSync();
  }
  while (activeManagers.length > 0) {
    activeManagers.pop()?.disposeSync();
  }
  while (runningApps.length > 0) {
    runningApps.pop()?.stop();
  }
  while (openDbs.length > 0) {
    openDbs.pop()?.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (!dir) continue;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best-effort Windows handle release delay
    }
  }
}

afterEach(() => {
  cleanupResources();
});

afterAll(() => {
  cleanupResources();
});

describe("Wave 3 — Preview Inspector, DevServerManager, Web Annotations, Multi-Image Verifier & What-If Gates", () => {
  it("1. data-bf-src dev injection across JSX/TSX/Vue/Svelte vs clean production apps/web/dist", () => {
    const distDir = join(REPO_ROOT, "apps", "web", "dist");
    if (!existsSync(distDir)) {
      const build = Bun.spawnSync(["bun", "run", "build:web"], {
        cwd: REPO_ROOT,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(build.exitCode).toBe(0);
    }

    const prodCheck = verifyNoDataBfSrcInDist(distDir);
    expect(prodCheck).toEqual({ clean: true, matches: [] });

    // Vite plugin must only apply in dev serve mode
    const plugin = bfPreviewInspectorPlugin({ rootDir: REPO_ROOT });
    expect(plugin.apply).toBe("serve");
    expect(plugin.enforce).toBe("pre");

    const tsxSrc = [
      "import { Fragment } from 'react';",
      "export function Card() {",
      "  return (",
      "    <div className='card'>",
      "      <button type='button'>Save</button>",
      "      <Fragment><span /></Fragment>",
      "    </div>",
      "  );",
      "}",
    ].join("\n");
    const tsxRes = injectDataBfSrc(tsxSrc, join(REPO_ROOT, "src", "Card.tsx"), REPO_ROOT);
    expect(tsxRes.count).toBe(3);
    expect(tsxRes.code).toContain('<div data-bf-src="src/Card.tsx:4:5"');
    expect(tsxRes.code).toContain('<button data-bf-src="src/Card.tsx:5:7"');
    expect(tsxRes.code).toContain('<span data-bf-src="src/Card.tsx:6:17"');
    expect(tsxRes.code).not.toContain("<Fragment data-bf-src");
    expect(tsxRes.map?.version).toBe(3);
    expect(tsxRes.map?.sources).toEqual(["src/Card.tsx"]);

    const jsxSrc = "export const Pill = () => <label className='pill'>OK</label>;";
    const jsxRes = injectDataBfSrc(jsxSrc, join(REPO_ROOT, "src", "Pill.jsx"), REPO_ROOT);
    expect(jsxRes.count).toBe(1);
    expect(jsxRes.code).toContain('<label data-bf-src="src/Pill.jsx:1:27"');

    const vueSrc = [
      "<template>",
      "  <section class='box'><h1>{{ title }}</h1><slot /></section>",
      "</template>",
      "<script setup>const title = '<div>ignored</div>';</script>",
    ].join("\n");
    const vueRes = injectDataBfSrc(vueSrc, join(REPO_ROOT, "src", "Widget.vue"), REPO_ROOT);
    expect(vueRes.count).toBe(2);
    expect(vueRes.code).toContain('<section data-bf-src="src/Widget.vue:2:3"');
    expect(vueRes.code).toContain('<h1 data-bf-src="src/Widget.vue:2:24"');
    expect(vueRes.code).not.toContain("<template data-bf-src");
    expect(vueRes.code).not.toContain("<slot data-bf-src");
    expect(vueRes.code).not.toContain("<div data-bf-src");

    const svelteSrc = [
      "<script>let ready = true;</script>",
      "<div class='panel'>{#if ready}<p>Ready</p>{/if}<svelte:window /><slot /></div>",
    ].join("\n");
    const svelteRes = injectDataBfSrc(svelteSrc, join(REPO_ROOT, "src", "Panel.svelte"), REPO_ROOT);
    expect(svelteRes.count).toBe(2);
    expect(svelteRes.code).toContain('<div data-bf-src="src/Panel.svelte:2:1"');
    expect(svelteRes.code).toContain('<p data-bf-src="src/Panel.svelte:2:31"');
    expect(svelteRes.code).not.toContain("<svelte:window data-bf-src");
    expect(svelteRes.code).not.toContain("<slot data-bf-src");

    // Plugin honors enabled:false and skips node_modules
    const disabledPlugin = bfPreviewInspectorPlugin({ rootDir: REPO_ROOT, enabled: false });
    expect(disabledPlugin.transform(tsxSrc, join(REPO_ROOT, "src", "Card.tsx"))).toBeNull();
    expect(plugin.transform(tsxSrc, join(REPO_ROOT, "node_modules", "pkg", "Card.tsx"))).toBeNull();

    // Dirty dist output detection
    const dirtyDist = makeTempDir("bf-w3-dirty-dist-");
    mkdirSync(join(dirtyDist, "assets"), { recursive: true });
    writeFileSync(
      join(dirtyDist, "assets", "index.js"),
      'const el = { "data-bf-src": "src/Card.tsx:4:5" };\n',
      "utf8",
    );
    const dirtyScan = verifyNoDataBfSrcInDist(dirtyDist);
    expect(dirtyScan.clean).toBe(false);
    expect(dirtyScan.matches).toEqual(["assets/index.js:1"]);
  });

  it("2. DevServerManager lifecycle, incremental cursor-deduped logs, and Win32 process-tree port cleanup", async () => {
    const projectDir = makeTempDir("bf-w3-devsrv-");
    const repoDir = join(projectDir, "repo");
    mkdirSync(repoDir, { recursive: true });

    const manager = new DevServerManager();
    activeManagers.push(manager);

    const project: ProjectRecord = {
      id: newId("prj"),
      slug: "devsrv-test",
      name: "DevServer Test",
      rootPath: projectDir,
      repoPath: repoDir,
      routingOverrides: {},
      status: "active",
      createdAt: Date.now(),
    };

    const port = await manager.allocatePort(project.id, repoDir);
    expect(await isLoopbackPortFree(port)).toBe(true);

    const inlineScript = [
      "const p = Number(process.env.PORT);",
      "Bun.serve({",
      "  hostname: '127.0.0.1',",
      "  port: p,",
      "  fetch(req) {",
      "    const u = new URL(req.url);",
      "    const tag = u.searchParams.get('tag');",
      "    if (tag) console.log(tag);",
      "    return new Response('ok');",
      "  },",
      "});",
      "console.log('DEV_BOOT_1');",
    ].join(" ");
    const cmd = `bun -e "${inlineScript}"`;

    let startedPid: number | null = null;
    try {
      const status = await manager.startPreview(project, {
        command: cmd,
        port,
        cwd: repoDir,
        mode: "stream",
        readyTimeoutMs: 8000,
      });

      expect(status.running).toBe(true);
      expect(status.url).toBe(`http://127.0.0.1:${port}/`);
      expect(status.pid).not.toBeNull();
      startedPid = status.pid;
      expect(expectDefined(manager.getStatus(project.id)).running).toBe(true);

      const health = await manager.probeHealth(status.url, 1500);
      expect(health.ok).toBe(true);
      expect(health.status).toBe(200);

      await waitUntil(
        () => manager.getLogsSince(project.id, 0).lines.some((entry) => entry.line.includes("DEV_BOOT_1")),
        5000,
        "DEV_BOOT_1",
      );

      const firstBatch = manager.getLogsSince(project.id, 0);
      expect(firstBatch.lines.length).toBeGreaterThan(0);
      expect(firstBatch.lines.some((l) => l.line.includes("DEV_BOOT_1"))).toBe(true);

      // Trigger incremental log line via HTTP request and verify cursor deduplication
      const tick2Res = await fetch(`${status.url}?tag=DEV_STEP_2`);
      expect(tick2Res.status).toBe(200);

      await waitUntil(
        () => manager.getLogsSince(project.id, firstBatch.cursor).lines.some((entry) => entry.line.includes("DEV_STEP_2")),
        5000,
        "DEV_STEP_2",
      );

      const secondBatch = manager.getLogsSince(project.id, firstBatch.cursor);
      expect(secondBatch.lines.some((l) => l.line.includes("DEV_STEP_2"))).toBe(true);
      for (const entry of secondBatch.lines) {
        expect(entry.cursor).toBeGreaterThan(firstBatch.cursor);
      }
      const firstCursors = new Set(firstBatch.lines.map((l) => l.cursor));
      expect(secondBatch.lines.some((l) => firstCursors.has(l.cursor))).toBe(false);

      // Subsequent poll with latest cursor returns zero duplicate lines
      const emptyPoll = manager.getLogsSince(project.id, secondBatch.cursor);
      expect(emptyPoll.lines).toEqual([]);
      expect(emptyPoll.cursor).toBe(secondBatch.cursor);

      // Stop must terminate the child process tree and free the loopback port
      const stopped = await manager.stopPreview(project.id);
      expect(expectDefined(stopped).running).toBe(false);
      expect(expectDefined(manager.getStatus(project.id)).running).toBe(false);
      expect(manager.getRegisteredPort(project.id)).toBeNull();

      await waitUntil(async () => await isLoopbackPortFree(port), 5000, "port_freed_after_stop");
      expect(await isLoopbackPortFree(port)).toBe(true);
      if (startedPid !== null) {
        await waitUntil(() => !isPidAlive(startedPid as number), 5000, "pid_terminated");
        expect(isPidAlive(startedPid)).toBe(false);
      }
    } finally {
      await manager.dispose();
    }
  });

  it("3. DB web annotation migration preserves existing rows + annotation.create kind:'web' dispatches Web-Visual-Fix-Bot and blocks traversal/non-loopback", () => {
    rememberEnv("BOT_FACTORY_OFFLINE_MOCK");
    process.env.BOT_FACTORY_OFFLINE_MOCK = "1";

    // Part A: Legacy SQLite schema without 'web' in target_type CHECK constraint
    const legacyDir = makeTempDir("bf-w3-legacy-db-");
    const legacyDbPath = join(legacyDir, "legacy.db");
    const rawDb = new Database(legacyDbPath, { create: true });
    rawDb.exec(`
      CREATE TABLE projects (
        id TEXT PRIMARY KEY,
        slug TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        root_path TEXT NOT NULL,
        repo_path TEXT NOT NULL,
        routing_overrides_json TEXT NOT NULL DEFAULT '{}',
        verify_checks_json TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT 'active',
        created_at INTEGER NOT NULL
      );
      CREATE TABLE tasks (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        parent_task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
        title TEXT NOT NULL,
        spec_md TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'ready',
        priority INTEGER NOT NULL DEFAULT 3,
        assigned_agent_id TEXT,
        source_annotation_id TEXT,
        worktree_branch TEXT,
        handoff_path TEXT,
        retry_count INTEGER NOT NULL DEFAULT 0,
        depends_on_json TEXT NOT NULL DEFAULT '[]',
        auto_retry_count INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE annotations (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        target_type TEXT NOT NULL CHECK(target_type IN ('doc','image','model_3d')),
        file_path TEXT NOT NULL,
        anchor_json TEXT NOT NULL,
        comment TEXT NOT NULL,
        snapshot_data_url TEXT,
        status TEXT NOT NULL DEFAULT 'open',
        linked_task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);

    const now = Date.now();
    rawDb
      .query("INSERT INTO projects (id, slug, name, root_path, repo_path, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run("prj_legacy", "legacy", "Legacy Project", legacyDir, join(legacyDir, "repo"), now);
    rawDb
      .query(
        "INSERT INTO annotations (id, project_id, target_type, file_path, anchor_json, comment, snapshot_data_url, status, linked_task_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
      )
      .run(
        "ann_legacy_doc",
        "prj_legacy",
        "doc",
        "plans/PLAN.md",
        JSON.stringify({ kind: "doc", filePath: "plans/PLAN.md", line: 1 }),
        "Legacy doc note",
        null,
        "open",
        null,
        now,
        now,
      );
    rawDb.close();

    const migratedDb = makeOpenDb(legacyDbPath);
    const schemaSql = migratedDb.db
      .query("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'annotations'")
      .get() as { sql?: string } | null;
    expect(schemaSql?.sql).toContain("'web'");

    const preserved = migratedDb.getAnnotation("ann_legacy_doc");
    expect(preserved).not.toBeNull();
    expect(expectDefined(preserved).targetType).toBe("doc");
    expect(expectDefined(preserved).comment).toBe("Legacy doc note");

    migratedDb.runAtomicWrite(() => {
      migratedDb.upsertAnnotation({
        id: "ann_migrated_web",
        projectId: "prj_legacy",
        targetType: "web",
        filePath: "web://127.0.0.1:4310/",
        anchor: {
          kind: "web",
          filePath: "web://127.0.0.1:4310/",
          url: "http://127.0.0.1:4310/",
          sourceLocation: "src/App.tsx:3:5",
        },
        comment: "Web annotation after migration",
        snapshotDataUrl: null,
        status: "open",
        linkedTaskId: null,
        createdAt: now,
        updatedAt: now,
      });
    });

    const webRow = migratedDb.getAnnotation("ann_migrated_web");
    expect(expectDefined(webRow).targetType).toBe("web");
    expect(expectDefined(webRow).anchor.kind).toBe("web");

    // Part B: BotFactoryEngine annotation.create with kind:"web" + security rejections
    const daemonRoot = makeTempDir("bf-w3-engine-ann-");
    const app = startBotFactoryDaemon({ rootDir: daemonRoot, port: 0 });
    runningApps.push(app);

    const proj = (
      app.engine.executeCommand({
        commandId: "w3_proj_create",
        type: "project.create",
        name: "Web Annotation Project",
        seedDemoArtifacts: false,
      }) as { project: ProjectRecord }
    ).project;

    const created = app.engine.executeCommand({
      commandId: "w3_ann_web_ok",
      type: "annotation.create",
      projectId: proj.id,
      anchor: {
        kind: "web",
        filePath: "web://127.0.0.1:4310/",
        url: "http://127.0.0.1:4310/",
        sourceLocation: "src/App.tsx:3:5",
      },
      comment: "Increase button padding and contrast",
      requestFixNow: true,
    }) as {
      annotation: { id: string; targetType: string; linkedTaskId: string | null };
      fixTask: TaskRecord | null;
    };

    expect(created.annotation.targetType).toBe("web");
    const fixTask = expectDefined(created.fixTask);
    expect(created.annotation.linkedTaskId).toBe(fixTask.id);
    expect(fixTask.sourceAnnotationId).toBe(created.annotation.id);
    expect(fixTask.status).toBe("claimed");
    const assignedBot = expectDefined(app.db.getAgent(expectDefined(fixTask.assignedAgentId)));
    expect(assignedBot.name).toBe("Web-Visual-Fix-Bot");

    // Reject non-loopback url
    expect(() =>
      app.engine.executeCommand({
        commandId: "w3_ann_web_bad_url",
        type: "annotation.create",
        projectId: proj.id,
        anchor: {
          kind: "web",
          filePath: "web://example.com/",
          url: "https://example.com/",
          sourceLocation: "src/App.tsx:3:5",
        },
        comment: "SSRF attempt",
        requestFixNow: false,
      }),
    ).toThrow("non_loopback_preview_url_blocked");

    // Reject ../outside sourceLocation path traversal
    expect(() =>
      app.engine.executeCommand({
        commandId: "w3_ann_web_bad_src",
        type: "annotation.create",
        projectId: proj.id,
        anchor: {
          kind: "web",
          filePath: "web://127.0.0.1:4310/",
          url: "http://127.0.0.1:4310/",
          sourceLocation: "../outside/Secret.tsx:3:5",
        },
        comment: "Path traversal attempt",
        requestFixNow: false,
      }),
    ).toThrow("path_traversal_blocked");
  });

  it("4. IndependentVerifier.verifyTask forwards multi-image Desktop+Mobile screenshots and fails closed when visualQa.passed=false", async () => {
    const rootDir = makeTempDir("bf-w3-verifier-");
    const loaded = loadHubConfig({ rootDir, port: 0 });
    const scrubber = new SecretScrubber(loaded.secrets, [loaded.sessionToken]);
    const db = makeOpenDb(loaded.dbPath);
    const router = new ModelRouter(loaded.config);
    const acpRuntime = new AcpSubprocessRuntime(loaded.config, loaded.logsDir, scrubber);

    const capturedTurns: TurnInput[] = [];
    const mockNativeRuntime: AgentRuntime = {
      kind: "native_http",
      async startSession(spec: RuntimeSessionSpec): Promise<RuntimeSessionHandle> {
        return {
          sessionId: spec.sessionId,
          agentId: spec.agentId,
          runtimeKind: "native_http",
          pid: null,
          provider: spec.provider,
          model: spec.model,
        };
      },
      async *sendTurn(_handle: RuntimeSessionHandle, input: TurnInput): AsyncIterable<NormalizedAgentEvent> {
        capturedTurns.push(input);
        yield {
          type: "done",
          finalText: "Inspected Desktop and Mobile screenshots.\nVERDICT: PASS",
        };
      },
      async abort(): Promise<void> {},
      async closeSession(): Promise<void> {},
    };

    const verifier = new IndependentVerifier(
      loaded,
      db,
      router,
      mockNativeRuntime as unknown as NativeHttpRuntime,
      acpRuntime,
      scrubber,
    );

    const projectRoot = join(rootDir, "projects", "vqa-verify");
    const repoPath = join(projectRoot, "repo");
    mkdirSync(join(projectRoot, "handoffs"), { recursive: true });
    mkdirSync(join(repoPath, "src"), { recursive: true });

    // Initialize git repo with a real diff so worktree_evidence passes
    runGitSync(["init", "-b", "main"], repoPath);
    runGitSync(["config", "user.email", "test@botfactory.local"], repoPath);
    runGitSync(["config", "user.name", "Bot Factory Test"], repoPath);
    writeFileSync(join(repoPath, "src", "App.tsx"), "export function App() { return <div>v1</div>; }\n", "utf8");
    runGitSync(["add", "."], repoPath);
    runGitSync(["commit", "-m", "initial"], repoPath);
    writeFileSync(join(repoPath, "src", "App.tsx"), "export function App() { return <div>v2</div>; }\n", "utf8");

    const handoffRel = "handoffs/tsk_vqa_1.md";
    writeFileSync(
      join(projectRoot, handoffRel),
      "# Handoff\n\n## Changed Files\n- `src/App.tsx`\n\nUpdated card layout.\n",
      "utf8",
    );

    const now = Date.now();
    const project: ProjectRecord = {
      id: "prj_vqa_verify",
      slug: "vqa-verify",
      name: "VQA Verify",
      rootPath: projectRoot,
      repoPath,
      routingOverrides: {},
      verifyChecks: [],
      status: "active",
      createdAt: now,
    };
    const task: TaskRecord = {
      id: "tsk_vqa_1",
      projectId: project.id,
      parentTaskId: null,
      title: "Verify responsive layout",
      specMd: "Ensure desktop and mobile views render cleanly without overflow or console errors.",
      status: "in_review",
      priority: 1,
      assignedAgentId: null,
      sourceAnnotationId: null,
      worktreeBranch: null,
      handoffPath: handoffRel,
      retryCount: 0,
      createdAt: now,
      updatedAt: now,
    };

    const desktopPng =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
    const mobilePng =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

    const failingReport: VisualQaReport = {
      taskId: task.id,
      url: "http://127.0.0.1:14100/",
      passed: false,
      assertions: [
        {
          id: "vqa_desk_1",
          timestampMs: now,
          label: "Render desktop (1280x800)",
          viewport: "desktop",
          passed: true,
          detail: "Loaded desktop cleanly",
          screenshotPath: "artifacts/qa/tsk_vqa_1/desktop.png",
        },
        {
          id: "vqa_mob_1",
          timestampMs: now,
          label: "No horizontal overflow (mobile)",
          viewport: "mobile",
          passed: false,
          detail: "documentElement.scrollWidth (430) > innerWidth (390)",
          screenshotPath: "artifacts/qa/tsk_vqa_1/mobile.png",
        },
      ],
      screenshots: [
        { viewport: "desktop", path: "artifacts/qa/tsk_vqa_1/desktop.png", dataUrl: desktopPng },
        { viewport: "mobile", path: "artifacts/qa/tsk_vqa_1/mobile.png", dataUrl: mobilePng },
      ],
      consoleErrors: [],
      failedRequests: [],
      overflowIssues: ["[mobile] documentElement.scrollWidth (430) > innerWidth (390)"],
      brokenImages: [],
      createdAt: now,
    };

    const failingEvidence: VisualQaEvidence = {
      report: failingReport,
      images: [
        { dataUrl: desktopPng, label: "desktop (1280x800)", mimeType: "image/png" },
        { dataUrl: mobilePng, label: "mobile (390x844)", mimeType: "image/png" },
      ],
    };

    const failVerdict = await verifier.verifyTask({
      project,
      task,
      visualQa: failingEvidence,
    });

    expect(failVerdict.verdict).toBe("fail");
    expect(capturedTurns.length).toBe(1);
    expect(expectDefined(capturedTurns[0]?.images).length).toBeGreaterThanOrEqual(2);
    expect(capturedTurns[0]?.userText).toContain("## Visual QA Evidence");
    expect(failVerdict.checks.some((c) => c.name.startsWith("visual_qa:mobile:") && !c.passed)).toBe(true);

    const passingReport: VisualQaReport = {
      taskId: task.id,
      url: "http://127.0.0.1:14100/",
      passed: true,
      assertions: [
        {
          id: "vqa_desk_ok",
          timestampMs: now,
          label: "Render desktop (1280x800)",
          viewport: "desktop",
          passed: true,
          detail: "Loaded desktop cleanly",
          screenshotPath: "artifacts/qa/tsk_vqa_1/desktop.png",
        },
        {
          id: "vqa_mob_ok",
          timestampMs: now,
          label: "No horizontal overflow (mobile)",
          viewport: "mobile",
          passed: true,
          detail: "scrollWidth 390 <= innerWidth 390",
          screenshotPath: "artifacts/qa/tsk_vqa_1/mobile.png",
        },
      ],
      screenshots: [
        { viewport: "desktop", path: "artifacts/qa/tsk_vqa_1/desktop.png", dataUrl: desktopPng },
        { viewport: "mobile", path: "artifacts/qa/tsk_vqa_1/mobile.png", dataUrl: mobilePng },
      ],
      consoleErrors: [],
      failedRequests: [],
      overflowIssues: [],
      brokenImages: [],
      createdAt: now,
    };

    const passingEvidence: VisualQaEvidence = {
      report: passingReport,
      images: [
        { dataUrl: desktopPng, label: "desktop (1280x800)", mimeType: "image/png" },
        { dataUrl: mobilePng, label: "mobile (390x844)", mimeType: "image/png" },
      ],
    };

    const passVerdict = await verifier.verifyTask({
      project,
      task,
      visualQa: passingEvidence,
    });

    expect(passVerdict.verdict).toBe("pass");
    expect(capturedTurns.length).toBe(2);
    expect(expectDefined(capturedTurns[1]?.images).length).toBeGreaterThanOrEqual(2);
    expect(passVerdict.checks.every((c) => c.passed)).toBe(true);
  });

  it("5. preview.whatif_apply evaluates all 7 verification gates and blocks path traversal outside worktree", async () => {
    rememberEnv("BOT_FACTORY_OFFLINE_MOCK");
    process.env.BOT_FACTORY_OFFLINE_MOCK = "1";

    const rootDir = makeTempDir("bf-w3-whatif-");
    const loaded = loadHubConfig({ rootDir, port: 0 });
    const scrubber = new SecretScrubber(loaded.secrets, [loaded.sessionToken]);
    const db = makeOpenDb(loaded.dbPath);
    const previewService = new PreviewService(db, scrubber);
    activePreviewServices.push(previewService);

    const projectRoot = join(rootDir, "projects", "whatif-proj");
    const repoPath = join(projectRoot, "repo");
    mkdirSync(join(repoPath, "src"), { recursive: true });

    writeFileSync(
      join(repoPath, "tsconfig.json"),
      JSON.stringify(
        {
          compilerOptions: {
            target: "ES2022",
            module: "ESNext",
            jsx: "preserve",
            noEmit: true,
            strict: true,
            skipLibCheck: true,
          },
          include: ["src/**/*"],
        },
        null,
        2,
      ),
      "utf8",
    );

    writeFileSync(
      join(repoPath, "src", "jsx.d.ts"),
      [
        "declare namespace JSX {",
        "  interface IntrinsicElements {",
        "    div: { className?: string; style?: Record<string, string>; children?: unknown };",
        "  }",
        "}",
        "",
      ].join("\n"),
      "utf8",
    );

    const cardSource = [
      "export function Card() {",
      "  return (",
      '    <div className="card">Hello Card</div>',
      "  );",
      "}",
      "",
    ].join("\n");
    const cardPath = join(repoPath, "src", "Card.tsx");
    writeFileSync(cardPath, cardSource, "utf8");

    runGitSync(["init", "-b", "main"], repoPath);
    runGitSync(["config", "user.email", "test@botfactory.local"], repoPath);
    runGitSync(["config", "user.name", "Bot Factory Test"], repoPath);
    runGitSync(["add", "."], repoPath);
    runGitSync(["commit", "-m", "initial card"], repoPath);

    // Derive data-bf-src sourceLocation via the preview inspector
    const injected = injectDataBfSrc(cardSource, cardPath, repoPath);
    const locMatch = /data-bf-src="([^"]+)"/.exec(injected.code);
    const sourceLocation = expectDefined(locMatch?.[1]);
    expect(sourceLocation).toBe("src/Card.tsx:3:5");

    const project: ProjectRecord = {
      id: newId("prj"),
      slug: "whatif-proj",
      name: "What-If Project",
      rootPath: projectRoot,
      repoPath,
      routingOverrides: {},
      verifyChecks: [],
      status: "active",
      createdAt: Date.now(),
    };
    db.runAtomicWrite(() => db.insertProject(project));

    const result = await previewService.applyWhatIfEdit({
      projectId: project.id,
      edit: {
        sourceLocation,
        selector: "div.card",
        tagName: "div",
        computedStyles: { padding: "8px", borderRadius: "4px" },
        rect: { x: 0, y: 0, w: 200, h: 80 },
        whatIfOverrides: { padding: "24px", borderRadius: "8px" },
      },
      instruction: "Apply card spacing overrides",
    });

    expect(result.applied).toBe(true);
    expect(result.filePath).toBe("src/Card.tsx");

    const expectedGates = [
      "source_grounding",
      "path_boundary",
      "ast_or_syntax",
      "worktree_diff",
      "typecheck",
      "visual_qa",
      "no_prod_leak",
    ] as const;

    expect(result.gates.map((g: PreviewVerificationGateResult) => g.gate)).toEqual([...expectedGates]);
    for (const gate of result.gates) {
      expect(gate.passed).toBe(true);
    }

    const updatedCard = readFileSync(cardPath, "utf8");
    expect(updatedCard).toContain('padding: "24px"');
    expect(updatedCard).toContain('borderRadius: "8px"');

    // Path-traversal outside worktree must fail path_boundary without modifying files
    const traversalResult = await previewService.applyWhatIfEdit({
      projectId: project.id,
      edit: {
        sourceLocation: "../outside.tsx:1:1",
        selector: "div",
        tagName: "div",
        computedStyles: {},
        rect: { x: 0, y: 0, w: 100, h: 40 },
        whatIfOverrides: { padding: "24px" },
      },
    });

    expect(traversalResult.applied).toBe(false);
    expect(traversalResult.filePath).toBeNull();
    const pathGate = expectDefined(traversalResult.gates.find((g) => g.gate === "path_boundary"));
    expect(pathGate.passed).toBe(false);

    // Also verify preview.whatif_apply RPC command queues & completes cleanly via BotFactoryEngine
    const daemonRoot = makeTempDir("bf-w3-whatif-rpc-");
    const app = startBotFactoryDaemon({ rootDir: daemonRoot, port: 0 });
    runningApps.push(app);

    const rpcProj = (
      app.engine.executeCommand({
        commandId: "w3_whatif_proj",
        type: "project.create",
        name: "What-If RPC Project",
        seedDemoArtifacts: false,
      }) as { project: ProjectRecord }
    ).project;
    mkdirSync(join(rpcProj.repoPath, "src"), { recursive: true });
    const rpcCardPath = join(rpcProj.repoPath, "src", "Card.tsx");
    writeFileSync(rpcCardPath, cardSource, "utf8");
    runGitSync(["init", "-b", "main"], rpcProj.repoPath);
    runGitSync(["config", "user.email", "test@botfactory.local"], rpcProj.repoPath);
    runGitSync(["config", "user.name", "Bot Factory Test"], rpcProj.repoPath);
    runGitSync(["add", "."], rpcProj.repoPath);
    runGitSync(["commit", "-m", "init"], rpcProj.repoPath);

    const queued = app.engine.executeCommand({
      commandId: "w3_whatif_apply_cmd",
      type: "preview.whatif_apply",
      projectId: rpcProj.id,
      edit: {
        sourceLocation: "src/Card.tsx:3:5",
        selector: "div.card",
        tagName: "div",
        computedStyles: {},
        rect: { x: 0, y: 0, w: 120, h: 60 },
        whatIfOverrides: { padding: "24px", borderRadius: "8px" },
      },
    }) as { queued: boolean; projectId: string };
    expect(queued.queued).toBe(true);

    await app.core.drainOutboxOnce();
    const rpcCardAfter = readFileSync(rpcCardPath, "utf8");
    expect(rpcCardAfter).toContain('padding: "24px"');
    expect(rpcCardAfter).toContain('borderRadius: "8px"');
  });
});
