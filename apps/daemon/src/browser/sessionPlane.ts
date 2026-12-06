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
  label: string;
  url: string;
  fps: number;
  status: "streaming" | "paused" | "error";
  focused: boolean;
  frameSeq: number;
  lastFrameAt: number;
  lastFrameSvgDataUrl: string;
  consoleLogs: SurveillanceConsoleEntry[];
  networkLogs: SurveillanceNetworkEntry[];
  createdAt: number;
}

const MAX_SURVEILLANCE_SESSIONS = 6;
const MAX_LOGS_PER_SESSION = 40;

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

  constructor(private readonly scrubber?: SecretScrubber) {}

  private scrubText(text: string): string {
    return this.scrubber ? this.scrubber.scrub(text) : text;
  }

  public listSessions(): SurveillanceSessionRecord[] {
    return [...this.sessions.values()].sort((a, b) => a.createdAt - b.createdAt);
  }

  public getSession(id: string): SurveillanceSessionRecord | null {
    return this.sessions.get(id) ?? null;
  }

  public createSession(opts: {
    projectId?: string | null;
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

    const rec: SurveillanceSessionRecord = {
      id,
      projectId: opts.projectId ?? null,
      label,
      url: displayUrl,
      fps,
      status: "streaming",
      focused: false,
      frameSeq: 1,
      lastFrameAt: now,
      lastFrameSvgDataUrl: renderStatusFrameDataUrl(label, displayUrl, `Connected at ${fps} FPS`, 1),
      consoleLogs: [{ ts: now, level: "info", text: `Surveillance tile attached to ${displayUrl} (${fps} FPS)` }],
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
    rec.consoleLogs.push({ ts: Date.now(), level, text: this.scrubText(text).slice(0, 600) });
    if (rec.consoleLogs.length > MAX_LOGS_PER_SESSION) {
      rec.consoleLogs.splice(0, rec.consoleLogs.length - MAX_LOGS_PER_SESSION);
    }
    return rec;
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
