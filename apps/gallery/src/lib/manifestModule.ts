import { entries } from "virtual:gallery-manifest";
import type { PreviewEntry } from "./manifest";

/**
 * Single import point for the generated manifest.
 *
 * Everything that needs the preview list goes through here, so the virtual module is
 * referenced once and a missing plugin fails in one place instead of in every component.
 */
export const manifestEntries: PreviewEntry[] = entries;

export function findEntry(id: string | null | undefined): PreviewEntry | undefined {
  if (!id) return undefined;
  return manifestEntries.find((entry) => entry.id === id);
}

export type { PreviewEntry };
