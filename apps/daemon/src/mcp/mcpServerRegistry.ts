import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import {
  newId,
  type McpServerConfigRecord,
  type McpToolSchemaEntry,
} from "@bot-factory/shared";
import { scrubToolCallTitle, type SecretScrubber } from "../config";
import type { StateDatabase } from "../db/database";
import { assertNoPlaintextSecrets, sanitizeMcpServerForExposure } from "../runtimes/secretGuard";
import type { ToolDefinition } from "../runtimes/types";
import { buildSafeSpawnCommand } from "../runtimes/winSpawn";
import { checkSsrfBlockedHost } from "../sandbox/egressProxy";

const EXTERNAL_MCP_PREFIX = "mcp__";
const MCP_REQUEST_TIMEOUT_MS = 12_000;

const SAFE_MCP_ENV_KEYS = [
  "PATH",
  "Path",
  "PATHEXT",
  "SYSTEMROOT",
  "SystemRoot",
  "COMSPEC",
  "ComSpec",
  "TEMP",
  "TMP",
  "HOME",
  "USERPROFILE",
  "LANG",
  "NODE_EXTRA_CA_CERTS",
];

export function formatExternalMcpToolName(serverName: string, toolName: string): string {
  const safeServer = serverName.trim().replace(/[^a-zA-Z0-9_-]+/g, "_");
  const safeTool = toolName.trim().replace(/[^a-zA-Z0-9_-]+/g, "_");
  return `${EXTERNAL_MCP_PREFIX}${safeServer}__${safeTool}`;
}

export function isExternalMcpToolName(name: string): boolean {
  return name.startsWith(EXTERNAL_MCP_PREFIX) && name.indexOf("__", EXTERNAL_MCP_PREFIX.length) > EXTERNAL_MCP_PREFIX.length;
}

export function parseExternalMcpToolName(name: string): { serverSlug: string; toolName: string } | null {
  if (!isExternalMcpToolName(name)) return null;
  const rest = name.slice(EXTERNAL_MCP_PREFIX.length);
  const sep = rest.indexOf("__");
  if (sep <= 0) return null;
  return {
    serverSlug: rest.slice(0, sep),
    toolName: rest.slice(sep + 2),
  };
}

function isExplicitLocalMcpAllowed(allowLocalhost?: boolean): boolean {
  if (allowLocalhost === true) return true;
  return process.env.BOT_FACTORY_ALLOW_LOCAL_MCP === "1";
}

function isStrictLoopbackHost(rawHost: string): boolean {
  const host = rawHost.trim().toLowerCase().replace(/^\[|\]$/g, "");
  return host === "localhost" || host === "127.0.0.1" || host === "::1";
}

/**
 * Synchronous URL & literal-host SSRF validation for HTTP/SSE MCP endpoints.
 */
export function assertSafeMcpEndpointUrlSync(
  rawUrl: string,
  opts?: { allowLocalhost?: boolean },
): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new Error("mcp_http_url_invalid");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`mcp_http_protocol_forbidden:${parsed.protocol}`);
  }
  if (parsed.username || parsed.password) {
    throw new Error("mcp_http_url_credentials_forbidden");
  }
  const host = parsed.hostname.trim().toLowerCase();
  if (!host) {
    throw new Error("mcp_http_host_required");
  }
  const allowLocal = isExplicitLocalMcpAllowed(opts?.allowLocalhost);
  const ssrfReason = checkSsrfBlockedHost(host);
  if (ssrfReason) {
    if (allowLocal && isStrictLoopbackHost(host)) {
      return parsed;
    }
    throw new Error(`mcp_ssrf_blocked:${ssrfReason}`);
  }
  return parsed;
}

/**
 * Full async SSRF & DNS-rebinding egress guard run before every HTTP/SSE MCP fetch.
 */
export async function assertSafeMcpEndpointUrl(
  rawUrl: string,
  opts?: { allowLocalhost?: boolean },
): Promise<URL> {
  const parsed = assertSafeMcpEndpointUrlSync(rawUrl, opts);
  const host = parsed.hostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
  const allowLocal = isExplicitLocalMcpAllowed(opts?.allowLocalhost);

  if (isIP(host) === 0 && !(allowLocal && host === "localhost")) {
    let records: Array<{ address: string; family: number }>;
    try {
      records = await lookup(host, { all: true, verbatim: true });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(`mcp_dns_lookup_failed:${msg}`);
    }
    if (!records || records.length === 0) {
      throw new Error("mcp_dns_lookup_empty");
    }
    for (const rec of records) {
      const ssrfReason = checkSsrfBlockedHost(rec.address);
      if (ssrfReason) {
        if (allowLocal && isStrictLoopbackHost(rec.address)) continue;
        throw new Error(`mcp_ssrf_dns_blocked:${ssrfReason}`);
      }
    }
  }
  return parsed;
}

interface JsonRpcResponse {
  jsonrpc?: string;
  id?: number | string | null;
  result?: Record<string, unknown>;
  error?: { code?: number; message?: string };
}

/**
 * T3-Standard External MCP Server Registry.
 * - Stores external `stdio` and `http`/`sse` MCP servers in SQLite v8 (`mcp_servers`).
 * - Resolves secret env/header references from the secrets store at runtime (never stores plaintext secrets).
 * - Enforces strict per-bot binding (`bot_profile_mcp_servers`).
 * - Scrubs all tool titles and outputs through `scrubToolCallTitle()` + `SecretScrubber`.
 */
export class McpServerRegistry {
  private readonly toolsCache = new Map<string, McpToolSchemaEntry[]>();

  constructor(
    private readonly db: StateDatabase,
    private readonly getSecrets: () => Record<string, string>,
    private readonly scrubber: SecretScrubber,
  ) {}

  public listServers(): McpServerConfigRecord[] {
    return this.db.listMcpServers().map((srv) => sanitizeMcpServerForExposure(srv, this.scrubber));
  }

  public sanitizeServer(server: McpServerConfigRecord): McpServerConfigRecord {
    return sanitizeMcpServerForExposure(server, this.scrubber);
  }

  public getServer(idOrName: string): McpServerConfigRecord | null {
    return this.db.getMcpServer(idOrName) ?? this.db.getMcpServerByName(idOrName);
  }

  public upsertServer(input: {
    id?: string;
    name: string;
    transport: McpServerConfigRecord["transport"];
    command?: string | null;
    args?: string[];
    url?: string | null;
    env?: Record<string, string>;
    headers?: Record<string, string>;
    secretRefs?: Record<string, string>;
    enabled?: boolean;
  }): McpServerConfigRecord {
    const cleanName = input.name.trim();
    if (!cleanName) throw new Error("mcp_server_name_required");
    if (input.transport === "stdio" && !input.command?.trim()) {
      throw new Error("mcp_stdio_command_required");
    }
    if (input.transport === "http" || input.transport === "sse") {
      if (!input.url?.trim()) {
        throw new Error("mcp_http_url_required");
      }
      assertSafeMcpEndpointUrlSync(input.url);
    }
    assertNoPlaintextSecrets(input.env, "mcp.env");
    assertNoPlaintextSecrets(input.headers, "mcp.headers");

    const existing = (input.id ? this.db.getMcpServer(input.id) : null) ?? this.db.getMcpServerByName(cleanName);
    const now = Date.now();
    const record: McpServerConfigRecord = {
      id: existing?.id ?? input.id?.trim() ?? newId("mcp"),
      name: cleanName,
      transport: input.transport,
      command: input.command?.trim() ?? null,
      args: input.args ?? existing?.args ?? [],
      url: input.url?.trim() ?? null,
      env: input.env ?? existing?.env ?? {},
      headers: input.headers ?? existing?.headers ?? {},
      secretRefs: input.secretRefs ?? existing?.secretRefs ?? {},
      enabled: input.enabled ?? existing?.enabled ?? true,
      cachedTools: existing?.cachedTools ?? [],
      lastTestedAt: existing?.lastTestedAt ?? null,
      lastStatus: existing?.lastStatus ?? "unknown",
      lastError: existing?.lastError ?? null,
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
    };
    return this.db.upsertMcpServer(record);
  }

  public deleteServer(id: string): boolean {
    this.toolsCache.delete(id);
    return this.db.deleteMcpServer(id);
  }

  public setBotBinding(profileId: string, serverId: string, bound: boolean): { profileId: string; serverId: string; bound: boolean } {
    const profile = this.db.getBotProfile(profileId);
    if (!profile) throw new Error(`bot_profile_not_found:${profileId}`);
    const server = this.getServer(serverId);
    if (!server) throw new Error(`mcp_server_not_found:${serverId}`);
    if (bound) {
      this.db.bindMcpServerToProfile(profile.id, server.id);
    } else {
      this.db.unbindMcpServerFromProfile(profile.id, server.id);
    }
    return { profileId: profile.id, serverId: server.id, bound };
  }

  /**
   * Resolves runtime env (for stdio) or headers (for http/sse) by combining non-secret
   * config values with secretRefs looked up strictly from the secrets store.
   */
  public resolveRuntimeSecrets(server: McpServerConfigRecord): {
    env: Record<string, string>;
    headers: Record<string, string>;
  } {
    const secrets = this.getSecrets();
    const env: Record<string, string> = {};
    for (const key of SAFE_MCP_ENV_KEYS) {
      const v = process.env[key];
      if (v !== undefined) env[key] = v;
    }
    for (const [k, v] of Object.entries(server.env ?? {})) {
      if (k.toUpperCase() === "BOT_FACTORY_TOKEN") continue;
      env[k] = v;
    }
    const headers: Record<string, string> = { ...(server.headers ?? {}) };

    for (const [targetKey, secretName] of Object.entries(server.secretRefs ?? {})) {
      const secretVal = secrets[secretName];
      if (!secretVal) continue;
      if (server.transport === "stdio") {
        if (targetKey.toUpperCase() !== "BOT_FACTORY_TOKEN") {
          env[targetKey] = secretVal;
        }
      } else {
        headers[targetKey] = secretVal;
      }
    }
    return { env, headers };
  }

  public getBoundMcpServersForProfile(profileId: string | null | undefined): Array<{
    name: string;
    command: string;
    args: string[];
    env?: Record<string, string>;
  }> {
    if (!profileId?.trim()) return [];
    const bound = this.db.listProfileMcpServers(profileId.trim());
    const out: Array<{ name: string; command: string; args: string[]; env?: Record<string, string> }> = [];
    for (const srv of bound) {
      if (!srv.enabled || srv.transport !== "stdio" || !srv.command) continue;
      const { env } = this.resolveRuntimeSecrets(srv);
      out.push({
        name: srv.name,
        command: srv.command,
        args: srv.args ?? [],
        env,
      });
    }
    return out;
  }

  public getBoundToolDefinitionsForProfile(profileId: string | null | undefined): ToolDefinition[] {
    if (!profileId?.trim()) return [];
    const bound = this.db.listProfileMcpServers(profileId.trim());
    const defs: ToolDefinition[] = [];
    for (const srv of bound) {
      if (!srv.enabled) continue;
      const tools = this.toolsCache.get(srv.id) ?? srv.cachedTools ?? [];
      for (const t of tools) {
        defs.push({
          name: formatExternalMcpToolName(srv.name, t.name),
          description: `[MCP:${srv.name}] ${(t.description ?? t.name).slice(0, 120)}`,
          parametersJsonSchema: t.inputSchema ?? { type: "object", properties: {} },
        });
      }
    }
    return defs;
  }

  public async testAndDiscoverServer(serverId: string): Promise<{
    ok: boolean;
    server: McpServerConfigRecord;
    tools: McpToolSchemaEntry[];
    error?: string;
  }> {
    const server = this.getServer(serverId);
    if (!server) throw new Error(`mcp_server_not_found:${serverId}`);

    try {
      const tools =
        server.transport === "stdio"
          ? await this.discoverStdioTools(server)
          : await this.discoverHttpTools(server);
      this.toolsCache.set(server.id, tools);
      const updated =
        this.db.updateMcpServerDiscovery({
          id: server.id,
          cachedTools: tools,
          lastStatus: "ok",
          lastError: null,
        }) ?? { ...server, cachedTools: tools, lastStatus: "ok" as const, lastError: null };
      return { ok: true, server: updated, tools };
    } catch (err) {
      const cleanErr = this.scrubber.scrub(err instanceof Error ? err.message : String(err));
      const updated =
        this.db.updateMcpServerDiscovery({
          id: server.id,
          cachedTools: server.cachedTools ?? [],
          lastStatus: "error",
          lastError: cleanErr,
        }) ?? { ...server, lastStatus: "error" as const, lastError: cleanErr };
      return { ok: false, server: updated, tools: updated.cachedTools ?? [], error: cleanErr };
    }
  }

  public async invokeBoundToolForProfile(
    profileId: string | null | undefined,
    qualifiedToolName: string,
    args: Record<string, unknown>,
  ): Promise<{
    ok: boolean;
    scrubbedTitle: string;
    serverId?: string;
    serverName?: string;
    toolName?: string;
    output?: unknown;
    error?: string;
  }> {
    const parsed = parseExternalMcpToolName(qualifiedToolName);
    const rawTitle = `${qualifiedToolName} ${JSON.stringify(args).slice(0, 120)}`;
    const scrubbedTitle = scrubToolCallTitle(rawTitle, this.scrubber);

    if (!parsed) {
      return { ok: false, scrubbedTitle, error: `invalid_external_mcp_tool:${qualifiedToolName}` };
    }
    if (!profileId?.trim()) {
      return { ok: false, scrubbedTitle, error: `mcp_server_not_bound_to_bot_profile:${parsed.serverSlug}` };
    }

    const boundServers = this.db.listProfileMcpServers(profileId.trim());
    const server = boundServers.find(
      (s) => s.enabled && s.name.trim().replace(/[^a-zA-Z0-9_-]+/g, "_") === parsed.serverSlug,
    );
    if (!server) {
      return { ok: false, scrubbedTitle, error: `mcp_server_not_bound_to_bot_profile:${parsed.serverSlug}` };
    }

    const cachedTools = this.toolsCache.get(server.id) ?? server.cachedTools ?? [];
    const matchedTool = cachedTools.find(
      (t) => t.name === parsed.toolName || t.name.trim().replace(/[^a-zA-Z0-9_-]+/g, "_") === parsed.toolName,
    );
    const realToolName = matchedTool?.name ?? parsed.toolName;

    try {
      const rawOutput =
        server.transport === "stdio"
          ? await this.callStdioTool(server, realToolName, args)
          : await this.callHttpTool(server, realToolName, args);
      const scrubbedOutput = this.scrubUnknown(rawOutput);
      return {
        ok: true,
        scrubbedTitle: scrubToolCallTitle(`[MCP:${server.name}] ${realToolName} ${JSON.stringify(args).slice(0, 100)}`, this.scrubber),
        serverId: server.id,
        serverName: server.name,
        toolName: realToolName,
        output: scrubbedOutput,
      };
    } catch (err) {
      return {
        ok: false,
        scrubbedTitle,
        serverId: server.id,
        serverName: server.name,
        toolName: realToolName,
        error: this.scrubber.scrub(err instanceof Error ? err.message : String(err)),
      };
    }
  }

  private scrubUnknown(val: unknown): unknown {
    if (typeof val === "string") return this.scrubber.scrub(val);
    if (Array.isArray(val)) return val.map((v) => this.scrubUnknown(v));
    if (val && typeof val === "object") {
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(val as Record<string, unknown>)) {
        out[k] = this.scrubUnknown(v);
      }
      return out;
    }
    return val;
  }

  private async runStdioRpcSequence(
    server: McpServerConfigRecord,
    requests: Array<Record<string, unknown>>,
  ): Promise<JsonRpcResponse[]> {
    if (!server.command) throw new Error("mcp_stdio_command_required");
    const { env } = this.resolveRuntimeSecrets(server);
    const safeCmd = buildSafeSpawnCommand(server.command, server.args ?? []);
    const spawnOpts: Record<string, unknown> = {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "pipe",
      env,
    };
    if (safeCmd.windowsVerbatimArguments) {
      spawnOpts.windowsVerbatimArguments = true;
    }
    const proc = Bun.spawn(safeCmd.argv, spawnOpts as Parameters<typeof Bun.spawn>[1]);
    const responses: JsonRpcResponse[] = [];
    const expectedIds = new Set(requests.map((r) => r.id).filter((id) => id !== undefined && id !== null));

    const timer = setTimeout(() => {
      try {
        proc.kill();
      } catch {
        // ignore
      }
    }, MCP_REQUEST_TIMEOUT_MS);

    try {
      const payload = `${requests.map((r) => JSON.stringify(r)).join("\n")}\n`;
      if (proc.stdin && typeof proc.stdin !== "number") {
        proc.stdin.write(payload);
        proc.stdin.end();
      }

      const [stdoutText, stderrText] = await Promise.all([
        proc.stdout && typeof proc.stdout !== "number" ? new Response(proc.stdout).text() : Promise.resolve(""),
        proc.stderr && typeof proc.stderr !== "number" ? new Response(proc.stderr).text() : Promise.resolve(""),
      ]);
      await proc.exited;

      for (const line of stdoutText.split(/\r?\n/)) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const parsed = JSON.parse(trimmed) as JsonRpcResponse;
          if (
            parsed &&
            typeof parsed === "object" &&
            (expectedIds.size === 0 || (parsed.id !== undefined && parsed.id !== null && expectedIds.has(parsed.id)))
          ) {
            responses.push(parsed);
          }
        } catch {
          // ignore non-JSON diagnostic lines
        }
      }

      if (responses.length === 0 && stderrText.trim()) {
        throw new Error(`mcp_stdio_no_response:${stderrText.trim().slice(0, 240)}`);
      }
      return responses;
    } finally {
      clearTimeout(timer);
      try {
        proc.kill();
      } catch {
        // ignore
      }
    }
  }

  private async discoverStdioTools(server: McpServerConfigRecord): Promise<McpToolSchemaEntry[]> {
    const responses = await this.runStdioRpcSequence(server, [
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2024-11-05",
          capabilities: {},
          clientInfo: { name: "bot-factory", version: "1.0.0" },
        },
      },
      { jsonrpc: "2.0", id: 2, method: "tools/list", params: {} },
    ]);
    const listResp = responses.find((r) => r.id === 2);
    if (!listResp) throw new Error("mcp_tools_list_no_response");
    if (listResp.error) throw new Error(listResp.error.message || "mcp_tools_list_error");
    const rawTools = Array.isArray(listResp.result?.tools) ? (listResp.result?.tools as Array<Record<string, unknown>>) : [];
    return rawTools
      .filter((t) => typeof t.name === "string" && t.name.trim().length > 0)
      .map((t) => ({
        name: String(t.name),
        description: typeof t.description === "string" ? this.scrubber.scrub(t.description) : undefined,
        inputSchema:
          t.inputSchema && typeof t.inputSchema === "object"
            ? (t.inputSchema as Record<string, unknown>)
            : { type: "object", properties: {} },
      }));
  }

  private async callStdioTool(
    server: McpServerConfigRecord,
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<unknown> {
    const responses = await this.runStdioRpcSequence(server, [
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2024-11-05",
          capabilities: {},
          clientInfo: { name: "bot-factory", version: "1.0.0" },
        },
      },
      {
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: { name: toolName, arguments: args },
      },
    ]);
    const callResp = responses.find((r) => r.id === 2);
    if (!callResp) throw new Error("mcp_tools_call_no_response");
    if (callResp.error) throw new Error(callResp.error.message || "mcp_tools_call_error");
    return callResp.result ?? {};
  }

  private async discoverHttpTools(server: McpServerConfigRecord): Promise<McpToolSchemaEntry[]> {
    if (!server.url) throw new Error("mcp_http_url_required");
    const safeUrl = await assertSafeMcpEndpointUrl(server.url);
    const { headers } = this.resolveRuntimeSecrets(server);
    const res = await fetch(safeUrl.toString(), {
      method: "POST",
      redirect: "error",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
      signal: AbortSignal.timeout(MCP_REQUEST_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`mcp_http_status_${res.status}`);
    const parsed = (await res.json()) as JsonRpcResponse;
    if (parsed.error) throw new Error(parsed.error.message || "mcp_http_tools_list_error");
    const rawTools = Array.isArray(parsed.result?.tools) ? (parsed.result?.tools as Array<Record<string, unknown>>) : [];
    return rawTools
      .filter((t) => typeof t.name === "string" && t.name.trim().length > 0)
      .map((t) => ({
        name: String(t.name),
        description: typeof t.description === "string" ? this.scrubber.scrub(t.description) : undefined,
        inputSchema:
          t.inputSchema && typeof t.inputSchema === "object"
            ? (t.inputSchema as Record<string, unknown>)
            : { type: "object", properties: {} },
      }));
  }

  private async callHttpTool(
    server: McpServerConfigRecord,
    toolName: string,
    args: Record<string, unknown>,
  ): Promise<unknown> {
    if (!server.url) throw new Error("mcp_http_url_required");
    const safeUrl = await assertSafeMcpEndpointUrl(server.url);
    const { headers } = this.resolveRuntimeSecrets(server);
    const res = await fetch(safeUrl.toString(), {
      method: "POST",
      redirect: "error",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: toolName, arguments: args } }),
      signal: AbortSignal.timeout(MCP_REQUEST_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`mcp_http_status_${res.status}`);
    const parsed = (await res.json()) as JsonRpcResponse;
    if (parsed.error) throw new Error(parsed.error.message || "mcp_http_tools_call_error");
    return parsed.result ?? {};
  }
}
