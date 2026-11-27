import { createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { type IncomingMessage, type Server, type ServerResponse, createServer } from "node:http";
import { checkSsrfBlockedHost } from "./egressProxy";

export interface IssueBrokerTokenRequest {
  agentId: string;
  projectId: string;
  scopes: string[];
  ttlMs?: number;
}

export interface BrokerTokenClaims {
  tokenId: string;
  agentId: string;
  projectId: string;
  scopes: string[];
  issuedAt: number;
  expiresAt: number;
}

export interface IssuedBrokerToken extends BrokerTokenClaims {
  token: string;
}

export type VerifyTokenResult =
  | { valid: true; claims: BrokerTokenClaims }
  | { valid: false; reason: string };

export interface CredentialGrantConfig {
  provider: string;
  upstreamBaseUrl: string;
  authHeaderName?: string;
  authScheme?: string;
  secretValue?: string;
  secretEnvKey?: string;
  requiredScope?: string;
}

export interface ExchangeGrantResult {
  ok: boolean;
  provider: string;
  proxyUrl?: string;
  expiresAt?: number;
  scopes?: string[];
  reason?: string;
}

export interface BrokerAuditEntry {
  timestamp: number;
  action: "issue" | "verify" | "revoke" | "exchange" | "proxy";
  tokenId?: string;
  agentId?: string;
  provider?: string;
  allowed: boolean;
  reason: string;
}

export interface CredentialBrokerOptions {
  signingSecret?: Buffer | string;
  defaultTtlMs?: number;
  maxTtlMs?: number;
  minTtlMs?: number;
  maxAuditEntries?: number;
  grants?: CredentialGrantConfig[];
}

const DEFAULT_TTL_MS = 300_000;
const MIN_TTL_MS = 1_000;
const MAX_TTL_MS = 3_600_000;
const DEFAULT_MAX_AUDIT_ENTRIES = 500;
const MAX_BODY_BYTES = 2 * 1024 * 1024;

function toBase64Url(input: Buffer | string): string {
  const buf = typeof input === "string" ? Buffer.from(input, "utf8") : input;
  return buf.toString("base64url");
}

function fromBase64Url(input: string): Buffer {
  return Buffer.from(input, "base64url");
}

function readBearerFromHeader(authHeader: string | undefined): string | null {
  if (!authHeader) return null;
  const match = /^Bearer\s+(\S+)$/i.exec(authHeader.trim());
  return match?.[1] ?? null;
}

async function readJsonOrBufferBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : (chunk as Buffer);
    total += buf.length;
    if (total > MAX_BODY_BYTES) {
      throw new Error("request_body_too_large");
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks);
}

/**
 * Loopback-only (`127.0.0.1:0`) scoped credential broker that issues short-lived
 * HMAC-SHA256 signed bearer tokens, verifies and revokes them, and exchanges/proxies
 * scoped grants without ever exposing raw upstream API keys into sandbox environments.
 */
export class CredentialBroker {
  private readonly signingKey: Buffer;
  private readonly defaultTtlMs: number;
  private readonly minTtlMs: number;
  private readonly maxTtlMs: number;
  private readonly maxAuditEntries: number;
  private readonly activeTokens = new Map<string, BrokerTokenClaims>();
  private readonly revokedTokenIds = new Set<string>();
  private readonly grants = new Map<string, CredentialGrantConfig>();
  private readonly auditLog: BrokerAuditEntry[] = [];
  private server: Server | null = null;
  private boundPort: number | null = null;

  constructor(options?: CredentialBrokerOptions) {
    if (options?.signingSecret !== undefined) {
      this.signingKey =
        typeof options.signingSecret === "string"
          ? Buffer.from(options.signingSecret, "utf8")
          : Buffer.from(options.signingSecret);
    } else {
      this.signingKey = randomBytes(32);
    }
    this.minTtlMs = Math.max(100, options?.minTtlMs ?? MIN_TTL_MS);
    this.maxTtlMs = Math.max(this.minTtlMs, options?.maxTtlMs ?? MAX_TTL_MS);
    this.defaultTtlMs = Math.min(this.maxTtlMs, Math.max(this.minTtlMs, options?.defaultTtlMs ?? DEFAULT_TTL_MS));
    this.maxAuditEntries = Math.max(1, options?.maxAuditEntries ?? DEFAULT_MAX_AUDIT_ENTRIES);
    for (const grant of options?.grants ?? []) {
      this.registerGrant(grant);
    }
  }

  public getPort(): number | null {
    return this.boundPort;
  }

  public getUrl(): string | null {
    return this.boundPort !== null ? `http://127.0.0.1:${this.boundPort}` : null;
  }

  public getAuditLog(): BrokerAuditEntry[] {
    return this.auditLog.map((e) => ({ ...e }));
  }

  private recordAudit(entry: BrokerAuditEntry): void {
    this.auditLog.push(entry);
    if (this.auditLog.length > this.maxAuditEntries) {
      this.auditLog.splice(0, this.auditLog.length - this.maxAuditEntries);
    }
  }

  public registerGrant(grant: CredentialGrantConfig): void {
    const key = grant.provider.trim().toLowerCase();
    if (!key) {
      throw new Error("credential_broker_grant_provider_required");
    }
    const parsed = new URL(grant.upstreamBaseUrl);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      throw new Error(`credential_broker_invalid_upstream_protocol:${parsed.protocol}`);
    }
    const ssrf = checkSsrfBlockedHost(parsed.hostname);
    if (ssrf) {
      throw new Error(`credential_broker_disallowed_upstream_host:${ssrf}`);
    }
    this.grants.set(key, {
      ...grant,
      provider: key,
    });
  }

  public issueToken(req: IssueBrokerTokenRequest): IssuedBrokerToken {
    const agentId = req.agentId.trim();
    const projectId = req.projectId.trim();
    if (!agentId || !projectId) {
      throw new Error("credential_broker_agent_and_project_required");
    }
    const normalizedScopes = [...new Set(req.scopes.map((s) => s.trim()).filter(Boolean))];
    if (normalizedScopes.length === 0) {
      throw new Error("credential_broker_at_least_one_scope_required");
    }

    const rawTtl = req.ttlMs ?? this.defaultTtlMs;
    const ttlMs = Number.isFinite(rawTtl)
      ? Math.min(this.maxTtlMs, Math.max(this.minTtlMs, Math.trunc(rawTtl)))
      : this.defaultTtlMs;

    const now = Date.now();
    const claims: BrokerTokenClaims = {
      tokenId: randomUUID(),
      agentId,
      projectId,
      scopes: normalizedScopes,
      issuedAt: now,
      expiresAt: now + ttlMs,
    };

    const headerPart = toBase64Url(JSON.stringify({ alg: "HS256", typ: "BF-BROKER" }));
    const payloadPart = toBase64Url(JSON.stringify(claims));
    const signingInput = `${headerPart}.${payloadPart}`;
    const sigPart = toBase64Url(createHmac("sha256", this.signingKey).update(signingInput).digest());
    const token = `${signingInput}.${sigPart}`;

    this.activeTokens.set(claims.tokenId, claims);
    this.recordAudit({
      timestamp: now,
      action: "issue",
      tokenId: claims.tokenId,
      agentId: claims.agentId,
      allowed: true,
      reason: "issued",
    });

    return {
      ...claims,
      token,
    };
  }

  public verifyToken(token: string): VerifyTokenResult {
    const trimmed = token.trim();
    const parts = trimmed.split(".");
    if (parts.length !== 3) {
      this.recordAudit({ timestamp: Date.now(), action: "verify", allowed: false, reason: "malformed_token" });
      return { valid: false, reason: "malformed_token" };
    }

    const [headerPart, payloadPart, sigPart] = parts;
    if (!headerPart || !payloadPart || !sigPart) {
      this.recordAudit({ timestamp: Date.now(), action: "verify", allowed: false, reason: "malformed_token" });
      return { valid: false, reason: "malformed_token" };
    }

    const signingInput = `${headerPart}.${payloadPart}`;
    const expectedSig = createHmac("sha256", this.signingKey).update(signingInput).digest();
    let providedSig: Buffer;
    try {
      providedSig = fromBase64Url(sigPart);
    } catch {
      this.recordAudit({ timestamp: Date.now(), action: "verify", allowed: false, reason: "invalid_signature_encoding" });
      return { valid: false, reason: "invalid_signature_encoding" };
    }

    if (providedSig.length !== expectedSig.length || !timingSafeEqual(providedSig, expectedSig)) {
      this.recordAudit({ timestamp: Date.now(), action: "verify", allowed: false, reason: "invalid_signature" });
      return { valid: false, reason: "invalid_signature" };
    }

    let claims: BrokerTokenClaims;
    try {
      const parsed = JSON.parse(fromBase64Url(payloadPart).toString("utf8")) as Partial<BrokerTokenClaims>;
      if (
        typeof parsed.tokenId !== "string" ||
        typeof parsed.agentId !== "string" ||
        typeof parsed.projectId !== "string" ||
        !Array.isArray(parsed.scopes) ||
        typeof parsed.issuedAt !== "number" ||
        typeof parsed.expiresAt !== "number"
      ) {
        this.recordAudit({ timestamp: Date.now(), action: "verify", allowed: false, reason: "invalid_claims" });
        return { valid: false, reason: "invalid_claims" };
      }
      claims = {
        tokenId: parsed.tokenId,
        agentId: parsed.agentId,
        projectId: parsed.projectId,
        scopes: parsed.scopes.filter((s): s is string => typeof s === "string"),
        issuedAt: parsed.issuedAt,
        expiresAt: parsed.expiresAt,
      };
    } catch {
      this.recordAudit({ timestamp: Date.now(), action: "verify", allowed: false, reason: "invalid_payload_json" });
      return { valid: false, reason: "invalid_payload_json" };
    }

    if (this.revokedTokenIds.has(claims.tokenId)) {
      this.recordAudit({
        timestamp: Date.now(),
        action: "verify",
        tokenId: claims.tokenId,
        agentId: claims.agentId,
        allowed: false,
        reason: "token_revoked",
      });
      return { valid: false, reason: "token_revoked" };
    }

    if (Date.now() >= claims.expiresAt) {
      this.activeTokens.delete(claims.tokenId);
      this.recordAudit({
        timestamp: Date.now(),
        action: "verify",
        tokenId: claims.tokenId,
        agentId: claims.agentId,
        allowed: false,
        reason: "token_expired",
      });
      return { valid: false, reason: "token_expired" };
    }

    this.recordAudit({
      timestamp: Date.now(),
      action: "verify",
      tokenId: claims.tokenId,
      agentId: claims.agentId,
      allowed: true,
      reason: "valid",
    });

    return { valid: true, claims };
  }

  public revokeToken(tokenOrId: string): boolean {
    const trimmed = tokenOrId.trim();
    if (!trimmed) return false;

    let tokenId = trimmed;
    if (trimmed.includes(".")) {
      const parts = trimmed.split(".");
      if (parts.length === 3 && parts[1]) {
        try {
          const parsed = JSON.parse(fromBase64Url(parts[1]).toString("utf8")) as { tokenId?: unknown };
          if (typeof parsed.tokenId === "string" && parsed.tokenId) {
            tokenId = parsed.tokenId;
          }
        } catch {
          return false;
        }
      }
    }

    const hadActive = this.activeTokens.delete(tokenId);
    const alreadyRevoked = this.revokedTokenIds.has(tokenId);
    this.revokedTokenIds.add(tokenId);

    this.recordAudit({
      timestamp: Date.now(),
      action: "revoke",
      tokenId,
      allowed: true,
      reason: hadActive ? "revoked" : alreadyRevoked ? "already_revoked" : "revoked_by_id",
    });

    return hadActive || !alreadyRevoked;
  }

  private hasGrantScope(claims: BrokerTokenClaims, grant: CredentialGrantConfig): boolean {
    const required = grant.requiredScope ?? `provider:${grant.provider}`;
    return (
      claims.scopes.includes("*") ||
      claims.scopes.includes(required) ||
      claims.scopes.includes(`grant:${grant.provider}`) ||
      claims.scopes.includes(grant.provider)
    );
  }

  private resolveUpstreamSecret(grant: CredentialGrantConfig): string | null {
    if (grant.secretValue && grant.secretValue.length > 0) {
      return grant.secretValue;
    }
    if (grant.secretEnvKey) {
      const val = process.env[grant.secretEnvKey];
      if (val && val.length > 0) return val;
    }
    return null;
  }

  /**
   * Exchange a valid scoped bearer token for a brokered proxy endpoint handle.
   * Never returns raw upstream API keys.
   */
  public exchangeScopedGrant(token: string, provider: string): ExchangeGrantResult {
    const normalizedProvider = provider.trim().toLowerCase();
    const verified = this.verifyToken(token);
    if (!verified.valid) {
      this.recordAudit({
        timestamp: Date.now(),
        action: "exchange",
        provider: normalizedProvider,
        allowed: false,
        reason: verified.reason,
      });
      return { ok: false, provider: normalizedProvider, reason: verified.reason };
    }

    const grant = this.grants.get(normalizedProvider);
    if (!grant) {
      this.recordAudit({
        timestamp: Date.now(),
        action: "exchange",
        tokenId: verified.claims.tokenId,
        agentId: verified.claims.agentId,
        provider: normalizedProvider,
        allowed: false,
        reason: "unknown_provider_grant",
      });
      return { ok: false, provider: normalizedProvider, reason: "unknown_provider_grant" };
    }

    if (!this.hasGrantScope(verified.claims, grant)) {
      this.recordAudit({
        timestamp: Date.now(),
        action: "exchange",
        tokenId: verified.claims.tokenId,
        agentId: verified.claims.agentId,
        provider: normalizedProvider,
        allowed: false,
        reason: "insufficient_token_scope",
      });
      return { ok: false, provider: normalizedProvider, reason: "insufficient_token_scope" };
    }

    const baseUrl = this.getUrl();
    const proxyUrl = baseUrl ? `${baseUrl}/v1/proxy/${encodeURIComponent(normalizedProvider)}` : `/v1/proxy/${encodeURIComponent(normalizedProvider)}`;

    this.recordAudit({
      timestamp: Date.now(),
      action: "exchange",
      tokenId: verified.claims.tokenId,
      agentId: verified.claims.agentId,
      provider: normalizedProvider,
      allowed: true,
      reason: "exchanged",
    });

    return {
      ok: true,
      provider: normalizedProvider,
      proxyUrl,
      expiresAt: verified.claims.expiresAt,
      scopes: [...verified.claims.scopes],
    };
  }

  public async start(): Promise<{ host: string; port: number; url: string }> {
    if (this.server && this.boundPort !== null) {
      return { host: "127.0.0.1", port: this.boundPort, url: `http://127.0.0.1:${this.boundPort}` };
    }

    const server = createServer((req, res) => {
      void this.handleRequest(req, res);
    });

    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        server.off("listening", onListening);
        reject(err);
      };
      const onListening = () => {
        server.off("error", onError);
        resolve();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(0, "127.0.0.1");
    });

    const addr = server.address();
    if (!addr || typeof addr === "string") {
      server.close();
      throw new Error("credential_broker_failed_to_bind_ephemeral_port");
    }

    this.server = server;
    this.boundPort = addr.port;
    return {
      host: "127.0.0.1",
      port: addr.port,
      url: `http://127.0.0.1:${addr.port}`,
    };
  }

  public async stop(): Promise<void> {
    const srv = this.server;
    this.server = null;
    this.boundPort = null;
    if (!srv) return;
    await new Promise<void>((resolve) => {
      srv.close(() => resolve());
    });
  }

  private sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
    res.writeHead(statusCode, { "content-type": "application/json; charset=utf-8" });
    res.end(JSON.stringify(body));
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    const method = (req.method ?? "GET").toUpperCase();

    if (method === "GET" && url.pathname === "/health") {
      this.sendJson(res, 200, { ok: true, service: "credential-broker" });
      return;
    }

    const bearer = readBearerFromHeader(req.headers.authorization);

    if (method === "POST" && url.pathname === "/v1/verify") {
      let token = bearer;
      if (!token) {
        try {
          const raw = await readJsonOrBufferBody(req);
          const parsed = raw.length > 0 ? (JSON.parse(raw.toString("utf8")) as { token?: unknown }) : {};
          if (typeof parsed.token === "string") token = parsed.token;
        } catch {
          this.sendJson(res, 400, { valid: false, reason: "invalid_request_body" });
          return;
        }
      }
      if (!token) {
        this.sendJson(res, 401, { valid: false, reason: "missing_bearer_token" });
        return;
      }
      const verified = this.verifyToken(token);
      if (!verified.valid) {
        this.sendJson(res, 401, verified);
        return;
      }
      this.sendJson(res, 200, verified);
      return;
    }

    if (method === "POST" && url.pathname === "/v1/revoke") {
      let tokenOrId = bearer ?? "";
      if (!tokenOrId) {
        try {
          const raw = await readJsonOrBufferBody(req);
          const parsed = raw.length > 0 ? (JSON.parse(raw.toString("utf8")) as { token?: unknown; tokenId?: unknown }) : {};
          tokenOrId =
            typeof parsed.token === "string"
              ? parsed.token
              : typeof parsed.tokenId === "string"
                ? parsed.tokenId
                : "";
        } catch {
          this.sendJson(res, 400, { revoked: false, reason: "invalid_request_body" });
          return;
        }
      }
      if (!tokenOrId) {
        this.sendJson(res, 400, { revoked: false, reason: "missing_token_or_id" });
        return;
      }
      const revoked = this.revokeToken(tokenOrId);
      this.sendJson(res, 200, { revoked });
      return;
    }

    if (method === "POST" && url.pathname === "/v1/exchange") {
      if (!bearer) {
        this.sendJson(res, 401, { ok: false, reason: "missing_bearer_token" });
        return;
      }
      let provider = "";
      try {
        const raw = await readJsonOrBufferBody(req);
        const parsed = raw.length > 0 ? (JSON.parse(raw.toString("utf8")) as { provider?: unknown; grant?: unknown }) : {};
        provider =
          typeof parsed.provider === "string"
            ? parsed.provider
            : typeof parsed.grant === "string"
              ? parsed.grant
              : "";
      } catch {
        this.sendJson(res, 400, { ok: false, reason: "invalid_request_body" });
        return;
      }
      if (!provider) {
        this.sendJson(res, 400, { ok: false, reason: "missing_provider" });
        return;
      }
      const result = this.exchangeScopedGrant(bearer, provider);
      this.sendJson(res, result.ok ? 200 : 403, result);
      return;
    }

    if (url.pathname.startsWith("/v1/proxy/")) {
      await this.handleProxyRequest(req, res, url, bearer);
      return;
    }

    this.sendJson(res, 404, { error: "not_found" });
  }

  private async handleProxyRequest(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
    bearer: string | null,
  ): Promise<void> {
    if (!bearer) {
      this.sendJson(res, 401, { error: "missing_bearer_token" });
      return;
    }

    const verified = this.verifyToken(bearer);
    if (!verified.valid) {
      this.sendJson(res, 401, { error: verified.reason });
      return;
    }

    const rest = url.pathname.slice("/v1/proxy/".length);
    const slashIdx = rest.indexOf("/");
    const providerRaw = slashIdx >= 0 ? rest.slice(0, slashIdx) : rest;
    const subPath = slashIdx >= 0 ? rest.slice(slashIdx) : "/";
    const provider = decodeURIComponent(providerRaw).trim().toLowerCase();

    const grant = this.grants.get(provider);
    if (!grant) {
      this.recordAudit({
        timestamp: Date.now(),
        action: "proxy",
        tokenId: verified.claims.tokenId,
        agentId: verified.claims.agentId,
        provider,
        allowed: false,
        reason: "unknown_provider_grant",
      });
      this.sendJson(res, 404, { error: "unknown_provider_grant" });
      return;
    }

    if (!this.hasGrantScope(verified.claims, grant)) {
      this.recordAudit({
        timestamp: Date.now(),
        action: "proxy",
        tokenId: verified.claims.tokenId,
        agentId: verified.claims.agentId,
        provider,
        allowed: false,
        reason: "insufficient_token_scope",
      });
      this.sendJson(res, 403, { error: "insufficient_token_scope" });
      return;
    }

    const upstreamSecret = this.resolveUpstreamSecret(grant);
    if (!upstreamSecret) {
      this.recordAudit({
        timestamp: Date.now(),
        action: "proxy",
        tokenId: verified.claims.tokenId,
        agentId: verified.claims.agentId,
        provider,
        allowed: false,
        reason: "upstream_credential_not_configured",
      });
      this.sendJson(res, 503, { error: "upstream_credential_not_configured" });
      return;
    }

    const base = grant.upstreamBaseUrl.replace(/\/+$/, "");
    const targetUrl = `${base}${subPath}${url.search}`;
    const body = await readJsonOrBufferBody(req);

    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers)) {
      if (v === undefined) continue;
      const lower = k.toLowerCase();
      if (lower === "host" || lower === "authorization" || lower === "connection" || lower === "content-length") {
        continue;
      }
      headers.set(k, Array.isArray(v) ? v.join(", ") : v);
    }

    const headerName = grant.authHeaderName ?? "Authorization";
    const scheme = grant.authScheme === undefined ? "Bearer" : grant.authScheme;
    headers.set(headerName, scheme ? `${scheme} ${upstreamSecret}` : upstreamSecret);

    try {
      const upstreamRes = await fetch(targetUrl, {
        method: req.method ?? "GET",
        headers,
        body: req.method === "GET" || req.method === "HEAD" ? undefined : body,
        signal: AbortSignal.timeout(30_000),
      });

      this.recordAudit({
        timestamp: Date.now(),
        action: "proxy",
        tokenId: verified.claims.tokenId,
        agentId: verified.claims.agentId,
        provider,
        allowed: true,
        reason: `proxied_${upstreamRes.status}`,
      });

      const respHeaders: Record<string, string> = {};
      upstreamRes.headers.forEach((value, key) => {
        if (key.toLowerCase() === "transfer-encoding") return;
        respHeaders[key] = value;
      });
      const respBuf = Buffer.from(await upstreamRes.arrayBuffer());
      res.writeHead(upstreamRes.status, respHeaders);
      res.end(respBuf);
    } catch {
      this.sendJson(res, 502, { error: "upstream_proxy_failed" });
    }
  }
}
