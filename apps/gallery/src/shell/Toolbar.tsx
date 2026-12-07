import type { JSX } from "react";
import { displayTitle } from "../lib/manifest";
import { VIEWPORTS, ZOOM_STEPS } from "../lib/viewports";
import "../styles/chrome.css";
import type { ToolbarProps } from "./contracts";

const ZOOM_EPSILON = 0.001;

export function Toolbar(props: ToolbarProps): JSX.Element {
  const {
    selected,
    theme,
    onThemeChange,
    viewport,
    onViewportChange,
    zoom,
    onStepZoom,
    onResetZoom,
    mode,
    onModeChange,
    status,
    onReload,
    visibleCount,
  } = props;

  const title = selected ? displayTitle(selected) : "No preview selected";
  const path = selected ? selected.file : "Pick a preview from the sidebar";
  const percent = Math.round(zoom * 100);
  const atMinZoom = zoom <= ZOOM_STEPS[0] + ZOOM_EPSILON;
  const atMaxZoom = zoom >= ZOOM_STEPS[ZOOM_STEPS.length - 1] - ZOOM_EPSILON;
  const nextTheme = theme === "dark" ? "light" : "dark";

  return (
    <header className="gc-toolbar">
      <div className="gc-identity">
        <h1 className="gc-title" title={title}>
          {title}
        </h1>
        <p className="gc-path" title={path}>
          {path}
        </p>
      </div>

      <div className="gc-controls">
        <fieldset className="gc-seg">
          <legend className="gc-sr-only">Layout mode</legend>
          <button
            type="button"
            className="gc-seg-btn"
            aria-pressed={mode === "single"}
            onClick={() => onModeChange("single")}
            title="One preview (g)"
          >
            Single
          </button>
          <button
            type="button"
            className="gc-seg-btn"
            aria-pressed={mode === "grid"}
            onClick={() => onModeChange("grid")}
            title="All previews (g)"
          >
            Grid
            {mode === "grid" && visibleCount > 0 ? (
              <span className="gallery-btn-badge">{visibleCount}</span>
            ) : null}
          </button>
        </fieldset>

        <span className="gc-select-wrap">
          <select
            className="gc-select"
            aria-label="Viewport width"
            value={viewport.id}
            onChange={(event) => onViewportChange(event.target.value)}
          >
            {VIEWPORTS.map((preset) => (
              <option key={preset.id} value={preset.id}>
                {preset.label}
              </option>
            ))}
          </select>
        </span>

        <fieldset className="gc-seg">
          <legend className="gc-sr-only">Zoom</legend>
          <button
            type="button"
            className="gc-seg-btn gc-seg-btn--symbol"
            aria-label="Zoom out"
            title="Zoom out"
            disabled={atMinZoom}
            onClick={() => onStepZoom(-1)}
          >
            -
          </button>
          <button
            type="button"
            className="gc-seg-btn gc-zoom-value"
            aria-label={`Reset zoom, currently ${percent} percent`}
            title="Reset zoom (0)"
            onClick={onResetZoom}
          >
            {percent}%
          </button>
          <button
            type="button"
            className="gc-seg-btn gc-seg-btn--symbol"
            aria-label="Zoom in"
            title="Zoom in"
            disabled={atMaxZoom}
            onClick={() => onStepZoom(1)}
          >
            +
          </button>
        </fieldset>

        <button
          type="button"
          className="gc-icon-btn"
          aria-label={`Switch to ${nextTheme} theme`}
          title={`Switch to ${nextTheme} theme (d)`}
          onClick={() => onThemeChange(nextTheme)}
        >
          <span className="gc-theme-glyph" aria-hidden="true" />
        </button>

        <button
          type="button"
          className="gc-icon-btn"
          aria-label="Reload preview"
          title="Reload preview (r)"
          disabled={!selected}
          onClick={onReload}
        >
          <span aria-hidden="true">{"\u21bb"}</span>
        </button>

        <span className="gallery-status-chip gc-chip" data-status={status}>
          {status}
        </span>
      </div>
    </header>
  );
}
