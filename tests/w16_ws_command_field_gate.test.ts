/**
 * The WebSocket entry rejects an unknown command field too, not only HTTP.
 *
 * S12 wired both wire entries, but the socket was reviewed rather than driven:
 * the same check sits in front of a different transport, and an envelope key
 * (`kind`, `payload`) mistaken for a command field would break every socket
 * command while the HTTP test stayed green. This drives a real socket.
 */

import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startBotFactoryDaemon, type BotFactoryApp } from "../apps/daemon/src/index";

setDefaultTimeout(40_000);

const tempDirs: string[] = [];
const runningApps: BotFactoryApp[] = [];
const sockets: WebSocket[] = [];

function openSocket(url: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    sockets.push(ws);
    const timer = setTimeout(() => reject(new Error(`socket did not open: ${url}`)), 8000);
    ws.addEventListener("open", () => {
      clearTimeout(timer);
      resolve(ws);
    });
    ws.addEventListener("error", () => {
      clearTimeout(timer);
      reject(new Error("socket error before open"));
    });
  });
}

function ackFor(ws: WebSocket, commandId: string, ms = 8000): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no ack for ${commandId}`)), ms);
    const onMessage = (event: MessageEvent) => {
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(String(event.data)) as Record<string, unknown>;
      } catch {
        return;
      }
      if (parsed.kind !== "ack" || parsed.commandId !== commandId) return;
      clearTimeout(timer);
      ws.removeEventListener("message", onMessage);
      resolve(parsed);
    };
    ws.addEventListener("message", onMessage);
  });
}

afterEach(() => {
  while (sockets.length > 0) {
    try {
      sockets.pop()?.close();
    } catch {
      // already closed
    }
  }
  while (runningApps.length > 0) {
    try {
      runningApps.pop()?.stop();
    } catch {
      // already stopped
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

describe("S12 — the socket entry treats a command field the same way as HTTP", () => {
  it("accepts a clean command and names the field on a typo, over one connection", async () => {
    const rootDir = mkdtempSync(join(tmpdir(), "bf-w16-"));
    tempDirs.push(rootDir);
    const app = startBotFactoryDaemon({ rootDir, port: 0 });
    runningApps.push(app);
    const token = readFileSync(join(rootDir, "system", ".daemon-token"), "utf8").trim();
    const headers = { "content-type": "application/json", "x-bf-token": token };

    const created = (await (
      await fetch(`${app.url}/api/command`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          commandId: "cmd_w16_seed",
          type: "project.create",
          name: "Socket fixture",
          seedDemoArtifacts: false,
        }),
      })
    ).json()) as { result?: { project?: { id?: string } } };
    const projectId = created.result?.project?.id ?? "";
    expect(projectId.length).toBeGreaterThan(0);

    const ticketRes = await fetch(`${app.url}/api/auth/ws-ticket`, { method: "POST", headers });
    expect(ticketRes.status).toBe(200);
    const ticket = ((await ticketRes.json()) as { ticket?: string }).ticket ?? "";
    expect(ticket.length).toBeGreaterThan(0);

    const ws = await openSocket(`${app.url.replace("http", "ws")}/ws?ticket=${ticket}`);

    // A clean command: the envelope keys (kind, payload) are not command fields.
    const cleanAck = ackFor(ws, "cmd_w16_clean");
    ws.send(
      JSON.stringify({ kind: "command", payload: { commandId: "cmd_w16_clean", type: "decision.list", projectId } }),
    );
    const clean = await cleanAck;
    expect(clean.ok).toBe(true);
    expect(clean.result).toBeTruthy();

    // The same command with a typo in an optional field.
    const typoAck = ackFor(ws, "cmd_w16_typo");
    ws.send(
      JSON.stringify({
        kind: "command",
        payload: { commandId: "cmd_w16_typo", type: "decision.list", projectId, includeSupersededd: true },
      }),
    );
    const typo = await typoAck;
    expect(typo.ok).toBe(false);
    expect(String(typo.error)).toContain("invalid_command_fields:decision.list:includeSupersededd");
  });
});
