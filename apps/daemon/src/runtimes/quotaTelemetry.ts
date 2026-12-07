/* --------------------------------------------------------------------------
 * Phase P11 — Honest Provider Quota Telemetry
 *
 * Captures REAL provider rate-limit / quota headers returned by OpenAI,
 * Anthropic, and Google Gemini HTTP responses. When a provider does NOT
 * expose quota headers, reports `exposed: false` and an explicit honest
 * status label ("Quota not exposed by provider") — never fabricates bars.
 *
 * Snapshots age out: a reading stays live for `ttlMs` (default 60s) so
 * transient 401s do not blank the bars, then flips to `stale: true` with a
 * "Stale snapshot (last seen …)" label so week-old numbers are never shown
 * as live telemetry.
 * ------------------------------------------------------------------------ */

export const DEFAULT_QUOTA_TTL_MS = 60_000;
export const LIVE_STATUS_LABEL = "Live header telemetry";
export const UNEXPOSED_STATUS_LABEL = "Quota not exposed by provider";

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
  /** True once the last live reading is older than the ttl it was captured under. */
  stale: boolean;
  /** Age of `updatedAt` in ms; null when the provider never reported. */
  ageMs: number | null;
  /** Store-wide ttl policy currently in effect for this snapshot. */
  ttlMs: number;
  /** Age threshold applied to this snapshot, fixed when the reading was captured. */
  staleAfterMs: number;
}

function parseFiniteNum(raw: string | null): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const n = Number(trimmed);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

function pct(remaining: number | null, limit: number | null): number | null {
  if (remaining === null || limit === null || limit <= 0) return null;
  return Math.max(0, Math.min(100, Math.round((remaining / limit) * 100)));
}

const DURATION_UNIT_MS: Record<string, number> = { ms: 1, s: 1000, m: 60_000, h: 3_600_000 };
const DURATION_ONLY_RE = /^(?:\d+(?:\.\d+)?(?:ms|s|m|h))+$/;
const DURATION_TOKEN_RE = /(\d+(?:\.\d+)?)(ms|s|m|h)/g;

/** Parses provider reset durations (`500ms`, `12s`, `2m30s`, `1h5m`) into ms. */
function parseDurationMs(raw: string): number | null {
  if (!DURATION_ONLY_RE.test(raw)) return null;
  let total = 0;
  let consumed = 0;
  for (const match of raw.matchAll(DURATION_TOKEN_RE)) {
    consumed += match[0].length;
    total += Number(match[1]) * DURATION_UNIT_MS[match[2]];
  }
  if (consumed !== raw.length || !Number.isFinite(total)) return null;
  return total;
}

/**
 * Providers disagree on `*-reset` semantics: OpenAI sends a duration (`12s`),
 * Anthropic sends an RFC3339 instant. Normalize both to RFC3339 so downstream
 * consumers can call `Date.parse` and get a real time.
 */
export function normalizeResetAt(raw: string | null, now = Date.now()): string | null {
  if (!raw) return null;
  const trimmed = raw.trim().slice(0, 80);
  if (!trimmed) return null;
  const durationMs = parseDurationMs(trimmed);
  if (durationMs !== null) {
    const at = new Date(now + durationMs);
    return Number.isFinite(at.getTime()) ? at.toISOString() : null;
  }
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? new Date(parsed).toISOString() : null;
}

function formatAge(ageMs: number): string {
  const seconds = Math.max(0, Math.round(ageMs / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.round(minutes / 60);
  if (hours < 48) return `${hours}h`;
  return `${Math.round(hours / 24)}d`;
}

function neverReportedSnapshot(provider: string, ttlMs: number): ProviderQuotaSnapshot {
  return {
    provider,
    exposed: false,
    statusLabel: UNEXPOSED_STATUS_LABEL,
    requestsLimit: null,
    requestsRemaining: null,
    requestsPercentRemaining: null,
    tokensLimit: null,
    tokensRemaining: null,
    tokensPercentRemaining: null,
    resetAt: null,
    updatedAt: null,
    stale: false,
    ageMs: null,
    ttlMs,
    staleAfterMs: ttlMs,
  };
}

function normalizeTtl(ttlMs: number | undefined): number {
  if (ttlMs === undefined || !Number.isFinite(ttlMs) || ttlMs <= 0) return DEFAULT_QUOTA_TTL_MS;
  return Math.round(ttlMs);
}

export function extractQuotaFromHeaders(
  provider: string,
  headers: Headers,
  now = Date.now(),
  ttlMs = DEFAULT_QUOTA_TTL_MS,
): ProviderQuotaSnapshot {
  const get = (name: string): string | null => headers.get(name);

  // OpenAI-compatible & Anthropic standard headers
  const reqLimit =
    parseFiniteNum(get("anthropic-ratelimit-requests-limit")) ??
    parseFiniteNum(get("x-ratelimit-limit-requests")) ??
    parseFiniteNum(get("x-ratelimit-limit"));
  const reqRem =
    parseFiniteNum(get("anthropic-ratelimit-requests-remaining")) ??
    parseFiniteNum(get("x-ratelimit-remaining-requests")) ??
    parseFiniteNum(get("x-ratelimit-remaining"));

  const tokLimit =
    parseFiniteNum(get("anthropic-ratelimit-tokens-limit")) ??
    parseFiniteNum(get("x-ratelimit-limit-tokens"));
  const tokRem =
    parseFiniteNum(get("anthropic-ratelimit-tokens-remaining")) ??
    parseFiniteNum(get("x-ratelimit-remaining-tokens"));

  const resetAt =
    get("anthropic-ratelimit-requests-reset") ??
    get("anthropic-ratelimit-tokens-reset") ??
    get("x-ratelimit-reset-requests") ??
    get("x-ratelimit-reset-tokens") ??
    get("x-ratelimit-reset") ??
    null;

  const exposed = reqLimit !== null || reqRem !== null || tokLimit !== null || tokRem !== null;
  return {
    provider,
    exposed,
    statusLabel: exposed ? LIVE_STATUS_LABEL : UNEXPOSED_STATUS_LABEL,
    requestsLimit: reqLimit,
    requestsRemaining: reqRem,
    requestsPercentRemaining: pct(reqRem, reqLimit),
    tokensLimit: tokLimit,
    tokensRemaining: tokRem,
    tokensPercentRemaining: pct(tokRem, tokLimit),
    resetAt: normalizeResetAt(resetAt, now),
    updatedAt: exposed ? now : null,
    stale: false,
    ageMs: exposed ? 0 : null,
    ttlMs,
    staleAfterMs: ttlMs,
  };
}

export class ProviderQuotaTelemetryStore {
  /** Last reading received, exposed or not. */
  private readonly latest = new Map<string, ProviderQuotaSnapshot>();
  /** Last reading that actually carried quota headers. */
  private readonly lastExposed = new Map<string, ProviderQuotaSnapshot>();
  private ttlMs: number;

  constructor(opts?: { ttlMs?: number }) {
    this.ttlMs = normalizeTtl(opts?.ttlMs);
  }

  public getTtlMs(): number {
    return this.ttlMs;
  }

  public setTtlMs(ttlMs: number): void {
    this.ttlMs = normalizeTtl(ttlMs);
  }

  public recordHeaders(provider: string, headers: Headers, now = Date.now()): ProviderQuotaSnapshot {
    const snap = extractQuotaFromHeaders(provider, headers, now, this.ttlMs);
    this.latest.set(provider, snap);
    if (snap.exposed) {
      this.lastExposed.set(provider, snap);
      return snap;
    }
    // Headerless or error response: hold the last live reading until it ages out.
    return this.getSnapshot(provider, now);
  }

  public getSnapshot(provider: string, now = Date.now()): ProviderQuotaSnapshot {
    const live = this.lastExposed.get(provider);
    if (live && live.updatedAt !== null) {
      const ageMs = Math.max(0, now - live.updatedAt);
      const staleAfterMs = live.staleAfterMs > 0 ? live.staleAfterMs : this.ttlMs;
      if (ageMs <= staleAfterMs) {
        return { ...live, ttlMs: this.ttlMs, staleAfterMs, stale: false, ageMs };
      }
      return this.expiredSnapshot(provider, live, ageMs, staleAfterMs);
    }
    const latest = this.latest.get(provider);
    if (latest) {
      return {
        ...latest,
        ttlMs: this.ttlMs,
        stale: false,
        ageMs: latest.updatedAt === null ? null : Math.max(0, now - latest.updatedAt),
      };
    }
    return neverReportedSnapshot(provider, this.ttlMs);
  }

  /** Only configured providers are listed; deleted providers never linger. */
  public listSnapshots(providerNames: string[], now = Date.now()): ProviderQuotaSnapshot[] {
    return [...new Set(providerNames)].sort().map((name) => this.getSnapshot(name, now));
  }

  public pruneRemovedProviders(activeProviders: string[]): void {
    const keep = new Set(activeProviders);
    for (const store of [this.latest, this.lastExposed]) {
      for (const provider of [...store.keys()]) {
        if (!keep.has(provider)) store.delete(provider);
      }
    }
  }

  public clear(): void {
    this.latest.clear();
    this.lastExposed.clear();
  }

  /** Expired readings keep their age and timestamp, but never their live numbers. */
  private expiredSnapshot(
    provider: string,
    live: ProviderQuotaSnapshot,
    ageMs: number,
    staleAfterMs: number,
  ): ProviderQuotaSnapshot {
    return {
      provider,
      exposed: false,
      statusLabel: `Stale snapshot (last seen ${formatAge(ageMs)} ago)`,
      requestsLimit: null,
      requestsRemaining: null,
      requestsPercentRemaining: null,
      tokensLimit: null,
      tokensRemaining: null,
      tokensPercentRemaining: null,
      resetAt: live.resetAt,
      updatedAt: live.updatedAt,
      stale: true,
      ageMs,
      ttlMs: this.ttlMs,
      staleAfterMs,
    };
  }
}

export const globalProviderQuotaStore = new ProviderQuotaTelemetryStore();
