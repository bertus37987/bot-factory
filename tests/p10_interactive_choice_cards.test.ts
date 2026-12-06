import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newId, type ChoiceCardRecord } from "@bot-factory/shared";
import { startBotFactoryDaemon, type BotFactoryApp } from "../apps/daemon/src/index";
import { MAIN_MANAGER_TOOL_DEFS, TEAM_LEAD_TOOL_DEFS } from "../apps/daemon/src/orchestration/agentTools";
import {
  buildSandboxedWidgetSrcdoc,
  parseWidgetSnapshotMessage,
  validateSafeImageDataUrl,
  WIDGET_IFRAME_SANDBOX_ATTR,
  WIDGET_SANDBOX_CSP,
} from "../apps/web/src/components/widgetSandbox";

setDefaultTimeout(30_000);

const tempDirs: string[] = [];
const apps: BotFactoryApp[] = [];

function makeTempDir(prefix = "bf-p10-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (apps.length > 0) {
    try {
      apps.pop()?.stop();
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

describe("Phase P10 — Visual & Interactive Choice Cards + Guided Design System Sprint", () => {
  it("enforces strict sandboxed iframe CSP, strips dangerous head tags, and blocks hostile image URLs", () => {
    expect(WIDGET_IFRAME_SANDBOX_ATTR).toBe("allow-scripts");
    expect(WIDGET_IFRAME_SANDBOX_ATTR).not.toContain("allow-same-origin");
    expect(WIDGET_SANDBOX_CSP).toContain("default-src 'none'");
    expect(WIDGET_SANDBOX_CSP).toContain("connect-src 'none'");
    expect(WIDGET_SANDBOX_CSP).toContain("base-uri 'none'");

    const hostileHtml = `<base href="https://evil.example/"><meta http-equiv="refresh" content="0;url=https://evil.example"><div>Hello Widget</div>`;
    const srcdoc = buildSandboxedWidgetSrcdoc({
      cardId: "choice_1</script><script>alert(1)</script>",
      optionId: "A",
      widgetHtml: hostileHtml,
      theme: "dark",
    });

    expect(srcdoc).toContain(`content="${WIDGET_SANDBOX_CSP}"`);
    expect(srcdoc).not.toMatch(/<base\b/i);
    expect(srcdoc).not.toMatch(/http-equiv="refresh"/i);
    expect(srcdoc).not.toContain("choice_1</script>");
    expect(srcdoc).toContain("choice_1\\u003c/script\\u003e");
    expect(srcdoc).toContain("window.BFWidget");
    expect(srcdoc).toContain("<div>Hello Widget</div>");

    // Image URL validator: raster data URLs & local project file paths allowed; SVG/JS/external blocked
    expect(validateSafeImageDataUrl("data:image/png;base64,iVBORw0KGgo=")).toBe("data:image/png;base64,iVBORw0KGgo=");
    expect(validateSafeImageDataUrl("/api/projects/proj_1/file?path=assets/mock.png")).toBe(
      "/api/projects/proj_1/file?path=assets/mock.png",
    );
    expect(validateSafeImageDataUrl("data:image/svg+xml;base64,PHN2Zz48c2NyaXB0Lz48L3N2Zz4=")).toBeNull();
    expect(validateSafeImageDataUrl("javascript:alert(1)")).toBeNull();
    expect(validateSafeImageDataUrl("https://evil.example/tracker.png")).toBeNull();
    expect(validateSafeImageDataUrl("data:image/png;base64,AAA\nBBB")).toBeNull();

    // postMessage parser validates cardId and clamps height
    expect(parseWidgetSnapshotMessage({ type: "bf_widget_snapshot", cardId: "wrong", optionId: "A" }, "c1")).toBeNull();
    const parsed = parseWidgetSnapshotMessage(
      { type: "bf_widget_snapshot", cardId: "c1", optionId: "A", textSummary: "  Button   Clicked ", height: 999 },
      "c1",
    );
    expect(parsed).toEqual({
      cardId: "c1",
      optionId: "A",
      textSummary: "Button Clicked",
      height: 280,
    });
  });

  it("creates and answers visual Choice Cards, enforces validation/idempotency, freezes snapshots, and writes DEC-NNN to repo", async () => {
    process.env.BOT_FACTORY_OFFLINE_MOCK = "1";
    const rootDir = makeTempDir("bf-p10-card-");
    const app = await startBotFactoryDaemon({ rootDir, port: 0 });
    apps.push(app);

    const createdProj = app.engine.executeCommand({
      commandId: newId("cmd"),
      type: "project.create",
      name: "Choice Card Studio",
      seedDemoArtifacts: false,
    }) as { project: { id: string; repoPath: string } };
    const project = createdProj.project;

    // Seed hand-written Plan.md prose to prove it is preserved
    writeFileSync(join(project.repoPath, "Plan.md"), "# Hand-Written Roadmap\n\nKeep this section intact.\n", "utf8");

    const created = app.engine.executeCommand({
      commandId: newId("cmd"),
      type: "choice_card.create",
      projectId: project.id,
      title: "Hero Surface Material",
      prompt: "Select the primary card surface style.",
      category: "design",
      multiSelect: false,
      options: [
        {
          id: "A",
          label: "Dark Glass",
          description: "Obsidian backdrop blur with specular 1px border",
          kind: "widget",
          widgetHtml: "<div>Dark Glass Card</div>",
          tokens: { "--surface-bg": "rgba(18,20,28,0.72)", "--radius-card": "20px" },
          codeSnippet: ".card { border-radius: 20px; }",
        },
        {
          id: "B",
          label: "Matte Slate",
          description: "Opaque graphite surface",
          kind: "text",
          tokens: { "--surface-bg": "#151922", "--radius-card": "12px" },
        },
      ],
    }) as { card: ChoiceCardRecord };

    expect(created.card.status).toBe("open");
    expect(app.engine.getMetaChatSnapshot().choiceCards).toHaveLength(1);

    // Single-select rejects 2 options
    expect(() =>
      app.engine.executeCommand({
        commandId: newId("cmd"),
        type: "choice_card.respond",
        cardId: created.card.id,
        selectedOptionIds: ["A", "B"],
      }),
    ).toThrow("choice_card_single_select_only");

    // Invalid option ID rejected
    expect(() =>
      app.engine.executeCommand({
        commandId: newId("cmd"),
        type: "choice_card.respond",
        cardId: created.card.id,
        selectedOptionIds: ["Z"],
      }),
    ).toThrow("invalid_choice_option_id:Z");

    const respondCmdId = newId("cmd");
    const answered = app.engine.executeCommand({
      commandId: respondCmdId,
      type: "choice_card.respond",
      cardId: created.card.id,
      selectedOptionIds: ["A"],
      commentsByOption: { A: "Use 20px radius and crisp 1px top highlight" },
      customReply: "Keep idle panels zero-motion",
      frozenSnapshots: { A: "Dark Glass Card (interactive state)" },
    }) as { card: ChoiceCardRecord };

    expect(answered.card.status).toBe("answered");
    expect(answered.card.response?.selectedOptionIds).toEqual(["A"]);
    expect(answered.card.response?.decisionId).toBe("DEC-001");
    expect(answered.card.response?.extractedTokens).toEqual({
      "--surface-bg": "rgba(18,20,28,0.72)",
      "--radius-card": "20px",
    });
    expect(answered.card.response?.extractedCode).toBe(".card { border-radius: 20px; }");
    expect(answered.card.response?.frozenSnapshots.A).toBe("Dark Glass Card (interactive state)");

    // Replay with same commandId returns cached result idempotently
    const replayed = app.engine.executeCommand({
      commandId: respondCmdId,
      type: "choice_card.respond",
      cardId: created.card.id,
      selectedOptionIds: ["A"],
    }) as { card: ChoiceCardRecord };
    expect(replayed.card.response?.decisionId).toBe("DEC-001");

    // New commandId cannot re-answer an already-frozen card
    expect(() =>
      app.engine.executeCommand({
        commandId: newId("cmd"),
        type: "choice_card.respond",
        cardId: created.card.id,
        selectedOptionIds: ["B"],
      }),
    ).toThrow("choice_card_already_answered");

    // Verify repo-native .botfactory/decisions.json & Plan.md preservation
    const ledger = JSON.parse(readFileSync(join(project.repoPath, ".botfactory", "decisions.json"), "utf8")) as {
      decisions: Array<{ id: string; sourceKind: string; sourceRef: string }>;
    };
    expect(ledger.decisions).toHaveLength(1);
    expect(ledger.decisions[0]?.id).toBe("DEC-001");
    expect(ledger.decisions[0]?.sourceKind).toBe("choice_widget");
    expect(ledger.decisions[0]?.sourceRef).toBe(created.card.id);

    const planMd = readFileSync(join(project.repoPath, "Plan.md"), "utf8");
    expect(planMd).toContain("# Hand-Written Roadmap");
    expect(planMd).toContain("Keep this section intact.");
    expect(planMd).toContain("DEC-001");
  });

  it("runs a full 5-round Guided Design System Sprint and compiles repo-native CSS & JSON tokens", async () => {
    process.env.BOT_FACTORY_OFFLINE_MOCK = "1";
    const rootDir = makeTempDir("bf-p10-sprint-");
    const app = await startBotFactoryDaemon({ rootDir, port: 0 });
    apps.push(app);

    const createdProj = app.engine.executeCommand({
      commandId: newId("cmd"),
      type: "project.create",
      name: "Sprint Tokens Repo",
      seedDemoArtifacts: false,
    }) as { project: { id: string; repoPath: string } };
    const project = createdProj.project;

    const started = app.engine.executeCommand({
      commandId: newId("cmd"),
      type: "design_sprint.start",
      projectId: project.id,
    }) as { sprintId: string; card: ChoiceCardRecord };

    expect(started.card.sprintStep).toBe("layout");
    expect(started.card.sprintStepIndex).toBe(0);
    expect(started.card.sprintTotalSteps).toBe(5);

    const expectedSteps = ["layout", "typography", "surfaces", "buttons", "data"] as const;
    const picks = ["A", "A", "A", "B", "A"] as const;
    let currentCard: ChoiceCardRecord | null = started.card;
    let finalCompiled: { cssPath: string; jsonPath: string; tokenCount: number } | null = null;

    for (let i = 0; i < expectedSteps.length; i++) {
      expect(currentCard).not.toBeNull();
      const cardForRound = currentCard;
      const pick = picks[i] ?? "A";
      if (!cardForRound) throw new Error("missing_round_card");
      expect(cardForRound.sprintStep).toBe(expectedSteps[i] ?? null);
      const res = app.engine.executeCommand({
        commandId: newId("cmd"),
        type: "choice_card.respond",
        cardId: cardForRound.id,
        selectedOptionIds: [pick],
        commentsByOption: { [pick]: `Approved round ${i + 1}` },
      }) as {
        card: ChoiceCardRecord;
        nextCard: ChoiceCardRecord | null;
        compiledTokens: { cssPath: string; jsonPath: string; tokenCount: number } | null;
      };

      expect(res.card.status).toBe("answered");
      expect(res.card.response?.decisionId).toBe(`DEC-00${i + 1}`);
      if (i < expectedSteps.length - 1) {
        expect(res.nextCard).not.toBeNull();
        currentCard = res.nextCard;
      } else {
        expect(res.nextCard).toBeNull();
        finalCompiled = res.compiledTokens;
      }
    }

    expect(finalCompiled).not.toBeNull();
    expect(finalCompiled?.tokenCount ?? 0).toBeGreaterThanOrEqual(12);
    expect(existsSync(join(project.repoPath, ".botfactory", "design-tokens.css"))).toBe(true);
    expect(existsSync(join(project.repoPath, ".botfactory", "design-tokens.json"))).toBe(true);

    const tokensCss = readFileSync(join(project.repoPath, ".botfactory", "design-tokens.css"), "utf8");
    expect(tokensCss).toContain("--layout-rail-width: 56px;");
    expect(tokensCss).toContain("--radius-card: 20px;");
    expect(tokensCss).toContain("--radius-control: 6px;");
    expect(tokensCss).toContain("--data-card-style: tabular-kpi;");

    const ledger = JSON.parse(readFileSync(join(project.repoPath, ".botfactory", "decisions.json"), "utf8")) as {
      decisions: Array<{ id: string }>;
    };
    expect(ledger.decisions.map((d) => d.id)).toEqual(["DEC-001", "DEC-002", "DEC-003", "DEC-004", "DEC-005"]);
  });

  it("returns the newest 30 choice cards in chronological order when >30 cards exist", async () => {
    process.env.BOT_FACTORY_OFFLINE_MOCK = "1";
    const rootDir = makeTempDir("bf-p10-order-");
    const app = await startBotFactoryDaemon({ rootDir, port: 0 });
    apps.push(app);

    for (let i = 1; i <= 32; i++) {
      app.engine.executeCommand({
        commandId: newId("cmd"),
        type: "choice_card.create",
        title: `Card ${i}`,
        prompt: `Prompt ${i}`,
        options: [
          { id: "A", label: "Opt A", kind: "text" },
          { id: "B", label: "Opt B", kind: "text" },
        ],
      });
    }

    const snap = app.engine.getMetaChatSnapshot().choiceCards;
    expect(snap).toHaveLength(30);
    expect(snap[0]?.title).toBe("Card 3");
    expect(snap[29]?.title).toBe("Card 32");
  });

  it("registers bf_choice_card_present and bf_design_sprint_start tools for Main Agent and Team Lead", () => {
    const mainNames = MAIN_MANAGER_TOOL_DEFS.map((t) => t.name);
    const leadNames = TEAM_LEAD_TOOL_DEFS.map((t) => t.name);
    expect(mainNames).toContain("bf_choice_card_present");
    expect(mainNames).toContain("bf_design_sprint_start");
    expect(leadNames).toContain("bf_choice_card_present");
    expect(leadNames).toContain("bf_design_sprint_start");
  });
});
