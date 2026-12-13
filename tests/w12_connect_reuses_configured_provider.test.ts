import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startBotFactoryDaemon, type BotFactoryApp } from "../apps/daemon/src/index";

setDefaultTimeout(30_000);

const tempDirs: string[] = [];
const runningApps: BotFactoryApp[] = [];

function makeTempDir(prefix = "bf-w12-"): string {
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
  runtime?: string;
  models?: string[];
  placeholderModel?: boolean;
  error?: string;
  command?: string;
}

const stubWhich = (found: Record<string, string>) => (command: string) => found[command] ?? null;

async function bootApp() {
  const rootDir = makeTempDir();
  const app = startBotFactoryDaemon({
    rootDir,
    port: 0,
    harnessWhich: stubWhich({
      claude: "C:\\fake\\bin\\claude.exe",
      opencode: "C:\\fake\\bin\\opencode.cmd",
      gemini: "C:\\fake\\bin\\gemini.exe",
    }),
  });
  runningApps.push(app);
  const token = readFileSync(join(rootDir, "system", ".daemon-token"), "utf8").trim();
  const connect = async (harnessId: string) => {
    const res = await fetch(`${app.url}/api/harness/connect`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-bf-token": token },
      body: JSON.stringify({ harnessId }),
    });
    return { status: res.status, body: (await res.json()) as ConnectResponse };
  };
  const providers = async (): Promise<Record<string, Record<string, unknown>>> => {
    const res = await fetch(`${app.url}/api/config`, { headers: { "x-bf-token": token } });
    const data = (await res.json()) as { config: { providers: Record<string, Record<string, unknown>> } };
    return data.config.providers;
  };
  return { app, connect, providers };
}

describe("S9 — the click reuses the provider the machine already describes", () => {
  it("(a) claude resolves to the shipped CLI-stream provider, not a second ACP entry", async () => {
    const { connect, providers } = await bootApp();

    const { status, body } = await connect("claude");
    expect(status).toBe(200);
    expect(body.ok).toBe(true);
    // The shipped config knows Claude Code as a CLI stream; a fresh `claude-acp` entry
    // would spawn the CLI with no arguments and time out on the ACP initialize.
    expect(body.provider).toBe("claude-cli");
    expect(body.created).toBe(false);
    expect(body.runtime).toBe("cli_stream");
    expect(body.placeholderModel).toBe(false);
    expect(body.models?.length ?? 0).toBeGreaterThan(0);

    const all = await providers();
    expect(Object.keys(all)).not.toContain("claude-acp");
  });

  it("(b) opencode keeps its catalogue provider and its ACP arguments", async () => {
    const { connect, providers } = await bootApp();

    const { status, body } = await connect("opencode");
    expect(status).toBe(200);
    expect(body.provider).toBe("opencode-acp");
    expect(body.created).toBe(false);
    expect(body.runtime).toBe("acp_stdio");
    expect(body.placeholderModel).toBe(false);

    const all = await providers();
    expect(all["opencode-acp"]?.args).toEqual(["acp"]);
  });

  it("(c) a harness the config does not know still becomes a named placeholder", async () => {
    const { connect } = await bootApp();

    const { status, body } = await connect("gemini");
    expect(status).toBe(200);
    expect(body.provider).toBe("gemini-acp");
    expect(body.created).toBe(true);
    expect(body.placeholderModel).toBe(true);
    expect(body.models).toEqual(["gemini"]);
  });
});
