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


function sanitizeLine(input: string, maxLen = 240): string {
  return input
    .replace(/<!--\s*BOT_FACTORY_DECISIONS_(?:START|END)\s*-->/gi, "[marker]")
    .replace(/[\r\n]+/g, " ")
    .trim()
    .slice(0, maxLen);
}

/** Prose budget of `DecisionRecordSchema.summary`; the decision record rejects more. */
export const VARIANT_LOCK_SUMMARY_BUDGET = 4_000;

/** Structured budget of `DecisionRecordSchema.artifactSnippet`, with headroom for scrubbing. */
export const VARIANT_LOCK_SNIPPET_BUDGET = 60_000;

export interface VariantLockStructuredPayload {
  winningVariant: number | null;
  mixSelections: VariantMixSelection[];
  pins: VariantPinNote[];
}

export type VariantLockSnippetResult =
  | { ok: true; snippet: string; payload: VariantLockStructuredPayload; clampedFields: number }
  | {
      ok: false;
      error: "variant_lock_payload_too_large";
      chars: number;
      budgetChars: number;
      pins: number;
    };

const PIN_TOOLS: ReadonlySet<string> = new Set(["select", "region", "lasso", "freehand", "capture"]);

function clampInt(value: unknown): number {
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? Math.round(parsed) : 0;
}

/**
 * Builds the structured `artifactSnippet` for a variant lock, or refuses it.
 *
 * Slicing a serialized JSON string silently corrupts it, so each field is clamped to the
 * same limits the prose summary uses and the finished document is measured as a whole.
 * A payload that still does not fit is refused with its real size, never truncated.
 */
export function buildVariantLockArtifactSnippet(opts: {
  winningVariant?: number | null;
  mixSelections?: VariantMixSelection[];
  pins?: VariantPinNote[];
}): VariantLockSnippetResult {
  let clampedFields = 0;

  const mixSelections: VariantMixSelection[] = (opts.mixSelections ?? []).map((m) => {
    const rawAspect = typeof m.aspect === "string" ? m.aspect : String(m.aspect ?? "");
    const aspect = sanitizeLine(rawAspect, 64);
    if (aspect !== rawAspect.trim()) clampedFields += 1;
    const entry: VariantMixSelection = { variantIndex: clampInt(m.variantIndex), aspect };
    const rawNote = typeof m.note === "string" ? m.note : "";
    if (rawNote.trim()) {
      const note = sanitizeLine(rawNote, 120);
      if (note !== rawNote.trim()) clampedFields += 1;
      entry.note = note;
    }
    return entry;
  });

  const pins: VariantPinNote[] = (opts.pins ?? []).map((p) => {
    const rawComment = typeof p.comment === "string" ? p.comment : "";
    const comment = sanitizeLine(rawComment, 160);
    if (comment !== rawComment.trim()) clampedFields += 1;
    const knownTool = PIN_TOOLS.has(p.tool);
    if (!knownTool) clampedFields += 1;
    return {
      variantIndex: clampInt(p.variantIndex),
      tool: knownTool ? p.tool : "select",
      x: clampInt(p.x),
      y: clampInt(p.y),
      comment,
    };
  });

  const winningVariant = typeof opts.winningVariant === "number" ? Math.round(opts.winningVariant) : null;
  const payload: VariantLockStructuredPayload = { winningVariant, mixSelections, pins };
  const snippet = JSON.stringify(payload);
  if (snippet.length > VARIANT_LOCK_SNIPPET_BUDGET) {
    return {
      ok: false,
      error: "variant_lock_payload_too_large",
      chars: snippet.length,
      budgetChars: VARIANT_LOCK_SNIPPET_BUDGET,
      pins: pins.length,
    };
  }
  return { ok: true, snippet, payload, clampedFields };
}

export function buildVariantMixDecisionSummary(opts: {
  winningVariant?: number | null;
  mixSelections: VariantMixSelection[];
  pins: VariantPinNote[];
  summaryNote?: string;
}): string {
  const mixDesc = opts.mixSelections
    .map((m) => `V${m.variantIndex} (${sanitizeLine(m.aspect, 64)}${m.note ? `: ${sanitizeLine(m.note, 120)}` : ""})`)
    .join(" + ");
  const pinDesc = opts.pins.map(
    (p) => `[V${p.variantIndex}/${p.tool}@${Math.round(p.x)},${Math.round(p.y)}] ${sanitizeLine(p.comment, 160)}`,
  );

  const baseParts: string[] = [];
  if (opts.winningVariant) baseParts.push(`Primary Variant: V${opts.winningVariant}.`);
  if (mixDesc) baseParts.push(`Cross-Tab Mix: ${mixDesc}.`);
  if (opts.summaryNote?.trim()) baseParts.push(`Operator Note: ${sanitizeLine(opts.summaryNote, 300)}`);

  // The prose must stay inside the record's summary budget. Pins that no longer fit are
  // named as a count instead of being dropped without a trace, and the structured record
  // keeps every one of them.
  const assemble = (shown: string[], total: number): string => {
    const parts = [...baseParts];
    if (shown.length > 0) {
      const remainder = total - shown.length;
      const tail = remainder > 0 ? `; ${remainder} more pinned in the locked artifact record` : "";
      parts.push(`Feedback Pins: ${shown.join("; ")}${tail}.`);
    } else if (total > 0) {
      parts.push(`Feedback Pins: ${total} recorded in the locked artifact record.`);
    }
    return parts.join(" ") || "Locked UI Variant selection.";
  };

  let shown: string[] = [];
  for (const desc of pinDesc) {
    const candidate = [...shown, desc];
    if (assemble(candidate, pinDesc.length).length > VARIANT_LOCK_SUMMARY_BUDGET) break;
    shown = candidate;
  }
  return assemble(shown, pinDesc.length);
}
