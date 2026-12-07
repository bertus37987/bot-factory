import { useCallback, useEffect, useRef, useState } from "react";

/**
 * 16 covers a full 1440-wide contact sheet (about 12 cells) plus a row of headroom, so the
 * cap only ever trims cells nobody can see, while a 100-cell sheet still costs 16 frames.
 */
export const MAX_LIVE_FRAMES = 16;

/** How far outside the scroll port a cell mounts ahead of scrolling into it, in pixels. */
const APPROACH_MARGIN_PX = 480;

/** One threshold per quarter of visibility, so the anchor can tell "in view" from "centred". */
const VISIBILITY_THRESHOLDS = [0, 0.25, 0.5, 0.75, 1];

export interface LiveSetInput {
  /** Every cell, in the order they are displayed. Also the universe the result is drawn from. */
  ids: readonly string[];
  live: ReadonlySet<string>;
  /** Cells intersecting the scroll port plus the approach margin. */
  near: ReadonlySet<string>;
  /** Display index closest to the middle of the scroll port; the cap admits around it first. */
  anchor: number;
  cap: number;
}

/**
 * Next set of mounted cells.
 *
 * Three rules, in order: a cell already mounted stays mounted while it is near, so a small
 * scroll does not reload a frame the user just looked at; a cell that scrolled far out is
 * dropped; new cells are admitted nearest-first from the anchor until the cap is reached.
 * The result is always in display order, which keeps it comparable across renders.
 */
export function planLiveSet({ ids, live, near, anchor, cap }: LiveSetInput): Set<string> {
  const limit = Number.isFinite(cap) ? Math.max(0, Math.floor(cap)) : 0;
  const chosen = new Set<string>();
  if (limit === 0) return chosen;

  const order = new Map<string, number>();
  ids.forEach((id, index) => {
    order.set(id, index);
  });

  for (const id of ids) {
    if (chosen.size >= limit) break;
    if (near.has(id) && live.has(id)) chosen.add(id);
  }

  const candidates = ids.filter((id) => near.has(id) && !chosen.has(id));
  const distanceFrom = (id: string): number => Math.abs((order.get(id) ?? 0) - anchor);
  candidates.sort((left, right) => {
    const byDistance = distanceFrom(left) - distanceFrom(right);
    if (byDistance !== 0) return byDistance;
    return (order.get(left) ?? 0) - (order.get(right) ?? 0);
  });

  for (const id of candidates) {
    if (chosen.size >= limit) break;
    chosen.add(id);
  }

  const ordered = new Set<string>();
  for (const id of ids) {
    if (chosen.has(id)) ordered.add(id);
  }
  return ordered;
}

export function sameIds(left: ReadonlySet<string>, right: ReadonlySet<string>): boolean {
  if (left === right) return true;
  if (left.size !== right.size) return false;
  for (const id of left) {
    if (!right.has(id)) return false;
  }
  return true;
}

/** Highest measured visibility wins, ties go to the earlier cell, nothing measured means top. */
export function pickAnchor(ids: readonly string[], ratios: ReadonlyMap<string, number>): number {
  let anchor = 0;
  let best = -1;
  ids.forEach((id, index) => {
    const ratio = ratios.get(id);
    if (ratio === undefined || ratio <= best) return;
    best = ratio;
    anchor = index;
  });
  return anchor;
}

export interface LazyFramesOptions {
  cap?: number;
  onLiveChange?: (live: number) => void;
}

export interface LazyFrames {
  live: ReadonlySet<string>;
  /** Ref callback for a cell; pass null when it unmounts. */
  register: (id: string, element: HTMLElement | null) => void;
  /**
   * Ref callback for the scroll port.
   *
   * A callback, not a ref object: React attaches child refs before parent refs, so a ref
   * object is still `null` while the cells register. Measured here — the observer was
   * rooted at the viewport, not at the scroll container, and nothing said so. With the
   * current full-height grid the two roots behave the same, so this is correctness of
   * intent rather than a fix for a visible defect.
   */
  attachRoot: (element: HTMLElement | null) => void;
}

/**
 * Viewport-triggered mounting for a list of frames.
 *
 * One IntersectionObserver watches every cell, so the cost of watching 100 cells is one
 * callback set instead of 100 observer objects. The observer only records what is near;
 * planLiveSet decides what is actually mounted.
 */
export function useLazyFrames(ids: readonly string[], options: LazyFramesOptions): LazyFrames {
  const { cap = MAX_LIVE_FRAMES, onLiveChange } = options;
  const [rootElement, setRootElement] = useState<HTMLElement | null>(null);
  const elements = useRef(new Map<string, HTMLElement>());
  const near = useRef(new Set<string>());
  const ratios = useRef(new Map<string, number>());
  const observer = useRef<IntersectionObserver | null>(null);
  const [live, setLive] = useState<ReadonlySet<string>>(() => new Set<string>());

  const flush = useCallback(() => {
    const anchor = pickAnchor(ids, ratios.current);
    setLive((previous) => {
      const next = planLiveSet({ ids, live: previous, near: near.current, anchor, cap });
      return sameIds(previous, next) ? previous : next;
    });
  }, [ids, cap]);

  const flushRef = useRef(flush);
  flushRef.current = flush;

  const reportRef = useRef(onLiveChange);
  reportRef.current = onLiveChange;

  const handleEntries = useCallback((entries: IntersectionObserverEntry[]) => {
    for (const entry of entries) {
      const id = (entry.target as HTMLElement).dataset.frameId;
      if (!id) continue;
      if (entry.isIntersecting) {
        near.current.add(id);
        ratios.current.set(id, entry.intersectionRatio);
      } else {
        near.current.delete(id);
        ratios.current.delete(id);
      }
    }
    flushRef.current();
  }, []);

  /**
   * One observer for every cell, re-created only when the scroll port changes.
   *
   * The root is not stable for the component's lifetime: the empty state unmounts the
   * scroll container and clearing the search mounts a new one, so an observer that kept
   * the old element would measure against a detached node.
   */
  useEffect(() => {
    const instance = new IntersectionObserver(handleEntries, {
      root: rootElement,
      rootMargin: `${APPROACH_MARGIN_PX}px 0px`,
      threshold: VISIBILITY_THRESHOLDS,
    });
    observer.current = instance;
    for (const element of elements.current.values()) instance.observe(element);
    return () => {
      instance.disconnect();
      observer.current = null;
      near.current.clear();
      ratios.current.clear();
    };
  }, [rootElement, handleEntries]);

  useEffect(() => {
    flush();
  }, [flush]);

  const register = useCallback((id: string, element: HTMLElement | null) => {
    const previous = elements.current.get(id);
    if (previous === element) return;
    if (previous) observer.current?.unobserve(previous);
    if (!element) {
      elements.current.delete(id);
      near.current.delete(id);
      ratios.current.delete(id);
      return;
    }
    elements.current.set(id, element);
    observer.current?.observe(element);
  }, []);

  useEffect(() => {
    reportRef.current?.(live.size);
  }, [live]);

  const attachRoot = useCallback((element: HTMLElement | null) => {
    setRootElement(element);
  }, []);

  return { live, register, attachRoot };
}
