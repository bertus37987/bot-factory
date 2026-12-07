import type { CSSProperties, JSX } from "react";
import { displayTitle, type TreeNode } from "../lib/manifest";

export interface FolderTreeProps {
  /** Already filtered by the search box and grouped by buildTree(). */
  nodes: TreeNode[];
  /** Folder paths that are closed. Owned by App, never copied here. */
  collapsedFolders: ReadonlySet<string>;
  onToggleFolder: (path: string) => void;
  selectedId: string | null;
  onSelect: (id: string) => void;
  /** Lets the sidebar hold a handle on each preview row so it can reveal the selection. */
  onRowRef?: (id: string, element: HTMLButtonElement | null) => void;
}

const ROW_PADDING = 12;
const INDENT_STEP = 14;

function folderStyle(depth: number): CSSProperties {
  return { paddingInlineStart: `${ROW_PADDING + depth * INDENT_STEP}px` };
}

function previewStyle(depth: number): CSSProperties {
  // Preview rows clear the chevron column so they line up under the folder label.
  return { paddingInlineStart: `${ROW_PADDING + depth * INDENT_STEP + INDENT_STEP}px` };
}

/**
 * Nested preview tree.
 *
 * Plain nested lists instead of an ARIA tree: j/k already owns arrow navigation in App,
 * and a tree widget that does not answer to arrow keys is worse for screen readers than
 * lists whose folder buttons expose aria-expanded.
 */
export function FolderTree(props: FolderTreeProps): JSX.Element {
  return <ul className="gc-list">{renderNodes(props.nodes, 0, props)}</ul>;
}

function renderNodes(nodes: TreeNode[], depth: number, props: FolderTreeProps): JSX.Element[] {
  return nodes.map((node) => {
    if (node.kind === "folder") {
      const collapsed = props.collapsedFolders.has(node.path);
      return (
        <li key={`folder:${node.path}`} className="gc-item gc-item--folder">
          <button
            type="button"
            className="gc-row gc-row--folder"
            style={folderStyle(depth)}
            aria-expanded={!collapsed}
            onClick={() => props.onToggleFolder(node.path)}
            title={node.path}
          >
            <span className="gc-chevron" data-collapsed={collapsed ? "true" : undefined} aria-hidden="true" />
            <span className="gc-row-label">{node.name}</span>
            <span className="gc-row-count">
              {node.previewCount}
              <span className="gc-sr-only"> previews</span>
            </span>
          </button>
          {collapsed ? null : <ul className="gc-list">{renderNodes(node.children, depth + 1, props)}</ul>}
        </li>
      );
    }

    const { entry } = node;
    const selected = entry.id === props.selectedId;
    return (
      <li key={`preview:${entry.id}`} className="gc-item">
        <button
          type="button"
          ref={(element) => {
            props.onRowRef?.(entry.id, element);
          }}
          className="gc-row gc-row--preview"
          style={previewStyle(depth)}
          aria-current={selected ? "true" : undefined}
          onClick={() => props.onSelect(entry.id)}
          title={entry.file}
        >
          <span className="gc-row-label">{displayTitle(entry)}</span>
        </button>
      </li>
    );
  });
}
