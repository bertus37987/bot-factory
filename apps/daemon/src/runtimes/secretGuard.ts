import type { McpServerConfigRecord, ProviderInstanceConfig } from "@bot-factory/shared";
import type { SecretScrubber } from "../config";

export const REDACTED_SECRET_REF_PLACEHOLDER = "[REDACTED:use_secretRefs]";

/**
 * Env/header keys that represent secrets or credentials and MUST be wired via
 * `secretRefs` instead of stored in plaintext `env`, `headers`, or `envOverrides`.
 */
const SENSITIVE_KEY_RX =
  /(?:^|_)(?:API_?KEY|TOKEN|SECRET|PASSWORD|PASSWD|AUTH|AUTHORIZATION|COOKIE|PRIVATE_?KEY|CREDENTIAL|BEARER|ACCESS_?KEY|SIGNING_?KEY|SESSION_?ID|SESSION_?KEY)(?:$|_)|^BOT_FACTORY_/;

/**
 * Plaintext value signatures that look like real API keys, tokens, or credentials.
 */
const SECRET_VALUE_RXS: RegExp[] = [
  /\bsk-(?:ant-|proj-|live-|test-)?[A-Za-z0-9_-]{12,}/,
  /\bgh[pousr]_[A-Za-z0-9_]{16,}/,
  /\bgithub_pat_[A-Za-z0-9_]{16,}/,
  /\bxox[baprs]-[A-Za-z0-9-]{12,}/,
  /\bAIza[0-9A-Za-z_-]{20,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /^\s*(?:Bearer|Basic)\s+\S{8,}/i,
  /-----BEGIN\s+[A-Z ]*PRIVATE KEY-----/,
];

/**
 * Runtime/loader injection environment variables that must NEVER be accepted in
 * `envOverrides` or passed through into isolated provider subprocesses.
 */
export const RUNTIME_INJECTION_ENV_KEYS = new Set([
  "NODE_OPTIONS",
  "NODE_PATH",
  "BUN_OPTIONS",
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "LD_AUDIT",
  "DYLD_INSERT_LIBRARIES",
  "DYLD_LIBRARY_PATH",
  "DYLD_FRAMEWORK_PATH",
  "PYTHONPATH",
  "PYTHONSTARTUP",
  "PYTHONHOME",
  "RUBYOPT",
  "PERL5OPT",
  "BASH_ENV",
  "ENV",
  "ZDOTDIR",
  "PROMPT_COMMAND",
  "IFS",
  "COMSPEC",
  "PATHEXT",
  "GIT_SSH_COMMAND",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "BOT_FACTORY_TOKEN",
]);

/**
 * Host traffic-routing, CA-trust, or binary-search variables that may be
 * inherited from the trusted host process environment but MUST NEVER be
 * accepted or overwritten via provider `envOverrides`.
 */
export const FORBIDDEN_PROVIDER_OVERRIDE_ONLY_KEYS = new Set([
  "PATH",
  "SSL_CERT_FILE",
  "NODE_EXTRA_CA_CERTS",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
]);

export function normalizeSensitiveKey(key: string): string {
  return key.trim().replace(/[^a-z0-9]/gi, "_").toUpperCase();
}

export function isSensitiveKeyName(key: string): boolean {
  const normalized = normalizeSensitiveKey(key);
  if (!normalized) return false;
  return SENSITIVE_KEY_RX.test(normalized);
}

export function looksLikePlaintextSecretValue(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return false;
  return SECRET_VALUE_RXS.some((rx) => rx.test(trimmed));
}

export function isForbiddenProviderOverrideKey(key: string): boolean {
  const upper = key.trim().toUpperCase();
  if (!upper) return false;
  if (RUNTIME_INJECTION_ENV_KEYS.has(upper)) return true;
  if (FORBIDDEN_PROVIDER_OVERRIDE_ONLY_KEYS.has(upper)) return true;
  if (upper.startsWith("BOT_FACTORY_")) return true;
  return isSensitiveKeyName(upper);
}

/**
 * Rejects any plaintext secret keys or secret-like values in `env`, `headers`,
 * or `envOverrides`, directing callers to `secretRefs`.
 */
export function assertNoPlaintextSecrets(
  entries: Record<string, string> | undefined | null,
  fieldLabel: string,
): void {
  if (!entries) return;
  for (const [rawKey, rawVal] of Object.entries(entries)) {
    const key = rawKey.trim();
    const val = typeof rawVal === "string" ? rawVal : String(rawVal ?? "");
    if (isSensitiveKeyName(key)) {
      throw new Error(
        `plaintext_secret_forbidden_use_secretRefs:${fieldLabel}:${key} (store secret in API keys store and reference via secretRefs)`,
      );
    }
    if (looksLikePlaintextSecretValue(val)) {
      throw new Error(
        `plaintext_secret_value_forbidden_use_secretRefs:${fieldLabel}:${key} (store secret in API keys store and reference via secretRefs)`,
      );
    }
  }
}

export function assertSafeProviderEnvOverrides(
  envOverrides: Record<string, string> | undefined | null,
): void {
  if (!envOverrides) return;
  for (const [rawKey, rawVal] of Object.entries(envOverrides)) {
    const key = rawKey.trim();
    const upper = key.toUpperCase();
    const val = typeof rawVal === "string" ? rawVal : String(rawVal ?? "");
    if (RUNTIME_INJECTION_ENV_KEYS.has(upper) || FORBIDDEN_PROVIDER_OVERRIDE_ONLY_KEYS.has(upper)) {
      throw new Error(`forbidden_env_override_key:${key}`);
    }
    if (isSensitiveKeyName(key)) {
      throw new Error(
        `plaintext_secret_forbidden_use_secretRefs:envOverrides:${key} (store secret in API keys store instead of envOverrides)`,
      );
    }
    if (looksLikePlaintextSecretValue(val)) {
      throw new Error(
        `plaintext_secret_value_forbidden_use_secretRefs:envOverrides:${key} (store secret in API keys store instead of envOverrides)`,
      );
    }
  }
}

export function redactSensitiveRecordMap(
  entries: Record<string, string> | undefined | null,
  scrubber?: SecretScrubber,
): Record<string, string> {
  const out: Record<string, string> = {};
  if (!entries) return out;
  for (const [k, v] of Object.entries(entries)) {
    const strVal = typeof v === "string" ? v : String(v ?? "");
    if (isSensitiveKeyName(k) || looksLikePlaintextSecretValue(strVal)) {
      out[k] = REDACTED_SECRET_REF_PLACEHOLDER;
    } else {
      out[k] = scrubber ? scrubber.scrub(strVal) : strVal;
    }
  }
  return out;
}

export function sanitizeMcpServerForExposure(
  server: McpServerConfigRecord,
  scrubber?: SecretScrubber,
): McpServerConfigRecord {
  return {
    ...server,
    env: redactSensitiveRecordMap(server.env, scrubber),
    headers: redactSensitiveRecordMap(server.headers, scrubber),
    lastError: server.lastError && scrubber ? scrubber.scrub(server.lastError) : server.lastError,
  };
}

export function sanitizeProviderInstanceForExposure(
  instance: ProviderInstanceConfig,
  scrubber?: SecretScrubber,
): ProviderInstanceConfig {
  return {
    ...instance,
    envOverrides: redactSensitiveRecordMap(instance.envOverrides, scrubber),
  };
}
