import { lookup } from "node:dns/promises";
import { type IncomingMessage, type Server, type ServerResponse, createServer, request as httpRequest } from "node:http";
import { request as httpsRequest } from "node:https";
import { type Socket, connect as netConnect, isIP } from "node:net";

export interface EgressProxyOptions {
  allowlistDomains?: string[];
  allowedPorts?: number[];
  maxAuditEntries?: number;
  connectTimeoutMs?: number;
  requestTimeoutMs?: number;
}

export interface EgressTargetDecision {
  allowed: boolean;
  reason: string;
  host: string;
  port: number;
}

export interface EgressAuditEntry {
  timestamp: number;
  method: string;
  host: string;
  port: number;
  allowed: boolean;
  reason: string;
  statusCode?: number;
}

const DEFAULT_MAX_AUDIT_ENTRIES = 500;
const DEFAULT_CONNECT_TIMEOUT_MS = 10_000;
const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

const BLOCKED_HOSTNAMES = new Set([
  "localhost",
  "ip6-localhost",
  "ip6-loopback",
  "localhost.localdomain",
  "metadata.google.internal",
  "metadata.goog",
  "metadata",
  "instance-data",
]);

function normalizeHost(rawHost: string): string {
  let host = rawHost.trim().toLowerCase();
  if (host.startsWith("[") && host.endsWith("]")) {
    host = host.slice(1, -1);
  }
  const zoneIdx = host.indexOf("%");
  if (zoneIdx >= 0) {
    host = host.slice(0, zoneIdx);
  }
  while (host.endsWith(".")) {
    host = host.slice(0, -1);
  }
  return host;
}

function parseIpv4Segments(host: string): [number, number, number, number] | null {
  const parts = host.split(".");
  if (parts.length !== 4) return null;
  const nums: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return null;
    if (part.length > 1 && part.startsWith("0")) return null;
    const n = Number.parseInt(part, 10);
    if (n < 0 || n > 255) return null;
    nums.push(n);
  }
  if (nums.length !== 4) return null;
  const [a, b, c, d] = nums;
  if (a === undefined || b === undefined || c === undefined || d === undefined) return null;
  return [a, b, c, d];
}

function isBlockedIpv4Tuple(octets: [number, number, number, number]): string | null {
  const [a, b, c] = octets;
  if (a === 0) return "ssrf_unspecified_ipv4_blocked";
  if (a === 127) return "ssrf_loopback_ipv4_blocked";
  if (a === 10) return "ssrf_rfc1918_10_blocked";
  if (a === 172 && b >= 16 && b <= 31) return "ssrf_rfc1918_172_blocked";
  if (a === 192 && b === 168) return "ssrf_rfc1918_192_168_blocked";
  if (a === 169 && b === 254) return "ssrf_link_local_metadata_blocked";
  if (a === 100 && b >= 64 && b <= 127) return "ssrf_cgnat_blocked";
  if (a === 192 && b === 0 && c === 0) return "ssrf_ietf_protocol_ipv4_blocked";
  if (a === 192 && b === 0 && c === 2) return "ssrf_test_net_1_blocked";
  if (a === 198 && (b === 18 || b === 19)) return "ssrf_benchmark_ipv4_blocked";
  if (a === 198 && b === 51 && c === 100) return "ssrf_test_net_2_blocked";
  if (a === 203 && b === 0 && c === 113) return "ssrf_test_net_3_blocked";
  if (a >= 224) return "ssrf_multicast_or_reserved_ipv4_blocked";
  return null;
}

/**
 * Parse an IPv6 address (without brackets or zone index) into 8 16-bit segments.
 * Handles `::` compression and embedded IPv4 tails (e.g. `::ffff:127.0.0.1`).
 */
function parseIpv6Groups(host: string): number[] | null {
  if (!host.includes(":")) return null;
  const doubleColonParts = host.split("::");
  if (doubleColonParts.length > 2) return null;

  const parseSide = (side: string): number[] | null => {
    if (!side) return [];
    const tokens = side.split(":");
    const out: number[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (!tok) return null;
      if (tok.includes(".")) {
        if (i !== tokens.length - 1) return null;
        const v4 = parseIpv4Segments(tok);
        if (!v4) return null;
        out.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/i.test(tok)) return null;
        out.push(Number.parseInt(tok, 16));
      }
    }
    return out;
  };

  if (doubleColonParts.length === 1) {
    const groups = parseSide(doubleColonParts[0] ?? "");
    return groups && groups.length === 8 ? groups : null;
  }

  const left = parseSide(doubleColonParts[0] ?? "");
  const right = parseSide(doubleColonParts[1] ?? "");
  if (!left || !right) return null;
  const missing = 8 - (left.length + right.length);
  if (missing < 1) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function isBlockedIpv6Groups(groups: number[]): string | null {
  const g0 = groups[0] ?? 0;
  const g1 = groups[1] ?? 0;
  const g2 = groups[2] ?? 0;
  const g3 = groups[3] ?? 0;
  const g4 = groups[4] ?? 0;
  const g5 = groups[5] ?? 0;
  const g6 = groups[6] ?? 0;
  const g7 = groups[7] ?? 0;

  const isZeroPrefix5 = g0 === 0 && g1 === 0 && g2 === 0 && g3 === 0 && g4 === 0;
  if (isZeroPrefix5 && g5 === 0 && g6 === 0 && g7 === 0) {
    return "ssrf_unspecified_ipv6_blocked";
  }
  if (isZeroPrefix5 && g5 === 0 && g6 === 0 && g7 === 1) {
    return "ssrf_loopback_ipv6_blocked";
  }
  // IPv4-mapped IPv6 (::ffff:a.b.c.d) or IPv4-compatible IPv6 (::a.b.c.d)
  if ((isZeroPrefix5 && g5 === 0xffff) || (isZeroPrefix5 && g5 === 0 && (g6 !== 0 || g7 > 1))) {
    const mapped: [number, number, number, number] = [
      (g6 >> 8) & 0xff,
      g6 & 0xff,
      (g7 >> 8) & 0xff,
      g7 & 0xff,
    ];
    const v4Reason = isBlockedIpv4Tuple(mapped);
    return v4Reason ? `ssrf_ipv4_mapped_${v4Reason}` : "ssrf_ipv4_mapped_ipv6_blocked";
  }
  // 64:ff9b::/96 NAT64 or 100::/64 discard
  if (g0 === 0x0064 && g1 === 0xff9b && g2 === 0 && g3 === 0 && g4 === 0 && g5 === 0) {
    return "ssrf_nat64_ipv6_blocked";
  }
  // fc00::/7 Unique Local Addresses (fc00..fdff)
  if ((g0 & 0xfe00) === 0xfc00) {
    return "ssrf_ula_ipv6_blocked";
  }
  // fe80::/10 Link-local (fe80..febf)
  if ((g0 & 0xffc0) === 0xfe80) {
    return "ssrf_link_local_ipv6_blocked";
  }
  // fec0::/10 Deprecated site-local (fec0..feff)
  if ((g0 & 0xffc0) === 0xfec0) {
    return "ssrf_site_local_ipv6_blocked";
  }
  // ff00::/8 Multicast
  if ((g0 & 0xff00) === 0xff00) {
    return "ssrf_multicast_ipv6_blocked";
  }
  return null;
}

/**
 * Detect non-canonical numeric/octal/hex IPv4 encodings (e.g. `2130706433`, `0x7f000001`, `0177.0.0.1`, `127.1`)
 * that bypass naive string checks.
 */
function isObfuscatedNumericIpLiteral(host: string): boolean {
  if (/^(?:0x[0-9a-f]+|0[0-7]+|\d+)$/i.test(host)) {
    return true;
  }
  const parts = host.split(".");
  if (parts.some((p) => /^0x[0-9a-f]+$/i.test(p))) {
    return true;
  }
  if (parts.length >= 2 && parts.length <= 4) {
    const allNumericSegments = parts.every((p) => /^(?:0x[0-9a-f]+|0[0-7]*|\d+)$/i.test(p));
    if (allNumericSegments && !parseIpv4Segments(host)) {
      return true;
    }
  }
  return false;
}

export function checkSsrfBlockedHost(rawHost: string): string | null {
  const host = normalizeHost(rawHost);
  if (!host) return "invalid_empty_host";
  if (host.includes("\0") || /[\s/\\@]/.test(host)) return "invalid_host_characters";

  if (BLOCKED_HOSTNAMES.has(host) || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal")) {
    return `ssrf_blocked_hostname:${host}`;
  }

  const v4 = parseIpv4Segments(host);
  if (v4) {
    return isBlockedIpv4Tuple(v4);
  }

  if (isObfuscatedNumericIpLiteral(host)) {
    return `ssrf_obfuscated_ip_blocked:${host}`;
  }

  const v6 = parseIpv6Groups(host);
  if (v6) {
    return isBlockedIpv6Groups(v6);
  }

  if (host.includes(":")) {
    return `ssrf_malformed_ipv6_blocked:${host}`;
  }

  return null;
}

function matchesAllowlistPattern(host: string, patternRaw: string): boolean {
  const pattern = normalizeHost(patternRaw);
  if (!pattern) return false;
  if (pattern.startsWith("*.")) {
    const suffix = pattern.slice(1); // ".example.com"
    if (suffix.length < 3) return false;
    return host.endsWith(suffix) && host.length > suffix.length;
  }
  return host === pattern;
}

function parseConnectAuthority(authority: string): { host: string; port: number } | null {
  const trimmed = authority.trim();
  if (!trimmed) return null;
  if (trimmed.startsWith("[")) {
    const closeIdx = trimmed.indexOf("]");
    if (closeIdx < 0) return null;
    const host = trimmed.slice(1, closeIdx);
    const rest = trimmed.slice(closeIdx + 1);
    if (!rest.startsWith(":")) return null;
    const port = Number.parseInt(rest.slice(1), 10);
    if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
    return { host, port };
  }
  const colonIdx = trimmed.lastIndexOf(":");
  if (colonIdx <= 0) return null;
  const host = trimmed.slice(0, colonIdx);
  const portStr = trimmed.slice(colonIdx + 1);
  if (!/^\d+$/.test(portStr)) return null;
  const port = Number.parseInt(portStr, 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  return { host, port };
}

function stripHopByHopHeaders(headers: IncomingMessage["headers"]): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  const hopByHop = new Set([
    "connection",
    "keep-alive",
    "proxy-authenticate",
    "proxy-authorization",
    "proxy-connection",
    "te",
    "trailer",
    "transfer-encoding",
    "upgrade",
  ]);
  for (const [k, v] of Object.entries(headers)) {
    if (v === undefined) continue;
    if (hopByHop.has(k.toLowerCase())) continue;
    out[k] = v;
  }
  return out;
}

/**
 * Loopback-only (`127.0.0.1:0` ephemeral port) HTTP forward and CONNECT egress proxy
 * enforcing a strict domain allowlist and an SSRF blocklist (loopback, RFC1918,
 * link-local/cloud metadata, ULA, and DNS-rebinding resolution checks).
 */
export class LoopbackEgressProxy {
  private allowlist: string[];
  private readonly allowedPorts: Set<number> | null;
  private readonly maxAuditEntries: number;
  private readonly connectTimeoutMs: number;
  private readonly requestTimeoutMs: number;
  private readonly auditLog: EgressAuditEntry[] = [];
  private readonly activeSockets = new Set<Socket>();
  private server: Server | null = null;
  private boundPort: number | null = null;

  constructor(options?: EgressProxyOptions) {
    this.allowlist = [...(options?.allowlistDomains ?? [])];
    this.allowedPorts = options?.allowedPorts ? new Set(options.allowedPorts) : null;
    this.maxAuditEntries = Math.max(1, options?.maxAuditEntries ?? DEFAULT_MAX_AUDIT_ENTRIES);
    this.connectTimeoutMs = options?.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
    this.requestTimeoutMs = options?.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  }

  public setAllowlistDomains(domains: string[]): void {
    this.allowlist = [...domains];
  }

  public getAllowlistDomains(): string[] {
    return [...this.allowlist];
  }

  public getPort(): number | null {
    return this.boundPort;
  }

  public getUrl(): string | null {
    return this.boundPort !== null ? `http://127.0.0.1:${this.boundPort}` : null;
  }

  public getAuditLog(): EgressAuditEntry[] {
    return this.auditLog.map((entry) => ({ ...entry }));
  }

  public clearAuditLog(): void {
    this.auditLog.length = 0;
  }

  private recordAudit(entry: EgressAuditEntry): void {
    this.auditLog.push(entry);
    if (this.auditLog.length > this.maxAuditEntries) {
      this.auditLog.splice(0, this.auditLog.length - this.maxAuditEntries);
    }
  }

  public evaluateTarget(host: string, port: number): EgressTargetDecision {
    const normalizedHost = normalizeHost(host);
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      return { allowed: false, reason: "invalid_port", host: normalizedHost, port };
    }
    if (this.allowedPorts && !this.allowedPorts.has(port)) {
      return { allowed: false, reason: `port_not_allowed:${port}`, host: normalizedHost, port };
    }

    const ssrfReason = checkSsrfBlockedHost(normalizedHost);
    if (ssrfReason) {
      return { allowed: false, reason: ssrfReason, host: normalizedHost, port };
    }

    if (this.allowlist.length === 0) {
      return { allowed: false, reason: "allowlist_empty_deny_all", host: normalizedHost, port };
    }

    const matched = this.allowlist.some((pattern) => matchesAllowlistPattern(normalizedHost, pattern));
    if (!matched) {
      return { allowed: false, reason: `domain_not_in_allowlist:${normalizedHost}`, host: normalizedHost, port };
    }

    return { allowed: true, reason: "allowed", host: normalizedHost, port };
  }

  public isTargetAllowed(host: string, port: number): boolean {
    return this.evaluateTarget(host, port).allowed;
  }

  private async resolveSafeAddress(host: string): Promise<{ ok: true; address: string; family: 4 | 6 } | { ok: false; reason: string }> {
    const ipFamily = isIP(host);
    if (ipFamily === 4 || ipFamily === 6) {
      const ssrf = checkSsrfBlockedHost(host);
      if (ssrf) return { ok: false, reason: ssrf };
      return { ok: true, address: host, family: ipFamily };
    }
    try {
      const records = await lookup(host, { all: true, verbatim: true });
      if (records.length === 0) {
        return { ok: false, reason: "dns_no_records" };
      }
      for (const rec of records) {
        const ssrf = checkSsrfBlockedHost(rec.address);
        if (ssrf) {
          return { ok: false, reason: `dns_rebinding_${ssrf}` };
        }
      }
      const first = records[0];
      if (!first) return { ok: false, reason: "dns_no_records" };
      return { ok: true, address: first.address, family: first.family === 6 ? 6 : 4 };
    } catch {
      return { ok: false, reason: "dns_lookup_failed" };
    }
  }

  public async start(): Promise<{ host: string; port: number; url: string }> {
    if (this.server && this.boundPort !== null) {
      return { host: "127.0.0.1", port: this.boundPort, url: `http://127.0.0.1:${this.boundPort}` };
    }

    const server = createServer((req, res) => {
      void this.handleHttpRequest(req, res);
    });

    server.on("connect", (req, clientSocket, head) => {
      void this.handleConnect(req, clientSocket as Socket, head);
    });

    server.on("connection", (socket) => {
      this.activeSockets.add(socket);
      socket.once("close", () => {
        this.activeSockets.delete(socket);
      });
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
      throw new Error("egress_proxy_failed_to_bind_ephemeral_port");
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
    for (const sock of this.activeSockets) {
      try {
        sock.destroy();
      } catch {
        // Ignore socket teardown error.
      }
    }
    this.activeSockets.clear();
    if (!srv) return;
    await new Promise<void>((resolve) => {
      srv.close(() => resolve());
    });
  }

  private async handleHttpRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const rawUrl = req.url ?? "";
    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      this.recordAudit({
        timestamp: Date.now(),
        method: req.method ?? "GET",
        host: "",
        port: 0,
        allowed: false,
        reason: "invalid_proxy_url",
        statusCode: 400,
      });
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "invalid_proxy_url" }));
      return;
    }

    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      this.recordAudit({
        timestamp: Date.now(),
        method: req.method ?? "GET",
        host: parsed.hostname,
        port: 0,
        allowed: false,
        reason: `disallowed_protocol:${parsed.protocol}`,
        statusCode: 403,
      });
      res.writeHead(403, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "disallowed_protocol" }));
      return;
    }

    const port = parsed.port ? Number.parseInt(parsed.port, 10) : parsed.protocol === "https:" ? 443 : 80;
    const decision = this.evaluateTarget(parsed.hostname, port);
    if (!decision.allowed) {
      this.recordAudit({
        timestamp: Date.now(),
        method: req.method ?? "GET",
        host: decision.host,
        port: decision.port,
        allowed: false,
        reason: decision.reason,
        statusCode: 403,
      });
      res.writeHead(403, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: decision.reason }));
      return;
    }

    const resolved = await this.resolveSafeAddress(decision.host);
    if (!resolved.ok) {
      this.recordAudit({
        timestamp: Date.now(),
        method: req.method ?? "GET",
        host: decision.host,
        port: decision.port,
        allowed: false,
        reason: resolved.reason,
        statusCode: 403,
      });
      res.writeHead(403, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: resolved.reason }));
      return;
    }

    const requestFn = parsed.protocol === "https:" ? httpsRequest : httpRequest;
    const upstreamReq = requestFn(
      {
        host: resolved.address,
        port: decision.port,
        servername: parsed.protocol === "https:" ? decision.host : undefined,
        method: req.method ?? "GET",
        path: `${parsed.pathname}${parsed.search}`,
        headers: {
          ...stripHopByHopHeaders(req.headers),
          host: parsed.host,
        },
        timeout: this.requestTimeoutMs,
      },
      (upstreamRes) => {
        const statusCode = upstreamRes.statusCode ?? 502;
        this.recordAudit({
          timestamp: Date.now(),
          method: req.method ?? "GET",
          host: decision.host,
          port: decision.port,
          allowed: true,
          reason: "allowed",
          statusCode,
        });
        res.writeHead(statusCode, upstreamRes.headers);
        upstreamRes.pipe(res);
      },
    );

    upstreamReq.on("timeout", () => {
      upstreamReq.destroy(new Error("upstream_timeout"));
    });

    upstreamReq.on("error", () => {
      if (!res.headersSent) {
        res.writeHead(502, { "content-type": "application/json" });
        res.end(JSON.stringify({ error: "egress_upstream_error" }));
      } else {
        res.destroy();
      }
    });

    req.pipe(upstreamReq);
  }

  private async handleConnect(req: IncomingMessage, clientSocket: Socket, head: Buffer): Promise<void> {
    this.activeSockets.add(clientSocket);
    clientSocket.once("close", () => {
      this.activeSockets.delete(clientSocket);
    });

    const parsed = parseConnectAuthority(req.url ?? "");
    if (!parsed) {
      this.recordAudit({
        timestamp: Date.now(),
        method: "CONNECT",
        host: req.url ?? "",
        port: 0,
        allowed: false,
        reason: "invalid_connect_authority",
        statusCode: 400,
      });
      clientSocket.end("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
      return;
    }

    const decision = this.evaluateTarget(parsed.host, parsed.port);
    if (!decision.allowed) {
      this.recordAudit({
        timestamp: Date.now(),
        method: "CONNECT",
        host: decision.host,
        port: decision.port,
        allowed: false,
        reason: decision.reason,
        statusCode: 403,
      });
      clientSocket.end(`HTTP/1.1 403 Forbidden\r\nX-Egress-Deny-Reason: ${decision.reason}\r\nConnection: close\r\n\r\n`);
      return;
    }

    const resolved = await this.resolveSafeAddress(decision.host);
    if (!resolved.ok) {
      this.recordAudit({
        timestamp: Date.now(),
        method: "CONNECT",
        host: decision.host,
        port: decision.port,
        allowed: false,
        reason: resolved.reason,
        statusCode: 403,
      });
      clientSocket.end(`HTTP/1.1 403 Forbidden\r\nX-Egress-Deny-Reason: ${resolved.reason}\r\nConnection: close\r\n\r\n`);
      return;
    }

    const upstreamSocket = netConnect({
      host: resolved.address,
      port: decision.port,
      family: resolved.family,
    });
    this.activeSockets.add(upstreamSocket);
    upstreamSocket.setTimeout(this.connectTimeoutMs);

    let established = false;
    upstreamSocket.once("connect", () => {
      established = true;
      upstreamSocket.setTimeout(0);
      this.recordAudit({
        timestamp: Date.now(),
        method: "CONNECT",
        host: decision.host,
        port: decision.port,
        allowed: true,
        reason: "allowed",
        statusCode: 200,
      });
      clientSocket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length > 0) {
        upstreamSocket.write(head);
      }
      upstreamSocket.pipe(clientSocket);
      clientSocket.pipe(upstreamSocket);
    });

    const cleanup = () => {
      this.activeSockets.delete(upstreamSocket);
      if (!clientSocket.destroyed) clientSocket.destroy();
      if (!upstreamSocket.destroyed) upstreamSocket.destroy();
    };

    upstreamSocket.once("timeout", () => {
      if (!established && !clientSocket.destroyed) {
        clientSocket.end("HTTP/1.1 504 Gateway Timeout\r\nConnection: close\r\n\r\n");
      }
      cleanup();
    });

    upstreamSocket.once("error", () => {
      if (!established && !clientSocket.destroyed) {
        clientSocket.end("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
      }
      cleanup();
    });

    clientSocket.once("error", cleanup);
    clientSocket.once("close", cleanup);
    upstreamSocket.once("close", cleanup);
  }
}
