import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { newId } from "@bot-factory/shared";
import { readBlockingWaitAudit, resetBlockingWaitAudit } from "../apps/daemon/src/core/blockingWaitAudit";
import { startBotFactoryDaemon, type BotFactoryApp } from "../apps/daemon/src/index";

setDefaultTimeout(30_000);

const tempDirs: string[] = [];
const runningApps: BotFactoryApp[] = [];

function makeTempDir(prefix = "bf-w13-"): string {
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
      const stack = [dir];
      while (stack.length > 0) {
        const current = stack.pop();
        if (!current) break;
        for (const entry of readdirSync(current, { withFileTypes: true })) {
          const full = join(current, entry.name);
          if (entry.isDirectory()) stack.push(full);
          else {
            try {
              chmodSync(full, 0o666);
            } catch {
              // ignore
            }
          }
        }
      }
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Windows handle release delay
    }
  }
});

describe("S10 — every blocking sleep in the daemon is accounted for", () => {
  it("(a) no file sleeps in Atomics.wait without recording it first", () => {
    const daemonSrc = join(import.meta.dir, "..", "apps", "daemon", "src");
    const offenders: string[] = [];

    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
          continue;
        }
        if (!entry.name.endsWith(".ts")) continue;
        const rel = full.slice(daemonSrc.length + 1).replace(/\\/g, "/");
        const content = readFileSync(full, "utf8");
        const sleeps = content.match(/Atomics\.wait\(/g)?.length ?? 0;
        const records = content.match(/recordBlockingWait\(/g)?.length ?? 0;
        if (sleeps > records) offenders.push(`${rel}: ${sleeps} blocking sleeps, ${records} recorded`);
      }
    };

    walk(daemonSrc);
    expect(offenders).toEqual([]);
  });

  it("(b) a locked artifact records its retry sleeps instead of hiding them", async () => {
    const rootDir = makeTempDir();
    const app = startBotFactoryDaemon({ rootDir, port: 0 });
    runningApps.push(app);
    const token = readFileSync(join(rootDir, "system", ".daemon-token"), "utf8").trim();
    const H = { "content-type": "application/json", "x-bf-token": token };

    const created = (await (
      await fetch(`${app.url}/api/command`, {
        method: "POST",
        headers: H,
        body: JSON.stringify({
          commandId: newId("cmd"),
          type: "project.create",
          name: "Wait lab",
          seedDemoArtifacts: false,
        }),
      })
    ).json()) as { result?: { project?: { id?: string; rootPath?: string } } };
    const projectId = created.result?.project?.id ?? "";
    const projectRoot = created.result?.project?.rootPath ?? "";
    expect(projectId.length).toBeGreaterThan(0);
    expect(projectRoot.length).toBeGreaterThan(0);
    const artifactUrl = `${app.url}/api/projects/${projectId}/artifact`;

    // The audit is opt-in, so this test turns it on for its own window only.
    const previousAudit = process.env.BOT_FACTORY_WAIT_AUDIT_DIR;
    process.env.BOT_FACTORY_WAIT_AUDIT_DIR = makeTempDir("bf-w13-audit-");
    try {
      // Warm path: the rename lands, nothing sleeps.
      resetBlockingWaitAudit();
      const warm = await fetch(artifactUrl, {
        method: "PUT",
        headers: H,
        body: JSON.stringify({ path: "artifacts/warm.md", content: "# warm\n" }),
      });
      expect(warm.status).toBe(200);
      expect(readBlockingWaitAudit()).toEqual([]);

      // Locked path: the rename fails with EPERM, so the retry sleeps and says so.
      const lockedPath = join(projectRoot, "artifacts", "locked.md");
      mkdirSync(dirname(lockedPath), { recursive: true });
      writeFileSync(lockedPath, "# locked\n", "utf8");
      chmodSync(lockedPath, 0o444);

      resetBlockingWaitAudit();
      const startedAt = Date.now();
      let status = 0;
      try {
        const res = await fetch(artifactUrl, {
          method: "PUT",
          headers: H,
          body: JSON.stringify({ path: "artifacts/locked.md", content: "# new\n" }),
        });
        status = res.status;
      } finally {
        chmodSync(lockedPath, 0o666);
      }
      const callMs = Date.now() - startedAt;

      const totals = readBlockingWaitAudit();
      expect(status).toBe(500);
      expect(totals.length).toBe(1);
      expect(totals[0]?.site).toBe("rpc:artifact-write-retry");
      expect(totals[0]?.waits).toBe(4);
      expect(totals[0]?.totalMs).toBe(200);
      // The sleeps are real: the request cannot finish faster than its retry window.
      expect(callMs).toBeGreaterThanOrEqual(200);
    } finally {
      if (previousAudit === undefined) delete process.env.BOT_FACTORY_WAIT_AUDIT_DIR;
      else process.env.BOT_FACTORY_WAIT_AUDIT_DIR = previousAudit;
    }
  });
});
