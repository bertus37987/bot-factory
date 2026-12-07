import type { JSX } from "react";
import type { StageProps } from "./contracts";
import { PreviewFrame } from "./PreviewFrame";
import "../styles/stage.css";

/**
 * Single-preview canvas.
 *
 * The key carries the entry and the reload token and nothing else: a new theme or zoom has
 * to reach the running document through postMessage, not through a remount.
 */
export function Stage(props: StageProps): JSX.Element {
  const { entry, theme, viewport, zoom, reloadToken, onFrameReady, onFrameError } = props;

  if (!entry) {
    return (
      <section className="gallery-stage gallery-stage-empty" aria-label="Preview stage">
        <div className="gallery-empty">
          <p className="gallery-empty-title">Nothing selected</p>
          <p className="gallery-empty-hint">
            Choose a preview from the list, or press <kbd>/</kbd> to search.
          </p>
        </div>
      </section>
    );
  }

  const width = viewport.width;

  return (
    <section className="gallery-stage" aria-label="Preview stage" data-viewport={viewport.id}>
      <div className="gallery-stage-scroll">
        <div
          className="gallery-canvas"
          data-width={width === null ? "fluid" : "fixed"}
          style={width === null ? undefined : { width: `${width}px` }}
        >
          <PreviewFrame
            key={`${entry.id}:${reloadToken}`}
            entry={entry}
            theme={theme}
            zoom={zoom}
            onFrameReady={onFrameReady}
            onFrameError={onFrameError}
          />
        </div>
      </div>
    </section>
  );
}
