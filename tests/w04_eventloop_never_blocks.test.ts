import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newId } from "@bot-factory/shared";
import { startBotFactoryDaemon, type BotFactoryApp } from "../apps/daemon/src/index";
import { renameWithDeferredRetry } from "../apps/daemon/src/fs/atomicRename";
import { syncDecisionLedgerToRepo } from "../apps/daemon/src/decisions/decisionLedger";
import { restoreLedgerFileBestEffort } from "../apps/daemon/src/phase3/decisionFidelity";

setDefaultTimeout(30_000);

const tempDirs: string[] = [];
const runningApps: BotFactoryApp[] = [];

function makeTempDir(prefix = "bf-w04-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

/**
 * A blocked rename target on Windows: renaming a file onto a non-empty directory fails
 * with EPERM, which is exactly the transient-lock code the retry exists for. This makes
 * the retry window happen on demand, with no test seam and no timing luck.
 */
function blockTarget(absPath: string): void {
  mkdirSync(absPath, { recursive: true });
  writeFileSync(join(absPath, "held-open.txt"), "this file keeps the directory non-empty", "utf8");
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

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

describe("S1 — a locked ledger file never freezes the daemon", () => {
  it("(a) returns at once on a transient lock and keeps the timer queue alive", async () => {
    const rootDir = makeTempDir();
    const target = join(rootDir, "ledger.json");
    blockTarget(target);
    const tmpPath = join(rootDir, "ledger.json.tmp");
    writeFileSync(tmpPath, "{}", "utf8");

    let ticks = 0;
    const timer = setInterval(() => {
      ticks += 1;
    }, 10);

    let giveUps = 0;
    const startedAt = Date.now();
    const outcome = renameWithDeferredRetry(tmpPath, target, {
      onGiveUp: () => {
        giveUps += 1;
      },
    });
    const callMs = Date.now() - startedAt;

    // The call itself must not wait for the retry schedule. The old spin blocked the
    // whole thread for 25+50+75+100+125 = 375 ms before returning.
    expect(outcome).toBe("deferred");
    expect(callMs).toBeLessThan(50);

    await sleep(450);
    clearInterval(timer);

    // The retries ran on the timer queue, so the interval kept firing throughout.
    expect(ticks).toBeGreaterThan(20);
    expect(giveUps).toBe(1);
    // A give-up must not leave the temp file behind.
    expect(existsSync(tmpPath)).toBe(false);
  });

  it("(b) the real ledger writer defers instead of blocking, and timers keep running", async () => {
    const repoDir = makeTempDir();
    const ledgerPath = join(repoDir, ".botfactory", "decisions.json");
    blockTarget(ledgerPath);

    let ticks = 0;
    const timer = setInterval(() => {
      ticks += 1;
    }, 10);

    const startedAt = Date.now();
    syncDecisionLedgerToRepo(
      repoDir,
      { id: "prj_w04", name: "W04", slug: "w04" },
      [
        {
          id: "DEC-001",
          projectId: "prj_w04",
          seqNum: 1,
          title: "Blocking waits are forbidden",
          summary: "The daemon must never spin on a transient file lock.",
          category: "architecture",
          tags: [],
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
    const callMs = Date.now() - startedAt;

    expect(callMs).toBeLessThan(50);

    await sleep(450);
    clearInterval(timer);
    expect(ticks).toBeGreaterThan(20);
  });

  it("(c) a command still gets answered while the retry window is open", async () => {
    const rootDir = makeTempDir();
    const app = startBotFactoryDaemon({ rootDir, port: 0 });
    runningApps.push(app);
    const token = String(await Bun.file(join(rootDir, "system", ".daemon-token")).text()).trim();

    const { project } = app.engine.executeCommand({
      commandId: newId("cmd"),
      type: "project.create",
      name: "S1 Event Loop Lab",
      seedDemoArtifacts: false,
    }) as { project: { id: string; repoPath: string } };

    // Lock the ledger target so the command's ledger sync has to wait.
    blockTarget(join(project.repoPath, ".botfactory", "decisions.json"));

    const commandStartedAt = Date.now();
    const commandPromise = fetch(`${app.url}/api/command`, {
      method: "POST",
      headers: { "x-bf-token": token, "content-type": "application/json" },
      body: JSON.stringify({
        commandId: newId("cmd"),
        type: "decision.lock",
        projectId: project.id,
        title: "One concern per PR",
        summary: "Keep each change reviewable and reversible.",
        category: "process",
      }),
    });

    // Poll without any timer of our own: if the server thread is stuck in a spin, no
    // HTTP response can arrive until the spin ends. The first answered probe measures
    // how long the daemon stayed deaf.
    let commandSettled = false;
    void commandPromise.then(
      () => {
        commandSettled = true;
      },
      () => {
        commandSettled = true;
      },
    );
    let firstHealthMs: number | null = null;
    while (Date.now() - commandStartedAt < 900) {
      const health = await fetch(`${app.url}/api/health`);
      expect(health.status).toBe(200);
      if (firstHealthMs === null) firstHealthMs = Date.now() - commandStartedAt;
      if (commandSettled) break;
    }

    const commandResponse = await commandPromise;
    expect(commandResponse.status).toBe(200);
    const body = (await commandResponse.json()) as { ok?: boolean; error?: string };
    expect(body.error).toBeUndefined();

    // Old behaviour: the probe could only be answered after the 375 ms spin.
    expect(firstHealthMs).not.toBeNull();
    expect(firstHealthMs ?? Number.POSITIVE_INFINITY).toBeLessThan(150);
  });

  it("(d) a rollback that cannot land logs, keeps no debris, and never throws", async () => {
    const repoDir = makeTempDir();
    const ledgerPath = join(repoDir, ".botfactory", "decisions.json");
    blockTarget(ledgerPath);

    const warnings: string[] = [];
    const originalWarn = console.warn;
    console.warn = (...args: unknown[]) => {
      warnings.push(args.map((arg) => String(arg)).join(" "));
    };
    const startedAt = Date.now();
    let thrown: unknown = null;
    try {
      restoreLedgerFileBestEffort(ledgerPath, '{"decisions":[]}\n');
    } catch (err) {
      thrown = err;
    }
    const callMs = Date.now() - startedAt;
    await sleep(450);
    console.warn = originalWarn;

    expect(thrown).toBeNull();
    expect(callMs).toBeLessThan(50);
    // The silent path is the bug: a rollback that gives up has to say so, and name the file.
    expect(
      warnings.some((line) => line.includes("gave up") && line.includes("decisions.json")),
    ).toBe(true);
    // No temp file survives the give-up, whichever name the writer gave it.
    const debris = readdirSync(join(repoDir, ".botfactory")).filter(
      (name) => name.includes(".rollback-") || name.includes(".tmp"),
    );
    expect(debris).toEqual([]);
  });
});
