import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from "node:path";
import type { Server, ServerWebSocket } from "bun";
import {
  ElementGroundedEditSchema,
  newId,
  RpcCommandSchema,
  type EscalationRecord,
  type ProjectRecord,
  type SubscriptionTopic,
  type WsClientMessage,
  type WsServerMessage,
} from "@bot-factory/shared";
import {
  deleteSecretFromEnvFile,
  listSecretPresence,
  redactHubConfigForExposure,
  SecretScrubber,
  writeSecretToEnvFile,
  type LoadedRuntimeConfig,
} from "../config";
import type { CommandCore } from "../core/commandCore";
import type { StateDatabase } from "../db/database";
import { computeWorkspaceGitDiff, listSafeRepoFiles, readSafeRepoFile } from "../git/worktrees";
import type { L1TargetName, L1TargetSnapshot, LocalSuperHermesMemory } from "../memory/memoryEngine";
import type { OrchestrationEngine } from "../orchestration/engine";
import { DESKTOP_VIEWPORT, MOBILE_VIEWPORT, type StreamInputEvent, validateLoopbackUrl } from "../preview";
import { TelegramNotifier } from "../remote";
import { isDisallowedOutboundUrl, isPathStrictlyWithinRoot } from "../runtimes/nativeHttpRuntime";
import { sanitizeProviderInstanceForExposure } from "../runtimes/secretGuard";
import { attachManagedProcess, killProcessTreeSync, processGroupSpawnOptions } from "../runtimes/processTree";
import { buildSafeSpawnCommand } from "../runtimes/winSpawn";
import { expectDefined } from "../utils/assertions";

interface WsClientData {
  id: string;
  mode: "rpc" | "preview";
  topics: Set<SubscriptionTopic>;
  previewProjectId?: string;
}

function stripFrameAncestorsFromCsp(cspValue: string): string {
  return cspValue
    .split(";")
    .map((part) => part.trim())
    .filter((part) => part.length > 0 && !/^frame-ancestors\b/i.test(part))
    .join("; ");
}

const CONTENT_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".md": "text/markdown; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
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
const MAX_WS_PAYLOAD_BYTES = 1024 * 1024;
const MAX_TOPICS_PER_SOCKET = 64;
const TAILSCALE_HOST_RE = /^[a-z0-9.-]+\.ts\.net(:\d+)?$/i;

const FALLBACK_WEB_MANIFEST = JSON.stringify(
  {
    name: "Bot-Factory Mobile Review",
    short_name: "Bot-Factory",
    description: "Remote supervision & NEEDS YOU decision queue for Bot-Factory",
    start_url: "/m",
    scope: "/",
    display: "standalone",
    background_color: "#000000",
    theme_color: "#080b0f",
    icons: [],
  },
  null,
  2,
);

export function isTailscaleServeEnabled(): boolean {
  return process.env.BOT_FACTORY_TAILSCALE_SERVE === "1";
}

export function isLoopbackSocketAddress(address: string | null | undefined): boolean {
  if (!address) return false;
  const trimmed = address.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!trimmed) return false;
  if (trimmed === "::1" || trimmed === "localhost" || trimmed === "::ffff:127.0.0.1") {
    return true;
  }
  const v4 = trimmed.startsWith("::ffff:") ? trimmed.slice(7) : trimmed;
  return /^127\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)\.(?:25[0-5]|2[0-4]\d|1?\d?\d)$/.test(v4);
}

function isLoopbackOrTailscaleCgnatIp(rawIp: string): boolean {
  const cleaned = rawIp.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!cleaned) return false;
  if (isLoopbackSocketAddress(cleaned)) return true;
  const v4 = cleaned.startsWith("::ffff:") ? cleaned.slice(7) : cleaned;
  const octets = v4.split(".");
  if (octets.length === 4 && octets.every((o) => /^\d{1,3}$/.test(o))) {
    const a = Number(octets[0]);
    const b = Number(octets[1]);
    const c = Number(octets[2]);
    const d = Number(octets[3]);
    if (a === 100 && b >= 64 && b <= 127 && c >= 0 && c <= 255 && d >= 0 && d <= 255) {
      return true;
    }
  }
  return cleaned.startsWith("fd7a:115c:a1e0:");
}

/**
 * Resolve Tailscale Serve identity from `Tailscale-User-Login` ONLY when:
 * 1) `BOT_FACTORY_TAILSCALE_SERVE === "1"`
 * 2) Actual socket peer address is loopback (`127.0.0.1` / `localhost` / `::1`)
 * 3) Any `X-Forwarded-For` hops are strictly loopback or Tailscale CGNAT (never trusting spoofed public/LAN headers)
 */
export function resolveTailscaleIdentity(req: Request, peerIp: string | null | undefined): string | null {
  if (!isTailscaleServeEnabled()) return null;
  if (!isLoopbackSocketAddress(peerIp)) return null;

  const xff = req.headers.get("x-forwarded-for");
  if (xff !== null) {
    const hops = xff
      .split(",")
      .map((part) => part.trim())
      .filter(Boolean);
    if (hops.length === 0 || hops.some((hop) => !isLoopbackOrTailscaleCgnatIp(hop))) {
      return null;
    }
  }

  const login = req.headers.get("tailscale-user-login")?.trim() ?? "";
  if (!login || login.length > 256 || /[\r\n\0]/.test(login)) {
    return null;
  }
  return login;
}

const SAFE_PROBE_ENV_KEYS = new Set([
  "PATH",
  "PATHEXT",
  "HOME",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "TEMP",
  "TMP",
  "TMPDIR",
  "SYSTEMROOT",
  "WINDIR",
  "COMSPEC",
  "APPDATA",
  "LOCALAPPDATA",
  "PROGRAMFILES",
  "PROGRAMFILES(X86)",
  "PROGRAMDATA",
  "OS",
  "PROCESSOR_ARCHITECTURE",
  "LANG",
  "LC_ALL",
  "TERM",
  "SHELL",
  "BUN_INSTALL",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
  "NO_COLOR",
]);

function buildSafeProbeEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    const upper = k.toUpperCase();
    if (upper === "BOT_FACTORY_TOKEN") continue;
    if (SAFE_PROBE_ENV_KEYS.has(upper)) {
      env[k] = v;
    }
  }
  return env;
}

async function writeArtifactAtomically(targetPath: string, data: Buffer): Promise<void> {
  await mkdir(dirname(targetPath), { recursive: true });
  const tmp = join(dirname(targetPath), `.artifact-${process.pid}-${randomUUID()}.tmp`);
  try {
    await writeFile(tmp, data);
    for (let attempt = 0; ; attempt++) {
      try {
        await rename(tmp, targetPath);
        return;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException)?.code;
        if ((code === "EPERM" || code === "EBUSY") && attempt < 4) {
          await new Promise((resolveRetry) => setTimeout(resolveRetry, 50));
          continue;
        }
        throw err;
      }
    }
  } catch (err) {
    try {
      await rm(tmp, { force: true });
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
  if (!relPath || isAbsolute(relPath) || relPath.startsWith("\\\\") || relPath.startsWith("//") || relPath.includes("\0")) {
    throw new Error("path_traversal_blocked");
  }
  const lexicalTopDir = relPath.replace(/\\/g, "/").replace(/^\.\//, "").split("/")[0] ?? "";
  // isPathStrictlyWithinRoot enforces both lexical containment and realpathSync symlink/reparse-point containment
  const check = isPathStrictlyWithinRoot(projectRoot, relPath);
  if (!check.ok) {
    throw new Error("path_traversal_blocked");
  }
  const realRoot = existsSync(projectRoot) ? realpathSync(resolve(projectRoot)) : resolve(projectRoot);
  const normalizedRel = relative(realRoot, check.absTarget).replace(/\\/g, "/");
  const canonicalTopDir = normalizedRel.split("/")[0] ?? "";
  if (!ALLOWED_ARTIFACT_TOP_DIRS.has(lexicalTopDir) || !ALLOWED_ARTIFACT_TOP_DIRS.has(canonicalTopDir)) {
    throw new Error("artifact_scope_restricted");
  }
  return check.absTarget;
}

function isJsonContentType(req: Request): boolean {
  const ct = (req.headers.get("content-type") ?? "").toLowerCase();
  return /^application\/(?:[a-z0-9.+-]+\+)?json(?:\s*;|$)/.test(ct);
}

function isAllowedLoopbackOriginValue(origin: string): boolean {
  return /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(origin);
}

function isStrictDaemonOrigin(origin: string, boundPort: number): boolean {
  const lower = origin.toLowerCase();
  const allowed = new Set([
    `http://127.0.0.1:${boundPort}`,
    `http://localhost:${boundPort}`,
    `http://[::1]:${boundPort}`,
    "http://127.0.0.1:5173",
    "http://localhost:5173",
    "http://[::1]:5173",
  ]);
  const extra = process.env.BOT_FACTORY_ALLOWED_ORIGINS;
  if (extra) {
    for (const item of extra.split(",")) {
      const trimmed = item.trim().toLowerCase();
      if (trimmed && isAllowedLoopbackOriginValue(trimmed)) allowed.add(trimmed);
    }
  }
  return allowed.has(lower);
}

function isAllowedLocalOrigin(
  req: Request,
  url: URL,
  boundPort: number,
  peerIp: string | null | undefined,
): boolean {
  const hostHeader = (req.headers.get("host") ?? "").toLowerCase();
  const isLoopbackHost = /^((127\.0\.0\.1|localhost|\[::1\])(:\d+)?)$/.test(hostHeader);
  const isTailscaleHost =
    isTailscaleServeEnabled() &&
    isLoopbackSocketAddress(peerIp) &&
    TAILSCALE_HOST_RE.test(hostHeader);

  if (!hostHeader || (!isLoopbackHost && !isTailscaleHost)) {
    return false;
  }
  const origin = req.headers.get("origin");
  if (!origin) return true; // Non-browser local clients (CLI/tests)

  if (isTailscaleHost) {
    const bareHost = hostHeader.replace(/:\d+$/, "");
    const lowerOrigin = origin.toLowerCase();
    if (lowerOrigin === `https://${hostHeader}` || lowerOrigin === `https://${bareHost}`) {
      return true;
    }
  }

  if (!isAllowedLoopbackOriginValue(origin)) return false;
  if (isStrictDaemonOrigin(origin, boundPort)) return true;

  // Allow read-only unauthenticated health probes or explicit token-header calls
  // from same-machine ephemeral preview proxies, while strictly blocking
  // cross-port cookie-authenticated requests and WebSocket hijacking.
  if (req.method === "GET" && url.pathname === "/api/health") {
    return true;
  }
  const explicitToken = extractAuthToken(req);
  if (explicitToken && url.pathname !== "/ws" && !url.pathname.startsWith("/ws/preview/")) {
    return true;
  }
  return false;
}

function isValidSubscriptionTopic(topic: unknown): topic is SubscriptionTopic {
  if (typeof topic !== "string" || topic.length > 160) return false;
  return (
    topic === "global:status" ||
    topic === "global:selfmod" ||
    topic === "chat:meta" ||
    /^project:[A-Za-z0-9_-]{1,80}:(board|previews|debates)$/.test(topic) ||
    /^team:[A-Za-z0-9_-]{1,80}:chat$/.test(topic) ||
    /^bot:[A-Za-z0-9_-]{1,80}:timeline$/.test(topic)
  );
}

const MAX_REQUEST_BODY_BYTES = 12 * 1024 * 1024;
const STATIC_SECURITY_HEADERS = {
  "x-frame-options": "DENY",
  "x-content-type-options": "nosniff",
  "content-security-policy": "frame-ancestors 'none'",
} as const;

export class DaemonServer {
  private server: Server | null = null;
  private readonly topicSubscribers = new Map<SubscriptionTopic, Set<ServerWebSocket<WsClientData>>>();
  private readonly previewWsSubscriptions = new Map<ServerWebSocket<WsClientData>, () => void>();
  private unsubscribeCore: (() => void) | null = null;
  private statusCoalesceTimer: ReturnType<typeof setTimeout> | null = null;
  private lastStatusBroadcastAt = 0;
  private lastGlobalStatusSeq = 0;
  private pendingStatusPayload: Record<string, unknown> | null = null;
  private pendingStatusSeq = 0;
  private readonly webDistDir: string;
  private readonly webPublicDir: string;
  private readonly scrubber: SecretScrubber;
  private readonly telegramNotifier: TelegramNotifier;

  constructor(
    private readonly runtimeCfg: LoadedRuntimeConfig,
    private readonly db: StateDatabase,
    private readonly core: CommandCore,
    private readonly engine: OrchestrationEngine,
    private readonly memory?: LocalSuperHermesMemory,
    sharedScrubber?: SecretScrubber,
    telegramNotifier?: TelegramNotifier,
  ) {
    this.webDistDir = resolve(import.meta.dir, "../../../web/dist");
    this.webPublicDir = resolve(import.meta.dir, "../../../web/public");
    this.scrubber = sharedScrubber ?? new SecretScrubber(runtimeCfg.secrets);
    this.telegramNotifier =
      telegramNotifier ??
      new TelegramNotifier({
        botToken:
          runtimeCfg.secrets.BOT_FACTORY_TELEGRAM_BOT_TOKEN ?? process.env.BOT_FACTORY_TELEGRAM_BOT_TOKEN,
        chatId: runtimeCfg.secrets.BOT_FACTORY_TELEGRAM_CHAT_ID ?? process.env.BOT_FACTORY_TELEGRAM_CHAT_ID,
        callbackSecret:
          runtimeCfg.secrets.BOT_FACTORY_TELEGRAM_CALLBACK_SECRET ??
          process.env.BOT_FACTORY_TELEGRAM_CALLBACK_SECRET ??
          runtimeCfg.sessionToken,
        mobileBaseUrl:
          process.env.BOT_FACTORY_MOBILE_URL ??
          process.env.BOT_FACTORY_TAILSCALE_URL ??
          `http://${runtimeCfg.config.hub.host}:${runtimeCfg.config.hub.port}`,
      });
  }

  public getTelegramNotifier(): TelegramNotifier {
    return this.telegramNotifier;
  }

  private isAuthenticated(req: Request, peerIp: string | null | undefined): boolean {
    const token = extractAuthToken(req);
    if (token && timingSafeStringEqual(token, this.runtimeCfg.sessionToken)) {
      return true;
    }
    const cookies = parseCookieHeader(req.headers.get("cookie"));
    const sessionCookie = cookies.get(SESSION_COOKIE_NAME);
    if (sessionCookie && verifySessionCookie(sessionCookie, this.runtimeCfg.sessionToken)) {
      return true;
    }
    return resolveTailscaleIdentity(req, peerIp) !== null;
  }

  private sessionCookieHeader(): string {
    return `${SESSION_COOKIE_NAME}=${signSessionCookie(this.runtimeCfg.sessionToken)}; HttpOnly; SameSite=Strict; Path=/`;
  }

  private flushCoalescedStatusUpdate(): void {
    if (this.statusCoalesceTimer) {
      clearTimeout(this.statusCoalesceTimer);
      this.statusCoalesceTimer = null;
    }
    const payload = this.pendingStatusPayload;
    if (!payload) return;
    this.pendingStatusPayload = null;
    const seq =
      this.pendingStatusSeq > this.lastGlobalStatusSeq
        ? this.pendingStatusSeq
        : this.core.nextBroadcastSeqNumber();
    this.lastGlobalStatusSeq = Math.max(this.lastGlobalStatusSeq, seq);
    this.lastStatusBroadcastAt = Date.now();
    this.broadcast("global:status", {
      kind: "event",
      topic: "global:status",
      eventType: "status.updated",
      data: payload,
      seq,
    });
  }

  public start(): { port: number; url: string } {
    this.unsubscribeCore = this.core.onPostCommit((topic, eventType, payload, seq) => {
      if (topic === "global:status" && eventType === "status.updated") {
        const now = Date.now();
        const elapsed = now - this.lastStatusBroadcastAt;
        const nextObj =
          payload && typeof payload === "object" ? (payload as Record<string, unknown>) : { value: payload };
        if (elapsed >= 250 && !this.statusCoalesceTimer) {
          this.lastStatusBroadcastAt = now;
          this.lastGlobalStatusSeq = Math.max(this.lastGlobalStatusSeq, seq);
          this.broadcast(topic, { kind: "event", topic, eventType, data: payload, seq });
        } else {
          this.pendingStatusPayload = this.pendingStatusPayload
            ? { ...this.pendingStatusPayload, ...nextObj }
            : nextObj;
          this.pendingStatusSeq = Math.max(this.pendingStatusSeq, seq);
          if (!this.statusCoalesceTimer) {
            this.statusCoalesceTimer = setTimeout(() => {
              this.statusCoalesceTimer = null;
              this.flushCoalescedStatusUpdate();
            }, Math.max(10, 250 - elapsed));
          }
        }
        return;
      }
      if (topic === "global:status") {
        this.lastGlobalStatusSeq = Math.max(this.lastGlobalStatusSeq, seq);
      }
      this.broadcast(topic, { kind: "event", topic, eventType, data: payload, seq });
      if (eventType === "escalation.created" && payload && typeof payload === "object" && this.telegramNotifier.isEnabled()) {
        void this.telegramNotifier.notifyEscalation(payload as EscalationRecord).catch(() => {});
      }
    });

    const host = this.runtimeCfg.config.hub.host;
    const port = this.runtimeCfg.config.hub.port;

    this.server = Bun.serve<WsClientData, Record<string, never>>({
      hostname: host,
      port,
      maxRequestBodySize: MAX_REQUEST_BODY_BYTES,
      fetch: async (req, server) => {
        const url = new URL(req.url);
        const boundPort = server.port ?? port;
        const peerIp = server.requestIP(req)?.address ?? null;

        if (!isAllowedLocalOrigin(req, url, boundPort, peerIp)) {
          return new Response("Forbidden origin/host", { status: 403 });
        }

        if (
          (url.pathname === "/" || url.pathname === "/m" || url.pathname.startsWith("/m/")) &&
          req.method === "GET" &&
          url.searchParams.has("token")
        ) {
          const tokenParam = url.searchParams.get("token") ?? "";
          if (!timingSafeStringEqual(tokenParam, this.runtimeCfg.sessionToken)) {
            return new Response("Unauthorized", { status: 401 });
          }
          const redirectTarget =
            url.pathname === "/"
              ? "/"
              : /^\/m(?:\/[A-Za-z0-9._-]*)*$/.test(url.pathname)
                ? url.pathname
                : "/m";
          return new Response(null, {
            status: 302,
            headers: {
              "set-cookie": this.sessionCookieHeader(),
              location: redirectTarget,
            },
          });
        }

        if (url.pathname === "/api/auth/status" && req.method === "GET") {
          const tailscaleUser = resolveTailscaleIdentity(req, peerIp);
          return Response.json({
            authenticated: this.isAuthenticated(req, peerIp),
            ...(tailscaleUser ? { tailscaleUser } : {}),
          });
        }

        if (url.pathname === "/api/auth/session" && req.method === "POST") {
          if (!isJsonContentType(req)) {
            return Response.json({ ok: false, error: "unsupported_content_type" }, { status: 415 });
          }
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
            return Response.json({ ok: false, error: "unauthorized" }, { status: 401 });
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
          if (!this.isAuthenticated(req, peerIp)) {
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
          if (!this.isAuthenticated(req, peerIp)) {
            return new Response("Unauthorized", { status: 401 });
          }
          const upgraded = server.upgrade(req, {
            data: { id: crypto.randomUUID(), mode: "rpc", topics: new Set<SubscriptionTopic>() },
          });
          if (upgraded) return undefined;
          return new Response("WebSocket upgrade failed", { status: 400 });
        }

        const previewWsMatch = /^\/ws\/preview\/([^/]+)$/.exec(url.pathname);
        if (previewWsMatch) {
          if (!this.isAuthenticated(req, peerIp)) {
            return new Response("Unauthorized", { status: 401 });
          }
          const projectId = safeDecodeParam(expectDefined(previewWsMatch[1]));
          if (!projectId || !this.db.getProject(projectId)) {
            return new Response("Project not found", { status: 404 });
          }
          const upgraded = server.upgrade(req, {
            data: {
              id: crypto.randomUUID(),
              mode: "preview",
              topics: new Set<SubscriptionTopic>(),
              previewProjectId: projectId,
            },
          });
          if (upgraded) return undefined;
          return new Response("WebSocket upgrade failed", { status: 400 });
        }

        if (url.pathname.startsWith("/api/mcp/") && req.method === "POST") {
          const token = extractAuthToken(req);
          const bound = token ? this.engine.resolveMcpToken(token) : null;
          const isMasterToken = Boolean(token) && timingSafeStringEqual(token, this.runtimeCfg.sessionToken);
          if (!bound && !isMasterToken) {
            return Response.json({ error: "unauthorized_mcp_token" }, { status: 401 });
          }
          if (!isJsonContentType(req)) {
            return Response.json({ error: "unsupported_content_type" }, { status: 415 });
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

          const args =
            body.args && typeof body.args === "object" && !Array.isArray(body.args)
              ? (body.args as Record<string, unknown>)
              : undefined;

          let projectId: string | null;
          let agentId: string;
          let scoped: boolean;
          if (bound) {
            if (
              (body.projectId !== undefined && body.projectId !== null && typeof body.projectId !== "string") ||
              (body.agentId !== undefined && typeof body.agentId !== "string")
            ) {
              return Response.json({ error: "invalid_mcp_identity" }, { status: 400 });
            }
            if (bound.scope !== "global") {
              if (typeof body.projectId === "string" && body.projectId !== "" && body.projectId !== bound.projectId) {
                return Response.json({ error: "mcp_scope_forbidden" }, { status: 403 });
              }
            }
            if (typeof body.agentId === "string" && body.agentId !== "" && body.agentId !== bound.agentId) {
              return Response.json({ error: "mcp_scope_forbidden" }, { status: 403 });
            }
            if (bound.scope === "global") {
              const bodyPid = typeof body.projectId === "string" && body.projectId.trim() ? body.projectId.trim() : null;
              const argPid = typeof args?.projectId === "string" && args.projectId.trim() ? args.projectId.trim() : null;
              projectId = bodyPid ?? argPid ?? bound.projectId ?? "";
            } else {
              projectId = bound.projectId;
            }
            agentId = bound.agentId;
            scoped = true;
          } else {
            if (
              (body.projectId !== undefined && body.projectId !== null && typeof body.projectId !== "string") ||
              typeof body.agentId !== "string"
            ) {
              return Response.json({ error: "invalid_mcp_identity" }, { status: 400 });
            }
            const bodyPid = typeof body.projectId === "string" ? body.projectId : null;
            const argPid = typeof args?.projectId === "string" ? args.projectId : "";
            projectId = bodyPid ?? argPid;
            agentId = body.agentId;
            scoped = false;
          }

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

        if (url.pathname === "/api/remote/telegram/callback" && req.method === "POST") {
          if (!isJsonContentType(req)) {
            return Response.json({ ok: false, error: "unsupported_content_type" }, { status: 415 });
          }
          let rawBody: Record<string, unknown>;
          try {
            const parsed = await req.json();
            if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
              return Response.json({ ok: false, error: "invalid_callback_body" }, { status: 400 });
            }
            rawBody = parsed as Record<string, unknown>;
          } catch {
            return Response.json({ ok: false, error: "invalid_callback_json" }, { status: 400 });
          }

          let decidedBy = typeof rawBody.decidedBy === "string" && rawBody.decidedBy.trim() ? rawBody.decidedBy.trim() : "telegram";
          let verification;
          if (typeof rawBody.callbackData === "string") {
            verification = this.telegramNotifier.verifyAndConsumeCallback({ callbackData: rawBody.callbackData });
          } else if (
            rawBody.callback_query &&
            typeof rawBody.callback_query === "object" &&
            !Array.isArray(rawBody.callback_query)
          ) {
            const cq = rawBody.callback_query as { data?: unknown; from?: { username?: unknown; id?: unknown } };
            if (typeof cq.from?.username === "string" && cq.from.username.trim()) {
              decidedBy = `telegram:${cq.from.username.trim()}`;
            } else if (typeof cq.from?.id === "number") {
              decidedBy = `telegram:${cq.from.id}`;
            }
            verification = this.telegramNotifier.verifyAndConsumeCallback({
              callbackData: typeof cq.data === "string" ? cq.data : "",
            });
          } else if (rawBody.payload && typeof rawBody.payload === "object" && !Array.isArray(rawBody.payload)) {
            const p = rawBody.payload as Record<string, unknown>;
            verification = this.telegramNotifier.verifyAndConsumeCallback({
              payload: {
                escalationId: typeof p.escalationId === "string" ? p.escalationId : "",
                decision: typeof p.decision === "string" ? p.decision : "",
                nonce: typeof p.nonce === "string" ? p.nonce : "",
                expiresAt: typeof p.expiresAt === "number" ? p.expiresAt : Number.NaN,
              },
              signature: typeof rawBody.signature === "string" ? rawBody.signature : "",
            });
          } else {
            verification = this.telegramNotifier.verifyAndConsumeCallback({
              escalationId: typeof rawBody.escalationId === "string" ? rawBody.escalationId : "",
              decision: typeof rawBody.decision === "string" ? rawBody.decision : "",
              nonce: typeof rawBody.nonce === "string" ? rawBody.nonce : "",
              expiresAt: typeof rawBody.expiresAt === "number" ? rawBody.expiresAt : Number.NaN,
              signature: typeof rawBody.signature === "string" ? rawBody.signature : "",
            });
          }

          if (!verification.ok) {
            return Response.json(
              { ok: false, error: verification.reason, detail: verification.detail },
              { status: 403 },
            );
          }

          try {
            const result = this.engine.executeCommand({
              commandId: newId("cmd"),
              type: "escalation.respond",
              escalationId: verification.escalationId,
              decision: verification.decision,
              decidedBy,
              channel: "telegram",
            });
            return Response.json({
              ok: true,
              escalationId: verification.escalationId,
              decision: verification.decision,
              result,
            });
          } catch (err) {
            return Response.json(
              { ok: false, error: this.scrubber.scrub(err instanceof Error ? err.message : String(err)) },
              { status: 400 },
            );
          }
        }

        if (url.pathname.startsWith("/api/")) {
          if (!this.isAuthenticated(req, peerIp)) {
            return Response.json({ ok: false, error: "unauthorized" }, { status: 401 });
          }
        }

        if (url.pathname === "/api/snapshot" && req.method === "GET") {
          const snapshot = this.engine.getGlobalSnapshot();
          const tasks = snapshot.projects.flatMap((project) => this.db.listTasks(project.id));
          return Response.json({ ...snapshot, tasks });
        }

        if (url.pathname === "/api/command" && req.method === "POST") {
          if (!isJsonContentType(req)) {
            return Response.json({ ok: false, error: "unsupported_content_type" }, { status: 415 });
          }
          try {
            const raw = await req.json();
            const cmd = RpcCommandSchema.parse(raw);
            const result = await this.engine.executeCommand(cmd);
            return Response.json({ ok: true, result });
          } catch (err) {
            return Response.json(
              { ok: false, error: this.scrubber.scrub(err instanceof Error ? err.message : String(err)) },
              { status: 400 },
            );
          }
        }

        if (url.pathname === "/api/provider-instances" && req.method === "GET") {
          return Response.json({
            instances: this.db
              .listProviderInstances()
              .map((inst) => sanitizeProviderInstanceForExposure(inst, this.scrubber)),
          });
        }

        if (url.pathname === "/api/mcp-servers" && req.method === "GET") {
          return Response.json({ servers: this.engine.getMcpServerRegistry().listServers() });
        }

        if (url.pathname === "/api/config" && req.method === "GET") {
          const exposed = redactHubConfigForExposure(this.runtimeCfg.config);
          return Response.json({
            config: {
              ...exposed,
              hub: {
                ...exposed.hub,
                port: boundPort,
              },
            },
          });
        }

        if (url.pathname === "/api/secrets" && req.method === "GET") {
          const keys = listSecretPresence(this.runtimeCfg.secretsPath, this.runtimeCfg.config).filter(
            (entry) => entry.key !== "BOT_FACTORY_TOKEN",
          );
          return Response.json({ keys });
        }

        if (url.pathname === "/api/secrets" && req.method === "POST") {
          if (!isJsonContentType(req)) {
            return Response.json({ ok: false, error: "unsupported_content_type" }, { status: 415 });
          }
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
            this.engine.reloadSecrets();
            return Response.json({ ok: true, key, present: true });
          } catch (err) {
            return Response.json(
              { ok: false, error: this.scrubber.scrub(err instanceof Error ? err.message : String(err)) },
              { status: 400 },
            );
          }
        }

        if (url.pathname === "/api/secrets/test" && req.method === "POST") {
          if (!isJsonContentType(req)) {
            return Response.json({ ok: false, detail: "unsupported_content_type" }, { status: 415 });
          }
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
          const key = safeDecodeParam(expectDefined(secretDeleteMatch[1]));
          if (key === null || !SECRET_KEY_RE.test(key) || key === "BOT_FACTORY_TOKEN") {
            return Response.json({ ok: false, error: "invalid_secret_key" }, { status: 400 });
          }
          const removed = deleteSecretFromEnvFile(this.runtimeCfg.secretsPath, key, this.runtimeCfg.secrets);
          this.scrubber.updateSecrets(this.runtimeCfg.secrets);
          this.engine.reloadSecrets();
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

        if (url.pathname === "/api/skills" && req.method === "GET") {
          const category = url.searchParams.get("category")?.trim() || undefined;
          const enabledOnlyRaw = url.searchParams.get("enabledOnly");
          const enabledOnly = enabledOnlyRaw === "1" || enabledOnlyRaw === "true";
          const query = url.searchParams.get("query")?.trim() || undefined;
          const registry = this.engine.getSkillRegistry();
          const skills = registry.listSkills({ category, enabledOnly, query });
          const eventsBySkill = Object.fromEntries(skills.map((s) => [s.id, registry.listEvents(s.id, 30)]));
          return Response.json({
            skills,
            eventsBySkill,
            caps: registry.getCaps(),
          });
        }

        if (url.pathname === "/api/skills/scan" && req.method === "POST") {
          if (!isJsonContentType(req)) {
            return Response.json({ ok: false, error: "unsupported_content_type" }, { status: 415 });
          }
          let body: { contentMd?: unknown; slug?: unknown };
          try {
            const raw = await req.json();
            if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
              return Response.json({ ok: false, error: "invalid_skill_scan_body" }, { status: 400 });
            }
            body = raw as { contentMd?: unknown; slug?: unknown };
          } catch {
            return Response.json({ ok: false, error: "invalid_skill_scan_json" }, { status: 400 });
          }
          if (typeof body.contentMd !== "string") {
            return Response.json({ ok: false, error: "missing_content_md" }, { status: 400 });
          }
          const slug = typeof body.slug === "string" && body.slug.trim() ? body.slug.trim() : undefined;
          const scan = this.engine.getSkillRegistry().scanContent(body.contentMd, slug);
          return Response.json({ ok: true, scan, ...scan });
        }

        if (url.pathname === "/api/skills/forge" && req.method === "POST") {
          if (!isJsonContentType(req)) {
            return Response.json({ ok: false, error: "unsupported_content_type" }, { status: 415 });
          }
          let body: { taskId?: unknown; slug?: unknown; autoPromote?: unknown; authorAgentId?: unknown };
          try {
            const raw = await req.json();
            if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
              return Response.json({ ok: false, error: "invalid_skill_forge_body" }, { status: 400 });
            }
            body = raw as { taskId?: unknown; slug?: unknown; autoPromote?: unknown; authorAgentId?: unknown };
          } catch {
            return Response.json({ ok: false, error: "invalid_skill_forge_json" }, { status: 400 });
          }
          const taskId = typeof body.taskId === "string" ? body.taskId.trim() : "";
          if (!taskId) {
            return Response.json({ ok: false, error: "missing_task_id" }, { status: 400 });
          }
          try {
            const result = this.engine.executeCommand({
              commandId: newId("cmd"),
              type: "skill.forge_from_task",
              taskId,
              ...(typeof body.slug === "string" && body.slug.trim() ? { slug: body.slug.trim() } : {}),
              ...(typeof body.autoPromote === "boolean" ? { autoPromote: body.autoPromote } : {}),
              ...(typeof body.authorAgentId === "string" && body.authorAgentId.trim()
                ? { authorAgentId: body.authorAgentId.trim() }
                : {}),
            });
            return Response.json({ ok: true, ...(result as Record<string, unknown>) });
          } catch (err) {
            return Response.json(
              { ok: false, error: this.scrubber.scrub(err instanceof Error ? err.message : String(err)) },
              { status: 400 },
            );
          }
        }

        if (url.pathname === "/api/profiles" && req.method === "GET") {
          const botMemory = this.engine.getBotMemoryService();
          const profiles = this.db.listBotProfiles().map((p) => ({
            ...p,
            memoryFilePath: botMemory.getMemoryPath(p.id),
          }));
          return Response.json({ ok: true, profiles });
        }

        const profileMemoryMatch = /^\/api\/profiles\/([^/]+)\/memory$/.exec(url.pathname);
        if (profileMemoryMatch && req.method === "GET") {
          const profileId = safeDecodeParam(expectDefined(profileMemoryMatch[1]));
          if (!profileId) return Response.json({ ok: false, error: "bad_request" }, { status: 400 });
          const profile = this.db.getBotProfile(profileId);
          if (!profile) {
            return Response.json({ ok: false, error: "bot_profile_not_found" }, { status: 404 });
          }
          const botMemory = this.engine.getBotMemoryService();
          const path = botMemory.getMemoryPath(profileId);
          const content = botMemory.readMemoryMd(profileId);
          const facts = this.db.listLiveMemoryFacts(`bot:${profileId}`, { limit: 100 }).map((f) => ({
            ...f,
            factText: this.scrubber.scrub(f.factText),
          }));
          return Response.json({ ok: true, profileId, path, content, facts });
        }

        const profileMetricsMatch = /^\/api\/profiles\/([^/]+)\/metrics$/.exec(url.pathname);
        if (profileMetricsMatch && req.method === "GET") {
          const profileId = safeDecodeParam(expectDefined(profileMetricsMatch[1]));
          if (!profileId) return Response.json({ ok: false, error: "bad_request" }, { status: 400 });
          const profile = this.db.getBotProfile(profileId);
          if (!profile) {
            return Response.json({ ok: false, error: "bot_profile_not_found" }, { status: 404 });
          }
          const sinceRaw = url.searchParams.get("sinceTs");
          const sinceNum = sinceRaw !== null ? Number(sinceRaw) : Number.NaN;
          const sinceTs = Number.isFinite(sinceNum) && sinceNum >= 0 ? Math.trunc(sinceNum) : undefined;
          const metrics = this.engine.getTraceService().getProfileMetrics(profileId, sinceTs);
          return Response.json({ ok: true, profileId, metrics });
        }

        const profileEvolutionMatch = /^\/api\/profiles\/([^/]+)\/evolution$/.exec(url.pathname);
        if (profileEvolutionMatch && req.method === "GET") {
          const profileId = safeDecodeParam(expectDefined(profileEvolutionMatch[1]));
          if (!profileId) return Response.json({ ok: false, error: "bad_request" }, { status: 400 });
          const profile = this.db.getBotProfile(profileId);
          if (!profile) {
            return Response.json({ ok: false, error: "bot_profile_not_found" }, { status: 404 });
          }
          const rawLimit = Number(url.searchParams.get("limit") ?? 50);
          const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(200, Math.trunc(rawLimit))) : 50;
          const evolutions = this.db.listBotEvolutions(profileId, limit);
          const feedback = this.db.listBotFeedback(profileId, limit);
          return Response.json({ ok: true, profileId, evolutions, feedback });
        }

        if (url.pathname === "/api/crews" && req.method === "GET") {
          const projectId = url.searchParams.get("projectId")?.trim() || undefined;
          if (projectId && !this.db.getProject(projectId)) {
            return Response.json({ ok: false, error: "project_not_found" }, { status: 404 });
          }
          const crews = this.db.listCrews(projectId);
          return Response.json({ ok: true, crews });
        }

        const projectEngagementsMatch = /^\/api\/projects\/([^/]+)\/engagements$/.exec(url.pathname);
        if (projectEngagementsMatch && req.method === "GET") {
          const projectId = safeDecodeParam(expectDefined(projectEngagementsMatch[1]));
          if (!projectId) return Response.json({ ok: false, error: "bad_request" }, { status: 400 });
          if (!this.db.getProject(projectId)) {
            return Response.json({ ok: false, error: "project_not_found" }, { status: 404 });
          }
          const engagements = this.db.listProjectEngagements(projectId);
          return Response.json({ ok: true, projectId, engagements });
        }

        const teamChatMatch = /^\/api\/projects\/([^/]+)\/engagements\/([^/]+)\/chat$/.exec(url.pathname);
        if (teamChatMatch && req.method === "GET") {
          const projectId = safeDecodeParam(expectDefined(teamChatMatch[1]));
          const engagementId = safeDecodeParam(expectDefined(teamChatMatch[2]));
          if (!projectId || !engagementId) return Response.json({ ok: false, error: "bad_request" }, { status: 400 });
          const engagement = this.db.getProjectEngagement(engagementId);
          if (!engagement || engagement.projectId !== projectId) {
            return Response.json({ ok: false, error: "engagement_not_found" }, { status: 404 });
          }
          const rawLimit = Number(url.searchParams.get("limit") ?? 100);
          const messages = this.db.listTeamChatMessages(projectId, engagementId, Number.isFinite(rawLimit) ? rawLimit : 100);
          return Response.json({ ok: true, projectId, engagementId, messages });
        }

        const mergeQueueMatch = /^\/api\/projects\/([^/]+)\/merge-queue$/.exec(url.pathname);
        if (mergeQueueMatch && req.method === "GET") {
          const projectId = safeDecodeParam(expectDefined(mergeQueueMatch[1]));
          if (!projectId) return Response.json({ ok: false, error: "bad_request" }, { status: 400 });
          if (!this.db.getProject(projectId)) {
            return Response.json({ ok: false, error: "project_not_found" }, { status: 404 });
          }
          return Response.json({ ok: true, projectId, entries: this.engine.getMergeQueue(projectId) });
        }

        const projectAuditsMatch = /^\/api\/projects\/([^/]+)\/audits$/.exec(url.pathname);
        if (projectAuditsMatch && req.method === "GET") {
          const projectId = safeDecodeParam(expectDefined(projectAuditsMatch[1]));
          if (!projectId) return Response.json({ ok: false, error: "bad_request" }, { status: 400 });
          if (!this.db.getProject(projectId)) {
            return Response.json({ ok: false, error: "project_not_found" }, { status: 404 });
          }
          const audits = this.db.listCrossTeamAudits(projectId);
          return Response.json({ ok: true, projectId, audits });
        }

        if (url.pathname === "/api/traces" && req.method === "GET") {
          const projectId = url.searchParams.get("projectId")?.trim() || undefined;
          const profileId = url.searchParams.get("profileId")?.trim() || undefined;
          const rawLimit = Number(url.searchParams.get("limit") ?? 50);
          const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(200, Math.trunc(rawLimit))) : 50;
          const traces = this.engine.getTraceService().listTraces({ projectId, profileId, limit });
          return Response.json({ ok: true, traces });
        }

        const traceSpansMatch = /^\/api\/traces\/([^/]+)$/.exec(url.pathname);
        if (traceSpansMatch && req.method === "GET") {
          const traceId = safeDecodeParam(expectDefined(traceSpansMatch[1]));
          if (!traceId) return Response.json({ ok: false, error: "bad_request" }, { status: 400 });
          const spans = this.engine.getTraceService().getTraceSpans(traceId);
          return Response.json({ ok: true, traceId, spans });
        }

        const artifactMatch = /^\/api\/projects\/([^/]+)\/artifact$/.exec(url.pathname);
        if (artifactMatch && req.method === "GET") {
          const projectId = safeDecodeParam(expectDefined(artifactMatch[1]));
          if (projectId === null) return new Response("Bad Request", { status: 400 });
          const relPath = url.searchParams.get("path") ?? "";
          const project = this.db.getProject(projectId);
          if (!project || !relPath) return new Response("Not found", { status: 404 });
          try {
            const abs = resolveSafeProjectFile(project.rootPath, relPath);
            if (!existsSync(abs) || !statSync(abs).isFile()) return new Response("Not found", { status: 404 });
            const ext = extname(abs).toLowerCase();
            return new Response(Bun.file(abs), {
              headers: {
                "content-type": CONTENT_TYPES[ext] ?? "application/octet-stream",
                "cache-control": "no-cache",
                "content-security-policy":
                  "sandbox; default-src 'none'; img-src 'self' data: blob:; style-src 'unsafe-inline'",
                "x-content-type-options": "nosniff",
              },
            });
          } catch {
            return new Response("Forbidden", { status: 403 });
          }
        }

        if (artifactMatch && req.method === "PUT") {
          if (!isJsonContentType(req)) {
            return Response.json({ ok: false, error: "unsupported_content_type" }, { status: 415 });
          }
          const projectId = safeDecodeParam(expectDefined(artifactMatch[1]));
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
            await writeArtifactAtomically(abs, payloadBuf);
            const st = statSync(abs);
            const relativePath = relative(resolve(project.rootPath), abs).replace(/\\/g, "/");
            const updatedAt = Math.floor(st.mtimeMs) || Date.now();
            this.core.emitDirectEvent(`project:${project.id}:previews`, "artifact.updated", {
              projectId: project.id,
              relativePath,
              updatedAt,
            });
            return Response.json({
              ok: true,
              relativePath,
              sizeBytes: st.size,
              updatedAt,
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
          const projectId = safeDecodeParam(expectDefined(filesMatch[1]));
          if (projectId === null) return new Response("Bad Request", { status: 400 });
          const project = this.db.getProject(projectId);
          if (!project) return new Response("Not found", { status: 404 });
          const codeRoot = this.resolveProjectCodeRoot(project, url.searchParams.get("agentId"));
          return Response.json({ files: listSafeRepoFiles(codeRoot) });
        }

        const fileMatch = /^\/api\/projects\/([^/]+)\/file$/.exec(url.pathname);
        if (fileMatch && req.method === "GET") {
          const projectId = safeDecodeParam(expectDefined(fileMatch[1]));
          if (projectId === null) return new Response("Bad Request", { status: 400 });
          const project = this.db.getProject(projectId);
          const relPath = url.searchParams.get("path") ?? "";
          if (!project || !relPath) return new Response("Not found", { status: 404 });
          const codeRoot = this.resolveProjectCodeRoot(project, url.searchParams.get("agentId"));
          try {
            const result = readSafeRepoFile(codeRoot, relPath, (text) => this.scrubber.scrub(text));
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
          const projectId = safeDecodeParam(expectDefined(diffMatch[1]));
          if (projectId === null) return new Response("Bad Request", { status: 400 });
          const project = this.db.getProject(projectId);
          if (!project) return new Response("Not found", { status: 404 });
          const codeRoot = this.resolveProjectCodeRoot(project, url.searchParams.get("agentId"));
          return Response.json(await computeWorkspaceGitDiff(codeRoot, (text) => this.scrubber.scrub(text)));
        }

        const previewStatusMatch = /^\/api\/projects\/([^/]+)\/preview\/status$/.exec(url.pathname);
        if (previewStatusMatch && req.method === "GET") {
          const projectId = safeDecodeParam(expectDefined(previewStatusMatch[1]));
          if (!projectId) return Response.json({ ok: false, error: "bad_request" }, { status: 400 });
          if (!this.db.getProject(projectId)) {
            return Response.json({ ok: false, error: "project_not_found" }, { status: 404 });
          }
          const previewSvc = this.engine.getPreviewService();
          return Response.json({ ok: true, status: previewSvc.getStatus(projectId) });
        }

        const previewLogsMatch = /^\/api\/projects\/([^/]+)\/preview\/logs$/.exec(url.pathname);
        if (previewLogsMatch && req.method === "GET") {
          const projectId = safeDecodeParam(expectDefined(previewLogsMatch[1]));
          if (!projectId) return Response.json({ ok: false, error: "bad_request" }, { status: 400 });
          if (!this.db.getProject(projectId)) {
            return Response.json({ ok: false, error: "project_not_found" }, { status: 404 });
          }
          const cursorRaw = Number(url.searchParams.get("cursor") ?? 0);
          const cursor = Number.isFinite(cursorRaw) ? Math.max(0, Math.trunc(cursorRaw)) : 0;
          const logs = this.engine.getPreviewService().getLogsSince(projectId, cursor);
          return Response.json({
            ok: true,
            cursor: logs.cursor,
            nextCursor: logs.cursor,
            logs: logs.lines.map((l) => `[${l.stream}] ${l.line}`),
            entries: logs.lines,
          });
        }

        const previewInspectMatch = /^\/api\/projects\/([^/]+)\/preview\/inspect$/.exec(url.pathname);
        if (previewInspectMatch && req.method === "POST") {
          if (!isJsonContentType(req)) {
            return Response.json({ ok: false, error: "unsupported_content_type" }, { status: 415 });
          }
          const projectId = safeDecodeParam(expectDefined(previewInspectMatch[1]));
          if (!projectId) return Response.json({ ok: false, error: "bad_request" }, { status: 400 });
          if (!this.db.getProject(projectId)) {
            return Response.json({ ok: false, error: "project_not_found" }, { status: 404 });
          }
          let body: {
            url?: unknown;
            x?: unknown;
            y?: unknown;
            viewport?: unknown;
            selector?: unknown;
          };
          try {
            const raw = await req.json();
            if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
              return Response.json({ ok: false, error: "invalid_inspect_body" }, { status: 400 });
            }
            body = raw as typeof body;
          } catch {
            return Response.json({ ok: false, error: "invalid_inspect_json" }, { status: 400 });
          }
          const x = typeof body.x === "number" && Number.isFinite(body.x) ? body.x : 0;
          const y = typeof body.y === "number" && Number.isFinite(body.y) ? body.y : 0;
          const viewport =
            body.viewport &&
            typeof body.viewport === "object" &&
            !Array.isArray(body.viewport) &&
            typeof (body.viewport as { width?: unknown }).width === "number" &&
            typeof (body.viewport as { height?: unknown }).height === "number"
              ? {
                  width: Number((body.viewport as { width: number }).width),
                  height: Number((body.viewport as { height: number }).height),
                }
              : undefined;
          try {
            const edit = await this.engine.getPreviewService().inspectAt(projectId, {
              url: typeof body.url === "string" ? body.url : undefined,
              x,
              y,
              viewport,
              selector: typeof body.selector === "string" ? body.selector : undefined,
            });
            return Response.json({ ok: true, edit });
          } catch (err) {
            return Response.json(
              { ok: false, error: this.scrubber.scrub(err instanceof Error ? err.message : String(err)) },
              { status: 400 },
            );
          }
        }

        const previewVisualQaMatch = /^\/api\/projects\/([^/]+)\/preview\/visual-qa$/.exec(url.pathname);
        if (previewVisualQaMatch && req.method === "POST") {
          if (!isJsonContentType(req)) {
            return Response.json({ ok: false, error: "unsupported_content_type" }, { status: 415 });
          }
          const projectId = safeDecodeParam(expectDefined(previewVisualQaMatch[1]));
          if (!projectId) return Response.json({ ok: false, error: "bad_request" }, { status: 400 });
          if (!this.db.getProject(projectId)) {
            return Response.json({ ok: false, error: "project_not_found" }, { status: 404 });
          }
          let body: { taskId?: unknown; url?: unknown; route?: unknown; viewports?: unknown; label?: unknown };
          try {
            const raw = await req.json();
            if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
              return Response.json({ ok: false, error: "invalid_visual_qa_body" }, { status: 400 });
            }
            body = raw as typeof body;
          } catch {
            return Response.json({ ok: false, error: "invalid_visual_qa_json" }, { status: 400 });
          }
          const viewports = Array.isArray(body.viewports)
            ? body.viewports.filter((v): v is "desktop" | "mobile" => v === "desktop" || v === "mobile")
            : undefined;
          try {
            const evidence = await this.engine.getPreviewService().runVisualQa(projectId, {
              taskId: typeof body.taskId === "string" ? body.taskId : undefined,
              url: typeof body.url === "string" ? body.url : undefined,
              route: typeof body.route === "string" ? body.route : undefined,
              viewports: viewports && viewports.length > 0 ? viewports : undefined,
              label: typeof body.label === "string" ? body.label : undefined,
            });
            return Response.json({ ok: true, report: evidence.report, images: evidence.images });
          } catch (err) {
            return Response.json(
              { ok: false, error: this.scrubber.scrub(err instanceof Error ? err.message : String(err)) },
              { status: 400 },
            );
          }
        }

        const previewWhatIfApplyMatch = /^\/api\/projects\/([^/]+)\/preview\/whatif-apply$/.exec(url.pathname);
        if (previewWhatIfApplyMatch && req.method === "POST") {
          if (!isJsonContentType(req)) {
            return Response.json({ ok: false, error: "unsupported_content_type" }, { status: 415 });
          }
          const projectId = safeDecodeParam(expectDefined(previewWhatIfApplyMatch[1]));
          if (!projectId) return Response.json({ ok: false, error: "bad_request" }, { status: 400 });
          if (!this.db.getProject(projectId)) {
            return Response.json({ ok: false, error: "project_not_found" }, { status: 404 });
          }
          let body: { edit?: unknown; instruction?: unknown; agentId?: unknown };
          try {
            const raw = await req.json();
            if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
              return Response.json({ ok: false, error: "invalid_whatif_body" }, { status: 400 });
            }
            body = raw as typeof body;
          } catch {
            return Response.json({ ok: false, error: "invalid_whatif_json" }, { status: 400 });
          }
          const parsedEdit = ElementGroundedEditSchema.safeParse(body.edit);
          if (!parsedEdit.success) {
            return Response.json(
              { ok: false, error: this.scrubber.scrub(parsedEdit.error.message) },
              { status: 400 },
            );
          }
          try {
            const result = await this.engine.getPreviewService().applyWhatIfEdit({
              projectId,
              edit: parsedEdit.data,
              instruction: typeof body.instruction === "string" ? body.instruction : undefined,
              agentId: typeof body.agentId === "string" ? body.agentId : undefined,
            });
            return Response.json({ ok: true, ...result });
          } catch (err) {
            return Response.json(
              { ok: false, error: this.scrubber.scrub(err instanceof Error ? err.message : String(err)) },
              { status: 400 },
            );
          }
        }

        const previewProxyMatch = /^\/api\/projects\/([^/]+)\/preview\/proxy(\/.*)?$/.exec(url.pathname);
        if (previewProxyMatch) {
          const projectId = safeDecodeParam(expectDefined(previewProxyMatch[1]));
          if (!projectId) return Response.json({ ok: false, error: "bad_request" }, { status: 400 });
          if (!this.db.getProject(projectId)) {
            return Response.json({ ok: false, error: "project_not_found" }, { status: 404 });
          }
          const target = this.engine.getPreviewService().getRegisteredTarget(projectId);
          if (!target) {
            return Response.json({ ok: false, error: "preview_not_active" }, { status: 409 });
          }
          const subPath = previewProxyMatch[2] || "/";
          const upstreamUrl = validateLoopbackUrl(`${target.baseUrl}${subPath}${url.search}`).toString();
          const forwardHeaders = new Headers();
          for (const [k, v] of req.headers.entries()) {
            const lower = k.toLowerCase();
            if (
              lower === "host" ||
              lower === "cookie" ||
              lower === "x-bf-token" ||
              lower === "authorization" ||
              lower === "connection" ||
              lower === "content-length"
            ) {
              continue;
            }
            forwardHeaders.set(k, v);
          }
          try {
            const hasBody = req.method !== "GET" && req.method !== "HEAD";
            const upstreamRes = await fetch(upstreamUrl, {
              method: req.method,
              headers: forwardHeaders,
              body: hasBody ? await req.arrayBuffer() : undefined,
              redirect: "manual",
              signal: AbortSignal.timeout(15_000),
            });
            const resHeaders = new Headers();
            for (const [k, v] of upstreamRes.headers.entries()) {
              const lower = k.toLowerCase();
              if (
                lower === "x-frame-options" ||
                lower === "content-encoding" ||
                lower === "content-length" ||
                lower === "transfer-encoding"
              ) {
                continue;
              }
              if (lower === "content-security-policy" || lower === "content-security-policy-report-only") {
                const stripped = stripFrameAncestorsFromCsp(v);
                if (stripped) resHeaders.set(k, stripped);
                continue;
              }
              resHeaders.set(k, v);
            }
            return new Response(upstreamRes.body, {
              status: upstreamRes.status,
              statusText: upstreamRes.statusText,
              headers: resHeaders,
            });
          } catch (err) {
            return Response.json(
              { ok: false, error: this.scrubber.scrub(err instanceof Error ? err.message : String(err)) },
              { status: 502 },
            );
          }
        }

        if (url.pathname === "/manifest.webmanifest" && req.method === "GET") {
          return this.serveWebManifest();
        }

        if (url.pathname.startsWith("/api/")) {
          return Response.json({ ok: false, error: "not_found" }, { status: 404 });
        }

        return this.serveStaticUi(url.pathname);
      },
      websocket: {
        maxPayloadLength: MAX_WS_PAYLOAD_BYTES,
        open: (ws) => {
          if (ws.data.mode === "preview" && ws.data.previewProjectId) {
            const projectId = ws.data.previewProjectId;
            const previewSvc = this.engine.getPreviewService();
            const unsub = previewSvc.cdpBridge.subscribeFrames(projectId, (frame) => {
              try {
                ws.send(JSON.stringify({ kind: "frame", type: "frame", frameId: frame.sessionId, ...frame }));
              } catch {
                // Ignore broken preview socket
              }
            });
            this.previewWsSubscriptions.set(ws, unsub);
            const activeUrl = previewSvc.devServerManager.getActiveUrl(projectId);
            if (activeUrl) {
              void previewSvc.cdpBridge.startScreencast(projectId, activeUrl).catch(() => {});
            }
          }
        },
        message: (ws, raw) => {
          if (ws.data.mode === "preview" && ws.data.previewProjectId) {
            void this.handlePreviewWsMessage(ws, ws.data.previewProjectId, String(raw));
            return;
          }
          this.handleWsMessage(ws, String(raw));
        },
        close: (ws) => {
          if (ws.data.mode === "preview") {
            const unsub = this.previewWsSubscriptions.get(ws);
            this.previewWsSubscriptions.delete(ws);
            unsub?.();
          }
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
    if (!/^[A-Za-z0-9._-]+\.md$/.test(spec.file) || spec.file.includes("..")) {
      throw new Error(`unsafe_l1_filename:${spec.file}`);
    }
    const checked = isPathStrictlyWithinRoot(baseDir, spec.file);
    if (!checked.ok) {
      throw new Error(`l1_path_traversal_blocked:${spec.file}`);
    }
    const filePath = checked.absTarget;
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

      const blockedReason = isDisallowedOutboundUrl(probeUrl, this.server?.port);
      if (blockedReason) {
        return { ok: false, detail: `Blocked outbound URL (${blockedReason})` };
      }

      const res = await fetch(probeUrl, {
        method: "GET",
        headers,
        redirect: "error",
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
    const spawnCmd = buildSafeSpawnCommand(resolvedPath, ["--version"]);

    try {
      const spawnOpts: Record<string, unknown> = {
        env: buildSafeProbeEnv(),
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        ...processGroupSpawnOptions(),
      };
      if (spawnCmd.windowsVerbatimArguments) {
        spawnOpts.windowsVerbatimArguments = true;
      }
      const proc = Bun.spawn(spawnCmd.argv, spawnOpts as Parameters<typeof Bun.spawn>[1]);
      attachManagedProcess(proc, `probe:${basename(resolvedPath)}`, {
        exeHint: basename(spawnCmd.argv[0] ?? resolvedPath),
      });
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        killProcessTreeSync(proc);
      }, 3_000);

      const [stdoutText, stderrText, exitCode] = await Promise.all([
        proc.stdout && typeof proc.stdout !== "number" ? new Response(proc.stdout).text() : Promise.resolve(""),
        proc.stderr && typeof proc.stderr !== "number" ? new Response(proc.stderr).text() : Promise.resolve(""),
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

  private serveWebManifest(): Response {
    const distManifest = resolve(this.webDistDir, "manifest.webmanifest");
    const publicManifest = resolve(this.webPublicDir, "manifest.webmanifest");
    const target = existsSync(distManifest) && statSync(distManifest).isFile()
      ? distManifest
      : existsSync(publicManifest) && statSync(publicManifest).isFile()
        ? publicManifest
        : null;
    if (target) {
      return new Response(Bun.file(target), {
        headers: {
          "content-type": "application/manifest+json; charset=utf-8",
          "cache-control": "no-cache",
          ...STATIC_SECURITY_HEADERS,
        },
      });
    }
    return new Response(FALLBACK_WEB_MANIFEST, {
      headers: {
        "content-type": "application/manifest+json; charset=utf-8",
        "cache-control": "no-cache",
        ...STATIC_SECURITY_HEADERS,
      },
    });
  }

  private serveStaticUi(pathname: string): Response {
    const decoded = safeDecodeParam(pathname);
    if (decoded === null) {
      return new Response("Bad Request", { status: 400, headers: STATIC_SECURITY_HEADERS });
    }

    const candidateRel = decoded === "/" ? "index.html" : decoded.replace(/^\/+/, "") || "index.html";
    // Reject cross-drive Windows paths, UNC prefixes, NUL bytes, and NTFS ADS cross-platform (including Linux CI)
    if (
      /^[A-Za-z]:/.test(candidateRel) ||
      candidateRel.startsWith("\\\\") ||
      candidateRel.includes("\0") ||
      candidateRel.includes(":")
    ) {
      return new Response("Forbidden", { status: 403, headers: STATIC_SECURITY_HEADERS });
    }

    if (!existsSync(this.webDistDir)) {
      return new Response(
        "Bot-Factory Daemon is running. Build web UI (`bun run build:web`) or run Vite dev server (`bun run dev:web`).",
        {
          status: 200,
          headers: { "content-type": "text/plain; charset=utf-8", ...STATIC_SECURITY_HEADERS },
        },
      );
    }

    const check = isPathStrictlyWithinRoot(this.webDistDir, candidateRel);
    if (!check.ok) {
      return new Response("Forbidden", { status: 403, headers: STATIC_SECURITY_HEADERS });
    }

    let abs = check.absTarget;
    if (!existsSync(abs) || !statSync(abs).isFile()) {
      abs = resolve(this.webDistDir, "index.html");
    }
    const ext = extname(abs).toLowerCase();
    return new Response(Bun.file(abs), {
      headers: {
        "content-type": CONTENT_TYPES[ext] ?? "application/octet-stream",
        ...STATIC_SECURITY_HEADERS,
      },
    });
  }

  private async handlePreviewWsMessage(
    ws: ServerWebSocket<WsClientData>,
    projectId: string,
    raw: string,
  ): Promise<void> {
    let msg: Record<string, unknown>;
    try {
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
      msg = parsed as Record<string, unknown>;
    } catch {
      return;
    }

    const previewSvc = this.engine.getPreviewService();
    const kind = typeof msg.kind === "string" ? msg.kind : typeof msg.type === "string" ? msg.type : "";

    const sendJson = (payload: Record<string, unknown>) => {
      try {
        ws.send(JSON.stringify(payload));
      } catch {
        // Ignore broken preview socket
      }
    };

    try {
      if (kind === "ping") {
        if (typeof msg.ts === "number" && Number.isFinite(msg.ts)) {
          sendJson({ kind: "pong", type: "pong", ts: msg.ts });
        }
        return;
      }

      if (kind === "ack") {
        const rawSid = msg.sessionId ?? msg.frameId;
        const sessionId = typeof rawSid === "number" && Number.isFinite(rawSid) ? rawSid : 0;
        if (sessionId > 0) {
          await previewSvc.cdpBridge.ackFrame(projectId, sessionId);
        }
        return;
      }

      if (kind === "start") {
        const rawUrl =
          typeof msg.url === "string" && msg.url.trim()
            ? msg.url
            : previewSvc.devServerManager.getActiveUrl(projectId);
        if (!rawUrl) {
          sendJson({ kind: "error", type: "error", error: "preview_not_active" });
          return;
        }
        const vp = this.resolvePreviewViewport(msg.viewport ?? msg);
        const started = await previewSvc.cdpBridge.startScreencast(projectId, rawUrl, vp);
        sendJson({ kind: "started", type: "started", ...started });
        return;
      }

      if (kind === "viewport") {
        const vp = this.resolvePreviewViewport(msg.viewport ?? msg);
        const rawUrl =
          typeof msg.url === "string" && msg.url.trim()
            ? msg.url
            : previewSvc.devServerManager.getActiveUrl(projectId);
        if (rawUrl) {
          await previewSvc.cdpBridge.startScreencast(projectId, rawUrl, vp);
        } else {
          await previewSvc.cdpBridge.setViewport(projectId, vp);
        }
        sendJson({ kind: "viewport.updated", type: "viewport.updated", viewport: vp });
        return;
      }

      if (kind === "input") {
        const ev = msg.event;
        if (!ev || typeof ev !== "object" || Array.isArray(ev)) return;
        await previewSvc.cdpBridge.dispatchInput(projectId, ev as StreamInputEvent);
        return;
      }

      if (kind === "mouse") {
        const action = typeof msg.action === "string" ? msg.action : "move";
        const x = typeof msg.x === "number" && Number.isFinite(msg.x) ? msg.x : 0;
        const y = typeof msg.y === "number" && Number.isFinite(msg.y) ? msg.y : 0;
        const button =
          msg.button === "right" || msg.button === "middle" || msg.button === "none" ? msg.button : "left";
        if (action === "click") {
          await previewSvc.cdpBridge.dispatchInput(projectId, { type: "mousePressed", x, y, button, clickCount: 1 });
          await previewSvc.cdpBridge.dispatchInput(projectId, { type: "mouseReleased", x, y, button, clickCount: 1 });
        } else if (action === "down") {
          await previewSvc.cdpBridge.dispatchInput(projectId, { type: "mousePressed", x, y, button, clickCount: 1 });
        } else if (action === "up") {
          await previewSvc.cdpBridge.dispatchInput(projectId, { type: "mouseReleased", x, y, button, clickCount: 1 });
        } else {
          await previewSvc.cdpBridge.dispatchInput(projectId, { type: "mouseMove", x, y, button: "none" });
        }
        return;
      }

      if (kind === "wheel") {
        const x = typeof msg.x === "number" && Number.isFinite(msg.x) ? msg.x : 0;
        const y = typeof msg.y === "number" && Number.isFinite(msg.y) ? msg.y : 0;
        const deltaX = typeof msg.deltaX === "number" && Number.isFinite(msg.deltaX) ? msg.deltaX : 0;
        const deltaY = typeof msg.deltaY === "number" && Number.isFinite(msg.deltaY) ? msg.deltaY : 0;
        await previewSvc.cdpBridge.dispatchInput(projectId, { type: "mouseWheel", x, y, deltaX, deltaY });
        return;
      }

      if (kind === "key") {
        const action = msg.action === "up" ? "keyUp" : msg.action === "char" ? "char" : "keyDown";
        await previewSvc.cdpBridge.dispatchInput(projectId, {
          type: action,
          key: typeof msg.key === "string" ? msg.key : undefined,
          code: typeof msg.code === "string" ? msg.code : undefined,
          text: typeof msg.text === "string" ? msg.text : undefined,
        });
        return;
      }

      if (kind === "whatif") {
        const selector = typeof msg.selector === "string" ? msg.selector.trim() : "";
        const rawOverrides =
          msg.overrides && typeof msg.overrides === "object" && !Array.isArray(msg.overrides)
            ? (msg.overrides as Record<string, unknown>)
            : {};
        if (!selector) return;
        const overrides: Record<string, string> = {};
        for (const [k, v] of Object.entries(rawOverrides)) {
          if (typeof v === "string") overrides[k] = v;
        }
        const res = await previewSvc.applyLiveWhatIf(projectId, { selector, overrides });
        sendJson({ kind: "whatif.ack", type: "whatif_ack", ...res });
        return;
      }

      if (kind === "whatif.clear") {
        const selector = typeof msg.selector === "string" ? msg.selector : undefined;
        await previewSvc.clearLiveWhatIf(projectId, selector);
        sendJson({ kind: "whatif.cleared", type: "whatif.cleared", selector: selector ?? null });
        return;
      }

      if (kind === "inspect") {
        const x = typeof msg.x === "number" && Number.isFinite(msg.x) ? msg.x : 0;
        const y = typeof msg.y === "number" && Number.isFinite(msg.y) ? msg.y : 0;
        const vp = msg.viewport ? this.resolvePreviewViewport(msg.viewport) : undefined;
        const edit = await previewSvc.inspectAt(projectId, {
          url: typeof msg.url === "string" ? msg.url : undefined,
          x,
          y,
          viewport: vp,
          selector: typeof msg.selector === "string" ? msg.selector : undefined,
        });
        sendJson({ kind: "inspect.result", type: "inspect_result", edit });
      }
    } catch (err) {
      sendJson({
        kind: "error",
        type: "error",
        error: this.scrubber.scrub(err instanceof Error ? err.message : String(err)),
      });
    }
  }

  private resolvePreviewViewport(raw: unknown): { width: number; height: number } {
    if (raw === "mobile") return { ...MOBILE_VIEWPORT };
    if (raw === "desktop") return { ...DESKTOP_VIEWPORT };
    if (raw && typeof raw === "object" && !Array.isArray(raw)) {
      const obj = raw as { width?: unknown; height?: unknown };
      const w = typeof obj.width === "number" && Number.isFinite(obj.width) ? Math.max(200, Math.min(2560, Math.trunc(obj.width))) : DESKTOP_VIEWPORT.width;
      const h = typeof obj.height === "number" && Number.isFinite(obj.height) ? Math.max(200, Math.min(2560, Math.trunc(obj.height))) : DESKTOP_VIEWPORT.height;
      return { width: w, height: h };
    }
    return { ...DESKTOP_VIEWPORT };
  }

  private handleWsMessage(ws: ServerWebSocket<WsClientData>, raw: string): void {
    let msg: WsClientMessage;
    try {
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return;
      msg = parsed as WsClientMessage;
    } catch {
      return;
    }

    if (msg.kind === "ping") {
      this.flushCoalescedStatusUpdate();
      if (typeof msg.ts === "number" && Number.isFinite(msg.ts)) {
        this.send(ws, { kind: "pong", ts: msg.ts });
      }
      return;
    }

    if (msg.kind === "subscribe") {
      if (!isValidSubscriptionTopic(msg.topic)) return;
      if (!ws.data.topics.has(msg.topic) && ws.data.topics.size >= MAX_TOPICS_PER_SOCKET) {
        return;
      }
      let set = this.topicSubscribers.get(msg.topic);
      if (!set) {
        set = new Set();
        this.topicSubscribers.set(msg.topic, set);
      }
      set.add(ws);
      ws.data.topics.add(msg.topic);

      try {
        const snapshot = this.buildTopicSnapshot(msg.topic);
        this.send(ws, { kind: "snapshot", topic: msg.topic, data: snapshot, seq: 0 });
      } catch {
        this.send(ws, { kind: "snapshot", topic: msg.topic, data: null, seq: 0 });
      }
      return;
    }

    if (msg.kind === "unsubscribe") {
      if (!isValidSubscriptionTopic(msg.topic)) return;
      ws.data.topics.delete(msg.topic);
      const set = this.topicSubscribers.get(msg.topic);
      set?.delete(ws);
      if (set && set.size === 0) this.topicSubscribers.delete(msg.topic);
      return;
    }

    if (msg.kind === "command") {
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
        const maybePromise = this.engine.executeCommand(parsed.data);
        if (
          maybePromise &&
          typeof maybePromise === "object" &&
          "then" in maybePromise &&
          typeof (maybePromise as Promise<unknown>).then === "function"
        ) {
          void (maybePromise as Promise<unknown>)
            .then((result) => {
              this.send(ws, { kind: "ack", commandId: parsed.data.commandId, ok: true, result });
            })
            .catch((err) => {
              this.send(ws, {
                kind: "ack",
                commandId: parsed.data.commandId,
                ok: false,
                error: this.scrubber.scrub(err instanceof Error ? err.message : String(err)),
              });
            });
        } else {
          this.send(ws, { kind: "ack", commandId: parsed.data.commandId, ok: true, result: maybePromise });
        }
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
    if (boardMatch) return this.engine.getProjectBoardSnapshot(expectDefined(boardMatch[1]));
    const previewMatch = /^project:([^:]+):previews$/.exec(topic);
    if (previewMatch) return this.engine.getProjectPreviewsSnapshot(expectDefined(previewMatch[1]));
    const debatesMatch = /^project:([^:]+):debates$/.exec(topic);
    if (debatesMatch) return this.engine.getProjectDebatesSnapshot(expectDefined(debatesMatch[1]));
    const teamChatMatch = /^team:([^:]+):chat$/.exec(topic);
    if (teamChatMatch) return this.engine.getTeamChatSnapshot(expectDefined(teamChatMatch[1]));
    const botMatch = /^bot:([^:]+):timeline$/.exec(topic);
    if (botMatch) return this.engine.getBotTimelineSnapshot(expectDefined(botMatch[1]));
    return null;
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
    if (this.statusCoalesceTimer) {
      clearTimeout(this.statusCoalesceTimer);
      this.statusCoalesceTimer = null;
    }
    this.pendingStatusPayload = null;
    this.unsubscribeCore?.();
    for (const unsub of this.previewWsSubscriptions.values()) {
      unsub();
    }
    this.previewWsSubscriptions.clear();
    this.server?.stop(true);
    this.server = null;
  }
}
