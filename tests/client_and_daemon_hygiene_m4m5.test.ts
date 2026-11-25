import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { StateDatabase } from "../apps/daemon/src/db/database";
import { startBotFactoryDaemon, type BotFactoryApp } from "../apps/daemon/src/index";
import { atomicWriteFile, expandHome } from "../apps/daemon/src/utils/fsUtil";

const tempDirs: string[] = [];
const runningApps: BotFactoryApp[] = [];
const repoRoot = resolve(import.meta.dir, "..");

function makeTempDir(prefix = "bf-m4m5-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function readRepoFile(rel: string): string {
  return readFileSync(join(repoRoot, rel), "utf8");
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

describe("Milestone M4/M5 — Client and daemon hygiene regressions", () => {
  it("CB-08: shared filesystem helpers atomically write files and expand home paths", () => {
    const dir = makeTempDir();
    const target = join(dir, "atomic-config.json");
    atomicWriteFile(target, JSON.stringify({ version: 1 }), 0o600);
    atomicWriteFile(target, JSON.stringify({ version: 2 }), 0o600);
    expect(JSON.parse(readFileSync(target, "utf8"))).toEqual({ version: 2 });
    expect(expandHome("~")).toBe(homedir());
  });

  it("CB-08: database writes are rejected after the single-writer runtime epoch becomes stale", () => {
    const dir = makeTempDir();
    const db = new StateDatabase(join(dir, "state.db"));
    try {
      db.appendEvent("global:status", "hygiene_probe", {});
      db.db.query("UPDATE runtime_meta SET epoch = epoch + 1 WHERE id = 1").run();
      expect(() => db.appendEvent("global:status", "stale_write", {})).toThrow(/stale_epoch/);
      expect(() =>
        db.upsertCheckpoint({
          id: "cp_stale",
          scopeKey: "root:agent:cwd",
          agentId: "agent",
          cwd: "cwd",
          turnNum: 1,
          refName: "refs/bf/checkpoints/test",
          commitSha: "abc123",
          createdAt: Date.now(),
        }),
      ).toThrow(/stale_epoch/);
    } finally {
      db.close();
    }
  });

  it("CB-02/UX-07: client socket state remains generation-guarded, sequenced, abortable, and locked behind hydration", () => {
    const source = readRepoFile("apps/web/src/client/useBotFactory.ts");
    expect(source).toContain("connectionGeneration");
    expect(source).toContain("connectInFlight");
    expect(source).toContain("isCurrentSocket");
    expect(source).toContain("lastSeqByTopic");
    expect(source).toContain("codeContextAbortRef");
    expect(source).toContain("setAuthRequired(true)");
    expect(source).toContain("setHydrated(false)");
    expect(source).toContain("resetAllStreamingBuffers()");
    expect(source).not.toContain("setHydrated(true);\n      return;");
  });

  it("UI-09: modal and split primitives expose the required accessibility behavior", () => {
    const modal = readRepoFile("apps/web/src/components/ModalDialog.tsx");
    expect(modal).toContain('role="dialog"');
    expect(modal).toContain('aria-modal="true"');
    expect(modal).toContain("aria-labelledby");
    expect(modal).toContain("Escape");
    expect(modal).toContain("shiftKey");
    expect(modal).toContain("restoreFocusRef");

    const splitter = readRepoFile("apps/web/src/components/ResizeSplitter.tsx");
    expect(splitter).toContain("aria-valuenow={valueNow}");
    expect(splitter).toMatch(/aria-valuetext=\{`\$\{valueNow\}%`\}/);
    expect(splitter).toContain("measureSplitterPosition");
    expect(splitter).not.toContain('aria-valuenow={50}');

    const slider = readRepoFile("apps/web/src/components/ReasoningEffortSlider.tsx");
    expect(slider).toContain('aria-label="Reasoning effort"');
  });

  it("CB-07/UX-08: model viewer disposes GPU resources, handles context loss, and permits single-target Enter submit", () => {
    const source = readRepoFile("apps/web/src/browser/Model3DViewer.tsx");
    for (const key of ["normalMap", "roughnessMap", "metalnessMap", "emissiveMap", "aoMap", "alphaMap", "bumpMap", "envMap", "lightMap", "displacementMap"]) {
      expect(source).toContain(`"${key}"`);
    }
    expect(source).toContain("disposeMaterialTextures");
    expect(source).toContain("webglcontextlost");
    expect(source).toContain("webglcontextrestored");
    expect(source).toContain('role="alert"');
    expect(source).toContain("updateProjectionMatrix");
    expect(source).toContain("(!destinations || destinations.length === 1) && e.key === \"Enter\"");
    expect(source).toContain("reloadNonce");
  });

  it("CB-08/CB-09: secrets API reloads write-only provider keys without exposing plaintext", async () => {
    const rootDir = makeTempDir("bf-m4m5-daemon-");
    const app = startBotFactoryDaemon({ rootDir, port: 0 });
    runningApps.push(app);
    const token = readFileSync(join(rootDir, "system", ".daemon-token"), "utf8").trim();
    const headers = { "content-type": "application/json", "x-bf-token": token };
    const secretValue = "hygiene-secret-value-must-not-leak";

    const writeRes = await fetch(`${app.url}/api/secrets`, {
      method: "POST",
      headers,
      body: JSON.stringify({ key: "HYGIENE_SECRET_TEST", value: secretValue }),
    });
    expect(writeRes.status).toBe(200);
    expect(((await writeRes.json()) as { ok?: boolean }).ok).toBe(true);

    const listRes = await fetch(`${app.url}/api/secrets`, { headers: { "x-bf-token": token } });
    const listed = (await listRes.json()) as { keys?: Array<Record<string, unknown>> };
    const entry = listed.keys?.find((k) => k.key === "HYGIENE_SECRET_TEST");
    expect(entry?.present).toBe(true);
    expect(JSON.stringify(entry)).not.toContain(secretValue);

    const deleteRes = await fetch(`${app.url}/api/secrets/HYGIENE_SECRET_TEST`, {
      method: "DELETE",
      headers: { "x-bf-token": token },
    });
    expect(deleteRes.status).toBe(200);
    expect(readFileSync(join(rootDir, "system", "secrets.env"), "utf8")).not.toContain(secretValue);
  });

  it("CB-08/CB-09: daemon helpers are consolidated, dead APIs removed, and provider secret keys documented", () => {
    expect(readRepoFile("apps/daemon/src/utils/fsUtil.ts")).toContain("export function atomicWriteFile");
    expect(readRepoFile("apps/daemon/src/config.ts")).not.toContain("function renameSyncWithRetry");
    expect(readRepoFile("apps/daemon/src/phase3/selfMod.ts")).toContain('from "../utils/fsUtil"');
    expect(readRepoFile("apps/daemon/src/db/database.ts")).not.toContain("claimPendingEffects");
    expect(readRepoFile("apps/daemon/src/rpc/server.ts")).toContain("this.engine.reloadSecrets()");
    expect(readRepoFile("apps/daemon/src/orchestration/engine.ts")).toContain("evictAgentControlStateIfInactive");
    expect(readRepoFile("apps/daemon/src/orchestration/subagentManager.ts")).toContain("evictSubagentMetadata");

    const secretsExample = readRepoFile("secrets.env.example");
    expect(secretsExample).toContain("OPENAI_API_KEY=");
    expect(secretsExample).toContain("ANTHROPIC_API_KEY=");
    expect(secretsExample).toContain("MISTRAL_API_KEY=");
    expect(secretsExample).toContain("GEMINI_API_KEY=");
  });
});
