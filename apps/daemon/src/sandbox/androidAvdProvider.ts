import { existsSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { buildScrubbedSandboxEnv, resolveWorktreeBoundedCwd, spawnResolvedCommand } from "./tier0Hardened";
import type { SandboxCapabilities, SandboxExecRequest, SandboxExecResult, SandboxProvider } from "./types";

const DEFAULT_PROBE_TIMEOUT_MS = 2_000;
const DEFAULT_EXEC_TIMEOUT_MS = 60_000;

export interface AndroidAvdProviderOptions {
  deviceSerial?: string;
  allowPhysicalDevices?: boolean;
  worktreeRoot?: string;
  probeTimeoutMs?: number;
  defaultTimeoutMs?: number;
}

interface AndroidDeviceRecord {
  serial: string;
  state: string;
  isEmulator: boolean;
}

interface AndroidProbeState {
  agentDeviceBin: string | null;
  adbBin: string | null;
  devices: AndroidDeviceRecord[];
  onlineEmulators: string[];
  selectedSerial: string | null;
  available: boolean;
  reason?: string;
}

function resolveAgentDeviceBinary(): string | null {
  const exe = process.platform === "win32" ? "agent-device.exe" : "agent-device";
  const cmdShim = process.platform === "win32" ? "agent-device.cmd" : "agent-device";
  const candidates = [
    resolve(import.meta.dir, "../../../node_modules/.bin", exe),
    resolve(import.meta.dir, "../../../node_modules/.bin", cmdShim),
    resolve(import.meta.dir, "../../../../node_modules/.bin", exe),
    resolve(import.meta.dir, "../../../../node_modules/.bin", cmdShim),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return Bun.which("agent-device");
}

function resolveAdbBinary(): string | null {
  const fromPath = Bun.which("adb");
  if (fromPath) return fromPath;
  const adbExe = process.platform === "win32" ? "adb.exe" : "adb";
  for (const sdkVar of [process.env.ANDROID_HOME, process.env.ANDROID_SDK_ROOT]) {
    if (!sdkVar) continue;
    const candidate = join(sdkVar, "platform-tools", adbExe);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

export function parseAdbDevicesOutput(stdout: string): AndroidDeviceRecord[] {
  const out: AndroidDeviceRecord[] = [];
  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("List of devices") || line.startsWith("*")) continue;
    const parts = line.split(/\s+/);
    const serial = parts[0];
    const state = parts[1];
    if (!serial || !state) continue;
    out.push({
      serial,
      state,
      isEmulator: serial.startsWith("emulator-"),
    });
  }
  return out;
}

function quotePosixShellArg(arg: string): string {
  if (/^[A-Za-z0-9_./:=+-]+$/.test(arg)) return arg;
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

/**
 * Android AVD SandboxProvider wrapping `agent-device` and `adb`.
 */
export class AndroidAvdSandboxProvider implements SandboxProvider {
  public readonly tier = "android_avd" as const;
  public readonly name = "Android AVD Emulator Sandbox";

  constructor(private readonly options?: AndroidAvdProviderOptions) {}

  private async inspectEnvironment(): Promise<AndroidProbeState> {
    const probeTimeoutMs = this.options?.probeTimeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS;
    const agentDeviceBin = resolveAgentDeviceBinary();
    const adbBin = resolveAdbBinary();

    if (!agentDeviceBin && !adbBin) {
      return {
        agentDeviceBin: null,
        adbBin: null,
        devices: [],
        onlineEmulators: [],
        selectedSerial: null,
        available: false,
        reason: "agent_device_and_adb_not_found",
      };
    }

    let devices: AndroidDeviceRecord[] = [];
    if (adbBin) {
      try {
        const res = await spawnResolvedCommand({
          command: adbBin,
          args: ["devices"],
          cwd: process.cwd(),
          env: buildScrubbedSandboxEnv(undefined, { extraSafeKeys: ["ANDROID_HOME", "ANDROID_SDK_ROOT"] }),
          timeoutMs: probeTimeoutMs,
          label: "probe:adb-devices",
        });
        if (!res.timedOut && res.exitCode === 0) {
          devices = parseAdbDevicesOutput(res.stdout);
        }
      } catch {
        devices = [];
      }
    }

    const onlineDevices = devices.filter((d) => d.state === "device");
    const onlineEmulators = onlineDevices.filter((d) => d.isEmulator).map((d) => d.serial);
    const eligibleSerials = this.options?.allowPhysicalDevices
      ? onlineDevices.map((d) => d.serial)
      : onlineEmulators;

    const preferredSerial = this.options?.deviceSerial;
    const selectedSerial = preferredSerial
      ? (eligibleSerials.find((s) => s === preferredSerial) ?? null)
      : (eligibleSerials[0] ?? null);

    if (!selectedSerial) {
      const reason = !adbBin
        ? "adb_not_found_for_avd_check"
        : onlineDevices.length > 0 && !this.options?.allowPhysicalDevices
          ? "no_online_android_emulator"
          : "no_connected_android_avd";
      return {
        agentDeviceBin,
        adbBin,
        devices,
        onlineEmulators,
        selectedSerial: null,
        available: false,
        reason,
      };
    }

    return {
      agentDeviceBin,
      adbBin,
      devices,
      onlineEmulators,
      selectedSerial,
      available: true,
    };
  }

  public async probe(): Promise<SandboxCapabilities> {
    try {
      const state = await this.inspectEnvironment();
      return {
        tier: this.tier,
        available: state.available,
        reason: state.reason,
        supportsNetworkIsolation: false,
        supportsFilesystemIsolation: true,
        supportsProcessTreeKill: true,
        supportedNetworkModes: ["none", "egress_proxy"],
        details: {
          agentDeviceFound: Boolean(state.agentDeviceBin),
          adbFound: Boolean(state.adbBin),
          onlineEmulators: state.onlineEmulators,
          selectedSerial: state.selectedSerial,
          totalDevices: state.devices.length,
        },
      };
    } catch (err) {
      return {
        tier: this.tier,
        available: false,
        reason: err instanceof Error ? err.message : "android_avd_probe_failed",
        supportsNetworkIsolation: false,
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

    const state = await this.inspectEnvironment();
    if (!state.available || !state.selectedSerial) {
      return {
        exitCode: -1,
        stdout: "",
        stderr: `android_avd_unavailable: ${state.reason ?? "no_connected_emulator"}`,
        timedOut: false,
        durationMs: Date.now() - startedAt,
        tier: this.tier,
      };
    }

    const env = buildScrubbedSandboxEnv(req.env, {
      networkMode: req.networkMode ?? "none",
      egressProxyUrl: req.egressProxyUrl,
      credentialToken: req.credentialToken,
      extraSafeKeys: ["ANDROID_HOME", "ANDROID_SDK_ROOT"],
    });
    env.ANDROID_SERIAL = state.selectedSerial;

    const isAgentDeviceCmd =
      req.command === "agent-device" || basename(req.command).toLowerCase().startsWith("agent-device");

    let hostCommand: string;
    let hostArgs: string[];

    if (isAgentDeviceCmd && state.agentDeviceBin) {
      hostCommand = state.agentDeviceBin;
      hostArgs = req.args ?? [];
    } else if (state.adbBin) {
      hostCommand = state.adbBin;
      const shellCmd = [req.command, ...(req.args ?? [])].map(quotePosixShellArg).join(" ");
      hostArgs = ["-s", state.selectedSerial, "shell", shellCmd];
    } else {
      return {
        exitCode: -1,
        stdout: "",
        stderr: "android_avd_unavailable: adb_binary_missing",
        timedOut: false,
        durationMs: Date.now() - startedAt,
        tier: this.tier,
      };
    }

    const result = await spawnResolvedCommand({
      command: hostCommand,
      args: hostArgs,
      cwd: boundedCwd,
      env,
      timeoutMs: req.timeoutMs ?? this.options?.defaultTimeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS,
      stdin: req.stdin,
      maxOutputChars: req.maxOutputChars,
      label: req.label ?? `android-avd:${basename(req.command)}`,
    });

    return {
      ...result,
      tier: this.tier,
    };
  }
}
