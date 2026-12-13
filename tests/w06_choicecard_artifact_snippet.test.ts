import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newId, type ChoiceCardRecord } from "@bot-factory/shared";
import {
  buildChoiceCardArtifactSnippet,
  DECISION_ARTIFACT_SNIPPET_BUDGET,
} from "../apps/daemon/src/decisions/artifactSnippet";
import { startBotFactoryDaemon, type BotFactoryApp } from "../apps/daemon/src/index";

setDefaultTimeout(30_000);

const tempDirs: string[] = [];
const runningApps: BotFactoryApp[] = [];

function makeTempDir(prefix = "bf-w06-"): string {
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

const CODE_BLOCK = ".card {\n  border-radius: 20px;\n  background: rgba(18, 20, 28, 0.72);\n}\n";

function makeTokens(count: number, valueLength: number): Record<string, string> {
  const tokens: Record<string, string> = {};
  for (let i = 0; i < count; i++) {
    tokens[`--token-${i}`] = `${"x".repeat(Math.max(0, valueLength - 5))}${String(i).padStart(5, "0")}`;
  }
  return tokens;
}

describe("W0.4 — the ChoiceCard decision snippet is stored whole or refused, never cut", () => {
  it("keeps the token JSON intact and gives the code the elastic budget", () => {
    const tokens = makeTokens(50, 200);
    const longCode = CODE_BLOCK.repeat(400);
    const result = buildChoiceCardArtifactSnippet({ extractedCode: longCode, tokens });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("unreachable");

    const snippet = result.snippet ?? "";
    expect(snippet.length).toBeLessThanOrEqual(DECISION_ARTIFACT_SNIPPET_BUDGET);
    // The JSON is present verbatim, so nothing was cut inside it.
    expect(snippet.includes(JSON.stringify(tokens, null, 2))).toBe(true);
    // The code is the part that yields, and the result says so.
    expect(snippet.startsWith(CODE_BLOCK)).toBe(true);
    expect(snippet.length).toBeLessThan(longCode.length);
    expect(result.clampedFields).toBeGreaterThan(0);
  });

  it("clamps oversized token values and refuses a token set that cannot fit", () => {
    const clamped = buildChoiceCardArtifactSnippet({
      extractedCode: null,
      tokens: { "--radius-card": "y".repeat(5_000) },
    });
    expect(clamped.ok).toBe(true);
    if (!clamped.ok) throw new Error("unreachable");
    const parsed = JSON.parse(clamped.snippet ?? "{}") as Record<string, string>;
    expect(parsed["--radius-card"]?.length).toBe(2_000);
    expect(clamped.clampedFields).toBe(1);

    const oversized = buildChoiceCardArtifactSnippet({
      extractedCode: null,
      tokens: makeTokens(40, 2_000),
    });
    expect(oversized.ok).toBe(false);
    if (oversized.ok) throw new Error("unreachable");
    expect(oversized.error).toBe("choice_card_artifact_snippet_too_large");
    expect(oversized.chars).toBeGreaterThan(oversized.budgetChars);
  });

  it("stores a complete token block on a real answer instead of slicing it", async () => {
    const rootDir = makeTempDir();
    const app = await startBotFactoryDaemon({ rootDir, port: 0 });
    runningApps.push(app);

    const { project } = app.engine.executeCommand({
      commandId: newId("cmd"),
      type: "project.create",
      name: "Choice Snippet Lab",
      seedDemoArtifacts: false,
    }) as { project: { id: string } };

    const tokens = makeTokens(50, 200);
    const codeSnippet = CODE_BLOCK.repeat(400).slice(0, 12_000);
    const created = app.engine.executeCommand({
      commandId: newId("cmd"),
      type: "choice_card.create",
      projectId: project.id,
      title: "Dark glass card variants",
      prompt: "Which surface should we lock?",
      options: [
        { id: "A", kind: "text", label: "Glass card", codeSnippet, tokens },
        { id: "B", kind: "text", label: "Flat card" },
      ],
    }) as { card: ChoiceCardRecord };

    app.engine.executeCommand({
      commandId: newId("cmd"),
      type: "choice_card.respond",
      cardId: created.card.id,
      selectedOptionIds: ["A"],
    });

    const decisions = app.engine.executeCommand({
      commandId: newId("cmd"),
      type: "decision.list",
      projectId: project.id,
    }) as { decisions: Array<{ id: string; artifactSnippet: string | null }> };

    expect(decisions.decisions).toHaveLength(1);
    const snippet = decisions.decisions[0]?.artifactSnippet ?? "";
    // 12 000 characters of code plus the token block overflows the old 11 500 slice.
    expect(snippet.length).toBeGreaterThan(11_500);
    expect(snippet.length).toBeLessThanOrEqual(DECISION_ARTIFACT_SNIPPET_BUDGET);
    expect(snippet.includes(JSON.stringify(tokens, null, 2))).toBe(true);
    expect(snippet.startsWith(".card {")).toBe(true);
  });

  it("refuses an answer whose token block cannot fit and leaves the card open", async () => {
    const rootDir = makeTempDir();
    const app = await startBotFactoryDaemon({ rootDir, port: 0 });
    runningApps.push(app);

    const { project } = app.engine.executeCommand({
      commandId: newId("cmd"),
      type: "project.create",
      name: "Oversized Choice Lab",
      seedDemoArtifacts: false,
    }) as { project: { id: string } };

    const created = app.engine.executeCommand({
      commandId: newId("cmd"),
      type: "choice_card.create",
      projectId: project.id,
      title: "Too many tokens",
      prompt: "This card carries more tokens than a decision record can hold.",
      options: [
        { id: "A", kind: "text", label: "Huge token set", tokens: makeTokens(280, 240) },
        { id: "B", kind: "text", label: "Plain" },
      ],
    }) as { card: ChoiceCardRecord };

    let thrown: unknown = null;
    try {
      app.engine.executeCommand({
        commandId: newId("cmd"),
        type: "choice_card.respond",
        cardId: created.card.id,
        selectedOptionIds: ["A"],
      });
    } catch (err) {
      thrown = err;
    }

    expect(thrown instanceof Error ? thrown.message : String(thrown)).toContain(
      "choice_card_artifact_snippet_too_large",
    );
    // Nothing was frozen: the card is still answerable and no decision exists.
    const card = app.engine.getMetaChatSnapshot().choiceCards.find((c) => c.id === created.card.id);
    expect(card?.status).toBe("open");
    const decisions = app.engine.executeCommand({
      commandId: newId("cmd"),
      type: "decision.list",
      projectId: project.id,
    }) as { decisions: unknown[] };
    expect(decisions.decisions).toHaveLength(0);
  });
});
