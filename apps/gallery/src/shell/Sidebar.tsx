import { useCallback, useEffect, useMemo, useRef, type JSX } from "react";
import { buildTree, type PreviewEntry } from "../lib/manifest";
import "../styles/chrome.css";
import type { SidebarProps } from "./contracts";
import { FolderTree } from "./FolderTree";

/** Every folder above a preview, shallowest first, as buildTree() path keys. */
function ancestorsOf(entry: PreviewEntry): string[] {
  return entry.folder.map((_segment, index) => entry.folder.slice(0, index + 1).join("/"));
}

export function Sidebar(props: SidebarProps): JSX.Element {
  const {
    entries,
    totalCount,
    query,
    onQueryChange,
    selectedId,
    onSelect,
    collapsedFolders,
    onToggleFolder,
    searchInputRef,
  } = props;

  const tree = useMemo(() => buildTree(entries), [entries]);
  const rows = useRef(new Map<string, HTMLButtonElement>());
  const reveal = useRef<{ id: string | null; opened: Set<string>; settled: boolean }>({
    id: null,
    opened: new Set<string>(),
    settled: false,
  });

  const registerRow = useCallback((id: string, element: HTMLButtonElement | null) => {
    if (element) rows.current.set(id, element);
    else rows.current.delete(id);
  }, []);

  const selected = useMemo(
    () => (selectedId ? (entries.find((entry) => entry.id === selectedId) ?? null) : null),
    [entries, selectedId],
  );

  // Selection can land inside closed folders, because App walks the flat order rather
  // than the visible one. Open one hidden ancestor per pass, since a chain needs several
  // passes, then stop: once the selection has been shown, a folder the reader folds shut
  // stays shut.
  useEffect(() => {
    if (!selected) return;
    if (reveal.current.id !== selected.id) {
      reveal.current = { id: selected.id, opened: new Set<string>(), settled: false };
    }

    const hidden = ancestorsOf(selected).filter((path) => collapsedFolders.has(path));
    if (hidden.length > 0 && !reveal.current.settled) {
      const target = hidden[0];
      if (reveal.current.opened.has(target)) return;
      reveal.current.opened.add(target);
      onToggleFolder(target);
      return;
    }

    reveal.current.settled = true;
    if (hidden.length === 0) rows.current.get(selected.id)?.scrollIntoView({ block: "nearest" });
  }, [selected, collapsedFolders, onToggleFolder]);

  const searching = query.trim().length > 0;
  const countLabel = searching
    ? `${entries.length} of ${totalCount} previews`
    : `${totalCount} ${totalCount === 1 ? "preview" : "previews"}`;

  return (
    <aside className="gc-sidebar" aria-label="Previews">
      <div className="gc-brand">
        <span className="gc-brand-name">Gallery</span>
        <span className="gc-brand-count">{totalCount}</span>
      </div>

      <div className="gc-search">
        <div className="gc-search-field">
          <input
            ref={searchInputRef}
            className="gc-search-input"
            type="search"
            value={query}
            onChange={(event) => onQueryChange(event.target.value)}
            placeholder="Search previews"
            aria-label="Search previews"
            autoComplete="off"
            spellCheck={false}
          />
          {searching ? (
            <button
              type="button"
              className="gc-search-clear"
              aria-label="Clear search"
              title="Clear search"
              onClick={() => onQueryChange("")}
            >
              <span aria-hidden="true">&times;</span>
            </button>
          ) : (
            <span className="gc-kbd" aria-hidden="true">
              /
            </span>
          )}
        </div>
        <p className="gc-search-count" aria-live="polite">
          {countLabel}
        </p>
      </div>

      {totalCount === 0 ? (
        <div className="gc-empty">
          <p className="gc-empty-title">No previews yet</p>
          <p className="gc-empty-body">Add a *.preview.tsx file under previews/ and it appears in this tree.</p>
          <code className="gc-empty-code">previews/atoms/Button.preview.tsx</code>
        </div>
      ) : entries.length === 0 ? (
        <div className="gc-empty">
          <p className="gc-empty-title">No matches</p>
          <p className="gc-empty-body">
            None of the {totalCount} previews match &ldquo;{query.trim()}&rdquo;.
          </p>
          <button type="button" className="gallery-btn gc-empty-action" onClick={() => onQueryChange("")}>
            Clear search
          </button>
        </div>
      ) : (
        <div className="gc-tree">
          <FolderTree
            nodes={tree}
            collapsedFolders={collapsedFolders}
            onToggleFolder={onToggleFolder}
            selectedId={selectedId}
            onSelect={onSelect}
            onRowRef={registerRow}
          />
        </div>
      )}
    </aside>
  );
}
