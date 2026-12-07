import type { PreviewEntry } from "../lib/manifest";
import type { ThemeName } from "../lib/protocol";
import type { ViewportPreset } from "../lib/viewports";
import type { RefObject } from "react";

/**
 * Component contracts for the gallery shell.
 *
 * App.tsx is the only place that owns state. Everything below receives plain values and
 * callbacks, which keeps the four shell components independently replaceable and makes
 * each one testable without the others.
 */

export type GalleryMode = "single" | "grid";

export type FrameStatus = "idle" | "ready" | "error";

export interface SidebarProps {
  /** Already filtered by the search box; the component never filters. */
  entries: PreviewEntry[];
  /** Total across all roots, for the empty-state wording. */
  totalCount: number;
  query: string;
  onQueryChange: (value: string) => void;
  selectedId: string | null;
  onSelect: (id: string) => void;
  mode: GalleryMode;
  onModeChange: (mode: GalleryMode) => void;
  /** Groups collapsed by folder path, controlled by App so the state survives remounts. */
  collapsedFolders: ReadonlySet<string>;
  onToggleFolder: (path: string) => void;
  /** App focuses this from the "/" shortcut, so the input stays a Sidebar detail. */
  searchInputRef?: RefObject<HTMLInputElement | null>;
}

export interface ToolbarProps {
  selected: PreviewEntry | null;
  theme: ThemeName;
  onThemeChange: (theme: ThemeName) => void;
  viewport: ViewportPreset;
  onViewportChange: (id: string) => void;
  zoom: number;
  onStepZoom: (delta: number) => void;
  onResetZoom: () => void;
  mode: GalleryMode;
  onModeChange: (mode: GalleryMode) => void;
  status: FrameStatus;
  /** Bumped by the reload button to force the frame to remount. */
  reloadToken: number;
  onReload: () => void;
  /** Count of entries currently visible in grid mode, so the toolbar can say so. */
  visibleCount: number;
}

export interface StageProps {
  entry: PreviewEntry | null;
  theme: ThemeName;
  viewport: ViewportPreset;
  zoom: number;
  reloadToken: number;
  onFrameReady: (id: string, info: { kind: "element" | "page"; title: string }) => void;
  onFrameError: (id: string, message: string) => void;
}

export interface GridProps {
  entries: PreviewEntry[];
  selectedId: string | null;
  theme: ThemeName;
  onSelect: (id: string) => void;
  /** Reports how many cells are currently mounted so the toolbar can show the cap. */
  onLiveCountChange?: (live: number) => void;
}
