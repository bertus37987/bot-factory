import { useMemo, type JSX } from "react";
import { useLazyFrames } from "../lib/lazyMount";
import { displayTitle } from "../lib/manifest";
import type { GridProps } from "./contracts";
import { PreviewFrame } from "./PreviewFrame";

/**
 * Contact sheet of every filtered preview.
 *
 * Cells are always rendered, frames are not: useLazyFrames mounts a frame when the cell comes
 * near the scroll port and drops it once it is far out again, so the DOM cost of a 100-preview
 * gallery stays at the cap. Each cell keeps its own box whether or not its frame is mounted,
 * which is what stops the sheet from jumping as frames arrive.
 */
export function Grid({ entries, selectedId, theme, onSelect, onLiveCountChange }: GridProps): JSX.Element {
  const ids = useMemo(() => entries.map((entry) => entry.id), [entries]);
  const { live, register, attachRoot } = useLazyFrames(ids, { onLiveChange: onLiveCountChange });

  if (entries.length === 0) {
    return (
      <div className="gallery-grid gallery-grid-empty">
        <div className="gallery-empty">
          <p className="gallery-empty-title">No previews match</p>
          <p className="gallery-empty-hint">Clear the search to see the full list again.</p>
        </div>
      </div>
    );
  }

  return (
    <div className="gallery-grid">
      <ul className="gallery-grid-list" ref={attachRoot}>
        {entries.map((entry) => {
          const title = displayTitle(entry);
          const selected = entry.id === selectedId;
          const mounted = live.has(entry.id);
          return (
            <li className="gallery-cell" key={entry.id} data-selected={selected ? "true" : undefined}>
              <div className="gallery-cell-head">
                <span className="gallery-cell-title">{title}</span>
                <span className="gallery-cell-folder">{entry.folder.join(" / ") || "root"}</span>
              </div>
              <div
                className="gallery-cell-body"
                data-frame-id={entry.id}
                data-mounted={mounted ? "true" : "false"}
                ref={(element) => register(entry.id, element)}
              >
                {mounted ? (
                  <PreviewFrame className="gallery-cell-frame" entry={entry} theme={theme} zoom={1} thumbnail />
                ) : (
                  <span className="gallery-cell-queued" aria-hidden="true">
                    queued
                  </span>
                )}
              </div>
              <button
                type="button"
                className="gallery-cell-hit"
                aria-current={selected ? "true" : undefined}
                aria-label={`Select preview ${title}`}
                onClick={() => onSelect(entry.id)}
              />
            </li>
          );
        })}
      </ul>
    </div>
  );
}
