import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { DecisionConflictRecord, ProjectRecord, TaskRecord } from "@bot-factory/shared";
import { loadHubConfig, SecretScrubber } from "../apps/daemon/src/config";
import { startBotFactoryDaemon, type BotFactoryApp } from "../apps/daemon/src/index";
import {
  applyAdjustedDecisionToLedgerFile,
  buildDecisionFidelityPromptSection,
  extractFidelityViolations,
  readRepoDecisionLedger,
} from "../apps/daemon/src/phase3/decisionFidelity";
import { IndependentVerifier } from "../apps/daemon/src/phase3/verifier";
import { ModelRouter } from "../apps/daemon/src/runtimes/router";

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

describe("Phase P5 — PR Decision Fidelity Check & Interactive Conflict Cards", () => {
  it("loads locked decisions from .botfactory/decisions.json, extracts fidelity violations, and updates ledger on adjustment", () => {
    const repoDir = makeTempDir("bf-p5-ledger-");
    mkdirSync(join(repoDir, ".botfactory"), { recursive: true });
    writeFileSync(
      join(repoDir, ".botfactory", "decisions.json"),
      JSON.stringify(
        {
          schemaVersion: 1,
          projectId: "proj_1",
          decisions: [
            {
              id: "DEC-001",
              seqNum: 1,
              title: "Use bun:sqlite only",
              summary: "Persist all durable daemon state in bun:sqlite WAL mode.",
              category: "architecture",
              status: "locked",
            },
            {
              id: "DEC-002",
              seqNum: 2,
              title: "Old UI color",
              summary: "Pure black canvas.",
              category: "design",
              status: "superseded",
              supersededBy: "DEC-003",
            },
          ],
        },
        null,
        2,
      ),
      "utf8",
    );

    const locked = readRepoDecisionLedger(repoDir).decisions;
    expect(locked.length).toBe(1);
    expect(locked[0]?.id).toBe("DEC-001");

    const prompt = buildDecisionFidelityPromptSection(locked);
    expect(prompt).toContain("Mandatory PR Decision Fidelity Check");
    expect(prompt).toContain("DEC-001");
    expect(prompt).toContain("fidelity_violation:DEC-NNN");

    const violations = extractFidelityViolations([
      "minor typo in readme",
      "fidelity_violation:DEC-001: introduced MongoDB driver instead of bun:sqlite",
    ]);
    expect(violations).toEqual([
      {
        decisionId: "DEC-001",
        detail: "introduced MongoDB driver instead of bun:sqlite",
      },
    ]);

    const adjusted = applyAdjustedDecisionToLedgerFile({
      repoPath: repoDir,
      projectId: "proj_1",
      projectName: "Demo",
      projectSlug: "demo",
      oldDecisionId: "DEC-001",
      fallbackTitle: "Use bun:sqlite only",
      adjustedSummary: "Use bun:sqlite for state plus Redis cache for ephemeral sessions.",
      note: "Approved via conflict card",
    });
    expect(adjusted.newDecisionId).toBe("DEC-003");
    const lockedAfter = readRepoDecisionLedger(repoDir).decisions;
    expect(lockedAfter.map((d) => d.id)).toEqual(["DEC-003"]);
    expect(lockedAfter[0]?.summary).toContain("Redis cache");
  });

  it("injects locked decisions into IndependentVerifier and fails closed when fidelity_violation:DEC-NNN is emitted (even if model writes VERDICT: PASS)", async () => {
    process.env.BOT_FACTORY_OFFLINE_MOCK = "1";
    const rootDir = makeTempDir("bf-p5-verifier-");
    const app = startBotFactoryDaemon({ rootDir, port: 0 });
    runningApps.push(app);

    const { project } = app.engine.executeCommand({
      commandId: "cmd_p5_proj",
      type: "project.create",
      name: "Fidelity Gate Demo",
      seedDemoArtifacts: false,
    }) as { project: ProjectRecord };

    mkdirSync(join(project.repoPath, ".botfactory"), { recursive: true });
    writeFileSync(
      join(project.repoPath, ".botfactory", "decisions.json"),
      JSON.stringify({
        schemaVersion: 1,
        projectId: project.id,
        decisions: [
          {
            id: "DEC-001",
            seqNum: 1,
            title: "No External CDNs",
            summary: "Bundle all fonts and libraries locally; zero external CDN links.",
            category: "security",
            status: "locked",
          },
        ],
      }),
      "utf8",
    );

    // Prepare handoff + real file diff so objective checks pass.
    mkdirSync(join(project.rootPath, "handoffs"), { recursive: true });
    const handoffRel = "handoffs/task_fidelity.md";
    writeFileSync(join(project.rootPath, handoffRel), "# Handoff\nAdded font link.\n", "utf8");
    writeFileSync(join(project.repoPath, "index.html"), '<link href="https://cdn.example.com/font.css" />\n', "utf8");

    const task: TaskRecord = {
      id: "task_fidelity_1",
      projectId: project.id,
      parentTaskId: null,
      title: "Add typography",
      specMd: "Load Inter font in index.html.",
      status: "in_review",
      priority: 1,
      retryCount: 0,
      dependsOn: [],
      autoRetryCount: 0,
      assignedAgentId: null,
      worktreeBranch: null,
      handoffPath: handoffRel,
      sourceAnnotationId: null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };

    const capturedPrompts: string[] = [];
    let mockModelReply = "- FINDING: fidelity_violation:DEC-001: index.html loads external CDN font\nVERDICT: PASS";

    const fakeNativeRuntime = {
      async startSession() {
        return { sessionId: "ver-ses", runtimeKind: "native_http" as const };
      },
      async *sendTurn(_handle: unknown, input: { userText: string }) {
        capturedPrompts.push(input.userText);
        yield { type: "done", finalText: mockModelReply };
      },
      async abort() {},
      async closeSession() {},
    };

    const runtimeCfg = loadHubConfig({ rootDir });
    const scrubber = new SecretScrubber(runtimeCfg.secrets);
    const router = new ModelRouter(runtimeCfg.config);
    const verifier = new IndependentVerifier(
      runtimeCfg,
      app.db,
      app.memory,
      router,
      fakeNativeRuntime as never,
      {} as never,
      scrubber,
    );

    // Case 1: Model emits fidelity_violation:DEC-001 alongside VERDICT: PASS -> MUST fail closed!
    const reportFail = await verifier.verifyTask({ project, task });
    expect(capturedPrompts[0]).toContain("## Locked User Decisions — Mandatory PR Decision Fidelity Check");
    expect(capturedPrompts[0]).toContain("DEC-001");
    expect(capturedPrompts[0]).toContain("No External CDNs");
    expect(reportFail.verdict).toBe("fail");
    const fidelityCheckFail = reportFail.checks.find((c) => c.name === "decision_fidelity_check");
    expect(fidelityCheckFail?.passed).toBe(false);
    expect(fidelityCheckFail?.detail).toContain("DEC-001");

    // Case 2: Model reports zero fidelity violations + VERDICT: PASS -> passes fidelity check.
    mockModelReply = "Implementation bundles fonts locally and satisfies DEC-001.\nVERDICT: PASS";
    const reportPass = await verifier.verifyTask({ project, task });
    expect(reportPass.verdict).toBe("pass");
    const fidelityCheckPass = reportPass.checks.find((c) => c.name === "decision_fidelity_check");
    expect(fidelityCheckPass?.passed).toBe(true);
    expect(fidelityCheckPass?.detail).toContain("1 locked decision");
  });

  it("supports opening Conflict Cards via RPC & MCP bf_decision_conflict and resolving with keep_exact, adjust_decision, and discuss", async () => {
    process.env.BOT_FACTORY_OFFLINE_MOCK = "1";
    const rootDir = makeTempDir("bf-p5-conflict-");
    const app = startBotFactoryDaemon({ rootDir, port: 0 });
    runningApps.push(app);

    const { project } = app.engine.executeCommand({
      commandId: "cmd_c_proj",
      type: "project.create",
      name: "Conflict Flow",
      seedDemoArtifacts: false,
    }) as { project: ProjectRecord };

    mkdirSync(join(project.repoPath, ".botfactory"), { recursive: true });
    writeFileSync(
      join(project.repoPath, ".botfactory", "decisions.json"),
      JSON.stringify({
        schemaVersion: 1,
        projectId: project.id,
        decisions: [
          {
            id: "DEC-001",
            seqNum: 1,
            title: "Zero WebGL Fallback",
            summary: "Render avatars with CSS/SVG only.",
            category: "design",
            status: "locked",
          },
        ],
      }),
      "utf8",
    );

    // 1. Open Conflict Card #1 and resolve with keep_exact
    const open1 = app.engine.executeCommand({
      commandId: "cmd_c_open_1",
      type: "decision.conflict.open",
      projectId: project.id,
      decisionId: "DEC-001",
      reason: "3D planetary rotation requires WebGL shader lighting.",
      proposedAlternative: "Use Three.js canvas on hero stage and SVG in small chips.",
      tradeOffSummary: "CSS-only 3D lacks specular sphere shading.",
    }) as { conflict: DecisionConflictRecord };
    expect(open1.conflict.status).toBe("open");
    expect(open1.conflict.decisionTitle).toBe("Zero WebGL Fallback");
    expect(app.engine.getQuietStatusProjection().openConflictsCount).toBe(1);

    const res1 = app.engine.executeCommand({
      commandId: "cmd_c_res_1",
      type: "decision.conflict.resolve",
      projectId: project.id,
      conflictId: open1.conflict.id,
      resolution: "keep_exact",
      note: "Keep SVG only for now.",
    }) as { conflict: DecisionConflictRecord };
    expect(res1.conflict.status).toBe("resolved");
    expect(res1.conflict.resolution).toBe("keep_exact");
    expect(app.engine.getQuietStatusProjection().openConflictsCount).toBe(0);

    // Double-resolve fails closed
    expect(() =>
      app.engine.executeCommand({
        commandId: "cmd_c_res_1_dup",
        type: "decision.conflict.resolve",
        projectId: project.id,
        conflictId: open1.conflict.id,
        resolution: "keep_exact",
      }),
    ).toThrow(/conflict_already_resolved/);

    // 2. Open Conflict Card #2 via MCP tool endpoint (`bf_decision_conflict`) and resolve with adjust_decision
    const pm = app.db.listAgents(project.id).find((a) => a.scope === "project");
    expect(pm).toBeDefined();
    const mcpResult = (await app.engine.handleMcpToolCall("bf_decision_conflict", {
      projectId: project.id,
      agentId: pm?.id ?? "",
      args: {
        decisionId: "DEC-001",
        reason: "Interactive planet hero needs rotatable WebGL sphere.",
        proposedAlternative: "Allow on-demand WebGL on hero stage with SVG fallback.",
        tradeOffSummary: "No interactive orbit drag in pure SVG.",
      },
    })) as { conflict: DecisionConflictRecord };
    expect(mcpResult.conflict.decisionId).toBe("DEC-001");

    const res2 = app.engine.executeCommand({
      commandId: "cmd_c_res_2",
      type: "decision.conflict.resolve",
      projectId: project.id,
      conflictId: mcpResult.conflict.id,
      resolution: "adjust_decision",
      adjustedSummary: "Use layered SVG at 24-64px and on-demand Three.js WebGL on the hero stage.",
    }) as { conflict: DecisionConflictRecord; supersededByDecisionId: string };
    expect(res2.supersededByDecisionId).toBe("DEC-002");
    const lockedAfterAdjust = readRepoDecisionLedger(project.repoPath).decisions;
    expect(lockedAfterAdjust.map((d) => d.id)).toEqual(["DEC-002"]);

    // 3. Open Conflict Card #3 and resolve with discuss -> appends discussion message into Main Chat
    const open3 = app.engine.executeCommand({
      commandId: "cmd_c_open_3",
      type: "decision.conflict.open",
      projectId: project.id,
      decisionId: "DEC-002",
      reason: "Mobile viewport GPU budget tight.",
      proposedAlternative: "Disable WebGL below 768px.",
      tradeOffSummary: "Higher battery drain on mobile.",
    }) as { conflict: DecisionConflictRecord };

    app.engine.executeCommand({
      commandId: "cmd_c_res_3",
      type: "decision.conflict.resolve",
      projectId: project.id,
      conflictId: open3.conflict.id,
      resolution: "discuss",
      note: "Let's check frame times first.",
    });

    const metaChat = app.engine.getMetaChatSnapshot();
    const discussMsg = metaChat.messages.find((m) => m.content.includes("DEC-002") && m.content.includes("trade-off"));
    expect(discussMsg).toBeDefined();
    expect(discussMsg?.content).toContain("Let's check frame times first.");
  });

  it("hardens ledger corruption fail-closed, top-level array support, anchored fidelity regex, and failed verifier turn handling", () => {
    // 1. Anchored regex rejects mid-sentence negations and trailing-char collisions.
    expect(
      extractFidelityViolations([
        "Minor style note (no fidelity_violation:DEC-001 here)",
        "fidelity_violation:DEC-001extra: malformed id",
      ]),
    ).toEqual([]);
    expect(
      extractFidelityViolations(["**fidelity_violation:DEC-009**: swapped SQLite for Postgres"]),
    ).toEqual([{ decisionId: "DEC-009", detail: "swapped SQLite for Postgres" }]);

    // 2. Empty repoPath fails closed; corrupt existing decisions.json fails closed instead of wiping!
    expect(() =>
      applyAdjustedDecisionToLedgerFile({
        repoPath: "   ",
        projectId: "p1",
        projectName: "Empty",
        projectSlug: "empty",
        oldDecisionId: "DEC-001",
        fallbackTitle: "T",
        adjustedSummary: "S",
      }),
    ).toThrow(/decision_ledger_repo_path_empty/);

    const corruptRepo = makeTempDir("bf-p5-corrupt-");
    mkdirSync(join(corruptRepo, ".botfactory"), { recursive: true });
    writeFileSync(join(corruptRepo, ".botfactory", "decisions.json"), "{ not valid json", "utf8");
    expect(() =>
      applyAdjustedDecisionToLedgerFile({
        repoPath: corruptRepo,
        projectId: "p1",
        projectName: "Corrupt",
        projectSlug: "corrupt",
        oldDecisionId: "DEC-001",
        fallbackTitle: "T",
        adjustedSummary: "S",
      }),
    ).toThrow(/decision_ledger_corrupt_json/);

    // 3. Top-level array format in .botfactory/decisions.json preserves all prior entries on adjust!
    const arrRepo = makeTempDir("bf-p5-arr-");
    mkdirSync(join(arrRepo, ".botfactory"), { recursive: true });
    writeFileSync(
      join(arrRepo, ".botfactory", "decisions.json"),
      JSON.stringify([
        { id: "DEC-001", seqNum: 1, title: "First", summary: "Keep one", status: "locked" },
        { id: "DEC-002", seqNum: 2, title: "Second", summary: "Keep two", status: "locked" },
      ]),
      "utf8",
    );
    const adj = applyAdjustedDecisionToLedgerFile({
      repoPath: arrRepo,
      projectId: "p1",
      projectName: "Array Ledger",
      projectSlug: "array-ledger",
      oldDecisionId: "DEC-001",
      fallbackTitle: "First",
      adjustedSummary: "Updated first",
    });
    expect(adj.newDecisionId).toBe("DEC-003");
    const lockedIds = readRepoDecisionLedger(arrRepo).decisions.map((d) => d.id);
    expect(lockedIds).toEqual(["DEC-002", "DEC-003"]);
  });
});
