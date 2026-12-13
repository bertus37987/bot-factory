import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startBotFactoryDaemon, type BotFactoryApp } from "../apps/daemon/src/index";

setDefaultTimeout(30_000);

const tempDirs: string[] = [];
const runningApps: BotFactoryApp[] = [];

function makeTempDir(prefix = "bf-w09-"): string {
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

interface ConnectResponse {
  ok: boolean;
  harnessId?: string;
  provider?: string;
  created?: boolean;
  resolvedPath?: string | null;
  runtime?: string;
  error?: string;
  command?: string;
  validHarnessIds?: string[];
  models?: string[];
  placeholderModel?: boolean;
}

async function bootApp(harnessWhich: (command: string) => string | null) {
  const rootDir = makeTempDir();
  const app = startBotFactoryDaemon({ rootDir, port: 0, harnessWhich });
  runningApps.push(app);
  const token = readFileSync(join(rootDir, "system", ".daemon-token"), "utf8").trim();
  const connect = async (body: unknown, withAuth = true) => {
    const res = await fetch(`${app.url}/api/harness/connect`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        ...(withAuth ? { "x-bf-token": token } : {}),
      },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as ConnectResponse };
  };
  const providers = async (): Promise<Record<string, unknown>> => {
    const res = await fetch(`${app.url}/api/config`, { headers: { "x-bf-token": token } });
    const data = (await res.json()) as { config: { providers: Record<string, unknown> } };
    return data.config.providers;
  };
  return { app, connect, providers };
}

const stubWhich = (found: Record<string, string>) => (command: string) => found[command] ?? null;

describe("S6 — POST /api/harness/connect is one click, not a form", () => {
  it("(a) connects an installed harness once and stays a no-op on the second click", async () => {
    const { connect, providers } = await bootApp(
      stubWhich({ claude: "C:\\fake\\bin\\claude.exe", gemini: "C:\\fake\\bin\\gemini.exe" }),
    );

    const before = await providers();
    expect(Object.keys(before)).toContain("devin-acp");

    // gemini has no provider in the shipped config, so the click has to build one.
    const first = await connect({ harnessId: "gemini" });
    expect(first.status).toBe(200);
    expect(first.body.ok).toBe(true);
    expect(first.body.created).toBe(true);
    expect(first.body.provider).toBe("gemini-acp");
    expect(first.body.runtime).toBe("acp_stdio");
    expect(first.body.resolvedPath).toBe("C:\\fake\\bin\\gemini.exe");
    // The hub config rejects a provider without models, so the click seeds one placeholder.
    expect(first.body.models).toEqual(["gemini"]);
    expect(first.body.placeholderModel).toBe(true);

    const afterFirst = await providers();
    expect(Object.keys(afterFirst)).toContain("gemini-acp");
    // The patch merged: earlier providers survive a connect.
    for (const name of Object.keys(before)) {
      expect(Object.keys(afterFirst)).toContain(name);
    }
    const entry = afterFirst["gemini-acp"] as { runtime?: string; command?: string; models?: unknown };
    expect(entry.runtime).toBe("acp_stdio");
    expect(entry.command).toBe("gemini");

    const second = await connect({ harnessId: "gemini" });
    expect(second.status).toBe(200);
    expect(second.body.created).toBe(false);
    expect(second.body.provider).toBe("gemini-acp");
    expect(second.body.placeholderModel).toBe(true);

    const afterSecond = await providers();
    expect(Object.keys(afterSecond).filter((name) => name === "gemini-acp")).toHaveLength(1);
    expect(afterSecond).toEqual(afterFirst);

    // A harness the config already describes is reused, never duplicated as a fresh entry (S9).
    const claude = await connect({ harnessId: "claude" });
    expect(claude.status).toBe(200);
    expect(claude.body.provider).toBe("claude-cli");
    expect(claude.body.created).toBe(false);
    expect(Object.keys(await providers())).not.toContain("claude-acp");
  });

  it("(b) an unknown harness answers 400 with the valid ids and writes nothing", async () => {
    const { connect, providers } = await bootApp(stubWhich({ claude: "C:\\fake\\bin\\claude.exe" }));
    const before = await providers();

    const res = await connect({ harnessId: "not-a-harness" });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("unknown_harness");
    expect(res.body.validHarnessIds).toContain("claude");
    expect(res.body.validHarnessIds).toContain("codex");

    expect(await providers()).toEqual(before);
  });

  it("(c) a harness that is not on PATH answers 409 with its command and writes nothing", async () => {
    const { connect, providers } = await bootApp(stubWhich({}));
    const before = await providers();

    const res = await connect({ harnessId: "codex" });
    expect(res.status).toBe(409);
    expect(res.body.error).toBe("harness_not_installed");
    expect(res.body.command).toBe("codex");

    expect(await providers()).toEqual(before);
  });

  it("(d) a toolchain entry is not connectable as an agent harness", async () => {
    const { connect } = await bootApp(stubWhich({ git: "C:\\fake\\bin\\git.exe" }));
    const res = await connect({ harnessId: "git" });
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("harness_not_acp_capable");
  });

  it("(e) the route sits behind the local session gate", async () => {
    const { connect } = await bootApp(stubWhich({ claude: "C:\\fake\\bin\\claude.exe" }));
    const res = await connect({ harnessId: "claude" }, false);
    expect(res.status).toBe(401);
  });
});
