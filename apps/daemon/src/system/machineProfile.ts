import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { arch, cpus, homedir, platform, release, totalmem } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { HubConfig } from "@bot-factory/shared";

/* --------------------------------------------------------------------------
 * Phase P11 — Auto-Detect Setup Wizard & Hermes-Style Machine Profile
 *
 * Probes local host hardware (CPU cores, RAM, OS) and installed CLI/ACP
 * harnesses via safe `Bun.which` lookups (zero shell execution, zero secret
 * disclosure), computes recommended concurrency limits, and persists the
 * profile atomically to `<rootDir>/system/profile.json`.
 * ------------------------------------------------------------------------ */

export interface DetectedHarnessEntry {
  id: string;
  label: string;
  command: string;
  category: "acp_cli" | "toolchain";
  installed: boolean;
  resolvedPath: string | null;
}

export interface ProviderCredentialSummary {
  provider: string;
  kind: string;
  configured: boolean;
  modelCount: number;
}

/**
 * Memory-pressure policy the profile applies to concurrency. Swap itself is not
 * probed (that would need shell execution), so the rule is derived from RAM and
 * stated explicitly instead of being implied by the recommendation numbers.
 */
export interface MachineProfileSwapRules {
  /** RAM (GiB) at or above which the full recommendation is safe to honour. */
  minRamGbForFullConcurrency: number;
  /** Peers allowed below that threshold, matching computeRecommendedConcurrency's compact tier. */
  degradedMaxConcurrentPeers: number;
  swapPressureRisk: "low" | "elevated" | "high";
}

export interface MachineProfile {
  schemaVersion: 1;
  probedAt: string;
  host: {
    platform: string;
    arch: string;
    osRelease: string;
    cpuCount: number;
    totalRamGb: number;
  };
  recommendations: {
    maxConcurrentPeers: number;
    maxSubagentsPerPeer: number;
    tier: "compact" | "standard" | "workstation";
  };
  /** Absolute daemon root the profile describes; makes onboarding UIs self-contained. */
  workspaceRoot?: string;
  swapRules?: MachineProfileSwapRules;
  harnesses: DetectedHarnessEntry[];
  providers: ProviderCredentialSummary[];
}

const DEFAULT_SWAP_RULES: MachineProfileSwapRules = {
  minRamGbForFullConcurrency: 24,
  degradedMaxConcurrentPeers: 2,
  swapPressureRisk: "high",
};

function computeSwapRules(totalRamGb: number): MachineProfileSwapRules {
  const swapPressureRisk: MachineProfileSwapRules["swapPressureRisk"] =
    totalRamGb >= 32 ? "low" : totalRamGb >= 12 ? "elevated" : "high";
  return {
    minRamGbForFullConcurrency: DEFAULT_SWAP_RULES.minRamGbForFullConcurrency,
    degradedMaxConcurrentPeers: DEFAULT_SWAP_RULES.degradedMaxConcurrentPeers,
    swapPressureRisk,
  };
}

function resolveWorkspaceRoot(rootDir: string): string {
  const expanded = rootDir.startsWith("~") ? join(homedir(), rootDir.slice(2)) : rootDir;
  return resolve(expanded);
}

/** Fills fields added after a profile was first written to disk. */
function normalizeProfile(profile: MachineProfile, rootDir: string): MachineProfile {
  return {
    ...profile,
    workspaceRoot: profile.workspaceRoot ?? resolveWorkspaceRoot(rootDir),
    swapRules: { ...DEFAULT_SWAP_RULES, ...(profile.swapRules ?? {}) },
  };
}

const HARNESS_CATALOG: ReadonlyArray<{
  id: string;
  label: string;
  command: string;
  category: "acp_cli" | "toolchain";
}> = [
  { id: "claude", label: "Claude Code CLI", command: "claude", category: "acp_cli" },
  { id: "codex", label: "OpenAI Codex CLI", command: "codex", category: "acp_cli" },
  { id: "gemini", label: "Gemini CLI", command: "gemini", category: "acp_cli" },
  { id: "opencode", label: "OpenCode CLI", command: "opencode", category: "acp_cli" },
  { id: "vibe", label: "Mistral Vibe CLI", command: "vibe", category: "acp_cli" },
  { id: "git", label: "Git", command: "git", category: "toolchain" },
  { id: "bun", label: "Bun Runtime", command: "bun", category: "toolchain" },
  { id: "node", label: "Node.js", command: "node", category: "toolchain" },
  { id: "python", label: "Python", command: "python", category: "toolchain" },
  { id: "cargo", label: "Rust / Cargo", command: "cargo", category: "toolchain" },
];

export function computeRecommendedConcurrency(cpuCount: number, totalRamGb: number): MachineProfile["recommendations"] {
  const safeCpus = Math.max(1, Math.floor(cpuCount || 1));
  const safeRam = Math.max(1, Math.round(totalRamGb || 4));
  const byCpu = Math.max(2, Math.min(8, Math.floor(safeCpus / 2)));
  const byRam = safeRam < 8 ? 2 : safeRam < 16 ? 3 : safeRam < 32 ? 4 : 6;
  const maxConcurrentPeers = Math.max(2, Math.min(8, Math.min(byCpu, byRam)));
  const maxSubagentsPerPeer = safeRam >= 16 && safeCpus >= 8 ? 3 : 2;
  const tier =
    safeRam >= 32 && safeCpus >= 12 ? "workstation" : safeRam >= 12 && safeCpus >= 4 ? "standard" : "compact";
  return { maxConcurrentPeers, maxSubagentsPerPeer, tier };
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
      // ignore cleanup failure
    }
    throw err;
  }
}

export function probeMachineProfile(opts: {
  rootDir: string;
  config: HubConfig;
  whichFn?: (cmd: string) => string | null;
  forceRefresh?: boolean;
}): MachineProfile {
  const profilePath = join(opts.rootDir, "system", "profile.json");
  if (!opts.forceRefresh && existsSync(profilePath)) {
    try {
      const parsed = JSON.parse(readFileSync(profilePath, "utf8")) as MachineProfile;
      if (parsed && parsed.schemaVersion === 1 && parsed.host && Array.isArray(parsed.harnesses)) {
        return normalizeProfile(parsed, opts.rootDir);
      }
    } catch {
      // fall through to fresh probe
    }
  }

  const which = opts.whichFn ?? ((cmd: string) => Bun.which(cmd));
  const cpuCount = Math.max(1, cpus().length);
  const totalRamGb = Math.max(1, Math.round(totalmem() / (1024 * 1024 * 1024)));
  const recommendations = computeRecommendedConcurrency(cpuCount, totalRamGb);

  const harnesses: DetectedHarnessEntry[] = HARNESS_CATALOG.map((item) => {
    let resolved: string | null = null;
    try {
      resolved = which(item.command);
    } catch {
      resolved = null;
    }
    return {
      ...item,
      installed: Boolean(resolved),
      resolvedPath: resolved,
    };
  });

  const providers: ProviderCredentialSummary[] = Object.entries(opts.config.providers).map(([name, entry]) => {
    const envVar = typeof entry.apiKeyEnv === "string" ? entry.apiKeyEnv.trim() : "";
    const hasEnvKey = envVar.length > 0 && Boolean(process.env[envVar]?.trim());
    const isLocalNoAuth =
      entry.runtime === "acp_stdio" ||
      entry.runtime === "cli_stream" ||
      (typeof entry.baseUrl === "string" && /127\.0\.0\.1|localhost/i.test(entry.baseUrl));
    return {
      provider: name,
      kind: entry.runtime,
      configured: hasEnvKey || isLocalNoAuth,
      modelCount: Object.keys(entry.models ?? {}).length,
    };
  });

  const profile: MachineProfile = {
    schemaVersion: 1,
    probedAt: new Date().toISOString(),
    host: {
      platform: platform(),
      arch: arch(),
      osRelease: release(),
      cpuCount,
      totalRamGb,
    },
    recommendations,
    workspaceRoot: resolveWorkspaceRoot(opts.rootDir),
    swapRules: computeSwapRules(totalRamGb),
    harnesses,
    providers,
  };

  try {
    writeFileAtomically(profilePath, `${JSON.stringify(profile, null, 2)}\n`);
  } catch {
    // non-fatal if filesystem is read-only
  }

  return profile;
}
