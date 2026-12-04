import { existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { HubConfigSchema, type HubConfig } from "@bot-factory/shared";
import { validateOpenByosConfigPatch } from "./phase3/selfMod";
import { atomicWriteFile, expandHome } from "./utils/fsUtil";

export { expandHome } from "./utils/fsUtil";

export type ConfigSourceKind = "primary" | "system_example" | "bundled_example" | "inline_defaults";
export type SecretSource = "secrets_env" | "process_env" | "none";

export interface SecretPresence {
  key: string;
  present: boolean;
  source: SecretSource;
}

export interface LoadedRuntimeConfig {
  config: HubConfig;
  rootDir: string;
  systemDir: string;
  configPath: string;
  secretsPath: string;
  dbPath: string;
  projectsDir: string;
  memoryDir: string;
  logsDir: string;
  pluginsDir: string;
  stagingDir: string;
  backupsDir: string;
  worktreesDir?: string;
  secrets: Record<string, string>;
  sessionToken: string;
}

export interface ResolvedHubConfigInspection {
  config: HubConfig;
  configSource: ConfigSourceKind;
  configSourcePath: string | null;
  rootDir: string;
  systemDir: string;
  configPath: string;
  secretsPath: string;
  dbPath: string;
  projectsDir: string;
  memoryDir: string;
  logsDir: string;
  pluginsDir: string;
  stagingDir: string;
  backupsDir: string;
  worktreesDir?: string;
}

const ENV_KEY_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const ENV_LINE_RE = /^\s*([A-Za-z_][A-Za-z0-9_]*)\s*=/;
const SENSITIVE_PROVIDER_ENV_KEY_RE = /(api[_-]?key|secret|token|password|credential|private[_-]?key)/i;
export const REDACTED_CONFIG_VALUE = "[REDACTED]";

/** Return a copy of HubConfig safe to expose through local APIs/UI events. */
export function redactHubConfigForExposure(config: HubConfig): HubConfig {
  const copy = structuredClone(config);
  for (const provider of Object.values(copy.providers)) {
    if (!provider.env) continue;
    for (const [key, value] of Object.entries(provider.env)) {
      if (value && SENSITIVE_PROVIDER_ENV_KEY_RE.test(key)) {
        provider.env[key] = REDACTED_CONFIG_VALUE;
      }
    }
  }
  return copy;
}

/** Restore unchanged redacted provider env values in a config patch from the active config. */
export function restoreRedactedProviderEnvValues(patch: Record<string, unknown>, currentConfig: HubConfig): void {
  if (!patch.providers || typeof patch.providers !== "object" || Array.isArray(patch.providers)) return;
  for (const [providerId, providerPatch] of Object.entries(patch.providers as Record<string, unknown>)) {
    if (!providerPatch || typeof providerPatch !== "object" || Array.isArray(providerPatch)) continue;
    const envPatch = (providerPatch as Record<string, unknown>).env;
    if (!envPatch || typeof envPatch !== "object" || Array.isArray(envPatch)) continue;
    const currentEnv = currentConfig.providers[providerId]?.env;
    if (!currentEnv) continue;
    for (const [key, value] of Object.entries(envPatch as Record<string, unknown>)) {
      if (value === REDACTED_CONFIG_VALUE && typeof currentEnv[key] === "string") {
        (envPatch as Record<string, unknown>)[key] = currentEnv[key];
      }
    }
  }
}

/** Validate and atomically persist a HubConfig JSON file to disk. */
export function saveHubConfig(configPath: string, config: HubConfig): HubConfig {
  const validated = HubConfigSchema.parse(config);
  const absPath = expandHome(configPath);
  atomicWriteFile(absPath, `${JSON.stringify(validated, null, 2)}\n`, 0o644);
  return validated;
}

function formatEnvValue(value: string): string {
  const needsQuotes = value !== value.trim() || value.startsWith('"') || value.startsWith("'");
  if (!needsQuotes) return value;
  if (!value.includes('"')) return `"${value}"`;
  if (!value.includes("'")) return `'${value}'`;
  throw new Error("invalid_secret_value");
}

export function parseEnvFile(content: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    if (
      (val.startsWith('"') && val.endsWith('"')) ||
      (val.startsWith("'") && val.endsWith("'"))
    ) {
      val = val.slice(1, -1);
    }
    if (key && val) out[key] = val;
  }
  return out;
}

export function writeSecretToEnvFile(
  secretsPath: string,
  key: string,
  value: string,
  loadedSecrets?: Record<string, string>,
): void {
  if (!ENV_KEY_RE.test(key)) {
    throw new Error("invalid_secret_key");
  }
  if (typeof value !== "string" || /[\r\n\0]/.test(value) || value.trim().length === 0) {
    throw new Error("invalid_secret_value");
  }

  const formatted = `${key}=${formatEnvValue(value)}`;
  const existingLines = existsSync(secretsPath)
    ? readFileSync(secretsPath, "utf8").split(/\r?\n/)
    : [];
  if (existingLines.length > 0 && existingLines[existingLines.length - 1] === "") {
    existingLines.pop();
  }

  const nextLines: string[] = [];
  let replaced = false;
  for (const line of existingLines) {
    const match = ENV_LINE_RE.exec(line);
    if (match?.[1] === key) {
      if (!replaced) {
        nextLines.push(formatted);
        replaced = true;
      }
      continue;
    }
    nextLines.push(line);
  }
  if (!replaced) {
    nextLines.push(formatted);
  }

  atomicWriteFile(secretsPath, `${nextLines.join("\n")}\n`);
  if (loadedSecrets) {
    loadedSecrets[key] = value;
  }
}

export function deleteSecretFromEnvFile(
  secretsPath: string,
  key: string,
  loadedSecrets?: Record<string, string>,
): boolean {
  if (!ENV_KEY_RE.test(key)) {
    throw new Error("invalid_secret_key");
  }

  let removed = false;
  if (existsSync(secretsPath)) {
    const existingLines = readFileSync(secretsPath, "utf8").split(/\r?\n/);
    if (existingLines.length > 0 && existingLines[existingLines.length - 1] === "") {
      existingLines.pop();
    }
    const nextLines: string[] = [];
    for (const line of existingLines) {
      const match = ENV_LINE_RE.exec(line);
      if (match?.[1] === key) {
        removed = true;
        continue;
      }
      nextLines.push(line);
    }
    if (removed) {
      atomicWriteFile(secretsPath, nextLines.length > 0 ? `${nextLines.join("\n")}\n` : "");
    }
  }

  if (loadedSecrets) {
    const envVal = process.env[key];
    if (envVal) loadedSecrets[key] = envVal;
    else delete loadedSecrets[key];
  }
  return removed;
}

export function listSecretPresence(secretsPath: string, config: HubConfig): SecretPresence[] {
  const fileSecrets = existsSync(secretsPath) ? parseEnvFile(readFileSync(secretsPath, "utf8")) : {};
  const keys = new Set<string>();
  for (const provider of Object.values(config.providers)) {
    if (provider.apiKeyEnv) keys.add(provider.apiKeyEnv);
  }
  for (const k of Object.keys(fileSecrets)) {
    keys.add(k);
  }

  const out: SecretPresence[] = [];
  for (const key of keys) {
    const fromFile = Boolean(fileSecrets[key]);
    const fromEnv = Boolean(process.env[key]);
    const source: SecretSource = fromFile ? "secrets_env" : fromEnv ? "process_env" : "none";
    out.push({
      key,
      present: fromFile || fromEnv,
      source,
    });
  }
  return out;
}

function buildInlineDefaultHubConfig(
  defaultRoot: string,
  systemDir: string,
  overrides?: { dbPath?: string; port?: number },
): Record<string, unknown> {
  return {
    version: "1.0",
    hub: {
      rootDir: defaultRoot,
      host: "127.0.0.1",
      port: overrides?.port ?? 4310,
      dbPath: overrides?.dbPath ?? join(systemDir, "state.db"),
      secretsEnvPath: join(systemDir, "secrets.env"),
      defaultProjectsDir: join(defaultRoot, "projects"),
    },
    providers: {
      "mistral-hosted": {
        runtime: "native_http",
        protocol: "openai_compatible",
        baseUrl: "https://api.mistral.ai/v1",
        apiKeyEnv: "MISTRAL_API_KEY",
        models: {
          "mistral-large-latest": { id: "mistral-large-latest", capabilities: ["reasoning", "planning", "review", "coding"], tier: "flagship" },
          "codestral-latest": { id: "codestral-latest", capabilities: ["coding", "docs", "general"], tier: "balanced" },
          "mistral-small-latest": { id: "mistral-small-latest", capabilities: ["fast", "sidekick", "dreaming", "search", "triage"], tier: "fast" },
        },
      },
      "google-antigravity": {
        runtime: "native_http",
        protocol: "google_gemini",
        baseUrl: "https://generativelanguage.googleapis.com/v1beta",
        apiKeyEnv: "GEMINI_API_KEY",
        models: {
          "gemini-2.5-flash": { id: "gemini-2.5-flash", capabilities: ["multimodal", "vision", "review", "long_context", "coding"], tier: "balanced" },
          "gemini-2.5-pro": { id: "gemini-2.5-pro", capabilities: ["multimodal", "vision", "reasoning", "architecture", "review"], tier: "flagship" },
        },
      },
      "devin-acp": {
        runtime: "acp_stdio",
        command: "devin",
        args: ["acp"],
        models: {
          "swe-1.5": { id: "swe-1.5", capabilities: ["coding_deep", "refactor", "debug", "autonomous_slice"], tier: "flagship" },
        },
      },
    },
    routing: {
      policy: "task_adaptive",
      allowPerProjectOverride: true,
      allowPerTaskOverride: true,
      defaultsByIntent: {
        meta_orchestrator: { provider: "mistral-hosted", model: "mistral-large-latest" },
        project_manager: { provider: "mistral-hosted", model: "mistral-large-latest" },
        coding_deep: { provider: "devin-acp", model: "swe-1.5" },
        coding_parallel: { provider: "mistral-hosted", model: "codestral-latest" },
        multimodal_review: { provider: "google-antigravity", model: "gemini-2.5-pro" },
        vision_fix: { provider: "google-antigravity", model: "gemini-2.5-flash" },
        sidekick: { provider: "mistral-hosted", model: "mistral-small-latest" },
        memory_dreaming: { provider: "mistral-hosted", model: "mistral-small-latest" },
        verifier_default: { provider: "google-antigravity", model: "gemini-2.5-flash" },
      },
      crossFamilyVerification: true,
    },
    memory: {
      provider: "local_sqlite_superhermes",
      l1Files: {
        globalUser: { file: "USER.md", maxChars: 2000 },
        globalMemory: { file: "GLOBAL_MEMORY.md", maxChars: 3000 },
        projectMemory: { file: "MEMORY.md", maxChars: 3000 },
      },
      pluginPromptCaps: { maxCharsPerBlock: 4000, maxCharsTotal: 8000 },
      dreaming: { mode: "dynamic", debounceSeconds: 20, maxBatchDocs: 8, modelIntent: "memory_dreaming" },
      graphMaxHops: 3,
      defaultDecaySweepIntervalMinutes: 30,
    },
    guardrails: {
      maxConcurrentBotsPerProject: 4,
      maxDebateRounds: 3,
      maxAnnotationFixRetries: 2,
      maxTaskAutoRetries: 2,
      maxSubagentsPerBot: 3,
      autoCompactThresholdTokens: 60000,
      permissionRequestTimeoutSeconds: 120,
      acpWorktreeBoundaryEnforced: true,
      redactSecretsInLogsAndMemory: true,
      selfModRequiresStagingAndVerifier: true,
    },
    skillIndexCaps: {
      maxEntries: 100,
      maxDescChars: 200,
      maxTotalBytes: 8192,
    },
  };
}

/** Read-only resolution of root, config source, and runtime paths (safe for CLI diagnostics). */
export function resolveHubConfigInspection(overrides?: {
  configPath?: string;
  rootDir?: string;
  dbPath?: string;
  port?: number;
}): ResolvedHubConfigInspection {
  const envRoot = process.env.BOT_FACTORY_ROOT?.trim() || undefined;
  const explicitRoot = overrides?.rootDir?.trim() || envRoot;
  const defaultRoot = expandHome(explicitRoot ?? "~/bot-factory");
  const systemDir = join(defaultRoot, "system");
  const primaryPath = overrides?.configPath ? expandHome(overrides.configPath) : join(systemDir, "config.json");
  const systemExamplePath = join(systemDir, "config.example.json");
  const bundledExamplePath = resolve(import.meta.dir, "../../../config.example.json");

  let raw: unknown = {};
  let configSource: ConfigSourceKind;
  let configSourcePath: string | null;
  if (existsSync(primaryPath)) {
    raw = JSON.parse(readFileSync(primaryPath, "utf8"));
    configSource = "primary";
    configSourcePath = primaryPath;
  } else if (existsSync(systemExamplePath)) {
    raw = JSON.parse(readFileSync(systemExamplePath, "utf8"));
    configSource = "system_example";
    configSourcePath = systemExamplePath;
  } else if (existsSync(bundledExamplePath)) {
    raw = JSON.parse(readFileSync(bundledExamplePath, "utf8"));
    configSource = "bundled_example";
    configSourcePath = bundledExamplePath;
  } else {
    raw = buildInlineDefaultHubConfig(defaultRoot, systemDir, overrides);
    configSource = "inline_defaults";
    configSourcePath = null;
  }

  const parsed = HubConfigSchema.parse(raw);
  const policyCheck = validateOpenByosConfigPatch(parsed);
  if (!policyCheck.ok) {
    throw new Error(`invalid_boot_config: ${policyCheck.errors.join("; ")}`);
  }
  if (overrides?.port !== undefined) parsed.hub.port = overrides.port;

  const rootDir = explicitRoot ? expandHome(explicitRoot) : expandHome(parsed.hub.rootDir);
  const resolvedSystemDir = join(rootDir, "system");
  const dbPath = overrides?.dbPath
    ? expandHome(overrides.dbPath)
    : explicitRoot
      ? join(resolvedSystemDir, "state.db")
      : expandHome(parsed.hub.dbPath);
  const projectsDir = explicitRoot
    ? join(rootDir, "projects")
    : expandHome(parsed.hub.defaultProjectsDir);
  const secretsPath = explicitRoot
    ? join(resolvedSystemDir, "secrets.env")
    : expandHome(parsed.hub.secretsEnvPath);
  const rawWorktreesDir = process.env.BOT_FACTORY_WORKTREES_DIR?.trim() || undefined;
  let worktreesDir: string | undefined;
  if (rawWorktreesDir) {
    if (rawWorktreesDir.includes("\0") || rawWorktreesDir.startsWith("\\\\") || rawWorktreesDir.startsWith("//")) {
      throw new Error("invalid_boot_config: unsafe BOT_FACTORY_WORKTREES_DIR");
    }
    worktreesDir = expandHome(rawWorktreesDir);
  }

  if (explicitRoot) {
    parsed.hub.rootDir = rootDir;
    parsed.hub.dbPath = dbPath;
    parsed.hub.secretsEnvPath = secretsPath;
    parsed.hub.defaultProjectsDir = projectsDir;
  } else if (overrides?.dbPath) {
    parsed.hub.dbPath = dbPath;
  }

  return {
    config: parsed,
    configSource,
    configSourcePath,
    rootDir,
    systemDir: resolvedSystemDir,
    configPath: primaryPath,
    secretsPath,
    dbPath,
    projectsDir,
    memoryDir: join(resolvedSystemDir, "memory"),
    logsDir: join(resolvedSystemDir, "logs"),
    pluginsDir: join(resolvedSystemDir, "plugins"),
    stagingDir: join(resolvedSystemDir, "staging"),
    backupsDir: join(resolvedSystemDir, "backups"),
    ...(worktreesDir ? { worktreesDir } : {}),
  };
}

export function loadHubConfig(overrides?: {
  configPath?: string;
  rootDir?: string;
  dbPath?: string;
  port?: number;
}): LoadedRuntimeConfig {
  const resolved = resolveHubConfigInspection(overrides);

  for (const dir of [
    resolved.systemDir,
    dirname(resolved.dbPath),
    resolved.projectsDir,
    resolved.memoryDir,
    resolved.logsDir,
    resolved.pluginsDir,
    resolved.stagingDir,
    resolved.backupsDir,
    ...(resolved.worktreesDir ? [resolved.worktreesDir] : []),
  ]) {
    mkdirSync(dir, { recursive: true });
  }

  const fileSecrets = existsSync(resolved.secretsPath)
    ? parseEnvFile(readFileSync(resolved.secretsPath, "utf8"))
    : {};

  const secrets: Record<string, string> = {};
  for (const [k, v] of Object.entries(fileSecrets)) {
    if (k.toUpperCase() === "BOT_FACTORY_TOKEN") continue;
    secrets[k] = v;
  }
  for (const provider of Object.values(resolved.config.providers)) {
    if (provider.apiKeyEnv && provider.apiKeyEnv.toUpperCase() !== "BOT_FACTORY_TOKEN" && !secrets[provider.apiKeyEnv]) {
      const envVal = process.env[provider.apiKeyEnv];
      if (envVal) secrets[provider.apiKeyEnv] = envVal;
    }
  }

  const tokenFile = join(resolved.systemDir, ".daemon-token");
  let sessionToken = process.env.BOT_FACTORY_TOKEN ?? "";
  if (!sessionToken) {
    if (existsSync(tokenFile)) {
      sessionToken = readFileSync(tokenFile, "utf8").trim();
    }
    if (!sessionToken) {
      sessionToken = `bf_${crypto.randomUUID().replace(/-/g, "")}`;
      atomicWriteFile(tokenFile, sessionToken, 0o600);
    }
  }

  return {
    config: resolved.config,
    rootDir: resolved.rootDir,
    systemDir: resolved.systemDir,
    configPath: resolved.configPath,
    secretsPath: resolved.secretsPath,
    dbPath: resolved.dbPath,
    projectsDir: resolved.projectsDir,
    memoryDir: resolved.memoryDir,
    logsDir: resolved.logsDir,
    pluginsDir: resolved.pluginsDir,
    stagingDir: resolved.stagingDir,
    backupsDir: resolved.backupsDir,
    ...(resolved.worktreesDir ? { worktreesDir: resolved.worktreesDir } : {}),
    secrets,
    sessionToken,
  };
}

export class SecretScrubber {
  private values: string[] = [];
  private readonly pinned: string[];

  constructor(secrets: Record<string, string>, pinnedSecrets: string[] = []) {
    this.pinned = pinnedSecrets.filter((v) => v && v.length >= 8);
    this.updateSecrets(secrets);
  }

  public updateSecrets(secrets: Record<string, string>): void {
    const merged = new Set<string>([...this.pinned, ...Object.values(secrets)]);
    this.values = [...merged]
      .filter((v) => v && v.length >= 8)
      .sort((a, b) => b.length - a.length);
  }

  scrub(text: string): string {
    if (!text) return text;
    let out = text;
    for (const secret of this.values) {
      if (out.includes(secret)) {
        out = out.split(secret).join("[REDACTED_SECRET]");
      }
    }
    out = out.replace(
      /-----BEGIN (?:RSA |EC |DSA |OPENSSH |PGP |ENCRYPTED )?PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
      "[REDACTED_PRIVATE_KEY]",
    );
    out = out.replace(/(Bearer\s+)[A-Za-z0-9._+/=-]{16,}/gi, "$1[REDACTED_TOKEN]");
    out = out.replace(
      /((?:["']?)(?:api[_-]?key|token|secret|password|authorization)(?:["']?)\s*[:=]\s*["']?)[A-Za-z0-9._+/=-]{16,}/gi,
      "$1[REDACTED]",
    );
    out = out.replace(/([?&](?:key|api[_-]?key|token|access_token)=)[^&\s"'<>]{10,}/gi, "$1[REDACTED]");
    out = out.replace(/\bsk-(?:ant-|proj-|svcacct-)?[A-Za-z0-9_-]{16,}/g, "[REDACTED_KEY]");
    out = out.replace(/\bAIza[0-9A-Za-z_-]{20,}/g, "[REDACTED_KEY]");
    out = out.replace(/\bgh[pousr]_[A-Za-z0-9]{20,}/g, "[REDACTED_TOKEN]");
    out = out.replace(/\bgithub_pat_[A-Za-z0-9_]{20,}/g, "[REDACTED_TOKEN]");
    out = out.replace(/\bxox[baprs]-[A-Za-z0-9-]{16,}/g, "[REDACTED_TOKEN]");
    return out;
  }
}

export const SENSITIVE_TOOL_ARG_KEY_RE =
  /(api[_-]?key|secret|token|password|passwd|pwd|credential|auth|authorization|bearer|private[_-]?key|cookie|session[_-]?id)/i;

/** Recursively replace sensitive key values in structured tool arguments before preview serialization. */
export function redactSensitiveToolArgValue(value: unknown, depth = 0): unknown {
  if (depth > 4 || value === null || value === undefined) return value;
  if (Array.isArray(value)) {
    return value.map((item) => redactSensitiveToolArgValue(item, depth + 1));
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = SENSITIVE_TOOL_ARG_KEY_RE.test(k) ? "[REDACTED]" : redactSensitiveToolArgValue(v, depth + 1);
    }
    return out;
  }
  return value;
}

/** Scrub secrets, bearer tokens, inline credentials, and sensitive key=value pairs from tool-call titles. */
export function scrubToolCallTitle(title: string, scrubber?: SecretScrubber): string {
  if (!title) return title;
  let out = scrubber ? scrubber.scrub(title) : title;
  out = out.replace(/(Bearer\s+)[A-Za-z0-9._+/=-]{6,}/gi, "$1[REDACTED_TOKEN]");
  out = out.replace(/(https?:\/\/)([^:@/\s]+):([^@/\s]+)@/gi, "$1[REDACTED]@");
  out = out.replace(
    /((?:--)?(?:["']?)(?:api[_-]?key|secret|token|password|passwd|pwd|credential|authorization|private[_-]?key|cookie|session[_-]?id)(?:["']?)\s*[:=]\s*)(?:"[^"]*"|'[^']*'|[^\s,)}\]]+)/gi,
    "$1[REDACTED]",
  );
  return out;
}
