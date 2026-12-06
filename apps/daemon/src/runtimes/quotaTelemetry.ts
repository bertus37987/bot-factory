/* --------------------------------------------------------------------------
 * Phase P11 — Honest Provider Quota Telemetry
 *
 * Captures REAL provider rate-limit / quota headers returned by OpenAI,
 * Anthropic, and Google Gemini HTTP responses. When a provider does NOT
 * expose quota headers, reports `exposed: false` and an explicit honest
 * status label ("Quota not exposed by provider") — never fabricates bars.
 * ------------------------------------------------------------------------ */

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

export function extractQuotaFromHeaders(provider: string, headers: Headers, now = Date.now()): ProviderQuotaSnapshot {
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
    statusLabel: exposed ? "Live header telemetry" : "Quota not exposed by provider",
    requestsLimit: reqLimit,
    requestsRemaining: reqRem,
    requestsPercentRemaining: pct(reqRem, reqLimit),
    tokensLimit: tokLimit,
    tokensRemaining: tokRem,
    tokensPercentRemaining: pct(tokRem, tokLimit),
    resetAt: resetAt ? resetAt.trim().slice(0, 80) : null,
    updatedAt: exposed ? now : null,
  };
}

export class ProviderQuotaTelemetryStore {
  private readonly byProvider = new Map<string, ProviderQuotaSnapshot>();

  public recordHeaders(provider: string, headers: Headers, now = Date.now()): ProviderQuotaSnapshot {
    const snap = extractQuotaFromHeaders(provider, headers, now);
    const prev = this.byProvider.get(provider);
    if (snap.exposed || !prev?.exposed) {
      this.byProvider.set(provider, snap);
    }
    return this.byProvider.get(provider) ?? snap;
  }

  public getSnapshot(provider: string): ProviderQuotaSnapshot {
    const existing = this.byProvider.get(provider);
    if (existing) return existing;
    return {
      provider,
      exposed: false,
      statusLabel: "Quota not exposed by provider",
      requestsLimit: null,
      requestsRemaining: null,
      requestsPercentRemaining: null,
      tokensLimit: null,
      tokensRemaining: null,
      tokensPercentRemaining: null,
      resetAt: null,
      updatedAt: null,
    };
  }

  public listSnapshots(providerNames: string[]): ProviderQuotaSnapshot[] {
    const names = new Set([...providerNames, ...this.byProvider.keys()]);
    return [...names].sort().map((name) => this.getSnapshot(name));
  }

  public clear(): void {
    this.byProvider.clear();
  }
}

export const globalProviderQuotaStore = new ProviderQuotaTelemetryStore();
