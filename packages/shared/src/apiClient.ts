/**
 * Standalone typed client for the Bot Factory daemon API.
 *
 * Rules this file keeps:
 * - No runtime dependency beyond the platform: `fetch`, `WebSocket`, `URL`.
 *   `zod` is deliberately not imported here, so a custom frontend can tree-shake
 *   the schema layer away and pay only for the transport.
 * - Every HTTP path mirrors an actual route in `apps/daemon/src/rpc/server.ts`.
 *   Routes whose shape is defined elsewhere in this file (variants, choice cards,
 *   checkpoints, diagnostics) are documented where they are used.
 * - The WebSocket layer mints a one-time ticket, tracks `lastSeq` per topic and
 *   resumes with `afterSeq` on reconnect, so a dropped socket does not silently
 *   lose the events captured while it was down.
 *
 * `RpcCommand` is a discriminated union. `Omit<Union, K>` collapses a union to
 * its shared keys, which would erase every command payload, so command inputs use
 * a distributive omit instead.
 */

import {
  type BoundaryTraceRecord,
  type BotSelfReviewRecord,
  type CheckpointRecord,
  type ChoiceCardRecord,
  type DecisionRecord,
  type GitDiffResponse,
  type HubConfig,
  type MemoryFactRecord,
  type MemoryL1Snapshot,
  type ProjectMergePolicy,
  type QuietStatusProjection,
  type RepoFileEntry,
  type RpcCommand,
  type SubscriptionTopic,
  type TeamGoalRecord,
  type TeamTemplateRecord,
  type WsServerMessage,
  newId,
} from "./index";

// --- Transport types ---

export interface BotFactoryClientOptions {
  /** Daemon origin, optionally with a path prefix. e.g. `http://127.0.0.1:4310`. */
  baseUrl: string;
  /** Session token. Sent as `Authorization: Bearer` + `x-bf-token`. */
  token?: string;
  /** Cookie behaviour for browser callers. Defaults to `"include"`. */
  credentials?: RequestCredentials;
  /** Override `fetch` (tests, SSR shims). Defaults to the global. */
  fetch?: typeof fetch;
  /** Override `WebSocket` (tests, Node clients). Defaults to the global. */
  WebSocket?: typeof WebSocket;
  /** Reconnect tuning for `connectWs`. */
  reconnect?: { baseDelayMs?: number; maxDelayMs?: number; maxAttempts?: number };
}

export interface BotFactoryApiErrorResponse {
  status: number;
  code: string;
  body: unknown;
}

/** Non-2xx daemon response. `code` is the daemon's `error`/`detail` string. */
export class BotFactoryApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly body: unknown;

  constructor(message: string, response: BotFactoryApiErrorResponse) {
    super(message);
    this.name = "BotFactoryApiError";
    this.status = response.status;
    this.code = response.code;
    this.body = response.body;
  }
}

type QueryValue = string | number | boolean | undefined | null;

interface RequestOptions {
  query?: Record<string, QueryValue>;
  body?: unknown;
  signal?: AbortSignal;
}

/** A command minus its id, with the id optional. `executeCommand` fills it in. */
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
export type RpcCommandInput = DistributiveOmit<RpcCommand, "commandId"> & { commandId?: string };

// --- Response shapes (structural mirrors of the daemon's own return types) ---

export interface HealthResponse {
  ok: boolean;
  host: string;
  port: number;
  authRequired: boolean;
  epoch?: number;
  ftsStale?: boolean;
  /** Present only when the caller is authenticated. */
  status?: QuietStatusProjection;
}

export interface AuthStatusResponse {
  authenticated: boolean;
}

export interface AuthSessionResponse {
  ok: boolean;
  authenticated?: boolean;
  error?: string;
}

export interface WsTicketResponse {
  ok: boolean;
  /** Single-use, short-lived. Sent as `/ws?ticket=...`. */
  ticket: string;
  expiresAt?: number;
}

export interface ApiEndpointDescriptor {
  method: string;
  path: string;
  operationId: string;
  group: string;
  status: "live" | "reserved" | "planned";
  auth: string[];
  summary: string;
}

/** Discovery payload of `GET /api/endpoints` (`buildEndpointsCatalog`). */
export interface EndpointsCatalog {
  name: string;
  apiVersion: string;
  openapiVersion: string;
  baseUrl: string;
  openapiUrl: string;
  endpointsUrl: string;
  websocketUrl: string;
  auth: { schemes: string[]; primary: string; originGate: string };
  counts: { routes: number; liveRoutes: number; reservedRoutes: number; commands: number; topics: number };
  routes: ApiEndpointDescriptor[];
  websocket: {
    path: string;
    topics: string[];
    inboundFrames: string[];
    outboundFrames: string[];
    replayUrl: string;
  };
  commands: { total: number; categories: Record<string, number>; types: string[] };
}

export interface SnapshotResponse {
  status: QuietStatusProjection;
  projects: Array<{ id: string; slug: string; name: string; status: string }>;
  agents: Array<{ id: string; projectId: string | null; name: string; status: string }>;
  goals: TeamGoalRecord[];
  providers: Array<{ name: string; runtime: string; models: string[] }>;
}

export interface ConfigResponse {
  config: HubConfig;
}

export interface MachineProfileResponse {
  profile: {
    schemaVersion: number;
    probedAt: string;
    host: { platform: string; arch: string; osRelease: string; cpuCount: number; totalRamGb: number };
    recommendations: { maxConcurrentPeers: number; maxSubagentsPerPeer: number; tier: string };
    harnesses: Array<{
      id: string;
      label: string;
      command: string;
      category: string;
      installed: boolean;
      resolvedPath: string | null;
    }>;
    providers: Array<{ provider: string; kind: string; configured: boolean; modelCount: number }>;
  };
  firstRun: boolean;
}

export interface ProviderQuotaSnapshot {
  provider: string;
  exposed: boolean;
  statusLabel: string;
  requestsLimit: number | null;
  requestsRemaining: number | null;
  requestsPercentRemaining: number | null;
  tokensLimit: number | null;
  tokensRemaining: number | null;
  tokensPercentRemaining: number | null;
  resetAt: string | null;
  updatedAt: number | null;
  stale: boolean;
  ageMs: number | null;
  ttlMs: number;
  staleAfterMs: number;
}

export interface QuotasResponse {
  quotas: ProviderQuotaSnapshot[];
}

export interface TracesQuery {
  projectId?: string;
  boundary?: BoundaryTraceRecord["boundary"];
  limit?: number;
}

export interface TracesResponse {
  traces: BoundaryTraceRecord[];
}

export interface TeamTemplatesResponse {
  templates: TeamTemplateRecord[];
}

export interface SecretPresence {
  key: string;
  present: boolean;
  source: "secrets_env" | "process_env" | "none";
}

export interface SecretsResponse {
  keys: SecretPresence[];
}

export interface SecretWriteResponse {
  ok: boolean;
  key: string;
  present?: boolean;
  removed?: boolean;
}

export interface SecretTestResponse {
  ok: boolean;
  detail: string;
}

export interface MemoryL1Response {
  user: MemoryL1Snapshot;
  global: MemoryL1Snapshot;
  project: (MemoryL1Snapshot & { projectId: string }) | null;
  targets: MemoryL1Snapshot[];
}

export interface MemoryFactsQuery {
  namespace?: string;
  projectId?: string;
  query?: string;
  limit?: number;
}

export interface MemoryFactsResponse {
  facts: MemoryFactRecord[];
  total: number;
}

export type DecisionStatusFilter = "locked" | "superseded" | "all";

export interface DecisionsResponse {
  projectId: string;
  decisions: DecisionRecord[];
  ledgerPath: string;
  planPath: string;
}

export type ChoiceCardStatusFilter = "open" | "answered" | "dismissed";

export interface ChoiceCardsResponse {
  ok: boolean;
  cards: ChoiceCardRecord[];
}

export interface CheckpointsResponse {
  ok: boolean;
  checkpoints: CheckpointRecord[];
}

export interface MergeAuthorityResponse {
  ok: boolean;
  policy: ProjectMergePolicy;
}

export interface SelfReviewsResponse {
  ok: boolean;
  reviews: BotSelfReviewRecord[];
}

export interface FilesResponse {
  files: RepoFileEntry[];
}

export interface FileReadResponse {
  path: string;
  content: string;
  sizeBytes: number;
  truncated: boolean;
}

export interface ArtifactVersionEntry {
  versionId: string;
  seq: number;
  relativePath: string;
  sha256: string;
  bytes: number;
  label: string;
  createdAt: number;
}

export interface ArtifactVersionsResponse {
  ok: boolean;
  relativePath: string;
  versions: ArtifactVersionEntry[];
}

export interface ArtifactWritePayload {
  path: string;
  /** UTF-8 text, or base64 bytes (an optional `data:` prefix is stripped). */
  content: string;
  encoding?: "utf8" | "base64";
}

export interface ArtifactWriteResponse {
  ok: boolean;
  relativePath: string;
  sizeBytes: number;
  updatedAt: number;
  version: ArtifactVersionEntry;
}

export interface BrowserSessionRecord {
  id: string;
  projectId: string | null;
  agentId: string | null;
  label: string;
  url: string;
  fps: number;
  status: "streaming" | "paused" | "error";
  focused: boolean;
  frameSeq: number;
  lastFrameAt: number;
  lastFrameSvgDataUrl: string;
  latestFrame: {
    captured: boolean;
    frameKind: "browser_capture" | "probe_only";
    reason: string | null;
    statusCode: number;
    checkedAt: number;
    contentType: string | null;
    byteLength: number;
    pngBase64: string | null;
  } | null;
  consoleLogs: Array<{ ts: number; level: "log" | "info" | "warn" | "error"; text: string }>;
  networkLogs: Array<{ ts: number; method: string; url: string; status: number; durationMs: number }>;
  createdAt: number;
}

export interface BrowserSessionsResponse {
  sessions: BrowserSessionRecord[];
}

export interface BrowserSessionCreatePayload {
  projectId?: string | null;
  label?: string;
  url: string;
  fps?: number;
}

export interface BrowserSessionMutationResponse {
  ok: boolean;
  session: BrowserSessionRecord;
}

export interface BrowserSessionDeleteResponse {
  ok: boolean;
  deleted: boolean;
}

export interface VariantSlot {
  /** Slot name; the registry keys by name, so a numeric variant index is stringified. */
  slot: string;
  url: string;
  projectId?: string | null;
  variantId?: string | null;
  updatedAt?: number;
}

export interface VariantSlotsResponse {
  ok: boolean;
  slots: VariantSlot[];
}

export interface VariantSlotSetResponse {
  ok: boolean;
  slot: VariantSlot;
}

export interface VariantLockPayload {
  title?: string;
  winningVariant?: number | null;
  mixSelections?: Array<{ variantIndex: number; region: string; note?: string }>;
  pins?: Array<{ variantIndex: number; x: number; y: number; note?: string }>;
  summaryNote?: string;
}

export interface VariantLockResponse {
  ok: boolean;
  decisionId: string;
  ledgerPath: string;
  planPath: string;
  decision: DecisionRecord;
}

export interface TerminalSessionRecord {
  id: string;
  projectId: string;
  cwd: string;
  shell: string;
  status: "running" | "exited" | "closed";
  pid: number | null;
  cols: number;
  rows: number;
  seq: number;
  exitCode: number | null;
  createdAt: number;
  exitedAt: number | null;
}

export interface TerminalSessionsResponse {
  ok: boolean;
  sessions: TerminalSessionRecord[];
}

export interface TerminalSessionMutationResponse {
  ok: boolean;
  session: TerminalSessionRecord;
}

export interface TerminalSessionDeleteResponse {
  ok: boolean;
  closed: boolean;
}

export interface TerminalSessionCreatePayload {
  projectId: string;
  cwdRel?: string;
  cols?: number;
  rows?: number;
}

export interface DesktopConsentState {
  enabled: boolean;
  updatedAt: number | null;
  reason: string | null;
}

export interface DesktopStatusReport {
  consent: DesktopConsentState;
  platform: string;
  accessibilityBackend: string;
  agentDesktop: { installed: boolean; binaryPath: string | null; installHint: string };
  isolation: { vmRequired: boolean; mode: string; notes: string };
  tauriShell: { scaffoldPresent: boolean; cratePath: string; daemonBoundary: string };
  auditLog: Array<{ id: string; at: number; action: string; ok: boolean; detail: string }>;
}

export interface DesktopConsentResponse {
  ok: boolean;
  consent: DesktopConsentState;
  status: DesktopStatusReport;
}

export interface DesktopSnapshotResponse {
  ok: boolean;
  snapshot: {
    capturedAt: number;
    mode: "live_accessibility" | "session_unavailable" | "simulated_unavailable";
    platform: string;
    fpsBudget: number;
    tree: DesktopAccessibilityNode;
    actionableRefs: Array<{ ref: string; role: string; name: string }>;
    surveillanceFrameDataUrl: string;
    note: string;
  };
}

export interface DesktopAccessibilityNode {
  id: string;
  role: string;
  name: string;
  ref?: string;
  bounds?: { x: number; y: number; width: number; height: number };
  focused?: boolean;
  children?: DesktopAccessibilityNode[];
}

export type DesktopActionKind = "snapshot" | "list_windows" | "click" | "type" | "press";

export interface DesktopActionPayload {
  action: DesktopActionKind;
  ref?: string;
  text?: string;
  key?: string;
  targetApp?: string;
}

export interface DesktopActionResponse {
  ok: boolean;
  action: DesktopActionKind;
  executedAt: number;
  output: string;
  data?: unknown;
}

export interface CommandResponse {
  ok: boolean;
  result: unknown;
}

// --- WebSocket connection surface ---

export type BotFactoryWsState = "connecting" | "open" | "reconnecting" | "closed";

export interface BotFactoryWsStatus {
  state: BotFactoryWsState;
  /** Consecutive reconnect attempts; 0 while the first socket is healthy. */
  attempt: number;
  error?: string;
}

export interface ConnectWsOptions {
  /** Topics to subscribe to on every (re)connect. */
  topics?: SubscriptionTopic[];
  onMessage?: (message: WsServerMessage) => void;
  /** Fired when the server reports an evicted window: refetch this topic. */
  onGap?: (gap: Extract<WsServerMessage, { kind: "gap" }>) => void;
  onStatus?: (status: BotFactoryWsStatus) => void;
}

export interface BotFactoryWsConnection {
  subscribe(topic: SubscriptionTopic): void;
  unsubscribe(topic: SubscriptionTopic): void;
  /** Sends a typed RPC command, filling in `commandId`. Returns that id. */
  sendCommand(command: RpcCommandInput): string;
  /** Highest `seq` observed for a topic, or undefined before the first message. */
  lastSeq(topic: SubscriptionTopic): number | undefined;
  status(): BotFactoryWsStatus;
  /** Closes the socket and stops reconnecting. */
  close(): void;
}

export interface BotFactoryClient {
  readonly baseUrl: string;
  health(signal?: AbortSignal): Promise<HealthResponse>;
  authStatus(signal?: AbortSignal): Promise<AuthStatusResponse>;
  createSession(token: string, signal?: AbortSignal): Promise<AuthSessionResponse>;
  createWsTicket(signal?: AbortSignal): Promise<WsTicketResponse>;
  getOpenApi(signal?: AbortSignal): Promise<Record<string, unknown>>;
  getEndpoints(signal?: AbortSignal): Promise<EndpointsCatalog>;
  getSnapshot(signal?: AbortSignal): Promise<SnapshotResponse>;
  getConfig(signal?: AbortSignal): Promise<ConfigResponse>;
  getProfile(refresh?: boolean, signal?: AbortSignal): Promise<MachineProfileResponse>;
  getQuotas(provider?: string, signal?: AbortSignal): Promise<QuotasResponse>;
  getTraces(params?: TracesQuery, signal?: AbortSignal): Promise<TracesResponse>;
  getTeamTemplates(signal?: AbortSignal): Promise<TeamTemplatesResponse>;
  listSecrets(signal?: AbortSignal): Promise<SecretsResponse>;
  setSecret(key: string, value: string, signal?: AbortSignal): Promise<SecretWriteResponse>;
  deleteSecret(key: string, signal?: AbortSignal): Promise<SecretWriteResponse>;
  testSecret(provider: string, signal?: AbortSignal): Promise<SecretTestResponse>;
  getMemoryL1(projectId?: string, signal?: AbortSignal): Promise<MemoryL1Response>;
  getMemoryFacts(params?: MemoryFactsQuery, signal?: AbortSignal): Promise<MemoryFactsResponse>;
  listDecisions(
    projectId: string,
    status?: DecisionStatusFilter,
    signal?: AbortSignal,
  ): Promise<DecisionsResponse>;
  listChoiceCards(
    projectId: string,
    status?: ChoiceCardStatusFilter,
    signal?: AbortSignal,
  ): Promise<ChoiceCardsResponse>;
  listCheckpoints(projectId: string, agentId?: string, signal?: AbortSignal): Promise<CheckpointsResponse>;
  getMergeAuthority(projectId: string, signal?: AbortSignal): Promise<MergeAuthorityResponse>;
  listSelfReviews(projectId: string, signal?: AbortSignal): Promise<SelfReviewsResponse>;
  listFiles(projectId: string, agentId?: string, signal?: AbortSignal): Promise<FilesResponse>;
  readFile(projectId: string, path: string, agentId?: string, signal?: AbortSignal): Promise<FileReadResponse>;
  getDiff(projectId: string, agentId?: string, signal?: AbortSignal): Promise<GitDiffResponse>;
  getArtifactVersions(projectId: string, path: string, signal?: AbortSignal): Promise<ArtifactVersionsResponse>;
  /** Absolute URL for an artifact (optionally a pinned version), for `<img>`/`<iframe src>`. */
  artifactUrl(projectId: string, path: string, version?: string): string;
  putArtifact(projectId: string, payload: ArtifactWritePayload, signal?: AbortSignal): Promise<ArtifactWriteResponse>;
  listBrowserSessions(signal?: AbortSignal): Promise<BrowserSessionsResponse>;
  createBrowserSession(
    payload: BrowserSessionCreatePayload,
    signal?: AbortSignal,
  ): Promise<BrowserSessionMutationResponse>;
  deleteBrowserSession(id: string, signal?: AbortSignal): Promise<BrowserSessionDeleteResponse>;
  probeBrowserSession(id: string, signal?: AbortSignal): Promise<BrowserSessionMutationResponse>;
  captureBrowserSession(id: string, signal?: AbortSignal): Promise<BrowserSessionMutationResponse>;
  setVariantSlot(slot: string, baseUrl: string, signal?: AbortSignal): Promise<VariantSlotSetResponse>;
  getVariantSlots(signal?: AbortSignal): Promise<VariantSlotsResponse>;
  lockVariants(projectId: string, payload: VariantLockPayload, signal?: AbortSignal): Promise<VariantLockResponse>;
  listTerminalSessions(projectId: string, signal?: AbortSignal): Promise<TerminalSessionsResponse>;
  createTerminalSession(
    payload: TerminalSessionCreatePayload,
    signal?: AbortSignal,
  ): Promise<TerminalSessionMutationResponse>;
  writeTerminal(
    id: string,
    data: string,
    projectId?: string,
    signal?: AbortSignal,
  ): Promise<TerminalSessionMutationResponse>;
  resizeTerminal(
    id: string,
    cols: number,
    rows: number,
    projectId?: string,
    signal?: AbortSignal,
  ): Promise<TerminalSessionMutationResponse>;
  deleteTerminalSession(
    id: string,
    projectId?: string,
    signal?: AbortSignal,
  ): Promise<TerminalSessionDeleteResponse>;
  /** SSE URL for a terminal session; `afterSeq` resumes from a known chunk. */
  terminalStreamUrl(id: string, afterSeq?: number, projectId?: string): string;
  getDesktopStatus(signal?: AbortSignal): Promise<DesktopStatusReport>;
  setDesktopConsent(enabled: boolean, reason?: string, signal?: AbortSignal): Promise<DesktopConsentResponse>;
  getDesktopSnapshot(targetApp?: string, signal?: AbortSignal): Promise<DesktopSnapshotResponse>;
  runDesktopAction(payload: DesktopActionPayload, signal?: AbortSignal): Promise<DesktopActionResponse>;
  executeCommand(command: RpcCommandInput): Promise<CommandResponse>;
  connectWs(options?: ConnectWsOptions): Promise<BotFactoryWsConnection>;
}

const DEFAULT_RECONNECT = { baseDelayMs: 500, maxDelayMs: 15_000, maxAttempts: 20 } as const;

function encodeSegment(value: string): string {
  return encodeURIComponent(value);
}

/**
 * Builds the client. Nothing is opened until a method is called; `connectWs` is
 * the only call that starts a long-lived connection.
 */
export function createBotFactoryClient(options: BotFactoryClientOptions): BotFactoryClient {
  const base = options.baseUrl.replace(/\/+$/, "");
  const credentials = options.credentials ?? "include";
  const fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
  const WebSocketImpl = options.WebSocket ?? globalThis.WebSocket;
  const reconnect = { ...DEFAULT_RECONNECT, ...options.reconnect };

  /** sessionId -> projectId, so `writeTerminal(id, data)` can resolve its route. */
  const terminalProjects = new Map<string, string>();

  function buildUrl(path: string, query?: Record<string, QueryValue>): string {
    const url = new URL(`${base}${path}`);
    if (query) {
      for (const [key, value] of Object.entries(query)) {
        if (value === undefined || value === null) continue;
        url.searchParams.set(key, String(value));
      }
    }
    return url.toString();
  }

  function authHeaders(): Record<string, string> {
    const headers: Record<string, string> = { accept: "application/json" };
    if (options.token) {
      headers.authorization = `Bearer ${options.token}`;
      headers["x-bf-token"] = options.token;
    }
    return headers;
  }

  async function request<T>(method: string, path: string, init: RequestOptions = {}): Promise<T> {
    const headers = authHeaders();
    let body: string | undefined;
    if (init.body !== undefined) {
      headers["content-type"] = "application/json";
      body = JSON.stringify(init.body);
    }

    const response = await fetchImpl(buildUrl(path, init.query), {
      method,
      headers,
      credentials,
      body,
      signal: init.signal,
    });

    const raw = await response.text();
    let parsed: unknown;
    if (raw) {
      try {
        parsed = JSON.parse(raw);
      } catch {
        parsed = raw;
      }
    }

    if (!response.ok) {
      const record = parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
      const code =
        (typeof record?.error === "string" && record.error) ||
        (typeof record?.detail === "string" && record.detail) ||
        `http_${response.status}`;
      throw new BotFactoryApiError(`${method} ${path} failed (${response.status}): ${code}`, {
        status: response.status,
        code,
        body: parsed,
      });
    }

    return parsed as T;
  }

  function terminalProjectFor(id: string, explicit?: string): string {
    const projectId = explicit ?? terminalProjects.get(id);
    if (!projectId) {
      throw new Error(
        `Unknown terminal session project for ${id}: create or list the session first, or pass projectId explicitly`,
      );
    }
    return projectId;
  }

  function rememberTerminal(session: TerminalSessionRecord | undefined): void {
    if (session) terminalProjects.set(session.id, session.projectId);
  }

  async function connectWs(wsOptions: ConnectWsOptions = {}): Promise<BotFactoryWsConnection> {
    const desired = new Set<SubscriptionTopic>(wsOptions.topics ?? []);
    const lastSeqByTopic = new Map<SubscriptionTopic, number>();
    let socket: WebSocket | null = null;
    let closedByCaller = false;
    let attempt = 0;
    let status: BotFactoryWsStatus = { state: "connecting", attempt: 0 };

    function publish(next: BotFactoryWsStatus): void {
      status = next;
      wsOptions.onStatus?.(next);
    }

    function send(message: unknown): boolean {
      if (socket?.readyState !== 1) return false;
      socket.send(JSON.stringify(message));
      return true;
    }

    function subscribeOnWire(topic: SubscriptionTopic): void {
      const afterSeq = lastSeqByTopic.get(topic);
      send({ kind: "subscribe", topic, ...(afterSeq === undefined ? {} : { afterSeq }) });
    }

    function recordSeq(topic: SubscriptionTopic, seq: number): void {
      const previous = lastSeqByTopic.get(topic);
      if (previous === undefined || seq > previous) lastSeqByTopic.set(topic, seq);
    }

    function handleMessage(message: WsServerMessage): void {
      if (message.kind === "snapshot" || message.kind === "event") {
        recordSeq(message.topic, message.seq);
      } else if (message.kind === "gap") {
        // The requested window is gone; resume after what the server just told us it dropped.
        recordSeq(message.topic, message.toSeq);
        wsOptions.onGap?.(message);
      }
      wsOptions.onMessage?.(message);
    }

    function scheduleReconnect(reason: string): void {
      if (closedByCaller) return;
      if (attempt >= reconnect.maxAttempts) {
        publish({ state: "closed", attempt, error: reason });
        return;
      }
      attempt += 1;
      publish({ state: "reconnecting", attempt, error: reason });
      const delay = Math.min(reconnect.maxDelayMs, reconnect.baseDelayMs * 2 ** (attempt - 1));
      setTimeout(() => {
        if (closedByCaller) return;
        void open(reason);
      }, delay);
    }

    async function open(reason?: string): Promise<void> {
      let ticket: string;
      try {
        const minted = await request<WsTicketResponse>("POST", "/api/auth/ws-ticket");
        if (!minted?.ticket) throw new Error("ws_ticket_missing");
        ticket = minted.ticket;
      } catch (error) {
        scheduleReconnect(error instanceof Error ? error.message : String(error));
        return;
      }

      const wsBase = `${base.replace(/^http/i, "ws")}/ws?ticket=${encodeSegment(ticket)}`;
      const next = new WebSocketImpl(wsBase);
      socket = next;

      next.addEventListener("open", () => {
        attempt = 0;
        publish({ state: "open", attempt: 0 });
        for (const topic of desired) subscribeOnWire(topic);
      });

      next.addEventListener("message", (event: MessageEvent) => {
        const payload = typeof event.data === "string" ? event.data : String(event.data);
        let parsed: WsServerMessage;
        try {
          parsed = JSON.parse(payload) as WsServerMessage;
        } catch {
          return;
        }
        handleMessage(parsed);
      });

      next.addEventListener("close", () => {
        if (socket === next) socket = null;
        if (closedByCaller) {
          publish({ state: "closed", attempt });
          return;
        }
        scheduleReconnect(reason ?? "socket_closed");
      });

      next.addEventListener("error", () => {
        // `close` always follows `error`; reconnect bookkeeping lives there.
      });
    }

    await open();

    return {
      subscribe(topic) {
        const isNew = !desired.has(topic);
        desired.add(topic);
        if (isNew) subscribeOnWire(topic);
      },
      unsubscribe(topic) {
        desired.delete(topic);
        send({ kind: "unsubscribe", topic });
      },
      sendCommand(command) {
        const commandId = command.commandId ?? newId("cmd");
        const sent = send({ kind: "command", payload: { ...command, commandId } satisfies RpcCommand });
        if (!sent) throw new Error("ws_not_open");
        return commandId;
      },
      lastSeq(topic) {
        return lastSeqByTopic.get(topic);
      },
      status() {
        return status;
      },
      close() {
        closedByCaller = true;
        desired.clear();
        const current = socket;
        socket = null;
        current?.close();
        publish({ state: "closed", attempt });
      },
    };
  }

  return {
    baseUrl: base,

    health: (signal) => request<HealthResponse>("GET", "/api/health", { signal }),
    authStatus: (signal) => request<AuthStatusResponse>("GET", "/api/auth/status", { signal }),
    createSession: (token, signal) =>
      request<AuthSessionResponse>("POST", "/api/auth/session", { body: { token }, signal }),
    createWsTicket: (signal) => request<WsTicketResponse>("POST", "/api/auth/ws-ticket", { signal }),
    getOpenApi: (signal) => request<Record<string, unknown>>("GET", "/api/openapi.json", { signal }),
    getEndpoints: (signal) => request<EndpointsCatalog>("GET", "/api/endpoints", { signal }),

    getSnapshot: (signal) => request<SnapshotResponse>("GET", "/api/snapshot", { signal }),
    getConfig: (signal) => request<ConfigResponse>("GET", "/api/config", { signal }),
    getProfile: (refresh, signal) =>
      request<MachineProfileResponse>("GET", "/api/system/profile", {
        query: { refresh: refresh ? 1 : undefined },
        signal,
      }),
    getQuotas: async (provider, signal) => {
      const response = await request<QuotasResponse>("GET", "/api/system/quotas", { signal });
      const quotas = response?.quotas ?? [];
      if (!provider) return { quotas };
      return { quotas: quotas.filter((quota) => quota.provider === provider) };
    },
    getTraces: (params, signal) =>
      request<TracesResponse>("GET", "/api/traces", {
        query: { projectId: params?.projectId, boundary: params?.boundary, limit: params?.limit },
        signal,
      }),
    getTeamTemplates: (signal) => request<TeamTemplatesResponse>("GET", "/api/team-templates", { signal }),

    listSecrets: (signal) => request<SecretsResponse>("GET", "/api/secrets", { signal }),
    setSecret: (key, value, signal) =>
      request<SecretWriteResponse>("POST", "/api/secrets", { body: { key, value }, signal }),
    deleteSecret: (key, signal) =>
      request<SecretWriteResponse>("DELETE", `/api/secrets/${encodeSegment(key)}`, { signal }),
    testSecret: (provider, signal) =>
      request<SecretTestResponse>("POST", "/api/secrets/test", { body: { provider }, signal }),

    getMemoryL1: (projectId, signal) =>
      request<MemoryL1Response>("GET", "/api/memory/l1", { query: { projectId }, signal }),
    getMemoryFacts: (params, signal) =>
      request<MemoryFactsResponse>("GET", "/api/memory/facts", {
        query: {
          projectId: params?.projectId,
          namespace: params?.namespace,
          query: params?.query,
          limit: params?.limit,
        },
        signal,
      }),

    listDecisions: (projectId, status, signal) =>
      request<DecisionsResponse>("GET", `/api/projects/${encodeSegment(projectId)}/decisions`, {
        query: { status },
        signal,
      }),
    listChoiceCards: (projectId, status, signal) =>
      request<ChoiceCardsResponse>("GET", `/api/projects/${encodeSegment(projectId)}/choice-cards`, {
        query: { status },
        signal,
      }),
    listCheckpoints: (projectId, agentId, signal) =>
      request<CheckpointsResponse>("GET", `/api/projects/${encodeSegment(projectId)}/checkpoints`, {
        query: { agentId },
        signal,
      }),
    getMergeAuthority: (projectId, signal) =>
      request<MergeAuthorityResponse>("GET", `/api/projects/${encodeSegment(projectId)}/merge-authority`, {
        signal,
      }),
    listSelfReviews: (projectId, signal) =>
      request<SelfReviewsResponse>("GET", `/api/projects/${encodeSegment(projectId)}/self-reviews`, { signal }),

    listFiles: (projectId, agentId, signal) =>
      request<FilesResponse>("GET", `/api/projects/${encodeSegment(projectId)}/files`, {
        query: { agentId },
        signal,
      }),
    readFile: (projectId, path, agentId, signal) =>
      request<FileReadResponse>("GET", `/api/projects/${encodeSegment(projectId)}/file`, {
        query: { path, agentId },
        signal,
      }),
    getDiff: (projectId, agentId, signal) =>
      request<GitDiffResponse>("GET", `/api/projects/${encodeSegment(projectId)}/diff`, {
        query: { agentId },
        signal,
      }),
    getArtifactVersions: (projectId, path, signal) =>
      request<ArtifactVersionsResponse>("GET", `/api/projects/${encodeSegment(projectId)}/artifact/versions`, {
        query: { path },
        signal,
      }),
    artifactUrl: (projectId, path, version) =>
      buildUrl(`/api/projects/${encodeSegment(projectId)}/artifact`, { path, version }),
    putArtifact: (projectId, payload, signal) =>
      request<ArtifactWriteResponse>("PUT", `/api/projects/${encodeSegment(projectId)}/artifact`, {
        query: { path: payload.path },
        body: { path: payload.path, content: payload.content, encoding: payload.encoding },
        signal,
      }),

    listBrowserSessions: (signal) =>
      request<BrowserSessionsResponse>("GET", "/api/browser/sessions", { signal }),
    createBrowserSession: (payload, signal) =>
      request<BrowserSessionMutationResponse>("POST", "/api/browser/sessions", { body: payload, signal }),
    deleteBrowserSession: (id, signal) =>
      request<BrowserSessionDeleteResponse>("DELETE", `/api/browser/sessions/${encodeSegment(id)}`, { signal }),
    probeBrowserSession: (id, signal) =>
      request<BrowserSessionMutationResponse>("POST", `/api/browser/sessions/${encodeSegment(id)}/probe`, {
        signal,
      }),
    captureBrowserSession: (id, signal) =>
      request<BrowserSessionMutationResponse>("POST", `/api/browser/sessions/${encodeSegment(id)}/capture`, {
        signal,
      }),

    setVariantSlot: (slot, baseUrl, signal) =>
      request<VariantSlotSetResponse>("POST", "/api/browser/variants/slots", {
        body: { slot, url: baseUrl },
        signal,
      }),
    getVariantSlots: (signal) =>
      request<VariantSlotsResponse>("GET", "/api/browser/variants/slots", { signal }),
    lockVariants: (projectId, payload, signal) =>
      request<VariantLockResponse>("POST", `/api/projects/${encodeSegment(projectId)}/variants/lock`, {
        body: payload,
        signal,
      }),

    listTerminalSessions: async (projectId, signal) => {
      const response = await request<TerminalSessionsResponse>(
        "GET",
        `/api/projects/${encodeSegment(projectId)}/terminal/sessions`,
        { signal },
      );
      for (const session of response.sessions ?? []) rememberTerminal(session);
      return response;
    },
    createTerminalSession: async (payload, signal) => {
      const response = await request<TerminalSessionMutationResponse>(
        "POST",
        `/api/projects/${encodeSegment(payload.projectId)}/terminal/sessions`,
        { body: { cwdRel: payload.cwdRel, cols: payload.cols, rows: payload.rows }, signal },
      );
      rememberTerminal(response.session);
      return response;
    },
    writeTerminal: (id, data, projectId, signal) =>
      request<TerminalSessionMutationResponse>(
        "POST",
        `/api/projects/${encodeSegment(terminalProjectFor(id, projectId))}/terminal/sessions/${encodeSegment(id)}/write`,
        { body: { data }, signal },
      ),
    resizeTerminal: (id, cols, rows, projectId, signal) =>
      request<TerminalSessionMutationResponse>(
        "POST",
        `/api/projects/${encodeSegment(terminalProjectFor(id, projectId))}/terminal/sessions/${encodeSegment(id)}/resize`,
        { body: { cols, rows }, signal },
      ),
    deleteTerminalSession: async (id, projectId, signal) => {
      const project = terminalProjectFor(id, projectId);
      const response = await request<TerminalSessionDeleteResponse>(
        "DELETE",
        `/api/projects/${encodeSegment(project)}/terminal/sessions/${encodeSegment(id)}`,
        { signal },
      );
      terminalProjects.delete(id);
      return response;
    },
    terminalStreamUrl: (id, afterSeq, projectId) =>
      buildUrl(
        `/api/projects/${encodeSegment(terminalProjectFor(id, projectId))}/terminal/sessions/${encodeSegment(id)}/stream`,
        { afterSeq },
      ),

    getDesktopStatus: (signal) => request<DesktopStatusReport>("GET", "/api/desktop/status", { signal }),
    setDesktopConsent: (enabled, reason, signal) =>
      request<DesktopConsentResponse>("POST", "/api/desktop/consent", { body: { enabled, reason }, signal }),
    getDesktopSnapshot: (targetApp, signal) =>
      request<DesktopSnapshotResponse>("GET", "/api/desktop/snapshot", { query: { targetApp }, signal }),
    runDesktopAction: (payload, signal) =>
      request<DesktopActionResponse>("POST", "/api/desktop/action", { body: payload, signal }),

    executeCommand: (command) => {
      const withId = { ...command, commandId: command.commandId ?? newId("cmd") } as RpcCommand;
      return request<CommandResponse>("POST", "/api/command", { body: withId });
    },

    connectWs,
  };
}
