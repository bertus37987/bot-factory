import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import type {
  CliStreamAdapter,
  ExplicitRouteOverride,
  HubConfig,
  ProviderInstanceAuthStatus,
  ProviderInstanceConfig,
  ProviderInstanceDriver,
  RuntimeKind,
} from "@bot-factory/shared";
import type { StateDatabase } from "../db/database";
import type { ModelRouter } from "./router";
import type { ResolvedRoute } from "./types";
import {
  isForbiddenProviderOverrideKey,
  isSensitiveKeyName,
  RUNTIME_INJECTION_ENV_KEYS,
} from "./secretGuard";
import { buildSafeSpawnCommand } from "./winSpawn";

export interface HarnessDriverPreset {
  driver: ProviderInstanceDriver;
  runtimeKind: RuntimeKind;
  cliAdapter?: CliStreamAdapter;
  defaultCommand: string;
  defaultArgs: string[];
  configDirEnvVar: string | null;
  versionArgs: string[];
  defaultAuthMode: "cli_login" | "api_key";
}

export const HARNESS_DRIVER_PRESETS: Record<ProviderInstanceDriver, HarnessDriverPreset> = {
  claude_cli: {
    driver: "claude_cli",
    runtimeKind: "cli_stream",
    cliAdapter: "claude",
    defaultCommand: "claude",
    defaultArgs: [],
    configDirEnvVar: "CLAUDE_CONFIG_DIR",
    versionArgs: ["--version"],
    defaultAuthMode: "cli_login",
  },
  codex_cli: {
    driver: "codex_cli",
    runtimeKind: "cli_stream",
    cliAdapter: "codex",
    defaultCommand: "codex",
    defaultArgs: [],
    configDirEnvVar: "CODEX_HOME",
    versionArgs: ["--version"],
    defaultAuthMode: "cli_login",
  },
  gemini_cli: {
    driver: "gemini_cli",
    runtimeKind: "cli_stream",
    cliAdapter: "gemini",
    defaultCommand: "gemini",
    defaultArgs: [],
    configDirEnvVar: "GEMINI_CLI_HOME",
    versionArgs: ["--version"],
    defaultAuthMode: "cli_login",
  },
  opencode_cli: {
    driver: "opencode_cli",
    runtimeKind: "cli_stream",
    cliAdapter: "opencode",
    defaultCommand: "opencode",
    defaultArgs: [],
    configDirEnvVar: "OPENCODE_CONFIG_DIR",
    versionArgs: ["--version"],
    defaultAuthMode: "cli_login",
  },
  acp_stdio: {
    driver: "acp_stdio",
    runtimeKind: "acp_stdio",
    cliAdapter: "antigravity",
    defaultCommand: "antigravity",
    defaultArgs: ["acp"],
    configDirEnvVar: "XDG_CONFIG_HOME",
    versionArgs: ["--version"],
    defaultAuthMode: "cli_login",
  },
  native_http: {
    driver: "native_http",
    runtimeKind: "native_http",
    defaultCommand: "",
    defaultArgs: [],
    configDirEnvVar: null,
    versionArgs: [],
    defaultAuthMode: "api_key",
  },
};

const BASE_SAFE_ENV_KEYS = [
  "PATH",
  "Path",
  "PATHEXT",
  "SYSTEMROOT",
  "SystemRoot",
  "COMSPEC",
  "ComSpec",
  "WINDIR",
  "TEMP",
  "TMP",
  "USERPROFILE",
  "HOME",
  "HOMEDRIVE",
  "HOMEPATH",
  "APPDATA",
  "LOCALAPPDATA",
  "PROGRAMDATA",
  "LANG",
  "LC_ALL",
  "TERM",
  "SHELL",
  "NODE_EXTRA_CA_CERTS",
  "SSL_CERT_FILE",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
];

/**
 * Conflicting ambient API-key & account env vars that MUST be stripped when
 * running an isolated Provider Instance so credentials never bleed across bots
 * or override an official CLI login session.
 */
const ALLOWED_DRIVER_BINARY_STEMS: Record<ProviderInstanceDriver, ReadonlySet<string>> = {
  claude_cli: new Set(["claude"]),
  codex_cli: new Set(["codex"]),
  gemini_cli: new Set(["gemini"]),
  opencode_cli: new Set(["opencode"]),
  acp_stdio: new Set(["devin", "droid", "opencode", "antigravity", "claude", "codex", "gemini"]),
  native_http: new Set(),
};

const ALLOWED_BINARY_EXTS = new Set(["", ".exe", ".cmd", ".bat", ".sh"]);
const SHELL_META_CMD_RX = /[;&|`$<>!()\r\n]/;

/**
 * Validates that a provider instance's configured command basename matches the
 * official driver binary whitelist. Prevents arbitrary command execution via
 * `provider_instance.upsert` / `provider_instance.test`.
 */
export function validateDriverCommand(
  driver: ProviderInstanceDriver,
  command: string | null | undefined,
): void {
  const raw = (command ?? "").trim();
  if (driver === "native_http") {
    if (raw) {
      throw new Error("provider_instance_native_http_command_not_allowed");
    }
    return;
  }
  if (!raw) return; // Falls back to preset.defaultCommand
  if (SHELL_META_CMD_RX.test(raw)) {
    throw new Error(`provider_instance_invalid_command_chars:${driver}`);
  }
  if (process.env.BOT_FACTORY_ALLOW_TEST_HARNESS_BINARIES === "1") {
    return;
  }
  const base = basename(raw).toLowerCase();
  const allowedStems = ALLOWED_DRIVER_BINARY_STEMS[driver];
  const dotIdx = base.lastIndexOf(".");
  const stem = dotIdx > 0 ? base.slice(0, dotIdx) : base;
  const ext = dotIdx > 0 ? base.slice(dotIdx) : "";
  if (!allowedStems.has(stem) || !ALLOWED_BINARY_EXTS.has(ext)) {
    throw new Error(
      `provider_instance_disallowed_binary:${driver}:${base} (allowed: ${[...allowedStems].join(", ")})`,
    );
  }
}

export const AMBIENT_AUTH_ENV_KEYS_TO_STRIP = [
  "ANTHROPIC_API_KEY",
  "ANTHROPIC_AUTH_TOKEN",
  "ANTHROPIC_BASE_URL",
  "CLAUDE_CODE_OAUTH_TOKEN",
  "CLAUDE_CONFIG_DIR",
  "OPENAI_API_KEY",
  "OPENAI_BASE_URL",
  "CODEX_API_KEY",
  "CODEX_HOME",
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GEMINI_CLI_HOME",
  "OPENCODE_CONFIG_DIR",
  "MISTRAL_API_KEY",
  "OPENROUTER_API_KEY",
  "BOT_FACTORY_TOKEN",
  "XDG_CONFIG_HOME",
  "XDG_DATA_HOME",
  "XDG_CACHE_HOME",
] as const;

export function normalizeHarnessToDriver(harness?: string | null): ProviderInstanceDriver | null {
  if (!harness) return null;
  const key = harness.trim().toLowerCase();
  if (key === "claude" || key === "claude_cli") return "claude_cli";
  if (key === "codex" || key === "codex_cli") return "codex_cli";
  if (key === "gemini" || key === "gemini_cli") return "gemini_cli";
  if (key === "opencode" || key === "opencode_cli") return "opencode_cli";
  if (key === "antigravity" || key === "acp" || key === "acp_stdio") return "acp_stdio";
  if (key === "native_http" || key === "http") return "native_http";
  return null;
}

/**
 * Builds a strictly isolated subprocess environment for a ProviderInstanceConfig:
 * 1. Copies only safe OS base env keys.
 * 2. Strips all conflicting ambient API-key & config-dir env vars so accounts never bleed.
 * 3. Sets driver-appropriate isolated configDir env vars (e.g. CLAUDE_CONFIG_DIR, CODEX_HOME,
 *    GEMINI_CLI_HOME, OPENCODE_CONFIG_DIR, XDG_CONFIG_HOME).
 * 4. For authMode="api_key", injects ONLY the explicitly configured secret key (never ambient).
 * 5. Never injects unofficial cookies, session tokens, or BOT_FACTORY_TOKEN.
 */
export function buildIsolatedInstanceEnv(
  instance: ProviderInstanceConfig,
  opts?: {
    secrets?: Record<string, string>;
    apiKeyEnv?: string;
    ensureConfigDir?: boolean;
  },
): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of BASE_SAFE_ENV_KEYS) {
    const val = process.env[key];
    if (val !== undefined) out[key] = val;
  }

  // Apply only safe, non-sensitive envOverrides first so the post-override strip
  // pass guarantees envOverrides can never re-inject ambient auth or runtime hooks.
  if (instance.envOverrides) {
    for (const [k, v] of Object.entries(instance.envOverrides)) {
      if (isForbiddenProviderOverrideKey(k)) continue;
      out[k] = v;
    }
  }

  // Strip all conflicting ambient auth, config-dir, and runtime-injection vars AFTER envOverrides
  for (const stripKey of AMBIENT_AUTH_ENV_KEYS_TO_STRIP) {
    delete out[stripKey];
  }
  for (const key of Object.keys(out)) {
    const upper = key.toUpperCase();
    if (
      RUNTIME_INJECTION_ENV_KEYS.has(upper) ||
      upper.startsWith("BOT_FACTORY_") ||
      isSensitiveKeyName(key)
    ) {
      delete out[key];
    }
  }

  // Re-apply strict configDir isolation and explicit apiKeyEnv LAST so nothing can override them
  const preset = HARNESS_DRIVER_PRESETS[instance.driver];
  if (instance.configDir?.trim()) {
    const rawDir = instance.configDir.trim();
    const expandedDir =
      rawDir === "~"
        ? homedir()
        : rawDir.startsWith("~/") || rawDir.startsWith("~\\")
          ? join(homedir(), rawDir.slice(2))
          : rawDir;
    const resolvedDir = resolve(expandedDir);
    if (opts?.ensureConfigDir !== false) {
      mkdirSync(resolvedDir, { recursive: true });
    }
    if (preset.configDirEnvVar) {
      out[preset.configDirEnvVar] = resolvedDir;
    }
    // Always isolate XDG dirs inside configDir for CLI/ACP harnesses so state never leaks globally
    if (instance.driver !== "native_http") {
      out.XDG_CONFIG_HOME = resolvedDir;
      out.XDG_DATA_HOME = join(resolvedDir, "data");
      out.XDG_CACHE_HOME = join(resolvedDir, "cache");
    }
  }

  if (instance.authMode === "api_key" && opts?.apiKeyEnv) {
    const cleanKey = opts.apiKeyEnv.trim();
    if (cleanKey && cleanKey.toUpperCase() !== "BOT_FACTORY_TOKEN" && !RUNTIME_INJECTION_ENV_KEYS.has(cleanKey.toUpperCase())) {
      const secretVal = opts.secrets?.[cleanKey];
      if (secretVal) {
        out[cleanKey] = secretVal;
      }
    }
  }

  return out;
}

export interface ProviderInstanceTestResult {
  ok: boolean;
  instanceId: string;
  driver: ProviderInstanceDriver;
  authStatus: ProviderInstanceAuthStatus;
  command: string | null;
  configDir: string | null;
  versionOutput?: string;
  isolatedEnvKeys: string[];
  detail: string;
}

export async function testProviderInstance(
  instance: ProviderInstanceConfig,
  opts: {
    config: HubConfig;
    secrets: Record<string, string>;
  },
): Promise<ProviderInstanceTestResult> {
  const preset = HARNESS_DRIVER_PRESETS[instance.driver];
  const isolatedEnv = buildIsolatedInstanceEnv(instance, {
    secrets: opts.secrets,
    apiKeyEnv: instance.providerKey ? opts.config.providers[instance.providerKey]?.apiKeyEnv : undefined,
    ensureConfigDir: true,
  });

  if (instance.driver === "native_http") {
    const provCfg = instance.providerKey ? opts.config.providers[instance.providerKey] : undefined;
    if (!provCfg) {
      return {
        ok: false,
        instanceId: instance.id,
        driver: instance.driver,
        authStatus: "error",
        command: null,
        configDir: instance.configDir ?? null,
        isolatedEnvKeys: Object.keys(isolatedEnv),
        detail: `Provider '${instance.providerKey ?? "(unset)"}' not found in hub config`,
      };
    }
    const needsKey = Boolean(provCfg.apiKeyEnv && !provCfg.baseUrl?.includes("127.0.0.1") && !provCfg.baseUrl?.includes("localhost"));
    const hasKey = !provCfg.apiKeyEnv || Boolean(opts.secrets[provCfg.apiKeyEnv] || process.env[provCfg.apiKeyEnv]);
    if (needsKey && !hasKey) {
      return {
        ok: false,
        instanceId: instance.id,
        driver: instance.driver,
        authStatus: "login_required",
        command: null,
        configDir: instance.configDir ?? null,
        isolatedEnvKeys: Object.keys(isolatedEnv),
        detail: `API key '${provCfg.apiKeyEnv}' missing in secrets store`,
      };
    }
    return {
      ok: true,
      instanceId: instance.id,
      driver: instance.driver,
      authStatus: "ready",
      command: null,
      configDir: instance.configDir ?? null,
      isolatedEnvKeys: Object.keys(isolatedEnv),
      detail: `native_http provider '${instance.providerKey}' ready`,
    };
  }

  const command = instance.command?.trim() || preset.defaultCommand;
  try {
    validateDriverCommand(instance.driver, command);
  } catch (err) {
    return {
      ok: false,
      instanceId: instance.id,
      driver: instance.driver,
      authStatus: "error",
      command,
      configDir: instance.configDir ?? null,
      isolatedEnvKeys: Object.keys(isolatedEnv),
      detail: err instanceof Error ? err.message : String(err),
    };
  }
  const resolvedBin = existsSync(command) ? command : Bun.which(command);
  if (!resolvedBin) {
    return {
      ok: false,
      instanceId: instance.id,
      driver: instance.driver,
      authStatus: "missing_binary",
      command,
      configDir: instance.configDir ?? null,
      isolatedEnvKeys: Object.keys(isolatedEnv),
      detail: `Official CLI binary '${command}' not found on PATH`,
    };
  }

  try {
    const safeCmd = buildSafeSpawnCommand(resolvedBin, preset.versionArgs);
    const spawnOpts: Record<string, unknown> = {
      env: isolatedEnv,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    };
    if (safeCmd.windowsVerbatimArguments) {
      spawnOpts.windowsVerbatimArguments = true;
    }
    const proc = Bun.spawn(safeCmd.argv, spawnOpts as Parameters<typeof Bun.spawn>[1]);
    const timer = setTimeout(() => {
      try {
        proc.kill();
      } catch {
        // ignore
      }
    }, 5_000);
    try {
      const [stdout, stderr, code] = await Promise.all([
        proc.stdout && typeof proc.stdout !== "number" ? new Response(proc.stdout).text() : Promise.resolve(""),
        proc.stderr && typeof proc.stderr !== "number" ? new Response(proc.stderr).text() : Promise.resolve(""),
        proc.exited,
      ]);
      const combined = (stdout || stderr).trim().slice(0, 200);
      if (code === 0) {
        return {
          ok: true,
          instanceId: instance.id,
          driver: instance.driver,
          authStatus: "ready",
          command: resolvedBin,
          configDir: instance.configDir ?? null,
          versionOutput: combined,
          isolatedEnvKeys: Object.keys(isolatedEnv),
          detail: combined || `${command} ready`,
        };
      }
      const needsLogin = /login|auth|unauthenticated|sign in/i.test(combined);
      return {
        ok: false,
        instanceId: instance.id,
        driver: instance.driver,
        authStatus: needsLogin ? "login_required" : "error",
        command: resolvedBin,
        configDir: instance.configDir ?? null,
        versionOutput: combined,
        isolatedEnvKeys: Object.keys(isolatedEnv),
        detail: combined || `${command} exited with code ${code}`,
      };
    } finally {
      clearTimeout(timer);
    }
  } catch (err) {
    return {
      ok: false,
      instanceId: instance.id,
      driver: instance.driver,
      authStatus: "error",
      command: resolvedBin,
      configDir: instance.configDir ?? null,
      isolatedEnvKeys: Object.keys(isolatedEnv),
      detail: err instanceof Error ? err.message : String(err),
    };
  }
}

export interface ResolvedTurnExecutionTarget {
  route: ResolvedRoute;
  instance: ProviderInstanceConfig | null;
  driver: ProviderInstanceDriver;
  usedExplicitOverride: boolean;
  configDir: string | null;
  isolatedEnv?: Record<string, string>;
}

/**
 * Resolves the effective runtime target for a turn or dispatched task:
 * priority: explicitOverride > agent/profile providerInstanceId > agent default provider/model.
 * Always wires explicitOverride live through ModelRouter when a hub provider/model is targeted.
 */
export function resolveTurnExecutionTarget(params: {
  db: StateDatabase;
  router: ModelRouter;
  config: HubConfig;
  secrets: Record<string, string>;
  baseProvider: string;
  baseModel: string;
  baseRuntimeKind: RuntimeKind;
  agentProviderInstanceId?: string | null;
  agentHarness?: ProviderInstanceDriver | null;
  explicitOverride?: ExplicitRouteOverride | null;
  projectOverrides?: Record<string, { provider: string; model: string }>;
}): ResolvedTurnExecutionTarget {
  const overrideAllowed = params.config.routing.allowPerTaskOverride !== false;
  const override = overrideAllowed ? (params.explicitOverride ?? null) : null;
  const hasOverride = Boolean(
    override && (override.providerInstanceId || override.harness || override.provider || override.model),
  );

  const instanceId = override?.providerInstanceId ?? params.agentProviderInstanceId ?? null;
  const instance = instanceId ? params.db.getProviderInstance(instanceId) : null;

  if (instance) {
    const effectiveDriver = normalizeHarnessToDriver(override?.harness) ?? instance.driver;
    if (effectiveDriver !== "native_http") {
      validateDriverCommand(effectiveDriver, instance.command);
    }
    const effectivePreset = HARNESS_DRIVER_PRESETS[effectiveDriver];
    const providerKey =
      override?.provider ??
      instance.providerKey ??
      (effectiveDriver === "native_http" ? params.baseProvider : effectiveDriver);
    const model = override?.model ?? instance.defaultModel ?? params.baseModel;

    let resolvedRoute: ResolvedRoute;
    if (effectivePreset.runtimeKind === "native_http" && params.config.providers[providerKey]) {
      const provCfg = params.config.providers[providerKey];
      const hasRegisteredModel = Boolean(
        provCfg &&
          (provCfg.models[model] || Object.values(provCfg.models).some((entry) => entry.id === model)),
      );
      if (hasRegisteredModel) {
        resolvedRoute = params.router.resolveIntent("coding_parallel", {
          projectOverrides: params.projectOverrides,
          explicitOverride: { provider: providerKey, model },
        });
      } else {
        resolvedRoute = {
          provider: providerKey,
          model,
          runtimeKind: provCfg?.runtime ?? "native_http",
          resolvedModelId: model,
          providerInstanceId: instance.id,
          driver: effectiveDriver,
          configDir: instance.configDir ?? null,
        };
      }
    } else {
      resolvedRoute = {
        provider: providerKey,
        model,
        runtimeKind: effectivePreset.runtimeKind,
        resolvedModelId: model,
        providerInstanceId: instance.id,
        driver: effectiveDriver,
        configDir: instance.configDir ?? null,
      };
    }

    const isolatedEnv = buildIsolatedInstanceEnv(
      { ...instance, driver: effectiveDriver },
      {
        secrets: params.secrets,
        apiKeyEnv: params.config.providers[providerKey]?.apiKeyEnv,
        ensureConfigDir: true,
      },
    );

    return {
      route: {
        ...resolvedRoute,
        providerInstanceId: instance.id,
        driver: effectiveDriver,
        configDir: instance.configDir ?? null,
      },
      instance,
      driver: effectiveDriver,
      usedExplicitOverride: hasOverride,
      configDir: instance.configDir ?? null,
      isolatedEnv,
    };
  }

  // No provider instance — check explicitOverride provider/model/harness through ModelRouter
  if (hasOverride && override) {
    const overrideDriver = normalizeHarnessToDriver(override.harness);
    const targetProvider = override.provider ?? params.baseProvider;
    const targetModel = override.model ?? params.baseModel;
    const targetProvCfg = params.config.providers[targetProvider];
    if (targetProvCfg) {
      const hasRegisteredModel = Boolean(
        targetProvCfg.models[targetModel] ||
          Object.values(targetProvCfg.models).some((entry) => entry.id === targetModel),
      );
      const routed: ResolvedRoute = hasRegisteredModel
        ? params.router.resolveIntent("coding_parallel", {
            projectOverrides: params.projectOverrides,
            explicitOverride: { provider: targetProvider, model: targetModel },
          })
        : {
            provider: targetProvider,
            model: targetModel,
            runtimeKind: overrideDriver ? HARNESS_DRIVER_PRESETS[overrideDriver].runtimeKind : targetProvCfg.runtime,
            resolvedModelId: targetModel,
          };
      const driver =
        overrideDriver ??
        (routed.runtimeKind === "acp_stdio"
          ? "acp_stdio"
          : routed.runtimeKind === "cli_stream"
            ? (normalizeHarnessToDriver(targetProvCfg.adapter) ?? "claude_cli")
            : "native_http");
      return {
        route: {
          ...routed,
          runtimeKind: overrideDriver ? HARNESS_DRIVER_PRESETS[overrideDriver].runtimeKind : routed.runtimeKind,
          driver,
        },
        instance: null,
        driver,
        usedExplicitOverride: true,
        configDir: null,
      };
    }
    const fallbackDriver = overrideDriver ?? params.agentHarness ?? "native_http";
    const preset = HARNESS_DRIVER_PRESETS[fallbackDriver];
    return {
      route: {
        provider: targetProvider,
        model: targetModel,
        runtimeKind: preset.runtimeKind,
        resolvedModelId: targetModel,
        driver: fallbackDriver,
      },
      instance: null,
      driver: fallbackDriver,
      usedExplicitOverride: true,
      configDir: null,
    };
  }

  // Default route from agent
  const baseDriver =
    params.agentHarness ??
    (params.baseRuntimeKind === "acp_stdio"
      ? "acp_stdio"
      : params.baseRuntimeKind === "cli_stream"
        ? (normalizeHarnessToDriver(params.config.providers[params.baseProvider]?.adapter) ?? "claude_cli")
        : "native_http");

  return {
    route: {
      provider: params.baseProvider,
      model: params.baseModel,
      runtimeKind: params.baseRuntimeKind,
      resolvedModelId: params.config.providers[params.baseProvider]?.models[params.baseModel]?.id ?? params.baseModel,
      driver: baseDriver,
    },
    instance: null,
    driver: baseDriver,
    usedExplicitOverride: false,
    configDir: null,
  };
}
