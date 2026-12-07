import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

/**
 * Preview discovery.
 *
 * A preview is a file whose name ends in one of PREVIEW_SUFFIXES. Its id is the path
 * relative to its root with the suffix stripped, using forward slashes:
 *
 *   <root>/atoms/Buttons.preview.tsx  ->  "atoms/Buttons"
 *
 * Folders above the file become the folder tree. Everything here is pure so the rules
 * can be unit-tested without touching the filesystem; scanRoot() is the only fs part.
 */

export const PREVIEW_SUFFIXES = [".preview.tsx", ".preview.jsx", ".preview.ts"] as const;

const UNSAFE_DIRS = new Set(["node_modules", "dist", ".git", ".vite"]);

export interface DiscoveredPreview {
  /** Root-relative id, forward slashes, suffix stripped. */
  id: string;
  /** Last id segment. */
  name: string;
  /** Id segments before the name. */
  folder: string[];
  /** Root-relative path including the suffix, for display. */
  file: string;
  /** Absolute path on disk. */
  absolutePath: string;
}

export function toPosix(input: string): string {
  return input.replace(/\\/g, "/");
}

export function stripTrailingSlashes(input: string): string {
  return input.replace(/\/+$/, "");
}

/** Returns the matching suffix, or null when the file is not a preview. */
export function previewSuffix(file: string): string | null {
  const normalised = toPosix(file);
  for (const suffix of PREVIEW_SUFFIXES) {
    if (normalised.endsWith(suffix)) return suffix;
  }
  return null;
}

export function isPreviewFile(file: string): boolean {
  return previewSuffix(file) !== null;
}

/**
 * Root-relative id for a preview path. Returns null when the path is not a preview or
 * does not sit below `root` — a stray match outside the configured roots must never be
 * published with a guessed id.
 */
export function previewId(root: string, file: string): string | null {
  const suffix = previewSuffix(file);
  if (!suffix) return null;
  const base = stripTrailingSlashes(toPosix(root));
  const full = toPosix(file);
  const prefix = `${base}/`;
  if (!full.startsWith(prefix)) return null;
  const rel = full.slice(prefix.length);
  if (!rel || rel.startsWith("../")) return null;
  const withoutSuffix = rel.slice(0, -suffix.length);
  return withoutSuffix ? withoutSuffix : null;
}

export function describePreview(root: string, absolutePath: string): DiscoveredPreview | null {
  const suffix = previewSuffix(absolutePath);
  const id = previewId(root, absolutePath);
  if (!suffix || !id) return null;
  const segments = id.split("/");
  const name = segments[segments.length - 1] ?? id;
  return {
    id,
    name,
    folder: segments.slice(0, -1),
    file: `${id}${suffix}`,
    absolutePath: toPosix(absolutePath),
  };
}

/**
 * The specifier a generated manifest can `import()` for a file.
 *
 * Inside the Vite root it is a plain `/`-rooted URL, so Vite treats the preview as a
 * normal project module and hot-updates it. Outside the root it needs Vite's `/@fs/`
 * prefix, which is the only documented way to import a file above the serve root.
 */
export function toImportSpecifier(file: string, viteRoot: string): string {
  const base = stripTrailingSlashes(toPosix(viteRoot));
  const full = toPosix(file);
  if (full === base) return "/";
  if (full.startsWith(`${base}/`)) return `/${full.slice(base.length + 1)}`;
  return `/@fs/${full.replace(/^\/+/, "")}`;
}

/** Depth-first walk that keeps ordering deterministic and skips build/system folders. */
export function scanRoot(root: string): string[] {
  const found: string[] = [];
  const walk = (dir: string): void => {
    let names: string[];
    try {
      names = readdirSync(dir).sort();
    } catch {
      return;
    }
    for (const name of names) {
      const full = join(dir, name);
      let isDir = false;
      try {
        isDir = statSync(full).isDirectory();
      } catch {
        continue;
      }
      if (isDir) {
        if (UNSAFE_DIRS.has(name) || name.startsWith(".")) continue;
        walk(full);
        continue;
      }
      if (isPreviewFile(name)) found.push(toPosix(full));
    }
  };
  if (existsSync(root)) walk(root);
  return found;
}

export interface MetaHint {
  /** Best-effort `meta.title`, empty when the file does not declare one plainly. */
  title: string;
}

const META_BLOCK_PATTERN = /export\s+const\s+meta\b[^=]*=\s*\{/;
const TITLE_PATTERN = /(?:^|[\s,{])title\s*:\s*(["'`])((?:(?!\1).)*)\1/;

/**
 * Best-effort title hint, so the folder tree can show a human label without importing
 * every preview module. It never runs user code and never throws: when the file does not
 * declare a plain string title, the caller falls back to the derived filename.
 *
 * Deliberately not a parser. A title assembled at runtime, or one whose string contains
 * the opening quote character, is reported as absent rather than guessed.
 */
export function readMetaHint(absolutePath: string): MetaHint {
  try {
    const source = readFileSync(absolutePath, "utf8");
    const block = META_BLOCK_PATTERN.exec(source);
    if (!block) return { title: "" };
    // Bounded window: a `title:` far below the meta object belongs to some other code,
    // not to the preview descriptor.
    const afterBlock = source.slice(block.index + block[0].length, block.index + block[0].length + 800);
    const titleMatch = TITLE_PATTERN.exec(afterBlock);
    const title = titleMatch?.[2]?.trim() ?? "";
    return { title };
  } catch {
    return { title: "" };
  }
}

export function sortPreviews<T extends { id: string }>(previews: T[]): T[] {
  return [...previews].sort((a, b) => a.id.localeCompare(b.id, "en"));
}
