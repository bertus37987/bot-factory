/**
 * w18 — a provider's declared `apiKeyEnv` reaches the harness process, and a missing one is reported
 * in the harness's own words.
 *
 * Measured against codex on this machine: with the variable exported the turn reaches the provider;
 * without it codex sends `Missing environment variable: `OPENCODE_GO_API_KEY`.` on its error channel
 * and gives up. The frames of the second case are the fixture below.
 *
 * The stand-in harness decides for itself: it prints the value it received when the variable is
 * there, and replays the recorded failure when it is not. So both directions are evidence about the
 * same mechanism, and neither test touches the network.
 */
import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { HubConfig } from "@bot-factory/shared";
import { loadHubConfig, SecretScrubber } from "../apps/daemon/src/config";
import { CliStreamRuntime, buildMinimalCliEnv } from "../apps/daemon/src/runtimes/cliStreamRuntime";
import type { NormalizedAgentEvent } from "../apps/daemon/src/runtimes/types";

setDefaultTimeout(30_000);

const MISSING_KEY_FRAMES = resolve(import.meta.dir, "fixtures/cli-stream/codex-missing-key.ndjson");
const HARNESS_KEY = "W18_HARNESS_KEY";
const SECRET_VALUE = "sk-w18-declared-secret";

const tempDirs: string[] = [];
const runtimes: Array<{ shutdownAllSync(): void }> = [];
const savedEnv = new Map<string, string | undefined>();

afterEach(() => {
  for (const [key, value] of savedEnv.entries()) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  savedEnv.clear();
  while (runtimes.length > 0) {
    const runtime = runtimes.pop();
    if (!runtime) break;
    try {
      runtime.shutdownAllSync();
    } catch {
      // already closed
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (!dir) break;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Windows keeps handles briefly
    }
  }
});

function makeRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), "bf-w18-"));
  tempDirs.push(dir);
  return dir;
}

function rememberEnv(key: string): void {
  if (!savedEnv.has(key)) savedEnv.set(key, process.env[key]);
}

/**
 * A stand-in harness that answers from its own environment: with the key it echoes what it received
 * and completes, without it it replays the recorded failure frames and exits non-zero.
 */
function writeEnvAwareCli(rootDir: string, key: string, framesPath: string): string {
  const path = join(rootDir, "mock-env-cli.ts");
  const body = [
    'const { readFileSync } = require("node:fs");',
    "const key = " + JSON.stringify(key) + ";",
    "const framesPath = " + JSON.stringify(framesPath) + ";",
    "function answer() {",
    "  const value = process.env[key];",
    "  if (value) {",
    '    process.stdout.write(JSON.stringify({ type: "item.completed", item: { type: "agent_message", text: "received=" + value } }) + "\\n");',
    '    process.stdout.write(JSON.stringify({ type: "turn.completed" }) + "\\n");',
    "    process.exit(0);",
    "  }",
    "  process.stdout.write(readFileSync(framesPath, \"utf8\"));",
    "  process.exit(1);",
    "}",
    'process.stdin.resume();',
    'process.stdin.on("data", () => {});',
    'process.stdin.on("end", answer);',
    "setTimeout(answer, 1500);",
  ].join("\n");
  writeFileSync(path, body, "utf8");
  return path;
}

function makeRuntime(
  rootDir: string,
  provider: HubConfig["providers"][string],
  secrets: Record<string, string>,
): CliStreamRuntime {
  const loaded = loadHubConfig({ rootDir, port: 0 });
  const cfg = structuredClone(loaded.config);
  Object.assign(cfg.providers, { "env-probe": provider });
  const runtime = new CliStreamRuntime(cfg, join(rootDir, "logs"), secrets, new SecretScrubber({}), {
    requestTimeoutMs: 5_000,
  });
  runtimes.push(runtime);
  return runtime;
}

function cliProvider(mockPath: string, apiKeyEnv?: string): HubConfig["providers"][string] {
  const base = {
    runtime: "cli_stream",
    adapter: "codex",
    command: "bun",
    args: ["run", mockPath],
    models: { "test-model": { id: "gpt-5-codex", capabilities: ["coding"], tier: "flagship" } },
  };
  return (apiKeyEnv ? { ...base, apiKeyEnv } : base) as HubConfig["providers"][string];
}

async function runTurn(runtime: CliStreamRuntime, rootDir: string): Promise<NormalizedAgentEvent[]> {
  const handle = await runtime.startSession({
    agentId: "bot_w18",
    sessionId: "ses_w18",
    provider: "env-probe",
    model: "test-model",
    cwd: rootDir,
    systemPrompt: "Sys",
  });
  const events: NormalizedAgentEvent[] = [];
  for await (const ev of runtime.sendTurn(handle, { userText: "Turn", history: [] })) {
    events.push(ev);
  }
  return events;
}

function finalText(events: NormalizedAgentEvent[]): string {
  const done = events.find((ev) => ev.type === "done");
  return done && done.type === "done" ? done.finalText : "";
}

function failureText(events: NormalizedAgentEvent[]): string {
  const failure = events.find((ev) => ev.type === "error");
  return failure && failure.type === "error" ? failure.message : "";
}

describe("w18 — a declared apiKeyEnv reaches the harness", () => {
  it("(a) hands the declared variable to the process it spawns, with the value from secrets", async () => {
    rememberEnv(HARNESS_KEY);
    delete process.env[HARNESS_KEY];

    const root = makeRoot();
    const mock = writeEnvAwareCli(root, HARNESS_KEY, MISSING_KEY_FRAMES);
    const runtime = makeRuntime(root, cliProvider(mock, HARNESS_KEY), {
      [HARNESS_KEY]: SECRET_VALUE,
    });

    const events = await runTurn(runtime, root);
    // The value is the harness's own report about its environment, not our assumption.
    expect(finalText(events)).toContain("received=" + SECRET_VALUE);
  });

  it("(b) reports the harness's sentence when the declared variable is missing", async () => {
    rememberEnv(HARNESS_KEY);
    delete process.env[HARNESS_KEY];

    const root = makeRoot();
    const mock = writeEnvAwareCli(root, HARNESS_KEY, MISSING_KEY_FRAMES);
    const runtime = makeRuntime(root, cliProvider(mock, HARNESS_KEY), {});

    const events = await runTurn(runtime, root);
    const message = failureText(events);
    expect(message).toContain("Missing environment variable");
    expect(message).toContain(HARNESS_KEY);
    // Not a bare exit code, and not the advisory that came before the real reason.
    expect(message).not.toContain("codex_exec_exited");
    expect(message).not.toContain("Model metadata");
  });

  it("(c) leaves the previously forwarded codex variables untouched", () => {
    const authVars = ["OPENAI_API_KEY", "OPENAI_BASE_URL", "CODEX_API_KEY", "CODEX_HOME"];
    for (const key of authVars) {
      rememberEnv(key);
      process.env[key] = "value-of-" + key;
    }

    const env = buildMinimalCliEnv({ adapter: "codex", secrets: {} });
    for (const key of authVars) {
      expect(env[key]).toBe("value-of-" + key);
    }
    // A declared apiKeyEnv is added on top, never instead.
    const withDeclaration = buildMinimalCliEnv({
      adapter: "codex",
      apiKeyEnv: HARNESS_KEY,
      secrets: { [HARNESS_KEY]: SECRET_VALUE },
    });
    expect(withDeclaration[HARNESS_KEY]).toBe(SECRET_VALUE);
    expect(withDeclaration.OPENAI_API_KEY).toBe("value-of-OPENAI_API_KEY");
  });

  it("(c2) never hands over the daemon's own token, even when a provider names it", () => {
    const env = buildMinimalCliEnv({
      adapter: "codex",
      apiKeyEnv: "BOT_FACTORY_TOKEN",
      secrets: { BOT_FACTORY_TOKEN: "must-not-leak" },
    });
    expect(env.BOT_FACTORY_TOKEN).toBeUndefined();
  });
});
