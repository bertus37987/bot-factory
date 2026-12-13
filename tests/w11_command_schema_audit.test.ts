import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newId } from "@bot-factory/shared";
import { startBotFactoryDaemon, type BotFactoryApp } from "../apps/daemon/src/index";
import {
  flushCommandSchemaAudit,
  getCommandSchemaAuditReport,
  resetCommandSchemaAudit,
} from "../apps/daemon/src/core/commandSchemaAudit";

setDefaultTimeout(30_000);

const tempDirs: string[] = [];
const runningApps: BotFactoryApp[] = [];

function makeTempDir(prefix = "bf-w11-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  delete process.env.BOT_FACTORY_SCHEMA_AUDIT_DIR;
  resetCommandSchemaAudit();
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

describe("Schritt A — the command schema audit measures without gating", () => {
  it("records valid and invalid commands, never throws, and stays inert when disabled", async () => {
    const auditDir = makeTempDir("bf-w11-audit-");
    const rootDir = makeTempDir();
    process.env.BOT_FACTORY_SCHEMA_AUDIT_DIR = auditDir;
    resetCommandSchemaAudit();

    const app = startBotFactoryDaemon({ rootDir, port: 0 });
    runningApps.push(app);

    app.engine.executeCommand({
      commandId: newId("cmd"),
      type: "project.create",
      name: "Audit Lab",
      seedDemoArtifacts: false,
    } as never);

    // A hand-built command that misses a required field: the audit must note it and let the
    // handler fail on its own terms, instead of throwing from the measurement.
    let thrown: unknown = null;
    try {
      app.engine.executeCommand({
        commandId: newId("cmd"),
        type: "decision.lock",
        projectId: "prj_missing",
        title: "",
        summary: "",
      } as never);
    } catch (err) {
      thrown = err;
    }

    const report = getCommandSchemaAuditReport();
    const okEntry = report.find((entry) => entry.type === "project.create");
    const badEntry = report.find((entry) => entry.type === "decision.lock");
    expect(okEntry?.ok).toBe(true);
    expect(badEntry?.ok).toBe(false);
    expect(badEntry?.issues.join(" ")).toContain("title");
    expect(badEntry?.caller).not.toBeNull();
    // The measurement did not decide the outcome: the handler still failed by itself.
    expect(thrown).not.toBeNull();

    flushCommandSchemaAudit();
    const files = readdirSync(auditDir).filter((name) => name.endsWith(".json"));
    expect(files.length).toBeGreaterThan(0);
    const written = JSON.parse(readFileSync(join(auditDir, files[0]!), "utf8")) as {
      entries: Array<{ type: string }>;
    };
    expect(written.entries.map((entry) => entry.type)).toContain("decision.lock");

    // Disabled: nothing is collected, so production carries no report.
    delete process.env.BOT_FACTORY_SCHEMA_AUDIT_DIR;
    resetCommandSchemaAudit();
    app.engine.executeCommand({
      commandId: newId("cmd"),
      type: "project.create",
      name: "Audit Off",
      seedDemoArtifacts: false,
    } as never);
    expect(getCommandSchemaAuditReport()).toEqual([]);
  });
});
