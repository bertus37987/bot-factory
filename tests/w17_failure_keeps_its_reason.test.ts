/**
 * A failed turn reports the reason, not the first line that looked like one.
 *
 * codex on this machine prints a harmless metadata advisory as an error item
 * BEFORE turn.started, then five "Reconnecting... 401" frames, then the bare
 * 401, then turn.failed. The adapter used to end the turn on the first error
 * and drop the rest, so the summary blamed the model while the credential was
 * being rejected.
 *
 * The frames are a recorded fixture (tests/fixtures/codex-401-frames.jsonl),
 * replayed by a mock binary, so this runs without network and without codex.
 */

import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HubConfig } from "@bot-factory/shared";
import { loadHubConfig, SecretScrubber } from "../apps/daemon/src/config";
import { CliStreamRuntime } from "../apps/daemon/src/runtimes/cliStreamRuntime";
import type { NormalizedAgentEvent } from "../apps/daemon/src/runtimes/types";

setDefaultTimeout(40_000);

const FRAMES = join(import.meta.dir, "fixtures", "codex-401-frames.jsonl");

const tempDirs: string[] = [];
const runtimes: CliStreamRuntime[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "bf-w17-"));
  tempDirs.push(dir);
  return dir;
}

function makeBaseTestConfig(rootDir: string, extraProviders?: HubConfig["providers"]): HubConfig {
  const loaded = loadHubConfig({ rootDir, port: 0 });
  const cfg = structuredClone(loaded.config);
  if (extraProviders) Object.assign(cfg.providers, extraProviders);
  return cfg;
}

afterEach(() => {
  while (runtimes.length > 0) {
    try {
      runtimes.pop()?.shutdownAllSync();
    } catch {
      // already closed
    }
  }
  while (tempDirs.length > 0) {
    try {
      rmSync(tempDirs.pop() as string, { recursive: true, force: true });
    } catch {
      // Windows handle release delay
    }
  }
});

describe("a failed turn keeps the reason it was given", () => {
  it("reports the rejected credential, not the metadata advisory that came first", async () => {
    process.env.BOT_FACTORY_OFFLINE_MOCK = "1";

    const fixture = readFileSync(FRAMES, "utf8");
    expect(fixture).toContain("Invalid credential");
    expect(fixture).toContain("Model metadata");

    const rootDir = makeTempDir();
    const mockPath = join(rootDir, "mock-codex-401.ts");
    writeFileSync(
      mockPath,
      `const { readFileSync } = require("node:fs");
const framesPath = process.argv[2];
const text = readFileSync(framesPath, "utf8");
process.stdin.resume();
process.stdin.on("data", () => {});
process.stdin.on("end", () => {
  for (const line of text.split("\\n")) {
    if (line.trim()) process.stdout.write(line.trim() + "\\n");
  }
  process.exit(1);
});
`,
      "utf8",
    );

    const cfg = makeBaseTestConfig(rootDir, {
      "codex-401": {
        runtime: "cli_stream",
        adapter: "codex",
        command: "bun",
        args: ["run", mockPath, FRAMES],
        models: { codex: { id: "gpt-5-codex", capabilities: ["coding"], tier: "flagship" } },
      },
    });

    const rt = new CliStreamRuntime(cfg, join(rootDir, "logs"), {}, new SecretScrubber({}));
    runtimes.push(rt);
    const handle = await rt.startSession({
      agentId: "bot_w17",
      sessionId: "ses_w17",
      provider: "codex-401",
      model: "codex",
      cwd: rootDir,
      systemPrompt: "Sys",
    });

    const events: NormalizedAgentEvent[] = [];
    for await (const ev of rt.sendTurn(handle, { userText: "Turn", history: [] })) {
      events.push(ev);
    }

    const failure = events.find((ev) => ev.type === "error");
    expect(failure).toBeTruthy();
    const message = String((failure as { message?: string }).message ?? "");

    // The reason the user can act on.
    expect(message).toContain("401");
    expect(message).toContain("Invalid credential");
    // The line that used to win, and must never be the summary again.
    expect(message).not.toContain("Model metadata");

    // The turn ended: an error was emitted, so nothing waits for a frame that
    // never arrives.
    expect(events.some((ev) => ev.type === "done")).toBe(false);

    // The advisory is not swallowed either: it is a visible note on the timeline.
    const notes = events
      .filter((ev) => ev.type === "thought")
      .map((ev) => String((ev as { text?: string }).text ?? ""));
    expect(notes.some((text) => text.includes("Model metadata"))).toBe(true);
  });
});
