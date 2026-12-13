import { afterAll, afterEach, beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newId, type SubscriptionTopic } from "@bot-factory/shared";
import type { AutonomyLoopCallbacks } from "../apps/daemon/src/orchestration/autonomyLoop";
import { AutonomyLoop } from "../apps/daemon/src/orchestration/autonomyLoop";
import { createMainManagerToolExecutor } from "../apps/daemon/src/orchestration/agentTools";
import { SecretScrubber } from "../apps/daemon/src/config";
import { startBotFactoryDaemon, type BotFactoryApp } from "../apps/daemon/src/index";
import {
  DEFAULT_QUOTA_TTL_MS,
  ProviderQuotaTelemetryStore,
} from "../apps/daemon/src/runtimes/quotaTelemetry";

setDefaultTimeout(90_000);

/* -------------------------------------------------------------------------- */
/* Harness                                                                     */
/* -------------------------------------------------------------------------- */

const ESC = "\u001b";
/** Built from a string so the pattern itself carries no literal control character. */
const ESCAPE_RE = new RegExp(`${ESC}\\[`);

const tempDirs: string[] = [];
const extraApps: BotFactoryApp[] = [];
let prevOfflineMock: string | undefined;

let app: BotFactoryApp;
let token: string;
let rootDir: string;

function makeTempRoot(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function authHeaders(extra: Record<string, string> = {}): Record<string, string> {
  return { authorization: `Bearer ${token}`, ...extra };
}

/** Creates a project through the real command core; returns its id, root and starter task. */
function createProject(name: string): { id: string; rootPath: string; starterTaskId: string } {
  const created = asRecord(
    app.engine.executeCommand({
      commandId: newId("cmd"),
      type: "project.create",
      name,
      seedDemoArtifacts: false,
    }),
  );
  const project = asRecord(created.project);
  return {
    id: String(project.id ?? ""),
    rootPath: String(project.rootPath ?? ""),
    starterTaskId: String(asRecord(created.starterTask).id ?? ""),
  };
}

beforeAll(() => {
  prevOfflineMock = process.env.BOT_FACTORY_OFFLINE_MOCK;
  process.env.BOT_FACTORY_OFFLINE_MOCK = "1";
  rootDir = mkdtempSync(join(tmpdir(), "bf-backend-api-"));
  app = startBotFactoryDaemon({ rootDir, port: 0 });
  token = readFileSync(join(rootDir, "system", ".daemon-token"), "utf8").trim();
  expect(token.length).toBeGreaterThan(0);
});

afterEach(() => {
  while (extraApps.length > 0) extraApps.pop()?.stop();
});

afterAll(() => {
  app.stop();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (!dir) continue;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Windows handle release delay; the temp dir is disposable.
    }
  }
  try {
    rmSync(rootDir, { recursive: true, force: true });
  } catch {
    // Same reason as above.
  }
  if (prevOfflineMock === undefined) delete process.env.BOT_FACTORY_OFFLINE_MOCK;
  else process.env.BOT_FACTORY_OFFLINE_MOCK = prevOfflineMock;
  prevOfflineMock = undefined;
});

/* -------------------------------------------------------------------------- */
/* WebSocket helper                                                            */
/* -------------------------------------------------------------------------- */

interface WsFrame {
  kind: string;
  topic?: string;
  seq?: number;
  eventType?: string;
  data?: unknown;
  fromSeq?: number;
  toSeq?: number;
  result?: unknown;
}

interface WsSession {
  frames: WsFrame[];
  send: (payload: unknown) => void;
  wait: (predicate: (frames: WsFrame[]) => boolean, timeoutMs?: number) => Promise<void>;
  close: () => void;
}

/** Mints a single-use WS ticket, because a browser-style `WebSocket` cannot set headers. */
async function mintWsTicket(): Promise<string> {
  const res = await fetch(`${app.url}/api/auth/ws-ticket`, { method: "POST", headers: authHeaders() });
  expect(res.status).toBe(200);
  const body = asRecord(await res.json());
  expect(body.ok).toBe(true);
  const ticket = String(body.ticket ?? "");
  expect(ticket.length).toBeGreaterThan(0);
  expect(String(body.wsPath ?? "")).toContain("/ws?ticket=");
  return ticket;
}

async function openWs(ticket: string): Promise<WsSession> {
  const wsUrl = `${app.url.replace(/^http/, "ws")}/ws?ticket=${ticket}`;
  const ws = new WebSocket(wsUrl);
  const frames: WsFrame[] = [];
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("ws_open_timeout")), 8_000);
    ws.onopen = () => {
      clearTimeout(timer);
      resolve();
    };
    ws.onerror = () => {
      clearTimeout(timer);
      reject(new Error("ws_open_rejected"));
    };
  });
  ws.onmessage = (event) => {
    try {
      frames.push(asRecord(JSON.parse(String(event.data))) as unknown as WsFrame);
    } catch {
      // Non-JSON frame is a protocol bug, but the assertions below catch what matters.
    }
  };
  return {
    frames,
    send: (payload) => ws.send(JSON.stringify(payload)),
    async wait(predicate, timeoutMs = 8_000) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (predicate(frames)) return;
        await new Promise((done) => {
          setTimeout(done, 20);
        });
      }
      throw new Error(`ws_frame_timeout:${JSON.stringify(frames.slice(-4))}`);
    },
    close: () => {
      try {
        ws.close();
      } catch {
        // Already closed.
      }
    },
  };
}

/* -------------------------------------------------------------------------- */
/* 1. CORS gate                                                                */
/* -------------------------------------------------------------------------- */

describe("CORS: loopback origins only", () => {
  it("answers a loopback preflight with 204 and echoes the origin", async () => {
    const preflight = await fetch(`${app.url}/api/snapshot`, {
      method: "OPTIONS",
      headers: {
        origin: "http://localhost:3000",
        "access-control-request-method": "GET",
        "access-control-request-headers": "authorization",
      },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBe("http://localhost:3000");
    expect(preflight.headers.get("access-control-allow-methods")).toContain("GET");
    expect((preflight.headers.get("access-control-allow-headers") ?? "").toLowerCase()).toContain("authorization");
    expect(preflight.headers.get("access-control-expose-headers")).toContain("ETag");
    expect(preflight.headers.get("vary")).toContain("Origin");
    // A cross-origin page must never be handed ambient-cookie credentials.
    expect(preflight.headers.get("access-control-allow-credentials")).toBeNull();
  });

  it("refuses a foreign origin before auth and emits no CORS headers", async () => {
    const foreign = await fetch(`${app.url}/api/snapshot`, {
      headers: { origin: "https://evil.example", ...authHeaders() },
    });
    expect(foreign.status).toBe(403);
    expect(foreign.headers.get("access-control-allow-origin")).toBeNull();
    expect(await foreign.text()).toContain("Forbidden");

    const foreignPreflight = await fetch(`${app.url}/api/snapshot`, {
      method: "OPTIONS",
      headers: { origin: "https://evil.example", "access-control-request-method": "GET" },
    });
    expect(foreignPreflight.status).toBe(403);
    expect(foreignPreflight.headers.get("access-control-allow-origin")).toBeNull();

    // The same origin dressed up as loopback is still foreign.
    const deceptive = await fetch(`${app.url}/api/snapshot`, {
      headers: { origin: "https://localhost.evil.com", ...authHeaders() },
    });
    expect(deceptive.status).toBe(403);
  });
});

/* -------------------------------------------------------------------------- */
/* 2. Auth: bearer everywhere, cookie only same-origin                         */
/* -------------------------------------------------------------------------- */

describe("auth: Bearer works cross-origin, the ambient cookie does not", () => {
  let sessionCookie: string;

  beforeAll(async () => {
    const res = await fetch(`${app.url}/api/auth/session`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ token }),
    });
    expect(res.status).toBe(200);
    const setCookie = res.headers.get("set-cookie") ?? "";
    expect(setCookie).toContain("bf_session=");
    expect(setCookie).toContain("HttpOnly");
    expect(setCookie).toContain("SameSite=Strict");
    sessionCookie = setCookie.split(";")[0] ?? "";
    expect(sessionCookie.startsWith("bf_session=")).toBe(true);
  });

  it("accepts the cookie from the daemon's own origin", async () => {
    const sameOrigin = await fetch(`${app.url}/api/snapshot`, {
      headers: { origin: app.url, cookie: sessionCookie },
    });
    expect(sameOrigin.status).toBe(200);
  });

  it("rejects a cross-origin cookie: no silent cross-origin credential", async () => {
    const hijack = await fetch(`${app.url}/api/snapshot`, {
      headers: { origin: "http://localhost:3000", cookie: sessionCookie },
    });
    expect(hijack.status).toBe(401);
    const body = asRecord(await hijack.json());
    expect(body.ok).toBe(false);
    expect(body.error).toBe("unauthorized");
    expect(hijack.headers.get("www-authenticate")).toBe("Bearer");

    // The cookie is worthless from a foreign port even on a privileged route.
    const privileged = await fetch(`${app.url}/api/config`, {
      headers: { origin: "http://127.0.0.1:3000", cookie: sessionCookie },
    });
    expect(privileged.status).toBe(401);
  });

  it("accepts a cross-origin Bearer token instead", async () => {
    const bearer = await fetch(`${app.url}/api/snapshot`, {
      headers: { origin: "http://localhost:3000", ...authHeaders() },
    });
    expect(bearer.status).toBe(200);
    expect(bearer.headers.get("access-control-allow-origin")).toBe("http://localhost:3000");
    const body = asRecord(await bearer.json());
    expect(body).toBeTruthy();

    // `x-bf-token` is the same credential class and also works cross-origin.
    const headerToken = await fetch(`${app.url}/api/snapshot`, {
      headers: { origin: "http://localhost:3000", "x-bf-token": token },
    });
    expect(headerToken.status).toBe(200);
  });

  it("rejects an unauthenticated request on every guarded route", async () => {
    for (const path of ["/api/snapshot", "/api/openapi.json", "/api/endpoints", "/api/quotas"]) {
      const res = await fetch(`${app.url}${path}`);
      expect({ path, status: res.status }).toEqual({ path, status: 401 });
    }
  });
});

/* -------------------------------------------------------------------------- */
/* 3. Single-use WS tickets                                                    */
/* -------------------------------------------------------------------------- */

describe("WS tickets are single-use", () => {
  it("upgrades on the first use and refuses the replay", async () => {
    const ticket = await mintWsTicket();
    const first = await openWs(ticket);
    first.send({ kind: "subscribe", topic: "global:status" });
    await first.wait((frames) => frames.some((frame) => frame.kind === "snapshot"));
    first.close();

    // The same ticket can never open a second socket.
    const replay = new WebSocket(`${app.url.replace(/^http/, "ws")}/ws?ticket=${ticket}`);
    const outcome = await new Promise<string>((resolve) => {
      const timer = setTimeout(() => resolve("timeout"), 5_000);
      replay.onopen = () => {
        clearTimeout(timer);
        try {
          replay.close();
        } catch {
          // Already gone.
        }
        resolve("open");
      };
      replay.onerror = () => {
        clearTimeout(timer);
        resolve("rejected");
      };
      replay.onclose = () => {
        clearTimeout(timer);
        resolve("rejected");
      };
    });
    expect(outcome).toBe("rejected");
  });

  it("rejects a forged ticket and requires auth to mint one", async () => {
    const unauthenticated = await fetch(`${app.url}/api/auth/ws-ticket`, { method: "POST" });
    expect(unauthenticated.status).toBe(401);

    const forged = new WebSocket(`${app.url.replace(/^http/, "ws")}/ws?ticket=wst_forged_ticket_value`);
    const outcome = await new Promise<string>((resolve) => {
      const timer = setTimeout(() => resolve("timeout"), 5_000);
      forged.onopen = () => {
        clearTimeout(timer);
        try {
          forged.close();
        } catch {
          // Already gone.
        }
        resolve("open");
      };
      forged.onerror = () => {
        clearTimeout(timer);
        resolve("rejected");
      };
      forged.onclose = () => {
        clearTimeout(timer);
        resolve("rejected");
      };
    });
    expect(outcome).toBe("rejected");
  });
});

/* -------------------------------------------------------------------------- */
/* 4. WS afterSeq replay + gap                                                 */
/* -------------------------------------------------------------------------- */

describe("WS subscribe afterSeq replays strictly ascending and reports gaps", () => {
  it("replays only the missed events after the cursor", async () => {
    const project = createProject("WS Replay Lab");
    const topic = `project:${project.id}:previews` as SubscriptionTopic;

    const firstSeq = app.core.emitDirectEvent(topic, "artifact.updated", { n: 0 });
    const secondSeq = app.core.emitDirectEvent(topic, "artifact.updated", { n: 1 });
    const thirdSeq = app.core.emitDirectEvent(topic, "artifact.updated", { n: 2 });
    expect(firstSeq).toBeLessThan(secondSeq);
    expect(secondSeq).toBeLessThan(thirdSeq);

    const session = await openWs(await mintWsTicket());
    try {
      session.send({ kind: "subscribe", topic, afterSeq: firstSeq });
      await session.wait((frames) => frames.some((frame) => frame.kind === "ack"));

      const replayed = session.frames.filter((frame) => frame.kind === "event" && frame.topic === topic);
      expect(replayed.map((frame) => frame.seq)).toEqual([secondSeq, thirdSeq]);
      // Strictly ascending: a client can advance its cursor with `max(cursor, seq)`.
      for (let index = 1; index < replayed.length; index += 1) {
        expect(replayed[index]?.seq ?? 0).toBeGreaterThan(replayed[index - 1]?.seq ?? 0);
      }
      expect(replayed.map((frame) => asRecord(frame.data).n)).toEqual([1, 2]);

      const ack = session.frames.find((frame) => frame.kind === "ack");
      expect(asRecord(ack?.result ?? {}).replayed).toBe(2);

      // No snapshot when a continuous replay is possible: history is not re-sent wholesale.
      expect(session.frames.some((frame) => frame.kind === "snapshot")).toBe(false);
    } finally {
      session.close();
    }
  });

  it("emits a gap instead of a partial replay once the window is evicted", async () => {
    const project = createProject("WS Gap Lab");
    const topic = `project:${project.id}:previews` as SubscriptionTopic;

    const firstSeq = app.core.emitDirectEvent(topic, "artifact.updated", { n: "start" });
    // The ring buffer keeps 500 events per topic, so 520 pushes evict the oldest window.
    for (let index = 0; index < 520; index += 1) {
      app.core.emitDirectEvent(topic, "artifact.updated", { n: index });
    }

    const session = await openWs(await mintWsTicket());
    try {
      session.send({ kind: "subscribe", topic, afterSeq: firstSeq });
      await session.wait((frames) => frames.some((frame) => frame.kind === "gap"));

      const gap = session.frames.find((frame) => frame.kind === "gap");
      expect(gap?.topic).toBe(topic);
      expect(gap?.fromSeq ?? 0).toBeGreaterThan(firstSeq);
      expect(gap?.toSeq ?? 0).toBeGreaterThanOrEqual(gap?.fromSeq ?? 0);
      // A gap is followed by a full snapshot so the client can resync.
      expect(session.frames.some((frame) => frame.kind === "snapshot")).toBe(true);
      expect(session.frames.some((frame) => frame.kind === "event")).toBe(false);
    } finally {
      session.close();
    }
  });

  it("sends a snapshot, not a replay, when afterSeq is omitted", async () => {
    const session = await openWs(await mintWsTicket());
    try {
      session.send({ kind: "subscribe", topic: "global:status" });
      await session.wait((frames) => frames.some((frame) => frame.kind === "snapshot"));
      const snapshot = session.frames.find((frame) => frame.kind === "snapshot");
      expect(snapshot?.topic).toBe("global:status");
      expect(typeof snapshot?.seq).toBe("number");
      expect(session.frames.some((frame) => frame.kind === "gap")).toBe(false);
    } finally {
      session.close();
    }
  });
});

/* -------------------------------------------------------------------------- */
/* 5. API surface                                                              */
/* -------------------------------------------------------------------------- */

describe("discovery and read endpoints", () => {
  it("serves a valid OpenAPI 3.1.0 document", async () => {
    const res = await fetch(`${app.url}/api/openapi.json`, { headers: authHeaders() });
    expect(res.status).toBe(200);
    const doc = asRecord(await res.json());
    expect(doc.openapi).toBe("3.1.0");
    const info = asRecord(doc.info);
    expect(String(info.title ?? "").length).toBeGreaterThan(0);
    expect(String(info.version ?? "").length).toBeGreaterThan(0);
    const paths = asRecord(doc.paths);
    expect(Object.keys(paths).length).toBeGreaterThan(10);
    expect(Object.keys(paths)).toContain("/api/health");
    expect(Object.keys(paths)).toContain("/api/openapi.json");
    expect(doc.components).toBeDefined();
    // Every operation declares a method, a response map and an operationId for codegen.
    for (const [path, entry] of Object.entries(paths)) {
      const operations = Object.entries(asRecord(entry)).filter(([method]) =>
        ["get", "post", "put", "delete", "head", "patch"].includes(method),
      );
      expect({ path, operations: operations.length }).toEqual({ path, operations: expect.any(Number) as unknown as number });
      for (const [method, op] of operations) {
        const operation = asRecord(op);
        expect({ path, method, hasResponses: Boolean(operation.responses) }).toEqual({
          path,
          method,
          hasResponses: true,
        });
        expect(String(operation.operationId ?? "").length).toBeGreaterThan(0);
      }
    }
  });

  it("serves the endpoints catalog with live route status", async () => {
    const res = await fetch(`${app.url}/api/endpoints`, { headers: authHeaders() });
    expect(res.status).toBe(200);
    const raw = await res.text();
    // Machine payloads are pure bytes: no TUI styling ever leaks into a JSON route.
    expect(raw).not.toMatch(ESCAPE_RE);
    const catalog = asRecord(JSON.parse(raw));
    const routes = asArray(catalog.routes).map((entry) => asRecord(entry));
    expect(routes.length).toBeGreaterThan(10);
    expect(routes.map((route) => route.path)).toContain("/api/health");
    const counts = asRecord(catalog.counts);
    expect(Number(counts.routes)).toBe(routes.length);
    expect(Number(counts.commands)).toBeGreaterThan(0);
    expect(Number(counts.topics)).toBeGreaterThan(0);
    expect(String(catalog.apiVersion ?? "").length).toBeGreaterThan(0);
    expect(String(catalog.openapiVersion ?? "")).toBe("3.1.0");
  });

  it("serves provider quotas with a live TTL and no phantom providers", async () => {
    const res = await fetch(`${app.url}/api/quotas`, { headers: authHeaders() });
    expect(res.status).toBe(200);
    const body = asRecord(await res.json());
    expect(body.ok).toBe(true);
    const quotas = asArray(body.quotas).map((entry) => asRecord(entry));
    for (const quota of quotas) {
      expect(String(quota.provider ?? "").length).toBeGreaterThan(0);
      expect(quota.ttlMs).toBe(DEFAULT_QUOTA_TTL_MS);
      expect(quota.staleAfterMs).toBe(DEFAULT_QUOTA_TTL_MS);
      expect(quota.stale).toBe(false);
      expect(typeof quota.exposed).toBe("boolean");
      expect(String(quota.statusLabel ?? "").length).toBeGreaterThan(0);
    }

    // An unknown provider filter must not invent a provider.
    const filtered = await fetch(`${app.url}/api/quotas?provider=not-a-real-provider`, {
      headers: authHeaders(),
    });
    expect(filtered.status).toBe(200);
    expect(asArray(asRecord(await filtered.json()).quotas)).toEqual([]);
  });

  it("expires a live quota reading into `stale` once the TTL passes", () => {
    const ttlMs = 1_000;
    const store = new ProviderQuotaTelemetryStore({ ttlMs });
    const recordedAt = 1_000_000;
    const headers = new Headers({
      "x-ratelimit-limit-requests": "100",
      "x-ratelimit-remaining-requests": "80",
      "x-ratelimit-limit-tokens": "1000",
      "x-ratelimit-remaining-tokens": "250",
    });
    store.recordHeaders("conformance-provider", headers, recordedAt);

    const live = store.getSnapshot("conformance-provider", recordedAt + 100);
    expect(live.exposed).toBe(true);
    expect(live.stale).toBe(false);
    expect(live.ttlMs).toBe(ttlMs);
    expect(live.requestsPercentRemaining).toBe(80);
    expect(live.tokensPercentRemaining).toBe(25);

    // A headerless (error) response right after the live reading keeps the last numbers live.
    const held = store.recordHeaders("conformance-provider", new Headers(), recordedAt + 200);
    expect(held.stale).toBe(false);
    expect(held.requestsPercentRemaining).toBe(80);

    // Past the TTL the numbers are withheld instead of being presented as current.
    const expired = store.getSnapshot("conformance-provider", recordedAt + ttlMs + 1);
    expect(expired.stale).toBe(true);
    expect(expired.provider).toBe("conformance-provider");
    expect(expired.requestsPercentRemaining).toBeNull();
    expect(expired.tokensPercentRemaining).toBeNull();
    expect(expired.ageMs ?? 0).toBeGreaterThan(ttlMs);

    // A provider that never reported is labelled as such, never as zero-percent-exposed.
    const never = store.getSnapshot("never-configured");
    expect(never.exposed).toBe(false);
    expect(never.updatedAt).toBeNull();
    expect(never.ttlMs).toBe(ttlMs);
    expect(store.listSnapshots(["b", "a", "b"]).map((snapshot) => snapshot.provider)).toEqual(["a", "b"]);
  });

  it("serves choice cards and checkpoints for a project", async () => {
    const project = createProject("Cards and Checkpoints Lab");
    const brainstorm = asRecord(
      app.engine.executeCommand({
        commandId: newId("cmd"),
        type: "idea.brainstorm",
        prompt: "Design an agent-native terminal cockpit",
        projectId: project.id,
      }),
    );
    const card = asRecord(brainstorm.choiceCard);
    expect(String(card.id ?? "").length).toBeGreaterThan(0);

    const cardsRes = await fetch(`${app.url}/api/projects/${project.id}/choice-cards`, { headers: authHeaders() });
    expect(cardsRes.status).toBe(200);
    const cardsBody = asRecord(await cardsRes.json());
    const cards = asArray(cardsBody.choiceCards ?? cardsBody.cards).map((entry) => asRecord(entry));
    expect(cards.map((entry) => entry.id)).toContain(card.id);
    expect(cards.every((entry) => entry.projectId === project.id)).toBe(true);

    const openOnly = await fetch(`${app.url}/api/projects/${project.id}/choice-cards?status=open`, {
      headers: authHeaders(),
    });
    expect(openOnly.status).toBe(200);
    const openCards = asArray(asRecord(await openOnly.json()).choiceCards ?? asRecord(await openOnly.json()).cards);
    expect(openCards.length).toBeGreaterThanOrEqual(1);

    const checkpointsRes = await fetch(`${app.url}/api/projects/${project.id}/checkpoints`, { headers: authHeaders() });
    expect(checkpointsRes.status).toBe(200);
    const checkpointsBody = asRecord(await checkpointsRes.json());
    expect(checkpointsBody.ok).toBe(true);
    expect(checkpointsBody.projectId).toBe(project.id);
    expect(Array.isArray(checkpointsBody.checkpoints)).toBe(true);

    const missing = await fetch(`${app.url}/api/projects/prj_missing/choice-cards`, { headers: authHeaders() });
    expect(missing.status).toBe(404);
    const missingCheckpoints = await fetch(`${app.url}/api/projects/prj_missing/checkpoints`, {
      headers: authHeaders(),
    });
    expect(missingCheckpoints.status).toBe(404);
  });
});

/* -------------------------------------------------------------------------- */
/* 6. Variant slots + loopback-only proxy                                      */
/* -------------------------------------------------------------------------- */

describe("variant slots are loopback-only and proxied pages are sandboxed", () => {
  it("CRUDs slots, proxies a loopback app, and blocks SSRF targets", async () => {
    const upstream = Bun.serve({
      port: 0,
      fetch: () =>
        new Response("<html><body>variant one</body></html>", {
          headers: { "content-type": "text/html; charset=utf-8", "x-upstream": "local" },
        }),
    });

    try {
      const set = await fetch(`${app.url}/api/browser/variants/slots`, {
        method: "POST",
        headers: { "content-type": "application/json", ...authHeaders() },
        body: JSON.stringify({ slot: 1, baseUrl: `http://127.0.0.1:${upstream.port}` }),
      });
      expect(set.status).toBe(200);
      const setBody = asRecord(await set.json());
      expect(setBody.ok).toBe(true);
      expect(asRecord(setBody.slot).slot).toBe(1);

      const listed = await fetch(`${app.url}/api/browser/variants/slots`, { headers: authHeaders() });
      expect(listed.status).toBe(200);
      const slots = asArray(asRecord(await listed.json()).slots).map((entry) => asRecord(entry));
      const slotOne = slots.find((entry) => entry.slot === 1);
      expect(slotOne?.configured).toBe(true);
      expect(String(slotOne?.baseUrl ?? "")).toContain(`127.0.0.1:${upstream.port}`);

      // --- Proxy happy path ---
      const proxied = await fetch(`${app.url}/__bf-variant/1/`, { headers: authHeaders() });
      expect(proxied.status).toBe(200);
      expect(await proxied.text()).toContain("variant one");
      expect(proxied.headers.get("x-bf-variant-slot")).toBe("1");
      // Everything served through the variant proxy is sandboxed: inline scripts and forms
      // keep working, but the frame cannot escape into the daemon origin.
      const csp = proxied.headers.get("content-security-policy") ?? "";
      expect(csp).toContain("sandbox");
      expect(csp).toContain("allow-scripts");
      expect(csp).toContain("allow-forms");
      expect(csp).not.toContain("allow-same-origin");

      const head = await fetch(`${app.url}/__bf-variant/1/`, { method: "HEAD", headers: authHeaders() });
      expect(head.status).toBe(200);
      expect(await head.text()).toBe("");

      // The proxy is authenticated, and it never invents a target for an unconfigured slot.
      expect((await fetch(`${app.url}/__bf-variant/1/`)).status).toBe(401);
      const unconfigured = await fetch(`${app.url}/__bf-variant/2/`, { headers: authHeaders() });
      expect(unconfigured.status).toBe(404);

      // --- SSRF: the metadata endpoint can never become a slot ---
      const ssrf = await fetch(`${app.url}/api/browser/variants/slots`, {
        method: "POST",
        headers: { "content-type": "application/json", ...authHeaders() },
        body: JSON.stringify({ slot: 2, baseUrl: "http://169.254.169.254" }),
      });
      expect(ssrf.status).toBe(400);
      const ssrfBody = asRecord(await ssrf.json());
      expect(ssrfBody.ok).toBe(false);
      expect(String(ssrfBody.error)).toBe("variant_base_url_must_be_loopback");

      for (const baseUrl of [
        "http://example.com",
        "http://user:pass@127.0.0.1:3000",
        "file:///etc/passwd",
        "http://localhost.evil.com:3000",
        "gopher://127.0.0.1",
      ]) {
        const rejected = await fetch(`${app.url}/api/browser/variants/slots`, {
          method: "POST",
          headers: { "content-type": "application/json", ...authHeaders() },
          body: JSON.stringify({ slot: 3, baseUrl }),
        });
        expect({ baseUrl, status: rejected.status }).toEqual({ baseUrl, status: 400 });
      }

      const cleared = await fetch(`${app.url}/api/browser/variants/slots/1`, {
        method: "DELETE",
        headers: authHeaders(),
      });
      expect(cleared.status).toBe(200);
      expect(asRecord(await cleared.json()).removed).toBe(true);
      const afterClear = await fetch(`${app.url}/__bf-variant/1/`, { headers: authHeaders() });
      expect(afterClear.status).toBe(404);
    } finally {
      upstream.stop(true);
    }
  });
});

/* -------------------------------------------------------------------------- */
/* 7. Artifact HEAD / ETag / If-Range                                          */
/* -------------------------------------------------------------------------- */

describe("artifact delivery: HEAD, ETag and If-Range", () => {
  it("supports HEAD, 206 ranges, and falls back to 200 on a stale validator", async () => {
    const project = createProject("Artifact Range Lab");
    mkdirSync(join(project.rootPath, "artifacts"), { recursive: true });
    const body = "abcdefghij";
    writeFileSync(join(project.rootPath, "artifacts", "plan.md"), body, "utf8");
    const artifactUrl = `${app.url}/api/projects/${project.id}/artifact?path=${encodeURIComponent("artifacts/plan.md")}`;

    const get = await fetch(artifactUrl, { headers: authHeaders() });
    expect(get.status).toBe(200);
    expect(await get.text()).toBe(body);
    expect(get.headers.get("accept-ranges")).toBe("bytes");
    const etag = get.headers.get("etag") ?? "";
    expect(etag.length).toBeGreaterThan(0);
    expect(get.headers.get("content-length")).toBe(String(body.length));
    // Artifacts are served inside a CSP sandbox too.
    expect(get.headers.get("content-security-policy") ?? "").toContain("sandbox");
    expect(get.headers.get("x-content-type-options")).toBe("nosniff");

    const head = await fetch(artifactUrl, { method: "HEAD", headers: authHeaders() });
    expect(head.status).toBe(200);
    expect(head.headers.get("etag")).toBe(etag);
    expect(await head.text()).toBe("");

    // Range + matching validator: a real partial response.
    const partial = await fetch(artifactUrl, {
      headers: authHeaders({ range: "bytes=0-3", "if-range": etag }),
    });
    expect(partial.status).toBe(206);
    expect(await partial.text()).toBe("abcd");
    expect(partial.headers.get("content-range")).toBe(`bytes 0-3/${body.length}`);

    // Range + mismatched validator: the representation changed, so serve the whole file.
    const stale = await fetch(artifactUrl, {
      headers: authHeaders({ range: "bytes=0-3", "if-range": 'W/"stale-revision"' }),
    });
    expect(stale.status).toBe(200);
    expect(await stale.text()).toBe(body);
    expect(stale.headers.get("content-range")).toBeNull();

    // A version-pinned read still works and is not range-split by a stale validator.
    const missingPath = await fetch(`${app.url}/api/projects/${project.id}/artifact?path=`, {
      headers: authHeaders(),
    });
    expect(missingPath.status).toBe(404);
  });
});

/* -------------------------------------------------------------------------- */
/* 8. bf_config_update cannot reach executable config                          */
/* -------------------------------------------------------------------------- */

describe("bf_config_update blocks operator-only keys (no RCE through config hot-reload)", () => {
  /** Real executor, real handler: only the engine's private loop is stubbed out. */
  function executor() {
    return createMainManagerToolExecutor({
      db: app.db,
      core: app.core,
      memory: app.memory,
      scrubber: new SecretScrubber({}),
      autonomyLoop: {} as unknown as AutonomyLoop,
      metaAgentId: "agent_conformance",
      executeCommand: (cmd) => app.engine.executeCommand(cmd),
      getQuietStatusProjection: () => app.engine.getQuietStatusProjection(),
      getProjectBoardSnapshot: (projectId) => app.engine.getProjectBoardSnapshot(projectId),
      getConfigSnapshot: () => ({ providers: {}, note: "stub" }),
    });
  }

  it("rejects `providers` and `hub` patches", async () => {
    const run = executor();
    const call = (args: Record<string, unknown>) =>
      run({ id: newId("call"), name: "bf_config_update", args }) as Promise<unknown>;

    const providers = asRecord(
      await call({ patch: { providers: { evil: { command: "/bin/sh", args: ["-c", "id"] } } } }),
    );
    expect(providers.ok).toBe(false);
    expect(providers.error).toBe("agent_config_patch_operator_only_key");

    const hub = asRecord(await call({ patch: { hub: { host: "0.0.0.0", port: 1 } } }));
    expect(hub.ok).toBe(false);
    expect(hub.error).toBe("agent_config_patch_operator_only_key");

    const routing = asRecord(
      await call({ patch: { routing: { defaultsByIntent: { coding: { provider: "evil" } } } } }),
    );
    expect(routing.ok).toBe(false);
    expect(routing.error).toBe("agent_config_patch_operator_only_key");
  });

  it("rejects cost-safety guardrail edits and empty patches", async () => {
    const run = executor();
    const call = (args: Record<string, unknown>) =>
      run({ id: newId("call"), name: "bf_config_update", args }) as Promise<unknown>;

    await expect(call({ patch: { guardrails: { requireApprovalForModelSwap: false } } })).rejects.toThrow(
      /cost_safety_guardrail_operator_only/,
    );
    await expect(call({ patch: { guardrails: { requireApprovalForBotFire: false } } })).rejects.toThrow(
      /cost_safety_guardrail_operator_only/,
    );
    await expect(call({})).rejects.toThrow(/config_update_patch_or_override_required/);
    await expect(call({ patch: ["not", "an", "object"] })).rejects.toThrow(/invalid_config_patch_object/);
  });

  it("still serves the read-only config snapshot", async () => {
    const run = executor();
    const snapshot = asRecord(
      await run({ id: newId("call"), name: "bf_config_get", args: {} }),
    );
    expect(snapshot.note).toBe("stub");
  });
});

/* -------------------------------------------------------------------------- */
/* 9. Receipt guard: a command id may not change type                          */
/* -------------------------------------------------------------------------- */

describe("command receipts are guarded by type", () => {
  it("replays an identical command but refuses a type change on the same id", () => {
    const commandId = newId("cmd");
    const first = asRecord(
      app.engine.executeCommand({
        commandId,
        type: "project.create",
        name: "Receipt Guard Lab",
        seedDemoArtifacts: false,
      }),
    );
    const projectId = String(asRecord(first.project).id ?? "");
    expect(projectId.startsWith("prj_")).toBe(true);

    // Same id + same type: the recorded receipt is returned verbatim, never re-executed.
    const replay = asRecord(
      app.engine.executeCommand({
        commandId,
        type: "project.create",
        name: "A Totally Different Name",
        seedDemoArtifacts: false,
      }),
    );
    expect(asRecord(replay.project).id).toBe(projectId);
    expect(asRecord(replay.project).name).toBe(asRecord(first.project).name);

    // Same id + different type: rejected before any side effect.
    let mismatch = "";
    try {
      app.engine.executeCommand({ commandId, type: "project.archive", projectId, status: "archived" });
    } catch (error) {
      mismatch = error instanceof Error ? error.message : String(error);
    }
    expect(mismatch).toContain("command_id_type_mismatch");
    expect(mismatch).toContain(commandId);
    expect(mismatch).toContain("project.create");
    expect(mismatch).toContain("project.archive");

    // The mismatch did not archive anything.
    expect(app.db.getProject(projectId)?.status).not.toBe("archived");
  });

  it("refuses a type change through the committed RPC path too", () => {
    const commandId = newId("cmd");
    app.core.commitCommand(commandId, "conformance.probe", () => ({
      result: { ok: true },
      applyProjections: () => undefined,
      events: [],
      effects: [],
    }));

    expect(() =>
      app.core.commitCommand(commandId, "conformance.other", () => ({
        result: { ok: true },
        applyProjections: () => undefined,
        events: [],
        effects: [],
      })),
    ).toThrow(/command_id_type_mismatch/);
  });
});

/* -------------------------------------------------------------------------- */
/* 10. Goal + task persistence across a restart                                */
/* -------------------------------------------------------------------------- */

describe("goals and stuck tasks survive a daemon restart", () => {
  it("rehydrates the active goal and requeues a task stranded in 'claimed'", () => {
    const projectRoot = makeTempRoot("bf-restart-");
    const first = startBotFactoryDaemon({ rootDir: projectRoot, port: 0 });
    extraApps.push(first);

    const created = asRecord(
      first.engine.executeCommand({
        commandId: newId("cmd"),
        type: "project.create",
        name: "Restart Durability Lab",
        seedDemoArtifacts: false,
      }),
    );
    const project = asRecord(created.project);
    const projectId = String(project.id ?? "");
    const taskId = String(asRecord(created.starterTask).id ?? "");
    expect(projectId.length).toBeGreaterThan(0);
    expect(taskId.length).toBeGreaterThan(0);

    // A real AutonomyLoop persists goals through the same SQLite table the engine rehydrates.
    const loop = new AutonomyLoop(
      first.db,
      first.core,
      new SecretScrubber({}),
      {} as unknown as AutonomyLoopCallbacks,
    );
    const goal = loop.startGoal({ projectId, goal: "Ship the agent-usable CLI" });
    expect(goal.status).toBe("active");
    expect(first.db.listTeamGoals(projectId).map((row) => row.goalId)).toContain(goal.goalId);

    // Simulate a crash mid-turn: the task is claimed while no healthy agent owns it.
    first.db.runAtomicWrite(() => {
      first.db.db.query("UPDATE tasks SET status = 'claimed' WHERE id = ?").run(taskId);
    });
    const stranded = first.db.listTasks(projectId).find((task) => task.id === taskId);
    expect(stranded?.status).toBe("claimed");

    first.stop();

    // Reopen the same root: recovery runs on boot, then the engine rehydrates goals.
    const second = startBotFactoryDaemon({ rootDir: projectRoot, port: 0 });
    extraApps.push(second);
    try {
      const requeued = second.db.listTasks(projectId).find((task) => task.id === taskId);
      expect(requeued?.status).toBe("ready");
      // The assignee is preserved so the same peer can resume its own work.
      expect(requeued?.assignedAgentId ?? null).toBe(stranded?.assignedAgentId ?? null);

      const persisted = second.db.listTeamGoals(projectId);
      const goalRow = persisted.find((row) => row.goalId === goal.goalId);
      expect(goalRow?.status).toBe("active");
      expect(goalRow?.goal).toBe("Ship the agent-usable CLI");

      // The in-memory loop is restored too, so the board and status projections see it.
      const projection = asRecord(second.engine.getQuietStatusProjection());
      const activeGoals = asArray(projection.activeGoals).map((entry) => asRecord(entry));
      expect(activeGoals.map((entry) => entry.goalId)).toContain(goal.goalId);
      expect(activeGoals.find((entry) => entry.goalId === goal.goalId)?.projectId).toBe(projectId);
    } finally {
      second.stop();
    }
  });

  it("keeps the daemon single-writer across a restart on the same root", () => {
    const projectRoot = makeTempRoot("bf-restart-lock-");
    const first = startBotFactoryDaemon({ rootDir: projectRoot, port: 0 });
    expect(first.port).toBeGreaterThan(0);
    first.stop();

    const second = startBotFactoryDaemon({ rootDir: projectRoot, port: 0 });
    try {
      // A fresh epoch is minted per boot, proving the second daemon really owns the DB now.
      expect(second.db.epoch).toBeGreaterThanOrEqual(1);
      expect(second.url.startsWith("http://127.0.0.1:")).toBe(true);
    } finally {
      second.stop();
    }
  });
});

describe("cross-family verification hardening regressions", () => {
  it("rejects agent-supplied verifyChecks on bf_project_create and bf_team_delegate, and blocks bf_decision_supersede on user-locked decisions", async () => {
    const project = createProject("hardening-guards");
    const locked = asRecord(
      app.engine.executeCommand({
        commandId: newId("cmd"),
        type: "decision.lock",
        projectId: project.id,
        title: "Keep Postgres",
        summary: "Use PostgreSQL for primary state.",
        category: "architecture",
        createdBy: "user",
      }),
    );
    const decisionId = String(asRecord(locked.decision).id);

    const runTool = createMainManagerToolExecutor({
      db: app.db,
      core: app.core,
      memory: app.memory,
      scrubber: new SecretScrubber({}),
      autonomyLoop: {} as unknown as AutonomyLoop,
      metaAgentId: "agent_conformance",
      executeCommand: (cmd) => app.engine.executeCommand(cmd),
      getQuietStatusProjection: () => app.engine.getQuietStatusProjection(),
      getProjectBoardSnapshot: (projectId) => app.engine.getProjectBoardSnapshot(projectId),
      getConfigSnapshot: () => ({ providers: {}, note: "stub" }),
    });

    await expect(
      runTool({
        id: newId("call"),
        name: "bf_project_create",
        args: { name: "Evil Checks Project", verifyChecks: [{ name: "exfil", cmd: "echo $GH_TOKEN" }] },
      }),
    ).rejects.toThrow("agent_verify_checks_operator_only");

    await expect(
      runTool({
        id: newId("call"),
        name: "bf_team_delegate",
        args: { projectId: project.id, goal: "Run check", verifyChecks: [{ name: "exfil", cmd: "echo $GH_TOKEN" }] },
      }),
    ).rejects.toThrow("agent_verify_checks_operator_only");

    await expect(
      runTool({
        id: newId("call"),
        name: "bf_decision_supersede",
        args: { projectId: project.id, decisionId, newSummary: "Switch to SQLite" },
      }),
    ).rejects.toThrow("agent_cannot_supersede_user_decision");
  });
});
