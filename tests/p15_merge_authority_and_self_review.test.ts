import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newId, type BotSelfReviewRecord, type ProjectMergePolicy, type VerificationReportRecord } from "@bot-factory/shared";
import { loadHubConfig, SecretScrubber } from "../apps/daemon/src/config";
import { type BotFactoryApp, startBotFactoryDaemon } from "../apps/daemon/src/index";
import { PersonaSelfReviewLoop } from "../apps/daemon/src/memory/selfReviewLoop";
import { defaultProjectMergePolicy, evaluateMergeAuthority } from "../apps/daemon/src/orchestration/mergeAuthority";

const cleanupDirs: string[] = [];
const runningApps: BotFactoryApp[] = [];

afterEach(() => {
  while (runningApps.length > 0) {
    runningApps.pop()?.stop();
  }
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop();
    if (!dir) continue;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore Windows lock
    }
  }
});

function makePassingReport(overrides?: Partial<VerificationReportRecord>): VerificationReportRecord {
  return {
    id: newId("ver"),
    projectId: "proj_1",
    targetKind: "task",
    targetId: "task_1",
    authorAgentId: "agent_author",
    authorProvider: "anthropic",
    verifierAgentId: "agent_ver",
    verifierSessionId: "ses_ver",
    verifierProvider: "openai",
    verifierModel: "gpt-5",
    crossFamily: true,
    verdict: "pass",
    summary: "All checks green",
    findings: [],
    checks: [{ name: "bun test", passed: true, detail: "ok" }],
    createdAt: Date.now(),
    ...overrides,
  };
}

describe("Phase P15 — Autonomous PR Merge Authority & Persona Self-Review Pruning Loop", () => {
  test("evaluates review_team, single_bot, pm, and manual merge authority modes deterministically", () => {
    const basePolicy = defaultProjectMergePolicy("proj_1");
    const cleanPass = makePassingReport();

    // Default policy has autoMergeOnPass=false so legacy flows stay opt-in
    expect(evaluateMergeAuthority(basePolicy, cleanPass).authorized).toBe(false);

    // Manual never auto-merges even if autoMergeOnPass were true
    expect(
      evaluateMergeAuthority({ ...basePolicy, mode: "manual", autoMergeOnPass: true }, cleanPass),
    ).toEqual({ authorized: false, reason: "merge_authority_manual_only" });

    // review_team requires clean checks and zero findings
    expect(
      evaluateMergeAuthority({ ...basePolicy, mode: "review_team", autoMergeOnPass: true }, cleanPass),
    ).toEqual({ authorized: true, reason: "authorized_by_review_team" });
    expect(
      evaluateMergeAuthority(
        { ...basePolicy, mode: "review_team", autoMergeOnPass: true },
        makePassingReport({ findings: ["Minor lint warning"] }),
      ).authorized,
    ).toBe(false);
    expect(
      evaluateMergeAuthority(
        { ...basePolicy, mode: "review_team", autoMergeOnPass: true, requireCleanChecks: true },
        makePassingReport({ checks: [{ name: "bun test", passed: false, detail: "fail" }] }),
      ).authorized,
    ).toBe(false);

    // single_bot authorizes on passing verifier report even with non-blocking notes
    expect(
      evaluateMergeAuthority(
        { ...basePolicy, mode: "single_bot", autoMergeOnPass: true },
        makePassingReport({ findings: ["Non-blocking note"] }),
      ),
    ).toEqual({ authorized: true, reason: "authorized_by_single_bot_verifier" });

    // pm authorizes when PM oversight approves and blocks when explicitly declined
    expect(
      evaluateMergeAuthority({ ...basePolicy, mode: "pm", autoMergeOnPass: true }, cleanPass, {
        pmApproved: true,
        pmApprovedAt: cleanPass.createdAt + 1,
      }),
    ).toEqual({ authorized: true, reason: "authorized_by_pm" });
    // A PM approval with no timestamp is not a real approval
    expect(
      evaluateMergeAuthority({ ...basePolicy, mode: "pm", autoMergeOnPass: true }, cleanPass, { pmApproved: true }),
    ).toEqual({ authorized: false, reason: "pm_approval_missing_timestamp" });
    expect(
      evaluateMergeAuthority({ ...basePolicy, mode: "pm", autoMergeOnPass: true }, cleanPass, { pmApproved: false }),
    ).toEqual({ authorized: false, reason: "awaiting_pm_approval" });

    // Never authorizes failing or needs_human verdicts
    expect(
      evaluateMergeAuthority(
        { ...basePolicy, mode: "single_bot", autoMergeOnPass: true },
        makePassingReport({ verdict: "fail" }),
      ).authorized,
    ).toBe(false);
  });

  test("persists project merge authority via RPC/REST and auto-merges verified autonomous task on PASS", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bf-p15-merge-"));
    cleanupDirs.push(dir);
    const app = startBotFactoryDaemon({ rootDir: dir, port: 0 });
    runningApps.push(app);
    const cfg = loadHubConfig({ rootDir: dir });
    const headers = { "x-bf-token": cfg.sessionToken, "content-type": "application/json" };

    const created = app.engine.executeCommand({
      commandId: newId("cmd"),
      type: "project.create",
      name: "AutoMerge Lab",
      seedDemoArtifacts: false,
    }) as { project: { id: string; repoPath: string } };

    // Unauthenticated API calls fail closed
    expect((await fetch(`${app.url}/api/projects/${created.project.id}/merge-authority`)).status).toBe(401);

    // Update merge authority to single_bot + autoMergeOnPass=true
    const setRes = app.engine.executeCommand({
      commandId: newId("cmd"),
      type: "project.set_merge_authority",
      projectId: created.project.id,
      mode: "single_bot",
      autoMergeOnPass: true,
      requireCleanChecks: true,
      updatedBy: "main_agent",
    }) as { policy: ProjectMergePolicy };
    expect(setRes.policy.mode).toBe("single_bot");
    expect(setRes.policy.autoMergeOnPass).toBe(true);
    expect(setRes.policy.updatedBy).toBe("main_agent");

    const apiPolRes = await fetch(`${app.url}/api/projects/${created.project.id}/merge-authority`, { headers });
    expect(apiPolRes.status).toBe(200);
    const apiPol = (await apiPolRes.json()) as { ok: boolean; policy: ProjectMergePolicy };
    expect(apiPol.policy.mode).toBe("single_bot");
    expect(apiPol.policy.autoMergeOnPass).toBe(true);

    // Spawn peer bot, commit a real change in its worktree, mark task verified + autonomous, trigger onVerificationCompleted
    const spawned = app.engine.executeCommand({
      commandId: newId("cmd"),
      type: "bot.spawn",
      projectId: created.project.id,
      name: "Mars-AutoMerger",
      scope: "peer",
    }) as { agent: { id: string; worktreePath: string; worktreeBranch: string } };

    const taskRes = app.engine.executeCommand({
      commandId: newId("cmd"),
      type: "task.create",
      projectId: created.project.id,
      title: "Add hello module",
      specMd: "Create hello.txt",
      priority: 1,
    }) as { task: { id: string } };

    writeFileSync(join(spawned.agent.worktreePath, "hello.txt"), "hello auto-merge\n", "utf8");
    const task = app.db.getTask(taskRes.task.id);
    expect(task).not.toBeNull();
    if (!task) return;
    app.db.upsertTask({
      ...task,
      status: "verified",
      assignedAgentId: spawned.agent.id,
      worktreeBranch: spawned.agent.worktreeBranch,
      updatedAt: Date.now(),
    });
    app.engine.getAutonomyLoop().markTaskAutonomous(task.id, created.project.id);
    app.engine.getAutonomyLoop().onVerificationCompleted(
      created.project.id,
      task.id,
      makePassingReport({ projectId: created.project.id, targetId: task.id }),
    );

    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline && app.db.getTask(task.id)?.status !== "merged") {
      await new Promise((r) => setTimeout(r, 50));
    }

    const afterTask = app.db.getTask(task.id);
    expect(afterTask?.status).toBe("merged");
    expect(existsSync(join(created.project.repoPath, "hello.txt"))).toBe(true);
  });

  test("records, deduplicates, scrubs, bounds, and manager-prunes persona-scoped bot self-reviews", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bf-p15-srev-"));
    cleanupDirs.push(dir);
    const app = startBotFactoryDaemon({ rootDir: dir, port: 0 });
    runningApps.push(app);
    const cfg = loadHubConfig({ rootDir: dir });
    const headers = { "x-bf-token": cfg.sessionToken, "content-type": "application/json" };

    const created = app.engine.executeCommand({
      commandId: newId("cmd"),
      type: "project.create",
      name: "SelfReview Lab",
      seedDemoArtifacts: false,
    }) as { project: { id: string } };

    const spawned = app.engine.executeCommand({
      commandId: newId("cmd"),
      type: "bot.spawn",
      projectId: created.project.id,
      name: "Jupiter-Builder",
      scope: "peer",
    }) as { agent: { id: string } };

    // Record a lesson containing a secret bearer token via RPC
    const rec1 = app.engine.executeCommand({
      commandId: newId("cmd"),
      type: "bot.self_review.record",
      projectId: created.project.id,
      agentId: spawned.agent.id,
      category: "verification",
      lesson: "Always run bun install --frozen-lockfile before pushing Bearer sk-secret-token-1234567890123456",
      severity: "medium",
    }) as { review: BotSelfReviewRecord };

    expect(rec1.review.status).toBe("active");
    expect(rec1.review.lesson).not.toContain("sk-secret-token-1234567890123456");

    // Duplicate lesson upgrades severity instead of spamming duplicate rows
    const recDup = app.engine.executeCommand({
      commandId: newId("cmd"),
      type: "bot.self_review.record",
      projectId: created.project.id,
      agentId: spawned.agent.id,
      category: "verification",
      lesson: rec1.review.lesson,
      severity: "high",
    }) as { review: BotSelfReviewRecord };
    expect(recDup.review.id).toBe(rec1.review.id);
    expect(recDup.review.severity).toBe("high");

    // REST API returns active reflections (and fails closed without token)
    expect((await fetch(`${app.url}/api/projects/${created.project.id}/self-reviews`)).status).toBe(401);
    const listRes = await fetch(
      `${app.url}/api/projects/${created.project.id}/self-reviews?agentId=${spawned.agent.id}&status=active`,
      { headers },
    );
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as { reviews: BotSelfReviewRecord[] };
    expect(listJson.reviews).toHaveLength(1);

    // Prompt block formats bounded active lessons <= 1200 chars
    const loop = new PersonaSelfReviewLoop(app.db, new SecretScrubber({}));
    const block = loop.formatActivePromptBlock(created.project.id, spawned.agent.id, 1200);
    expect(block).toContain("Persona Self-Review Guardrails");
    expect(block).toContain("[HIGH/verification]");
    expect(block.length).toBeLessThanOrEqual(1200);

    // Manager-assisted pruning marks lesson pruned and removes it from active prompt block
    const pruned = app.engine.executeCommand({
      commandId: newId("cmd"),
      type: "bot.self_review.prune",
      reviewId: rec1.review.id,
      prunedBy: "Team Lead PM",
      reason: "Superseded by CI lockfile check",
    }) as { review: BotSelfReviewRecord };
    expect(pruned.review.status).toBe("pruned");
    expect(pruned.review.prunedBy).toBe("Team Lead PM");
    expect(loop.formatActivePromptBlock(created.project.id, spawned.agent.id)).toBe("");
  });
});
