import { AndroidAvdSandboxProvider, parseAdbDevicesOutput } from "./androidAvdProvider";
import { CredentialBroker } from "./credentialBroker";
import { LoopbackEgressProxy, checkSsrfBlockedHost } from "./egressProxy";
import {
  Tier0HardenedSandboxProvider,
  buildScrubbedSandboxEnv,
  isForbiddenSandboxEnvKey,
  resolveWorktreeBoundedCwd,
  spawnResolvedCommand,
} from "./tier0Hardened";
import type { SandboxCapabilities, SandboxExecRequest, SandboxExecResult, SandboxProvider, SandboxTier } from "./types";
import { WslDockerSandboxProvider, toWslMountPath } from "./wslDockerProvider";

export {
  AndroidAvdSandboxProvider,
  CredentialBroker,
  LoopbackEgressProxy,
  Tier0HardenedSandboxProvider,
  WslDockerSandboxProvider,
  buildScrubbedSandboxEnv,
  checkSsrfBlockedHost,
  isForbiddenSandboxEnvKey,
  parseAdbDevicesOutput,
  resolveWorktreeBoundedCwd,
  spawnResolvedCommand,
  toWslMountPath,
};

export type {
  BrokerAuditEntry,
  BrokerTokenClaims,
  CredentialBrokerOptions,
  CredentialGrantConfig,
  ExchangeGrantResult,
  IssueBrokerTokenRequest,
  IssuedBrokerToken,
  VerifyTokenResult,
} from "./credentialBroker";
export type {
  EgressAuditEntry,
  EgressProxyOptions,
  EgressTargetDecision,
} from "./egressProxy";
export type {
  SpawnResolvedOptions,
  SpawnResolvedOutput,
  Tier0HardenedOptions,
} from "./tier0Hardened";
export type {
  SandboxCapabilities,
  SandboxExecRequest,
  SandboxExecResult,
  SandboxNetworkMode,
  SandboxProvider,
  SandboxTier,
} from "./types";
export type { WslDockerProviderOptions } from "./wslDockerProvider";
export type { AndroidAvdProviderOptions } from "./androidAvdProvider";

function parseNodeMajorVersion(version = process.versions.node): number {
  const majorRaw = version.split(".")[0];
  const parsed = majorRaw ? Number.parseInt(majorRaw, 10) : 0;
  return Number.isFinite(parsed) ? parsed : 0;
}

/**
 * Contract stub for Microsoft MXC (requires Node >= 24 runtime support).
 */
export class MxcFutureSandboxProvider implements SandboxProvider {
  public readonly tier = "mxc_future" as const;
  public readonly name = "Microsoft MXC Sandbox (Future Contract)";

  public async probe(): Promise<SandboxCapabilities> {
    const nodeVersion = process.versions.node ?? "0.0.0";
    const nodeMajor = parseNodeMajorVersion(nodeVersion);
    const meetsNodeRequirement = nodeMajor >= 24;
    return {
      tier: this.tier,
      available: false,
      reason: meetsNodeRequirement
        ? "mxc_runtime_not_implemented"
        : `mxc_requires_node_gte_24 (detected Node ${nodeVersion})`,
      supportsNetworkIsolation: true,
      supportsFilesystemIsolation: true,
      supportsProcessTreeKill: true,
      supportedNetworkModes: ["none", "egress_proxy"],
      details: {
        requiredNodeMajor: 24,
        detectedNodeVersion: nodeVersion,
        meetsNodeRequirement,
        contractStatus: "future_stub",
      },
    };
  }

  public async exec(_req: SandboxExecRequest): Promise<SandboxExecResult> {
    return {
      exitCode: -1,
      stdout: "",
      stderr: "mxc_future_not_implemented: Microsoft MXC sandbox requires Node >= 24 and MXC runtime integration",
      timedOut: false,
      durationMs: 0,
      tier: this.tier,
    };
  }
}

/**
 * Contract stub for remote MicroVM backends (Firecracker / KVM / Apple Lume).
 */
export class RemoteMicrovmFutureSandboxProvider implements SandboxProvider {
  public readonly tier = "remote_microvm_future" as const;
  public readonly name = "Remote MicroVM Sandbox (Firecracker / KVM / Lume Future Contract)";

  public async probe(): Promise<SandboxCapabilities> {
    const kvmSupportedHost = process.platform === "linux";
    const lumeSupportedHost = process.platform === "darwin";
    return {
      tier: this.tier,
      available: false,
      reason: "remote_microvm_not_implemented (Firecracker/KVM/Lume stub)",
      supportsNetworkIsolation: true,
      supportsFilesystemIsolation: true,
      supportsProcessTreeKill: true,
      supportedNetworkModes: ["none", "egress_proxy"],
      details: {
        platform: process.platform,
        backends: ["firecracker", "kvm", "lume"],
        kvmSupportedHost,
        lumeSupportedHost,
        contractStatus: "future_stub",
      },
    };
  }

  public async exec(_req: SandboxExecRequest): Promise<SandboxExecResult> {
    return {
      exitCode: -1,
      stdout: "",
      stderr: "remote_microvm_future_not_implemented: Firecracker/KVM/Lume remote MicroVM backend is a contract stub",
      timedOut: false,
      durationMs: 0,
      tier: this.tier,
    };
  }
}

export interface SandboxRegistryOptions {
  providers?: SandboxProvider[];
  worktreeRoot?: string;
  egressProxyUrl?: string;
}

/**
 * Registry of all Wave 5 sandbox execution providers (`tier0_hardened`, `wsl_docker`,
 * `android_avd`, `mxc_future`, `remote_microvm_future`).
 */
export class SandboxRegistry {
  private readonly providers = new Map<SandboxTier, SandboxProvider>();

  constructor(options?: SandboxRegistryOptions) {
    const defaults: SandboxProvider[] = [
      new Tier0HardenedSandboxProvider({
        worktreeRoot: options?.worktreeRoot,
        egressProxyUrl: options?.egressProxyUrl,
      }),
      new WslDockerSandboxProvider({
        worktreeRoot: options?.worktreeRoot,
        egressProxyUrl: options?.egressProxyUrl,
      }),
      new AndroidAvdSandboxProvider({
        worktreeRoot: options?.worktreeRoot,
      }),
      new MxcFutureSandboxProvider(),
      new RemoteMicrovmFutureSandboxProvider(),
    ];

    for (const provider of defaults) {
      this.providers.set(provider.tier, provider);
    }
    for (const custom of options?.providers ?? []) {
      this.providers.set(custom.tier, custom);
    }
  }

  public register(provider: SandboxProvider): void {
    this.providers.set(provider.tier, provider);
  }

  public getProvider(tier: SandboxTier): SandboxProvider | undefined {
    return this.providers.get(tier);
  }

  public listTiers(): SandboxTier[] {
    return [...this.providers.keys()];
  }

  public listProviders(): SandboxProvider[] {
    return [...this.providers.values()];
  }

  public async probeAll(): Promise<Record<SandboxTier, SandboxCapabilities>> {
    const entries = await Promise.all(
      [...this.providers.entries()].map(async ([tier, provider]) => {
        try {
          const cap = await provider.probe();
          return [tier, cap] as const;
        } catch (err) {
          const fallback: SandboxCapabilities = {
            tier,
            available: false,
            reason: err instanceof Error ? err.message : "probe_error",
            supportsNetworkIsolation: false,
            supportsFilesystemIsolation: false,
            supportsProcessTreeKill: false,
            supportedNetworkModes: ["none"],
          };
          return [tier, fallback] as const;
        }
      }),
    );

    const out: Partial<Record<SandboxTier, SandboxCapabilities>> = {};
    for (const [tier, cap] of entries) {
      out[tier] = cap;
    }
    return out as Record<SandboxTier, SandboxCapabilities>;
  }
}
