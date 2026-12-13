import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newId } from "@bot-factory/shared";
import { startBotFactoryDaemon, type BotFactoryApp } from "../apps/daemon/src/index";
import {
  PLAN_DECISIONS_END,
  PLAN_DECISIONS_START,
  mergePlanDecisionsSection,
  writePlanDecisionsSection,
} from "../apps/daemon/src/decisions/planDecisions";

setDefaultTimeout(30_000);

const tempDirs: string[] = [];
const runningApps: BotFactoryApp[] = [];

function makeTempDir(prefix = "bf-w07-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (runningApps.length > 0) {
    try {
      runningApps.pop()?.stop();
    } catch {
      // ignore teardown errors
    }
  }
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

function countBlocks(plan: string): number {
  return (plan.match(new RegExp(PLAN_DECISIONS_START, "g")) ?? []).length;
}

function blockOf(plan: string): string {
  const start = plan.indexOf(PLAN_DECISIONS_START);
  const end = plan.indexOf(PLAN_DECISIONS_END, start);
  expect(start).toBeGreaterThanOrEqual(0);
  expect(end).toBeGreaterThan(start);
  return plan.slice(start, end);
}

describe("W0.5 — one writer owns the Plan.md decisions block", () => {
  it("(a) a decision.lock renders provenance and a second write keeps it", async () => {
    const rootDir = makeTempDir();
    const app = await startBotFactoryDaemon({ rootDir, port: 0 });
    runningApps.push(app);

    const { project } = app.engine.executeCommand({
      commandId: newId("cmd"),
      type: "project.create",
      name: "Plan Block Lab",
      seedDemoArtifacts: false,
    }) as { project: { id: string; repoPath: string } };

    writeFileSync(
      join(project.repoPath, "Plan.md"),
      "# Hand written plan\n\nDo not touch this paragraph.\n",
      "utf8",
    );

    app.engine.executeCommand({
      commandId: newId("cmd"),
      type: "decision.lock",
      projectId: project.id,
      title: "Dark glass surfaces",
      summary: "Surfaces stay translucent and the card radius is 20px.",
      category: "design",
      artifactSnippet: "--radius-card: 20px;",
      userComments: "Keep the idle state completely still",
    });

    const planPath = join(project.repoPath, "Plan.md");
    const afterLock = readFileSync(planPath, "utf8");
    expect(countBlocks(afterLock)).toBe(1);
    expect(afterLock).toContain("# Hand written plan");
    expect(afterLock).toContain("Do not touch this paragraph.");
    const firstBlock = blockOf(afterLock);
    expect(firstBlock).toContain("### DEC-001:");
    expect(firstBlock).toContain("**Provenance:**");
    expect(firstBlock).toContain("by=user");
    expect(firstBlock).toContain("source=manual");
    expect(firstBlock).toContain("Keep the idle state completely still");

    // A second writer used to replace this block with a poorer bullet list. Everything now
    // goes through the one writer, so a choice-card decision lands beside the locked one.
    writePlanDecisionsSection(
      planPath,
      [
        {
          id: "DEC-001",
          title: "Dark glass surfaces",
          summary: "Surfaces stay translucent and the card radius is 20px.",
          category: "design",
          status: "locked",
          provenance: ["by=user", "source=manual"],
          artifactSnippet: "--radius-card: 20px;",
          userComments: "Keep the idle state completely still",
        },
        {
          id: "DEC-002",
          title: "Design sprint round (A: Glass)",
          summary: "Selected A: Glass for the sprint round.",
          category: "design",
          status: "locked",
          provenance: ["by=user", "source=choice_widget", "ref=choice_sprint_1"],
        },
      ],
      { planTitle: "Plan — Plan Block Lab" },
    );

    const afterSprint = readFileSync(planPath, "utf8");
    expect(countBlocks(afterSprint)).toBe(1);
    const sprintBlock = blockOf(afterSprint);
    // The earlier decision keeps its provenance lines and its user note.
    expect(sprintBlock).toContain("### DEC-001:");
    expect(sprintBlock).toContain("**Provenance:**");
    expect(sprintBlock).toContain("Keep the idle state completely still");
    // The sprint decision is listed with provenance too, not as a bare bullet.
    expect(sprintBlock).toContain("### DEC-002:");
    expect(sprintBlock).toContain("source=choice_widget");
    expect(sprintBlock).not.toContain("- **DEC-001** (");
  });

  it("(b) a second decision.lock keeps the block single and the earlier decisions present", async () => {
    const rootDir = makeTempDir();
    const app = await startBotFactoryDaemon({ rootDir, port: 0 });
    runningApps.push(app);

    const { project } = app.engine.executeCommand({
      commandId: newId("cmd"),
      type: "project.create",
      name: "Plan Repeat Lab",
      seedDemoArtifacts: false,
    }) as { project: { id: string; repoPath: string } };

    for (const title of ["First canon", "Second canon"]) {
      app.engine.executeCommand({
        commandId: newId("cmd"),
        type: "decision.lock",
        projectId: project.id,
        title,
        summary: `${title} summary.`,
        category: "architecture",
      });
    }

    const plan = readFileSync(join(project.repoPath, "Plan.md"), "utf8");
    expect(countBlocks(plan)).toBe(1);
    const block = blockOf(plan);
    expect(block).toContain("### DEC-001:");
    expect(block).toContain("### DEC-002:");
    expect(block).toContain("source=manual");
    expect(block.indexOf("DEC-001")).toBeLessThan(block.indexOf("DEC-002"));
  });

  it("(c) the writer collapses duplicate blocks and keeps surrounding prose", () => {
    const handWritten = "# Plan\n\nIntro paragraph.\n";
    const first = mergePlanDecisionsSection(handWritten, [
      { id: "DEC-001", title: "One", summary: "First.", category: "core", provenance: ["by=user", "source=manual"] },
    ]);
    const second = mergePlanDecisionsSection(first, [
      { id: "DEC-001", title: "One", summary: "First.", category: "core", provenance: ["by=user", "source=manual"] },
      { id: "DEC-002", title: "Two", summary: "Second.", category: "core", provenance: ["by=user", "source=manual"] },
    ]);
    // Simulate a document that collected a second managed block.
    const withDuplicate = `${second.trim()}\n\n${blockOf(second)}${PLAN_DECISIONS_END}\n`;
    const collapsed = mergePlanDecisionsSection(withDuplicate, [
      { id: "DEC-001", title: "One", summary: "First.", category: "core" },
      { id: "DEC-002", title: "Two", summary: "Second.", category: "core" },
    ]);

    expect(countBlocks(withDuplicate)).toBe(2);
    expect(countBlocks(collapsed)).toBe(1);
    expect(collapsed).toContain("Intro paragraph.");
    expect(collapsed).toContain("### DEC-001:");
    expect(collapsed).toContain("### DEC-002:");
  });

  it("(d) a start marker without an end marker is refused and the file stays byte-identical", () => {
    const repoDir = makeTempDir();
    const planPath = join(repoDir, "Plan.md");
    const broken = `# Plan\n\nIntro.\n\n${PLAN_DECISIONS_START}\n## Locked Decisions\n### DEC-001: half a block\n`;
    writeFileSync(planPath, broken, "utf8");

    expect(() =>
      writePlanDecisionsSection(planPath, [{ id: "DEC-002", title: "Two", summary: "Second.", category: "core" }]),
    ).toThrow("plan_marker_unbalanced:start_without_end");
    expect(readFileSync(planPath, "utf8")).toBe(broken);
  });

  it("(e) a read-only Plan.md fails loudly, keeps its bytes and leaves no temp file", () => {
    const repoDir = makeTempDir();
    const planPath = join(repoDir, "Plan.md");
    const original = "# Plan\n\nHand written and protected.\n";
    writeFileSync(planPath, original, "utf8");
    chmodSync(planPath, 0o444);

    let thrown: unknown = null;
    try {
      writePlanDecisionsSection(planPath, [{ id: "DEC-001", title: "One", summary: "First.", category: "core" }]);
    } catch (err) {
      thrown = err;
    }
    chmodSync(planPath, 0o666);

    expect(thrown instanceof Error ? thrown.message : String(thrown)).toContain("plan_write_failed");
    expect(readFileSync(planPath, "utf8")).toBe(original);
    expect(readdirSync(repoDir).filter((name) => name.includes(".tmp-"))).toEqual([]);
  });
});
