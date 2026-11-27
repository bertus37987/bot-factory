import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { chromium, type Browser, type BrowserContext, type CDPSession, type Page } from "playwright";
import type { ElementGroundedEdit } from "@bot-factory/shared";
import { validateLoopbackUrl } from "./devServerManager";

export async function launchCachedChromium(
  args: string[] = ["--disable-gpu", "--no-first-run", "--disable-dev-shm-usage"],
): Promise<Browser> {
  try {
    return await chromium.launch({ headless: true, args });
  } catch {
    // Fallback to full Chromium channel when headless-shell is not installed
  }
  try {
    return await chromium.launch({ headless: true, channel: "chromium", args });
  } catch {
    // Fallback to scanning cached ms-playwright chromium-* executables
  }
  const cacheRoot =
    process.env.PLAYWRIGHT_BROWSERS_PATH ||
    (process.platform === "win32"
      ? join(process.env.LOCALAPPDATA ?? join(homedir(), "AppData", "Local"), "ms-playwright")
      : join(homedir(), ".cache", "ms-playwright"));

  if (existsSync(cacheRoot)) {
    const dirs = readdirSync(cacheRoot, { withFileTypes: true })
      .filter((d) => d.isDirectory() && /^chromium-\d+$/.test(d.name))
      .map((d) => d.name)
      .sort()
      .reverse();
    for (const dir of dirs) {
      const candidates =
        process.platform === "win32"
          ? [join(cacheRoot, dir, "chrome-win64", "chrome.exe"), join(cacheRoot, dir, "chrome-win", "chrome.exe")]
          : [join(cacheRoot, dir, "chrome-linux64", "chrome"), join(cacheRoot, dir, "chrome-linux", "chrome")];
      for (const exe of candidates) {
        if (existsSync(exe)) {
          return await chromium.launch({ headless: true, executablePath: exe, args });
        }
      }
    }
  }
  return await chromium.launch({ headless: true, args });
}

export const DESKTOP_VIEWPORT = { width: 1280, height: 800 } as const;
export const MOBILE_VIEWPORT = { width: 390, height: 844 } as const;

export const ALLOWLISTED_COMPUTED_STYLES = [
  "color",
  "backgroundColor",
  "fontSize",
  "fontFamily",
  "padding",
  "margin",
  "gap",
  "borderRadius",
  "display",
  "width",
  "height",
  "opacity",
] as const;

// Valid 1x1 transparent PNG for deterministic offline mock crops/telemetry
const MOCK_PNG_BASE64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=";
const MOCK_PNG_DATA_URL = `data:image/png;base64,${MOCK_PNG_BASE64}`;

export interface ScreencastFrameEvent {
  projectId: string;
  sessionId: number;
  data: string;
  metadata: {
    offsetTop: number;
    pageScaleFactor: number;
    deviceWidth: number;
    deviceHeight: number;
    scrollOffsetX: number;
    scrollOffsetY: number;
    timestamp?: number;
  };
  seq: number;
  mocked?: boolean;
}

export type StreamInputEvent =
  | {
      type: "mouseMove" | "mousePressed" | "mouseReleased";
      x: number;
      y: number;
      button?: "left" | "right" | "middle" | "none";
      clickCount?: number;
    }
  | {
      type: "mouseWheel";
      x: number;
      y: number;
      deltaX: number;
      deltaY: number;
    }
  | {
      type: "keyDown" | "keyUp" | "char";
      key?: string;
      text?: string;
      code?: string;
      windowsVirtualKeyCode?: number;
    };

interface CdpProjectSession {
  projectId: string;
  url: string;
  viewport: { width: number; height: number };
  context: BrowserContext;
  page: Page;
  cdp: CDPSession;
  screencastActive: boolean;
  seq: number;
  pendingAckTimers: Map<number, ReturnType<typeof setTimeout>>;
  whatIfMap: Map<string, Record<string, string>>;
}

function isSafeCssProp(prop: string): boolean {
  return /^[a-zA-Z][a-zA-Z0-9-]{0,48}$/.test(prop);
}

function isSafeCssValue(val: string): boolean {
  if (val.length > 256 || /[\r\n\0<>]/.test(val)) return false;
  const lower = val.toLowerCase();
  return !lower.includes("expression(") && !lower.includes("javascript:") && !lower.includes("url(");
}

function toKebabCssProp(prop: string): string {
  return prop.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`);
}

/**
 * Playwright Chromium CDP session bridge for ack-paced screencast frames,
 * pointer/keyboard forwarding, `data-bf-src` element inspection, and 0ms what-if overrides.
 */
export class CdpStreamBridge {
  private browser: Browser | null = null;
  private browserLaunchPromise: Promise<Browser | null> | null = null;
  private readonly sessions = new Map<string, CdpProjectSession>();
  private readonly frameListeners = new Map<string, Set<(frame: ScreencastFrameEvent) => void>>();
  private readonly mockOverrides = new Map<string, Map<string, Record<string, string>>>();
  private disposed = false;

  private async getBrowser(): Promise<Browser | null> {
    if (this.disposed) return null;
    if (this.browser?.isConnected()) return this.browser;
    if (this.browserLaunchPromise) return this.browserLaunchPromise;

    this.browserLaunchPromise = (async () => {
      try {
        const b = await launchCachedChromium(["--disable-gpu", "--no-first-run", "--disable-dev-shm-usage"]);
        this.browser = b;
        b.on("disconnected", () => {
          if (this.browser === b) this.browser = null;
        });
        return b;
      } catch {
        return null;
      } finally {
        this.browserLaunchPromise = null;
      }
    })();

    return this.browserLaunchPromise;
  }

  public subscribeFrames(projectId: string, listener: (frame: ScreencastFrameEvent) => void): () => void {
    let set = this.frameListeners.get(projectId);
    if (!set) {
      set = new Set();
      this.frameListeners.set(projectId, set);
    }
    set.add(listener);
    return () => {
      const current = this.frameListeners.get(projectId);
      current?.delete(listener);
      if (current && current.size === 0) {
        this.frameListeners.delete(projectId);
      }
    };
  }

  private emitFrame(projectId: string, frame: ScreencastFrameEvent): void {
    const listeners = this.frameListeners.get(projectId);
    if (!listeners || listeners.size === 0) return;
    for (const cb of listeners) {
      try {
        cb(frame);
      } catch {
        // Ignore broken listener
      }
    }
  }

  private async isLoopbackReachable(url: string): Promise<boolean> {
    try {
      const res = await fetch(url, { method: "GET", redirect: "manual", signal: AbortSignal.timeout(700) });
      return res.status < 500;
    } catch {
      return false;
    }
  }

  private async ensureSession(
    projectId: string,
    rawUrl: string,
    viewport: { width: number; height: number } = DESKTOP_VIEWPORT,
  ): Promise<CdpProjectSession | null> {
    const parsedUrl = validateLoopbackUrl(rawUrl).toString();
    const existing = this.sessions.get(projectId);
    if (existing && !existing.page.isClosed()) {
      if (
        existing.viewport.width !== viewport.width ||
        existing.viewport.height !== viewport.height
      ) {
        existing.viewport = { ...viewport };
        await existing.page.setViewportSize(viewport);
      }
      if (existing.url !== parsedUrl) {
        existing.url = parsedUrl;
        await existing.page.goto(parsedUrl, { waitUntil: "domcontentloaded", timeout: 10_000 }).catch(() => {});
      }
      return existing;
    }

    const browser = await this.getBrowser();
    if (!browser) return null;

    const context = await browser.newContext({
      viewport,
      deviceScaleFactor: 1,
      ignoreHTTPSErrors: true,
    });
    const page = await context.newPage();
    const cdp = await context.newCDPSession(page);
    await cdp.send("DOM.enable").catch(() => {});
    await cdp.send("CSS.enable").catch(() => {});

    await page.goto(parsedUrl, { waitUntil: "domcontentloaded", timeout: 10_000 });

    const session: CdpProjectSession = {
      projectId,
      url: parsedUrl,
      viewport: { ...viewport },
      context,
      page,
      cdp,
      screencastActive: false,
      seq: 0,
      pendingAckTimers: new Map(),
      whatIfMap: new Map(),
    };

    cdp.on("Page.screencastFrame", (evt) => {
      session.seq += 1;
      const frame: ScreencastFrameEvent = {
        projectId,
        sessionId: evt.sessionId,
        data: evt.data,
        metadata: evt.metadata,
        seq: session.seq,
      };
      const hasListeners = (this.frameListeners.get(projectId)?.size ?? 0) > 0;
      if (!hasListeners) {
        void cdp.send("Page.screencastFrameAck", { sessionId: evt.sessionId }).catch(() => {});
        return;
      }
      this.emitFrame(projectId, frame);
      const timer = setTimeout(() => {
        session.pendingAckTimers.delete(evt.sessionId);
        void cdp.send("Page.screencastFrameAck", { sessionId: evt.sessionId }).catch(() => {});
      }, 2000);
      session.pendingAckTimers.set(evt.sessionId, timer);
    });

    this.sessions.set(projectId, session);
    return session;
  }

  public async startScreencast(
    projectId: string,
    rawUrl: string,
    viewport: { width: number; height: number } = DESKTOP_VIEWPORT,
  ): Promise<{ active: boolean; mocked: boolean; viewport: { width: number; height: number } }> {
    const parsedUrl = validateLoopbackUrl(rawUrl).toString();
    const reachable = await this.isLoopbackReachable(parsedUrl);
    if (!reachable && process.env.BOT_FACTORY_OFFLINE_MOCK === "1") {
      this.emitFrame(projectId, {
        projectId,
        sessionId: 1,
        data: MOCK_PNG_BASE64,
        metadata: {
          offsetTop: 0,
          pageScaleFactor: 1,
          deviceWidth: viewport.width,
          deviceHeight: viewport.height,
          scrollOffsetX: 0,
          scrollOffsetY: 0,
          timestamp: Date.now() / 1000,
        },
        seq: 1,
        mocked: true,
      });
      return { active: true, mocked: true, viewport };
    }

    const session = await this.ensureSession(projectId, parsedUrl, viewport);
    if (!session) {
      if (process.env.BOT_FACTORY_OFFLINE_MOCK === "1") {
        this.emitFrame(projectId, {
          projectId,
          sessionId: 1,
          data: MOCK_PNG_BASE64,
          metadata: {
            offsetTop: 0,
            pageScaleFactor: 1,
            deviceWidth: viewport.width,
            deviceHeight: viewport.height,
            scrollOffsetX: 0,
            scrollOffsetY: 0,
            timestamp: Date.now() / 1000,
          },
          seq: 1,
          mocked: true,
        });
        return { active: true, mocked: true, viewport };
      }
      throw new Error("chromium_unavailable_for_screencast");
    }

    if (session.screencastActive) {
      await session.cdp.send("Page.stopScreencast").catch(() => {});
    }
    await session.cdp.send("Page.startScreencast", {
      format: "jpeg",
      quality: 75,
      maxWidth: viewport.width,
      maxHeight: viewport.height,
      everyNthFrame: 1,
    });
    session.screencastActive = true;
    return { active: true, mocked: false, viewport: session.viewport };
  }

  public async ackFrame(projectId: string, sessionId: number): Promise<void> {
    const session = this.sessions.get(projectId);
    if (!session) return;
    const timer = session.pendingAckTimers.get(sessionId);
    if (timer) {
      clearTimeout(timer);
      session.pendingAckTimers.delete(sessionId);
    }
    await session.cdp.send("Page.screencastFrameAck", { sessionId }).catch(() => {});
  }

  public async setViewport(
    projectId: string,
    viewport: { width: number; height: number },
  ): Promise<void> {
    const session = this.sessions.get(projectId);
    if (!session || session.page.isClosed()) return;
    session.viewport = { ...viewport };
    await session.page.setViewportSize(viewport);
    if (session.screencastActive) {
      await session.cdp.send("Page.stopScreencast").catch(() => {});
      await session.cdp.send("Page.startScreencast", {
        format: "jpeg",
        quality: 75,
        maxWidth: viewport.width,
        maxHeight: viewport.height,
        everyNthFrame: 1,
      });
    }
  }

  public async dispatchInput(projectId: string, event: StreamInputEvent): Promise<void> {
    const session = this.sessions.get(projectId);
    if (!session || session.page.isClosed()) return;

    if (event.type === "mouseWheel") {
      await session.cdp.send("Input.dispatchMouseEvent", {
        type: "mouseWheel",
        x: event.x,
        y: event.y,
        deltaX: event.deltaX,
        deltaY: event.deltaY,
      });
      return;
    }

    if (event.type === "mouseMove" || event.type === "mousePressed" || event.type === "mouseReleased") {
      const cdpType =
        event.type === "mouseMove" ? "mouseMoved" : event.type === "mousePressed" ? "mousePressed" : "mouseReleased";
      await session.cdp.send("Input.dispatchMouseEvent", {
        type: cdpType,
        x: event.x,
        y: event.y,
        button: event.button ?? (event.type === "mouseMove" ? "none" : "left"),
        clickCount: event.clickCount ?? (event.type === "mouseMove" ? 0 : 1),
      });
      return;
    }

    if (event.type === "keyDown" || event.type === "keyUp" || event.type === "char") {
      await session.cdp.send("Input.dispatchKeyEvent", {
        type: event.type,
        key: event.key,
        text: event.text,
        code: event.code,
        windowsVirtualKeyCode: event.windowsVirtualKeyCode,
      });
    }
  }

  public async inspectAt(
    projectId: string,
    params: {
      url?: string;
      x: number;
      y: number;
      viewport?: { width: number; height: number };
      selector?: string;
    },
  ): Promise<ElementGroundedEdit> {
    const viewport = params.viewport ?? DESKTOP_VIEWPORT;
    const rawUrl = params.url ?? this.sessions.get(projectId)?.url;
    if (!rawUrl) {
      if (process.env.BOT_FACTORY_OFFLINE_MOCK === "1") {
        return this.buildMockInspectEdit(params);
      }
      throw new Error("preview_url_required_for_inspect");
    }

    const parsedUrl = validateLoopbackUrl(rawUrl).toString();
    const reachable = await this.isLoopbackReachable(parsedUrl);
    if (!reachable && process.env.BOT_FACTORY_OFFLINE_MOCK === "1") {
      return this.buildMockInspectEdit(params);
    }

    const session = await this.ensureSession(projectId, parsedUrl, viewport);
    if (!session) {
      if (process.env.BOT_FACTORY_OFFLINE_MOCK === "1") {
        return this.buildMockInspectEdit(params);
      }
      throw new Error("chromium_unavailable_for_inspect");
    }

    // Probe DOM.getNodeForLocation via CDP to ground CDP node resolution alongside DOM inspection
    let cdpSelectorHint: string | undefined;
    if (!params.selector) {
      try {
        await session.cdp.send("DOM.getDocument", { depth: 1 });
        const hit = await session.cdp.send("DOM.getNodeForLocation", {
          x: Math.max(0, Math.round(params.x)),
          y: Math.max(0, Math.round(params.y)),
          includeUserAgentShadowDOM: false,
        });
        if (hit.backendNodeId) {
          const described = await session.cdp.send("DOM.describeNode", { backendNodeId: hit.backendNodeId });
          const attrs = described.node.attributes ?? [];
          for (let i = 0; i + 1 < attrs.length; i += 2) {
            if (attrs[i] === "id" && attrs[i + 1]) {
              cdpSelectorHint = `#${attrs[i + 1]}`;
              break;
            }
          }
        }
      } catch {
        // Fallback cleanly to document.elementFromPoint(x, y)
      }
    }

    const styleKeys = [...ALLOWLISTED_COMPUTED_STYLES];
    const inspected = await session.page.evaluate(
      ({ x, y, selector, cdpHint, keys }) => {
        const buildSelector = (el: Element): string => {
          if (el.id) return `#${CSS.escape(el.id)}`;
          const parts: string[] = [];
          let cur: Element | null = el;
          while (cur && cur.nodeType === 1 && cur !== document.documentElement) {
            let part = cur.tagName.toLowerCase();
            if (cur.id) {
              part = `#${CSS.escape(cur.id)}`;
              parts.unshift(part);
              break;
            }
            const classes = Array.from(cur.classList)
              .filter((c) => /^[a-zA-Z0-9_-]+$/.test(c))
              .slice(0, 2);
            if (classes.length > 0) {
              part += classes.map((c) => `.${CSS.escape(c)}`).join("");
            }
            const parent: Element | null = cur.parentElement;
            if (parent) {
              const siblings = Array.from(parent.children).filter((s) => s.tagName === cur?.tagName);
              if (siblings.length > 1) {
                part += `:nth-of-type(${siblings.indexOf(cur) + 1})`;
              }
            }
            parts.unshift(part);
            cur = parent;
          }
          return parts.join(" > ") || "body";
        };

        const target =
          (selector ? document.querySelector(selector) : null) ??
          document.elementFromPoint(x, y) ??
          (cdpHint ? document.querySelector(cdpHint) : null) ??
          document.body;

        if (!target) {
          return null;
        }

        const srcHost = target.closest("[data-bf-src]");
        const sourceLocation =
          target.getAttribute("data-bf-src") ?? srcHost?.getAttribute("data-bf-src") ?? undefined;

        const cs = window.getComputedStyle(target);
        const computedStyles: Record<string, string> = {};
        for (const key of keys) {
          const val = (cs as unknown as Record<string, unknown>)[key];
          if (typeof val === "string" && val.length > 0) {
            computedStyles[key] = val;
          }
        }

        const r = target.getBoundingClientRect();
        return {
          sourceLocation,
          selector: selector || buildSelector(target),
          tagName: target.tagName.toLowerCase(),
          computedStyles,
          rect: {
            x: Math.round(r.x),
            y: Math.round(r.y),
            w: Math.max(1, Math.round(r.width)),
            h: Math.max(1, Math.round(r.height)),
          },
        };
      },
      {
        x: params.x,
        y: params.y,
        selector: params.selector ?? "",
        cdpHint: cdpSelectorHint ?? "",
        keys: styleKeys,
      },
    );

    if (!inspected) {
      throw new Error("inspect_element_not_found");
    }

    let cropDataUrl: string | undefined;
    try {
      const clipX = Math.max(0, Math.min(session.viewport.width - 1, inspected.rect.x));
      const clipY = Math.max(0, Math.min(session.viewport.height - 1, inspected.rect.y));
      const clipW = Math.max(1, Math.min(session.viewport.width - clipX, inspected.rect.w));
      const clipH = Math.max(1, Math.min(session.viewport.height - clipY, inspected.rect.h));
      const buf = await session.page.screenshot({
        type: "png",
        clip: { x: clipX, y: clipY, width: clipW, height: clipH },
      });
      cropDataUrl = `data:image/png;base64,${buf.toString("base64")}`;
    } catch {
      cropDataUrl = undefined;
    }

    const activeOverrides = session.whatIfMap.get(inspected.selector);
    return {
      ...inspected,
      ...(cropDataUrl ? { cropDataUrl } : {}),
      ...(activeOverrides ? { whatIfOverrides: { ...activeOverrides } } : {}),
    };
  }

  public async applyWhatIfOverrides(
    projectId: string,
    params: { selector: string; overrides: Record<string, string> },
  ): Promise<{ applied: boolean; selector: string; overrides: Record<string, string> }> {
    const cleanOverrides: Record<string, string> = {};
    for (const [k, v] of Object.entries(params.overrides)) {
      if (isSafeCssProp(k) && typeof v === "string" && isSafeCssValue(v)) {
        cleanOverrides[k] = v;
      }
    }

    const session = this.sessions.get(projectId);
    if (!session || session.page.isClosed()) {
      let projMock = this.mockOverrides.get(projectId);
      if (!projMock) {
        projMock = new Map();
        this.mockOverrides.set(projectId, projMock);
      }
      projMock.set(params.selector, cleanOverrides);
      return { applied: true, selector: params.selector, overrides: cleanOverrides };
    }

    session.whatIfMap.set(params.selector, cleanOverrides);

    // Attempt CDP CSS.setStyleTexts on inline style if node resolves, plus deterministic style tag + inline style injection
    try {
      const doc = await session.cdp.send("DOM.getDocument", { depth: 1 });
      const q = await session.cdp.send("DOM.querySelector", {
        nodeId: doc.root.nodeId,
        selector: params.selector,
      });
      if (q.nodeId) {
        const inline = await session.cdp.send("CSS.getInlineStylesForNode", { nodeId: q.nodeId });
        if (inline.inlineStyle?.styleSheetId && inline.inlineStyle.range) {
          const cssText = Object.entries(cleanOverrides)
            .map(([k, v]) => `${toKebabCssProp(k)}: ${v};`)
            .join(" ");
          await session.cdp
            .send("CSS.setStyleTexts", {
              edits: [
                {
                  styleSheetId: inline.inlineStyle.styleSheetId,
                  range: inline.inlineStyle.range,
                  text: cssText,
                },
              ],
            })
            .catch(() => {});
        }
      }
    } catch {
      // Fall through to guaranteed DOM override evaluation
    }

    const entries = Object.entries(cleanOverrides).map(([k, v]) => [toKebabCssProp(k), v] as const);
    await session.page.evaluate(
      ({ selector, cssEntries }) => {
        const el = document.querySelector(selector);
        if (el instanceof HTMLElement) {
          for (const [prop, val] of cssEntries) {
            el.style.setProperty(prop, val, "important");
          }
        }
      },
      { selector: params.selector, cssEntries: entries },
    );

    return { applied: true, selector: params.selector, overrides: cleanOverrides };
  }

  public async clearWhatIfOverrides(projectId: string, selector?: string): Promise<void> {
    const session = this.sessions.get(projectId);
    if (!session || session.page.isClosed()) {
      const projMock = this.mockOverrides.get(projectId);
      if (projMock) {
        if (selector) projMock.delete(selector);
        else projMock.clear();
      }
      return;
    }

    const selectors = selector ? [selector] : [...session.whatIfMap.keys()];
    for (const sel of selectors) {
      const prev = session.whatIfMap.get(sel);
      if (!prev) continue;
      const props = Object.keys(prev).map(toKebabCssProp);
      await session.page
        .evaluate(
          ({ s, p }) => {
            const el = document.querySelector(s);
            if (el instanceof HTMLElement) {
              for (const prop of p) {
                el.style.removeProperty(prop);
              }
            }
          },
          { s: sel, p: props },
        )
        .catch(() => {});
      session.whatIfMap.delete(sel);
    }
  }

  public async closeProjectSession(projectId: string): Promise<void> {
    const session = this.sessions.get(projectId);
    if (!session) return;
    this.sessions.delete(projectId);
    for (const timer of session.pendingAckTimers.values()) {
      clearTimeout(timer);
    }
    session.pendingAckTimers.clear();
    try {
      if (session.screencastActive) {
        await session.cdp.send("Page.stopScreencast").catch(() => {});
      }
      await session.cdp.detach().catch(() => {});
      await session.context.close().catch(() => {});
    } catch {
      // Best-effort cleanup
    }
  }

  public disposeSync(): void {
    this.disposed = true;
    for (const session of this.sessions.values()) {
      for (const timer of session.pendingAckTimers.values()) {
        clearTimeout(timer);
      }
      session.pendingAckTimers.clear();
      void session.context.close().catch(() => {});
    }
    this.sessions.clear();
    this.frameListeners.clear();
    const b = this.browser;
    this.browser = null;
    if (b) {
      void b.close().catch(() => {});
    }
  }

  public async dispose(): Promise<void> {
    this.disposed = true;
    await Promise.all([...this.sessions.keys()].map((id) => this.closeProjectSession(id)));
    this.frameListeners.clear();
    const b = this.browser;
    this.browser = null;
    if (b) {
      await b.close().catch(() => {});
    }
  }

  private buildMockInspectEdit(params: {
    x: number;
    y: number;
    selector?: string;
  }): ElementGroundedEdit {
    const selector = params.selector?.trim() || "main > button.primary";
    return {
      sourceLocation: "src/App.tsx:12:4",
      selector,
      tagName: "button",
      computedStyles: {
        color: "rgb(232, 237, 244)",
        backgroundColor: "rgb(8, 71, 196)",
        fontSize: "14px",
        fontFamily: "Geist, sans-serif",
        padding: "8px 16px",
        margin: "0px",
        gap: "8px",
        borderRadius: "6px",
        display: "inline-flex",
        width: "140px",
        height: "36px",
        opacity: "1",
      },
      cropDataUrl: MOCK_PNG_DATA_URL,
      rect: {
        x: Math.max(0, Math.round(params.x)),
        y: Math.max(0, Math.round(params.y)),
        w: 140,
        h: 36,
      },
    };
  }
}
