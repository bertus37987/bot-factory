import { useCallback, useLayoutEffect, useRef, useState } from "react";

export function useFollowLatest() {
  const viewportRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const followRef = useRef(true);
  const rafRef = useRef<number | null>(null);
  const [following, setFollowing] = useState(true);

  useLayoutEffect(() => {
    const viewport = viewportRef.current;
    const content = contentRef.current;
    if (!viewport || !content) return;

    const applyFollow = () => {
      rafRef.current = null;
      if (followRef.current && viewport.clientHeight) {
        viewport.scrollTop = viewport.scrollHeight;
      }
    };

    const scheduleFollow = () => {
      if (!followRef.current || !viewport.clientHeight) return;
      if (typeof requestAnimationFrame === "function") {
        if (rafRef.current === null) {
          rafRef.current = requestAnimationFrame(applyFollow);
        }
      } else {
        applyFollow();
      }
    };

    const onScroll = () => {
      if (!viewport.clientHeight) return;
      const nextFollow = viewport.scrollHeight - viewport.clientHeight - viewport.scrollTop < 56;
      if (nextFollow !== followRef.current) {
        followRef.current = nextFollow;
        setFollowing(nextFollow);
      }
    };

    const observer = new ResizeObserver(scheduleFollow);
    observer.observe(viewport);
    observer.observe(content);
    viewport.addEventListener("scroll", onScroll, { passive: true });
    applyFollow();
    return () => {
      if (rafRef.current !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(rafRef.current);
        rafRef.current = null;
      }
      observer.disconnect();
      viewport.removeEventListener("scroll", onScroll);
    };
  }, []);

  const jumpToLatest = useCallback(() => {
    const viewport = viewportRef.current;
    if (viewport) {
      viewport.scrollTop = viewport.scrollHeight;
      viewport.focus({ preventScroll: true });
    }
    followRef.current = true;
    setFollowing(true);
  }, []);

  return { viewportRef, contentRef, following, jumpToLatest };
}
