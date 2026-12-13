import { existsSync, readFileSync } from "node:fs";
import { arch, cpus, homedir, platform, release, totalmem } from "node:os";
import { writeFileAtomicVerified } from "../fs/atomicRename";
import { dirname, join, resolve } from "node:path";
import {
  type DetectedHarnessEntry,
  type HubConfig,
  type MachineProfile,
  MachineProfileSchema,
  type MachineProfileRecommendations,
  type MachineProfileSwapRules,
  type ProviderCredentialSummary,
} from "@bot-factory/shared";

/* --------------------------------------------------------------------------
 * Phase P11 â€” Auto-Detect Setup Wizard & Hermes-Style Machine Profile
 *
 * Probes local host hardware (CPU cores, RAM, OS) and installed CLI/ACP
 * harnesses via safe `Bun.which` lookups (zero shell execution, zero secret
 * disclosure), computes recommended concurrency limits, and persists the
 * profile atomically to `<rootDir>/system/profile.json`.
 *
 * The field contract lives in `@bot-factory/shared` (`MachineProfileSchema`) and
 * is enforced here on every read and write, so the daemon can never emit a field
 * name the Studio does not read.
 * ------------------------------------------------------------------------ */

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

export interface HarnessCatalogEntry {
  id: string;
  label: string;
  command: string;
  category: "acp_cli" | "toolchain";
}

/**
 * The one list of harnesses the product knows how to connect. The setup wizard renders it
 * and `POST /api/harness/connect` resolves a click against it, so a card in the UI can never
 * name a harness the daemon does not know.
 */
export const HARNESS_CATALOG: ReadonlyArray<HarnessCatalogEntry> = [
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

/** Resolves a harness id from a UI click, or null when the id is not in the catalog. */
export function findHarnessCatalogEntry(harnessId: string): HarnessCatalogEntry | null {
  const wanted = harnessId.trim().toLowerCase();
  if (!wanted) return null;
  return HARNESS_CATALOG.find((entry) => entry.id === wanted) ?? null;
}

/** Provider name a connected harness owns. Deterministic, so a second click is a no-op. */
export function harnessProviderName(entry: HarnessCatalogEntry): string {
  return `${entry.id}-acp`;
}

/**
 * Finds the provider the runtime config already has for a harness binary.
 *
 * The catalog knows a harness by its executable, but a provider entry also carries the
 * runtime and the arguments the harness really speaks, and the shipped config already has
 * entries for the common ones (Claude Code runs as a CLI stream, OpenCode as an ACP server
 * behind `acp`). Building a second entry from the binary alone produced a provider that
 * spawns the CLI with no arguments and times out on the ACP initialize, so a click has to
 * prefer what the machine already describes.
 */
export function resolveConfiguredHarnessProvider(
  providers: Record<string, unknown>,
  entry: HarnessCatalogEntry,
  preferredName: string,
): string | null {
  const wanted = entry.command.trim().toLowerCase();
  const candidates: Array<{ name: string; placeholderOnly: boolean }> = [];
  for (const [name, raw] of Object.entries(providers)) {
    if (!raw || typeof raw !== "object") continue;
    const command = (raw as { command?: unknown }).command;
    if (typeof command !== "string" || command.trim().toLowerCase() !== wanted) continue;
    const models = (raw as { models?: unknown }).models;
    const modelKeys = models && typeof models === "object" ? Object.keys(models as object) : [];
    candidates.push({ name, placeholderOnly: modelKeys.length === 1 && modelKeys[0] === entry.id });
  }
  if (candidates.length === 0) return null;
  // A real provider beats a placeholder, the catalog name beats a stranger, then by name.
  candidates.sort((a, b) => {
    if (a.placeholderOnly !== b.placeholderOnly) return a.placeholderOnly ? 1 : -1;
    if ((a.name === preferredName) !== (b.name === preferredName)) return a.name === preferredName ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
  return candidates[0]?.name ?? null;
}


export function computeRecommendedConcurrency(
  cpuCount: number,
  totalRamGb: number,
): MachineProfileRecommendations {
  const safeCpus = Math.max(1, Math.floor(cpuCount || 1));
  const safeRam = Math.max(1, Math.round(totalRamGb || 4));
  const byCpu = Math.max(2, Math.min(8, Math.floor(safeCpus / 2)));
  const byRam = safeRam < 8 ? 2 : safeRam < 16 ? 3 : safeRam < 32 ? 4 : 6;
  const maxConcurrentPeers = Math.max(2, Math.min(8, Math.min(byCpu, byRam)));
  const maxSubagentsPerPeer = safeRam >= 16 && safeCpus >= 8 ? 3 : 2;
  const tier =
    safeRam >= 32 && safeCpus >= 12 ? "workstation" : safeRam >= 12 && safeCpus >= 4 ? "standard" : "compact";
  const rationale = `${maxConcurrentPeers} parallel peers from ${safeCpus} CPUs and ${safeRam} GB RAM (${tier} tier); ${maxSubagentsPerPeer} subagent(s) per peer.`;
  return { maxConcurrentPeers, maxSubagentsPerPeer, tier, rationale };
}

function writeFileAtomically(targetPath: string, content: string): void {
  // A cache: the caller keeps the in-memory profile and nothing reports this path as
  // the truth, so a transient lock may be retried in the background.
  writeFileAtomicVerified(targetPath, content, { lockPolicy: "defer" });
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
      // Contract-validated on read: a profile written by an older build (missing
      // `recommendations.rationale`, or carrying a retired field name) is rejected
      // and re-probed instead of being handed to the UI half-populated.
      const cached = MachineProfileSchema.safeParse(JSON.parse(readFileSync(profilePath, "utf8")));
      if (cached.success) {
        return normalizeProfile(cached.data, opts.rootDir);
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

  // Parsed, not cast: the persisted file and the API response are the same
  // contract-checked object, so a field rename fails here instead of in the UI.
  const profile = MachineProfileSchema.parse({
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
  } satisfies MachineProfile);

  try {
    writeFileAtomically(profilePath, `${JSON.stringify(profile, null, 2)}\n`);
  } catch {
    // non-fatal if filesystem is read-only
  }

  return profile;
}
