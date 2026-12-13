import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newId } from "@bot-factory/shared";
import { startBotFactoryDaemon, type BotFactoryApp } from "../apps/daemon/src/index";

setDefaultTimeout(45_000);

const tempDirs: string[] = [];
const apps: BotFactoryApp[] = [];

/** Prompt marker that must never reach the traces table. */
const PROMPT_MARKER = "SPAN-PROMPT-SECRET-MARKER";

function makeTempDir(prefix = "bf-w02-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

async function waitUntil(predicate: () => Promise<boolean>, timeoutMs = 25_000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (await predicate()) return;
    await new Promise((r) => setTimeout(r, 50));
  }
  throw new Error("waitUntil_timeout");
}

interface TraceRow {
  boundary: string;
  action: string;
  status: string;
  agentId: string | null;
  durationMs: number;
  detailJson: string;
}

async function fetchTraces(
  app: BotFactoryApp,
  token: string,
  boundary: string,
  projectId: string,
): Promise<TraceRow[]> {
  const res = await fetch(`${app.url}/api/traces?boundary=${boundary}&projectId=${projectId}&limit=50`, {
    headers: { "x-bf-token": token },
  });
  expect(res.status).toBe(200);
  const body = (await res.json()) as { traces: TraceRow[] };
  return body.traces;
}

/** Real ACP peer: answers the handshake, streams one chunk, ends the turn. */
const ACP_SCRIPT = `process.stdin.setEncoding("utf8");
let buf = "";
process.stdin.on("data", (d) => {
  buf += String(d);
  let nl;
  while ((nl = buf.indexOf("\\n")) !== -1) {
    const line = buf.slice(0, nl).trim();
    buf = buf.slice(nl + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.method === "initialize") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }) + "\\n");
    } else if (msg.method === "session/new") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "ext_span_1" } }) + "\\n");
    } else if (msg.method === "session/prompt") {
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk", content: { text: "acp turn done" } } } }) + "\\n");
      process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }) + "\\n");
    }
  }
});`;

/** Real CLI peer emitting Codex stream-json frames. */
const CODEX_SCRIPT = `let stdinData = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (d) => (stdinData += d));
process.stdin.on("end", () => {
  process.stdout.write(JSON.stringify({ type: "thread.started", thread_id: "thread_span_1" }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "item.completed", item: { id: "m1", type: "agent_message", text: "cli turn done" } }) + "\\n");
  process.stdout.write(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 10, output_tokens: 4 } }) + "\\n");
});`;

afterEach(() => {
  while (apps.length > 0) {
    try {
      apps.pop()?.stop();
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

describe("W0.2 — every ACP and CLI turn leaves exactly one harness-boundary span", () => {
  it("records a boundary=acp span for a real ACP turn, without prompt content", async () => {
    const rootDir = makeTempDir();
    const scriptPath = join(rootDir, "span-acp.ts");
    writeFileSync(scriptPath, ACP_SCRIPT, "utf8");
    const app = startBotFactoryDaemon({ rootDir, port: 0 });
    apps.push(app);
    const token = readFileSync(join(rootDir, "system", ".daemon-token"), "utf8").trim();

    // Point the built-in acp_stdio provider at the synthetic peer.
    app.engine.executeCommand({
      commandId: newId("cmd"),
      type: "config.update",
      patchJson: JSON.stringify({
        providers: { "devin-acp": { command: "bun", args: ["run", scriptPath] } },
      }),
    });

    const { project } = app.engine.executeCommand({
      commandId: newId("cmd"),
      type: "project.create",
      name: "ACP Span Lab",
      seedDemoArtifacts: false,
    }) as { project: { id: string } };

    const { agent } = app.engine.executeCommand({
      commandId: newId("cmd"),
      type: "bot.spawn",
      projectId: project.id,
      name: "ACP-Span-Bot",
      scope: "peer",
      provider: "devin-acp",
      model: "swe-2-max",
    }) as { agent: { id: string } };

    const { task } = app.engine.executeCommand({
      commandId: newId("cmd"),
      type: "task.create",
      projectId: project.id,
      title: "Produce the ACP span",
      specMd: `Say something. ${PROMPT_MARKER}`,
      priority: 1,
    }) as { task: { id: string } };

    app.engine.executeCommand({
      commandId: newId("cmd"),
      type: "task.dispatch",
      projectId: project.id,
      taskId: task.id,
      agentId: agent.id,
      autonomous: false,
    });

    await waitUntil(async () =>
      (await fetchTraces(app, token, "acp", project.id)).some((t) => t.agentId === agent.id),
    );

    const traces = await fetchTraces(app, token, "acp", project.id);
    const span = traces.find((t) => t.agentId === agent.id);
    expect(span).toBeDefined();
    if (!span) return;

    expect(span.boundary).toBe("acp");
    expect(span.action).toBe("turn");
    expect(span.status).toBe("ok");
    expect(span.durationMs).toBeGreaterThanOrEqual(0);

    const detail = JSON.parse(span.detailJson) as Record<string, unknown>;
    expect(detail.model).toBe("swe-2-max");
    expect(detail.provider).toBe("devin-acp");
    expect(typeof detail.startedAt).toBe("string");
    expect(Number.isFinite(Date.parse(String(detail.startedAt)))).toBe(true);

    // The boundary span is metadata only: no prompt, no completion text.
    expect(span.detailJson).not.toContain(PROMPT_MARKER);
    expect(span.detailJson).not.toContain("acp turn done");
  });

  it("records a boundary=cli span for a real cli_stream turn", async () => {
    const rootDir = makeTempDir();
    const scriptPath = join(rootDir, "span-codex.ts");
    writeFileSync(scriptPath, CODEX_SCRIPT, "utf8");
    const app = startBotFactoryDaemon({ rootDir, port: 0 });
    apps.push(app);
    const token = readFileSync(join(rootDir, "system", ".daemon-token"), "utf8").trim();

    app.engine.executeCommand({
      commandId: newId("cmd"),
      type: "config.update",
      patchJson: JSON.stringify({
        providers: {
          "codex-span": {
            runtime: "cli_stream",
            adapter: "codex",
            command: "bun",
            args: ["run", scriptPath],
            models: { "gpt-5-codex": { id: "gpt-5-codex", capabilities: ["coding"], tier: "flagship" } },
          },
        },
      }),
    });

    const { project } = app.engine.executeCommand({
      commandId: newId("cmd"),
      type: "project.create",
      name: "CLI Span Lab",
      seedDemoArtifacts: false,
    }) as { project: { id: string } };

    const { agent } = app.engine.executeCommand({
      commandId: newId("cmd"),
      type: "bot.spawn",
      projectId: project.id,
      name: "CLI-Span-Bot",
      scope: "peer",
      provider: "codex-span",
      model: "gpt-5-codex",
    }) as { agent: { id: string } };

    const { task } = app.engine.executeCommand({
      commandId: newId("cmd"),
      type: "task.create",
      projectId: project.id,
      title: "Produce the CLI span",
      specMd: `Say something. ${PROMPT_MARKER}`,
      priority: 1,
    }) as { task: { id: string } };

    app.engine.executeCommand({
      commandId: newId("cmd"),
      type: "task.dispatch",
      projectId: project.id,
      taskId: task.id,
      agentId: agent.id,
      autonomous: false,
    });

    await waitUntil(async () =>
      (await fetchTraces(app, token, "cli", project.id)).some((t) => t.agentId === agent.id),
    );

    const traces = await fetchTraces(app, token, "cli", project.id);
    const span = traces.find((t) => t.agentId === agent.id);
    expect(span).toBeDefined();
    if (!span) return;

    expect(span.boundary).toBe("cli");
    expect(span.action).toBe("turn");
    expect(span.status).toBe("ok");

    const detail = JSON.parse(span.detailJson) as Record<string, unknown>;
    expect(detail.model).toBe("gpt-5-codex");
    expect(detail.provider).toBe("codex-span");
    expect(span.detailJson).not.toContain(PROMPT_MARKER);
  });
});
