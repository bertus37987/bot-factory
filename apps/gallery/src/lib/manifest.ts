import type { ComponentType } from "react";

/** How a preview wants to be laid out inside its frame. */
export type PreviewKind = "element" | "page";

export interface PreviewMeta {
  /** Human label shown in the tree and header. Falls back to the file name. */
  title?: string;
  /** `element` is centred on a padded canvas, `page` fills the frame and scrolls. */
  kind?: PreviewKind;
  description?: string;
  tags?: string[];
}

export interface PreviewModule {
  default: ComponentType;
  meta?: PreviewMeta;
}

/** One row of the generated manifest. Shape is fixed by renderManifestModule(). */
export interface PreviewEntry {
  id: string;
  name: string;
  folder: string[];
  file: string;
  titleHint: string;
  load: () => Promise<PreviewModule>;
}

export interface FolderNode {
  kind: "folder";
  /** Last path segment, or "" for the synthetic root. */
  name: string;
  path: string;
  children: TreeNode[];
  previewCount: number;
}

export interface PreviewNode {
  kind: "preview";
  entry: PreviewEntry;
}

export type TreeNode = FolderNode | PreviewNode;

/**
 * Builds the folder tree. Folders sort before previews, both alphabetically, so the tree
 * order is stable across reloads and does not depend on filesystem order.
 */
export function buildTree(entries: PreviewEntry[]): TreeNode[] {
  const root: FolderNode = { kind: "folder", name: "", path: "", children: [], previewCount: 0 };

  for (const entry of entries) {
    let cursor = root;
    cursor.previewCount += 1;
    const segments = entry.folder;
    for (let index = 0; index < segments.length; index += 1) {
      const segment = segments[index];
      const path = segments.slice(0, index + 1).join("/");
      let next = cursor.children.find(
        (child): child is FolderNode => child.kind === "folder" && child.name === segment,
      );
      if (!next) {
        next = { kind: "folder", name: segment, path, children: [], previewCount: 0 };
        cursor.children.push(next);
      }
      next.previewCount += 1;
      cursor = next;
    }
    cursor.children.push({ kind: "preview", entry });
  }

  const sortChildren = (node: FolderNode): void => {
    node.children.sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === "folder" ? -1 : 1;
      const left = a.kind === "folder" ? a.name : a.entry.name;
      const right = b.kind === "folder" ? b.name : b.entry.name;
      return left.localeCompare(right, "en");
    });
    for (const child of node.children) {
      if (child.kind === "folder") sortChildren(child);
    }
  };
  sortChildren(root);

  return root.children;
}

/** Preview entries in tree order, so keyboard navigation matches what the eye sees. */
export function flattenTree(nodes: TreeNode[]): PreviewEntry[] {
  const out: PreviewEntry[] = [];
  const walk = (list: TreeNode[]): void => {
    for (const node of list) {
      if (node.kind === "folder") walk(node.children);
      else out.push(node.entry);
    }
  };
  walk(nodes);
  return out;
}

/**
 * Case-insensitive AND search over id, file, folder and title hint. Multiple words must
 * all match, which is what makes "atoms button" narrow instead of widen.
 */
export function filterEntries(entries: PreviewEntry[], query: string): PreviewEntry[] {
  const tokens = query
    .toLowerCase()
    .split(/\s+/)
    .filter((token) => token.length > 0);
  if (tokens.length === 0) return entries;
  return entries.filter((entry) => {
    const haystack = [entry.id, entry.file, entry.titleHint, entry.folder.join("/")].join(" ").toLowerCase();
    return tokens.every((token) => haystack.includes(token));
  });
}

/** Title shown for an entry: the loaded meta wins, then the static hint, then the name. */
export function displayTitle(entry: PreviewEntry, meta?: PreviewMeta | null): string {
  const fromMeta = meta?.title?.trim();
  if (fromMeta) return fromMeta;
  const hint = entry.titleHint.trim();
  if (hint) return hint;
  return entry.name;
}
