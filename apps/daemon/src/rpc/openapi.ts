/**
 * Canonical Route Registry, OpenAPI 3.1.0 document builder and Endpoints Discovery payload.
 *
 * This module is the single source of truth for the daemon's public surface. It has no runtime
 * dependency on `server.ts`, `bun` or `zod`, so it can be imported by the HTTP handler, by tests,
 * and by tooling that wants to emit a spec or a client without booting the daemon.
 *
 * Three catalogs live here:
 * 1. `API_ROUTE_CATALOG` - every HTTP route the daemon serves. Paths use OpenAPI `{param}` syntax.
 *    Each route carries `status`: `"live"` means the route is dispatched by `server.ts` today;
 *    `"reserved"` means the slot is defined (and planned by the API waves) but the handler does
 *    not exist yet. `buildOpenApiSpec` publishes only live routes in `paths`, and lists reserved
 *    ones under the `x-bot-factory-reserved-routes` extension so no generated client calls a 404.
 *    Flip a route to `"live"` in the same change that wires its handler.
 * 2. `WS_TOPIC_CATALOG` + `WS_INBOUND_FRAMES` / `WS_OUTBOUND_FRAMES` - the `/ws` protocol, which
 *    OpenAPI 3.1 cannot express natively, so it is mirrored into `x-bot-factory-ws`.
 * 3. `RPC_COMMAND_CATALOG` - the 50 `RpcCommandSchema` variants. The definition record is typed as
 *    `Record<RpcCommand["type"], ...>`, so `bun run typecheck` fails if a command is added to or
 *    removed from `packages/shared/src/index.ts` without updating this catalog.
 *
 * Auth (see `server.ts`): `extractAuthToken` accepts `Authorization: Bearer <token>` or
 * `x-bf-token: <token>`; `isAuthenticated` also accepts the HMAC-signed `bf_session` cookie issued
 * by `POST /api/auth/session`, but only for a same-origin request. Every request first passes the
 * loopback Host/Origin gate.
 *
 * CORS: a loopback `Origin` on some other port (`http://localhost:3000`) gets `access-control-
 * allow-origin` echoed back and `vary: Origin`, but never `access-control-allow-credentials`, so a
 * cross-origin custom UI must send a token header (or a `/ws` ticket) rather than rely on the
 * cookie. Only the daemon's own origin is credentialed.
 */

import type { RpcCommand } from "@bot-factory/shared";

// ---------------------------------------------------------------------------------------------
// HTTP route catalog
// ---------------------------------------------------------------------------------------------

export type ApiHttpMethod = "GET" | "POST" | "PUT" | "DELETE" | "HEAD";

/** `live` = dispatched by server.ts today. `reserved` = slot defined, handler not wired yet. */
export type ApiRouteStatus = "live" | "reserved";

export type ApiRouteGroup =
  | "auth"
  | "system"
  | "rpc"
  | "realtime"
  | "secrets"
  | "memory"
  | "browser"
  | "desktop"
  | "terminal"
  | "projects"
  | "mcp"
  | "static";

export type ApiAuthRequirement =
  | "none"
  | "bearerAuth"
  | "tokenHeader"
  | "sessionCookie"
  | "wsTicket"
  | "mcpToken";

export interface ApiParameter {
  readonly name: string;
  readonly in: "path" | "query" | "header";
  readonly type: "string" | "number" | "boolean";
  readonly required: boolean;
  readonly description: string;
}

export interface ApiRouteResponse {
  readonly status: number;
  readonly description: string;
  readonly contentType: string;
}

export interface ApiRouteDefinition {
  readonly operationId: string;
  readonly method: ApiHttpMethod;
  readonly path: string;
  readonly group: ApiRouteGroup;
  readonly summary: string;
  readonly description?: string;
  readonly status: ApiRouteStatus;
  readonly auth: readonly ApiAuthRequirement[];
  readonly parameters?: readonly ApiParameter[];
  readonly requestBody?: {
    readonly contentType: string;
    readonly description: string;
    /** `RpcCommand` resolves to `components.schemas.RpcCommand` in the generated spec. */
    readonly schemaRef?: "RpcCommand";
  };
  readonly responses: readonly ApiRouteResponse[];
  /** `sse` for `text/event-stream`, `binary` for byte payloads, `websocket` for the upgrade. */
  readonly streaming?: "sse" | "binary" | "websocket";
  /** WS topic patterns the route publishes to, when it emits events. */
  readonly emittedTopics?: readonly WsTopicPattern[];
}

// WS topic patterns are declared before the route catalog because routes reference them.
export const WS_TOPIC_PATTERNS = [
  "global:status",
  "global:selfmod",
  "chat:meta",
  "project:{projectId}:board",
  "project:{projectId}:previews",
  "project:{projectId}:debates",
  "bot:{botId}:timeline",
] as const;

export type WsTopicPattern = (typeof WS_TOPIC_PATTERNS)[number];

/** Auth shared by every route behind `isAuthenticated`. */
const LOCAL_SESSION_AUTH: readonly ApiAuthRequirement[] = ["bearerAuth", "tokenHeader", "sessionCookie"];

const AUTH_FAILURES: readonly ApiRouteResponse[] = [
  { status: 401, description: "Unauthenticated (`{ ok: false, error: \"unauthorized\" }`).", contentType: "application/json" },
  { status: 403, description: "Host/Origin rejected by the loopback origin gate.", contentType: "text/plain" },
];

/** Failures shared by the `/__bf-variant` proxy routes. */
const VARIANT_PROXY_FAILURES: readonly ApiRouteResponse[] = [
  { status: 401, description: "`Unauthorized`: auth is required before any proxy fetch.", contentType: "text/plain" },
  { status: 404, description: "`variant_slot_not_configured`.", contentType: "application/json" },
  { status: 405, description: "`variant_proxy_method_not_allowed` (only `GET` and `HEAD`).", contentType: "application/json" },
  { status: 502, description: "Upstream unreachable, or the joined URL left loopback.", contentType: "application/json" },
  { status: 403, description: "Host/Origin rejected by the loopback origin gate.", contentType: "text/plain" },
];

function jsonOk(description: string): ApiRouteResponse {
  return { status: 200, description, contentType: "application/json" };
}

function jsonError(status: number, description: string): ApiRouteResponse {
  return { status, description, contentType: "application/json" };
}

const PROJECT_ID_PARAM: ApiParameter = {
  name: "projectId",
  in: "path",
  type: "string",
  required: true,
  description: "Project id.",
};

const SESSION_ID_PARAM: ApiParameter = {
  name: "sessionId",
  in: "path",
  type: "string",
  required: true,
  description: "Session id.",
};

const AGENT_ID_QUERY: ApiParameter = {
  name: "agentId",
  in: "query",
  type: "string",
  required: false,
  description: "Resolve the code root from this agent's worktree when it exists.",
};

const AFTER_SEQ_QUERY: ApiParameter = {
  name: "afterSeq",
  in: "query",
  type: "number",
  required: false,
  description: "Return only output after this chunk seq (default 0).",
};

export const API_ROUTE_CATALOG: readonly ApiRouteDefinition[] = [
  // --- Auth bootstrap & session -------------------------------------------------------------
  {
    operationId: "bootstrapSession",
    method: "GET",
    path: "/",
    group: "auth",
    summary: "Exchange `?token=` for a session cookie, otherwise serve the static UI",
    description:
      "With `?token=<session token>` returns 302 to `/` plus the signed `bf_session` cookie, with `cache-control: no-store` and `referrer-policy: no-referrer` so the token in the query string is neither cached nor leaked onward as a `Referer`. Any other request falls through to the static UI / SPA fallback.",
    status: "live",
    auth: ["none"],
    parameters: [
      { name: "token", in: "query", type: "string", required: false, description: "Daemon session token." },
    ],
    responses: [
      { status: 302, description: "Session cookie set, redirect to `/`.", contentType: "text/plain" },
      { status: 200, description: "Static UI asset or SPA shell.", contentType: "text/html" },
      { status: 401, description: "Token mismatch.", contentType: "text/plain" },
      { status: 403, description: "Host/Origin rejected by the loopback origin gate.", contentType: "text/plain" },
    ],
  },
  {
    operationId: "getAuthStatus",
    method: "GET",
    path: "/api/auth/status",
    group: "auth",
    summary: "Report whether the current request is authenticated",
    description: "Always 200. Unlike other `/api/*` routes, never returns 401.",
    status: "live",
    auth: ["none"],
    responses: [jsonOk("`{ authenticated: boolean }`.")],
  },
  {
    operationId: "createAuthSession",
    method: "POST",
    path: "/api/auth/session",
    group: "auth",
    summary: "Exchange a token in the body for a signed session cookie",
    status: "live",
    auth: ["none"],
    requestBody: { contentType: "application/json", description: "`{ token: string }`." },
    responses: [
      jsonOk("`{ ok: true, authenticated: true }` plus `Set-Cookie: bf_session=...`."),
      jsonError(400, "`invalid_auth_body` / `invalid_auth_json`."),
      jsonError(401, "`unauthorized`."),
    ],
  },
  {
    operationId: "createWsTicket",
    method: "POST",
    path: "/api/auth/ws-ticket",
    group: "auth",
    summary: "Mint a short-lived, single-use ticket for a browser WebSocket upgrade",
    description:
      "Browsers cannot set headers on `WebSocket`, so a custom frontend — including a cross-origin loopback dev UI, which cannot use the cookie — mints a ticket here and connects to `/ws?ticket=<ticket>`. Tickets live 30s and are single-use (the upgrading connection deletes it, so a replay gets 401). At most 256 are live at once: past that the endpoint answers `429` instead of evicting a live ticket, so no client can starve another's pending upgrade.",
    status: "live",
    auth: LOCAL_SESSION_AUTH,
    responses: [
      jsonOk("`{ ok: true, ticket, expiresAt, wsPath }`."),
      jsonError(401, "`unauthorized`, plus `www-authenticate: Bearer`."),
      jsonError(429, "`ws_ticket_rate_limit`: 256 tickets are already live."),
      ...AUTH_FAILURES,
    ],
  },

  // --- System -------------------------------------------------------------------------------
  {
    operationId: "getHealth",
    method: "GET",
    path: "/api/health",
    group: "system",
    summary: "Liveness/readiness probe",
    description:
      "Never requires auth. Unauthenticated callers get a reduced payload (`{ ok, host, port, authRequired: true }`).",
    status: "live",
    auth: ["none"],
    responses: [
      jsonOk("Authenticated: `{ ok, epoch, ftsStale, host, port, authRequired: false, status }`."),
      jsonError(403, "Host/Origin rejected by the loopback origin gate."),
    ],
  },
  {
    operationId: "getOpenApiDocument",
    method: "GET",
    path: "/api/openapi.json",
    group: "system",
    summary: "Serve the generated OpenAPI 3.1.0 document",
    description:
      "`buildOpenApiSpec(baseUrl)` for this server instance. Live routes appear under `paths`; reserved slots are listed in `x-bot-factory-reserved-routes` so a generated client never calls a 404.",
    status: "live",
    auth: LOCAL_SESSION_AUTH,
    responses: [
      jsonOk("OpenAPI 3.1.0 document, also usable as an AsyncAPI companion for `/ws`."),
      ...AUTH_FAILURES,
    ],
  },
  {
    operationId: "getEndpointsCatalog",
    method: "GET",
    path: "/api/endpoints",
    group: "system",
    summary: "Concise discovery payload for custom frontends",
    description:
      "`buildEndpointsCatalog(baseUrl)`: every route with its status, the WS topics and frame kinds, the 50 command types and the auth schemes.",
    status: "live",
    auth: LOCAL_SESSION_AUTH,
    responses: [
      jsonOk("Route list, WS topics, command types and auth schemes."),
      ...AUTH_FAILURES,
    ],
  },
  {
    operationId: "getSnapshot",
    method: "GET",
    path: "/api/snapshot",
    group: "rpc",
    summary: "Global orchestration snapshot over plain HTTP",
    status: "live",
    auth: LOCAL_SESSION_AUTH,
    responses: [jsonOk("`getGlobalSnapshot()` projection."), ...AUTH_FAILURES],
  },
  {
    operationId: "executeRpcCommand",
    method: "POST",
    path: "/api/command",
    group: "rpc",
    summary: "Execute one of the 50 RPC commands synchronously",
    description:
      "Same `RpcCommand` union carried over the `command` WS frame, with the result returned in the response body.",
    status: "live",
    auth: LOCAL_SESSION_AUTH,
    requestBody: {
      contentType: "application/json",
      description: "A single `RpcCommand` object.",
      schemaRef: "RpcCommand",
    },
    responses: [
      jsonOk("`{ ok: true, result }`."),
      jsonError(400, "`{ ok: false, error }`, including zod validation failures."),
      jsonError(401, "`unauthorized`."),
      { status: 403, description: "Host/Origin rejected by the loopback origin gate.", contentType: "text/plain" },
    ],
    emittedTopics: WS_TOPIC_PATTERNS,
  },
  {
    operationId: "replayTopicEvents",
    method: "GET",
    path: "/api/events/replay",
    group: "realtime",
    summary: "Replay buffered WS events for a topic after a cursor",
    description:
      "HTTP read path over the same `TopicEventRingBuffer` that backs the WS `afterSeq` cursor. Each topic retains at most 500 events *and* 2 MiB of payload: past either bound the oldest entries are dropped and the reply carries a `gap`, so the client resyncs from a snapshot instead of applying an inconsistent partial stream or leaving the daemon to grow without bound. Retained events are returned in ascending `seq` order.",
    status: "live",
    auth: LOCAL_SESSION_AUTH,
    parameters: [
      { name: "topic", in: "query", type: "string", required: true, description: "Subscription topic." },
      { name: "afterSeq", in: "query", type: "number", required: false, description: "Replay events with `seq > afterSeq`." },
    ],
    responses: [
      jsonOk("`{ events: [{ seq, topic, data, recordedAt }], gap: { fromSeq, toSeq } | null, currentSeq }`."),
      jsonError(400, "`event_buffer_topic_required` / invalid cursor."),
      ...AUTH_FAILURES,
    ],
  },
  {
    operationId: "getConfig",
    method: "GET",
    path: "/api/config",
    group: "system",
    summary: "Resolved daemon configuration (secrets excluded)",
    status: "live",
    auth: LOCAL_SESSION_AUTH,
    responses: [jsonOk("`{ config: HubConfig }`."), ...AUTH_FAILURES],
  },
  {
    operationId: "getSystemProfile",
    method: "GET",
    path: "/api/system/profile",
    group: "system",
    summary: "Machine capability profile",
    status: "live",
    auth: LOCAL_SESSION_AUTH,
    parameters: [
      { name: "refresh", in: "query", type: "string", required: false, description: "`1` forces a re-probe." },
    ],
    responses: [jsonOk("`{ profile, firstRun }`."), ...AUTH_FAILURES],
  },
  {
    operationId: "connectHarness",
    method: "POST",
    path: "/api/harness/connect",
    group: "system",
    summary: "Connect a detected harness with one click",
    description:
      "Creates the `acp_stdio` provider entry for a harness from `HARNESS_CATALOG` and hot-reloads the hub config. One click, no form: an unknown id answers 400 with the valid ids, a harness that is not on `PATH` answers 409 and writes nothing, and a second click on an already connected harness answers `created: false` instead of adding a duplicate. The entry carries one placeholder model named after the harness (`placeholderModel: true`), because the hub config rejects a provider without models; capabilities stay empty so the harness is never routed to by accident.",
    status: "live",
    auth: LOCAL_SESSION_AUTH,
    requestBody: {
      contentType: "application/json",
      description: "`{ harnessId }` from the catalog.",
    },
    responses: [
      jsonOk("`{ ok: true, harnessId, provider, created, resolvedPath, runtime, models, placeholderModel }`."),
      jsonError(400, "`unknown_harness` (with `validHarnessIds`), `harness_not_acp_capable` or `harness_provider_invalid`."),
      jsonError(409, "`harness_not_installed` (with the expected `command`); nothing was written."),
      ...AUTH_FAILURES,
    ],
  },
  {
    operationId: "getSystemQuotas",
    method: "GET",
    path: "/api/system/quotas",
    group: "system",
    summary: "Provider quota telemetry snapshots",
    status: "live",
    auth: LOCAL_SESSION_AUTH,
    responses: [jsonOk("`{ quotas }`."), ...AUTH_FAILURES],
  },
  {
    operationId: "getQuotas",
    method: "GET",
    path: "/api/quotas",
    group: "system",
    summary: "Short alias of `/api/system/quotas`",
    description: "`{ ok: true, quotas }`; `?provider=<key>` narrows the list to one configured provider.",
    status: "live",
    auth: LOCAL_SESSION_AUTH,
    parameters: [
      { name: "provider", in: "query", type: "string", required: false, description: "Only this provider key." },
    ],
    responses: [jsonOk("`{ ok: true, quotas }`."), ...AUTH_FAILURES],
  },
  {
    operationId: "listBoundaryTraces",
    method: "GET",
    path: "/api/traces",
    group: "system",
    summary: "Boundary trace log",
    status: "live",
    auth: LOCAL_SESSION_AUTH,
    parameters: [
      { name: "projectId", in: "query", type: "string", required: false, description: "Filter by project." },
      { name: "boundary", in: "query", type: "string", required: false, description: "Filter by boundary kind." },
      { name: "limit", in: "query", type: "number", required: false, description: "Max rows (default 60)." },
    ],
    responses: [jsonOk("`{ traces }`."), ...AUTH_FAILURES],
  },
  {
    operationId: "listTeamTemplates",
    method: "GET",
    path: "/api/team-templates",
    group: "system",
    summary: "Saved team templates (most recent 50)",
    status: "live",
    auth: LOCAL_SESSION_AUTH,
    responses: [jsonOk("`{ templates }`."), ...AUTH_FAILURES],
  },

  // --- Secrets ------------------------------------------------------------------------------
  {
    operationId: "listSecrets",
    method: "GET",
    path: "/api/secrets",
    group: "secrets",
    summary: "Presence of known secret keys (values never returned)",
    description: "Excludes `BOT_FACTORY_TOKEN`.",
    status: "live",
    auth: LOCAL_SESSION_AUTH,
    responses: [jsonOk("`{ keys: [{ key, present, source }] }`."), ...AUTH_FAILURES],
  },
  {
    operationId: "writeSecret",
    method: "POST",
    path: "/api/secrets",
    group: "secrets",
    summary: "Write a secret to the env file and reload the scrubber",
    status: "live",
    auth: LOCAL_SESSION_AUTH,
    requestBody: { contentType: "application/json", description: "`{ key, value }`." },
    responses: [
      jsonOk("`{ ok: true, key, present: true }`."),
      jsonError(400, "`invalid_secret_body` / `invalid_secret_json` / `invalid_secret_key` / `invalid_secret_value`."),
      ...AUTH_FAILURES,
    ],
  },
  {
    operationId: "deleteSecret",
    method: "DELETE",
    path: "/api/secrets/{key}",
    group: "secrets",
    summary: "Remove a secret from the env file",
    status: "live",
    auth: LOCAL_SESSION_AUTH,
    parameters: [{ name: "key", in: "path", type: "string", required: true, description: "Secret key name." }],
    responses: [
      jsonOk("`{ ok: true, key, removed }`."),
      jsonError(400, "`invalid_secret_key`."),
      ...AUTH_FAILURES,
    ],
  },
  {
    operationId: "testProviderConnectivity",
    method: "POST",
    path: "/api/secrets/test",
    group: "secrets",
    summary: "Probe a provider's connectivity with the stored secret",
    status: "live",
    auth: LOCAL_SESSION_AUTH,
    requestBody: { contentType: "application/json", description: "`{ provider }`." },
    responses: [
      jsonOk("`{ ok, detail }`."),
      jsonError(400, "`invalid_test_body` / `invalid_test_json` / `missing_provider`."),
      jsonError(404, "Unknown provider."),
      ...AUTH_FAILURES,
    ],
  },

  // --- Memory -------------------------------------------------------------------------------
  {
    operationId: "getMemoryL1",
    method: "GET",
    path: "/api/memory/l1",
    group: "memory",
    summary: "L1 memory snapshots (user, global, optional project)",
    status: "live",
    auth: LOCAL_SESSION_AUTH,
    parameters: [
      { name: "projectId", in: "query", type: "string", required: false, description: "Include the project's L1 file." },
    ],
    responses: [
      jsonOk("`{ user, global, project, targets }`."),
      jsonError(404, "`project_not_found`."),
      ...AUTH_FAILURES,
    ],
  },
  {
    operationId: "listMemoryFacts",
    method: "GET",
    path: "/api/memory/facts",
    group: "memory",
    summary: "Live long-term memory facts",
    status: "live",
    auth: LOCAL_SESSION_AUTH,
    parameters: [
      { name: "namespace", in: "query", type: "string", required: false, description: "Exact namespace." },
      { name: "projectId", in: "query", type: "string", required: false, description: "Derive `project:<slug>`." },
      { name: "query", in: "query", type: "string", required: false, description: "Full-text query." },
      { name: "limit", in: "query", type: "number", required: false, description: "Default 100, clamped 1-500." },
    ],
    responses: [jsonOk("`{ facts, total }` (scrubbed)."), jsonError(404, "`project_not_found`."), ...AUTH_FAILURES],
  },

  // --- Browser surveillance grid ------------------------------------------------------------
  {
    operationId: "listBrowserSessions",
    method: "GET",
    path: "/api/browser/sessions",
    group: "browser",
    summary: "List preview-grid browser sessions",
    status: "live",
    auth: LOCAL_SESSION_AUTH,
    responses: [jsonOk("`{ sessions }`."), ...AUTH_FAILURES],
  },
  {
    operationId: "createBrowserSession",
    method: "POST",
    path: "/api/browser/sessions",
    group: "browser",
    summary: "Create a preview-grid browser session",
    description:
      "Loopback URLs only, at most 6 tiles, `fps` clamped to 0.5-2. An optional `agentId` binds the tile to an agent so `listSessionsByAgent` can group them.",
    status: "live",
    auth: LOCAL_SESSION_AUTH,
    requestBody: { contentType: "application/json", description: "`{ projectId?, agentId?, label?, url?, fps? }`." },
    responses: [jsonOk("`{ ok: true, session }`."), jsonError(400, "Session creation error."), ...AUTH_FAILURES],
  },
  {
    operationId: "deleteBrowserSession",
    method: "DELETE",
    path: "/api/browser/sessions/{sessionId}",
    group: "browser",
    summary: "Close a browser session",
    status: "live",
    auth: LOCAL_SESSION_AUTH,
    parameters: [SESSION_ID_PARAM],
    responses: [jsonOk("`{ ok: true, deleted }`."), jsonError(400, "`invalid_session_id`."), ...AUTH_FAILURES],
  },
  {
    operationId: "focusBrowserSession",
    method: "POST",
    path: "/api/browser/sessions/{sessionId}/focus",
    group: "browser",
    summary: "Focus a browser session",
    status: "live",
    auth: LOCAL_SESSION_AUTH,
    parameters: [SESSION_ID_PARAM],
    responses: [jsonOk("`{ ok: true, session }`."), jsonError(400, "`invalid_session_id` / session error."), ...AUTH_FAILURES],
  },
  {
    operationId: "probeBrowserSession",
    method: "POST",
    path: "/api/browser/sessions/{sessionId}/probe",
    group: "browser",
    summary: "Probe one frame of a browser session",
    status: "live",
    auth: LOCAL_SESSION_AUTH,
    parameters: [SESSION_ID_PARAM],
    responses: [jsonOk("`{ ok: true, session }`."), jsonError(400, "`invalid_session_id` / probe error."), ...AUTH_FAILURES],
  },
  {
    operationId: "captureBrowserFrame",
    method: "POST",
    path: "/api/browser/sessions/{sessionId}/capture",
    group: "browser",
    summary: "Capture a screenshot frame into the session history",
    description:
      "Captures one live frame on demand through `captureLiveFrame`. A tile with no injected headless capture runner reports `captured: false` plus a `reason` instead of passing the synthetic status card off as page pixels.",
    status: "live",
    auth: LOCAL_SESSION_AUTH,
    parameters: [SESSION_ID_PARAM],
    responses: [
      jsonOk("`{ ok: true, frame, session }`."),
      jsonError(400, "`invalid_session_id` / capture error."),
      jsonError(404, "`surveillance_session_not_found`."),
      ...AUTH_FAILURES,
    ],
  },
  {
    operationId: "getBrowserFrame",
    method: "GET",
    path: "/api/browser/sessions/{sessionId}/frame",
    group: "browser",
    summary: "Latest captured frame record for a browser session",
    description:
      "JSON frame record from `getLatestFrame`: base64 pixels when a real capture ran, otherwise `captured: false` with a `reason`. `frame` is `null` until the first capture.",
    status: "live",
    auth: LOCAL_SESSION_AUTH,
    parameters: [SESSION_ID_PARAM],
    responses: [
      jsonOk("`{ ok: true, frame: { captured, frameKind, reason, statusCode, checkedAt, contentType, byteLength, pngBase64 } | null }`."),
      jsonError(404, "`surveillance_session_not_found`."),
      ...AUTH_FAILURES,
    ],
  },
  {
    operationId: "getBrowserRuntimeStatus",
    method: "GET",
    path: "/api/browser/runtime-status",
    group: "browser",
    summary: "Detected browser runtime + browser-use availability",
    status: "live",
    auth: LOCAL_SESSION_AUTH,
    responses: [jsonOk("`{ ok, runtime, browserUse }`."), ...AUTH_FAILURES],
  },
  {
    operationId: "inspectWithBrowserUse",
    method: "POST",
    path: "/api/browser/browser-use/inspect",
    group: "browser",
    summary: "Loopback inspect through the browser-use adapter",
    status: "live",
    auth: LOCAL_SESSION_AUTH,
    requestBody: { contentType: "application/json", description: "`{ url, timeoutMs? }`." },
    responses: [
      jsonOk("`{ ok, report }`."),
      jsonError(400, "`invalid_browser_use_body` / `invalid_browser_use_json` / `browser_probe_url_invalid`."),
      ...AUTH_FAILURES,
    ],
  },
  {
    operationId: "probeBrowserCdp",
    method: "POST",
    path: "/api/browser/cdp-probe",
    group: "browser",
    summary: "Autonomous CDP probe of a URL",
    status: "live",
    auth: LOCAL_SESSION_AUTH,
    requestBody: { contentType: "application/json", description: "`{ url, timeoutMs? }`." },
    responses: [
      jsonOk("`{ ok: true, report, checks }`."),
      jsonError(400, "`invalid_cdp_probe_body` / `invalid_cdp_probe_json` / `browser_probe_url_invalid`."),
      ...AUTH_FAILURES,
    ],
  },
  {
    operationId: "listVariantSlots",
    method: "GET",
    path: "/api/browser/variants/slots",
    group: "browser",
    summary: "List UI variant slots served under `/__bf-variant`",
    description:
      "Always lists slots 1-4 as `{ slot, configured, baseUrl, updatedAt }`, so a variant picker can render unconfigured tiles too.",
    status: "live",
    auth: LOCAL_SESSION_AUTH,
    responses: [jsonOk("`{ ok: true, slots }`."), ...AUTH_FAILURES],
  },
  {
    operationId: "upsertVariantSlot",
    method: "POST",
    path: "/api/browser/variants/slots",
    group: "browser",
    summary: "Create or update a variant slot",
    description:
      "`slot` is 1-4 and the base URL must pass `validateLoopbackProbeUrl`, so a slot can never become an SSRF pivot. `url` is accepted as an alias of `baseUrl` for the typed client.",
    status: "live",
    auth: LOCAL_SESSION_AUTH,
    requestBody: {
      contentType: "application/json",
      description: "`{ slot: 1-4, baseUrl }` (`url` accepted as an alias).",
    },
    responses: [
      jsonOk("`{ ok: true, slot: { slot, baseUrl, url, updatedAt } }`."),
      jsonError(400, "`invalid_variant_slot_body` / `invalid_variant_slot_json` / `variant_slot_out_of_range` / `variant_base_url_must_be_loopback`."),
      ...AUTH_FAILURES,
    ],
  },
  {
    operationId: "deleteVariantSlot",
    method: "DELETE",
    path: "/api/browser/variants/slots/{slot}",
    group: "browser",
    summary: "Delete a variant slot",
    description: "Clears the loopback base URL registered for the slot.",
    status: "live",
    auth: LOCAL_SESSION_AUTH,
    parameters: [{ name: "slot", in: "path", type: "string", required: true, description: "Slot index, 1-4." }],
    responses: [
      jsonOk("`{ ok: true, removed }`."),
      jsonError(400, "`variant_slot_out_of_range`."),
      ...AUTH_FAILURES,
    ],
  },
  {
    operationId: "getVariantAsset",
    method: "GET",
    path: "/__bf-variant/{slot}/{artifactPath}",
    group: "browser",
    summary: "Proxy a variant artifact from a slot's loopback server",
    description:
      "`proxyVariantRequest`: loopback target only (re-verified after joining the path), `redirect: \"manual\"`, 8s timeout, hop-by-hop and cookie headers stripped in both directions. Auth is checked before any proxy fetch, exactly like `/api/*`. Every reply carries `content-security-policy: sandbox allow-scripts allow-forms` and `x-content-type-options: nosniff`, so proxied HTML runs in an opaque origin and can never act with daemon-origin privilege, even opened directly in a tab.",
    status: "live",
    auth: LOCAL_SESSION_AUTH,
    parameters: [
      { name: "slot", in: "path", type: "string", required: true, description: "Slot name." },
      { name: "artifactPath", in: "path", type: "string", required: true, description: "Path inside the slot root." },
    ],
    responses: [
      { status: 200, description: "Artifact bytes.", contentType: "application/octet-stream" },
      ...VARIANT_PROXY_FAILURES,
    ],
    streaming: "binary",
  },
  {
    operationId: "headVariantAsset",
    method: "HEAD",
    path: "/__bf-variant/{slot}/{artifactPath}",
    group: "browser",
    summary: "Metadata-only probe of a variant artifact",
    description:
      "Same proxy, containment and `content-security-policy: sandbox allow-scripts allow-forms` / `x-content-type-options: nosniff` rules as `getVariantAsset`, no body.",
    status: "live",
    auth: LOCAL_SESSION_AUTH,
    parameters: [
      { name: "slot", in: "path", type: "string", required: true, description: "Slot name." },
      { name: "artifactPath", in: "path", type: "string", required: true, description: "Path inside the slot root." },
    ],
    responses: [
      { status: 200, description: "Headers only.", contentType: "application/octet-stream" },
      ...VARIANT_PROXY_FAILURES,
    ],
  },
  // --- Desktop control ----------------------------------------------------------------------
  {
    operationId: "getDesktopStatus",
    method: "GET",
    path: "/api/desktop/status",
    group: "desktop",
    summary: "agent-desktop adapter status and consent state",
    status: "live",
    auth: LOCAL_SESSION_AUTH,
    responses: [jsonOk("Adapter status."), ...AUTH_FAILURES],
  },
  {
    operationId: "setDesktopConsent",
    method: "POST",
    path: "/api/desktop/consent",
    group: "desktop",
    summary: "Grant or revoke desktop computer-use consent",
    status: "live",
    auth: LOCAL_SESSION_AUTH,
    requestBody: { contentType: "application/json", description: "`{ enabled: boolean, reason? }`." },
    responses: [
      jsonOk("`{ ok: true, consent, status }`."),
      jsonError(400, "`invalid_desktop_consent_body` / `invalid_desktop_consent_json` / `invalid_desktop_consent_enabled`."),
      ...AUTH_FAILURES,
    ],
  },
  {
    operationId: "getDesktopSnapshot",
    method: "GET",
    path: "/api/desktop/snapshot",
    group: "desktop",
    summary: "Accessibility-tree snapshot of the desktop or a target app",
    status: "live",
    auth: LOCAL_SESSION_AUTH,
    parameters: [
      { name: "targetApp", in: "query", type: "string", required: false, description: "Restrict to one application." },
    ],
    responses: [
      jsonOk("`{ ok: true, snapshot }`."),
      jsonError(400, "Adapter error."),
      jsonError(403, "`desktop_computer_use_consent_required`."),
      ...AUTH_FAILURES,
    ],
  },
  {
    operationId: "executeDesktopAction",
    method: "POST",
    path: "/api/desktop/action",
    group: "desktop",
    summary: "Execute a desktop action (click, type, key, scroll, ...)",
    status: "live",
    auth: LOCAL_SESSION_AUTH,
    requestBody: { contentType: "application/json", description: "Desktop action payload." },
    responses: [
      jsonOk("`{ ok, action, executedAt }`."),
      jsonError(400, "`invalid_desktop_action_json` or adapter error."),
      jsonError(403, "`desktop_computer_use_consent_required`."),
      jsonError(503, "`agent_desktop_not_installed`."),
      ...AUTH_FAILURES,
    ],
  },

  // --- Terminal sessions (project scoped: live) --------------------------------------------
  {
    operationId: "listProjectTerminalSessions",
    method: "GET",
    path: "/api/projects/{projectId}/terminal/sessions",
    group: "terminal",
    summary: "List PTY sessions for a project",
    status: "live",
    auth: LOCAL_SESSION_AUTH,
    parameters: [PROJECT_ID_PARAM],
    responses: [
      jsonOk("`{ ok: true, sessions }`."),
      jsonError(400, "`bad_request`."),
      jsonError(404, "`project_not_found`."),
      ...AUTH_FAILURES,
    ],
  },
  {
    operationId: "createProjectTerminalSession",
    method: "POST",
    path: "/api/projects/{projectId}/terminal/sessions",
    group: "terminal",
    summary: "Open a PTY session in a project",
    status: "live",
    auth: LOCAL_SESSION_AUTH,
    parameters: [PROJECT_ID_PARAM],
    requestBody: { contentType: "application/json", description: "`{ cwdRel?, cols?, rows? }`." },
    responses: [
      jsonOk("`{ ok: true, session }`."),
      jsonError(400, "`bad_request` / spawn error."),
      jsonError(404, "`project_not_found`."),
      ...AUTH_FAILURES,
    ],
  },
  {
    operationId: "closeProjectTerminalSession",
    method: "DELETE",
    path: "/api/projects/{projectId}/terminal/sessions/{sessionId}",
    group: "terminal",
    summary: "Close a PTY session",
    status: "live",
    auth: LOCAL_SESSION_AUTH,
    parameters: [PROJECT_ID_PARAM, SESSION_ID_PARAM],
    responses: [
      jsonOk("`{ ok: true, closed }`."),
      jsonError(400, "`bad_request`."),
      jsonError(404, "`pty_session_not_found`."),
      ...AUTH_FAILURES,
    ],
  },
  {
    operationId: "readProjectTerminalOutput",
    method: "GET",
    path: "/api/projects/{projectId}/terminal/sessions/{sessionId}/output",
    group: "terminal",
    summary: "Read PTY output after a chunk cursor",
    status: "live",
    auth: LOCAL_SESSION_AUTH,
    parameters: [PROJECT_ID_PARAM, SESSION_ID_PARAM, AFTER_SEQ_QUERY],
    responses: [
      jsonOk("`{ ok: true, session, chunks, seq }`."),
      jsonError(400, "`bad_request`."),
      jsonError(404, "`pty_session_not_found`."),
      ...AUTH_FAILURES,
    ],
  },
  {
    operationId: "writeProjectTerminalInput",
    method: "POST",
    path: "/api/projects/{projectId}/terminal/sessions/{sessionId}/write",
    group: "terminal",
    summary: "Write input into a PTY session",
    status: "live",
    auth: LOCAL_SESSION_AUTH,
    parameters: [PROJECT_ID_PARAM, SESSION_ID_PARAM],
    requestBody: { contentType: "application/json", description: "`{ data: string }`." },
    responses: [
      jsonOk("`{ ok: true, session }`."),
      jsonError(400, "`pty_write_data_required` / write error."),
      jsonError(404, "`pty_session_not_found`."),
      ...AUTH_FAILURES,
    ],
  },
  {
    operationId: "resizeProjectTerminalSession",
    method: "POST",
    path: "/api/projects/{projectId}/terminal/sessions/{sessionId}/resize",
    group: "terminal",
    summary: "Resize a PTY session",
    status: "live",
    auth: LOCAL_SESSION_AUTH,
    parameters: [PROJECT_ID_PARAM, SESSION_ID_PARAM],
    requestBody: { contentType: "application/json", description: "`{ cols?, rows? }`." },
    responses: [
      jsonOk("`{ ok: true, session }`."),
      jsonError(400, "Resize error."),
      jsonError(404, "`pty_session_not_found`."),
      ...AUTH_FAILURES,
    ],
  },
  {
    operationId: "streamProjectTerminalOutput",
    method: "GET",
    path: "/api/projects/{projectId}/terminal/sessions/{sessionId}/stream",
    group: "terminal",
    summary: "Server-sent event stream of PTY output",
    description:
      "Bespoke SSE: `id: <chunk seq>` plus `data: <json>` frames (`kind: snapshot` then `kind: chunk`), and a `: ping` heartbeat every 20s. Resume with `?afterSeq=` or the `Last-Event-ID` header.",
    status: "live",
    auth: LOCAL_SESSION_AUTH,
    parameters: [
      PROJECT_ID_PARAM,
      SESSION_ID_PARAM,
      AFTER_SEQ_QUERY,
      {
        name: "Last-Event-ID",
        in: "header",
        type: "string",
        required: false,
        description: "SSE resume cursor, used when `?afterSeq=` is absent.",
      },
    ],
    responses: [
      { status: 200, description: "`text/event-stream` of snapshot and chunk frames.", contentType: "text/event-stream" },
      jsonError(400, "`bad_request`."),
      jsonError(404, "`pty_session_not_found`."),
      ...AUTH_FAILURES,
    ],
    streaming: "sse",
  },
  {
    operationId: "executeProjectTerminalCommand",
    method: "POST",
    path: "/api/projects/{projectId}/terminal/exec",
    group: "terminal",
    summary: "Run one scoped command inside a project repo",
    status: "live",
    auth: LOCAL_SESSION_AUTH,
    parameters: [PROJECT_ID_PARAM],
    requestBody: { contentType: "application/json", description: "`{ command, cwdRel?, timeoutMs? }`." },
    responses: [
      jsonOk("`{ ok, exitCode, stdout, stderr, timedOut, ... }` (scrubbed)."),
      jsonError(400, "`invalid_project_id` / execution error."),
      jsonError(404, "`project_not_found`."),
      ...AUTH_FAILURES,
    ],
  },

  // --- Terminal sessions (global: reserved) -------------------------------------------------
  {
    operationId: "listTerminalSessions",
    method: "GET",
    path: "/api/terminal/sessions",
    group: "terminal",
    summary: "List PTY sessions across all projects",
    description: "Reserved: project-agnostic alias; live equivalent is `/api/projects/{projectId}/terminal/sessions`.",
    status: "reserved",
    auth: LOCAL_SESSION_AUTH,
    responses: [jsonOk("`{ ok: true, sessions }`."), ...AUTH_FAILURES],
  },
  {
    operationId: "createTerminalSession",
    method: "POST",
    path: "/api/terminal/sessions",
    group: "terminal",
    summary: "Open a PTY session with `projectId` in the body",
    description: "Reserved: project-agnostic alias of the project-scoped create route.",
    status: "reserved",
    auth: LOCAL_SESSION_AUTH,
    requestBody: { contentType: "application/json", description: "`{ projectId, cwdRel?, cols?, rows? }`." },
    responses: [
      jsonOk("`{ ok: true, session }`."),
      jsonError(400, "`bad_request`."),
      jsonError(404, "`project_not_found`."),
      ...AUTH_FAILURES,
    ],
  },
  {
    operationId: "closeTerminalSession",
    method: "DELETE",
    path: "/api/terminal/sessions/{sessionId}",
    group: "terminal",
    summary: "Close a PTY session by id",
    description: "Reserved: project-agnostic alias.",
    status: "reserved",
    auth: LOCAL_SESSION_AUTH,
    parameters: [SESSION_ID_PARAM],
    responses: [jsonOk("`{ ok: true, closed }`."), jsonError(404, "`pty_session_not_found`."), ...AUTH_FAILURES],
  },
  {
    operationId: "readTerminalOutput",
    method: "GET",
    path: "/api/terminal/sessions/{sessionId}/output",
    group: "terminal",
    summary: "Read PTY output by session id",
    description: "Reserved: project-agnostic alias.",
    status: "reserved",
    auth: LOCAL_SESSION_AUTH,
    parameters: [SESSION_ID_PARAM, AFTER_SEQ_QUERY],
    responses: [
      jsonOk("`{ ok: true, session, chunks, seq }`."),
      jsonError(404, "`pty_session_not_found`."),
      ...AUTH_FAILURES,
    ],
  },
  {
    operationId: "writeTerminalInput",
    method: "POST",
    path: "/api/terminal/sessions/{sessionId}/write",
    group: "terminal",
    summary: "Write PTY input by session id",
    description: "Reserved: project-agnostic alias.",
    status: "reserved",
    auth: LOCAL_SESSION_AUTH,
    parameters: [SESSION_ID_PARAM],
    requestBody: { contentType: "application/json", description: "`{ data: string }`." },
    responses: [
      jsonOk("`{ ok: true, session }`."),
      jsonError(400, "`pty_write_data_required`."),
      jsonError(404, "`pty_session_not_found`."),
      ...AUTH_FAILURES,
    ],
  },
  {
    operationId: "resizeTerminalSession",
    method: "POST",
    path: "/api/terminal/sessions/{sessionId}/resize",
    group: "terminal",
    summary: "Resize a PTY by session id",
    description: "Reserved: project-agnostic alias.",
    status: "reserved",
    auth: LOCAL_SESSION_AUTH,
    parameters: [SESSION_ID_PARAM],
    requestBody: { contentType: "application/json", description: "`{ cols?, rows? }`." },
    responses: [jsonOk("`{ ok: true, session }`."), jsonError(404, "`pty_session_not_found`."), ...AUTH_FAILURES],
  },
  {
    operationId: "streamTerminalOutput",
    method: "GET",
    path: "/api/terminal/sessions/{sessionId}/stream",
    group: "terminal",
    summary: "SSE stream of PTY output by session id",
    description: "Reserved: project-agnostic alias of the SSE stream.",
    status: "reserved",
    auth: LOCAL_SESSION_AUTH,
    parameters: [SESSION_ID_PARAM, AFTER_SEQ_QUERY],
    responses: [
      { status: 200, description: "`text/event-stream` of snapshot and chunk frames.", contentType: "text/event-stream" },
      jsonError(404, "`pty_session_not_found`."),
      ...AUTH_FAILURES,
    ],
    streaming: "sse",
  },
  {
    operationId: "executeTerminalCommand",
    method: "POST",
    path: "/api/terminal/exec",
    group: "terminal",
    summary: "Run one scoped command with `projectId` in the body",
    description: "Reserved: project-agnostic alias of `/api/projects/{projectId}/terminal/exec`.",
    status: "reserved",
    auth: LOCAL_SESSION_AUTH,
    requestBody: { contentType: "application/json", description: "`{ projectId, command, cwdRel?, timeoutMs? }`." },
    responses: [
      jsonOk("Scoped execution result (scrubbed)."),
      jsonError(400, "`invalid_project_id` / execution error."),
      jsonError(404, "`project_not_found`."),
      ...AUTH_FAILURES,
    ],
  },

  // --- Projects -----------------------------------------------------------------------------
  {
    operationId: "lockVariantMix",
    method: "POST",
    path: "/api/projects/{projectId}/variants/lock",
    group: "projects",
    summary: "Lock a UI variant mix into the decision ledger",
    description:
      "Writes a `decision.lock` with the winning variant, the per-tab mix and the comment pins, both as human-readable `summary` prose and as a structured `artifactSnippet` (`{ winningVariant, mixSelections, pins }`, valid JSON, refused with 413 instead of truncated) so provenance reloads from `.botfactory/decisions.json`.",
    status: "live",
    auth: LOCAL_SESSION_AUTH,
    parameters: [PROJECT_ID_PARAM],
    requestBody: {
      contentType: "application/json",
      description: "`{ title?, winningVariant?, mixSelections?, pins?, summaryNote? }`.",
    },
    responses: [
      jsonOk("`{ ok: true, decisionId, ledgerPath, planPath, clampedFields, decision }`."),
      jsonError(400, "`variant_lock_command_invalid`: the built command does not satisfy the shared schema."),
      jsonError(413, "`variant_lock_payload_too_large` or `variant_lock_summary_too_large`: nothing was saved."),
      jsonError(404, "`project_not_found`."),
      ...AUTH_FAILURES,
    ],
    emittedTopics: ["project:{projectId}:board"],
  },
  {
    operationId: "listProjectDecisions",
    method: "GET",
    path: "/api/projects/{projectId}/decisions",
    group: "projects",
    summary: "Decision ledger for a project",
    status: "live",
    auth: LOCAL_SESSION_AUTH,
    parameters: [
      PROJECT_ID_PARAM,
      {
        name: "status",
        in: "query",
        type: "string",
        required: false,
        description: "`locked` | `superseded` | `all` (default `all`).",
      },
    ],
    responses: [
      jsonOk("`{ projectId, decisions, ledgerPath, planPath }`."),
      jsonError(400, "`bad_request`."),
      jsonError(404, "`project_not_found`."),
      ...AUTH_FAILURES,
    ],
  },
  {
    operationId: "listProjectChoiceCards",
    method: "GET",
    path: "/api/projects/{projectId}/choice-cards",
    group: "projects",
    summary: "Choice cards emitted for a project",
    description:
      "Read side of `choice_card.create` / `choice_card.respond`. `?status=open|answered|dismissed|all` filters by card state (default `all`); `cards` mirrors `choiceCards` for the typed client.",
    status: "live",
    auth: LOCAL_SESSION_AUTH,
    parameters: [
      PROJECT_ID_PARAM,
      {
        name: "status",
        in: "query",
        type: "string",
        required: false,
        description: "`open` | `answered` | `dismissed` | `all` (default `all`).",
      },
    ],
    responses: [
      jsonOk("`{ ok: true, projectId, choiceCards, cards }`."),
      jsonError(400, "`invalid_project_id`."),
      jsonError(404, "`project_not_found`."),
      ...AUTH_FAILURES,
    ],
  },
  {
    operationId: "listProjectCheckpoints",
    method: "GET",
    path: "/api/projects/{projectId}/checkpoints",
    group: "projects",
    summary: "Checkpoint list for a project",
    description: "HTTP read side of `checkpoint.list`.",
    status: "live",
    auth: LOCAL_SESSION_AUTH,
    parameters: [PROJECT_ID_PARAM, AGENT_ID_QUERY],
    responses: [
      jsonOk("`{ ok: true, projectId, checkpoints }`."),
      jsonError(400, "`invalid_project_id`."),
      jsonError(404, "`project_not_found`."),
      ...AUTH_FAILURES,
    ],
  },
  {
    operationId: "getProjectMergeAuthority",
    method: "GET",
    path: "/api/projects/{projectId}/merge-authority",
    group: "projects",
    summary: "Merge authority policy for a project",
    status: "live",
    auth: LOCAL_SESSION_AUTH,
    parameters: [PROJECT_ID_PARAM],
    responses: [
      jsonOk("`{ ok: true, policy }`."),
      jsonError(400, "`invalid_project_id`."),
      jsonError(404, "`project_not_found`."),
      ...AUTH_FAILURES,
    ],
  },
  {
    operationId: "listProjectSelfReviews",
    method: "GET",
    path: "/api/projects/{projectId}/self-reviews",
    group: "projects",
    summary: "Self-review lessons recorded by agents",
    status: "live",
    auth: LOCAL_SESSION_AUTH,
    parameters: [
      PROJECT_ID_PARAM,
      AGENT_ID_QUERY,
      {
        name: "status",
        in: "query",
        type: "string",
        required: false,
        description: "`active` | `pruned`.",
      },
    ],
    responses: [
      jsonOk("`{ ok: true, reviews }`."),
      jsonError(400, "`invalid_project_id`."),
      jsonError(404, "`project_not_found`."),
      ...AUTH_FAILURES,
    ],
  },
  {
    operationId: "listArtifactVersions",
    method: "GET",
    path: "/api/projects/{projectId}/artifact/versions",
    group: "projects",
    summary: "Version history for one artifact",
    status: "live",
    auth: LOCAL_SESSION_AUTH,
    parameters: [
      PROJECT_ID_PARAM,
      { name: "path", in: "query", type: "string", required: true, description: "Repo-relative artifact path." },
    ],
    responses: [
      jsonOk("`{ ok: true, relativePath, versions }`."),
      jsonError(403, "`forbidden` (path scope or traversal)."),
      jsonError(404, "`not_found`."),
      ...AUTH_FAILURES,
    ],
  },
  {
    operationId: "getProjectArtifact",
    method: "GET",
    path: "/api/projects/{projectId}/artifact",
    group: "projects",
    summary: "Read artifact bytes, with `Range` support",
    description:
      "Serves `plans/`, `artifacts/` and `handoffs/` only. Supports single-range `bytes=` requests (206 + `content-range`, 416 when unsatisfiable) and a sandboxed CSP.",
    status: "live",
    auth: LOCAL_SESSION_AUTH,
    parameters: [
      PROJECT_ID_PARAM,
      { name: "path", in: "query", type: "string", required: true, description: "Repo-relative artifact path." },
      { name: "version", in: "query", type: "string", required: false, description: "Specific artifact version id." },
      { name: "range", in: "header", type: "string", required: false, description: "Single `bytes=` range." },
    ],
    responses: [
      { status: 200, description: "Artifact bytes.", contentType: "application/octet-stream" },
      { status: 206, description: "Partial content for a `Range` request.", contentType: "application/octet-stream" },
      { status: 403, description: "Path outside the allowed artifact scope.", contentType: "text/plain" },
      { status: 404, description: "Project, artifact or version not found.", contentType: "text/plain" },
      { status: 416, description: "Unsatisfiable range (`content-range: bytes */<total>`).", contentType: "text/plain" },
      ...AUTH_FAILURES,
    ],
    streaming: "binary",
  },
  {
    operationId: "headProjectArtifact",
    method: "HEAD",
    path: "/api/projects/{projectId}/artifact",
    group: "projects",
    summary: "Metadata-only artifact probe",
    description:
      "Same containment, scope, version and `ETag` rules as `getProjectArtifact`, with an empty body. Honors `Range` (206) and `If-Range` exactly like `GET`.",
    status: "live",
    auth: LOCAL_SESSION_AUTH,
    parameters: [
      PROJECT_ID_PARAM,
      { name: "path", in: "query", type: "string", required: true, description: "Repo-relative artifact path." },
      { name: "version", in: "query", type: "string", required: false, description: "Specific artifact version id." },
    ],
    responses: [
      {
        status: 200,
        description: "Headers only (`content-type`, `content-length`, `accept-ranges`).",
        contentType: "application/octet-stream",
      },
      { status: 403, description: "Path outside the allowed artifact scope.", contentType: "text/plain" },
      { status: 404, description: "Project, artifact or version not found.", contentType: "text/plain" },
      ...AUTH_FAILURES,
    ],
  },
  {
    operationId: "putProjectArtifact",
    method: "PUT",
    path: "/api/projects/{projectId}/artifact",
    group: "projects",
    summary: "Write artifact content atomically with version history",
    description:
      "Text artifacts (`md`, `txt`, `json`, `svg`) accept `encoding: utf8` up to 2 MiB; images (`png`, `webp`, `jpg`, `jpeg`) accept `encoding: base64` up to 8 MiB.",
    status: "live",
    auth: LOCAL_SESSION_AUTH,
    parameters: [
      PROJECT_ID_PARAM,
      { name: "path", in: "query", type: "string", required: false, description: "Artifact path (body `path` also accepted)." },
    ],
    requestBody: { contentType: "application/json", description: "`{ path?, content, encoding? }`." },
    responses: [
      jsonOk("`{ ok: true, relativePath, sizeBytes, updatedAt, version }`."),
      jsonError(
        400,
        "`invalid_artifact_body` / `invalid_artifact_json` / `missing_artifact_path` / `missing_artifact_content` / encoding mismatch.",
      ),
      jsonError(403, "`path_traversal_blocked` / `artifact_scope_restricted`."),
      jsonError(404, "`project_not_found`."),
      jsonError(413, "`artifact_too_large`."),
      jsonError(415, "`unsupported_artifact_extension`."),
      jsonError(500, "Write error."),
      ...AUTH_FAILURES,
    ],
    emittedTopics: ["project:{projectId}:previews"],
  },
  {
    operationId: "listProjectFiles",
    method: "GET",
    path: "/api/projects/{projectId}/files",
    group: "projects",
    summary: "Safe repo file listing for the in-app browser",
    status: "live",
    auth: LOCAL_SESSION_AUTH,
    parameters: [PROJECT_ID_PARAM, AGENT_ID_QUERY],
    responses: [
      jsonOk("`{ files }`."),
      { status: 400, description: "`Bad Request`.", contentType: "text/plain" },
      { status: 404, description: "`Not found`.", contentType: "text/plain" },
      ...AUTH_FAILURES,
    ],
  },
  {
    operationId: "getProjectFile",
    method: "GET",
    path: "/api/projects/{projectId}/file",
    group: "projects",
    summary: "Read one repo file (scrubbed, size-limited)",
    status: "live",
    auth: LOCAL_SESSION_AUTH,
    parameters: [
      PROJECT_ID_PARAM,
      AGENT_ID_QUERY,
      { name: "path", in: "query", type: "string", required: true, description: "Repo-relative path." },
    ],
    responses: [
      jsonOk("`{ path, content, sizeBytes, truncated }`."),
      { status: 403, description: "`path_traversal_blocked` / `sensitive_path_blocked`.", contentType: "text/plain" },
      { status: 404, description: "`file_not_found`.", contentType: "text/plain" },
      { status: 413, description: "`file_too_large`.", contentType: "text/plain" },
      { status: 415, description: "`binary_file_not_previewable`.", contentType: "text/plain" },
      ...AUTH_FAILURES,
    ],
  },
  {
    operationId: "getProjectDiff",
    method: "GET",
    path: "/api/projects/{projectId}/diff",
    group: "projects",
    summary: "Workspace git diff for the project or agent worktree",
    status: "live",
    auth: LOCAL_SESSION_AUTH,
    parameters: [PROJECT_ID_PARAM, AGENT_ID_QUERY],
    responses: [
      jsonOk("`computeWorkspaceGitDiff()` result."),
      { status: 400, description: "`Bad Request`.", contentType: "text/plain" },
      { status: 404, description: "`Not found`.", contentType: "text/plain" },
      ...AUTH_FAILURES,
    ],
  },

  // --- MCP ----------------------------------------------------------------------------------
  {
    operationId: "callMcpTool",
    method: "POST",
    path: "/api/mcp/{tool}",
    group: "mcp",
    summary: "Invoke one MCP tool with a per-agent scoped token",
    description:
      "Authenticates with a scoped agent token from `engine.resolveMcpToken` or the master session token. A scoped token pins `projectId` / `agentId`; sending a different one is rejected.",
    status: "live",
    auth: ["mcpToken", "bearerAuth", "tokenHeader"],
    parameters: [{ name: "tool", in: "path", type: "string", required: true, description: "MCP tool name." }],
    requestBody: { contentType: "application/json", description: "`{ projectId?, agentId?, args? }`." },
    responses: [
      jsonOk("Tool result."),
      jsonError(400, "`invalid_mcp_tool` / `invalid_mcp_body` / `invalid_mcp_json` / `invalid_mcp_identity` or tool error."),
      jsonError(401, "`unauthorized_mcp_token`."),
      jsonError(403, "`mcp_scope_forbidden`."),
    ],
  },

  // --- Realtime & static --------------------------------------------------------------------
  {
    operationId: "wsUpgrade",
    method: "GET",
    path: "/ws",
    group: "realtime",
    summary: "WebSocket upgrade for events, snapshots and commands",
    description:
      "Auth is evaluated before upgrading. The `bf_session` cookie only counts when the request is same-origin with the daemon, so a browser cannot set a header and a cross-origin custom UI must use the `wsTicket` scheme (or a token query param) instead. Frames are capped at 64 KiB, `subscribe` topics are validated against the subscription schema and a socket may hold at most 32 topics; anything else is answered with an error `ack`.",
    status: "live",
    auth: ["bearerAuth", "tokenHeader", "sessionCookie", "wsTicket"],
    parameters: [
      {
        name: "sec-websocket-protocol",
        in: "header",
        type: "string",
        required: false,
        description: "Reserved: `bf.token.<token>` subprotocol auth.",
      },
    ],
    responses: [
      { status: 101, description: "Switching protocols.", contentType: "text/plain" },
      { status: 400, description: "`WebSocket upgrade failed`.", contentType: "text/plain" },
      { status: 401, description: "`Unauthorized`.", contentType: "text/plain" },
      { status: 403, description: "Host/Origin rejected by the loopback origin gate.", contentType: "text/plain" },
    ],
    streaming: "websocket",
    emittedTopics: WS_TOPIC_PATTERNS,
  },
];

// ---------------------------------------------------------------------------------------------
// WebSocket protocol catalog
// ---------------------------------------------------------------------------------------------

export interface WsTopicDefinition {
  readonly pattern: WsTopicPattern;
  readonly scope: "global" | "project" | "bot";
  readonly summary: string;
  readonly snapshot: string;
  readonly eventTypes: readonly string[];
}

export const WS_TOPIC_CATALOG: readonly WsTopicDefinition[] = [
  {
    pattern: "global:status",
    scope: "global",
    summary: "Daemon-wide status, projects, agents and providers.",
    snapshot: "`{ status, projects, agents, goals?, providers }`",
    eventTypes: [
      "status.updated",
      "project.created",
      "project.updated",
      "agent.spawned",
      "agent.status",
      "config.updated",
      "permission.requested",
      "permission.resolved",
      "memory.l1.updated",
    ],
  },
  {
    pattern: "global:selfmod",
    scope: "global",
    summary: "Self-modification proposals and their lifecycle.",
    snapshot: "`{ proposals }`",
    eventTypes: ["selfmod.updated"],
  },
  {
    pattern: "chat:meta",
    scope: "global",
    summary: "Orchestrator chat stream, thought deltas and choice cards.",
    snapshot: "`{ messages, cards?, choiceCards? }`",
    eventTypes: [
      "chat.delta",
      "chat.thought",
      "chat.message",
      "chat.artifact_card",
      "choice_card.created",
      "choice_card.updated",
    ],
  },
  {
    pattern: "project:{projectId}:board",
    scope: "project",
    summary: "Task board, agents, goals and locked decisions for one project.",
    snapshot: "`{ tasks, agents, goals, decisions }`",
    eventTypes: [
      "task.created",
      "task.updated",
      "board.updated",
      "decision.locked",
      "decision.superseded",
      "agent.spawned",
      "goal.reported",
      "task.merge_failed",
    ],
  },
  {
    pattern: "project:{projectId}:previews",
    scope: "project",
    summary: "Artifact previews and annotations for one project.",
    snapshot: "`{ artifacts, annotations }`",
    eventTypes: ["annotation.created", "annotation.updated", "artifact.updated"],
  },
  {
    pattern: "project:{projectId}:debates",
    scope: "project",
    summary: "Debates, their messages and verification results.",
    snapshot: "`{ debates, messagesByDebate, verifications }`",
    eventTypes: ["debate.updated", "debate.message", "verification.completed"],
  },
  {
    pattern: "bot:{botId}:timeline",
    scope: "bot",
    summary: "Per-agent timeline of messages and tool activity.",
    snapshot: "`{ timeline }`",
    eventTypes: ["timeline.delta", "timeline.item", "agent.status", "permission.requested", "permission.resolved"],
  },
];

export interface WsFrameField {
  readonly name: string;
  readonly type: string;
  readonly description: string;
}

export interface WsFrameDefinition {
  readonly kind: string;
  readonly summary: string;
  readonly fields: readonly WsFrameField[];
}

export const WS_INBOUND_FRAMES: readonly WsFrameDefinition[] = [
  {
    kind: "ping",
    summary: "Client heartbeat; the server answers `pong` with the same `ts`.",
    fields: [{ name: "ts", type: "number", description: "Client timestamp, echoed back." }],
  },
  {
    kind: "subscribe",
    summary: "Subscribe to a topic; the server replies with a `snapshot` frame, or replays from `afterSeq`.",
    fields: [
      { name: "topic", type: "SubscriptionTopic", description: "Topic pattern with ids substituted." },
      {
        name: "afterSeq",
        type: "number",
        description:
          "Highest `seq` the client already holds. The server replays buffered events above it, or answers `gap` (plus a fresh snapshot) when that window was evicted.",
      },
    ],
  },
  {
    kind: "unsubscribe",
    summary: "Stop receiving events for a topic.",
    fields: [{ name: "topic", type: "SubscriptionTopic", description: "Topic to drop." }],
  },
  {
    kind: "command",
    summary: "Execute one `RpcCommand`; answered with an `ack` frame.",
    fields: [{ name: "payload", type: "RpcCommand", description: "One of the 50 command variants." }],
  },
];

export const WS_OUTBOUND_FRAMES: readonly WsFrameDefinition[] = [
  {
    kind: "pong",
    summary: "Heartbeat reply.",
    fields: [{ name: "ts", type: "number", description: "Echoed client timestamp." }],
  },
  {
    kind: "ack",
    summary: "Command result.",
    fields: [
      { name: "commandId", type: "string", description: "Echoed command id." },
      { name: "ok", type: "boolean", description: "Whether the command succeeded." },
      { name: "result", type: "unknown (optional)", description: "Command result payload." },
      { name: "error", type: "string (optional)", description: "Scrubbed error message." },
    ],
  },
  {
    kind: "snapshot",
    summary: "Full topic state, sent on subscribe, stamped with the topic's current monotonic `seq`.",
    fields: [
      { name: "topic", type: "SubscriptionTopic", description: "Topic the snapshot covers." },
      { name: "data", type: "unknown", description: "Snapshot payload; shape depends on the topic." },
      { name: "seq", type: "number", description: "Cursor for subsequent `event` frames." },
    ],
  },
  {
    kind: "event",
    summary: "Incremental topic update with a monotonic `seq`.",
    fields: [
      { name: "topic", type: "SubscriptionTopic", description: "Topic the event belongs to." },
      { name: "eventType", type: "string", description: "Dotted event name, e.g. `task.updated`." },
      { name: "data", type: "unknown", description: "Event payload." },
      { name: "seq", type: "number", description: "Globally monotonic sequence number." },
    ],
  },
  {
    kind: "gap",
    summary: "Replay window missed; the client must resync from the snapshot that follows.",
    fields: [
      { name: "topic", type: "SubscriptionTopic", description: "Topic whose history was evicted." },
      { name: "fromSeq", type: "number", description: "First missing seq (inclusive)." },
      { name: "toSeq", type: "number", description: "Last missing seq (inclusive)." },
    ],
  },
];

/** The `/ws` protocol as one object: topics, both frame directions and replay semantics. */
export const WS_PROTOCOL_CATALOG = {
  path: "/ws",
  topics: WS_TOPIC_CATALOG,
  inboundFrames: WS_INBOUND_FRAMES,
  outboundFrames: WS_OUTBOUND_FRAMES,
  replay: {
    bufferPerTopic: 500,
    endpoint: "/api/events/replay",
    cursorField: "seq",
    gapBehaviour: "On an unrecoverable window the server returns a gap instead of partial events.",
  },
} as const;

const TOPIC_ID_PARAM: Partial<Record<WsTopicPattern, string>> = {
  "project:{projectId}:board": "projectId",
  "project:{projectId}:previews": "projectId",
  "project:{projectId}:debates": "projectId",
  "bot:{botId}:timeline": "botId",
};

/** Substitute ids into a topic pattern; throws when a required id is missing. */
export function fillTopicPattern(pattern: WsTopicPattern, params: Record<string, string>): string {
  const required = TOPIC_ID_PARAM[pattern];
  if (!required) return pattern;
  const value = params[required];
  if (!value) throw new Error(`ws_topic_param_required:${required}`);
  return pattern.replace(`{${required}}`, value);
}

// ---------------------------------------------------------------------------------------------
// RPC command catalog (all 50 RpcCommandSchema variants)
// ---------------------------------------------------------------------------------------------

export type RpcCommandCategory =
  | "chat"
  | "project"
  | "agent"
  | "task"
  | "decision"
  | "memory"
  | "checkpoint"
  | "debate"
  | "annotation"
  | "session"
  | "selfmod"
  | "config"
  | "approval"
  | "choice_card"
  | "design"
  | "team_template"
  | "inbox"
  | "system";

export type RpcFieldType = "string" | "number" | "boolean" | "object" | "array" | "null";

export interface RpcCommandField {
  readonly name: string;
  readonly type: RpcFieldType;
  readonly required: boolean;
  readonly description: string;
}

export interface RpcCommandInput {
  readonly type: RpcCommand["type"];
  readonly category: RpcCommandCategory;
  readonly description: string;
  /** Command-specific fields; `commandId` is an implicit envelope field on every command. */
  readonly fields: readonly RpcCommandField[];
  readonly emittedTopics: readonly WsTopicPattern[];
}

export interface RpcCommandDefinition extends RpcCommandInput {
  readonly requiredFields: readonly string[];
  readonly optionalFields: readonly string[];
}

function field(name: string, type: RpcFieldType, required: boolean, description: string): RpcCommandField {
  return { name, type, required, description };
}

const RPC_COMMAND_INPUTS = {
  "chat.send": {
    category: "chat",
    description: "Send a user chat message to the orchestrator.",
    fields: [
      field("text", "string", true, "Message body."),
      field("projectId", "string", false, "Scope the turn to a project."),
      field("reasoningEffort", "string", false, "`low` | `medium` | `high` | `max`."),
      field("autonomyLevel", "string", false, "`spec` | `low` | `medium` | `high`."),
    ],
    emittedTopics: ["chat:meta", "global:status"],
  },
  "project.create": {
    category: "project",
    description: "Create a project workspace.",
    fields: [
      field("name", "string", true, "Display name."),
      field("slug", "string", false, "Explicit slug."),
      field("externalRepoPath", "string", false, "Adopt an existing repo instead of scaffolding one."),
      field("seedDemoArtifacts", "boolean", false, "Seed demo plans/artifacts."),
      field("verifyChecks", "array", false, "Initial verification checks."),
    ],
    emittedTopics: ["global:status", "project:{projectId}:board"],
  },
  "project.archive": {
    category: "project",
    description: "Change a project's lifecycle status.",
    fields: [
      field("projectId", "string", true, "Project id."),
      field("status", "string", true, "`active` | `paused` | `archived`."),
    ],
    emittedTopics: ["global:status"],
  },
  "bot.spawn": {
    category: "agent",
    description: "Spawn an agent with a provider and model.",
    fields: [
      field("projectId", "string", true, "Project id."),
      field("name", "string", true, "Agent name."),
      field("scope", "string", false, "`global` | `project` | `peer` | `sidekick` | `verifier` (default `peer`)."),
      field("provider", "string", false, "Provider key."),
      field("model", "string", false, "Model id."),
      field("taskId", "string", false, "Task to bind the agent to."),
      field("parentAgentId", "string", false, "Parent agent for sidekicks."),
      field("autonomyLevel", "string", false, "`spec` | `low` | `medium` | `high`."),
      field("reasoningEffort", "string", false, "`low` | `medium` | `high` | `max`."),
    ],
    emittedTopics: ["global:status", "project:{projectId}:board"],
  },
  "bot.pause": {
    category: "agent",
    description: "Pause an agent without ending its session.",
    fields: [field("agentId", "string", true, "Agent id.")],
    emittedTopics: ["global:status", "bot:{botId}:timeline"],
  },
  "bot.stop": {
    category: "agent",
    description: "Stop an agent session.",
    fields: [
      field("agentId", "string", true, "Agent id."),
      field("initiatedBy", "string", false, "`user` | `agent`."),
      field("requestedByAgentId", "string", false, "Agent that requested the stop."),
      field("reason", "string", false, "Reason, max 1000 chars."),
    ],
    emittedTopics: ["global:status", "bot:{botId}:timeline"],
  },
  "bot.resume": {
    category: "agent",
    description: "Resume a paused agent.",
    fields: [field("agentId", "string", true, "Agent id.")],
    emittedTopics: ["global:status", "bot:{botId}:timeline"],
  },
  "bot.update_model": {
    category: "agent",
    description: "Switch an agent to another provider/model.",
    fields: [
      field("agentId", "string", true, "Agent id."),
      field("provider", "string", true, "Provider key."),
      field("model", "string", true, "Model id."),
      field("initiatedBy", "string", false, "`user` | `agent`."),
      field("requestedByAgentId", "string", false, "Agent that requested the swap."),
      field("reason", "string", false, "Reason, max 1000 chars."),
    ],
    emittedTopics: ["global:status", "bot:{botId}:timeline"],
  },
  "bot.message": {
    category: "agent",
    description: "Deliver a direct message to an agent.",
    fields: [
      field("projectId", "string", true, "Project id."),
      field("agentId", "string", true, "Recipient agent id."),
      field("message", "string", true, "Message body."),
      field("senderAgentId", "string", false, "Sending agent, when not the user."),
      field("senderRole", "string", false, "`user` | `orchestrator`."),
    ],
    emittedTopics: ["bot:{botId}:timeline"],
  },
  "permission.respond": {
    category: "approval",
    description: "Answer an agent permission request.",
    fields: [
      field("permissionId", "string", true, "Permission request id."),
      field("decision", "string", true, "`allow_once` | `allow_session` | `deny`."),
    ],
    emittedTopics: ["global:status", "bot:{botId}:timeline"],
  },
  "steer.submit": {
    category: "chat",
    description: "Submit a steering message mid-run.",
    fields: [
      field("projectId", "string", true, "Project id."),
      field("message", "string", true, "Steering text."),
      field("reasoningEffort", "string", false, "`low` | `medium` | `high` | `max`."),
      field("autonomyLevel", "string", false, "`spec` | `low` | `medium` | `high`."),
    ],
    emittedTopics: ["chat:meta", "global:status"],
  },
  "task.create": {
    category: "task",
    description: "Create a board task.",
    fields: [
      field("projectId", "string", true, "Project id."),
      field("title", "string", true, "Task title."),
      field("specMd", "string", false, "Markdown spec (default empty)."),
      field("priority", "number", false, "1-5 (default 3)."),
      field("dependsOn", "array", false, "Task ids this task waits on."),
    ],
    emittedTopics: ["project:{projectId}:board"],
  },
  "task.dispatch": {
    category: "task",
    description: "Dispatch a task to an agent, optionally autonomously.",
    fields: [
      field("projectId", "string", true, "Project id."),
      field("taskId", "string", true, "Task id."),
      field("agentId", "string", false, "Assignee."),
      field("autonomous", "boolean", false, "Run without further approval."),
    ],
    emittedTopics: ["project:{projectId}:board", "bot:{botId}:timeline"],
  },
  "task.verify": {
    category: "task",
    description: "Run verification checks for a task.",
    fields: [
      field("projectId", "string", true, "Project id."),
      field("taskId", "string", true, "Task id."),
      field("checks", "array", false, "Check names, max 8."),
    ],
    emittedTopics: ["project:{projectId}:board", "project:{projectId}:debates"],
  },
  "task.merge": {
    category: "task",
    description: "Merge an agent worktree into the project branch.",
    fields: [
      field("projectId", "string", true, "Project id."),
      field("taskId", "string", true, "Task id."),
      field("strategy", "string", false, "`squash` | `merge_commit` (default `squash`)."),
      field("commitMessage", "string", false, "Commit message override."),
      field("overrideReason", "string", false, "Reason when overriding merge authority."),
    ],
    emittedTopics: ["project:{projectId}:board", "global:status"],
  },
  "annotation.create": {
    category: "annotation",
    description: "Attach a UI annotation to an artifact or widget.",
    fields: [
      field("projectId", "string", true, "Project id."),
      field("anchor", "object", true, "Doc/image/model3d annotation anchor."),
      field("comment", "string", true, "Annotation text."),
      field("snapshotDataUrl", "string", false, "Inline screenshot, max 2.5 MB."),
      field("requestFixNow", "boolean", false, "Ask an agent to fix immediately (default true)."),
    ],
    emittedTopics: ["project:{projectId}:previews"],
  },
  "annotation.resolve": {
    category: "annotation",
    description: "Change an annotation's status.",
    fields: [
      field("annotationId", "string", true, "Annotation id."),
      field("status", "string", true, "Annotation status."),
    ],
    emittedTopics: ["project:{projectId}:previews"],
  },
  "session.resolve_unknown": {
    category: "session",
    description: "Resolve an admission whose session outcome is unknown.",
    fields: [
      field("admissionId", "string", true, "Admission id."),
      field("expectedGeneration", "number", true, "Generation observed by the caller."),
    ],
    emittedTopics: ["global:status"],
  },
  "debate.open": {
    category: "debate",
    description: "Open a multi-agent debate.",
    fields: [
      field("projectId", "string", true, "Project id."),
      field("taskId", "string", false, "Related task."),
      field("topic", "string", true, "Debate topic, max 200 chars."),
      field("reason", "string", true, "Why a debate is needed, max 1000 chars."),
      field("participantAgentIds", "array", true, "1-6 participant agent ids."),
      field("maxRounds", "number", false, "1-10 rounds."),
    ],
    emittedTopics: ["project:{projectId}:debates"],
  },
  "debate.post": {
    category: "debate",
    description: "Post an agent position into a debate.",
    fields: [
      field("debateId", "string", true, "Debate id."),
      field("agentId", "string", true, "Posting agent."),
      field("position", "string", true, "Position, max 4000 chars."),
      field("evidence", "string", false, "Supporting evidence, max 4000 chars."),
    ],
    emittedTopics: ["project:{projectId}:debates"],
  },
  "debate.resolve": {
    category: "debate",
    description: "Resolve a debate with a decision.",
    fields: [
      field("debateId", "string", true, "Debate id."),
      field("decision", "string", true, "Decision text, max 4000 chars."),
      field("resolvedByAgentId", "string", false, "Resolving agent."),
    ],
    emittedTopics: ["project:{projectId}:debates"],
  },
  "selfmod.propose": {
    category: "selfmod",
    description: "Stage a plugin or config-patch self-modification.",
    fields: [
      field("kind", "string", true, "`plugin` | `config_patch`."),
      field("targetId", "string", true, "Target id, max 64 chars."),
      field("title", "string", true, "Title, max 160 chars."),
      field("rationale", "string", true, "Rationale, max 2000 chars."),
      field("content", "string", true, "Proposed content, max 200 KB."),
      field("authorAgentId", "string", false, "Proposing agent."),
      field("autoVerify", "boolean", false, "Verify on propose (default false)."),
    ],
    emittedTopics: ["global:selfmod", "global:status"],
  },
  "selfmod.verify": {
    category: "selfmod",
    description: "Verify a staged self-modification proposal.",
    fields: [field("proposalId", "string", true, "Proposal id.")],
    emittedTopics: ["global:selfmod", "global:status"],
  },
  "selfmod.promote": {
    category: "selfmod",
    description: "Promote a verified proposal.",
    fields: [field("proposalId", "string", true, "Proposal id.")],
    emittedTopics: ["global:selfmod", "global:status"],
  },
  "selfmod.rollback": {
    category: "selfmod",
    description: "Roll back a promoted proposal.",
    fields: [
      field("proposalId", "string", true, "Proposal id."),
      field("reason", "string", false, "Rollback reason, max 500 chars."),
    ],
    emittedTopics: ["global:selfmod", "global:status"],
  },
  "config.update": {
    category: "config",
    description: "Patch the daemon configuration with a JSON merge payload.",
    fields: [field("patchJson", "string", true, "JSON patch document as a string.")],
    emittedTopics: ["global:status"],
  },
  "routing.set_override": {
    category: "project",
    description: "Pin a routing intent to a provider/model target.",
    fields: [
      field("projectId", "string", true, "Project id."),
      field("intent", "string", true, "Routing intent key."),
      field("target", "object", true, "`RouteTarget` or null to clear."),
    ],
    emittedTopics: ["global:status"],
  },
  "memory.l1.get": {
    category: "memory",
    description: "Read an L1 memory file.",
    fields: [
      field("target", "string", true, "`user` | `global` | `project`."),
      field("projectId", "string", false, "Required for the project target."),
    ],
    emittedTopics: [],
  },
  "memory.l1.update": {
    category: "memory",
    description: "Replace an L1 memory file.",
    fields: [
      field("target", "string", true, "`user` | `global` | `project`."),
      field("projectId", "string", false, "Required for the project target."),
      field("content", "string", true, "New file content."),
    ],
    emittedTopics: ["global:status"],
  },
  "checkpoint.list": {
    category: "checkpoint",
    description: "List checkpoints for a project or agent.",
    fields: [
      field("projectId", "string", true, "Project id."),
      field("agentId", "string", false, "Restrict to one agent."),
    ],
    emittedTopics: [],
  },
  "checkpoint.rollback": {
    category: "checkpoint",
    description: "Roll a project back to a checkpoint.",
    fields: [
      field("projectId", "string", true, "Project id."),
      field("checkpointId", "string", true, "Checkpoint id."),
    ],
    emittedTopics: ["global:status", "project:{projectId}:board"],
  },
  "inbox.dismiss": {
    category: "inbox",
    description: "Dismiss an operator inbox notice.",
    fields: [field("noticeId", "string", true, "Notice id.")],
    emittedTopics: ["global:status"],
  },
  "decision.lock": {
    category: "decision",
    description: "Lock a decision into the ledger and Plan.md.",
    fields: [
      field("projectId", "string", true, "Project id."),
      field("title", "string", true, "Title, max 200 chars."),
      field("summary", "string", true, "Summary, max 4000 chars."),
      field("category", "string", false, "Category, max 64 chars."),
      field("tags", "array", false, "Up to 16 tags."),
      field("sourceKind", "string", false, "Decision source kind."),
      field("sourceMessageId", "string", false, "Originating chat message."),
      field("sourceWidgetId", "string", false, "Originating widget."),
      field("sourceAnnotationId", "string", false, "Originating annotation."),
      field("artifactSnippet", "string", false, "Artifact excerpt, max 64000 chars."),
      field("userComments", "string", false, "User comments, max 4000 chars."),
      field("createdBy", "string", false, "Author, max 128 chars."),
    ],
    emittedTopics: ["project:{projectId}:board"],
  },
  "decision.supersede": {
    category: "decision",
    description: "Supersede a locked decision with a new one.",
    fields: [
      field("projectId", "string", true, "Project id."),
      field("decisionId", "string", true, "`DEC-<digits>` of the superseded decision."),
      field("newTitle", "string", false, "Replacement title."),
      field("newSummary", "string", true, "Replacement summary."),
      field("category", "string", false, "Category."),
      field("tags", "array", false, "Up to 16 tags."),
      field("artifactSnippet", "string", false, "Artifact excerpt."),
      field("userComments", "string", false, "User comments."),
      field("createdBy", "string", false, "Author."),
    ],
    emittedTopics: ["project:{projectId}:board"],
  },
  "decision.list": {
    category: "decision",
    description: "List decisions for a project.",
    fields: [
      field("projectId", "string", true, "Project id."),
      field("includeSuperseded", "boolean", false, "Include superseded entries."),
    ],
    emittedTopics: [],
  },
  "decision.conflict.open": {
    category: "decision",
    description: "Raise a conflict against a locked decision.",
    fields: [
      field("projectId", "string", true, "Project id."),
      field("decisionId", "string", true, "`DEC-<digits>` under conflict."),
      field("decisionTitle", "string", false, "Cached title."),
      field("agentId", "string", false, "Raising agent."),
      field("taskId", "string", false, "Related task."),
      field("reason", "string", true, "Conflict reason, max 2000 chars."),
      field("proposedAlternative", "string", true, "Alternative, max 2000 chars."),
      field("tradeOffSummary", "string", true, "Trade-offs, max 2000 chars."),
    ],
    emittedTopics: ["project:{projectId}:board"],
  },
  "decision.conflict.resolve": {
    category: "decision",
    description: "Resolve a decision conflict.",
    fields: [
      field("projectId", "string", true, "Project id."),
      field("conflictId", "string", true, "Conflict id."),
      field("resolution", "string", true, "`keep_exact` | `adjust_decision` | `discuss`."),
      field("note", "string", false, "Note, max 2000 chars."),
      field("adjustedSummary", "string", false, "Adjusted decision summary."),
    ],
    emittedTopics: ["project:{projectId}:board"],
  },
  "approval.respond": {
    category: "approval",
    description: "Approve or deny a cost approval.",
    fields: [
      field("approvalId", "string", true, "Approval id."),
      field("decision", "string", true, "`approve` | `deny`."),
      field("note", "string", false, "Note, max 1000 chars."),
    ],
    emittedTopics: ["global:status"],
  },
  "project.set_merge_authority": {
    category: "project",
    description: "Configure who may merge for a project.",
    fields: [
      field("projectId", "string", true, "Project id."),
      field("mode", "string", true, "`review_team` | `single_bot` | `pm` | `manual`."),
      field("autoMergeOnPass", "boolean", false, "Merge when checks pass (default true)."),
      field("requireCleanChecks", "boolean", false, "Require clean checks (default true)."),
      field("updatedBy", "string", false, "`setup` | `main_agent` | `operator`."),
    ],
    emittedTopics: ["global:status"],
  },
  "bot.self_review.record": {
    category: "agent",
    description: "Record a self-review lesson for an agent.",
    fields: [
      field("projectId", "string", true, "Project id."),
      field("agentId", "string", true, "Agent id."),
      field("category", "string", false, "`failure_mode` | `style` | `verification` | `tooling`."),
      field("lesson", "string", true, "Lesson, 4-600 chars."),
      field("severity", "string", false, "`low` | `medium` | `high`."),
    ],
    emittedTopics: ["bot:{botId}:timeline"],
  },
  "bot.self_review.prune": {
    category: "agent",
    description: "Prune an obsolete self-review lesson.",
    fields: [
      field("reviewId", "string", true, "Review id."),
      field("prunedBy", "string", false, "Actor, max 80 chars."),
      field("reason", "string", false, "Reason, max 300 chars."),
    ],
    emittedTopics: ["bot:{botId}:timeline"],
  },
  "choice_card.create": {
    category: "choice_card",
    description: "Emit a choice card for the operator.",
    fields: [
      field("projectId", "string", false, "Project id."),
      field("agentId", "string", false, "Authoring agent."),
      field("title", "string", true, "Title, max 160 chars."),
      field("prompt", "string", true, "Prompt, max 2000 chars."),
      field("category", "string", false, "Category, max 64 chars."),
      field("multiSelect", "boolean", false, "Allow multiple selections."),
      field("sprintId", "string", false, "Design sprint id."),
      field("sprintStep", "string", false, "`layout` | `typography` | `surfaces` | `buttons` | `data`."),
      field("sprintStepIndex", "number", false, "0-5."),
      field("sprintTotalSteps", "number", false, "1-5."),
      field("options", "array", true, "2-6 choice options."),
    ],
    emittedTopics: ["chat:meta"],
  },
  "choice_card.respond": {
    category: "choice_card",
    description: "Answer a choice card.",
    fields: [
      field("cardId", "string", true, "Card id."),
      field("selectedOptionIds", "array", true, "1-8 selected option ids."),
      field("commentsByOption", "object", false, "Per-option comments."),
      field("customReply", "string", false, "Free-form reply, max 4000 chars."),
      field("frozenSnapshots", "object", false, "Frozen preview snapshots per option."),
    ],
    emittedTopics: ["chat:meta"],
  },
  "design_sprint.start": {
    category: "design",
    description: "Start a five-step design sprint on choice cards.",
    fields: [
      field("projectId", "string", false, "Project id."),
      field("title", "string", false, "Sprint title, max 160 chars."),
    ],
    emittedTopics: ["chat:meta"],
  },
  "idea.brainstorm": {
    category: "design",
    description: "Ask the orchestrator to brainstorm ideas.",
    fields: [
      field("prompt", "string", true, "Brainstorm prompt, max 4000 chars."),
      field("projectId", "string", false, "Project id."),
    ],
    emittedTopics: ["chat:meta"],
  },
  "system.profile.apply_recommended": {
    category: "system",
    description: "Apply the machine profile's recommended defaults.",
    fields: [],
    emittedTopics: ["global:status"],
  },
  "team_template.save": {
    category: "team_template",
    description: "Save a team template.",
    fields: [
      field("name", "string", true, "Template name, max 120 chars."),
      field("description", "string", false, "Description, max 600 chars."),
      field("sourceProjectId", "string", false, "Capture members from this project."),
      field("members", "array", false, "1-8 explicit members."),
    ],
    emittedTopics: ["global:status"],
  },
  "team_template.instantiate": {
    category: "team_template",
    description: "Instantiate a saved team template into a project.",
    fields: [
      field("templateId", "string", true, "Template id."),
      field("projectId", "string", true, "Target project."),
      field("namePrefix", "string", false, "Agent name prefix, max 32 chars."),
    ],
    emittedTopics: ["global:status"],
  },
  "task.pm_approve_merge": {
    category: "task",
    description: "PM sign-off for a task merge.",
    fields: [
      field("projectId", "string", true, "Project id."),
      field("taskId", "string", true, "Task id."),
      field("approvedBy", "string", false, "Approver, max 80 chars."),
      field("note", "string", false, "Note, max 400 chars."),
    ],
    emittedTopics: ["project:{projectId}:board", "global:status"],
  },
  "team_template.delete": {
    category: "team_template",
    description: "Delete a team template.",
    fields: [field("templateId", "string", true, "Template id.")],
    emittedTopics: ["global:status"],
  },
} satisfies Record<RpcCommand["type"], Omit<RpcCommandInput, "type">>;

/** `commandId` is required on every command and is not repeated in each field list. */
const RPC_ENVELOPE_FIELDS: readonly string[] = ["commandId"];

export const RPC_COMMAND_CATALOG: readonly RpcCommandDefinition[] = Object.entries(RPC_COMMAND_INPUTS).map(
  ([type, input]) => ({
    type: type as RpcCommand["type"],
    category: input.category,
    description: input.description,
    fields: input.fields,
    emittedTopics: input.emittedTopics,
    requiredFields: [...RPC_ENVELOPE_FIELDS, ...input.fields.filter((item) => item.required).map((item) => item.name)],
    optionalFields: input.fields.filter((item) => !item.required).map((item) => item.name),
  }),
);

export const RPC_COMMAND_TYPES: readonly string[] = RPC_COMMAND_CATALOG.map((definition) => definition.type);

export const RPC_COMMAND_CATEGORY_COUNTS: Readonly<Record<string, number>> = RPC_COMMAND_CATALOG.reduce<
  Record<string, number>
>((acc, definition) => {
  acc[definition.category] = (acc[definition.category] ?? 0) + 1;
  return acc;
}, {});

export function findRpcCommand(type: string): RpcCommandDefinition | undefined {
  return RPC_COMMAND_CATALOG.find((definition) => definition.type === type);
}

// ---------------------------------------------------------------------------------------------
// OpenAPI 3.1.0 document
// ---------------------------------------------------------------------------------------------

/** Loose JSON Schema shape; the document is consumed by codegen tools, not by this module. */
export type JsonSchema = Record<string, unknown>;

export interface OpenApiDocument {
  openapi: "3.1.0";
  info: { title: string; version: string; description: string };
  servers: { url: string; description: string }[];
  tags: { name: string; description: string }[];
  components: {
    securitySchemes: Record<string, JsonSchema>;
    schemas: Record<string, JsonSchema>;
  };
  paths: Record<string, Record<string, unknown>>;
  "x-bot-factory-ws": unknown;
  "x-bot-factory-commands": unknown;
  "x-bot-factory-reserved-routes": unknown;
}

export const API_VERSION = "1.0.0";

export const API_SECURITY_SCHEMES: Readonly<Record<string, JsonSchema>> = {
  bearerAuth: {
    type: "http",
    scheme: "bearer",
    description: "`Authorization: Bearer <session token>`. Works from any loopback origin.",
  },
  tokenHeader: {
    type: "apiKey",
    in: "header",
    name: "x-bf-token",
    description: "Session token in `x-bf-token`. Takes precedence over `Authorization`.",
  },
  sessionCookie: {
    type: "apiKey",
    in: "cookie",
    name: "bf_session",
    description:
      "HMAC-signed cookie issued by `POST /api/auth/session` or `GET /?token=`. `HttpOnly; SameSite=Strict`, so it is never sent cross-site, and it authenticates only a same-origin request: a cross-origin loopback origin gets no `access-control-allow-credentials` and must use `bearerAuth` / `tokenHeader` (`wsTicket` for `/ws`) instead.",
  },
  wsTicket: {
    type: "apiKey",
    in: "query",
    name: "ticket",
    description:
      "Short-lived, single-use ticket from `POST /api/auth/ws-ticket`, sent as `/ws?ticket=<ticket>`; the upgrade deletes it. The endpoint answers `429` once 256 tickets are live.",
  },
  mcpToken: {
    type: "http",
    scheme: "bearer",
    description: "Per-agent scoped MCP token from `engine.resolveMcpToken`; pins project and agent scope.",
  },
};

const TAG_DESCRIPTIONS: Readonly<Record<ApiRouteGroup, string>> = {
  auth: "Session bootstrap and credential exchange.",
  system: "Health, configuration, machine profile, quota telemetry and discovery.",
  rpc: "Generic orchestration surface: snapshots and the 50-command RPC union.",
  realtime: "WebSocket upgrade and event replay.",
  secrets: "Env-file secret management (values never returned).",
  memory: "L1 memory files and long-term facts.",
  browser: "Surveillance grid sessions, CDP probes and variant slots.",
  desktop: "Computer-use consent, accessibility snapshots and desktop actions.",
  terminal: "PTY sessions, chunk streaming and scoped command execution.",
  projects: "Decisions, checkpoints, self-reviews, artifacts and repo browsing.",
  mcp: "Scoped MCP tool invocation.",
  static: "Static web UI bundle.",
};

function jsonSchemaForFieldType(type: RpcFieldType): JsonSchema {
  switch (type) {
    case "string":
      return { type: "string" };
    case "number":
      return { type: "number" };
    case "boolean":
      return { type: "boolean" };
    case "array":
      return { type: "array", items: {} };
    case "object":
      return { type: "object", additionalProperties: true };
    case "null":
      return { type: "null" };
    default:
      return {};
  }
}

function buildRpcCommandSchema(definition: RpcCommandDefinition): JsonSchema {
  const properties: Record<string, JsonSchema> = {
    commandId: { type: "string", description: "Client-generated command id, echoed in the ack." },
    type: { const: definition.type },
  };
  for (const item of definition.fields) {
    properties[item.name] = { ...jsonSchemaForFieldType(item.type), description: item.description };
  }
  return {
    type: "object",
    description: definition.description,
    properties,
    required: definition.requiredFields,
    additionalProperties: true,
  };
}

function buildRpcCommandUnionSchema(): JsonSchema {
  return {
    title: "RpcCommand",
    description: "Discriminated union over the 50 daemon commands; the discriminator is `type`.",
    oneOf: RPC_COMMAND_CATALOG.map(buildRpcCommandSchema),
  };
}

function buildParameters(route: ApiRouteDefinition): JsonSchema[] {
  return (route.parameters ?? []).map((parameter) => ({
    name: parameter.name,
    in: parameter.in,
    required: parameter.required,
    description: parameter.description,
    schema: { type: parameter.type },
  }));
}

function responseSchemaFor(contentType: string): JsonSchema {
  if (contentType === "application/json") return { type: "object", additionalProperties: true };
  return { type: "string" };
}

function buildResponses(route: ApiRouteDefinition): Record<string, unknown> {
  const responses: Record<string, unknown> = {};
  for (const response of route.responses) {
    const key = String(response.status);
    // Several catalog entries can share a status (e.g. multiple 400 causes); keep the first.
    if (responses[key]) continue;
    responses[key] = {
      description: response.description,
      content: { [response.contentType]: { schema: responseSchemaFor(response.contentType) } },
    };
  }
  return responses;
}

function buildOperation(route: ApiRouteDefinition): JsonSchema {
  const operation: JsonSchema = {
    operationId: route.operationId,
    summary: route.summary,
    tags: [route.group],
    responses: buildResponses(route),
    security: route.auth.filter((scheme) => scheme !== "none").map((scheme) => ({ [scheme]: [] })),
  };
  if (route.description) operation.description = route.description;

  const parameters = buildParameters(route);
  if (parameters.length > 0) operation.parameters = parameters;

  if (route.requestBody) {
    const bodySchema = route.requestBody.schemaRef
      ? { $ref: `#/components/schemas/${route.requestBody.schemaRef}` }
      : { type: "object", additionalProperties: true };
    operation.requestBody = {
      required: route.method !== "DELETE",
      description: route.requestBody.description,
      content: { [route.requestBody.contentType]: { schema: bodySchema } },
    };
  }

  if (route.streaming === "sse") operation["x-bot-factory-streaming"] = "sse";
  if (route.streaming === "binary") operation["x-bot-factory-streaming"] = "binary";
  if (route.streaming === "websocket") operation["x-bot-factory-protocol"] = "websocket";
  if (route.emittedTopics && route.emittedTopics.length > 0) {
    operation["x-bot-factory-emitted-topics"] = route.emittedTopics;
  }
  return operation;
}

/** Routes the daemon dispatches today. */
export function listLiveRoutes(): readonly ApiRouteDefinition[] {
  return API_ROUTE_CATALOG.filter((route) => route.status === "live");
}

/** Routes whose slot is defined but whose handler is not wired yet. */
export function listReservedRoutes(): readonly ApiRouteDefinition[] {
  return API_ROUTE_CATALOG.filter((route) => route.status === "reserved");
}

/** Build a valid OpenAPI 3.1.0 document. Only `live` routes appear in `paths`. */
export function buildOpenApiSpec(baseUrl: string): OpenApiDocument {
  const paths: Record<string, Record<string, unknown>> = {};
  for (const route of listLiveRoutes()) {
    const pathItem = paths[route.path] ?? {};
    pathItem[route.method.toLowerCase()] = buildOperation(route);
    paths[route.path] = pathItem;
  }

  const tags = [...new Set(API_ROUTE_CATALOG.map((route) => route.group))].map((group) => ({
    name: group,
    description: TAG_DESCRIPTIONS[group],
  }));

  return {
    openapi: "3.1.0",
    info: {
      title: "Bot-Factory Daemon API",
      version: API_VERSION,
      description:
        "Local daemon for the Bot-Factory harness. Every request passes a loopback-only Host/Origin gate before auth. Authenticate with `Authorization: Bearer <token>` or `x-bf-token: <token>`; the `bf_session` cookie also works, but only same-origin — a cross-origin loopback UI is refused that credential and must send a token header. Reserved routes are listed under `x-bot-factory-reserved-routes` and stay out of `paths` until their handlers ship.",
    },
    servers: [{ url: baseUrl.replace(/\/$/, ""), description: "Bot-Factory daemon (loopback only)" }],
    tags,
    components: {
      securitySchemes: API_SECURITY_SCHEMES,
      schemas: { RpcCommand: buildRpcCommandUnionSchema() },
    },
    paths,
    "x-bot-factory-ws": WS_PROTOCOL_CATALOG,
    "x-bot-factory-commands": RPC_COMMAND_CATALOG.map((definition) => ({
      type: definition.type,
      category: definition.category,
      description: definition.description,
      requiredFields: definition.requiredFields,
      optionalFields: definition.optionalFields,
      emittedTopics: definition.emittedTopics,
    })),
    "x-bot-factory-reserved-routes": listReservedRoutes().map((route) => ({
      method: route.method,
      path: route.path,
      operationId: route.operationId,
      summary: route.summary,
    })),
  };
}

// ---------------------------------------------------------------------------------------------
// Endpoints discovery payload
// ---------------------------------------------------------------------------------------------

export interface EndpointsCatalog {
  readonly name: "bot-factory-daemon";
  readonly apiVersion: string;
  readonly openapiVersion: "3.1.0";
  readonly baseUrl: string;
  readonly openapiUrl: string;
  readonly endpointsUrl: string;
  readonly websocketUrl: string;
  readonly auth: {
    readonly schemes: readonly string[];
    readonly primary: string;
    readonly originGate: string;
  };
  readonly counts: {
    readonly routes: number;
    readonly liveRoutes: number;
    readonly reservedRoutes: number;
    readonly commands: number;
    readonly topics: number;
  };
  readonly routes: readonly {
    readonly method: ApiHttpMethod;
    readonly path: string;
    readonly operationId: string;
    readonly group: ApiRouteGroup;
    readonly status: ApiRouteStatus;
    readonly auth: readonly ApiAuthRequirement[];
    readonly summary: string;
  }[];
  readonly websocket: {
    readonly path: "/ws";
    readonly topics: readonly WsTopicPattern[];
    readonly inboundFrames: readonly string[];
    readonly outboundFrames: readonly string[];
    readonly replayUrl: string;
  };
  readonly commands: {
    readonly total: number;
    readonly categories: Readonly<Record<string, number>>;
    readonly types: readonly string[];
  };
}

function toWebSocketUrl(baseUrl: string): string {
  const trimmed = baseUrl.replace(/\/$/, "");
  if (trimmed.startsWith("https://")) return `wss://${trimmed.slice("https://".length)}/ws`;
  if (trimmed.startsWith("http://")) return `ws://${trimmed.slice("http://".length)}/ws`;
  return `${trimmed}/ws`;
}

/** Concise discovery payload for a custom frontend: what exists, how to authenticate, what to call. */
export function buildEndpointsCatalog(baseUrl: string): EndpointsCatalog {
  const trimmed = baseUrl.replace(/\/$/, "");
  return {
    name: "bot-factory-daemon",
    apiVersion: API_VERSION,
    openapiVersion: "3.1.0",
    baseUrl: trimmed,
    openapiUrl: `${trimmed}/api/openapi.json`,
    endpointsUrl: `${trimmed}/api/endpoints`,
    websocketUrl: toWebSocketUrl(trimmed),
    auth: {
      schemes: Object.keys(API_SECURITY_SCHEMES),
      primary: "Authorization: Bearer <session token>",
      originGate:
        "Loopback Host/Origin only; any other origin gets 403 before auth is evaluated. A loopback Origin on another port gets `access-control-allow-origin` and `vary: Origin` but no `access-control-allow-credentials`, so cookies are same-origin only: cross-origin UI must send `Authorization: Bearer` / `x-bf-token` (`?ticket=` on `/ws`).",
    },
    counts: {
      routes: API_ROUTE_CATALOG.length,
      liveRoutes: listLiveRoutes().length,
      reservedRoutes: listReservedRoutes().length,
      commands: RPC_COMMAND_CATALOG.length,
      topics: WS_TOPIC_CATALOG.length,
    },
    routes: API_ROUTE_CATALOG.map((route) => ({
      method: route.method,
      path: route.path,
      operationId: route.operationId,
      group: route.group,
      status: route.status,
      auth: route.auth,
      summary: route.summary,
    })),
    websocket: {
      path: "/ws",
      topics: WS_TOPIC_PATTERNS,
      inboundFrames: WS_INBOUND_FRAMES.map((frame) => frame.kind),
      outboundFrames: WS_OUTBOUND_FRAMES.map((frame) => frame.kind),
      replayUrl: `${trimmed}/api/events/replay`,
    },
    commands: {
      total: RPC_COMMAND_CATALOG.length,
      categories: RPC_COMMAND_CATEGORY_COUNTS,
      types: RPC_COMMAND_TYPES,
    },
  };
}
