import { ChevronLeft, ChevronRight, ExternalLink, Pause, Play } from "lucide-react";
import { useEffect, useRef, useState, type JSX } from "react";
import { inferBrowserTabKind } from "../browser/types";
import { stepArtifactVersion, type InlineViewportState } from "./inlineArtifactLifecycle";

export interface InlineArtifactVersion {
  id: string;
  title: string;
  subtitle: string;
  artifactPath: string;
  createdAt: number;
  versionId?: string;
}

interface StoredArtifactVersion {
  versionId: string;
  seq: number;
  relativePath: string;
  bytes: number;
  label: string;
  createdAt: number;
}

export interface InlineArtifactCardProps {
  projectId: string;
  versions: InlineArtifactVersion[];
  lifecycleState: InlineViewportState;
  onVisibilityChange?: (visible: boolean) => void;
  onTogglePause?: () => void;
  onDockToBrowser: (projectId: string, artifactPath: string) => void;
}

export function InlineArtifactCard({
  projectId,
  versions,
  lifecycleState,
  onVisibilityChange,
  onTogglePause,
  onDockToBrowser,
}: InlineArtifactCardProps): JSX.Element | null {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const visibilityCbRef = useRef(onVisibilityChange);
  visibilityCbRef.current = onVisibilityChange;
  const [storedVersions, setStoredVersions] = useState<StoredArtifactVersion[]>([]);
  const primaryPath = versions[versions.length - 1]?.artifactPath ?? "";
  const prevLenRef = useRef(versions.length);

  useEffect(() => {
    setStoredVersions([]);
    if (!projectId || !primaryPath) return;
    let cancelled = false;
    fetch(
      `/api/projects/${encodeURIComponent(projectId)}/artifact/versions?path=${encodeURIComponent(primaryPath)}`,
    )
      .then((res) => (res.ok ? res.json() : null))
      .then((data: { ok?: boolean; versions?: StoredArtifactVersion[] } | null) => {
        if (!cancelled) {
          setStoredVersions(data?.ok && Array.isArray(data.versions) ? data.versions : []);
        }
      })
      .catch(() => {
        if (!cancelled) setStoredVersions([]);
      });
    return () => {
      cancelled = true;
    };
  }, [projectId, primaryPath, versions.length]);

  const effectiveVersions: InlineArtifactVersion[] =
    storedVersions.length > versions.length
      ? storedVersions.map((sv) => ({
          id: `${primaryPath}:${sv.versionId}`,
          title: versions[versions.length - 1]?.title ?? primaryPath,
          subtitle: `${sv.label} (${sv.versionId})`,
          artifactPath: primaryPath,
          createdAt: sv.createdAt,
          versionId: sv.versionId,
        }))
      : versions.map((v, idx) => ({
          ...v,
          versionId: v.versionId ?? storedVersions[idx]?.versionId,
        }));

  const [versionIdx, setVersionIdx] = useState(() => Math.max(0, effectiveVersions.length - 1));

  useEffect(() => {
    const prevLen = prevLenRef.current;
    prevLenRef.current = effectiveVersions.length;
    setVersionIdx((prev) => {
      // Keep user pinned to the latest revision when async history hydrates or new versions arrive
      if (effectiveVersions.length > prevLen && prev >= Math.max(0, prevLen - 1)) {
        return effectiveVersions.length - 1;
      }
      return Math.max(0, Math.min(effectiveVersions.length - 1, prev));
    });
  }, [effectiveVersions.length]);

  useEffect(() => {
    const el = containerRef.current;
    if (!el || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(
      (entries) => {
        const entry = entries[0];
        if (entry) visibilityCbRef.current?.(entry.isIntersecting);
      },
      { threshold: 0.15 },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const step = stepArtifactVersion(effectiveVersions, versionIdx, 0);
  const active = step.current;
  if (!active) return null;

  const kind = inferBrowserTabKind(active.artifactPath);
  const versionQuery = active.versionId ? `&version=${encodeURIComponent(active.versionId)}` : "";
  const src = `/api/projects/${encodeURIComponent(projectId)}/artifact?path=${encodeURIComponent(active.artifactPath)}${versionQuery}`;
  const isLive = lifecycleState === "live";

  return (
    <div
      ref={containerRef}
      className="delivery-card inline-artifact-card"
      style={{ display: "flex", flexDirection: "column", gap: 8 }}
    >
      <div className="delivery-card-top" style={{ justifyContent: "space-between", flexWrap: "wrap", gap: 8 }}>
        <div
          className="inline-preview-copy"
          style={{ flexGrow: 1, flexShrink: 1, flexBasis: "min(40%, 180px)", minWidth: 0 }}
        >
          <span className="inline-preview-title">{active.title}</span>
          <span className="inline-preview-sub">{active.subtitle || active.artifactPath}</span>
        </div>

        <div
          style={{
            display: "flex",
            alignItems: "center",
            flexWrap: "wrap",
            justifyContent: "flex-end",
            gap: 6,
            marginLeft: "auto",
            minWidth: 0,
          }}
        >
          {step.total > 1 && (
            <div style={{ display: "inline-flex", alignItems: "center", gap: 2 }}>
              <button
                type="button"
                className="btn xs ghost"
                disabled={!step.hasPrev}
                aria-label="Previous version"
                onClick={() => setVersionIdx((idx) => Math.max(0, idx - 1))}
              >
                <ChevronLeft size={12} strokeWidth={1.6} />
              </button>
              <span className="mono-tag">{step.label}</span>
              <button
                type="button"
                className="btn xs ghost"
                disabled={!step.hasNext}
                aria-label="Next version"
                onClick={() => setVersionIdx((idx) => Math.min(effectiveVersions.length - 1, idx + 1))}
              >
                <ChevronRight size={12} strokeWidth={1.6} />
              </button>
            </div>
          )}

          <span className={`pill ${isLive ? "active" : ""}`}>
            {lifecycleState === "live"
              ? "Live"
              : lifecycleState === "docked"
                ? "Docked"
                : "Snapshot"}
          </span>

          {onTogglePause && lifecycleState !== "docked" && (
            <button
              type="button"
              className="btn xs ghost"
              aria-label={isLive ? "Pause preview" : "Resume preview"}
              onClick={onTogglePause}
              title={isLive ? "Pause preview" : "Resume preview"}
            >
              {isLive ? <Pause size={12} strokeWidth={1.6} /> : <Play size={12} strokeWidth={1.6} />}
            </button>
          )}

          <button
            type="button"
            className="btn xs"
            onClick={() => onDockToBrowser(projectId, active.artifactPath)}
          >
            <span>Dock in browser</span>
            <ExternalLink size={12} strokeWidth={1.6} />
          </button>
        </div>
      </div>

      {isLive && (
        <div
          style={{
            borderRadius: "var(--radius-sm)",
            border: "var(--hairline)",
            overflow: "hidden",
            background: "var(--bg-canvas)",
          }}
        >
          {kind === "image" && (
            <img
              src={src}
              alt={active.title}
              style={{ display: "block", maxWidth: "100%", maxHeight: 280, objectFit: "contain", margin: "0 auto" }}
            />
          )}
          {kind === "video" && (
            <video
              src={src}
              controls
              preload="metadata"
              style={{ display: "block", width: "100%", maxHeight: 280, background: "var(--bg-canvas)" }}
            >
              <track kind="captions" />
            </video>
          )}
          {kind === "pdf" && (
            <iframe
              title={`Inline PDF: ${active.title}`}
              src={src}
              style={{ width: "100%", height: 260, border: "none", display: "block" }}
            />
          )}
          {kind !== "image" && kind !== "video" && kind !== "pdf" && (
            <div style={{ padding: "8px 10px", fontSize: "var(--text-xs)", color: "var(--ink-secondary)" }}>
              Inline {kind} artifact ready: <code>{active.artifactPath}</code>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
