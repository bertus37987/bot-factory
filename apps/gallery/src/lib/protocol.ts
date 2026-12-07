import type { PreviewKind } from "./manifest";

/**
 * Shell <-> frame channel.
 *
 * The frame is a same-origin iframe, so both directions are plain `postMessage` on
 * `window.location.origin`. Every inbound message is structurally validated before use:
 * anything that does not match a known shape is dropped, because a preview is arbitrary
 * code and may post whatever it likes on the same channel.
 */

export type ThemeName = "light" | "dark";

export const FRAME_READY = "gallery:frame-ready";
export const FRAME_ERROR = "gallery:frame-error";
export const FRAME_CONFIG = "gallery:frame-config";

export interface FrameReadyMessage {
  type: typeof FRAME_READY;
  id: string;
  kind: PreviewKind;
  title: string;
}

export interface FrameErrorMessage {
  type: typeof FRAME_ERROR;
  id: string;
  message: string;
}

export interface FrameConfigMessage {
  type: typeof FRAME_CONFIG;
  theme: ThemeName;
  zoom: number;
}

export type FrameToShellMessage = FrameReadyMessage | FrameErrorMessage;

export function isThemeName(value: unknown): value is ThemeName {
  return value === "light" || value === "dark";
}

export function isPreviewKind(value: unknown): value is PreviewKind {
  return value === "element" || value === "page";
}

/** URL for the frame entry point. Kept pure so it can be asserted without a DOM. */
export function frameUrl(entryId: string, theme: ThemeName, baseHref: string): string {
  const url = new URL("frame.html", baseHref);
  url.searchParams.set("id", entryId);
  url.searchParams.set("theme", theme);
  return url.toString();
}

/** Reads `id`/`theme` out of a query string, with a safe default for each. */
export function readFrameRoute(search: string): { id: string; theme: ThemeName } {
  const params = new URLSearchParams(search);
  const theme = params.get("theme");
  return {
    id: params.get("id") ?? "",
    theme: isThemeName(theme) ? theme : "dark",
  };
}

export function parseFrameMessage(data: unknown): FrameToShellMessage | null {
  if (typeof data !== "object" || data === null) return null;
  const record = data as Record<string, unknown>;
  const type = record.type;
  if (type === FRAME_READY) {
    const id = typeof record.id === "string" ? record.id : "";
    const title = typeof record.title === "string" ? record.title : "";
    const kind = isPreviewKind(record.kind) ? record.kind : "element";
    if (!id) return null;
    return { type: FRAME_READY, id, kind, title };
  }
  if (type === FRAME_ERROR) {
    const id = typeof record.id === "string" ? record.id : "";
    const message = typeof record.message === "string" ? record.message : "Preview failed to render";
    if (!id) return null;
    return { type: FRAME_ERROR, id, message };
  }
  return null;
}

export function buildConfigMessage(theme: ThemeName, zoom: number): FrameConfigMessage {
  return { type: FRAME_CONFIG, theme, zoom: Number.isFinite(zoom) && zoom > 0 ? zoom : 1 };
}

/**
 * Pushes theme/zoom into a loaded frame without reloading it. Used on change, so switching
 * the theme does not throw away the preview's own state.
 */
export function postConfigToFrame(target: Window | null, theme: ThemeName, zoom: number): void {
  if (!target) return;
  try {
    target.postMessage(buildConfigMessage(theme, zoom), window.location.origin);
  } catch {
    // A frame mid-navigation rejects posts; the next change retries.
  }
}
