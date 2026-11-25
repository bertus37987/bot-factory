import { afterEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadHubConfig, SecretScrubber } from "../apps/daemon/src/config";
import { startBotFactoryDaemon, type BotFactoryApp } from "../apps/daemon/src/index";
import { NativeHttpRuntime } from "../apps/daemon/src/runtimes/nativeHttpRuntime";
import type { NormalizedAgentEvent, RuntimeSessionHandle, TurnInput } from "../apps/daemon/src/runtimes/types";
import { expectDefined } from "../apps/daemon/src/utils/assertions";

const tempDirs: string[] = [];
const runningApps: BotFactoryApp[] = [];
const mockServers: Array<ReturnType<typeof Bun.serve>> = [];
const runtimes: NativeHttpRuntime[] = [];
const savedEnv = new Map<string, string | undefined>();

function makeTempDir(prefix = "bf-m5-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function rememberEnv(key: string): void {
  if (!savedEnv.has(key)) savedEnv.set(key, process.env[key]);
}

function disableOfflineMock(): void {
  rememberEnv("BOT_FACTORY_OFFLINE_MOCK");
  delete process.env.BOT_FACTORY_OFFLINE_MOCK;
}

function sseResponse(text: string): Response {
  const first = JSON.stringify({ choices: [{ delta: { content: text } }] });
  const final = JSON.stringify({
    choices: [{ delta: {}, finish_reason: "stop" }],
    usage: { prompt_tokens: 11, completion_tokens: 7 },
  });
  return new Response(`data: ${first}\n\ndata: ${final}\n\ndata: [DONE]\n\n`, {
    headers: { "content-type": "text/event-stream" },
  });
}

async function startNativeRuntime(port: number, sessionId: string): Promise<{ runtime: NativeHttpRuntime; handle: RuntimeSessionHandle }> {
  const cfg = structuredClone(loadHubConfig({ rootDir: makeTempDir(), port: 0 }).config);
  cfg.providers["mock-openai"] = {
    runtime: "native_http",
    protocol: "openai_compatible",
    baseUrl: `http://127.0.0.1:${port}`,
    models: { m1: { id: "m1", capabilities: ["coding"], tier: "fast" } },
  };
  const runtime = new NativeHttpRuntime(cfg, {}, new SecretScrubber({}));
  runtimes.push(runtime);
  const handle = await runtime.startSession({
    agentId: `bot_${sessionId}`,
    sessionId,
    provider: "mock-openai",
    model: "m1",
    cwd: tmpdir(),
    systemPrompt: "system",
  });
  return { runtime, handle };
}

async function collectTurn(
  runtime: NativeHttpRuntime,
  handle: RuntimeSessionHandle,
  input: TurnInput = { history: [], userText: "hello" },
): Promise<NormalizedAgentEvent[]> {
  const events: NormalizedAgentEvent[] = [];
  for await (const ev of runtime.sendTurn(handle, input)) events.push(ev);
  return events;
}

afterEach(() => {
  for (const runtime of runtimes.splice(0)) runtime.shutdownAllSync();
  while (runningApps.length > 0) runningApps.pop()?.stop();
  while (mockServers.length > 0) mockServers.pop()?.stop(true);
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (!dir) continue;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
    }
  }
  for (const [key, value] of savedEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  savedEnv.clear();
});

describe("M5 quality gates — NativeHttpRuntime transport regressions", () => {
  it("fails HTTP 400 immediately without retrying and surfaces a clean error", async () => {
    disableOfflineMock();
    let calls = 0;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => {
        calls += 1;
        return new Response("plain bad request", { status: 400 });
      },
    });
    mockServers.push(server);

    const { runtime, handle } = await startNativeRuntime(expectDefined(server.port), "ses_m5_400");
    const events = await collectTurn(runtime, handle);

    expect(calls).toBe(1);
    const error = expectDefined(events.find((ev) => ev.type === "error"));
    expect(error.type).toBe("error");
    if (error.type === "error") expect(error.message).toContain("HTTP 400: plain bad request");
    expect(events.some((ev) => ev.type === "done")).toBe(false);
  });

  it("retries transient 429/503 responses with backoff and succeeds on a 200 SSE response", async () => {
    disableOfflineMock();
    const attemptTimes: number[] = [];
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => {
        attemptTimes.push(performance.now());
        if (attemptTimes.length === 1) return new Response("rate limited", { status: 429 });
        if (attemptTimes.length === 2) return new Response("unavailable", { status: 503 });
        return sseResponse("Recovered through SSE");
      },
    });
    mockServers.push(server);

    const { runtime, handle } = await startNativeRuntime(expectDefined(server.port), "ses_m5_retry");
    const events = await collectTurn(runtime, handle);

    expect(attemptTimes).toHaveLength(3);
    const firstAttempt = expectDefined(attemptTimes[0], "first_attempt_time");
    const secondAttempt = expectDefined(attemptTimes[1], "second_attempt_time");
    const thirdAttempt = expectDefined(attemptTimes[2], "third_attempt_time");
    expect(secondAttempt - firstAttempt).toBeGreaterThanOrEqual(150);
    expect(thirdAttempt - secondAttempt).toBeGreaterThanOrEqual(300);
    const done = expectDefined(events.find((ev) => ev.type === "done"));
    if (done.type === "done") expect(done.finalText).toBe("Recovered through SSE");
    expect(events.some((ev) => ev.type === "text_delta" && ev.text === "Recovered through SSE")).toBe(true);
    expect(events.some((ev) => ev.type === "usage" && ev.tokenIn === 11 && ev.tokenOut === 7)).toBe(true);
  });

  it("aborts cleanly during retry backoff without another request or a hung generator", async () => {
    disableOfflineMock();
    let calls = 0;
    let markFirstCall: () => void = () => {};
    const firstCall = new Promise<void>((resolve) => {
      markFirstCall = resolve;
    });
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => {
        calls += 1;
        markFirstCall();
        return new Response("unavailable", { status: 503 });
      },
    });
    mockServers.push(server);

    const { runtime, handle } = await startNativeRuntime(expectDefined(server.port), "ses_m5_abort");
    const turnPromise = collectTurn(runtime, handle);
    await firstCall;
    await runtime.abort(handle);
    const events = await turnPromise;

    expect(calls).toBe(1);
    const done = expectDefined(events.find((ev) => ev.type === "done"));
    if (done.type === "done") expect(done.finalText).toBe("[Turn paused/aborted by operator]");
    expect(events.some((ev) => ev.type === "error")).toBe(false);
  });

  it("rejects redirect responses because outbound fetches use redirect: error", async () => {
    disableOfflineMock();
    let calls = 0;
    const server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: () => {
        calls += 1;
        return new Response(null, { status: 302, headers: { location: "http://127.0.0.1:1/redirected" } });
      },
    });
    mockServers.push(server);

    const { runtime, handle } = await startNativeRuntime(expectDefined(server.port), "ses_m5_redirect");
    const events = await collectTurn(runtime, handle);

    expect(calls).toBe(1);
    const error = expectDefined(events.find((ev) => ev.type === "error"));
    if (error.type === "error") expect(error.message.length).toBeGreaterThan(0);
    expect(events.some((ev) => ev.type === "done")).toBe(false);
  });
});

describe("M5 quality gates — artifact PUT edge cases", () => {
  async function setupProject() {
    const rootDir = makeTempDir();
    const app = startBotFactoryDaemon({ rootDir, port: 0 });
    runningApps.push(app);
    const token = readFileSync(join(rootDir, "system", ".daemon-token"), "utf8").trim();
    const { project } = app.engine.executeCommand({
      commandId: `m5_prj_${crypto.randomUUID()}`,
      type: "project.create",
      name: "Artifact PUT QA",
      seedDemoArtifacts: false,
    }) as { project: { id: string; rootPath: string } };
    return { app, token, project };
  }

  async function putArtifact(
    app: BotFactoryApp,
    projectId: string,
    relPath: string,
    body: { content: string; encoding?: "utf8" | "base64" },
    token?: string,
  ): Promise<Response> {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (token) headers["x-bf-token"] = token;
    return fetch(`${app.url}/api/projects/${projectId}/artifact?path=${encodeURIComponent(relPath)}`, {
      method: "PUT",
      headers,
      body: JSON.stringify(body),
    });
  }

  it("rejects unauthenticated, traversal, out-of-scope, unsupported, oversized, and malformed image writes", async () => {
    const { app, token, project } = await setupProject();

    const unauth = await putArtifact(app, project.id, "plans/notes.md", { content: "no auth" });
    expect(unauth.status).toBe(401);

    for (const relPath of ["../secrets.env", "repo/foo.md"]) {
      const res = await putArtifact(app, project.id, relPath, { content: "blocked" }, token);
      expect(res.status).toBe(403);
    }

    for (const relPath of ["plans/payload.exe", "artifacts/payload.sh"]) {
      const res = await putArtifact(app, project.id, relPath, { content: "blocked" }, token);
      expect(res.status).toBe(415);
    }

    const oversized = await putArtifact(
      app,
      project.id,
      "plans/too-large.md",
      { content: "x".repeat(2 * 1024 * 1024 + 1) },
      token,
    );
    expect(oversized.status).toBe(413);

    const invalidImage = await putArtifact(
      app,
      project.id,
      "artifacts/not-an-image.png",
      { content: "!!!not-base64!!!", encoding: "base64" },
      token,
    );
    expect(invalidImage.status).toBe(400);
    expect((await invalidImage.json()).error).toBe("invalid_base64_image");
  });

  it("writes valid UTF-8 markdown and base64 PNG artifacts atomically in their allowed roots", async () => {
    const { app, token, project } = await setupProject();
    const pngBase64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

    const md = await putArtifact(app, project.id, "plans/notes.md", { content: "# Notes\n\nUTF-8 artifact ✓\n" }, token);
    expect(md.status).toBe(200);
    const mdJson = (await md.json()) as { ok: boolean; relativePath?: string };
    expect(mdJson.ok).toBe(true);
    expect(mdJson.relativePath).toBe("plans/notes.md");
    expect(readFileSync(join(project.rootPath, "plans", "notes.md"), "utf8")).toContain("UTF-8 artifact ✓");

    const png = await putArtifact(
      app,
      project.id,
      "artifacts/pixel.png",
      { content: pngBase64, encoding: "base64" },
      token,
    );
    expect(png.status).toBe(200);
    const pngJson = (await png.json()) as { ok: boolean; relativePath?: string; sizeBytes?: number };
    expect(pngJson.ok).toBe(true);
    expect(pngJson.relativePath).toBe("artifacts/pixel.png");
    const written = readFileSync(join(project.rootPath, "artifacts", "pixel.png"));
    expect(Buffer.compare(written, Buffer.from(pngBase64, "base64"))).toBe(0);
    expect(pngJson.sizeBytes).toBe(written.byteLength);
    expect(existsSync(join(project.rootPath, "artifacts", "pixel.png"))).toBe(true);
  });
});
