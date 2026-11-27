export type SandboxTier =
  | "tier0_hardened"
  | "wsl_docker"
  | "android_avd"
  | "mxc_future"
  | "remote_microvm_future";

export type SandboxNetworkMode = "none" | "egress_proxy";

export interface SandboxCapabilities {
  tier: SandboxTier;
  available: boolean;
  reason?: string;
  supportsNetworkIsolation: boolean;
  supportsFilesystemIsolation: boolean;
  supportsProcessTreeKill: boolean;
  supportedNetworkModes: readonly SandboxNetworkMode[];
  details?: Record<string, unknown>;
}

export interface SandboxExecRequest {
  command: string;
  args?: string[];
  cwd: string;
  env?: Record<string, string>;
  timeoutMs?: number;
  networkMode?: SandboxNetworkMode;
  allowlistDomains?: string[];
  credentialToken?: string;
  worktreeRoot?: string;
  egressProxyUrl?: string;
  stdin?: string;
  maxOutputChars?: number;
  label?: string;
}

export interface SandboxExecResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  durationMs: number;
  tier: SandboxTier;
}

export interface SandboxProvider {
  readonly tier: SandboxTier;
  readonly name: string;
  probe(): Promise<SandboxCapabilities>;
  exec(req: SandboxExecRequest): Promise<SandboxExecResult>;
}
