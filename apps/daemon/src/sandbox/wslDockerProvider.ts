import { basename, resolve } from "node:path";
import { buildScrubbedSandboxEnv, resolveWorktreeBoundedCwd, spawnResolvedCommand } from "./tier0Hardened";
import type { SandboxCapabilities, SandboxExecRequest, SandboxExecResult, SandboxProvider } from "./types";

const DEFAULT_PROBE_TIMEOUT_MS = 2_000;
const DEFAULT_EXEC_TIMEOUT_MS = 120_000;
const DEFAULT_CONTAINER_IMAGE = "alpine:3.20";

export interface WslDockerProviderOptions {
  image?: string;
  worktreeRoot?: string;
  egressProxyUrl?: string;
  probeTimeoutMs?: number;
  defaultTimeoutMs?: number;
  pidsLimit?: number;
  memoryLimit?: string;
  cpusLimit?: string;
}

type DockerBackendKind = "docker" | "wsl_docker";

interface DockerDetection {
  available: boolean;
  backend?: DockerBackendKind;
  dockerVersion?: string;
  wslAvailable: boolean;
  reason?: string;
}

/**
 * Convert a Windows drive path (`C:\foo\bar`) to a WSL mount path (`/mnt/c/foo/bar`).
 */
export function toWslMountPath(hostPath: string): string {
  const abs = resolve(hostPath);
  const match = /^([A-Za-z]):[\\/](.*)$/.exec(abs);
  if (!match?.[1]) {
    return abs.replace(/\\/g, "/");
  }
  const drive = match[1].toLowerCase();
  const rest = (match[2] ?? "").replace(/\\/g, "/");
  return rest ? `/mnt/${drive}/${rest}` : `/mnt/${drive}`;
}

/**
 * Local WSL2 / Docker container sandbox provider.
 * Defaults to `--network=none` and mounts the target workspace read-write at `/workspace`.
 */
export class WslDockerSandboxProvider implements SandboxProvider {
  public readonly tier = "wsl_docker" as const;
  public readonly name = "WSL2 / Docker Container Sandbox";

  constructor(private readonly options?: WslDockerProviderOptions) {}

  private async detectBackend(): Promise<DockerDetection> {
    const probeTimeoutMs = this.options?.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
    const probeEnv = buildScrubbedSandboxEnv();
    const dockerBin = Bun.which("docker");
    const wslBin = process.platform === "win32" ? Bun.which("wsl") : null;
    const wslAvailable = Boolean(wslBin);

    if (dockerBin) {
      try {
        const res = await spawnResolvedCommand({
          command: dockerBin,
          args: ["version", "--format", "{{.Server.Version}}"],
          cwd: process.cwd(),
          env: probeEnv,
          timeoutMs: probeTimeoutMs,
          label: "probe:docker",
        });
        if (!res.timedOut && res.exitCode === 0) {
          return {
            available: true,
            backend: "docker",
            dockerVersion: res.stdout.trim() || undefined,
            wslAvailable,
          };
        }
      } catch {
        // Fall through to WSL probe on Windows.
      }
    }

    if (wslBin) {
      try {
        const res = await spawnResolvedCommand({
          command: wslBin,
          args: ["-e", "sh", "-c", "command -v docker >/dev/null 2>&1 && docker version --format '{{.Server.Version}}'"],
          cwd: process.cwd(),
          env: probeEnv,
          timeoutMs: probeTimeoutMs,
          label: "probe:wsl-docker",
        });
        if (!res.timedOut && res.exitCode === 0) {
          return {
            available: true,
            backend: "wsl_docker",
            dockerVersion: res.stdout.trim() || undefined,
            wslAvailable: true,
          };
        }
      } catch {
        // Non-throwing probe.
      }
    }

    const reason = dockerBin
      ? "docker_daemon_unavailable"
      : wslAvailable
        ? "docker_not_found_in_host_or_wsl"
        : "docker_and_wsl_not_found";

    return {
      available: false,
      wslAvailable,
      reason,
    };
  }

  public async probe(): Promise<SandboxCapabilities> {
    try {
      const detection = await this.detectBackend();
      return {
        tier: this.tier,
        available: detection.available,
        reason: detection.reason,
        supportsNetworkIsolation: true,
        supportsFilesystemIsolation: true,
        supportsProcessTreeKill: true,
        supportedNetworkModes: ["none", "egress_proxy"],
        details: {
          backend: detection.backend ?? null,
          dockerVersion: detection.dockerVersion ?? null,
          wslAvailable: detection.wslAvailable,
          defaultImage: this.options?.image ?? DEFAULT_CONTAINER_IMAGE,
        },
      };
    } catch (err) {
      return {
        tier: this.tier,
        available: false,
        reason: err instanceof Error ? err.message : "wsl_docker_probe_failed",
        supportsNetworkIsolation: true,
        supportsFilesystemIsolation: true,
        supportsProcessTreeKill: true,
        supportedNetworkModes: ["none", "egress_proxy"],
      };
    }
  }

  public async exec(req: SandboxExecRequest): Promise<SandboxExecResult> {
    const startedAt = Date.now();
    const worktreeRoot = req.worktreeRoot ?? this.options?.worktreeRoot;
    const boundedCwd = resolveWorktreeBoundedCwd(req.cwd, worktreeRoot);

    const detection = await this.detectBackend();
    if (!detection.available || !detection.backend) {
      return {
        exitCode: -1,
        stdout: "",
        stderr: `wsl_docker_unavailable: ${detection.reason ?? "docker_not_available"}`,
        timedOut: false,
        durationMs: Date.now() - startedAt,
        tier: this.tier,
      };
    }

    const networkMode = req.networkMode ?? "none";
    const proxyUrl = req.egressProxyUrl ?? this.options?.egressProxyUrl;
    const containerEnv = buildScrubbedSandboxEnv(req.env, {
      networkMode,
      egressProxyUrl: proxyUrl,
      credentialToken: req.credentialToken,
    });

    const mountSource = detection.backend === "wsl_docker" ? toWslMountPath(boundedCwd) : resolve(boundedCwd);
    const image = this.options?.image ?? DEFAULT_CONTAINER_IMAGE;

    const dockerArgs: string[] = [
      "run",
      "--rm",
      "--init",
      "--cap-drop=ALL",
      "--security-opt=no-new-privileges:true",
      `--pids-limit=${this.options?.pidsLimit ?? 256}`,
    ];

    if (this.options?.memoryLimit) {
      dockerArgs.push(`--memory=${this.options.memoryLimit}`);
    }
    if (this.options?.cpusLimit) {
      dockerArgs.push(`--cpus=${this.options.cpusLimit}`);
    }

    if (networkMode === "egress_proxy" && proxyUrl) {
      dockerArgs.push("--add-host=host.docker.internal:host-gateway");
    } else {
      dockerArgs.push("--network=none");
    }

    dockerArgs.push("-v", `${mountSource}:/workspace:rw`, "-w", "/workspace");

    // Pass only non-host-specific scrubbed environment variables into the container.
    const hostSpecificKeys = new Set([
      "PATH",
      "PATHEXT",
      "SYSTEMROOT",
      "WINDIR",
      "COMSPEC",
      "USERPROFILE",
      "HOMEDRIVE",
      "HOMEPATH",
      "APPDATA",
      "LOCALAPPDATA",
      "PROGRAMFILES",
      "PROGRAMFILES(X86)",
      "PROGRAMDATA",
      "OS",
    ]);
    for (const [k, v] of Object.entries(containerEnv)) {
      if (hostSpecificKeys.has(k.toUpperCase())) continue;
      if (k.includes("=") || k.includes("\0") || v.includes("\0")) continue;
      if (networkMode === "egress_proxy" && (k.toUpperCase() === "HTTP_PROXY" || k.toUpperCase() === "HTTPS_PROXY")) {
        const containerProxy = v.replace(/127\.0\.0\.1|localhost/gi, "host.docker.internal");
        dockerArgs.push("-e", `${k}=${containerProxy}`);
      } else {
        dockerArgs.push("-e", `${k}=${v}`);
      }
    }

    dockerArgs.push(image, req.command, ...(req.args ?? []));

    const hostCommand = detection.backend === "wsl_docker" ? "wsl" : "docker";
    const hostArgs = detection.backend === "wsl_docker" ? ["-e", "docker", ...dockerArgs] : dockerArgs;

    const result = await spawnResolvedCommand({
      command: hostCommand,
      args: hostArgs,
      cwd: boundedCwd,
      env: buildScrubbedSandboxEnv(),
      timeoutMs: req.timeoutMs ?? this.options?.defaultTimeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS,
      stdin: req.stdin,
      maxOutputChars: req.maxOutputChars,
      label: req.label ?? `wsl-docker:${basename(req.command)}`,
    });

    return {
      ...result,
      tier: this.tier,
    };
  }
}
