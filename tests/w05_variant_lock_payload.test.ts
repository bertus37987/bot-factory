import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DecisionRecordSchema, newId } from "@bot-factory/shared";
import {
  buildVariantLockArtifactSnippet,
  buildVariantMixDecisionSummary,
  VARIANT_LOCK_SNIPPET_BUDGET,
  VARIANT_LOCK_SUMMARY_BUDGET,
  type VariantPinNote,
} from "../apps/daemon/src/browser/variantRouter";
import { startBotFactoryDaemon, type BotFactoryApp } from "../apps/daemon/src/index";

setDefaultTimeout(30_000);

const tempDirs: string[] = [];
const apps: BotFactoryApp[] = [];

function makeTempDir(prefix = "bf-w05-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (apps.length > 0) {
    try {
      apps.pop()?.stop();
    } catch {
      // ignore
    }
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

const LONG_COMMENT =
  "The card padding here is too tight and the border radius fights the header bar; the accent button " +
  "looks muddy against the dark glass and the icon set is inconsistent with the nav we already locked. ";

function makePins(count: number, comment: string): VariantPinNote[] {
  return Array.from({ length: count }, (_, i) => ({
    variantIndex: (i % 4) + 1,
    tool: "region" as const,
    x: 100 + i,
    y: 200 + i,
    comment: `Pin ${i}: ${comment}`,
  }));
}

describe("W0.3 — Mix & Lock payload is stored whole or refused, never corrupted", () => {
  it("builds a valid JSON artifact snippet from large pin sets instead of slicing it", () => {
    const pins = makePins(60, LONG_COMMENT);
    const result = buildVariantLockArtifactSnippet({ winningVariant: 2, mixSelections: [], pins });
    expect(result.ok).toBe(true);
    if (!result.ok) throw new Error("unreachable");

    expect(result.snippet.length).toBeLessThanOrEqual(VARIANT_LOCK_SNIPPET_BUDGET);
    const parsed = JSON.parse(result.snippet) as { winningVariant: number; pins: VariantPinNote[] };
    expect(parsed.winningVariant).toBe(2);
    expect(parsed.pins).toHaveLength(60);
    for (const pin of parsed.pins) {
      expect(pin.comment.length).toBeLessThanOrEqual(160);
    }
    expect(result.clampedFields).toBeGreaterThan(0);
  });

  it("refuses a payload that cannot fit and reports its real size", () => {
    const pins = makePins(900, LONG_COMMENT);
    const result = buildVariantLockArtifactSnippet({ winningVariant: 1, mixSelections: [], pins });
    expect(result.ok).toBe(false);
    if (result.ok) throw new Error("unreachable");
    expect(result.error).toBe("variant_lock_payload_too_large");
    expect(result.chars).toBeGreaterThan(result.budgetChars);
    expect(result.budgetChars).toBe(VARIANT_LOCK_SNIPPET_BUDGET);
    expect(result.pins).toBe(900);
  });

  it("keeps the prose summary inside its budget and names the pins it could not list", () => {
    const pins = makePins(60, LONG_COMMENT);
    const summary = buildVariantMixDecisionSummary({ winningVariant: 1, mixSelections: [], pins });
    expect(summary.length).toBeLessThanOrEqual(VARIANT_LOCK_SUMMARY_BUDGET);
    expect(summary).toContain("more pinned in the locked artifact record");
  });

  it("writes a schema-valid, parseable decision for 60 long pins through the live endpoint", async () => {
    process.env.BOT_FACTORY_OFFLINE_MOCK = "1";
    const rootDir = makeTempDir();
    const app = await startBotFactoryDaemon({ rootDir, port: 0 });
    apps.push(app);
    const token = readFileSync(join(rootDir, "system", ".daemon-token"), "utf8").trim();

    const proj = app.engine.executeCommand({
      commandId: newId("cmd"),
      type: "project.create",
      name: "Variant Payload Studio",
      seedDemoArtifacts: false,
    } as never) as { project: { id: string; repoPath: string } };

    const pins = makePins(60, LONG_COMMENT);
    const res = await fetch(`http://127.0.0.1:${app.port}/api/projects/${proj.project.id}/variants/lock`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-bf-token": token },
      body: JSON.stringify({ title: "60 pins", winningVariant: 1, mixSelections: [], pins }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; decisionId: string };
    expect(body.ok).toBe(true);

    const locked = app.engine.executeCommand({
      commandId: newId("cmd"),
      type: "decision.list",
      projectId: proj.project.id,
    } as never) as { decisions: Array<Record<string, unknown>> };
    expect(locked.decisions).toHaveLength(1);

    const decision = locked.decisions[0]!;
    const parsedRecord = DecisionRecordSchema.safeParse(decision);
    if (!parsedRecord.success) {
      throw new Error(`decision record violates its own schema: ${parsedRecord.error.message}`);
    }
    expect(parsedRecord.data.summary.length).toBeLessThanOrEqual(4000);

    const snippet = String(decision.artifactSnippet ?? "");
    expect(snippet.length).toBeGreaterThan(11_500);
    const structured = JSON.parse(snippet) as { pins: VariantPinNote[] };
    expect(structured.pins).toHaveLength(60);

    const ledger = JSON.parse(readFileSync(join(proj.project.repoPath, ".botfactory", "decisions.json"), "utf8")) as {
      decisions: Array<{ id: string; artifactSnippet?: string | null }>;
    };
    const ledgerEntry = ledger.decisions[0];
    expect(ledgerEntry?.id).toBe(body.decisionId);
    expect(JSON.parse(String(ledgerEntry?.artifactSnippet ?? ""))).toHaveProperty("pins");
  });

  it("refuses an oversized payload with 413 and writes nothing", async () => {
    process.env.BOT_FACTORY_OFFLINE_MOCK = "1";
    const rootDir = makeTempDir();
    const app = await startBotFactoryDaemon({ rootDir, port: 0 });
    apps.push(app);
    const token = readFileSync(join(rootDir, "system", ".daemon-token"), "utf8").trim();

    const proj = app.engine.executeCommand({
      commandId: newId("cmd"),
      type: "project.create",
      name: "Oversized Payload Studio",
      seedDemoArtifacts: false,
    } as never) as { project: { id: string; repoPath: string } };

    writeFileSync(join(proj.project.repoPath, "Plan.md"), "# Plan\n", "utf8");

    const res = await fetch(`http://127.0.0.1:${app.port}/api/projects/${proj.project.id}/variants/lock`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-bf-token": token },
      body: JSON.stringify({ winningVariant: 1, mixSelections: [], pins: makePins(900, LONG_COMMENT) }),
    });
    expect(res.status).toBe(413);
    const body = (await res.json()) as { ok: boolean; error: string; chars: number; budgetChars: number };
    expect(body.ok).toBe(false);
    expect(body.error).toBe("variant_lock_payload_too_large");
    expect(body.chars).toBeGreaterThan(body.budgetChars);

    const locked = app.engine.executeCommand({
      commandId: newId("cmd"),
      type: "decision.list",
      projectId: proj.project.id,
    } as never) as { decisions: unknown[] };
    expect(locked.decisions).toHaveLength(0);
    const plan = readFileSync(join(proj.project.repoPath, "Plan.md"), "utf8");
    expect(plan).toBe("# Plan\n");
  });
});
