import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { validateLoopbackProbeUrl } from "./autonomousBrowserBridge";

/* --------------------------------------------------------------------------
 * Phase P12 — Single-Server Variant Router & Cross-Tab Mix & Lock Persistence
 *
 * Supports serving multiple UI variants from a single local dev server via
 * `/__bf-variant/1..4` routes (no multi-port sprawl) and locking Cross-Tab
 * Mix & Lock selections + per-tab comment pins directly into
 * `.botfactory/decisions.json` and `Plan.md`.
 * ------------------------------------------------------------------------ */

export interface VariantPinNote {
  variantIndex: number;
  tool: "select" | "region" | "lasso" | "freehand" | "capture";
  x: number;
  y: number;
  comment: string;
}

export interface VariantMixSelection {
  variantIndex: number;
  aspect: string;
  note?: string;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

export function isLoopbackUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    return LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

export function buildVariantRouteUrl(baseUrl: string, variantIndex: number): string {
  const idx = Math.max(1, Math.min(4, Math.trunc(variantIndex)));
  const trimmed = baseUrl.trim();
  if (!isLoopbackUrl(trimmed)) {
    throw new Error("variant_base_url_must_be_loopback");
  }
  const parsed = new URL(trimmed);
  const cleanPath = parsed.pathname.replace(/\/__bf-variant\/\d+\/?$/i, "").replace(/\/+$/, "");
  parsed.pathname = `${cleanPath}/__bf-variant/${idx}`;
  return parsed.toString();
}

/* --------------------------------------------------------------------------
 * Variant Slot Registry & loopback-only proxy helper
 *
 * The UI resolves variant tiles against `/__bf-variant/<slot>/…`, so the daemon
 * has to know which loopback base URL backs each slot and be able to forward a
 * GET|HEAD to it. Every base URL is validated with the stricter
 * `validateLoopbackProbeUrl` (rejects userinfo, non-loopback hosts, CRLF and
 * oversized URLs) so a slot can never become an SSRF pivot.
 * ------------------------------------------------------------------------ */

export const VARIANT_SLOT_MIN = 1;
export const VARIANT_SLOT_MAX = 4;
export const VARIANT_PROXY_TIMEOUT_MS = 8_000;

export interface VariantSlotRecord {
  slot: number;
  baseUrl: string;
  updatedAt: number;
}

export interface VariantSlotListing {
  slot: number;
  configured: boolean;
  baseUrl: string | null;
  updatedAt: number | null;
}

function assertVariantSlot(slot: number): number {
  const idx = typeof slot === "number" && Number.isFinite(slot) ? Math.trunc(slot) : Number.NaN;
  if (!Number.isInteger(idx) || idx < VARIANT_SLOT_MIN || idx > VARIANT_SLOT_MAX) {
    throw new Error("variant_slot_out_of_range");
  }
  return idx;
}

function stripVariantRouteSuffix(baseUrl: string): string {
  const parsed = new URL(baseUrl);
  const cleanPath = parsed.pathname.replace(/\/__bf-variant\/\d+\/?$/i, "").replace(/\/+$/, "");
  parsed.pathname = cleanPath || "/";
  parsed.search = "";
  parsed.hash = "";
  return parsed.toString();
}

function joinProxyPath(basePath: string, subPath: string): string {
  const safeSub = (subPath ?? "").replace(/[\0\r\n]+/g, "").replace(/[?#]/g, encodeURIComponent);
  const head = (basePath || "/").replace(/\/+$/, "");
  const tail = safeSub.replace(/^\/+/, "");
  const joined = tail ? `${head}/${tail}` : head;
  return joined.startsWith("/") ? joined : `/${joined}`;
}

export class VariantSlotRegistry {
  private readonly slots = new Map<number, VariantSlotRecord>();

  /**
   * Stores a loopback base URL for `slot` (1..4). Throws
   * `variant_base_url_must_be_loopback` for userinfo, non-loopback hosts,
   * CRLF-bearing or oversized URLs, and `variant_slot_out_of_range` otherwise.
   */
  public setSlot(slot: number, baseUrl: string): VariantSlotRecord {
    const idx = assertVariantSlot(slot);
    let verified: string;
    try {
      verified = validateLoopbackProbeUrl(baseUrl);
    } catch {
      throw new Error("variant_base_url_must_be_loopback");
    }
    const record: VariantSlotRecord = {
      slot: idx,
      baseUrl: stripVariantRouteSuffix(verified),
      updatedAt: Date.now(),
    };
    this.slots.set(idx, record);
    return { ...record };
  }

  public getSlot(slot: number): VariantSlotRecord | null {
    const idx = assertVariantSlot(slot);
    const record = this.slots.get(idx);
    return record ? { ...record } : null;
  }

  public listSlots(): VariantSlotListing[] {
    const out: VariantSlotListing[] = [];
    for (let slot = VARIANT_SLOT_MIN; slot <= VARIANT_SLOT_MAX; slot += 1) {
      const record = this.slots.get(slot);
      out.push({
        slot,
        configured: Boolean(record),
        baseUrl: record?.baseUrl ?? null,
        updatedAt: record?.updatedAt ?? null,
      });
    }
    return out;
  }

  public clearSlot(slot: number): boolean {
    return this.slots.delete(assertVariantSlot(slot));
  }

  /**
   * Resolves `slot` + `subPath` into a loopback `URL` that has been re-verified
   * after joining, so a crafted path cannot walk off the configured host.
   */
  public resolveProxyTarget(slot: number, subPath = "", search = ""): URL {
    const idx = assertVariantSlot(slot);
    const record = this.slots.get(idx);
    if (!record) throw new Error("variant_slot_not_configured");

    let base: URL;
    try {
      base = new URL(validateLoopbackProbeUrl(record.baseUrl));
    } catch {
      throw new Error("variant_base_url_must_be_loopback");
    }

    const target = new URL(base.origin);
    target.pathname = joinProxyPath(base.pathname, subPath);
    const rawSearch = (search ?? "").trim();
    if (rawSearch) {
      target.search = rawSearch.startsWith("?") ? rawSearch : `?${rawSearch}`;
    }

    let verified: URL;
    try {
      verified = new URL(validateLoopbackProbeUrl(target.toString()));
    } catch {
      throw new Error("variant_base_url_must_be_loopback");
    }
    if (verified.hostname.toLowerCase() !== base.hostname.toLowerCase()) {
      throw new Error("variant_base_url_must_be_loopback");
    }
    return verified;
  }
}

const RELAY_BLOCKED_REQUEST_HEADERS = new Set([
  "authorization",
  "cookie",
  "x-bf-token",
  "proxy-authorization",
  "proxy-connection",
  "host",
  "connection",
  "keep-alive",
  "transfer-encoding",
  "upgrade",
  "te",
  "trailer",
  "content-length",
  "x-forwarded-for",
  "x-forwarded-host",
  "x-real-ip",
  "forwarded",
]);

const RELAY_BLOCKED_RESPONSE_HEADERS = new Set([
  "set-cookie",
  "set-cookie2",
  "content-length",
  "content-encoding",
  "transfer-encoding",
  "connection",
  "keep-alive",
  "trailer",
]);

function variantProxyError(status: number, error: string): Response {
  return Response.json({ ok: false, error }, { status });
}

function filterIncomingProxyHeaders(incomingHeaders?: HeadersInit): Headers {
  const out = new Headers();
  if (!incomingHeaders) return out;
  new Headers(incomingHeaders).forEach((value, key) => {
    if (RELAY_BLOCKED_REQUEST_HEADERS.has(key.toLowerCase())) return;
    out.set(key, value);
  });
  return out;
}

function rebuildProxyResponse(upstream: Response, slot: number, headOnly: boolean): Response {
  const headers = new Headers();
  upstream.headers.forEach((value, key) => {
    if (RELAY_BLOCKED_RESPONSE_HEADERS.has(key.toLowerCase())) return;
    headers.set(key, value);
  });
  headers.set("x-bf-variant-slot", String(slot));
  return new Response(headOnly ? null : upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers,
  });
}

/**
 * Forward-a-request helper for `/__bf-variant/<slot>/…`: loopback target only,
 * `GET|HEAD` only, `redirect: "manual"` so an upstream 3xx is surfaced instead
 * of followed, an 8s timeout, and sensitive hop-by-hop/cookie headers stripped
 * in both directions. Returns a `404` for an unconfigured slot and a `502` for
 * an upstream failure.
 */
export async function proxyVariantRequest(
  registry: VariantSlotRegistry,
  slot: number,
  subPath: string,
  search: string,
  method: string,
  incomingHeaders?: HeadersInit,
): Promise<Response> {
  const verb = (method || "GET").toUpperCase();
  if (verb !== "GET" && verb !== "HEAD") {
    return variantProxyError(405, "variant_proxy_method_not_allowed");
  }

  let target: URL;
  try {
    target = registry.resolveProxyTarget(slot, subPath, search);
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (message === "variant_slot_not_configured") {
      return variantProxyError(404, message);
    }
    return variantProxyError(502, message);
  }

  const headers = filterIncomingProxyHeaders(incomingHeaders);
  if (!headers.has("accept")) headers.set("accept", "*/*");

  let upstream: Response;
  try {
    upstream = await fetch(target, {
      method: verb,
      headers,
      redirect: "manual",
      signal: AbortSignal.timeout(VARIANT_PROXY_TIMEOUT_MS),
    });
  } catch {
    return variantProxyError(502, "variant_proxy_upstream_unreachable");
  }

  return rebuildProxyResponse(upstream, slot, verb === "HEAD");
}

function writeFileAtomically(targetPath: string, content: string): void {
  mkdirSync(dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    writeFileSync(tmpPath, content, "utf8");
    renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch {
      // ignore cleanup errors
    }
    throw err;
  }
}

function sanitizeLine(input: string, maxLen = 240): string {
  return input
    .replace(/<!--\s*BOT_FACTORY_DECISIONS_(?:START|END)\s*-->/gi, "[marker]")
    .replace(/[\r\n]+/g, " ")
    .trim()
    .slice(0, maxLen);
}

const PLAN_START = "<!-- BOT_FACTORY_DECISIONS_START -->";
const PLAN_END = "<!-- BOT_FACTORY_DECISIONS_END -->";

export function buildVariantMixDecisionSummary(opts: {
  winningVariant?: number | null;
  mixSelections: VariantMixSelection[];
  pins: VariantPinNote[];
  summaryNote?: string;
}): string {
  const mixDesc = opts.mixSelections
    .map((m) => `V${m.variantIndex} (${sanitizeLine(m.aspect, 64)}${m.note ? `: ${sanitizeLine(m.note, 120)}` : ""})`)
    .join(" + ");
  const pinDesc = opts.pins
    .map((p) => `[V${p.variantIndex}/${p.tool}@${Math.round(p.x)},${Math.round(p.y)}] ${sanitizeLine(p.comment, 160)}`)
    .join("; ");

  const parts: string[] = [];
  if (opts.winningVariant) parts.push(`Primary Variant: V${opts.winningVariant}.`);
  if (mixDesc) parts.push(`Cross-Tab Mix: ${mixDesc}.`);
  if (pinDesc) parts.push(`Feedback Pins: ${pinDesc}.`);
  if (opts.summaryNote?.trim()) parts.push(`Operator Note: ${sanitizeLine(opts.summaryNote, 300)}`);
  return parts.join(" ") || "Locked UI Variant selection.";
}

export function lockVariantMixToRepo(opts: {
  repoPath: string;
  title: string;
  winningVariant?: number | null;
  mixSelections: VariantMixSelection[];
  pins: VariantPinNote[];
  summaryNote?: string;
}): { decisionId: string; ledgerPath: string; planPath: string } {
  const repoRoot = opts.repoPath.trim();
  if (!repoRoot) throw new Error("variant_lock_repo_path_empty");

  const ledgerPath = join(repoRoot, ".botfactory", "decisions.json");
  const planPath = join(repoRoot, "Plan.md");

  let existing: Array<Record<string, unknown>> = [];
  if (existsSync(ledgerPath)) {
    const raw = readFileSync(ledgerPath, "utf8").trim();
    if (raw) {
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed)) {
        existing = parsed as Array<Record<string, unknown>>;
      } else if (parsed && typeof parsed === "object" && Array.isArray((parsed as { decisions?: unknown }).decisions)) {
        existing = (parsed as { decisions: Array<Record<string, unknown>> }).decisions;
      } else {
        throw new Error("variant_ledger_invalid_shape");
      }
    }
  }

  let maxNum = 0;
  for (const d of existing) {
    const m = /^DEC-(\d+)$/i.exec(String(d?.id ?? ""));
    if (m) {
      const n = Number(m[1]);
      if (Number.isFinite(n) && n > maxNum) maxNum = n;
    }
  }
  const decisionId = `DEC-${String(maxNum + 1).padStart(3, "0")}`;

  const mixDesc = opts.mixSelections
    .map((m) => `V${m.variantIndex} (${sanitizeLine(m.aspect, 64)}${m.note ? `: ${sanitizeLine(m.note, 120)}` : ""})`)
    .join(" + ");
  const pinDesc = opts.pins
    .map((p) => `[V${p.variantIndex}/${p.tool}@${Math.round(p.x)},${Math.round(p.y)}] ${sanitizeLine(p.comment, 160)}`)
    .join("; ");

  const parts: string[] = [];
  if (opts.winningVariant) parts.push(`Primary Variant: V${opts.winningVariant}.`);
  if (mixDesc) parts.push(`Cross-Tab Mix: ${mixDesc}.`);
  if (pinDesc) parts.push(`Feedback Pins: ${pinDesc}.`);
  if (opts.summaryNote?.trim()) parts.push(`Operator Note: ${sanitizeLine(opts.summaryNote, 300)}`);
  const summary = parts.join(" ") || "Locked UI Variant selection.";

  const nowIso = new Date().toISOString();
  const entry: Record<string, unknown> = {
    id: decisionId,
    title: sanitizeLine(opts.title || "UI Variant Mix & Lock", 140),
    category: "design",
    status: "locked",
    summary,
    sourceKind: "variant_picker",
    createdBy: "user",
    createdAt: nowIso,
    winningVariant: opts.winningVariant ?? null,
    mixSelections: opts.mixSelections,
    pins: opts.pins,
  };

  const nextList = [...existing, entry];
  writeFileAtomically(
    ledgerPath,
    `${JSON.stringify({ schemaVersion: 1, updatedAt: nowIso, decisions: nextList }, null, 2)}\n`,
  );

  const lines = [PLAN_START, "## Locked Decisions", ""];
  for (const d of nextList) {
    if (d.status && d.status !== "locked") continue;
    lines.push(
      `- **${sanitizeLine(String(d.id ?? "DEC-000"), 32)}** (${sanitizeLine(String(d.category ?? "design"), 32)}): ${sanitizeLine(String(d.title ?? ""), 140)} — ${sanitizeLine(String(d.summary ?? ""), 400)}`,
    );
  }
  lines.push("", PLAN_END);
  const block = lines.join("\n");

  let nextPlan = `# Project Plan\n\n${block}\n`;
  if (existsSync(planPath)) {
    const prev = readFileSync(planPath, "utf8");
    const s = prev.indexOf(PLAN_START);
    const e = s >= 0 ? prev.indexOf(PLAN_END, s + PLAN_START.length) : -1;
    if (s >= 0 && e > s) {
      nextPlan = `${prev.slice(0, s)}${block}${prev.slice(e + PLAN_END.length)}`;
    } else {
      const trimmed = prev.trimEnd();
      nextPlan = trimmed ? `${trimmed}\n\n${block}\n` : `${block}\n`;
    }
  }
  writeFileAtomically(planPath, nextPlan);

  return { decisionId, ledgerPath, planPath };
}
