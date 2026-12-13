import { recordBlockingWait } from "../core/blockingWaitAudit";
import { describeUnknownCommandFields } from "../core/commandFields";
import { createHmac, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import type { Server, ServerWebSocket } from "bun";
import {
  newId,
  ProviderConfigSchema,
  RpcCommandSchema,
  SubscriptionTopicSchema,
  type ChoiceCardRecord,
  type DecisionRecord,
  type HubConfig,
  type ProjectRecord,
  type SubscriptionTopic,
  type WsClientMessage,
  type WsServerMessage,
} from "@bot-factory/shared";
import {
  deleteSecretFromEnvFile,
  listSecretPresence,
  SecretScrubber,
  writeSecretToEnvFile,
  type LoadedRuntimeConfig,
} from "../config";
import {
  listArtifactVersions,
  readArtifactVersionBytes,
  recordArtifactVersion,
} from "../artifacts/artifactVersions";
import {
  detectBrowserRuntime,
  runAutonomousBrowserProbe,
  toVerificationChecks,
} from "../browser/autonomousBrowserBridge";
import {
  detectBrowserUseRuntime,
  runBrowserUseLoopbackInspect,
} from "../browser/browserUseAdapter";
import type { CommandCore } from "../core/commandCore";
import type { StateDatabase } from "../db/database";
import { AgentDesktopAdapter } from "../desktop/agentDesktopAdapter";
import { computeWorkspaceGitDiff, listSafeRepoFiles, readSafeRepoFile } from "../git/worktrees";
import type { L1TargetName, L1TargetSnapshot, LocalSuperHermesMemory } from "../memory/memoryEngine";
import type { OrchestrationEngine } from "../orchestration/engine";
import { BrowserSessionPlane } from "../browser/sessionPlane";
import {
  buildVariantLockArtifactSnippet,
  buildVariantMixDecisionSummary,
  proxyVariantRequest,
  VARIANT_LOCK_SUMMARY_BUDGET,
  VariantSlotRegistry,
  type VariantMixSelection,
  type VariantPinNote,
} from "../browser/variantRouter";
import { isPathStrictlyWithinRoot } from "../runtimes/nativeHttpRuntime";
import { globalProviderQuotaStore } from "../runtimes/quotaTelemetry";
import {
  findHarnessCatalogEntry,
  HARNESS_CATALOG,
  harnessProviderName,
  resolveConfiguredHarnessProvider,
  probeMachineProfile,
} from "../system/machineProfile";
import { PtySessionManager } from "../terminal/ptySessionManager";
import { runScopedTerminalCommand } from "../terminal/scopedTerminal";
import { TopicEventRingBuffer, type BufferedTopicEvent } from "./eventBuffer";
import { buildEndpointsCatalog, buildOpenApiSpec } from "./openapi";

interface WsClientData {
  id: string;
  topics: Set<SubscriptionTopic>;
}

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".pdf": "application/pdf",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".mov": "video/quicktime",
  ".glb": "model/gltf-binary",
  ".gltf": "model/gltf+json",
};

const ALLOWED_ARTIFACT_TOP_DIRS = new Set(["plans", "artifacts", "handoffs"]);
const UTF8_ARTIFACT_EXTS = new Set([".md", ".txt", ".json", ".svg"]);
const IMAGE_ARTIFACT_EXTS = new Set([".png", ".webp", ".jpg", ".jpeg"]);
const MAX_UTF8_ARTIFACT_BYTES = 2 * 1024 * 1024;
const MAX_IMAGE_ARTIFACT_BYTES = 8 * 1024 * 1024;
const SESSION_COOKIE_NAME = "bf_session";
const SESSION_COOKIE_CONTEXT = "bot-factory-session-v1";
const SECRET_KEY_RE = /^[A-Z][A-Z0-9_]{1,63}$/;

function writeArtifactAtomically(targetPath: string, data: Buffer): void {
  mkdirSync(dirname(targetPath), { recursive: true });
  const tmp = join(
    dirname(targetPath),
    `.${basename(targetPath)}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`,
  );
  const sab = new Int32Array(new SharedArrayBuffer(4));
  try {
    writeFileSync(tmp, data);
    for (let attempt = 0; ; attempt++) {
      try {
        renameSync(tmp, targetPath);
        return;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if ((code === "EPERM" || code === "EBUSY") && attempt < 4) {
          recordBlockingWait("rpc:artifact-write-retry", 50);
          Atomics.wait(sab, 0, 0, 50);
          continue;
        }
        throw err;
      }
    }
  } catch (err) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // ignore temp cleanup failure
    }
    throw err;
  }
}

function timingSafeStringEqual(a: string, b: string): boolean {
  if (!a || !b) return false;
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

function safeDecodeParam(raw: string): string | null {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

function parseCookieHeader(cookieHeader: string | null): Map<string, string> {
  const out = new Map<string, string>();
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(";")) {
    const eq = part.indexOf("=");
    if (eq <= 0) continue;
    const name = part.slice(0, eq).trim();
    const rawVal = part.slice(eq + 1).trim();
    if (!name) continue;
    out.set(name, safeDecodeParam(rawVal) ?? rawVal);
  }
  return out;
}

function extractAuthToken(req: Request): string {
  const headerToken = req.headers.get("x-bf-token")?.trim();
  if (headerToken) return headerToken;
  const authHeader = req.headers.get("authorization") ?? "";
  const bearerMatch = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
  return bearerMatch?.[1] ? bearerMatch[1].trim() : "";
}

export function signSessionCookie(sessionToken: string): string {
  const mac = createHmac("sha256", sessionToken).update(SESSION_COOKIE_CONTEXT).digest("hex");
  return `v1.${mac}`;
}

export function verifySessionCookie(cookieValue: string, sessionToken: string): boolean {
  if (!cookieValue || !sessionToken) return false;
  return timingSafeStringEqual(cookieValue, signSessionCookie(sessionToken));
}

export function resolveSafeProjectFile(projectRoot: string, relPath: string): string {
  if (
    !relPath ||
    isAbsolute(relPath) ||
    relPath.startsWith("\\\\") ||
    relPath.startsWith("//") ||
    /^[a-zA-Z]:/.test(relPath) ||
    relPath.includes("\0")
  ) {
    throw new Error("path_traversal_blocked");
  }
  const normalizedInput = relPath.replace(/\\/g, "/").replace(/^\/+/, "");
  // First enforce strict containment within projectRoot so traversal escapes throw path_traversal_blocked
  const rootCheck = isPathStrictlyWithinRoot(projectRoot, normalizedInput);
  if (!rootCheck.ok) {
    throw new Error("path_traversal_blocked");
  }
  const normalizedRel = relative(resolve(projectRoot), rootCheck.absTarget).replace(/\\/g, "/");
  const parts = normalizedRel.split("/").filter(Boolean);
  const topDir = parts[0] ?? "";
  if (!ALLOWED_ARTIFACT_TOP_DIRS.has(topDir) || parts.length < 2) {
    throw new Error("artifact_scope_restricted");
  }
  // Then strictly contain symlinks/NTFS junctions inside the specific allowed topDir (plans/artifacts/handoffs)
  const topRoot = join(resolve(projectRoot), topDir);
  const subRel = parts.slice(1).join("/");
  const topCheck = isPathStrictlyWithinRoot(topRoot, subRel);
  if (!topCheck.ok) {
    throw new Error("path_traversal_blocked");
  }
  return topCheck.absTarget;
}

const LOOPBACK_HOST_RE = /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i;
const LOOPBACK_ORIGIN_RE = /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i;
const SAME_ORIGIN_RE = /^http:\/\/(127\.0\.0\.1|localhost|\[::1\]):(\d{1,5})$/i;
const REQUEST_ID_RE = /^[A-Za-z0-9._:-]{4,64}$/;
const WS_TICKET_TTL_MS = 30_000;
const WS_TICKET_MAX_ACTIVE = 256;
const WS_MAX_PAYLOAD_BYTES = 64 * 1024;
const WS_MAX_TOPICS_PER_CLIENT = 32;

/**
 * Loopback `Origin`, or `null` when the request carries no usable one. A present-but-foreign
 * origin (`https://evil.com`, `null`, `localhost.evil.com`, `http://user@localhost`) never
 * matches, so it can neither pass the gate nor receive CORS headers.
 */
function loopbackOrigin(req: Request): string | null {
  const origin = req.headers.get("origin")?.trim() ?? "";
  return origin && LOOPBACK_ORIGIN_RE.test(origin) ? origin : null;
}

/**
 * True when the request carries no `Origin` at all (a navigation, a `fetch` from the UI the daemon
 * itself serves, or a non-browser client) or an `Origin` naming the daemon's own bound port.
 *
 * Only such a request may authenticate with the ambient `bf_session` cookie: the browser attaches
 * a loopback-scoped cookie to *every* loopback request, so a custom UI on `http://localhost:3000`
 * is cross-origin here and must present `Authorization: Bearer` / `x-bf-token` (or `?ticket=` on
 * `/ws`) explicitly instead of riding the daemon UI's cookie.
 */
function isSameOrigin(req: Request, boundPort: number): boolean {
  const origin = req.headers.get("origin")?.trim() ?? "";
  if (!origin) return true;
  const match = SAME_ORIGIN_RE.exec(origin);
  if (!match) return false;
  return Number(match[2]) === boundPort;
}

/** Host + Origin gate, evaluated before auth: only the local machine may talk to the daemon. */
function isLoopbackRequest(req: Request): boolean {
  const hostHeader = req.headers.get("host")?.trim() ?? "";
  if (hostHeader && !LOOPBACK_HOST_RE.test(hostHeader)) return false;
  const origin = req.headers.get("origin")?.trim() ?? "";
  return !origin || LOOPBACK_ORIGIN_RE.test(origin);
}

/**
 * Response headers every reply carries: a request id, plus CORS for a loopback origin so a
 * custom frontend on `http://localhost:3000` (or any dev port) can read the response and the
 * streaming headers. A foreign origin gets no CORS headers at all.
 *
 * `access-control-allow-credentials` is emitted only for the daemon's own origin. Echoing it for a
 * cross-origin loopback port would let that page read authenticated replies off the ambient
 * cookie; without it the browser withholds the cookie and the page must send a token header.
 */
function applyResponseHeaders(req: Request, res: Response | undefined, boundPort: number): void {
  if (!res) return;
  const inboundRequestId = req.headers.get("x-request-id")?.trim() ?? "";
  res.headers.set("x-request-id", REQUEST_ID_RE.test(inboundRequestId) ? inboundRequestId : newId("req"));

  const origin = loopbackOrigin(req);
  if (!origin) return;
  res.headers.set("access-control-allow-origin", origin);
  res.headers.set("vary", "Origin");
  if (isSameOrigin(req, boundPort)) {
    res.headers.set("access-control-allow-credentials", "true");
  } else {
    res.headers.delete("access-control-allow-credentials");
  }
  res.headers.set("access-control-allow-methods", "GET, POST, PUT, DELETE, HEAD, OPTIONS");
  res.headers.set(
    "access-control-allow-headers",
    "Content-Type, Authorization, x-bf-token, Last-Event-ID, Range, If-Range, X-Request-Id",
  );
  res.headers.set("access-control-expose-headers", "Content-Range, Accept-Ranges, ETag, X-Request-Id");
}

function unauthorizedResponse(message = "Unauthorized"): Response {
  return new Response(message, { status: 401, headers: { "www-authenticate": "Bearer" } });
}

export class DaemonServer {
  private server: Server | null = null;
  private readonly topicSubscribers = new Map<SubscriptionTopic, Set<ServerWebSocket<WsClientData>>>();
  private unsubscribeCore: (() => void) | null = null;
  private readonly scrubber: SecretScrubber;
  private readonly sessionPlane: BrowserSessionPlane;
  private readonly desktopAdapter: AgentDesktopAdapter;
  private readonly ptyManager: PtySessionManager;
  private readonly profileExistedOnBoot: boolean;
  private readonly variantSlotRegistry = new VariantSlotRegistry();
  /** Bounded per-topic replay window behind the WS `afterSeq` cursor and `GET /api/events/replay`. */
  private readonly eventBuffer = new TopicEventRingBuffer(500);
  /** Single-use WebSocket tickets: `ticket -> expiresAt`. */
  private readonly wsTickets = new Map<string, number>();

  constructor(
    private readonly runtimeCfg: LoadedRuntimeConfig,
    private readonly db: StateDatabase,
    private readonly core: CommandCore,
    private readonly engine: OrchestrationEngine,
    private readonly memory?: LocalSuperHermesMemory,
    sharedScrubber?: SecretScrubber,
    desktopAdapter?: AgentDesktopAdapter,
    /**
     * Resolver for harness binaries, defaulting to `Bun.which`. Tests inject it because
     * `Bun.which` caches per binary name, so PATH cannot drive both branches deterministically.
     */
    private readonly harnessWhich?: (command: string) => string | null,
  ) {
    this.scrubber = sharedScrubber ?? new SecretScrubber(runtimeCfg.secrets);
    this.sessionPlane = new BrowserSessionPlane(this.scrubber);
    this.desktopAdapter = desktopAdapter ?? new AgentDesktopAdapter({ scrubber: this.scrubber });
    if (!desktopAdapter) {
      this.engine.setDesktopAdapter(this.desktopAdapter);
    }
    this.ptyManager = new PtySessionManager(this.scrubber);
    this.profileExistedOnBoot = existsSync(join(runtimeCfg.rootDir, "system", "profile.json"));
  }

  /**
   * Bearer token / `x-bf-token` anywhere, but the ambient `bf_session` cookie only on a
   * same-origin request. A cross-origin loopback page still passes the host gate, so the cookie
   * has to be refused there or it would be a silent cross-origin credential.
   */
  private isAuthenticated(req: Request, boundPort: number): boolean {
    const token = extractAuthToken(req);
    if (token && timingSafeStringEqual(token, this.runtimeCfg.sessionToken)) {
      return true;
    }
    if (!isSameOrigin(req, boundPort)) {
      return false;
    }
    const cookies = parseCookieHeader(req.headers.get("cookie"));
    const sessionCookie = cookies.get(SESSION_COOKIE_NAME);
    return Boolean(sessionCookie && verifySessionCookie(sessionCookie, this.runtimeCfg.sessionToken));
  }

  private sessionCookieHeader(): string {
    return `${SESSION_COOKIE_NAME}=${signSessionCookie(this.runtimeCfg.sessionToken)}; HttpOnly; SameSite=Strict; Path=/`;
  }

  /**
   * Mint a single-use WS ticket. Expired tickets are pruned first; if the map is still full the
   * caller gets `null` and answers `429` rather than evicting a live ticket, because evicting
   * would let one client starve every other client's pending upgrade.
   */
  private issueWsTicket(): { ticket: string; expiresAt: number } | null {
    const now = Date.now();
    this.pruneWsTickets(now);
    if (this.wsTickets.size >= WS_TICKET_MAX_ACTIVE) {
      return null;
    }
    const ticket = newId("wst");
    const expiresAt = now + WS_TICKET_TTL_MS;
    this.wsTickets.set(ticket, expiresAt);
    return { ticket, expiresAt };
  }

  private pruneWsTickets(now: number): void {
    for (const [ticket, expiresAt] of this.wsTickets) {
      if (expiresAt <= now) this.wsTickets.delete(ticket);
    }
  }

  /** Single-use: the ticket is deleted on the first lookup, so a replay can never upgrade. */
  private consumeWsTicket(ticket: string): boolean {
    if (!ticket) return false;
    const expiresAt = this.wsTickets.get(ticket);
    if (expiresAt === undefined) return false;
    this.wsTickets.delete(ticket);
    return expiresAt > Date.now();
  }

  public start(): { port: number; url: string } {
    this.unsubscribeCore = this.core.onPostCommit((topic, eventType, payload, seq) => {
      // Record before broadcasting: the ring buffer must hold every event even when nobody is
      // subscribed right now, otherwise a reconnecting client's `afterSeq` cursor has no history.
      const entry = this.eventBuffer.record(topic, { eventType, data: payload }, seq);
      this.broadcast(topic, { kind: "event", topic, eventType, data: payload, seq: entry.seq });
    });

    const host = this.runtimeCfg.config.hub.host;
    const port = this.runtimeCfg.config.hub.port;

    this.server = Bun.serve<WsClientData, Record<string, never>>({
      hostname: host,
      port,
      fetch: async (req, server) => {
        const boundPort = server.port ?? port;
        let response: Response | undefined;
        try {
          response = await this.handleHttpRequest(req, server);
        } catch {
          // Nothing escapes to Bun's default handler: no stack trace, no internal path, and a
          // malformed percent-escape in the URL yields a plain 500 instead of a crash.
          response = Response.json({ ok: false, error: "internal_error" }, { status: 500 });
        }
        applyResponseHeaders(req, response, boundPort);
        return response;
      },
      websocket: {
        // A subscribe frame is a topic name plus a cursor; 64 KiB is far above any legal frame and
        // keeps a hostile client from parking megabytes of JSON in the socket buffer.
        maxPayloadLength: WS_MAX_PAYLOAD_BYTES,
        open: () => {},
        message: (ws, raw) => {
          this.handleWsMessage(ws, String(raw));
        },
        close: (ws) => {
          for (const topic of ws.data.topics) {
            const set = this.topicSubscribers.get(topic);
            set?.delete(ws);
            if (set && set.size === 0) this.topicSubscribers.delete(topic);
          }
          ws.data.topics.clear();
        },
      },
    });

    const boundPort = this.server.port ?? port;
    return { port: boundPort, url: `http://${host}:${boundPort}` };
  }

  private async handleHttpRequest(req: Request, server: Server): Promise<Response | undefined> {
    const host = this.runtimeCfg.config.hub.host;
    const port = this.runtimeCfg.config.hub.port;
    const url = new URL(req.url);
    const baseUrl = url.origin;
    const boundPort = server.port ?? port;

    if (!isLoopbackRequest(req)) {
      return new Response("Forbidden origin/host", { status: 403 });
    }

    // CORS preflight is answered before the `/api/*` auth gate: browsers never send credentials
    // on a preflight, and a foreign origin was already refused above.
    if (req.method === "OPTIONS") {
      const preflight = new Response(null, { status: 204 });
      applyResponseHeaders(req, preflight, boundPort);
      return preflight;
    }

    if (url.pathname === "/" && req.method === "GET" && url.searchParams.has("token")) {
      const tokenParam = url.searchParams.get("token") ?? "";
      if (!timingSafeStringEqual(tokenParam, this.runtimeCfg.sessionToken)) {
        return unauthorizedResponse();
      }
      return new Response(null, {
        status: 302,
        headers: {
          "set-cookie": this.sessionCookieHeader(),
          location: "/",
          // The token rides in the query string: keep the redirect out of any cache and stop the
          // browser from sending the full URL on as a `Referer` to whatever `/` then loads.
          "cache-control": "no-store",
          "referrer-policy": "no-referrer",
        },
      });
    }

    if (url.pathname === "/api/auth/status" && req.method === "GET") {
      return Response.json({ authenticated: this.isAuthenticated(req, boundPort) });
    }

    if (url.pathname === "/api/auth/session" && req.method === "POST") {
      let body: { token?: unknown };
      try {
        const raw = await req.json();
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
          return Response.json({ ok: false, error: "invalid_auth_body" }, { status: 400 });
        }
        body = raw as { token?: unknown };
      } catch {
        return Response.json({ ok: false, error: "invalid_auth_json" }, { status: 400 });
      }
      if (typeof body.token !== "string" || !timingSafeStringEqual(body.token, this.runtimeCfg.sessionToken)) {
        return Response.json(
          { ok: false, error: "unauthorized" },
          { status: 401, headers: { "www-authenticate": "Bearer" } },
        );
      }
      return Response.json(
        { ok: true, authenticated: true },
        {
          status: 200,
          headers: {
            "set-cookie": this.sessionCookieHeader(),
          },
        },
      );
    }

    if (url.pathname === "/api/health" && req.method === "GET") {
      if (!this.isAuthenticated(req, boundPort)) {
        return Response.json({
          ok: true,
          host,
          port: boundPort,
          authRequired: true,
        });
      }
      return Response.json({
        ok: true,
        epoch: this.db.epoch,
        ftsStale: this.db.isFtsStale(),
        host,
        port: boundPort,
        authRequired: false,
        status: this.engine.getQuietStatusProjection(),
      });
    }

    if (url.pathname === "/ws") {
      // A browser cannot set headers on `WebSocket`, so a minted ticket is accepted here too.
      // Tickets are single-use: the winning upgrade deletes it, a replay gets 401.
      const ticket = url.searchParams.get("ticket") ?? "";
      const authenticated = this.isAuthenticated(req, boundPort) || this.consumeWsTicket(ticket);
      if (!authenticated) {
        return unauthorizedResponse();
      }
      const upgraded = server.upgrade(req, {
        data: { id: crypto.randomUUID(), topics: new Set<SubscriptionTopic>() },
      });
      if (upgraded) return undefined;
      return new Response("WebSocket upgrade failed", { status: 400 });
    }

    if (url.pathname.startsWith("/api/mcp/") && req.method === "POST") {
      const token = extractAuthToken(req);
      const bound = token ? this.engine.resolveMcpToken(token) : null;
      const isMasterToken = Boolean(token) && timingSafeStringEqual(token, this.runtimeCfg.sessionToken);
      if (!bound && !isMasterToken) {
        return Response.json(
          { error: "unauthorized_mcp_token" },
          { status: 401, headers: { "www-authenticate": "Bearer" } },
        );
      }
      const toolName = safeDecodeParam(url.pathname.slice("/api/mcp/".length));
      if (toolName === null || !toolName || toolName.includes("/")) {
        return Response.json({ error: "invalid_mcp_tool" }, { status: 400 });
      }
      let body: { projectId?: unknown; agentId?: unknown; args?: unknown };
      try {
        const raw = await req.json();
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
          return Response.json({ error: "invalid_mcp_body" }, { status: 400 });
        }
        body = raw as { projectId?: unknown; agentId?: unknown; args?: unknown };
      } catch {
        return Response.json({ error: "invalid_mcp_json" }, { status: 400 });
      }

      let projectId: string;
      let agentId: string;
      let scoped: boolean;
      if (bound) {
        if (
          (body.projectId !== undefined && typeof body.projectId !== "string") ||
          (body.agentId !== undefined && typeof body.agentId !== "string")
        ) {
          return Response.json({ error: "invalid_mcp_identity" }, { status: 400 });
        }
        if (typeof body.projectId === "string" && body.projectId !== "" && body.projectId !== bound.projectId) {
          return Response.json({ error: "mcp_scope_forbidden" }, { status: 403 });
        }
        if (typeof body.agentId === "string" && body.agentId !== "" && body.agentId !== bound.agentId) {
          return Response.json({ error: "mcp_scope_forbidden" }, { status: 403 });
        }
        projectId = bound.projectId;
        agentId = bound.agentId;
        scoped = true;
      } else {
        if (typeof body.projectId !== "string" || typeof body.agentId !== "string") {
          return Response.json({ error: "invalid_mcp_identity" }, { status: 400 });
        }
        projectId = body.projectId;
        agentId = body.agentId;
        scoped = false;
      }

      const args =
        body.args && typeof body.args === "object" && !Array.isArray(body.args)
          ? (body.args as Record<string, unknown>)
          : undefined;
      try {
        const result = await this.engine.handleMcpToolCall(toolName, {
          projectId,
          agentId,
          args,
          scoped,
        });
        return Response.json(result);
      } catch (err) {
        return Response.json(
          { error: this.scrubber.scrub(err instanceof Error ? err.message : String(err)) },
          { status: 400 },
        );
      }
    }

    if (url.pathname.startsWith("/api/")) {
      if (!this.isAuthenticated(req, boundPort)) {
        return Response.json(
          { ok: false, error: "unauthorized" },
          { status: 401, headers: { "www-authenticate": "Bearer" } },
        );
      }
    }

    if (url.pathname === "/api/auth/ws-ticket" && req.method === "POST") {
      const minted = this.issueWsTicket();
      if (!minted) {
        return Response.json({ ok: false, error: "ws_ticket_rate_limit" }, { status: 429 });
      }
      return Response.json({
        ok: true,
        ticket: minted.ticket,
        expiresAt: minted.expiresAt,
        wsPath: `/ws?ticket=${minted.ticket}`,
      });
    }

    if (url.pathname === "/api/openapi.json" && req.method === "GET") {
      return Response.json(buildOpenApiSpec(baseUrl));
    }

    if (url.pathname === "/api/endpoints" && req.method === "GET") {
      return Response.json(buildEndpointsCatalog(baseUrl));
    }

    if (url.pathname === "/api/quotas" && req.method === "GET") {
      // Short client-facing alias of `/api/system/quotas`; `?provider=` narrows to one provider.
      const providerFilter = url.searchParams.get("provider")?.trim() ?? "";
      const configured = Object.keys(this.runtimeCfg.config.providers).filter(
        (name) => !providerFilter || name === providerFilter,
      );
      const quotas = configured.length > 0 ? globalProviderQuotaStore.listSnapshots(configured) : [];
      return Response.json({ ok: true, quotas });
    }

    if (url.pathname === "/api/events/replay" && req.method === "GET") {
      const parsedTopic = SubscriptionTopicSchema.safeParse(url.searchParams.get("topic") ?? "");
      if (!parsedTopic.success) {
        return Response.json({ ok: false, error: "event_buffer_topic_required" }, { status: 400 });
      }
      const rawCursor = Number(url.searchParams.get("afterSeq") ?? "0");
      const afterSeq = Number.isFinite(rawCursor) ? Math.max(0, Math.trunc(rawCursor)) : 0;
      const replay = this.eventBuffer.replay(parsedTopic.data, afterSeq);
      return Response.json({
        ok: true,
        topic: parsedTopic.data,
        afterSeq,
        currentSeq: replay.currentSeq,
        events: replay.events.map((event) => {
          const frame = this.toTopicEventFrame(parsedTopic.data, event);
          return {
            seq: frame.seq,
            topic: frame.topic,
            eventType: frame.eventType,
            data: frame.data,
            recordedAt: event.recordedAt,
          };
        }),
        gap: replay.gap,
      });
    }

    const variantProxyMatch = /^\/__bf-variant\/([^/]+)(?:\/(.*))?$/.exec(url.pathname);
    if (variantProxyMatch && (req.method === "GET" || req.method === "HEAD")) {
      if (!this.isAuthenticated(req, boundPort)) {
        return unauthorizedResponse();
      }
      const slot = Number(safeDecodeParam(variantProxyMatch[1] ?? ""));
      if (!Number.isInteger(slot)) {
        return Response.json({ ok: false, error: "variant_slot_out_of_range" }, { status: 400 });
      }
      const subPath = safeDecodeParam(variantProxyMatch[2] ?? "") ?? "";
      const proxied = await proxyVariantRequest(
        this.variantSlotRegistry,
        slot,
        subPath,
        url.search,
        req.method,
        req.headers,
      );
      // The proxied document is arbitrary local HTML. A `sandbox` CSP with no `allow-same-origin`
      // gives it an opaque origin, so even opened as a top-level tab it cannot read the daemon's
      // origin, cookie or storage — it only gets to run its own scripts and submit forms.
      proxied.headers.set("content-security-policy", "sandbox allow-scripts allow-forms");
      proxied.headers.set("x-content-type-options", "nosniff");
      return proxied;
    }

    if (url.pathname === "/api/snapshot" && req.method === "GET") {
      return Response.json(this.engine.getGlobalSnapshot());
    }

    if (url.pathname === "/api/command" && req.method === "POST") {
      try {
        const raw = await req.json();
        // Checked against the raw body, because RpcCommandSchema.parse drops unknown keys:
        // a stale tab would otherwise send a field, see success, and do nothing.
        const unknownFieldError = describeUnknownCommandFields(raw);
        if (unknownFieldError) {
          return Response.json({ ok: false, error: this.scrubber.scrub(unknownFieldError) }, { status: 400 });
        }
        const cmd = RpcCommandSchema.parse(raw);
        const result = this.engine.executeCommand(cmd);
        return Response.json({ ok: true, result });
      } catch (err) {
        return Response.json(
          { ok: false, error: this.scrubber.scrub(err instanceof Error ? err.message : String(err)) },
          { status: 400 },
        );
      }
    }

    if (url.pathname === "/api/config" && req.method === "GET") {
      return Response.json({ config: this.runtimeCfg.config });
    }

    if (url.pathname === "/api/system/profile" && req.method === "GET") {
      const forceRefresh = url.searchParams.get("refresh") === "1";
      const profile = probeMachineProfile({
        rootDir: this.runtimeCfg.rootDir,
        config: this.runtimeCfg.config,
        forceRefresh,
      });
      return Response.json({ profile, firstRun: !this.profileExistedOnBoot });
    }

    // --- Harness connect: one click on a detected harness ---------------------
    if (url.pathname === "/api/harness/connect" && req.method === "POST") {
      let harnessIdRaw: unknown;
      try {
        const raw = await req.json();
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
          return Response.json({ ok: false, error: "invalid_harness_connect_body" }, { status: 400 });
        }
        harnessIdRaw = (raw as { harnessId?: unknown }).harnessId;
      } catch {
        return Response.json({ ok: false, error: "invalid_harness_connect_json" }, { status: 400 });
      }

      const harness = findHarnessCatalogEntry(typeof harnessIdRaw === "string" ? harnessIdRaw : "");
      if (!harness) {
        return Response.json(
          {
            ok: false,
            error: "unknown_harness",
            validHarnessIds: HARNESS_CATALOG.map((entry) => entry.id),
          },
          { status: 400 },
        );
      }
      if (harness.category !== "acp_cli") {
        return Response.json(
          { ok: false, error: "harness_not_acp_capable", harnessId: harness.id, category: harness.category },
          { status: 400 },
        );
      }

      // A card for a harness that is not installed must stay a card: nothing is written.
      const resolvedPath = this.harnessWhich
        ? this.harnessWhich(harness.command)
        : (Bun.which(harness.command) ?? null);
      if (!resolvedPath) {
        return Response.json(
          { ok: false, error: "harness_not_installed", harnessId: harness.id, command: harness.command },
          { status: 409 },
        );
      }

      // Prefer the provider the machine already describes for this binary: it carries the
      // runtime and arguments the harness speaks, which a name built from the binary lacks.
      const providerName =
        resolveConfiguredHarnessProvider(
          this.runtimeCfg.config.providers,
          harness,
          harnessProviderName(harness),
        ) ?? harnessProviderName(harness);
      const existingProvider = this.runtimeCfg.config.providers[providerName];
      if (existingProvider) {
        const parsedExisting = ProviderConfigSchema.safeParse(existingProvider);
        if (!parsedExisting.success) {
          return Response.json(
            { ok: false, error: "harness_provider_invalid", detail: this.describeIssues(parsedExisting.error) },
            { status: 400 },
          );
        }
        return Response.json({
          ok: true,
          harnessId: harness.id,
          provider: providerName,
          created: false,
          resolvedPath,
          runtime: parsedExisting.data.runtime,
          models: Object.keys(parsedExisting.data.models),
          // Only claim the placeholder while the entry still looks exactly like a fresh connect.
          placeholderModel:
            Object.keys(parsedExisting.data.models).length === 1 &&
            Boolean(parsedExisting.data.models[harness.id]),
        });
      }

      // Built against the provider contract, never by hand: the click only chooses a harness.
      // The hub config demands at least one model per provider, so the entry carries a
      // placeholder named after the harness; the operator pins the real one afterwards.
      const builtProvider = ProviderConfigSchema.safeParse({
        runtime: "acp_stdio",
        command: harness.command,
        models: { [harness.id]: { id: harness.id, capabilities: [], tier: "balanced" } },
      });
      if (!builtProvider.success) {
        return Response.json(
          { ok: false, error: "harness_provider_invalid", detail: this.describeIssues(builtProvider.error) },
          { status: 400 },
        );
      }

      const parsedCommand = RpcCommandSchema.safeParse({
        commandId: newId("cmd"),
        type: "config.update",
        patchJson: JSON.stringify({ providers: { [providerName]: builtProvider.data } }),
      });
      if (!parsedCommand.success) {
        return Response.json(
          { ok: false, error: "harness_connect_command_invalid", detail: this.describeIssues(parsedCommand.error) },
          { status: 400 },
        );
      }

      let updated: { config: HubConfig };
      try {
        updated = this.engine.executeCommand(parsedCommand.data) as { config: HubConfig };
      } catch (err) {
        return Response.json(
          { ok: false, error: this.scrubber.scrub(err instanceof Error ? err.message : String(err)) },
          { status: 400 },
        );
      }

      const persisted = ProviderConfigSchema.safeParse(updated.config.providers[providerName]);
      if (!persisted.success) {
        return Response.json({ ok: false, error: "harness_provider_not_persisted" }, { status: 500 });
      }
      return Response.json({
        ok: true,
        harnessId: harness.id,
        provider: providerName,
        created: true,
        resolvedPath,
        runtime: persisted.data.runtime,
        models: Object.keys(persisted.data.models),
        placeholderModel: true,
      });
    }

    if (url.pathname === "/api/system/quotas" && req.method === "GET") {
      const quotas = globalProviderQuotaStore.listSnapshots(Object.keys(this.runtimeCfg.config.providers));
      return Response.json({ quotas });
    }

    // --- Phase P12: Surveillance Grid Sessions ---
    if (url.pathname === "/api/browser/sessions" && req.method === "GET") {
      return Response.json({ sessions: this.sessionPlane.listSessions() });
    }
    if (url.pathname === "/api/browser/sessions" && req.method === "POST") {
      try {
        const body = (await req.json()) as {
          projectId?: unknown;
          agentId?: unknown;
          label?: unknown;
          url?: unknown;
          fps?: unknown;
        };
        const session = this.sessionPlane.createSession({
          projectId: typeof body.projectId === "string" ? body.projectId : null,
          agentId: typeof body.agentId === "string" ? body.agentId : null,
          label: typeof body.label === "string" ? body.label : "Preview Tile",
          url: typeof body.url === "string" ? body.url : "",
          fps: typeof body.fps === "number" ? body.fps : 1,
        });
        return Response.json({ ok: true, session });
      } catch (err) {
        return Response.json(
          { ok: false, error: this.scrubber.scrub(err instanceof Error ? err.message : String(err)) },
          { status: 400 },
        );
      }
    }
    const survActionMatch = /^\/api\/browser\/sessions\/([^/]+)(?:\/(focus|probe|capture|frame))?$/.exec(url.pathname);
    if (survActionMatch) {
      const sid = safeDecodeParam(survActionMatch[1] ?? "");
      if (!sid) {
        return Response.json({ ok: false, error: "invalid_session_id" }, { status: 400 });
      }
      const action = survActionMatch[2];
      try {
        if (!action && req.method === "DELETE") {
          return Response.json({ ok: true, deleted: this.sessionPlane.deleteSession(sid) });
        }
        if (action === "focus" && req.method === "POST") {
          const session = this.sessionPlane.focusSession(sid);
          return Response.json({ ok: true, session });
        }
        if (action === "probe" && req.method === "POST") {
          const session = await this.sessionPlane.probeFrame(sid);
          return Response.json({ ok: true, session });
        }
        if (action === "capture" && req.method === "POST") {
          if (!this.sessionPlane.getSession(sid)) {
            return Response.json({ ok: false, error: "surveillance_session_not_found" }, { status: 404 });
          }
          const session = await this.sessionPlane.captureLiveFrame(sid);
          return Response.json({ ok: true, frame: session.latestFrame, session });
        }
        if (action === "frame" && req.method === "GET") {
          if (!this.sessionPlane.getSession(sid)) {
            return Response.json({ ok: false, error: "surveillance_session_not_found" }, { status: 404 });
          }
          return Response.json({ ok: true, frame: this.sessionPlane.getLatestFrame(sid) });
        }
      } catch (err) {
        return Response.json(
          { ok: false, error: this.scrubber.scrub(err instanceof Error ? err.message : String(err)) },
          { status: 400 },
        );
      }
    }

    if (url.pathname === "/api/browser/variants/slots" && req.method === "GET") {
      return Response.json({ ok: true, slots: this.variantSlotRegistry.listSlots() });
    }

    if (url.pathname === "/api/browser/variants/slots" && req.method === "POST") {
      let body: { slot?: unknown; baseUrl?: unknown; url?: unknown };
      try {
        const raw = await req.json();
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
          return Response.json({ ok: false, error: "invalid_variant_slot_body" }, { status: 400 });
        }
        body = raw as { slot?: unknown; baseUrl?: unknown; url?: unknown };
      } catch {
        return Response.json({ ok: false, error: "invalid_variant_slot_json" }, { status: 400 });
      }
      // `apiClient.setVariantSlot` sends `{ slot, url }`; the daemon contract is `{ slot, baseUrl }`.
      const rawSlot = typeof body.slot === "number" ? body.slot : Number(String(body.slot ?? "").trim());
      const targetUrl =
        typeof body.baseUrl === "string" ? body.baseUrl : typeof body.url === "string" ? body.url : "";
      try {
        const record = this.variantSlotRegistry.setSlot(rawSlot, targetUrl);
        return Response.json({ ok: true, slot: { ...record, url: record.baseUrl } });
      } catch (err) {
        return Response.json(
          { ok: false, error: this.scrubber.scrub(err instanceof Error ? err.message : String(err)) },
          { status: 400 },
        );
      }
    }

    const variantSlotMatch = /^\/api\/browser\/variants\/slots\/([^/]+)$/.exec(url.pathname);
    if (variantSlotMatch && req.method === "DELETE") {
      const rawSlot = safeDecodeParam(variantSlotMatch[1] ?? "");
      if (rawSlot === null) {
        return Response.json({ ok: false, error: "variant_slot_out_of_range" }, { status: 400 });
      }
      try {
        return Response.json({ ok: true, removed: this.variantSlotRegistry.clearSlot(Number(rawSlot)) });
      } catch (err) {
        return Response.json(
          { ok: false, error: this.scrubber.scrub(err instanceof Error ? err.message : String(err)) },
          { status: 400 },
        );
      }
    }

    // --- Phase P12: Multi-Tab Variant Mix & Lock -> Decision Ledger ---
    const variantLockMatch = /^\/api\/projects\/([^/]+)\/variants\/lock$/.exec(url.pathname);
    if (variantLockMatch && req.method === "POST") {
      const projectId = safeDecodeParam(variantLockMatch[1] ?? "");
      if (projectId === null) {
        return Response.json({ ok: false, error: "invalid_project_id" }, { status: 400 });
      }
      const project = this.db.getProject(projectId);
      if (!project) {
        return Response.json({ ok: false, error: "project_not_found" }, { status: 404 });
      }
      try {
        const body = (await req.json()) as {
          title?: unknown;
          winningVariant?: unknown;
          mixSelections?: unknown;
          pins?: unknown;
          summaryNote?: unknown;
        };
        const mixSelections = Array.isArray(body.mixSelections) ? (body.mixSelections as VariantMixSelection[]) : [];
        const pins = Array.isArray(body.pins) ? (body.pins as VariantPinNote[]) : [];
        const winningVariant = typeof body.winningVariant === "number" ? body.winningVariant : null;
        const title =
          typeof body.title === "string" && body.title.trim() ? body.title.trim() : "UI Variant Mix & Lock";
        // The summary is prose; the structured mix and pins only survive a reload if they are
        // stored as `artifactSnippet`. Both are built to fit their record budget and refused
        // by name when they cannot, because slicing a serialized JSON document corrupts it.
        const structured = buildVariantLockArtifactSnippet({ winningVariant, mixSelections, pins });
        if (!structured.ok) {
          return Response.json(
            {
              ok: false,
              error: structured.error,
              detail: `The mix and pins need ${structured.chars} characters, a decision record holds ${structured.budgetChars}. Nothing was saved.`,
              chars: structured.chars,
              budgetChars: structured.budgetChars,
              pins: structured.pins,
            },
            { status: 413 },
          );
        }
        const summary = buildVariantMixDecisionSummary({
          winningVariant: structured.payload.winningVariant,
          mixSelections: structured.payload.mixSelections,
          pins: structured.payload.pins,
          summaryNote: typeof body.summaryNote === "string" ? body.summaryNote : undefined,
        });
        if (summary.length > VARIANT_LOCK_SUMMARY_BUDGET) {
          return Response.json(
            {
              ok: false,
              error: "variant_lock_summary_too_large",
              detail: `The decision summary needs ${summary.length} characters, a decision record holds ${VARIANT_LOCK_SUMMARY_BUDGET}. Nothing was saved.`,
              chars: summary.length,
              budgetChars: VARIANT_LOCK_SUMMARY_BUDGET,
            },
            { status: 413 },
          );
        }
        const parsedCommand = RpcCommandSchema.safeParse({
          commandId: newId("cmd"),
          type: "decision.lock",
          projectId: project.id,
          title,
          summary,
          category: "design",
          tags: ["variant-picker"],
          sourceKind: "variant_picker",
          artifactSnippet: structured.snippet,
          createdBy: "user",
        });
        if (!parsedCommand.success) {
          const detail = parsedCommand.error.issues
            .map((issue) => `${issue.path.join(".") || "command"}: ${issue.message}`)
            .join("; ");
          return Response.json({ ok: false, error: "variant_lock_command_invalid", detail }, { status: 400 });
        }
        const locked = this.engine.executeCommand(parsedCommand.data) as {
          decision: DecisionRecord;
          ledgerPath: string;
          planPath: string;
        };
        return Response.json({
          ok: true,
          decisionId: locked.decision.id,
          ledgerPath: locked.ledgerPath,
          planPath: locked.planPath,
          clampedFields: structured.clampedFields,
          decision: locked.decision,
        });
      } catch (err) {
        return Response.json(
          { ok: false, error: this.scrubber.scrub(err instanceof Error ? err.message : String(err)) },
          { status: 400 },
        );
      }
    }

    // --- Persistent Interactive PTY Terminal Sessions ---
    const ptyListMatch = /^\/api\/projects\/([^/]+)\/terminal\/sessions$/.exec(url.pathname);
    if (ptyListMatch) {
      const projectId = safeDecodeParam(ptyListMatch[1]!);
      if (projectId === null) return Response.json({ ok: false, error: "bad_request" }, { status: 400 });
      const project = this.db.getProject(projectId);
      if (!project) return Response.json({ ok: false, error: "project_not_found" }, { status: 404 });
      if (req.method === "GET") {
        return Response.json({ ok: true, sessions: this.ptyManager.listSessions(project.id) });
      }
      if (req.method === "POST") {
        try {
          const raw = await req.json().catch(() => ({}));
          const body = (raw && typeof raw === "object" && !Array.isArray(raw) ? raw : {}) as {
            cwdRel?: unknown;
            cols?: unknown;
            rows?: unknown;
          };
          const session = this.ptyManager.openSession({
            projectId: project.id,
            repoPath: project.repoPath,
            cwdRel: typeof body.cwdRel === "string" ? body.cwdRel : undefined,
            cols: typeof body.cols === "number" ? body.cols : undefined,
            rows: typeof body.rows === "number" ? body.rows : undefined,
          });
          this.engine.recordBoundaryTrace({
            projectId: project.id,
            agentId: null,
            boundary: "cli",
            action: "pty.open",
            status: "ok",
            durationMs: 1,
            detail: { sessionId: session.id, shell: session.shell },
          });
          return Response.json({ ok: true, session });
        } catch (err) {
          return Response.json(
            { ok: false, error: this.scrubber.scrub(err instanceof Error ? err.message : String(err)) },
            { status: 400 },
          );
        }
      }
    }

    const ptyItemMatch =
      /^\/api\/projects\/([^/]+)\/terminal\/sessions\/([^/]+)(?:\/(write|resize|output|stream))?$/.exec(
        url.pathname,
      );
    if (ptyItemMatch) {
      const projectId = safeDecodeParam(ptyItemMatch[1]!);
      const sid = safeDecodeParam(ptyItemMatch[2]!);
      const action = ptyItemMatch[3];
      if (projectId === null || sid === null) {
        return Response.json({ ok: false, error: "bad_request" }, { status: 400 });
      }
      const existing = this.ptyManager.getSession(sid);
      if (!existing || existing.projectId !== projectId) {
        return Response.json({ ok: false, error: "pty_session_not_found" }, { status: 404 });
      }
      try {
        if (!action && req.method === "DELETE") {
          const closed = this.ptyManager.closeSession(sid);
          return Response.json({ ok: true, closed });
        }
        if (action === "output" && req.method === "GET") {
          const afterSeq = Number(url.searchParams.get("afterSeq") ?? "0");
          const data = this.ptyManager.readSince(sid, Number.isFinite(afterSeq) ? Math.trunc(afterSeq) : 0);
          return Response.json({ ok: true, ...data });
        }
        if (action === "write" && req.method === "POST") {
          const body = (await req.json()) as { data?: unknown };
          if (typeof body?.data !== "string") {
            return Response.json({ ok: false, error: "pty_write_data_required" }, { status: 400 });
          }
          const session = this.ptyManager.writeInput(sid, body.data);
          return Response.json({ ok: true, session });
        }
        if (action === "resize" && req.method === "POST") {
          const body = (await req.json()) as { cols?: unknown; rows?: unknown };
          const session = this.ptyManager.resizeSession(
            sid,
            typeof body?.cols === "number" ? body.cols : existing.cols,
            typeof body?.rows === "number" ? body.rows : existing.rows,
          );
          return Response.json({ ok: true, session });
        }
        if (action === "stream" && req.method === "GET") {
          // `Last-Event-ID` is the SSE-native resume cursor; `?afterSeq=` still wins when both are set.
          const cursorParam = url.searchParams.get("afterSeq") ?? req.headers.get("last-event-id") ?? "0";
          const parsedCursor = Number(cursorParam);
          const cursor = Number.isFinite(parsedCursor) ? Math.max(0, Math.trunc(parsedCursor)) : 0;
          const initial = this.ptyManager.readSince(sid, cursor);
          const encoder = new TextEncoder();
          let unsub: (() => void) | null = null;
          let hb: ReturnType<typeof setInterval> | null = null;
          let cleaned = false;
          let onAbort: (() => void) | null = null;
          const stream = new ReadableStream<Uint8Array>({
            start: (controller) => {
              const cleanup = () => {
                if (cleaned) return;
                cleaned = true;
                if (hb) {
                  clearInterval(hb);
                  hb = null;
                }
                if (onAbort) {
                  req.signal.removeEventListener("abort", onAbort);
                  onAbort = null;
                }
                unsub?.();
                unsub = null;
                try {
                  controller.close();
                } catch {
                  // already closed
                }
              };
              const sendFrame = (payload: unknown, eventId?: number) => {
                if (cleaned) return;
                try {
                  // `id:` makes each chunk resumable through `Last-Event-ID` after a reconnect.
                  const idLine = typeof eventId === "number" ? `id: ${eventId}\n` : "";
                  controller.enqueue(encoder.encode(`${idLine}data: ${JSON.stringify(payload)}\n\n`));
                } catch {
                  cleanup();
                }
              };
              if (req.signal.aborted) {
                cleanup();
                return;
              }
              sendFrame({ kind: "snapshot", session: initial.session, chunks: initial.chunks });
              try {
                unsub = this.ptyManager.subscribe(
                  sid,
                  (chunk, session) => {
                    sendFrame({ kind: "chunk", chunk, session }, chunk.seq);
                  },
                  () => cleanup(),
                );
              } catch {
                cleanup();
                return;
              }
              hb = setInterval(() => {
                if (cleaned) return;
                try {
                  controller.enqueue(encoder.encode(": ping\n\n"));
                } catch {
                  cleanup();
                }
              }, 20_000);
              hb.unref?.();
              onAbort = () => cleanup();
              req.signal.addEventListener("abort", onAbort, { once: true });
            },
            cancel: () => {
              cleaned = true;
              if (hb) {
                clearInterval(hb);
                hb = null;
              }
              if (onAbort) {
                req.signal.removeEventListener("abort", onAbort);
                onAbort = null;
              }
              unsub?.();
              unsub = null;
            },
          });
          return new Response(stream, {
            headers: {
              "content-type": "text/event-stream; charset=utf-8",
              "cache-control": "no-cache, no-transform",
              connection: "keep-alive",
            },
          });
        }
      } catch (err) {
        return Response.json(
          { ok: false, error: this.scrubber.scrub(err instanceof Error ? err.message : String(err)) },
          { status: 400 },
        );
      }
    }

    // --- Phase P12: Scoped Integrated Terminal Execution ---
    const termExecMatch = /^\/api\/projects\/([^/]+)\/terminal\/exec$/.exec(url.pathname);
    if (termExecMatch && req.method === "POST") {
      const projectId = safeDecodeParam(termExecMatch[1] ?? "");
      if (!projectId) {
        return Response.json({ ok: false, error: "invalid_project_id" }, { status: 400 });
      }
      const project = this.db.getProject(projectId);
      if (!project) {
        return Response.json({ ok: false, error: "project_not_found" }, { status: 404 });
      }
      const startedAt = Date.now();
      try {
        const body = (await req.json()) as { command?: unknown; cwdRel?: unknown; timeoutMs?: unknown };
        const cmdStr = typeof body.command === "string" ? body.command : "";
        const result = await runScopedTerminalCommand({
          repoPath: project.repoPath,
          command: cmdStr,
          cwdRel: typeof body.cwdRel === "string" ? body.cwdRel : undefined,
          timeoutMs: typeof body.timeoutMs === "number" ? body.timeoutMs : undefined,
          scrubber: this.scrubber,
        });
        this.engine.recordBoundaryTrace({
          projectId: project.id,
          agentId: null,
          boundary: "cli",
          action: "terminal.exec",
          status: result.ok ? "ok" : "error",
          durationMs: Date.now() - startedAt,
          detail: { exitCode: result.exitCode, timedOut: result.timedOut },
        });
        return Response.json(result);
      } catch (err) {
        this.engine.recordBoundaryTrace({
          projectId: project.id,
          agentId: null,
          boundary: "cli",
          action: "terminal.exec",
          status: "error",
          durationMs: Date.now() - startedAt,
          detail: { error: err instanceof Error ? err.message : String(err) },
        });
        return Response.json(
          { ok: false, error: this.scrubber.scrub(err instanceof Error ? err.message : String(err)) },
          { status: 400 },
        );
      }
    }

    if (url.pathname === "/api/traces" && req.method === "GET") {
      const projectId = url.searchParams.get("projectId") || undefined;
      const boundary = url.searchParams.get("boundary") || undefined;
      const limitParam = Number(url.searchParams.get("limit") ?? "60");
      const limit = Number.isFinite(limitParam) ? Math.max(1, Math.trunc(limitParam)) : 60;
      const traces = this.db.listBoundaryTraces({ projectId, boundary, limit });
      return Response.json({ traces });
    }

    if (url.pathname === "/api/team-templates" && req.method === "GET") {
      const templates = this.db.listTeamTemplates(50);
      return Response.json({ templates });
    }

    if (url.pathname === "/api/desktop/status" && req.method === "GET") {
      return Response.json(this.desktopAdapter.getStatus());
    }

    if (url.pathname === "/api/desktop/consent" && req.method === "POST") {
      let body: { enabled?: unknown; reason?: unknown };
      try {
        const raw = await req.json();
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
          return Response.json({ ok: false, error: "invalid_desktop_consent_body" }, { status: 400 });
        }
        body = raw as { enabled?: unknown; reason?: unknown };
      } catch {
        return Response.json({ ok: false, error: "invalid_desktop_consent_json" }, { status: 400 });
      }
      if (typeof body.enabled !== "boolean") {
        return Response.json({ ok: false, error: "invalid_desktop_consent_enabled" }, { status: 400 });
      }
      const reason = typeof body.reason === "string" ? body.reason : undefined;
      const consent = this.desktopAdapter.setConsent(body.enabled, reason);
      return Response.json({ ok: true, consent, status: this.desktopAdapter.getStatus() });
    }

    if (url.pathname === "/api/desktop/snapshot" && req.method === "GET") {
      const targetApp = url.searchParams.get("targetApp")?.trim() || undefined;
      const startedAt = Date.now();
      try {
        const snapshot = await this.desktopAdapter.captureSnapshot(targetApp);
        this.engine.recordBoundaryTrace({
          projectId: null,
          agentId: null,
          boundary: "desktop",
          action: "desktop.snapshot",
          status: "ok",
          durationMs: Date.now() - startedAt,
          detail: { targetApp: targetApp ?? null, mode: snapshot.mode },
        });
        return Response.json({ ok: true, snapshot });
      } catch (err) {
        const message = this.scrubber.scrub(err instanceof Error ? err.message : String(err));
        this.engine.recordBoundaryTrace({
          projectId: null,
          agentId: null,
          boundary: "desktop",
          action: "desktop.snapshot",
          status: "error",
          durationMs: Date.now() - startedAt,
          detail: { targetApp: targetApp ?? null, error: message },
        });
        const status = message === "desktop_computer_use_consent_required" ? 403 : 400;
        return Response.json({ ok: false, error: message }, { status });
      }
    }

    if (url.pathname === "/api/desktop/action" && req.method === "POST") {
      let raw: unknown;
      try {
        raw = await req.json();
      } catch {
        return Response.json({ ok: false, error: "invalid_desktop_action_json" }, { status: 400 });
      }
      const startedAt = Date.now();
      try {
        const result = await this.desktopAdapter.executeAction(raw);
        this.engine.recordBoundaryTrace({
          projectId: null,
          agentId: null,
          boundary: "desktop",
          action: `desktop.action:${result.action}`,
          status: result.ok ? "ok" : "error",
          durationMs: Date.now() - startedAt,
          detail: { executedAt: result.executedAt },
        });
        return Response.json(result);
      } catch (err) {
        const message = this.scrubber.scrub(err instanceof Error ? err.message : String(err));
        this.engine.recordBoundaryTrace({
          projectId: null,
          agentId: null,
          boundary: "desktop",
          action: "desktop.action",
          status: "error",
          durationMs: Date.now() - startedAt,
          detail: { error: message },
        });
        const status =
          message === "desktop_computer_use_consent_required"
            ? 403
            : message === "agent_desktop_not_installed"
              ? 503
              : 400;
        return Response.json({ ok: false, error: message }, { status });
      }
    }

    if (url.pathname === "/api/browser/runtime-status" && req.method === "GET") {
      const runtime = detectBrowserRuntime();
      const browserUse = detectBrowserUseRuntime();
      return Response.json({
        ok: true,
        runtime: {
          ...runtime,
          browserUseInstalled: runtime.browserUseInstalled || browserUse.installed,
          browserUsePath: runtime.browserUsePath ?? browserUse.cliPath ?? browserUse.pythonPath,
          cdpBridgeReady: runtime.cdpBridgeReady || browserUse.installed,
        },
        browserUse,
      });
    }

    if (url.pathname === "/api/browser/browser-use/inspect" && req.method === "POST") {
      let body: { url?: unknown; timeoutMs?: unknown };
      try {
        const raw = await req.json();
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
          return Response.json({ ok: false, error: "invalid_browser_use_body" }, { status: 400 });
        }
        body = raw as { url?: unknown; timeoutMs?: unknown };
      } catch {
        return Response.json({ ok: false, error: "invalid_browser_use_json" }, { status: 400 });
      }
      if (typeof body.url !== "string" || !body.url.trim()) {
        return Response.json({ ok: false, error: "browser_probe_url_invalid" }, { status: 400 });
      }
      const startedAt = Date.now();
      try {
        const report = await runBrowserUseLoopbackInspect({
          url: body.url,
          timeoutMs: typeof body.timeoutMs === "number" ? body.timeoutMs : undefined,
          scrubber: this.scrubber,
        });
        this.engine.recordBoundaryTrace({
          projectId: null,
          agentId: null,
          boundary: "browser",
          action: "browser.browser_use_inspect",
          status: report.ok ? "ok" : "error",
          durationMs: Date.now() - startedAt,
          detail: { engine: report.engine, interactiveCount: report.interactiveCount },
        });
        return Response.json({ ok: report.ok, report });
      } catch (err) {
        return Response.json(
          { ok: false, error: this.scrubber.scrub(err instanceof Error ? err.message : String(err)) },
          { status: 400 },
        );
      }
    }

    if (url.pathname === "/api/browser/cdp-probe" && req.method === "POST") {
      let body: { url?: unknown; timeoutMs?: unknown };
      try {
        const raw = await req.json();
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
          return Response.json({ ok: false, error: "invalid_cdp_probe_body" }, { status: 400 });
        }
        body = raw as { url?: unknown; timeoutMs?: unknown };
      } catch {
        return Response.json({ ok: false, error: "invalid_cdp_probe_json" }, { status: 400 });
      }
      if (typeof body.url !== "string" || !body.url.trim()) {
        return Response.json({ ok: false, error: "browser_probe_url_invalid" }, { status: 400 });
      }
      const startedAt = Date.now();
      try {
        const report = await runAutonomousBrowserProbe({
          url: body.url,
          timeoutMs: typeof body.timeoutMs === "number" ? body.timeoutMs : undefined,
          scrubber: this.scrubber,
        });
        this.engine.recordBoundaryTrace({
          projectId: null,
          agentId: null,
          boundary: "browser",
          action: "browser.cdp_probe",
          status: report.ok ? "ok" : "error",
          durationMs: Date.now() - startedAt,
          detail: { verdict: report.verdict, engine: report.engine, consoleErrors: report.consoleErrors.length },
        });
        return Response.json({ ok: true, report, checks: toVerificationChecks(report) });
      } catch (err) {
        const message = this.scrubber.scrub(err instanceof Error ? err.message : String(err));
        this.engine.recordBoundaryTrace({
          projectId: null,
          agentId: null,
          boundary: "browser",
          action: "browser.cdp_probe",
          status: "error",
          durationMs: Date.now() - startedAt,
          detail: { error: message },
        });
        return Response.json({ ok: false, error: message }, { status: 400 });
      }
    }

    if (url.pathname === "/api/secrets" && req.method === "GET") {
      const keys = listSecretPresence(this.runtimeCfg.secretsPath, this.runtimeCfg.config).filter(
        (entry) => entry.key !== "BOT_FACTORY_TOKEN",
      );
      return Response.json({ keys });
    }

    if (url.pathname === "/api/secrets" && req.method === "POST") {
      let body: { key?: unknown; value?: unknown };
      try {
        const raw = await req.json();
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
          return Response.json({ ok: false, error: "invalid_secret_body" }, { status: 400 });
        }
        body = raw as { key?: unknown; value?: unknown };
      } catch {
        return Response.json({ ok: false, error: "invalid_secret_json" }, { status: 400 });
      }
      const key = typeof body.key === "string" ? body.key.trim() : "";
      if (!SECRET_KEY_RE.test(key) || key === "BOT_FACTORY_TOKEN") {
        return Response.json({ ok: false, error: "invalid_secret_key" }, { status: 400 });
      }
      if (typeof body.value !== "string" || /[\r\n\0]/.test(body.value) || body.value.trim().length === 0) {
        return Response.json({ ok: false, error: "invalid_secret_value" }, { status: 400 });
      }
      try {
        writeSecretToEnvFile(this.runtimeCfg.secretsPath, key, body.value, this.runtimeCfg.secrets);
        this.scrubber.updateSecrets(this.runtimeCfg.secrets);
        (this.engine as unknown as { reloadSecrets?: () => void }).reloadSecrets?.();
        return Response.json({ ok: true, key, present: true });
      } catch (err) {
        return Response.json(
          { ok: false, error: this.scrubber.scrub(err instanceof Error ? err.message : String(err)) },
          { status: 400 },
        );
      }
    }

    if (url.pathname === "/api/secrets/test" && req.method === "POST") {
      let body: { provider?: unknown };
      try {
        const raw = await req.json();
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
          return Response.json({ ok: false, detail: "invalid_test_body" }, { status: 400 });
        }
        body = raw as { provider?: unknown };
      } catch {
        return Response.json({ ok: false, detail: "invalid_test_json" }, { status: 400 });
      }
      const provider = typeof body.provider === "string" ? body.provider.trim() : "";
      if (!provider) {
        return Response.json({ ok: false, detail: "missing_provider" }, { status: 400 });
      }
      if (!this.runtimeCfg.config.providers[provider]) {
        return Response.json({ ok: false, detail: `Unknown provider: ${provider}` }, { status: 404 });
      }
      const result = await this.testProviderConnectivity(provider);
      return Response.json(result);
    }

    const secretDeleteMatch = /^\/api\/secrets\/([^/]+)$/.exec(url.pathname);
    if (secretDeleteMatch && req.method === "DELETE") {
      const key = safeDecodeParam(secretDeleteMatch[1]!);
      if (key === null || !SECRET_KEY_RE.test(key) || key === "BOT_FACTORY_TOKEN") {
        return Response.json({ ok: false, error: "invalid_secret_key" }, { status: 400 });
      }
      const removed = deleteSecretFromEnvFile(this.runtimeCfg.secretsPath, key, this.runtimeCfg.secrets);
      this.scrubber.updateSecrets(this.runtimeCfg.secrets);
      (this.engine as unknown as { reloadSecrets?: () => void }).reloadSecrets?.();
      return Response.json({ ok: true, key, removed });
    }

    if (url.pathname === "/api/memory/l1" && req.method === "GET") {
      const projectId = url.searchParams.get("projectId")?.trim() || undefined;
      let project: ProjectRecord | null = null;
      if (projectId) {
        project = this.db.getProject(projectId);
        if (!project) {
          return Response.json({ ok: false, error: "project_not_found" }, { status: 404 });
        }
      }
      const user = this.readL1SnapshotSafe("user");
      const global = this.readL1SnapshotSafe("global");
      const projectSnap = project
        ? { ...this.readL1SnapshotSafe("project", project.rootPath), projectId: project.id }
        : null;
      return Response.json({
        user,
        global,
        project: projectSnap,
        targets: [user, global, ...(projectSnap ? [projectSnap] : [])],
      });
    }

    if (url.pathname === "/api/memory/facts" && req.method === "GET") {
      let namespace = url.searchParams.get("namespace")?.trim() || undefined;
      const projectId = url.searchParams.get("projectId")?.trim() || undefined;
      if (!namespace && projectId) {
        const project = this.db.getProject(projectId);
        if (!project) {
          return Response.json({ ok: false, error: "project_not_found" }, { status: 404 });
        }
        namespace = `project:${project.slug}`;
      }
      const query = url.searchParams.get("query")?.trim() || undefined;
      const rawLimit = Number(url.searchParams.get("limit") ?? 100);
      const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(500, Math.trunc(rawLimit))) : 100;
      const facts = this.db.listAllLiveFacts({ namespace, query, limit }).map((f) => ({
        ...f,
        factText: this.scrubber.scrub(f.factText),
        forgetReason: f.forgetReason ? this.scrubber.scrub(f.forgetReason) : null,
      }));
      return Response.json({ facts, total: facts.length });
    }

    const decisionsMatch = /^\/api\/projects\/([^/]+)\/decisions$/.exec(url.pathname);
    if (decisionsMatch && req.method === "GET") {
      const projectId = safeDecodeParam(decisionsMatch[1]!);
      if (projectId === null) {
        return Response.json({ ok: false, error: "bad_request" }, { status: 400 });
      }
      const project = this.db.getProject(projectId);
      if (!project) {
        return Response.json({ ok: false, error: "project_not_found" }, { status: 404 });
      }
      const statusParam = url.searchParams.get("status");
      const status = statusParam === "locked" || statusParam === "superseded" ? statusParam : "all";
      const decisions = this.db.listDecisions(project.id, { status });
      return Response.json({
        projectId: project.id,
        decisions,
        ledgerPath: ".botfactory/decisions.json",
        planPath: "Plan.md",
      });
    }

    const choiceCardsMatch = /^\/api\/projects\/([^/]+)\/choice-cards$/.exec(url.pathname);
    if (choiceCardsMatch && req.method === "GET") {
      const projectId = safeDecodeParam(choiceCardsMatch[1]!);
      if (projectId === null) {
        return Response.json({ ok: false, error: "invalid_project_id" }, { status: 400 });
      }
      const project = this.db.getProject(projectId);
      if (!project) {
        return Response.json({ ok: false, error: "project_not_found" }, { status: 404 });
      }
      const statusParam = url.searchParams.get("status")?.trim();
      const status: ChoiceCardRecord["status"] | "all" =
        statusParam === "open" || statusParam === "answered" || statusParam === "dismissed" ? statusParam : "all";
      const choiceCards = this.db.listProjectChoiceCards(project.id, status);
      return Response.json({ ok: true, projectId: project.id, choiceCards, cards: choiceCards });
    }

    const checkpointsMatch = /^\/api\/projects\/([^/]+)\/checkpoints$/.exec(url.pathname);
    if (checkpointsMatch && req.method === "GET") {
      const projectId = safeDecodeParam(checkpointsMatch[1]!);
      if (projectId === null) {
        return Response.json({ ok: false, error: "invalid_project_id" }, { status: 400 });
      }
      const project = this.db.getProject(projectId);
      if (!project) {
        return Response.json({ ok: false, error: "project_not_found" }, { status: 404 });
      }
      const agentId = url.searchParams.get("agentId")?.trim() || undefined;
      const checkpoints = this.engine.listProjectCheckpoints(project.id, agentId);
      return Response.json({ ok: true, projectId: project.id, checkpoints });
    }

    const mergeAuthMatch = /^\/api\/projects\/([^/]+)\/merge-authority$/.exec(url.pathname);
    if (mergeAuthMatch && req.method === "GET") {
      const projectId = safeDecodeParam(mergeAuthMatch[1]!);
      if (projectId === null) return Response.json({ ok: false, error: "invalid_project_id" }, { status: 400 });
      const project = this.db.getProject(projectId);
      if (!project) return Response.json({ ok: false, error: "project_not_found" }, { status: 404 });
      return Response.json({ ok: true, policy: this.engine.getProjectMergePolicy(projectId) });
    }

    const selfReviewsMatch = /^\/api\/projects\/([^/]+)\/self-reviews$/.exec(url.pathname);
    if (selfReviewsMatch && req.method === "GET") {
      const projectId = safeDecodeParam(selfReviewsMatch[1]!);
      if (projectId === null) return Response.json({ ok: false, error: "invalid_project_id" }, { status: 400 });
      const project = this.db.getProject(projectId);
      if (!project) return Response.json({ ok: false, error: "project_not_found" }, { status: 404 });
      const agentId = url.searchParams.get("agentId")?.trim() || undefined;
      const rawStatus = url.searchParams.get("status")?.trim();
      const status = rawStatus === "active" || rawStatus === "pruned" ? rawStatus : undefined;
      const reviews = this.engine.listProjectSelfReviews(projectId, { agentId, status });
      return Response.json({ ok: true, reviews });
    }

    const artifactVersionsMatch = /^\/api\/projects\/([^/]+)\/artifact\/versions$/.exec(url.pathname);
    if (artifactVersionsMatch && req.method === "GET") {
      const projectId = safeDecodeParam(artifactVersionsMatch[1]!);
      if (projectId === null) return Response.json({ ok: false, error: "bad_request" }, { status: 400 });
      const relPath = url.searchParams.get("path") ?? "";
      const project = this.db.getProject(projectId);
      if (!project || !relPath) return Response.json({ ok: false, error: "not_found" }, { status: 404 });
      try {
        const abs = resolveSafeProjectFile(project.rootPath, relPath);
        const normalized = relative(resolve(project.rootPath), abs).replace(/\\/g, "/");
        const versions = listArtifactVersions(project.rootPath, normalized);
        return Response.json({ ok: true, relativePath: normalized, versions });
      } catch {
        return Response.json({ ok: false, error: "forbidden" }, { status: 403 });
      }
    }

    const artifactMatch = /^\/api\/projects\/([^/]+)\/artifact$/.exec(url.pathname);
    if (artifactMatch && (req.method === "GET" || req.method === "HEAD")) {
      const headOnly = req.method === "HEAD";
      const projectId = safeDecodeParam(artifactMatch[1]!);
      if (projectId === null) return new Response("Bad Request", { status: 400 });
      const relPath = url.searchParams.get("path") ?? "";
      const versionParam = url.searchParams.get("version")?.trim() || null;
      const project = this.db.getProject(projectId);
      if (!project || !relPath) return new Response("Not found", { status: 404 });
      try {
        const abs = resolveSafeProjectFile(project.rootPath, relPath);
        const normalized = relative(resolve(project.rootPath), abs).replace(/\\/g, "/");
        const ext = extname(abs).toLowerCase();
        const contentType = CONTENT_TYPES[ext] ?? "application/octet-stream";
        const baseHeaders: Record<string, string> = {
          "content-type": contentType,
          "cache-control": "no-cache",
          "accept-ranges": "bytes",
          "content-security-policy":
            "sandbox; default-src 'none'; img-src 'self' data: blob:; style-src 'unsafe-inline'",
          "x-content-type-options": "nosniff",
        };

        let bytes: Uint8Array | null = null;
        if (versionParam) {
          bytes = readArtifactVersionBytes(project.rootPath, normalized, versionParam);
          if (!bytes) return new Response("Version not found", { status: 404 });
        } else {
          if (!existsSync(abs) || !statSync(abs).isFile()) return new Response("Not found", { status: 404 });
        }

        const fileStats = bytes ? null : statSync(abs);
        const totalBytes = bytes ? bytes.byteLength : fileStats!.size;
        const etag = `W/"${totalBytes}-${fileStats ? Math.trunc(fileStats.mtimeMs) : 0}"`;
        const fullHeaders: Record<string, string> = {
          ...baseHeaders,
          etag,
          "content-length": String(totalBytes),
        };
        // RFC 9110 §13.1.5: a mismatched `If-Range` validator means the representation changed,
        // so the whole file is served instead of a partial slice of a different revision.
        const ifRange = req.headers.get("if-range")?.trim() ?? "";
        const rangeHeader = ifRange && ifRange !== etag ? null : req.headers.get("range");
        if (rangeHeader) {
          const trimmedRange = rangeHeader.trim();
          // RFC 7233 / RFC 9110: ignore unknown units, multi-range lists, or syntactically invalid specs (serve 200)
          const rangeMatch = /^bytes=(?:(\d+)-(\d*)|-(\d+))$/i.exec(trimmedRange);
          if (rangeMatch && !trimmedRange.includes(",")) {
            const fileHandle = bytes ? null : Bun.file(abs);
            const total = totalBytes;
            let start = 0;
            let end = total - 1;
            let unsatisfiable = total === 0;

            if (!unsatisfiable) {
              if (rangeMatch[3] !== undefined) {
                const suffixLen = Number(rangeMatch[3]);
                if (!Number.isSafeInteger(suffixLen) || suffixLen <= 0) {
                  unsatisfiable = true;
                } else {
                  start = Math.max(0, total - suffixLen);
                  end = total - 1;
                }
              } else {
                const parsedStart = Number(rangeMatch[1]);
                const parsedEnd = rangeMatch[2] ? Number(rangeMatch[2]) : total - 1;
                if (
                  !Number.isSafeInteger(parsedStart) ||
                  !Number.isSafeInteger(parsedEnd) ||
                  parsedStart < 0 ||
                  parsedStart >= total ||
                  parsedStart > parsedEnd
                ) {
                  unsatisfiable = true;
                } else {
                  start = parsedStart;
                  // Clamp last-byte-pos >= total to total - 1 per RFC 7233 §2.1
                  end = Math.min(parsedEnd, total - 1);
                }
              }
            }

            if (unsatisfiable) {
              return new Response(headOnly ? null : "Range Not Satisfiable", {
                status: 416,
                headers: { "content-range": `bytes */${total}`, etag },
              });
            }
            const slice = bytes ? bytes.subarray(start, end + 1) : fileHandle!.slice(start, end + 1);
            return new Response(headOnly ? null : slice, {
              status: 206,
              headers: {
                ...baseHeaders,
                etag,
                "content-range": `bytes ${start}-${end}/${total}`,
                "content-length": String(end - start + 1),
              },
            });
          }
        }

        if (headOnly) {
          return new Response(null, { headers: fullHeaders });
        }
        if (bytes) {
          return new Response(bytes, { headers: fullHeaders });
        }

        return new Response(Bun.file(abs), { headers: fullHeaders });
      } catch {
        return new Response("Forbidden", { status: 403 });
      }
    }

    if (artifactMatch && req.method === "PUT") {
      const projectId = safeDecodeParam(artifactMatch[1]!);
      if (projectId === null) {
        return Response.json({ ok: false, error: "bad_request" }, { status: 400 });
      }
      const project = this.db.getProject(projectId);
      if (!project) {
        return Response.json({ ok: false, error: "project_not_found" }, { status: 404 });
      }
      let body: { path?: unknown; content?: unknown; encoding?: unknown };
      try {
        const raw = await req.json();
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
          return Response.json({ ok: false, error: "invalid_artifact_body" }, { status: 400 });
        }
        body = raw as { path?: unknown; content?: unknown; encoding?: unknown };
      } catch {
        return Response.json({ ok: false, error: "invalid_artifact_json" }, { status: 400 });
      }

      const relPath = (url.searchParams.get("path") ?? (typeof body.path === "string" ? body.path : "")).trim();
      if (!relPath) {
        return Response.json({ ok: false, error: "missing_artifact_path" }, { status: 400 });
      }
      if (typeof body.content !== "string") {
        return Response.json({ ok: false, error: "missing_artifact_content" }, { status: 400 });
      }

      let abs: string;
      try {
        abs = resolveSafeProjectFile(project.rootPath, relPath);
      } catch (err) {
        const msg = err instanceof Error ? err.message : "forbidden";
        return Response.json({ ok: false, error: msg }, { status: 403 });
      }

      const ext = extname(abs).toLowerCase();
      const isUtf8 = UTF8_ARTIFACT_EXTS.has(ext);
      const isImage = IMAGE_ARTIFACT_EXTS.has(ext);
      if (!isUtf8 && !isImage) {
        return Response.json({ ok: false, error: "unsupported_artifact_extension" }, { status: 415 });
      }

      let payloadBuf: Buffer;
      if (isUtf8) {
        if (body.encoding !== undefined && body.encoding !== "utf8") {
          return Response.json({ ok: false, error: "invalid_encoding_for_text_artifact" }, { status: 400 });
        }
        payloadBuf = Buffer.from(body.content, "utf8");
        if (payloadBuf.byteLength > MAX_UTF8_ARTIFACT_BYTES) {
          return Response.json({ ok: false, error: "artifact_too_large" }, { status: 413 });
        }
      } else {
        if (body.encoding !== undefined && body.encoding !== "base64") {
          return Response.json({ ok: false, error: "invalid_encoding_for_image_artifact" }, { status: 400 });
        }
        const stripped = body.content.replace(/^data:image\/[a-z0-9.+-]+;base64,/i, "").replace(/\s+/g, "");
        if (!stripped || stripped.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(stripped)) {
          return Response.json({ ok: false, error: "invalid_base64_image" }, { status: 400 });
        }
        payloadBuf = Buffer.from(stripped, "base64");
        if (payloadBuf.byteLength === 0 || payloadBuf.byteLength > MAX_IMAGE_ARTIFACT_BYTES) {
          return Response.json(
            { ok: false, error: payloadBuf.byteLength === 0 ? "empty_image" : "artifact_too_large" },
            { status: payloadBuf.byteLength === 0 ? 400 : 413 },
          );
        }
      }

      try {
        const relativePath = relative(resolve(project.rootPath), abs).replace(/\\/g, "/");
        // Preserve prior on-disk revision as v1 before overwriting when version history is empty
        if (existsSync(abs) && statSync(abs).isFile() && listArtifactVersions(project.rootPath, relativePath).length === 0) {
          try {
            recordArtifactVersion(project.rootPath, relativePath, new Uint8Array(readFileSync(abs)), "Previous revision");
          } catch {
            // Best-effort snapshot of pre-existing artifact
          }
        }
        writeArtifactAtomically(abs, payloadBuf);
        const version = recordArtifactVersion(project.rootPath, relativePath, new Uint8Array(payloadBuf), "Saved revision");
        const st = statSync(abs);
        const updatedAt = Math.floor(st.mtimeMs) || Date.now();
        this.core.emitDirectEvent(`project:${project.id}:previews`, "artifact.updated", {
          projectId: project.id,
          relativePath,
          updatedAt,
          versionId: version.versionId,
        });
        return Response.json({
          ok: true,
          relativePath,
          sizeBytes: st.size,
          updatedAt,
          version,
        });
      } catch (err) {
        return Response.json(
          { ok: false, error: this.scrubber.scrub(err instanceof Error ? err.message : String(err)) },
          { status: 500 },
        );
      }
    }

    // Read-only in-app browser API (repo files + workspace diff)
    const filesMatch = /^\/api\/projects\/([^/]+)\/files$/.exec(url.pathname);
    if (filesMatch && req.method === "GET") {
      const projectId = safeDecodeParam(filesMatch[1]!);
      if (projectId === null) return new Response("Bad Request", { status: 400 });
      const project = this.db.getProject(projectId);
      if (!project) return new Response("Not found", { status: 404 });
      const codeRoot = this.resolveProjectCodeRoot(project, url.searchParams.get("agentId"));
      return Response.json({ files: listSafeRepoFiles(codeRoot) });
    }

    const fileMatch = /^\/api\/projects\/([^/]+)\/file$/.exec(url.pathname);
    if (fileMatch && req.method === "GET") {
      const projectId = safeDecodeParam(fileMatch[1]!);
      if (projectId === null) return new Response("Bad Request", { status: 400 });
      const project = this.db.getProject(projectId);
      const relPath = url.searchParams.get("path") ?? "";
      if (!project || !relPath) return new Response("Not found", { status: 404 });
      const codeRoot = this.resolveProjectCodeRoot(project, url.searchParams.get("agentId"));
      const normalizedRel = relPath.replace(/\\/g, "/");
      const isManagedLedger = normalizedRel === "Plan.md" || normalizedRel === ".botfactory/decisions.json";
      try {
        const effectiveRoot = isManagedLedger ? project.repoPath : codeRoot;
        const result = readSafeRepoFile(effectiveRoot, relPath, (text) => this.scrubber.scrub(text));
        return Response.json({
          path: result.relativePath,
          content: result.content,
          sizeBytes: result.sizeBytes,
          truncated: result.truncated,
        });
      } catch (err) {
        const code = err instanceof Error ? err.message : String(err);
        if (code === "path_traversal_blocked" || code === "sensitive_path_blocked") {
          return new Response("Forbidden", { status: 403 });
        }
        if (code === "file_not_found") return new Response("Not found", { status: 404 });
        if (code === "file_too_large") return new Response("Payload too large", { status: 413 });
        if (code === "binary_file_not_previewable") {
          return new Response("Unsupported media type", { status: 415 });
        }
        return new Response(this.scrubber.scrub(code), { status: 400 });
      }
    }

    const diffMatch = /^\/api\/projects\/([^/]+)\/diff$/.exec(url.pathname);
    if (diffMatch && req.method === "GET") {
      const projectId = safeDecodeParam(diffMatch[1]!);
      if (projectId === null) return new Response("Bad Request", { status: 400 });
      const project = this.db.getProject(projectId);
      if (!project) return new Response("Not found", { status: 404 });
      const codeRoot = this.resolveProjectCodeRoot(project, url.searchParams.get("agentId"));
      return Response.json(await computeWorkspaceGitDiff(codeRoot, (text) => this.scrubber.scrub(text)));
    }

    if (url.pathname === "/" && req.method === "GET") {
      return Response.json({
        ok: true,
        service: "bot-factory-daemon",
        mode: "headless",
        health: "/api/health",
        openapi: "/api/openapi.json",
      });
    }

    return Response.json({ ok: false, error: "not_found" }, { status: 404 });
  }

  private resolveProjectCodeRoot(project: ProjectRecord, agentId: string | null): string {
    if (agentId) {
      const agent = this.db.getAgent(agentId);
      if (agent && agent.projectId === project.id && agent.worktreePath && existsSync(agent.worktreePath)) {
        return agent.worktreePath;
      }
    }
    return project.repoPath;
  }

  private readL1SnapshotSafe(target: L1TargetName, projectRoot?: string): L1TargetSnapshot {
    if (this.memory) {
      return this.memory.getL1Target(target, projectRoot);
    }
    const l1 = this.runtimeCfg.config.memory.l1Files;
    const spec = target === "user" ? l1.globalUser : target === "global" ? l1.globalMemory : l1.projectMemory;
    const baseDir = target === "project" ? projectRoot : this.runtimeCfg.memoryDir;
    if (!baseDir) {
      throw new Error("project_root_required_for_project_l1");
    }
    const filePath = join(baseDir, spec.file);
    const content = this.scrubber.scrub(existsSync(filePath) ? readFileSync(filePath, "utf8") : "");
    const usedChars = content.length;
    const pct = Math.min(100, Math.round((usedChars / spec.maxChars) * 100));
    return {
      target,
      filePath,
      content,
      usedChars,
      maxChars: spec.maxChars,
      gaugeHeader: `[${pct}% — ${usedChars}/${spec.maxChars} chars]`,
    };
  }

  /** Turns a schema failure into one line the UI can show, with the offending field path. */
  private describeIssues(error: { issues: Array<{ path: Array<string | number>; message: string }> }): string {
    return error.issues
      .map((issue) => `${issue.path.join(".") || "value"}: ${issue.message}`)
      .join("; ");
  }

  private async testProviderConnectivity(provider: string): Promise<{ ok: boolean; detail: string }> {
    const providerCfg = this.runtimeCfg.config.providers[provider];
    if (!providerCfg) {
      return { ok: false, detail: `Unknown provider: ${provider}` };
    }

    const runtime = providerCfg.runtime as string;
    if (runtime === "acp_stdio" || runtime === "cli_stream") {
      const command = providerCfg.command?.trim();
      if (!command) {
        return { ok: false, detail: `Provider '${provider}' has no command configured` };
      }
      const resolved = Bun.which(command);
      if (!resolved) {
        return { ok: false, detail: `Command '${command}' not found on PATH` };
      }
      return this.probeCliVersion(resolved);
    }

    const baseUrl = providerCfg.baseUrl?.replace(/\/$/, "");
    if (!baseUrl) {
      return { ok: false, detail: `Provider '${provider}' has no baseUrl configured` };
    }
    const apiKey = providerCfg.apiKeyEnv ? this.runtimeCfg.secrets[providerCfg.apiKeyEnv] : undefined;
    if (providerCfg.apiKeyEnv && !apiKey) {
      return { ok: false, detail: `Missing secret ${providerCfg.apiKeyEnv}` };
    }

    const isLoopback = /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::\d+)?(?:\/|$)/i.test(baseUrl);
    if (process.env.BOT_FACTORY_OFFLINE_MOCK === "1" && !isLoopback) {
      return { ok: true, detail: `Offline mock mode active for ${provider}` };
    }

    try {
      const protocol = (providerCfg.protocol as string | undefined) ?? "openai_compatible";
      let probeUrl = `${baseUrl}/models`;
      const headers: Record<string, string> = {};
      if (protocol === "google_gemini") {
        probeUrl = `${baseUrl}/models?pageSize=1`;
        if (apiKey) headers["x-goog-api-key"] = apiKey;
      } else if (protocol === "anthropic") {
        const prefix = baseUrl.endsWith("/v1") ? baseUrl : `${baseUrl}/v1`;
        probeUrl = `${prefix}/models`;
        if (apiKey) headers["x-api-key"] = apiKey;
        headers["anthropic-version"] = "2023-06-01";
      } else if (apiKey) {
        headers.authorization = `Bearer ${apiKey}`;
      }

      const res = await fetch(probeUrl, {
        method: "GET",
        headers,
        signal: AbortSignal.timeout(8_000),
      });
      if (res.ok) {
        return { ok: true, detail: `HTTP ${res.status} OK from ${provider}` };
      }
      const errBody = this.scrubber.scrub((await res.text()).slice(0, 240));
      return { ok: false, detail: `HTTP ${res.status}: ${errBody || res.statusText}` };
    } catch (err) {
      const msg = this.scrubber.scrub(err instanceof Error ? err.message : String(err));
      return { ok: false, detail: msg || "Connectivity check failed" };
    }
  }

  private async probeCliVersion(resolvedPath: string): Promise<{ ok: boolean; detail: string }> {
    const argv =
      process.platform === "win32" && /\.(cmd|bat)$/i.test(resolvedPath)
        ? ["cmd.exe", "/d", "/s", "/c", resolvedPath, "--version"]
        : [resolvedPath, "--version"];

    try {
      const cleanEnv = { ...process.env };
      delete cleanEnv.BOT_FACTORY_TOKEN;
      const proc = Bun.spawn(argv, {
        env: cleanEnv,
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
      });
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        try {
          proc.kill();
        } catch {
          // ignore
        }
      }, 3_000);

      const [stdoutText, stderrText, exitCode] = await Promise.all([
        new Response(proc.stdout).text(),
        new Response(proc.stderr).text(),
        proc.exited,
      ]);
      clearTimeout(timer);

      const firstLine = this.scrubber
        .scrub(`${stdoutText}\n${stderrText}`)
        .split(/\r?\n/)
        .map((l) => l.trim())
        .find(Boolean);

      if (timedOut) {
        return { ok: false, detail: `Found ${resolvedPath}, but --version timed out` };
      }
      if (exitCode === 0) {
        return {
          ok: true,
          detail: firstLine ? `${resolvedPath} (${firstLine.slice(0, 120)})` : `Found ${resolvedPath}`,
        };
      }
      return {
        ok: false,
        detail: `Found ${resolvedPath}, but --version exited ${exitCode}${firstLine ? `: ${firstLine.slice(0, 120)}` : ""}`,
      };
    } catch (err) {
      return {
        ok: false,
        detail: this.scrubber.scrub(err instanceof Error ? err.message : String(err)),
      };
    }
  }

  private handleWsMessage(ws: ServerWebSocket<WsClientData>, raw: string): void {
    let msg: WsClientMessage;
    try {
      msg = JSON.parse(raw) as WsClientMessage;
    } catch {
      return;
    }

    if (msg.kind === "ping") {
      this.send(ws, { kind: "pong", ts: msg.ts });
      return;
    }

    if (msg.kind === "subscribe") {
      // `msg` is parsed JSON, not a validated frame: an arbitrary topic string would otherwise
      // land in `topicSubscribers` forever and inflate every snapshot lookup.
      const parsedTopic = SubscriptionTopicSchema.safeParse(msg.topic);
      if (!parsedTopic.success) {
        this.send(ws, {
          kind: "ack",
          commandId: `subscribe:${typeof msg.topic === "string" ? msg.topic.slice(0, 64) : "invalid"}`,
          ok: false,
          error: "invalid_subscription_topic",
        });
        return;
      }
      const topic = parsedTopic.data;
      if (!ws.data.topics.has(topic) && ws.data.topics.size >= WS_MAX_TOPICS_PER_CLIENT) {
        this.send(ws, {
          kind: "ack",
          commandId: `subscribe:${topic}`,
          ok: false,
          error: "ws_topic_limit",
        });
        return;
      }

      let set = this.topicSubscribers.get(topic);
      if (!set) {
        set = new Set();
        this.topicSubscribers.set(topic, set);
      }
      set.add(ws);
      ws.data.topics.add(topic);

      const afterSeq =
        typeof msg.afterSeq === "number" && Number.isFinite(msg.afterSeq) ? Math.max(0, Math.trunc(msg.afterSeq)) : 0;

      if (afterSeq > 0) {
        const replay = this.eventBuffer.replay(topic, afterSeq);
        if (replay.gap) {
          // The client's cursor fell behind the retained window: say what is missing, then
          // resync from a full snapshot instead of a partial event stream.
          this.send(ws, { kind: "gap", topic, fromSeq: replay.gap.fromSeq, toSeq: replay.gap.toSeq });
          this.send(ws, {
            kind: "snapshot",
            topic,
            data: this.buildTopicSnapshotSafe(topic),
            seq: replay.currentSeq,
          });
          return;
        }
        if (replay.events.length === 0 && replay.currentSeq === 0) {
          // Nothing retained for this topic (fresh daemon): the cursor predates everything here.
          this.send(ws, {
            kind: "snapshot",
            topic,
            data: this.buildTopicSnapshotSafe(topic),
            seq: 0,
          });
          return;
        }
        for (const event of replay.events) {
          this.send(ws, this.toTopicEventFrame(topic, event));
        }
        this.send(ws, {
          kind: "ack",
          commandId: `subscribe:${topic}`,
          ok: true,
          result: { topic, replayed: replay.events.length, currentSeq: replay.currentSeq },
        });
        return;
      }

      this.send(ws, {
        kind: "snapshot",
        topic,
        data: this.buildTopicSnapshotSafe(topic),
        seq: this.eventBuffer.getCurrentSeq(topic),
      });
      return;
    }

    if (msg.kind === "unsubscribe") {
      ws.data.topics.delete(msg.topic);
      const set = this.topicSubscribers.get(msg.topic);
      set?.delete(ws);
      if (set && set.size === 0) this.topicSubscribers.delete(msg.topic);
      return;
    }

    if (msg.kind === "command") {
      // Same check as the HTTP entry, before the parse drops the unknown key.
      const unknownFieldError = describeUnknownCommandFields(msg.payload);
      if (unknownFieldError) {
        this.send(ws, {
          kind: "ack",
          commandId: (msg.payload as { commandId?: string })?.commandId ?? "invalid",
          ok: false,
          error: this.scrubber.scrub(unknownFieldError),
        });
        return;
      }
      const parsed = RpcCommandSchema.safeParse(msg.payload);
      if (!parsed.success) {
        this.send(ws, {
          kind: "ack",
          commandId: (msg.payload as { commandId?: string })?.commandId ?? "invalid",
          ok: false,
          error: this.scrubber.scrub(parsed.error.message),
        });
        return;
      }
      try {
        const result = this.engine.executeCommand(parsed.data);
        this.send(ws, { kind: "ack", commandId: parsed.data.commandId, ok: true, result });
      } catch (err) {
        this.send(ws, {
          kind: "ack",
          commandId: parsed.data.commandId,
          ok: false,
          error: this.scrubber.scrub(err instanceof Error ? err.message : String(err)),
        });
      }
    }
  }

  private buildTopicSnapshot(topic: SubscriptionTopic): unknown {
    if (topic === "global:status") return this.engine.getGlobalSnapshot();
    if (topic === "global:selfmod") return this.engine.getSelfModSnapshot();
    if (topic === "chat:meta") return this.engine.getMetaChatSnapshot();
    const boardMatch = /^project:([^:]+):board$/.exec(topic);
    if (boardMatch) return this.engine.getProjectBoardSnapshot(boardMatch[1]!);
    const previewMatch = /^project:([^:]+):previews$/.exec(topic);
    if (previewMatch) return this.engine.getProjectPreviewsSnapshot(previewMatch[1]!);
    const debatesMatch = /^project:([^:]+):debates$/.exec(topic);
    if (debatesMatch) return this.engine.getProjectDebatesSnapshot(debatesMatch[1]!);
    const botMatch = /^bot:([^:]+):timeline$/.exec(topic);
    if (botMatch) return this.engine.getBotTimelineSnapshot(botMatch[1]!);
    return null;
  }

  /** Snapshot that never throws: a broken projection degrades to `null` on the wire. */
  private buildTopicSnapshotSafe(topic: SubscriptionTopic): unknown {
    try {
      return this.buildTopicSnapshot(topic);
    } catch {
      return null;
    }
  }

  /** Buffered entries wrap `{ eventType, data }`; unwrap them back into a WS `event` frame. */
  private toTopicEventFrame(
    topic: SubscriptionTopic,
    event: BufferedTopicEvent,
  ): Extract<WsServerMessage, { kind: "event" }> {
    const wrapped = event.data as { eventType?: unknown; data?: unknown } | null;
    const isWrapper = Boolean(wrapped) && typeof wrapped === "object" && "eventType" in (wrapped as object);
    return {
      kind: "event",
      topic,
      eventType: isWrapper && typeof wrapped!.eventType === "string" ? wrapped!.eventType : "event",
      data: isWrapper ? wrapped!.data : event.data,
      seq: event.seq,
    };
  }

  private broadcast(topic: SubscriptionTopic, msg: WsServerMessage): void {
    const subscribers = this.topicSubscribers.get(topic);
    if (!subscribers || subscribers.size === 0) return;
    const wire = JSON.stringify(msg);
    for (const ws of subscribers) {
      try {
        ws.send(wire);
      } catch {
        // ignore broken socket
      }
    }
  }

  private send(ws: ServerWebSocket<WsClientData>, msg: WsServerMessage): void {
    try {
      ws.send(JSON.stringify(msg));
    } catch {
      // ignore
    }
  }

  public getSubscriberCount(topic: SubscriptionTopic): number {
    return this.topicSubscribers.get(topic)?.size ?? 0;
  }

  public stop(): void {
    this.ptyManager.closeAll();
    this.unsubscribeCore?.();
    this.server?.stop(true);
    this.server = null;
  }
}
