import { existsSync } from "node:fs";
import { resolve } from "node:path";
import type { SecretScrubber } from "../config";

export type DesktopActionKind = "snapshot" | "list_windows" | "click" | "type" | "press" | "focus_window";

export interface DesktopActionInput {
  action: DesktopActionKind;
  ref?: string;
  text?: string;
  key?: string;
  windowTitle?: string;
  targetApp?: string;
}

export interface DesktopAccessibilityNode {
  id: string;
  role: string;
  name: string;
  ref?: string;
  bounds?: { x: number; y: number; width: number; height: number };
  focused?: boolean;
  children?: DesktopAccessibilityNode[];
}

export interface DesktopAuditEntry {
  id: string;
  at: number;
  action: string;
  ok: boolean;
  detail: string;
}

export interface DesktopConsentState {
  enabled: boolean;
  updatedAt: number | null;
  reason: string | null;
}

export interface DesktopStatusReport {
  consent: DesktopConsentState;
  platform: NodeJS.Platform;
  accessibilityBackend: "macos_axuielement" | "windows_uia" | "linux_atspi" | "unknown";
  agentDesktop: {
    installed: boolean;
    binaryPath: string | null;
    installHint: string;
  };
  isolation: {
    vmRequired: false;
    mode: "headless_accessibility_process_isolation";
    notes: string;
  };
  tauriShell: {
    scaffoldPresent: boolean;
    cratePath: string;
    daemonBoundary: string;
  };
  auditLog: DesktopAuditEntry[];
}

export interface DesktopSnapshotResult {
  capturedAt: number;
  mode: "live_accessibility" | "session_unavailable" | "simulated_unavailable";
  platform: NodeJS.Platform;
  fpsBudget: number;
  tree: DesktopAccessibilityNode;
  surveillanceFrameDataUrl: string;
  note: string;
}

export interface DesktopActionResult {
  ok: boolean;
  action: DesktopActionKind;
  executedAt: number;
  output: string;
  data?: unknown;
}

export interface DesktopRunnerResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
}

export type DesktopCommandRunner = (
  binaryPath: string,
  args: string[],
  env: Record<string, string>,
  timeoutMs: number,
) => Promise<DesktopRunnerResult>;

export interface AgentDesktopAdapterOptions {
  scrubber: SecretScrubber;
  repoRoot?: string;
  platform?: NodeJS.Platform;
  binaryResolver?: () => string | null;
  commandRunner?: DesktopCommandRunner;
  timeoutMs?: number;
}

const ALLOWED_ACTIONS = new Set<DesktopActionKind>([
  "snapshot",
  "list_windows",
  "click",
  "type",
  "press",
  "focus_window",
]);
const REF_RE = /^@[A-Za-z0-9_-]{1,32}:e\d{1,6}$/;
const KEY_RE = /^[A-Za-z0-9][A-Za-z0-9_+.-]{0,31}$/;
const TARGET_APP_RE = /^[A-Za-z0-9][A-Za-z0-9 ._()-]{0,127}$/;
const MAX_TEXT_LEN = 1000;
const MAX_WINDOW_TITLE_LEN = 256;
const MAX_OUTPUT_BYTES = 256 * 1024;
const MAX_AUDIT_ENTRIES = 50;
const DEFAULT_TIMEOUT_MS = 8_000;

const SAFE_ENV_KEYS = [
  "PATH",
  "Path",
  "PATHEXT",
  "SYSTEMROOT",
  "SystemRoot",
  "WINDIR",
  "COMSPEC",
  "HOME",
  "USERPROFILE",
  "TMPDIR",
  "TEMP",
  "TMP",
  "DISPLAY",
  "WAYLAND_DISPLAY",
  "XDG_RUNTIME_DIR",
  "LANG",
  "LC_ALL",
];

function buildMinimalDesktopEnv(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of SAFE_ENV_KEYS) {
    const val = process.env[key];
    if (typeof val === "string" && val.length > 0) {
      out[key] = val;
    }
  }
  out.BOT_FACTORY_DESKTOP_HEADLESS = "1";
  return out;
}

function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function detectAccessibilityBackend(platform: NodeJS.Platform): DesktopStatusReport["accessibilityBackend"] {
  if (platform === "darwin") return "macos_axuielement";
  if (platform === "win32") return "windows_uia";
  if (platform === "linux") return "linux_atspi";
  return "unknown";
}

function isolationNotesForPlatform(platform: NodeJS.Platform): string {
  if (platform === "darwin") {
    return "macOS AXUIElement accessibility tree via agent-desktop (headless semantic @ref delivery, never --headed) without hypervisor VMs; requires macOS Accessibility permission in System Settings.";
  }
  if (platform === "win32") {
    return "Windows UI Automation (UIA) via agent-desktop (headless semantic @ref delivery, never --headed) without heavy VM overhead; interactive desktop session permissions apply for elevated or locked sessions.";
  }
  return "Headless OS accessibility bridge via agent-desktop with local process isolation and no hypervisor VM overhead.";
}

async function defaultCommandRunner(
  binaryPath: string,
  args: string[],
  env: Record<string, string>,
  timeoutMs: number,
): Promise<DesktopRunnerResult> {
  const proc = Bun.spawn([binaryPath, ...args], {
    env,
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      proc.kill();
    } catch {
      // ignore kill error
    }
  }, timeoutMs);

  try {
    const [stdoutBuf, stderrBuf, exitCode] = await Promise.all([
      new Response(proc.stdout).arrayBuffer(),
      new Response(proc.stderr).arrayBuffer(),
      proc.exited,
    ]);
    const stdout = Buffer.from(stdoutBuf).subarray(0, MAX_OUTPUT_BYTES).toString("utf8");
    const stderr = Buffer.from(stderrBuf).subarray(0, MAX_OUTPUT_BYTES).toString("utf8");
    return { exitCode, stdout, stderr, timedOut };
  } finally {
    clearTimeout(timer);
  }
}

export function validateDesktopAction(raw: unknown): DesktopActionInput {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("desktop_action_invalid");
  }
  const obj = raw as Record<string, unknown>;
  const action = obj.action;
  if (typeof action !== "string" || !ALLOWED_ACTIONS.has(action as DesktopActionKind)) {
    throw new Error("desktop_action_invalid");
  }

  let targetApp: string | undefined;
  if (obj.targetApp !== undefined) {
    if (typeof obj.targetApp !== "string" || !TARGET_APP_RE.test(obj.targetApp.trim())) {
      throw new Error("desktop_target_app_invalid");
    }
    targetApp = obj.targetApp.trim();
  }

  if (action === "click") {
    const ref = obj.ref;
    if (typeof ref !== "string" || !REF_RE.test(ref.trim())) {
      throw new Error("desktop_ref_invalid");
    }
    return { action, ref: ref.trim(), targetApp };
  }

  if (action === "type") {
    const ref = obj.ref;
    if (typeof ref !== "string" || !REF_RE.test(ref.trim())) {
      throw new Error("desktop_ref_invalid");
    }
    const text = obj.text;
    if (typeof text !== "string" || text.length === 0 || text.length > MAX_TEXT_LEN || text.includes("\0")) {
      throw new Error("desktop_text_invalid");
    }
    return { action, ref: ref.trim(), text, targetApp };
  }

  if (action === "press") {
    const key = obj.key;
    if (typeof key !== "string" || !KEY_RE.test(key.trim())) {
      throw new Error("desktop_key_invalid");
    }
    return { action, key: key.trim(), targetApp };
  }

  if (action === "focus_window") {
    const windowTitle = obj.windowTitle;
    if (
      typeof windowTitle !== "string" ||
      windowTitle.trim().length === 0 ||
      windowTitle.length > MAX_WINDOW_TITLE_LEN ||
      /[\0\r\n]/.test(windowTitle)
    ) {
      throw new Error("desktop_window_title_invalid");
    }
    return { action, windowTitle: windowTitle.trim(), targetApp };
  }

  if (action === "list_windows") {
    return { action: "list_windows", targetApp };
  }

  return { action: "snapshot", targetApp };
}

interface AgentDesktopEnvelope {
  version?: string;
  ok?: boolean;
  command?: string;
  data?: unknown;
  error?: {
    code?: string;
    message?: string;
    suggestion?: string;
  };
}

function parseEnvelope(rawStdout: string): AgentDesktopEnvelope | null {
  const trimmed = rawStdout.trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      return parsed as AgentDesktopEnvelope;
    }
  } catch {
    // ignore parse error
  }
  return null;
}

function normalizeTreeFromData(data: unknown): DesktopAccessibilityNode {
  if (data && typeof data === "object" && !Array.isArray(data)) {
    const obj = data as Record<string, unknown>;
    const rawTree =
      obj.tree && typeof obj.tree === "object" && !Array.isArray(obj.tree)
        ? (obj.tree as Record<string, unknown>)
        : obj;
    const rawChildren = Array.isArray(rawTree.children)
      ? rawTree.children
      : Array.isArray(obj.elements)
        ? obj.elements
        : Array.isArray(obj.nodes)
          ? obj.nodes
          : [];
    const safeChildren: DesktopAccessibilityNode[] = rawChildren.slice(0, 64).map((item, idx) => {
      const child = item && typeof item === "object" ? (item as Record<string, unknown>) : {};
      const ref = typeof child.ref === "string" ? child.ref : undefined;
      return {
        id: typeof child.id === "string" ? child.id : ref ?? `node-${idx}`,
        role: typeof child.role === "string" ? child.role : "Element",
        name:
          typeof child.name === "string"
            ? child.name
            : typeof child.title === "string"
              ? child.title
              : typeof child.value === "string"
                ? child.value
                : "",
        ref,
        focused: typeof child.focused === "boolean" ? child.focused : undefined,
      };
    });
    return {
      id: typeof rawTree.id === "string" ? rawTree.id : typeof rawTree.ref === "string" ? rawTree.ref : "desktop-root",
      role: typeof rawTree.role === "string" ? rawTree.role : "Desktop",
      name:
        typeof rawTree.name === "string"
          ? rawTree.name
          : typeof rawTree.title === "string"
            ? rawTree.title
            : "Live Accessibility Tree",
      ref: typeof rawTree.ref === "string" ? rawTree.ref : undefined,
      focused: typeof rawTree.focused === "boolean" ? rawTree.focused : undefined,
      children: safeChildren,
    };
  }
  return {
    id: "desktop-root",
    role: "Desktop",
    name: "Live Accessibility Tree",
    children: [],
  };
}

function buildSurveillanceFrameSvg(params: {
  mode: DesktopSnapshotResult["mode"];
  platform: NodeJS.Platform;
  backend: DesktopStatusReport["accessibilityBackend"];
  tree: DesktopAccessibilityNode;
  capturedAt: number;
}): string {
  const badgeText =
    params.mode === "live_accessibility"
      ? "LIVE UIA/AX"
      : params.mode === "session_unavailable"
        ? "SESSION ISOLATED"
        : "CLI NOT INSTALLED";
  const badgeColor =
    params.mode === "live_accessibility"
      ? "#22C55E"
      : params.mode === "session_unavailable"
        ? "#38BDF8"
        : "#F59E0B";
  const children = (params.tree.children ?? []).slice(0, 5);
  const rows = children
    .map((child, idx) => {
      const y = 104 + idx * 28;
      const refPrefix = child.ref ? `[${child.ref}] ` : "";
      const label = escapeXml(`${refPrefix}${child.role}: ${child.name}`.slice(0, 56));
      return (
        `<rect x="24" y="${y - 16}" width="432" height="22" rx="4" fill="#141926" stroke="#253047" stroke-width="1"/>` +
        `<text x="34" y="${y}" fill="#CBD5E1" font-family="ui-monospace, SFMono-Regular, monospace" font-size="11">${label}</text>`
      );
    })
    .join("");

  const title = escapeXml(params.tree.name.slice(0, 48));
  const ts = new Date(params.capturedAt).toISOString();
  const svg = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="480" height="270" viewBox="0 0 480 270">`,
    `<rect width="480" height="270" fill="#0B0D12"/>`,
    `<rect x="12" y="12" width="456" height="246" rx="10" fill="#101521" stroke="#222C40" stroke-width="1.5"/>`,
    `<text x="24" y="38" fill="#F8FAFC" font-family="system-ui, sans-serif" font-size="13" font-weight="600">Bot Factory Desktop Surveillance Tile</text>`,
    `<rect x="332" y="22" width="124" height="22" rx="11" fill="${badgeColor}" fill-opacity="0.18" stroke="${badgeColor}" stroke-width="1"/>`,
    `<text x="394" y="37" text-anchor="middle" fill="${badgeColor}" font-family="ui-monospace, monospace" font-size="10" font-weight="600">${escapeXml(badgeText)}</text>`,
    `<text x="24" y="60" fill="#94A3B8" font-family="ui-monospace, monospace" font-size="10">platform=${escapeXml(params.platform)}  backend=${escapeXml(params.backend)}  fps=1</text>`,
    `<text x="24" y="78" fill="#E2E8F0" font-family="ui-monospace, monospace" font-size="11">root: ${title}</text>`,
    rows ||
      `<text x="24" y="114" fill="#64748B" font-family="ui-monospace, monospace" font-size="11">No accessibility child nodes reported.</text>`,
    `<text x="24" y="244" fill="#64748B" font-family="ui-monospace, monospace" font-size="9">captured=${escapeXml(ts)} · headless process isolation (no VM)</text>`,
    `</svg>`,
  ].join("");

  return `data:image/svg+xml;base64,${Buffer.from(svg, "utf8").toString("base64")}`;
}

export class AgentDesktopAdapter {
  private consent: DesktopConsentState = {
    enabled: false,
    updatedAt: null,
    reason: null,
  };

  private readonly auditLog: DesktopAuditEntry[] = [];
  private readonly scrubber: SecretScrubber;
  private readonly repoRoot: string;
  private readonly platform: NodeJS.Platform;
  private readonly binaryResolver: () => string | null;
  private readonly commandRunner: DesktopCommandRunner;
  private readonly timeoutMs: number;

  constructor(options: AgentDesktopAdapterOptions) {
    this.scrubber = options.scrubber;
    this.repoRoot = options.repoRoot ?? resolve(import.meta.dir, "../../../..");
    this.platform = options.platform ?? process.platform;
    this.binaryResolver = options.binaryResolver ?? (() => Bun.which("agent-desktop") ?? null);
    this.commandRunner = options.commandRunner ?? defaultCommandRunner;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  private recordAudit(action: string, ok: boolean, detail: string): void {
    this.auditLog.unshift({
      id: crypto.randomUUID(),
      at: Date.now(),
      action,
      ok,
      detail: this.scrubber.scrub(detail).slice(0, 300),
    });
    if (this.auditLog.length > MAX_AUDIT_ENTRIES) {
      this.auditLog.length = MAX_AUDIT_ENTRIES;
    }
  }

  public setConsent(enabled: boolean, reason?: string): DesktopConsentState {
    const cleanReason =
      typeof reason === "string" && reason.trim().length > 0
        ? this.scrubber.scrub(reason.trim()).slice(0, 200)
        : enabled
          ? "operator_enabled_desktop_computer_use"
          : "operator_revoked_desktop_computer_use";
    this.consent = {
      enabled,
      updatedAt: Date.now(),
      reason: cleanReason,
    };
    this.recordAudit(enabled ? "consent.enable" : "consent.disable", true, cleanReason);
    return { ...this.consent };
  }

  public isConsentGranted(): boolean {
    return this.consent.enabled;
  }

  public getStatus(): DesktopStatusReport {
    const binaryPath = this.binaryResolver();
    const tauriCargo = resolve(this.repoRoot, "apps/desktop/src-tauri/Cargo.toml");
    const tauriConf = resolve(this.repoRoot, "apps/desktop/src-tauri/tauri.conf.json");

    return {
      consent: { ...this.consent },
      platform: this.platform,
      accessibilityBackend: detectAccessibilityBackend(this.platform),
      agentDesktop: {
        installed: Boolean(binaryPath),
        binaryPath,
        installHint:
          "Install vercel-labs/agent-desktop (e.g., npm i -g @vercel-labs/agent-desktop) to enable live OS accessibility actions.",
      },
      isolation: {
        vmRequired: false,
        mode: "headless_accessibility_process_isolation",
        notes: isolationNotesForPlatform(this.platform),
      },
      tauriShell: {
        scaffoldPresent: existsSync(tauriCargo) && existsSync(tauriConf),
        cratePath: "apps/desktop/src-tauri",
        daemonBoundary: "http://127.0.0.1 (typed JSON-RPC + WebSocket)",
      },
      auditLog: this.auditLog.slice(0, 20),
    };
  }

  private assertConsent(): void {
    if (!this.consent.enabled) {
      this.recordAudit("consent.blocked", false, "desktop_computer_use_consent_required");
      throw new Error("desktop_computer_use_consent_required");
    }
  }

  public async captureSnapshot(targetApp?: string): Promise<DesktopSnapshotResult> {
    this.assertConsent();

    if (targetApp !== undefined && !TARGET_APP_RE.test(targetApp.trim())) {
      throw new Error("desktop_target_app_invalid");
    }

    const capturedAt = Date.now();
    const backend = detectAccessibilityBackend(this.platform);
    const binaryPath = this.binaryResolver();

    if (!binaryPath) {
      const tree: DesktopAccessibilityNode = {
        id: "desktop-root",
        role: "Desktop",
        name: targetApp
          ? `Unavailable target (${targetApp.trim()})`
          : "Native Desktop Session (agent-desktop CLI not installed)",
        children: [
          {
            id: "notice-1",
            role: "Status",
            name: "Install agent-desktop to stream live accessibility trees.",
          },
          {
            id: "notice-2",
            role: "Isolation",
            name: `Backend ${backend} · no heavy VM required`,
          },
        ],
      };
      this.recordAudit("desktop.snapshot", true, "agent-desktop CLI not installed; returned diagnostic surveillance tile");
      return {
        capturedAt,
        mode: "simulated_unavailable",
        platform: this.platform,
        fpsBudget: 1,
        tree,
        surveillanceFrameDataUrl: buildSurveillanceFrameSvg({
          mode: "simulated_unavailable",
          platform: this.platform,
          backend,
          tree,
          capturedAt,
        }),
        note: "agent-desktop CLI is not installed on PATH; live OS accessibility capture is unavailable.",
      };
    }

    const args = ["snapshot", "--compact", "--skeleton", "--max-depth", "4"];
    if (targetApp && targetApp.trim().length > 0) {
      args.push(`--app=${targetApp.trim()}`);
    }

    const env = buildMinimalDesktopEnv();
    const run = await this.commandRunner(binaryPath, args, env, this.timeoutMs);
    if (run.timedOut) {
      this.recordAudit("desktop.snapshot", false, "agent_desktop_timeout");
      throw new Error("agent_desktop_timeout");
    }

    const scrubbedStdout = this.scrubber.scrub(run.stdout);
    const envelope = parseEnvelope(scrubbedStdout);

    // Handle structured agent-desktop error (e.g., Windows non-interactive desktop session / EnumWindows denied)
    if (envelope && envelope.ok === false) {
      const code = envelope.error?.code ?? "UNAVAILABLE";
      const msg = this.scrubber.scrub(envelope.error?.message ?? "Interactive desktop session unavailable");
      const tree: DesktopAccessibilityNode = {
        id: "desktop-root",
        role: "Desktop",
        name: `agent-desktop installed (${code})`,
        children: [
          { id: "diag-1", role: "Diagnostic", name: msg.slice(0, 120) },
          { id: "diag-2", role: "Backend", name: `${backend} · interactive desktop session required` },
        ],
      };
      this.recordAudit("desktop.snapshot", true, `session_unavailable: ${code}: ${msg}`);
      return {
        capturedAt,
        mode: "session_unavailable",
        platform: this.platform,
        fpsBudget: 1,
        tree,
        surveillanceFrameDataUrl: buildSurveillanceFrameSvg({
          mode: "session_unavailable",
          platform: this.platform,
          backend,
          tree,
          capturedAt,
        }),
        note: `agent-desktop responded (${code}): ${msg}`,
      };
    }

    if (run.exitCode !== 0) {
      const errDetail = this.scrubber.scrub(run.stderr || run.stdout || `exit ${run.exitCode}`).trim();
      this.recordAudit("desktop.snapshot", false, errDetail);
      throw new Error(`agent_desktop_failed: ${errDetail.slice(0, 160)}`);
    }

    const tree = envelope && envelope.ok === true
      ? normalizeTreeFromData(envelope.data)
      : normalizeTreeFromData(parseEnvelope(scrubbedStdout));

    this.recordAudit("desktop.snapshot", true, `live snapshot captured (${tree.children?.length ?? 0} top nodes)`);
    return {
      capturedAt,
      mode: "live_accessibility",
      platform: this.platform,
      fpsBudget: 1,
      tree,
      surveillanceFrameDataUrl: buildSurveillanceFrameSvg({
        mode: "live_accessibility",
        platform: this.platform,
        backend,
        tree,
        capturedAt,
      }),
      note: "Captured live OS accessibility snapshot via agent-desktop.",
    };
  }

  public async executeAction(rawInput: unknown): Promise<DesktopActionResult> {
    this.assertConsent();
    const input = validateDesktopAction(rawInput);
    const binaryPath = this.binaryResolver();
    if (!binaryPath) {
      this.recordAudit(`desktop.${input.action}`, false, "agent_desktop_not_installed");
      throw new Error("agent_desktop_not_installed");
    }

    const args: string[] = [];
    if (input.action === "snapshot") {
      args.push("snapshot", "--compact", "--skeleton", "--max-depth", "4");
      if (input.targetApp) args.push(`--app=${input.targetApp}`);
    } else if (input.action === "list_windows") {
      args.push("list-windows");
      if (input.targetApp) args.push(`--app=${input.targetApp}`);
    } else if (input.action === "click") {
      args.push("click", "--", input.ref ?? "");
    } else if (input.action === "type") {
      args.push("type", "--", input.ref ?? "", input.text ?? "");
    } else if (input.action === "press") {
      args.push("press");
      if (input.targetApp) args.push(`--app=${input.targetApp}`);
      args.push("--", input.key ?? "");
    } else if (input.action === "focus_window") {
      args.push("focus-window", `--title=${input.windowTitle ?? ""}`);
      if (input.targetApp) args.push(`--app=${input.targetApp}`);
    }

    const env = buildMinimalDesktopEnv();
    const run = await this.commandRunner(binaryPath, args, env, this.timeoutMs);
    if (run.timedOut) {
      this.recordAudit(`desktop.${input.action}`, false, "agent_desktop_timeout");
      throw new Error("agent_desktop_timeout");
    }

    const scrubbedStdout = this.scrubber.scrub(run.stdout).trim();
    const scrubbedStderr = this.scrubber.scrub(run.stderr).trim();
    const envelope = parseEnvelope(scrubbedStdout);

    if (envelope && envelope.ok === false) {
      const code = envelope.error?.code ?? "ERROR";
      const msg = this.scrubber.scrub(envelope.error?.message ?? "agent-desktop action failed");
      this.recordAudit(`desktop.${input.action}`, false, `${code}: ${msg}`);
      throw new Error(`agent_desktop_failed: ${code}: ${msg}`.slice(0, 180));
    }

    if (run.exitCode !== 0) {
      const detail = scrubbedStderr || scrubbedStdout || `exit ${run.exitCode}`;
      this.recordAudit(`desktop.${input.action}`, false, detail);
      throw new Error(`agent_desktop_failed: ${detail.slice(0, 160)}`);
    }

    const output = scrubbedStdout || scrubbedStderr || "ok";
    this.recordAudit(`desktop.${input.action}`, true, output);
    return {
      ok: true,
      action: input.action,
      executedAt: Date.now(),
      output,
      data: envelope?.data,
    };
  }
}
