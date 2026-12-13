import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newId, RpcCommandSchema } from "@bot-factory/shared";
import { unknownCommandFields } from "../apps/daemon/src/core/commandFields";
import { startBotFactoryDaemon, type BotFactoryApp } from "../apps/daemon/src/index";

setDefaultTimeout(30_000);

const tempDirs: string[] = [];
const runningApps: BotFactoryApp[] = [];

function makeTempDir(prefix = "bf-w15-"): string {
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

interface Daemon {
  app: BotFactoryApp;
  projectId: string;
  headers: Record<string, string>;
}

function bootDaemon(): Daemon {
  const rootDir = makeTempDir();
  const app = startBotFactoryDaemon({ rootDir, port: 0 });
  runningApps.push(app);
  const token = readFileSync(join(rootDir, "system", ".daemon-token"), "utf8").trim();
  const created = app.engine.executeCommand({
    commandId: newId("cmd"),
    type: "project.create",
    name: "Field gate",
    seedDemoArtifacts: false,
  }) as { project: { id: string } };
  return {
    app,
    projectId: created.project.id,
    headers: { "content-type": "application/json", "x-bf-token": token },
  };
}

describe("S12 — the entry rejects a command field the schema does not know", () => {
  it("(a) a typo in an optional field is refused and names the key", () => {
    const { app, projectId } = bootDaemon();
    const typo = {
      commandId: newId("cmd"),
      type: "decision.list",
      projectId,
      includeSupersededd: true,
    };

    // The lenient schema would accept this and drop the key, which is exactly the trap.
    expect(RpcCommandSchema.safeParse(typo).success).toBe(true);
    expect(() => app.engine.executeCommand(typo as never)).toThrow(
      /invalid_command_fields:decision\.list:includeSupersededd/,
    );
  });

  it("(b) the same command with the right key runs", () => {
    const { app, projectId } = bootDaemon();
    const result = app.engine.executeCommand({
      commandId: newId("cmd"),
      type: "decision.list",
      projectId,
      includeSuperseded: true,
    }) as { decisions: unknown[] };
    expect(Array.isArray(result.decisions)).toBe(true);
  });

  it("(c) an unknown key that carries nothing is tolerated", () => {
    const { app, projectId } = bootDaemon();
    // A helper that spreads optional fields must not be rejected for an undefined key.
    const spread = {
      commandId: newId("cmd"),
      type: "decision.list",
      projectId,
      includeSupersededd: undefined,
    };
    expect(unknownCommandFields(spread as never)).toEqual([]);
    expect(() => app.engine.executeCommand(spread as never)).not.toThrow();
  });

  it("(d) a command parsed from untrusted arguments still passes", () => {
    const { app, projectId } = bootDaemon();
    // This is the path an agent tool takes: the parse is the validator, so by the time the
    // engine sees the command the unknown key is gone. Strictness must not break it.
    const parsed = RpcCommandSchema.parse({
      commandId: newId("cmd"),
      type: "decision.list",
      projectId,
      somethingTheSchemaDoesNotKnow: "from mcp args",
    });
    expect(unknownCommandFields(parsed)).toEqual([]);
    expect(() => app.engine.executeCommand(parsed)).not.toThrow();
  });

  it("(e) the HTTP entry answers 400 with ok:false and names the field", async () => {
    const { app, projectId, headers } = bootDaemon();

    const refused = await fetch(`${app.url}/api/command`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        commandId: newId("cmd"),
        type: "decision.list",
        projectId,
        includeSupersededd: true,
      }),
    });
    const refusedBody = (await refused.json()) as { ok?: boolean; error?: string };
    expect(refused.status).toBe(400);
    expect(refusedBody.ok).toBe(false);
    // The wording names the field, so a stale tab can show it and ask for a reload.
    expect(String(refusedBody.error)).toContain(
      "invalid_command_fields:decision.list:includeSupersededd",
    );

    const accepted = await fetch(`${app.url}/api/command`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        commandId: newId("cmd"),
        type: "decision.list",
        projectId,
        includeSuperseded: true,
      }),
    });
    expect(accepted.status).toBe(200);
    expect(((await accepted.json()) as { ok?: boolean }).ok).toBe(true);
  });

  it("(f) a refused command leaves no receipt behind", () => {
    const { app, projectId } = bootDaemon();
    const commandId = newId("cmd");
    expect(() =>
      app.engine.executeCommand({
        commandId,
        type: "decision.list",
        projectId,
        includeSupersededd: true,
      } as never),
    ).toThrow(/invalid_command_fields/);

    // The corrected retry with the same id runs: nothing was recorded for the refused call.
    const retried = app.engine.executeCommand({
      commandId,
      type: "decision.list",
      projectId,
      includeSuperseded: false,
    }) as { decisions: unknown[] };
    expect(Array.isArray(retried.decisions)).toBe(true);
  });
});
