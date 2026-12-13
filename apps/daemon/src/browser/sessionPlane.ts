import { newId } from "@bot-factory/shared";
import type { SecretScrubber } from "../config";
import { validateLoopbackProbeUrl } from "./autonomousBrowserBridge";
import { isLoopbackUrl } from "./variantRouter";

/* --------------------------------------------------------------------------
 * Phase P12 — Low-FPS Browser Surveillance Grid & DevTools Log Bridge
 *
 * Manages bounded (max 6) loopback-only surveillance tiles streaming low-FPS
 * frames (0.5–2 FPS) plus captured DevTools console & network entries so
 * operators can monitor multi-agent web previews without host GPU/CPU load.
 * ------------------------------------------------------------------------ */

export interface SurveillanceConsoleEntry {
  ts: number;
  level: "log" | "info" | "warn" | "error";
  text: string;
}

export interface SurveillanceNetworkEntry {
  ts: number;
  method: string;
  url: string;
  status: number;
  durationMs: number;
}

export interface SurveillanceSessionRecord {
  id: string;
  projectId: string | null;
  agentId: string | null;
  label: string;
  url: string;
  fps: number;
  status: "streaming" | "paused" | "error";
  focused: boolean;
  frameSeq: number;
  lastFrameAt: number;
  lastFrameSvgDataUrl: string;
  latestFrame: SurveillanceFrameCapture | null;
  consoleLogs: SurveillanceConsoleEntry[];
  networkLogs: SurveillanceNetworkEntry[];
  createdAt: number;
}

/**
 * Latest live-capture attempt for a tile. `captured: true` only ever comes from
 * a real headless browser render supplied by a capture runner; when no runner is
 * wired the record stays honestly `captured: false` instead of reusing the
 * generated status card as if it were page pixels.
 */
export interface SurveillanceFrameCapture {
  captured: boolean;
  frameKind: "browser_capture" | "probe_only";
  reason: string | null;
  statusCode: number;
  checkedAt: number;
  contentType: string | null;
  byteLength: number;
  pngBase64: string | null;
}

export interface BrowserCaptureRunnerResult {
  pngBase64: string;
  contentType: string;
  byteLength: number;
}

/** Injected real browser capture (e.g. Playwright via `browserUseAdapter`). */
export type BrowserCaptureRunner = (
  url: string,
) => Promise<BrowserCaptureRunnerResult | { error: string }>;

const MAX_SURVEILLANCE_SESSIONS = 6;
const MAX_LOGS_PER_SESSION = 40;
const MAX_CAPTURE_PROBE_TIMEOUT_MS = 4_000;
const MAX_CAPTURE_PAYLOAD_BYTES = 300 * 1024;

function escapeXml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function renderStatusFrameDataUrl(label: string, url: string, statusText: string, frameSeq: number): string {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="480" height="270" viewBox="0 0 480 270">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#0a0e18"/>
      <stop offset="100%" stop-color="#05070c"/>
    </linearGradient>
  </defs>
  <rect width="480" height="270" fill="url(#bg)"/>
  <rect x="14" y="14" width="452" height="242" rx="14" fill="#101522" stroke="rgba(255,255,255,0.14)" stroke-width="1.2"/>
  <rect x="14" y="14" width="452" height="32" rx="14" fill="#161c2c"/>
  <circle cx="32" cy="30" r="4.5" fill="#f97316"/>
  <circle cx="46" cy="30" r="4.5" fill="#eab308"/>
  <circle cx="60" cy="30" r="4.5" fill="#22c55e"/>
  <text x="80" y="34" fill="#e4e4e7" font-family="monospace" font-size="11">${escapeXml(url.slice(0, 52))}</text>
  <text x="34" y="90" fill="#f4f4f5" font-family="system-ui,sans-serif" font-size="18" font-weight="600">${escapeXml(label.slice(0, 38))}</text>
  <text x="34" y="116" fill="#7dd3fc" font-family="monospace" font-size="12">${escapeXml(statusText.slice(0, 62))}</text>
  <rect x="34" y="142" width="196" height="84" rx="10" fill="#182033" stroke="rgba(56,189,248,0.28)"/>
  <rect x="246" y="142" width="196" height="84" rx="10" fill="#182033" stroke="rgba(249,115,22,0.28)"/>
  <text x="48" y="176" fill="#a1a1aa" font-family="monospace" font-size="11">SURVEILLANCE FRAME #${frameSeq}</text>
  <text x="48" y="200" fill="#4ade80" font-family="monospace" font-size="12">LOW-FPS STREAM ACTIVE</text>
  <text x="260" y="176" fill="#a1a1aa" font-family="monospace" font-size="11">DEVTOOLS BRIDGE</text>
  <text x="260" y="200" fill="#e4e4e7" font-family="monospace" font-size="12">CONSOLE + NET READY</text>
</svg>`;
  return `data:image/svg+xml;base64,${Buffer.from(svg, "utf8").toString("base64")}`;
}

export class BrowserSessionPlane {
  private readonly sessions = new Map<string, SurveillanceSessionRecord>();

  constructor(
    private readonly scrubber?: SecretScrubber,
    private readonly captureRunner?: BrowserCaptureRunner,
  ) {}

  private scrubText(text: string): string {
    return this.scrubber ? this.scrubber.scrub(text) : text;
  }

  public listSessions(): SurveillanceSessionRecord[] {
    return [...this.sessions.values()].sort((a, b) => a.createdAt - b.createdAt);
  }

  public getSession(id: string): SurveillanceSessionRecord | null {
    return this.sessions.get(id) ?? null;
  }

  public listSessionsByAgent(agentId: string): SurveillanceSessionRecord[] {
    const target = agentId.trim();
    if (!target) return [];
    return this.listSessions().filter((s) => s.agentId === target);
  }

  public createSession(opts: {
    projectId?: string | null;
    agentId?: string | null;
    label: string;
    url: string;
    fps?: number;
  }): SurveillanceSessionRecord {
    if (this.sessions.size >= MAX_SURVEILLANCE_SESSIONS) {
      throw new Error("surveillance_session_limit_reached");
    }
    const cleanUrl = opts.url.trim();
    if (!isLoopbackUrl(cleanUrl)) {
      throw new Error("surveillance_url_must_be_loopback");
    }
    try {
      validateLoopbackProbeUrl(cleanUrl);
    } catch {
      throw new Error("surveillance_url_must_be_loopback");
    }
    const displayUrl = this.scrubText(cleanUrl);
    const fps = Math.max(0.5, Math.min(2, Number.isFinite(opts.fps) ? Number(opts.fps) : 1));
    const now = Date.now();
    const id = newId("surv");
    const label = this.scrubText(opts.label.trim().slice(0, 80) || "Preview Tile");
    const rawAgentId = typeof opts.agentId === "string" ? opts.agentId.trim().slice(0, 120) : "";
    const agentId = rawAgentId ? this.scrubText(rawAgentId) : null;

    const rec: SurveillanceSessionRecord = {
      id,
      projectId: opts.projectId ?? null,
      agentId,
      label,
      url: displayUrl,
      fps,
      status: "streaming",
      focused: false,
      frameSeq: 1,
      lastFrameAt: now,
      lastFrameSvgDataUrl: renderStatusFrameDataUrl(label, displayUrl, `Connected at ${fps} FPS`, 1),
      latestFrame: null,
      consoleLogs: [
        {
          ts: now,
          level: "info",
          text: `Surveillance tile attached to ${displayUrl} (${fps} FPS)${agentId ? ` agent=${agentId}` : ""}`,
        },
      ],
      networkLogs: [],
      createdAt: now,
    };
    this.sessions.set(id, rec);
    return rec;
  }

  public async probeFrame(id: string): Promise<SurveillanceSessionRecord> {
    const rec = this.sessions.get(id);
    if (!rec) throw new Error(`surveillance_session_not_found:${id}`);

    const start = Date.now();
    let status = 0;
    let statusText = "Awaiting local server";
    try {
      const res = await fetch(rec.url, { method: "GET", redirect: "manual", signal: AbortSignal.timeout(1500) });
      status = res.status;
      statusText = `HTTP ${res.status} (${Date.now() - start}ms)`;
      rec.status = res.ok || (res.status >= 300 && res.status < 400) ? "streaming" : "error";
    } catch {
      status = 0;
      statusText = "Local target offline (standby)";
      rec.status = "paused";
    }

    rec.frameSeq += 1;
    rec.lastFrameAt = Date.now();
    rec.lastFrameSvgDataUrl = renderStatusFrameDataUrl(rec.label, rec.url, statusText, rec.frameSeq);
    rec.networkLogs.push({
      ts: rec.lastFrameAt,
      method: "GET",
      url: rec.url,
      status,
      durationMs: Math.max(1, Date.now() - start),
    });
    if (rec.networkLogs.length > MAX_LOGS_PER_SESSION) {
      rec.networkLogs.splice(0, rec.networkLogs.length - MAX_LOGS_PER_SESSION);
    }
    return rec;
  }

  public recordConsole(id: string, level: SurveillanceConsoleEntry["level"], text: string): SurveillanceSessionRecord {
    const rec = this.sessions.get(id);
    if (!rec) throw new Error(`surveillance_session_not_found:${id}`);
    this.pushConsole(rec, level, text);
    return rec;
  }

  /**
   * Probes the tile's loopback URL and stores the latest frame. A real headless
   * capture is attempted only through the injected runner; with no runner the
   * result is honestly `captured: false` — the synthetic status card is never
   * reported as live page pixels.
   */
  public async captureLiveFrame(id: string): Promise<SurveillanceSessionRecord> {
    const rec = this.sessions.get(id);
    if (!rec) throw new Error(`surveillance_session_not_found:${id}`);

    const checkedAt = Date.now();
    let target: string;
    try {
      target = validateLoopbackProbeUrl(rec.url);
    } catch {
      rec.latestFrame = {
        captured: false,
        frameKind: "probe_only",
        reason: "surveillance_url_must_be_loopback",
        statusCode: 0,
        checkedAt,
        contentType: null,
        byteLength: 0,
        pngBase64: null,
      };
      this.pushConsole(rec, "warn", "Live capture refused: tile URL is not a verified loopback target");
      return rec;
    }

    const start = Date.now();
    let statusCode = 0;
    let contentType: string | null = null;
    try {
      const res = await fetch(target, {
        method: "GET",
        redirect: "manual",
        signal: AbortSignal.timeout(MAX_CAPTURE_PROBE_TIMEOUT_MS),
      });
      statusCode = res.status;
      contentType = res.headers.get("content-type");
      try {
        await res.body?.cancel();
      } catch {
        // body already consumed or absent
      }
    } catch {
      statusCode = 0;
    }
    rec.networkLogs.push({
      ts: Date.now(),
      method: "GET",
      url: rec.url,
      status: statusCode,
      durationMs: Math.max(1, Date.now() - start),
    });
    if (rec.networkLogs.length > MAX_LOGS_PER_SESSION) {
      rec.networkLogs.splice(0, rec.networkLogs.length - MAX_LOGS_PER_SESSION);
    }

    const fallbackReason = statusCode === 0 ? "surveillance_target_offline" : "browser_capture_unavailable";
    if (!this.captureRunner) {
      rec.latestFrame = {
        captured: false,
        frameKind: "probe_only",
        reason: fallbackReason,
        statusCode,
        checkedAt,
        contentType,
        byteLength: 0,
        pngBase64: null,
      };
      this.pushConsole(
        rec,
        "warn",
        `Live pixel capture unavailable (${fallbackReason}); probe only (HTTP ${statusCode || "n/a"})`,
      );
      return rec;
    }

    try {
      const result = await this.captureRunner(target);
      if ("error" in result) {
        rec.latestFrame = {
          captured: false,
          frameKind: "probe_only",
          reason: this.scrubText(String(result.error)).slice(0, 200) || "browser_capture_failed",
          statusCode,
          checkedAt,
          contentType,
          byteLength: 0,
          pngBase64: null,
        };
        this.pushConsole(rec, "warn", `Live capture failed: ${rec.latestFrame.reason}`);
        return rec;
      }
      if (result.byteLength > MAX_CAPTURE_PAYLOAD_BYTES) {
        rec.latestFrame = {
          captured: false,
          frameKind: "probe_only",
          reason: "capture_payload_too_large",
          statusCode,
          checkedAt,
          contentType,
          byteLength: result.byteLength,
          pngBase64: null,
        };
        this.pushConsole(rec, "warn", `Live capture discarded: ${result.byteLength} bytes exceeds cap`);
        return rec;
      }
      rec.latestFrame = {
        captured: true,
        frameKind: "browser_capture",
        reason: null,
        statusCode,
        checkedAt,
        contentType: result.contentType,
        byteLength: result.byteLength,
        pngBase64: result.pngBase64,
      };
      this.pushConsole(rec, "info", `Live frame captured (${result.contentType}, ${result.byteLength} bytes)`);
      return rec;
    } catch (err) {
      rec.latestFrame = {
        captured: false,
        frameKind: "probe_only",
        reason: this.scrubText(err instanceof Error ? err.message : String(err)).slice(0, 200) || "browser_capture_failed",
        statusCode,
        checkedAt,
        contentType,
        byteLength: 0,
        pngBase64: null,
      };
      this.pushConsole(rec, "warn", `Live capture threw: ${rec.latestFrame.reason}`);
      return rec;
    }
  }

  public getLatestFrame(id: string): SurveillanceFrameCapture | null {
    const rec = this.sessions.get(id);
    if (!rec) throw new Error(`surveillance_session_not_found:${id}`);
    return rec.latestFrame ? { ...rec.latestFrame } : null;
  }

  private pushConsole(
    rec: SurveillanceSessionRecord,
    level: SurveillanceConsoleEntry["level"],
    text: string,
  ): void {
    rec.consoleLogs.push({ ts: Date.now(), level, text: this.scrubText(text).slice(0, 600) });
    if (rec.consoleLogs.length > MAX_LOGS_PER_SESSION) {
      rec.consoleLogs.splice(0, rec.consoleLogs.length - MAX_LOGS_PER_SESSION);
    }
  }

  public focusSession(id: string): SurveillanceSessionRecord {
    const rec = this.sessions.get(id);
    if (!rec) throw new Error(`surveillance_session_not_found:${id}`);
    for (const s of this.sessions.values()) {
      s.focused = s.id === id;
    }
    return rec;
  }

  public deleteSession(id: string): boolean {
    return this.sessions.delete(id);
  }

  public clear(): void {
    this.sessions.clear();
  }
}
