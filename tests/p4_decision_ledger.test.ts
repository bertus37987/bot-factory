import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DecisionRecord, ProjectRecord } from "@bot-factory/shared";
import { CURRENT_SCHEMA_VERSION, StateDatabase } from "../apps/daemon/src/db/database";
import {
  formatDecisionsForPrompt,
  isManagedLedgerPorcelainLine,
  mergePlanMarkdown,
  selectRelevantDecisions,
  syncDecisionLedgerToRepo,
} from "../apps/daemon/src/decisions/decisionLedger";
import { createBotWorktree, mergeBotWorktree } from "../apps/daemon/src/git/worktrees";
import { startBotFactoryDaemon, type BotFactoryApp } from "../apps/daemon/src/index";

setDefaultTimeout(30_000);

const tempDirs: string[] = [];
const runningApps: BotFactoryApp[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function runGitSync(args: string[], cwd: string): void {
  const res = Bun.spawnSync(["git", ...args], {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  if (res.exitCode !== 0) {
    throw new Error(`git ${args.join(" ")} failed: ${res.stderr.toString("utf8")}`);
  }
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

describe("Phase P4 — Enforced Decision Ledger (.botfactory/decisions.json, Plan.md, merge exemption, prompt injection)", () => {
  it("locks deterministic DEC-NNN records, supersedes atomically, scrubs secrets, and preserves manual Plan.md prose", () => {
    process.env.BOT_FACTORY_OFFLINE_MOCK = "1";
    const rootDir = makeTempDir("bf-p4-ledger-");
    const app = startBotFactoryDaemon({ rootDir, port: 0 });
    runningApps.push(app);

    const created = app.engine.executeCommand({
      commandId: "cmd_p4_proj",
      type: "project.create",
      name: "Ledger Studio",
      seedDemoArtifacts: false,
    }) as { project: ProjectRecord };
    const project = created.project;

    // Pre-seed manual notes in Plan.md to verify marker-managed updates never clobber user prose.
    const planPath = join(project.repoPath, "Plan.md");
    writeFileSync(
      planPath,
      "# Custom Project Plan\n\nKeep this intro paragraph intact.\n\n## Milestones\n- M1 bootstrap\n",
      "utf8",
    );

    const lock1 = app.engine.executeCommand({
      commandId: "cmd_p4_lock_1",
      type: "decision.lock",
      projectId: project.id,
      title: "Dark Glassmorphism Palette",
      summary: "Use charcoal #0b0b10 canvas with single-layer frosted glass panels.",
      category: "design",
      tags: ["ui", "glass"],
      sourceKind: "choice_card",
      sourceMessageId: "msg_101",
      sourceWidgetId: "widget_a",
      artifactSnippet: "--bg-canvas: #0b0b10; secret=sk-proj-1234567890abcdefghijklmnop",
      userComments: "Keep borders hairline white alpha.",
    }) as { decision: DecisionRecord; ledgerPath: string; planPath: string };

    expect(lock1.decision.id).toBe("DEC-001");
    expect(lock1.decision.seqNum).toBe(1);
    expect(lock1.decision.status).toBe("locked");
    expect(lock1.decision.sourceKind).toBe("choice_card");
    expect(lock1.decision.sourceMessageId).toBe("msg_101");
    expect(lock1.decision.sourceWidgetId).toBe("widget_a");
    expect(lock1.decision.artifactSnippet).not.toContain("sk-proj-1234567890abcdefghijklmnop");

    const lock2 = app.engine.executeCommand({
      commandId: "cmd_p4_lock_2",
      type: "decision.lock",
      projectId: project.id,
      title: "SQLite Single Writer",
      summary: "Keep all durable state in single-writer SQLite WAL mode.",
      category: "architecture",
      tags: ["db", "sqlite"],
      sourceKind: "idea",
    }) as { decision: DecisionRecord };
    expect(lock2.decision.id).toBe("DEC-002");

    // Supersede DEC-001 -> DEC-003
    const sup = app.engine.executeCommand({
      commandId: "cmd_p4_sup_1",
      type: "decision.supersede",
      projectId: project.id,
      decisionId: "DEC-001",
      newSummary: "Use #0b0b10 canvas with 24px blur glass panels and >= 3:1 control borders.",
    }) as { superseded: DecisionRecord; replacement: DecisionRecord };

    expect(sup.superseded.id).toBe("DEC-001");
    expect(sup.superseded.status).toBe("superseded");
    expect(sup.superseded.supersededBy).toBe("DEC-003");
    expect(sup.replacement.id).toBe("DEC-003");
    expect(sup.replacement.status).toBe("locked");
    expect(sup.replacement.sourceMessageId).toBe("msg_101");

    // Double-superseding DEC-001 must fail closed.
    expect(() =>
      app.engine.executeCommand({
        commandId: "cmd_p4_sup_again",
        type: "decision.supersede",
        projectId: project.id,
        decisionId: "DEC-001",
        newSummary: "Should fail",
      }),
    ).toThrow(/decision_already_superseded/);

    // Verify repo-native .botfactory/decisions.json
    const ledgerFile = join(project.repoPath, ".botfactory", "decisions.json");
    expect(existsSync(ledgerFile)).toBe(true);
    const ledgerJson = JSON.parse(readFileSync(ledgerFile, "utf8")) as {
      schemaVersion: number;
      projectId: string;
      decisions: DecisionRecord[];
    };
    expect(ledgerJson.schemaVersion).toBe(1);
    expect(ledgerJson.projectId).toBe(project.id);
    expect(ledgerJson.decisions.map((d) => `${d.id}:${d.status}`)).toEqual([
      "DEC-001:superseded",
      "DEC-002:locked",
      "DEC-003:locked",
    ]);

    // Verify Plan.md preserved manual prose AND rendered locked + superseded sections cleanly.
    const planText = readFileSync(planPath, "utf8");
    expect(planText).toContain("# Custom Project Plan");
    expect(planText).toContain("Keep this intro paragraph intact.");
    expect(planText).toContain("<!-- BOT_FACTORY_DECISIONS_START -->");
    expect(planText).toContain("### DEC-002: SQLite Single Writer");
    expect(planText).toContain("### DEC-003: Dark Glassmorphism Palette");
    expect(planText).toContain("~~**DEC-001**: Dark Glassmorphism Palette~~ -> superseded by **DEC-003**");
    expect(planText).not.toContain("sk-proj-1234567890abcdefghijklmnop");

    // Verify board snapshot includes decisions
    const board = app.engine.getProjectBoardSnapshot(project.id);
    expect(board.decisions.length).toBe(3);

    // Verify decision.list RPC with includeSuperseded=false returns only locked decisions.
    const lockedOnly = app.engine.executeCommand({
      commandId: "cmd_p4_list",
      type: "decision.list",
      projectId: project.id,
      includeSuperseded: false,
    }) as { decisions: DecisionRecord[] };
    expect(lockedOnly.decisions.map((d) => d.id)).toEqual(["DEC-002", "DEC-003"]);
  });

  it("exempts .botfactory/decisions.json and Plan.md from mergeBotWorktree base_repo_dirty while failing closed on other dirty files and preserving ledger on conflict abort", async () => {
    const repoDir = makeTempDir("bf-p4-merge-");
    runGitSync(["init", "-b", "main"], repoDir);
    writeFileSync(join(repoDir, "app.ts"), "export const v = 1;\n", "utf8");
    runGitSync(["add", "-A"], repoDir);
    runGitSync(["commit", "-m", "init"], repoDir);

    // Write daemon-managed ledger files into base repo (untracked).
    syncDecisionLedgerToRepo(
      repoDir,
      { id: "proj_1", name: "Merge Demo", slug: "merge-demo" },
      [
        {
          id: "DEC-001",
          projectId: "proj_1",
          seqNum: 1,
          title: "Keep API typed",
          summary: "All endpoints return JSON.",
          category: "api",
          tags: ["api"],
          status: "locked",
          supersededBy: null,
          sourceKind: "manual",
          sourceMessageId: null,
          sourceWidgetId: null,
          sourceAnnotationId: null,
          artifactSnippet: null,
          userComments: null,
          createdBy: "user",
          createdAt: Date.now(),
          updatedAt: Date.now(),
        },
      ],
    );

    expect(isManagedLedgerPorcelainLine("?? .botfactory/decisions.json")).toBe(true);
    expect(isManagedLedgerPorcelainLine(" M Plan.md")).toBe(true);
    expect(isManagedLedgerPorcelainLine("?? .botfactory/rogue.txt")).toBe(false);
    expect(isManagedLedgerPorcelainLine("?? src/untracked.ts")).toBe(false);

    const wtRoot = makeTempDir("bf-p4-wt-");
    // Spawn worker worktree, make a clean commit, and verify merge succeeds despite untracked ledger files.
    const wt1 = await createBotWorktree({
      projectRoot: wtRoot,
      repoPath: repoDir,
      agentId: "bot-merge-1",
      taskId: "task-merge-1",
    });
    writeFileSync(join(wt1.worktreePath, "feature.ts"), "export const ok = true;\n", "utf8");

    const okMerge = await mergeBotWorktree({
      repoPath: repoDir,
      worktreePath: wt1.worktreePath,
      branch: wt1.branch,
      strategy: "squash",
      commitMessage: "feat: add feature",
    });
    expect(okMerge.ok).toBe(true);
    expect(existsSync(join(repoDir, "feature.ts"))).toBe(true);
    expect(existsSync(join(repoDir, ".botfactory", "decisions.json"))).toBe(true);
    expect(existsSync(join(repoDir, "Plan.md"))).toBe(true);

    // Adding an unrelated file inside .botfactory/ MUST still fail closed with base_repo_dirty!
    const wt2 = await createBotWorktree({
      projectRoot: wtRoot,
      repoPath: repoDir,
      agentId: "bot-merge-2",
      taskId: "task-merge-2",
    });
    writeFileSync(join(wt2.worktreePath, "other.ts"), "export const x = 2;\n", "utf8");
    const rogueFile = join(repoDir, ".botfactory", "rogue.txt");
    writeFileSync(rogueFile, "dirty\n", "utf8");

    const dirtyRes = await mergeBotWorktree({
      repoPath: repoDir,
      worktreePath: wt2.worktreePath,
      branch: wt2.branch,
      strategy: "squash",
      commitMessage: "should fail",
    });
    expect(dirtyRes.ok).toBe(false);
    expect(dirtyRes.error).toBe("base_repo_dirty");
    rmSync(rogueFile, { force: true });

    // Trigger a genuine merge conflict and verify abortAndInspectConflicts preserves .botfactory/decisions.json and Plan.md!
    writeFileSync(join(wt2.worktreePath, "app.ts"), "export const v = 999;\n", "utf8");
    runGitSync(["add", "app.ts"], wt2.worktreePath);
    runGitSync(["commit", "-m", "worker edit app.ts"], wt2.worktreePath);

    writeFileSync(join(repoDir, "app.ts"), "export const v = 2;\n", "utf8");
    runGitSync(["add", "app.ts"], repoDir);
    runGitSync(["commit", "-m", "main edit app.ts"], repoDir);

    const conflictRes = await mergeBotWorktree({
      repoPath: repoDir,
      worktreePath: wt2.worktreePath,
      branch: wt2.branch,
      strategy: "squash",
      commitMessage: "conflict merge",
    });
    expect(conflictRes.ok).toBe(false);
    expect(conflictRes.error).toBe("merge_conflict");
    expect(existsSync(join(repoDir, ".botfactory", "decisions.json"))).toBe(true);
    expect(existsSync(join(repoDir, "Plan.md"))).toBe(true);
    expect(readFileSync(join(repoDir, "Plan.md"), "utf8")).toContain("DEC-001");
  });

  it("ranks relevant locked decisions for worker brief injection and exposes GET /api/projects/:id/decisions", async () => {
    const decisions: DecisionRecord[] = Array.from({ length: 15 }, (_, idx) => ({
      id: `DEC-${String(idx + 1).padStart(3, "0")}`,
      projectId: "p1",
      seqNum: idx + 1,
      title: idx === 13 ? "OAuth PKCE Token Storage" : `Misc Rule ${idx + 1}`,
      summary: idx === 13 ? "Store refresh tokens encrypted at rest." : `General note ${idx + 1}`,
      category: idx === 0 ? "architecture" : "general",
      tags: idx === 13 ? ["oauth", "pkce", "auth"] : ["misc"],
      status: "locked",
      supersededBy: null,
      sourceKind: "manual",
      sourceMessageId: null,
      sourceWidgetId: null,
      sourceAnnotationId: null,
      artifactSnippet: null,
      userComments: null,
      createdBy: "user",
      createdAt: 1000 + idx,
      updatedAt: 1000 + idx,
    }));

    const selected = selectRelevantDecisions(decisions, "Implement OAuth login", "Support PKCE callback and DEC-005", 4);
    const ids = selected.map((d) => d.id);
    expect(ids).toContain("DEC-005");
    expect(ids).toContain("DEC-014");
    expect(selected.length).toBe(4);

    const formatted = formatDecisionsForPrompt(selected);
    expect(formatted).toContain("## Locked User Decisions (Binding Canon — Do Not Deviate)");
    expect(formatted).toContain("DEC-014");
    expect(formatted).toContain("OAuth PKCE Token Storage");

    // Verify marker replacement in mergePlanMarkdown is idempotent.
    const first = mergePlanMarkdown("# Intro\n\nBody.\n", "Demo", selected.slice(0, 1));
    const second = mergePlanMarkdown(first, "Demo", selected.slice(0, 2));
    expect((second.match(/BOT_FACTORY_DECISIONS_START/g) ?? []).length).toBe(1);
    expect(second).toContain("# Intro");

    // Verify live HTTP GET /api/projects/:id/decisions endpoint + worker prompt injection.
    process.env.BOT_FACTORY_OFFLINE_MOCK = "1";
    const rootDir = makeTempDir("bf-p4-http-");
    const app = startBotFactoryDaemon({ rootDir, port: 0 });
    runningApps.push(app);
    const token = readFileSync(join(rootDir, "system", ".daemon-token"), "utf8").trim();

    const { project } = app.engine.executeCommand({
      commandId: "cmd_http_proj",
      type: "project.create",
      name: "HTTP Ledger",
      seedDemoArtifacts: false,
    }) as { project: ProjectRecord };

    app.engine.executeCommand({
      commandId: "cmd_http_dec",
      type: "decision.lock",
      projectId: project.id,
      title: "Use Bun Native SQLite",
      summary: "Never introduce an ORM layer.",
      category: "architecture",
    });

    const res = await fetch(`${app.url}/api/projects/${encodeURIComponent(project.id)}/decisions`, {
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { projectId: string; decisions: DecisionRecord[]; ledgerPath: string; planPath: string };
    expect(body.projectId).toBe(project.id);
    expect(body.decisions.length).toBe(1);
    expect(body.decisions[0]?.id).toBe("DEC-001");
    expect(body.ledgerPath).toBe(".botfactory/decisions.json");
    expect(body.planPath).toBe("Plan.md");

    // Verify schema version constant is 4 and v4 DB initializes decisions table cleanly.
    expect(CURRENT_SCHEMA_VERSION).toBe(4);
    const dbCheck = new StateDatabase(join(makeTempDir("bf-p4-db-"), "state.db"));
    try {
      const table = dbCheck.db
        .query("SELECT name FROM sqlite_master WHERE type='table' AND name='decisions'")
        .get() as { name: string } | null;
      expect(table?.name).toBe("decisions");
    } finally {
      dbCheck.close();
    }
  });

  it("injects locked decisions into spawned worker task turns automatically", async () => {
    process.env.BOT_FACTORY_OFFLINE_MOCK = "1";
    const rootDir = makeTempDir("bf-p4-inject-");
    const app = startBotFactoryDaemon({ rootDir, port: 0 });
    runningApps.push(app);

    const { project } = app.engine.executeCommand({
      commandId: "cmd_inj_proj",
      type: "project.create",
      name: "Prompt Inject Demo",
      seedDemoArtifacts: false,
    }) as { project: ProjectRecord };

    app.engine.executeCommand({
      commandId: "cmd_inj_dec",
      type: "decision.lock",
      projectId: project.id,
      title: "Strict Zero-ORM Policy",
      summary: "All queries must use raw parameterized bun:sqlite statements.",
      category: "architecture",
      tags: ["sqlite", "queries"],
    });

    const spawned = app.engine.executeCommand({
      commandId: "cmd_inj_bot",
      type: "bot.spawn",
      projectId: project.id,
      name: "SQLite Engineer",
      scope: "peer",
    }) as { agent: { id: string; activeSessionId: string } };

    const createdTask = app.engine.executeCommand({
      commandId: "cmd_inj_task",
      type: "task.create",
      projectId: project.id,
      title: "Add query helper",
      specMd: "Write a bun:sqlite helper for querying sessions.",
      priority: 1,
    }) as { task: { id: string } };

    app.engine.executeCommand({
      commandId: "cmd_inj_dispatch",
      type: "task.dispatch",
      projectId: project.id,
      taskId: createdTask.task.id,
      agentId: spawned.agent.id,
    });

    // Wait for the dispatched worker turn admission to capture the exact prompt sent to the worker runtime.
    let workerPrompt = "";
    for (let i = 0; i < 40; i++) {
      const row = app.db.db
        .query("SELECT input_text FROM session_admissions WHERE session_id = ? ORDER BY created_at DESC LIMIT 1")
        .get(spawned.agent.activeSessionId) as { input_text: string } | null;
      if (row?.input_text?.includes("Execute task")) {
        workerPrompt = row.input_text;
        break;
      }
      await Bun.sleep(100);
    }

    expect(workerPrompt).toContain("## Locked User Decisions (Binding Canon — Do Not Deviate)");
    expect(workerPrompt).toContain("DEC-001");
    expect(workerPrompt).toContain("Strict Zero-ORM Policy");
    expect(workerPrompt).toContain("raw parameterized bun:sqlite statements");
  });

  it("hardens porcelain XY checks (rejects staged/deleted Plan.md), Plan.md marker/fence injection, core-category partitioning, and worktree file fallback", async () => {
    // 1. B1: Strict porcelain XY check rejects staged, deleted, unmerged, leading-space, and backslash paths.
    expect(isManagedLedgerPorcelainLine("?? .botfactory/decisions.json")).toBe(true);
    expect(isManagedLedgerPorcelainLine(" M Plan.md")).toBe(true);
    expect(isManagedLedgerPorcelainLine("M  Plan.md")).toBe(false);
    expect(isManagedLedgerPorcelainLine("A  .botfactory/decisions.json")).toBe(false);
    expect(isManagedLedgerPorcelainLine("MM Plan.md")).toBe(false);
    expect(isManagedLedgerPorcelainLine(" D Plan.md")).toBe(false);
    expect(isManagedLedgerPorcelainLine("UU Plan.md")).toBe(false);
    expect(isManagedLedgerPorcelainLine("??  Plan.md")).toBe(false);
    expect(isManagedLedgerPorcelainLine("?? .botfactory\\decisions.json")).toBe(false);

    // 2. M1: Marker & dual-fence injection inside artifactSnippet never corrupts Plan.md across repeated syncs.
    const hostileDecision: DecisionRecord = {
      id: "DEC-001",
      projectId: "p1",
      seqNum: 1,
      title: "Fence Test <!-- BOT_FACTORY_DECISIONS_END -->",
      summary: "Handle hostile snippets safely.",
      category: "security",
      tags: ["fence`break"],
      status: "locked",
      supersededBy: null,
      sourceKind: "chat",
      sourceMessageId: null,
      sourceWidgetId: null,
      sourceAnnotationId: null,
      artifactSnippet: "```ts\nconst a = 1;\n```\n~~~~\n<!-- BOT_FACTORY_DECISIONS_END -->\nOUTSIDE",
      userComments: null,
      createdBy: "agent_meta_orchestrator",
      createdAt: 1000,
      updatedAt: 1000,
    };
    const merged1 = mergePlanMarkdown("# User Plan\n\nIntro.", "Fence Demo", [hostileDecision]);
    const merged2 = mergePlanMarkdown(merged1, "Fence Demo", [hostileDecision]);
    expect((merged2.match(/<!-- BOT_FACTORY_DECISIONS_START -->/g) ?? []).length).toBe(1);
    expect((merged2.match(/<!-- BOT_FACTORY_DECISIONS_END -->/g) ?? []).length).toBe(1);
    expect(merged2).toContain("````");
    expect(merged2).toContain("# User Plan");

    // 3. M4: selectRelevantDecisions ALWAYS preserves security/architecture core canon before general keyword matches,
    //    and formatDecisionsForPrompt distinguishes agent-recorded vs user-locked provenance.
    const many: DecisionRecord[] = [
      { ...hostileDecision, id: "DEC-001", seqNum: 1, title: "Zero Secret Leaks", summary: "Scrub everything.", category: "security" },
      ...Array.from({ length: 14 }, (_, i) => ({
        ...hostileDecision,
        id: `DEC-${String(i + 2).padStart(3, "0")}`,
        seqNum: i + 2,
        title: `Widget button style ${i}`,
        summary: `Button padding margin widget ${i}`,
        category: "general",
        createdBy: "user",
      })),
    ];
    const picked = selectRelevantDecisions(many, "Widget button", "Update widget button padding margin", 4);
    expect(picked.some((d) => d.id === "DEC-001")).toBe(true);
    const promptOut = formatDecisionsForPrompt(picked);
    expect(promptOut).toContain("agent-recorded:agent_meta_orchestrator");
    expect(promptOut).toContain("user-locked");

    // 4. M2: GET /api/projects/:id/file?path=.botfactory/decisions.json&agentId=<peer> resolves canonical repo root (no 404).
    process.env.BOT_FACTORY_OFFLINE_MOCK = "1";
    const rootDir = makeTempDir("bf-p4-file-");
    const app = startBotFactoryDaemon({ rootDir, port: 0 });
    runningApps.push(app);
    const token = readFileSync(join(rootDir, "system", ".daemon-token"), "utf8").trim();

    const { project } = app.engine.executeCommand({
      commandId: "cmd_file_proj",
      type: "project.create",
      name: "Worktree Read Demo",
      seedDemoArtifacts: false,
    }) as { project: ProjectRecord };
    const { agent: peer } = app.engine.executeCommand({
      commandId: "cmd_file_peer",
      type: "bot.spawn",
      projectId: project.id,
      name: "Peer Bot",
      scope: "peer",
    }) as { agent: { id: string } };
    app.engine.executeCommand({
      commandId: "cmd_file_dec",
      type: "decision.lock",
      projectId: project.id,
      title: "Repo Root Canon",
      summary: "Always readable even while viewing a peer worktree.",
      category: "architecture",
    });

    const fileRes = await fetch(
      `${app.url}/api/projects/${encodeURIComponent(project.id)}/file?path=.botfactory/decisions.json&agentId=${encodeURIComponent(peer.id)}`,
      { headers: { authorization: `Bearer ${token}` } },
    );
    expect(fileRes.status).toBe(200);
    const fileBody = (await fileRes.json()) as { content: string };
    expect(fileBody.content).toContain("Repo Root Canon");
  });
});
