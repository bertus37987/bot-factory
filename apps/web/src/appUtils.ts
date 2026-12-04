import type { ArtifactEntry } from "@bot-factory/shared";
import type { BrowserDockMode } from "./browser/types";
import type { BrowserTabKind } from "./browser/InAppBrowser";

export type ThemeMode = "vanta" | "light";

export const LS_THEME = "bf_theme";
export const LS_DRAWER_W = "bf_drawer_w";
export const LS_BROWSER_DOCK = "bf_browser_dock";

export function readStoredTheme(): ThemeMode {
  try {
    const raw = localStorage.getItem(LS_THEME);
    return raw === "light" ? "light" : "vanta";
  } catch {
    return "vanta";
  }
}

export function readStoredNumber(key: string, fallback: number): number {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return fallback;
    const n = Number(raw);
    return Number.isFinite(n) ? n : fallback;
  } catch {
    return fallback;
  }
}

export function writeStoredNumber(key: string, value: number): void {
  try {
    localStorage.setItem(key, String(Math.round(value)));
  } catch {
    // Ignore storage write errors.
  }
}

export function readStoredDockMode(): BrowserDockMode {
  try {
    const raw = localStorage.getItem(LS_BROWSER_DOCK);
    if (raw === "right" || raw === "bottom" || raw === "float") return raw;
    return "right";
  } catch {
    return "right";
  }
}

export const clampDrawerWidth = (w: number) => Math.max(220, Math.min(300, Math.round(w)));

export function artifactKindToTabKind(kind: ArtifactEntry["kind"]): BrowserTabKind {
  if (kind === "image") return "image";
  if (kind === "model_3d") return "model_3d";
  return "doc";
}

export function makeTabId(): string {
  return `tab_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
}

/** Local URL-safe slug helper so the web bundle does not import Zod schemas at first paint. */
export function slugifyProjectName(input: string): string {
  const cleaned = input
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  return cleaned || "project";
}
