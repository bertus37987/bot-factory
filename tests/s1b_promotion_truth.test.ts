import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { startBotFactoryDaemon, type BotFactoryApp } from "../apps/daemon/src/index";

setDefaultTimeout(30_000);

const tempDirs: string[] = [];
const runningApps: BotFactoryApp[] = [];

function makeTempDir(prefix = "bf-s1b-"): string {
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

const OLD_PLUGIN = "# Concise Handoff v0\nOld content that must survive a failed promotion.\n";

describe("S1b — a promotion never claims 'promoted' before the bytes landed", () => {
  it("refuses to promote over a locked live file and leaves the record verified", async () => {
    process.env.BOT_FACTORY_OFFLINE_MOCK = "1";
    const rootDir = makeTempDir();
    const app = startBotFactoryDaemon({ rootDir, port: 0 });
    runningApps.push(app);

    const staged = (
      app.engine.executeCommand({
        commandId: "s1b_stage",
        type: "selfmod.propose",
        kind: "plugin",
        targetId: "promotion-truth",
        title: "Promotion truth",
        rationale: "Prove the record never lies about a live file",
        content: "# Concise Handoff v1\nNew content that must not be claimed.\n",
        autoVerify: false,
      }) as { proposal: { id: string; status: string; livePath: string } }
    ).proposal;

    // The live file exists and is read-only, so renaming over it fails and the deferred
    // retry gives up: exactly the state where the record used to claim "promoted".
    mkdirSync(dirname(staged.livePath), { recursive: true });
    writeFileSync(staged.livePath, OLD_PLUGIN, "utf8");
    chmodSync(staged.livePath, 0o444);

    app.engine.executeCommand({ commandId: "s1b_verify", type: "selfmod.verify", proposalId: staged.id });
    await app.core.drainOutboxOnce();
    expect(app.db.getSelfModProposal(staged.id)!.status).toBe("verified");

    let thrown: unknown = null;
    try {
      app.engine.executeCommand({ commandId: "s1b_promote", type: "selfmod.promote", proposalId: staged.id });
    } catch (err) {
      thrown = err;
    } finally {
      chmodSync(staged.livePath, 0o666);
    }

    expect(thrown instanceof Error ? thrown.message : String(thrown)).toContain("selfmod_promotion_not_applied");
    // The live file still holds the old bytes, and the record does not claim otherwise.
    expect(readFileSync(staged.livePath, "utf8")).toBe(OLD_PLUGIN);
    const record = app.db.getSelfModProposal(staged.id)!;
    expect(record.status).toBe("verified");
    expect(record.backupPath ?? null).toBeNull();
  });

  it("still promotes when the target is writable", async () => {
    process.env.BOT_FACTORY_OFFLINE_MOCK = "1";
    const rootDir = makeTempDir();
    const app = startBotFactoryDaemon({ rootDir, port: 0 });
    runningApps.push(app);

    const staged = (
      app.engine.executeCommand({
        commandId: "s1b_ok_stage",
        type: "selfmod.propose",
        kind: "plugin",
        targetId: "happy-path",
        title: "Happy path",
        rationale: "Normal promotion still works",
        content: "# Plugin v1\nBody.\n",
        autoVerify: false,
      }) as { proposal: { id: string; livePath: string } }
    ).proposal;

    app.engine.executeCommand({ commandId: "s1b_ok_verify", type: "selfmod.verify", proposalId: staged.id });
    await app.core.drainOutboxOnce();
    app.engine.executeCommand({ commandId: "s1b_ok_promote", type: "selfmod.promote", proposalId: staged.id });

    expect(existsSync(staged.livePath)).toBe(true);
    expect(readFileSync(staged.livePath, "utf8")).toContain("Plugin v1");
    expect(app.db.getSelfModProposal(staged.id)!.status).toBe("promoted");
  });
});
