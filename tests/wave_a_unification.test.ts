import { Database } from "bun:sqlite";
import { afterEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RpcCommandSchema } from "@bot-factory/shared";
import {
  loadHubConfig,
  REDACTED_CONFIG_VALUE,
  redactHubConfigForExposure,
  restoreRedactedProviderEnvValues,
} from "../apps/daemon/src/config";
import { CommandCore } from "../apps/daemon/src/core/commandCore";
import { CURRENT_SCHEMA_VERSION, StateDatabase } from "../apps/daemon/src/db/database";
import {
  createBotWorktree,
  provisionProjectWorkspace,
  worktreeHasUnmergedChangesSync,
} from "../apps/daemon/src/git/worktrees";
import { type BotFactoryApp, startBotFactoryDaemon } from "../apps/daemon/src/index";
import { evaluateAutonomyPermission } from "../apps/daemon/src/runtimes/acpSubprocessRuntime";

const tempDirs: string[] = [];
const runningApps: BotFactoryApp[] = [];

function makeTempDir(prefix = "bf-wave-a-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (runningApps.length > 0) runningApps.pop()?.stop();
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

describe("Wave A — Unified Security, Schema v6 Migration, Worktree Guard & Boot Resume", () => {
  it("migrates legacy v4 team_goals (goal_id + task_ids_json) to normalized v6 and backfills tasks.goal_id", () => {
    const dir = makeTempDir("bf-v4-mig-");
    const dbPath = join(dir, "state.db");
    const raw = new Database(dbPath, { create: true });
    raw.exec(`
      CREATE TABLE runtime_meta (
        id INTEGER PRIMARY KEY CHECK(id = 1),
        epoch INTEGER NOT NULL DEFAULT 0,
        schema_version INTEGER NOT NULL DEFAULT 4,
        instance_id TEXT NOT NULL,
        daemon_pid INTEGER NOT NULL,
        fts_stale INTEGER NOT NULL DEFAULT 0,
        started_at INTEGER NOT NULL
      );
      INSERT INTO runtime_meta (id, epoch, schema_version, instance_id, daemon_pid, fts_stale, started_at)
      VALUES (1, 2, 4, 'inst_v4', 1234, 0, 1700000000000);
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
      INSERT INTO projects (id, slug, name, root_path, repo_path, created_at)
      VALUES ('proj_mig', 'mig', 'Mig', '${dir.replace(/\\/g, "/")}', '${dir.replace(/\\/g, "/")}', 1700000000000);
      CREATE TABLE tasks (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        parent_task_id TEXT,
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
      INSERT INTO tasks (id, project_id, title, spec_md, status, priority, depends_on_json, created_at, updated_at)
      VALUES ('task_v4_1', 'proj_mig', 'Legacy Goal Task', 'Do work', 'ready', 1, '[]', 1700000000000, 1700000000000);
      CREATE TABLE team_goals (
        goal_id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        goal TEXT NOT NULL,
        autonomy_level TEXT NOT NULL DEFAULT 'medium',
        reasoning_effort TEXT NOT NULL DEFAULT 'medium',
        task_ids_json TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT 'running',
        reported INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      INSERT INTO team_goals (goal_id, project_id, goal, autonomy_level, reasoning_effort, task_ids_json, status, reported, created_at, updated_at)
      VALUES
        ('goal_v4_1', 'proj_mig', 'Finish v4 goal', 'high', 'high', '["task_v4_1"]', 'running', 0, 1700000000000, 1700000000000),
        ('goal_v4_orphan', 'proj_deleted', 'Orphaned goal', 'medium', 'medium', '[]', 'active', 0, 1700000000000, 1700000000000);
    `);
    raw.close();

    const db = new StateDatabase(dbPath);
    try {
      const meta = db.db.query("SELECT schema_version FROM runtime_meta WHERE id = 1").get() as {
        schema_version: number;
      };
      expect(meta.schema_version).toBe(CURRENT_SCHEMA_VERSION);
      expect(CURRENT_SCHEMA_VERSION).toBe(7);
      const fkViolations = db.db.query("PRAGMA foreign_key_check").all();
      expect(fkViolations).toHaveLength(0);
      const goals = db.listTeamGoals("proj_mig");
      expect(goals).toHaveLength(1);
      expect(goals[0]?.goalId).toBe("goal_v4_1");
      expect(goals[0]?.taskIds).toEqual(["task_v4_1"]);
      expect(goals[0]?.autonomyLevel).toBe("high");

      const taskRow = db.db
        .query("SELECT goal_id, is_autonomous FROM tasks WHERE id = 'task_v4_1'")
        .get() as { goal_id: string | null; is_autonomous: number } | null;
      expect(taskRow?.goal_id).toBe("goal_v4_1");
      expect(taskRow?.is_autonomous).toBe(1);
    } finally {
      db.close();
    }
  });

  it("migrates legacy v5 tasks table lacking 'awaiting_human' CHECK option cleanly to v6", () => {
    const dir = makeTempDir("bf-v5-mig-");
    const dbPath = join(dir, "state.db");
    const raw = new Database(dbPath, { create: true });
    raw.exec(`
      CREATE TABLE runtime_meta (
        id INTEGER PRIMARY KEY CHECK(id = 1),
        epoch INTEGER NOT NULL DEFAULT 0,
        schema_version INTEGER NOT NULL DEFAULT 5,
        instance_id TEXT NOT NULL,
        daemon_pid INTEGER NOT NULL,
        fts_stale INTEGER NOT NULL DEFAULT 0,
        started_at INTEGER NOT NULL
      );
      INSERT INTO runtime_meta (id, epoch, schema_version, instance_id, daemon_pid, fts_stale, started_at)
      VALUES (1, 1, 5, 'inst_v5', 1234, 0, 1700000000000);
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
      INSERT INTO projects (id, slug, name, root_path, repo_path, created_at)
      VALUES ('proj_v5', 'v5', 'V5', '${dir.replace(/\\/g, "/")}', '${dir.replace(/\\/g, "/")}', 1700000000000);
      CREATE TABLE tasks (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
        parent_task_id TEXT REFERENCES tasks(id) ON DELETE SET NULL,
        title TEXT NOT NULL,
        spec_md TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL CHECK(status IN ('backlog','ready','claimed','in_review','verified','merged','blocked')) DEFAULT 'ready',
        priority INTEGER NOT NULL DEFAULT 3,
        assigned_agent_id TEXT,
        source_annotation_id TEXT,
        worktree_branch TEXT,
        handoff_path TEXT,
        retry_count INTEGER NOT NULL DEFAULT 0,
        depends_on_json TEXT NOT NULL DEFAULT '[]',
        auto_retry_count INTEGER NOT NULL DEFAULT 0,
        goal_id TEXT,
        is_autonomous INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      INSERT INTO tasks (id, project_id, title, spec_md, status, priority, created_at, updated_at)
      VALUES ('task_v5_1', 'proj_v5', 'Legacy v5 Task', 'Spec', 'ready', 2, 1700000000000, 1700000000000);
    `);
    raw.close();

    const db = new StateDatabase(dbPath);
    try {
      const meta = db.db.query("SELECT schema_version FROM runtime_meta WHERE id = 1").get() as {
        schema_version: number;
      };
      expect(meta.schema_version).toBe(7);
      expect(db.db.query("PRAGMA foreign_key_check").all()).toHaveLength(0);
      db.db.query("UPDATE tasks SET status = 'awaiting_human' WHERE id = 'task_v5_1'").run();
      const row = db.db.query("SELECT status FROM tasks WHERE id = 'task_v5_1'").get() as { status: string };
      expect(row.status).toBe("awaiting_human");
    } finally {
      db.close();
    }
  });

  it("requeues orphaned claimed tasks cleanly on restart recovery with an inbox notice", () => {
    process.env.BOT_FACTORY_OFFLINE_MOCK = "1";
    const rootDir = makeTempDir("bf-orphan-claim-");
    const app1 = startBotFactoryDaemon({ rootDir, port: 0 });
    runningApps.push(app1);

    const proj = (
      app1.engine.executeCommand({
        commandId: "oc_p1",
        type: "project.create",
        name: "Orphan Claim Studio",
        seedDemoArtifacts: false,
      }) as { project: { id: string } }
    ).project;

    const peer = (
      app1.engine.executeCommand({
        commandId: "oc_bot1",
        type: "bot.spawn",
        projectId: proj.id,
        name: "Peer-Crash",
        scope: "peer",
      }) as { agent: { id: string } }
    ).agent;

    const task = (
      app1.engine.executeCommand({
        commandId: "oc_t1",
        type: "task.create",
        projectId: proj.id,
        title: "Interrupted Claimed Task",
        specMd: "Was running when daemon crashed",
        priority: 1,
      }) as { task: { id: string } }
    ).task;

    // Simulate mid-turn crash state: task claimed + agent working
    app1.db.db.query("UPDATE tasks SET status = 'claimed', assigned_agent_id = ? WHERE id = ?").run(peer.id, task.id);
    app1.db.db.query("UPDATE agents SET status = 'working' WHERE id = ?").run(peer.id);

    app1.stop();
    runningApps.pop();

    const app2 = startBotFactoryDaemon({ rootDir, port: 0 });
    runningApps.push(app2);

    const recoveredTask = app2.db.getTask(task.id);
    expect(recoveredTask?.status).toBe("ready");
    expect(recoveredTask?.assignedAgentId).toBeNull();
    expect(recoveredTask?.retryCount).toBeGreaterThanOrEqual(1);
    const notices = app2.db.listInboxNotices(10);
    expect(notices.some((n) => n.level === "action" && n.message.includes("Interrupted Claimed Task"))).toBe(true);
  });

  it("redacts sensitive provider env values for GET /api/config and restores placeholders on update", () => {
    const baseCfg = structuredClone(loadHubConfig({ rootDir: makeTempDir("bf-cfg-"), port: 0 }).config);
    baseCfg.providers.custom = {
      runtime: "acp_stdio",
      command: "custom-cli",
      args: [],
      env: {
        CUSTOM_API_KEY: "sk-live-secret-999",
        CUSTOM_TOKEN: "tok-live-secret-888",
        PUBLIC_REGION: "eu-west-1",
      },
      models: { m1: { id: "m1", capabilities: ["coding"], tier: "fast" } },
    };

    const exposed = redactHubConfigForExposure(baseCfg);
    expect(exposed.providers.custom?.env?.CUSTOM_API_KEY).toBe(REDACTED_CONFIG_VALUE);
    expect(exposed.providers.custom?.env?.CUSTOM_TOKEN).toBe(REDACTED_CONFIG_VALUE);
    expect(exposed.providers.custom?.env?.PUBLIC_REGION).toBe("eu-west-1");

    const updatedCandidate = structuredClone(exposed);
    if (updatedCandidate.providers.custom?.env) {
      updatedCandidate.providers.custom.env.PUBLIC_REGION = "us-east-1";
      updatedCandidate.providers.custom.env.CUSTOM_TOKEN = "tok-rotated-777";
    }
    restoreRedactedProviderEnvValues(updatedCandidate as unknown as Record<string, unknown>, baseCfg);
    expect(updatedCandidate.providers.custom?.env?.CUSTOM_API_KEY).toBe("sk-live-secret-999");
    expect(updatedCandidate.providers.custom?.env?.CUSTOM_TOKEN).toBe("tok-rotated-777");
    expect(updatedCandidate.providers.custom?.env?.PUBLIC_REGION).toBe("us-east-1");
  });

  it("enforces tokenizer-based worktree containment for medium-autonomy shell commands", () => {
    const wt = makeTempDir("bf-shell-wt-");
    mkdirSync(join(wt, "src"), { recursive: true });
    writeFileSync(join(wt, "src", "app.ts"), "export const ok = true;\n", "utf8");

    expect(
      evaluateAutonomyPermission({ toolCall: { kind: "shell", title: "cat src/app.ts" } }, wt, "medium").decision,
    ).toBe("allow");
    expect(
      evaluateAutonomyPermission({ toolCall: { kind: "shell", title: "cat /etc/passwd" } }, wt, "medium").decision,
    ).toBe("escalate");
    expect(
      evaluateAutonomyPermission({ toolCall: { kind: "shell", title: "cat ~/secrets.txt" } }, wt, "medium").decision,
    ).toBe("escalate");
    expect(
      evaluateAutonomyPermission({ toolCall: { kind: "shell", title: "find . -exec sh -c id \\;" } }, wt, "medium").decision,
    ).toBe("escalate");
    expect(
      evaluateAutonomyPermission({ toolCall: { kind: "shell", title: "rg --pre=sh needle src" } }, wt, "medium").decision,
    ).toBe("escalate");
  });

  it("treats missing worktree directory with unmerged branch commits as having unmerged changes", () => {
    const projectsRoot = makeTempDir("bf-wt-projects-");
    const provisioned = provisionProjectWorkspace({
      projectsDir: projectsRoot,
      slug: "wt-guard",
      name: "WT Guard Repo",
      seedDemoArtifacts: false,
    });
    const wt = createBotWorktree({
      projectRoot: provisioned.rootPath,
      repoPath: provisioned.repoPath,
      agentId: "bot_guard",
      taskId: "task_guard",
    });
    writeFileSync(join(wt.worktreePath, "feature.txt"), "important work\n", "utf8");
    const addRes = Bun.spawnSync(["git", "-C", wt.worktreePath, "add", "feature.txt"]);
    expect(addRes.exitCode).toBe(0);
    const commitRes = Bun.spawnSync(["git", "-C", wt.worktreePath, "commit", "-m", "unmerged feature"]);
    expect(commitRes.exitCode).toBe(0);

    // Clean worktree with unmerged commit -> true
    expect(
      worktreeHasUnmergedChangesSync({
        repoPath: provisioned.repoPath,
        worktreePath: wt.worktreePath,
        branch: wt.branch,
      }),
    ).toBe(true);

    // Remove the worktree directory manually while the branch still has unmerged commits -> MUST still be true
    rmSync(wt.worktreePath, { recursive: true, force: true });
    expect(
      worktreeHasUnmergedChangesSync({
        repoPath: provisioned.repoPath,
        worktreePath: wt.worktreePath,
        branch: wt.branch,
      }),
    ).toBe(true);
  });

  it("resumes persisted running goals on daemon boot and dispatches unblocked ready tasks", async () => {
    process.env.BOT_FACTORY_OFFLINE_MOCK = "1";
    const rootDir = makeTempDir("bf-boot-resume-");
    const app1 = startBotFactoryDaemon({ rootDir, port: 0 });
    runningApps.push(app1);

    const proj = (
      app1.engine.executeCommand({
        commandId: "br_p1",
        type: "project.create",
        name: "Boot Resume Studio",
        seedDemoArtifacts: false,
      }) as { project: { id: string } }
    ).project;

    const peer = (
      app1.engine.executeCommand({
        commandId: "br_bot1",
        type: "bot.spawn",
        projectId: proj.id,
        name: "Peer-Resume",
        scope: "peer",
      }) as { agent: { id: string } }
    ).agent;

    const task = (
      app1.engine.executeCommand({
        commandId: "br_t1",
        type: "task.create",
        projectId: proj.id,
        title: "Auto-resumed task",
        specMd: "Complete after restart",
        priority: 1,
      }) as { task: { id: string } }
    ).task;

    app1.db.db.query("UPDATE tasks SET assigned_agent_id = ? WHERE id = ?").run(peer.id, task.id);
    const goal = app1.engine.getAutonomyLoop().startGoal({
      projectId: proj.id,
      goal: "Auto-resume on boot",
      autonomyLevel: "high",
      reasoningEffort: "medium",
    });
    app1.engine.getAutonomyLoop().attachTasks(proj.id, [task.id], goal.goalId);

    app1.stop();
    runningApps.pop();

    const app2 = startBotFactoryDaemon({ rootDir, port: 0 });
    runningApps.push(app2);

    const deadline = Date.now() + 5000;
    let status = app2.db.getTask(task.id)?.status;
    while (Date.now() < deadline && status === "ready") {
      await new Promise((r) => setTimeout(r, 80));
      status = app2.db.getTask(task.id)?.status;
    }
    expect(status).not.toBe("ready");
  });

  it("emits ephemeral deltas without SQLite writes and prunes events without evicting artifact cards", () => {
    const dir = makeTempDir("bf-ephemeral-prune-");
    const db = new StateDatabase(join(dir, "state.db"));
    try {
      const core = new CommandCore(db);
      const received: Array<{ topic: string; eventType: string; payload: unknown; seq: number }> = [];
      const unsubscribe = core.onPostCommit((topic, eventType, payload, seq) => {
        received.push({ topic, eventType, payload, seq });
      });
      const eventCount = () =>
        Number((db.db.query("SELECT COUNT(*) AS count FROM events").get() as { count: number }).count);

      const beforeCount = eventCount();
      core.emitEphemeralEvent("chat:meta", "chat.delta", {
        agentId: "agent_test",
        sessionId: "session_test",
        kind: "text_delta",
        text: "hel",
      });
      core.emitEphemeralEvent("chat:meta", "chat.delta", {
        agentId: "agent_test",
        sessionId: "session_test",
        kind: "text_delta",
        text: "lo",
      });

      expect(eventCount()).toBe(beforeCount);
      expect(received).toHaveLength(2);
      expect(received[0]?.eventType).toBe("chat.delta");
      expect(received[1]?.seq).toBeGreaterThan(received[0]?.seq ?? 0);

      const artifactBroadcastSeq = core.emitDirectEvent("chat:meta", "chat.artifact_card", {
        id: "card_keep",
        projectId: "project_test",
        title: "Keep me",
        createdAt: Date.now(),
      });
      expect(artifactBroadcastSeq).toBeGreaterThan(received[1]?.seq ?? 0);
      expect(eventCount()).toBe(beforeCount + 1);

      for (let i = 0; i < 8; i++) {
        db.appendEvent("chat:meta", "chat.delta", { text: `old-${i}` });
      }
      db.pruneOldOperationalRows(4, 10, 10);

      const artifactCount = Number(
        (db.db.query("SELECT COUNT(*) AS count FROM events WHERE event_type = 'chat.artifact_card'").get() as {
          count: number;
        }).count,
      );
      const deltaCount = Number(
        (db.db.query("SELECT COUNT(*) AS count FROM events WHERE event_type = 'chat.delta'").get() as { count: number })
          .count,
      );
      expect(artifactCount).toBe(1);
      expect(deltaCount).toBeLessThanOrEqual(4);
      unsubscribe();
    } finally {
      db.close();
    }
  });

  it("rejects oversized chat.send text at the RPC schema boundary", () => {
    const accepted = RpcCommandSchema.safeParse({
      commandId: "cmd_schema_bound",
      type: "chat.send",
      text: "x".repeat(65_536),
    });
    expect(accepted.success).toBe(true);

    const rejected = RpcCommandSchema.safeParse({
      commandId: "cmd_schema_bound",
      type: "chat.send",
      text: "x".repeat(65_537),
    });
    expect(rejected.success).toBe(false);
  });

  it("auto-suffixes duplicate bot spawn names per project", () => {
    process.env.BOT_FACTORY_OFFLINE_MOCK = "1";
    const rootDir = makeTempDir("bf-unique-bot-names-");
    const app = startBotFactoryDaemon({ rootDir, port: 0 });
    runningApps.push(app);

    const project = (
      app.engine.executeCommand({
        commandId: "ubn_p1",
        type: "project.create",
        name: "Unique Bot Names",
        seedDemoArtifacts: false,
      }) as { project: { id: string } }
    ).project;

    const first = (
      app.engine.executeCommand({
        commandId: "ubn_b1",
        type: "bot.spawn",
        projectId: project.id,
        name: "Name",
        scope: "peer",
      }) as { agent: { name: string } }
    ).agent;
    const second = (
      app.engine.executeCommand({
        commandId: "ubn_b2",
        type: "bot.spawn",
        projectId: project.id,
        name: "Name",
        scope: "peer",
      }) as { agent: { name: string } }
    ).agent;

    expect(first.name).toBe("Name");
    expect(second.name).toBe("Name-2");
  });
});
