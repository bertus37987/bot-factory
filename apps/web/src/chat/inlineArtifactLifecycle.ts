export const MAX_ACTIVE_INLINE_VIEWPORTS = 2;

export type InlineViewportState = "live" | "frozen_snapshot" | "docked";

export interface InlineViewportEntry {
  id: string;
  visible: boolean;
  pausedByUser: boolean;
  docked: boolean;
  lastActivatedAt: number;
}

/**
 * Performance-Adaptive Inline Artifact Lifecycle:
 * Keeps at most `maxActive` visible, unpaused, non-docked inline viewports live
 * simultaneously (preferring the most recently activated/visible ones). All
 * others automatically freeze into lightweight static snapshots (0% idle GPU/CPU).
 */
export function computeInlineViewportStates(
  entries: InlineViewportEntry[],
  maxActive = MAX_ACTIVE_INLINE_VIEWPORTS,
): Record<string, InlineViewportState> {
  const cap = Math.max(1, Math.trunc(maxActive));
  const result: Record<string, InlineViewportState> = {};

  const liveCandidates = entries
    .filter((e) => !e.docked && !e.pausedByUser && e.visible)
    .sort((a, b) => b.lastActivatedAt - a.lastActivatedAt);

  const liveSet = new Set(liveCandidates.slice(0, cap).map((e) => e.id));

  for (const entry of entries) {
    if (entry.docked) {
      result[entry.id] = "docked";
    } else if (liveSet.has(entry.id)) {
      result[entry.id] = "live";
    } else {
      result[entry.id] = "frozen_snapshot";
    }
  }
  return result;
}

export interface ArtifactVersionStep<T> {
  index: number;
  total: number;
  label: string;
  current: T | null;
  hasPrev: boolean;
  hasNext: boolean;
}

export function stepArtifactVersion<T>(versions: T[], currentIndex: number, delta = 0): ArtifactVersionStep<T> {
  if (versions.length === 0) {
    return { index: 0, total: 0, label: "v0 / 0", current: null, hasPrev: false, hasNext: false };
  }
  const safeBase = Number.isFinite(currentIndex) ? Math.trunc(currentIndex) : versions.length - 1;
  const clamped = Math.max(0, Math.min(versions.length - 1, safeBase + Math.trunc(delta)));
  return {
    index: clamped,
    total: versions.length,
    label: `v${clamped + 1} / v${versions.length}`,
    current: versions[clamped] ?? null,
    hasPrev: clamped > 0,
    hasNext: clamped < versions.length - 1,
  };
}
