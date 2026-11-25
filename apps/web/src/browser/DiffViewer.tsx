import { ChevronDown, GitCompareArrows, RefreshCw } from "lucide-react";
import { useMemo, useRef, useState, type JSX } from "react";
import type { GitDiffResponse } from "@bot-factory/shared";

export interface DiffViewerProps {
  gitDiff: GitDiffResponse | null;
  onRefreshDiff: () => void;
}

const LARGE_PATCH_THRESHOLD = 1500;
const PATCH_PAGE_SIZE = 1000;

interface ParsedPatchLine {
  text: string;
  isAdd: boolean;
  isDel: boolean;
  isHunk: boolean;
  isMeta: boolean;
}

function parsePatchLine(line: string): ParsedPatchLine {
  const isAdd = line.startsWith("+") && !line.startsWith("+++");
  const isDel = line.startsWith("-") && !line.startsWith("---");
  const isHunk = line.startsWith("@@");
  const isMeta =
    line.startsWith("+++") || line.startsWith("---") || line.startsWith("diff ") || line.startsWith("index ");
  return { text: line, isAdd, isDel, isHunk, isMeta };
}

const STATUS_CODE: Record<string, string> = {
  modified: "M",
  added: "A",
  deleted: "D",
  untracked: "U",
  renamed: "R",
};

export function DiffViewer({ gitDiff, onRefreshDiff }: DiffViewerProps): JSX.Element {
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const [visibleLineCounts, setVisibleLineCounts] = useState<Record<string, number>>({});
  const fileRefs = useRef<Map<string, HTMLDivElement>>(new Map());

  const parsedPatches = useMemo(() => {
    const entries = (gitDiff?.files ?? []).map(
      (file) => [file.path, (file.patch ?? "").split("\n").map(parsePatchLine)] as const,
    );
    return new Map(entries);
  }, [gitDiff]);

  const toggle = (path: string) => {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  };

  const jumpToFile = (path: string) => {
    setCollapsed((prev) => {
      if (!prev.has(path)) return prev;
      const next = new Set(prev);
      next.delete(path);
      return next;
    });
    const el = fileRefs.current.get(path);
    if (el && typeof el.scrollIntoView === "function") {
      el.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  };

  const toggleAll = () => {
    if (!gitDiff || gitDiff.files.length === 0) return;
    if (collapsed.size >= gitDiff.files.length) {
      setCollapsed(new Set());
    } else {
      setCollapsed(new Set(gitDiff.files.map((f) => f.path)));
    }
  };

  const allCollapsed = Boolean(gitDiff && gitDiff.files.length > 0 && collapsed.size >= gitDiff.files.length);

  return (
    <div
      className="iab-diff-stage"
      style={{
        height: "100%",
        display: "flex",
        flexDirection: "column",
        overflow: "hidden",
        background: "var(--bg-canvas)",
      }}
    >
      {/* Sticky summary header */}
      <div
        className="iab-diff-meta"
        style={{
          flexShrink: 0,
          display: "flex",
          alignItems: "center",
          gap: 8,
          padding: "7px 14px",
          borderBottom: "1px solid var(--border-subtle)",
          background: "var(--bg-surface)",
          fontSize: "var(--text-xs)",
          color: "var(--ink-secondary)",
        }}
      >
        <GitCompareArrows size={13} strokeWidth={1.6} />
        {gitDiff ? (
          <>
            <span className="mono-tag" style={{ fontWeight: "var(--weight-semibold)", color: "var(--ink-primary)" }}>
              {gitDiff.branch}
            </span>
            <span>
              {gitDiff.filesChanged} {gitDiff.filesChanged === 1 ? "file" : "files"} changed
            </span>
            <span style={{ color: "var(--status-success-ink)", fontFamily: "var(--font-mono)", fontVariantNumeric: "tabular-nums" }}>
              +{gitDiff.insertions}
            </span>
            <span style={{ color: "var(--status-danger-ink)", fontFamily: "var(--font-mono)", fontVariantNumeric: "tabular-nums" }}>
              -{gitDiff.deletions}
            </span>
          </>
        ) : (
          <span style={{ color: "var(--ink-muted)" }}>No diff loaded</span>
        )}
        <span style={{ flex: 1 }} />
        {gitDiff && gitDiff.files.length > 1 && (
          <button type="button" className="btn xs ghost" onClick={toggleAll}>
            {allCollapsed ? "Expand all" : "Collapse all"}
          </button>
        )}
        <button type="button" className="btn xs" onClick={onRefreshDiff}>
          <RefreshCw size={11} strokeWidth={1.6} />
          <span>Refresh</span>
        </button>
      </div>

      {/* File jump bar */}
      {gitDiff && gitDiff.files.length > 0 && (
        <div
          className="iab-diff-jumpbar"
          style={{
            flexShrink: 0,
            display: "flex",
            alignItems: "center",
            gap: 6,
            padding: "6px 14px",
            borderBottom: "1px solid var(--border-hairline)",
            background: "var(--bg-canvas)",
            overflowX: "auto",
            scrollbarWidth: "thin",
          }}
        >
          {gitDiff.files.map((f) => {
            const shortName = f.path.split("/").pop() ?? f.path;
            return (
              <button
                key={f.path}
                type="button"
                className="btn xs"
                title={f.path}
                onClick={() => jumpToFile(f.path)}
                style={{
                  background: "var(--bg-surface)",
                  fontFamily: "var(--font-mono)",
                  gap: 5,
                }}
              >
                <span
                  style={{
                    color:
                      f.status === "added" || f.status === "untracked"
                        ? "var(--status-success-ink)"
                        : f.status === "deleted"
                          ? "var(--status-danger-ink)"
                          : "var(--accent-orange-ink)",
                    fontWeight: "var(--weight-semibold)",
                  }}
                >
                  {STATUS_CODE[f.status] ?? f.status}
                </span>
                <span>{shortName}</span>
                <span style={{ color: "var(--status-success-ink)" }}>+{f.added}</span>
                <span style={{ color: "var(--status-danger-ink)" }}>-{f.removed}</span>
              </button>
            );
          })}
        </div>
      )}

      {/* Scrollable patches list */}
      <div style={{ flex: 1, minHeight: 0, overflowY: "auto" }}>
        {!gitDiff && (
          <div style={{ padding: 24, color: "var(--ink-muted)", fontSize: "var(--text-sm)", textAlign: "center" }}>
            Click Refresh to load the workspace Git diff against HEAD.
          </div>
        )}

        {gitDiff && gitDiff.files.length === 0 && (
          <div style={{ padding: 24, color: "var(--ink-muted)", fontSize: "var(--text-sm)", textAlign: "center" }}>
            Working tree is clean — no changes against HEAD.
          </div>
        )}

        {gitDiff?.files.map((f) => {
          const isCollapsed = collapsed.has(f.path);
          const patchLines = parsedPatches.get(f.path) ?? [];
          const visibleLineCount = visibleLineCounts[f.path] ?? PATCH_PAGE_SIZE;
          const isLargePatch = patchLines.length > LARGE_PATCH_THRESHOLD;
          const visiblePatchLines = isLargePatch ? patchLines.slice(0, visibleLineCount) : patchLines;
          return (
            <div
              key={f.path}
              ref={(el) => {
                if (el) fileRefs.current.set(f.path, el);
                else fileRefs.current.delete(f.path);
              }}
              className="iab-diff-file"
              style={{ borderBottom: "1px solid var(--border-hairline)" }}
            >
              <button
                type="button"
                className="iab-diff-file-head"
                aria-expanded={!isCollapsed}
                onClick={() => toggle(f.path)}
                style={{
                  display: "flex",
                  alignItems: "center",
                  gap: 8,
                  width: "100%",
                  textAlign: "left",
                  padding: "7px 14px",
                  border: "none",
                  background: "var(--bg-surface)",
                  cursor: "pointer",
                  fontFamily: "var(--font-mono)",
                  fontSize: "var(--text-xs)",
                  color: "var(--ink-primary)",
                }}
              >
                <ChevronDown
                  size={12}
                  strokeWidth={1.8}
                  style={{
                    transform: isCollapsed ? "rotate(-90deg)" : "none",
                    transition: "transform var(--duration-fast) var(--ease-out-quiet)",
                    color: "var(--ink-muted)",
                    flexShrink: 0,
                  }}
                />
                <span
                  className="mono-tag"
                  style={{
                    fontSize: "var(--text-2xs)",
                    color:
                      f.status === "added" || f.status === "untracked"
                        ? "var(--status-success-ink)"
                        : f.status === "deleted"
                          ? "var(--status-danger-ink)"
                          : "var(--ink-secondary)",
                  }}
                >
                  {STATUS_CODE[f.status] ?? f.status}
                </span>
                <span style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{f.path}</span>
                <span style={{ flex: 1 }} />
                <span style={{ color: "var(--status-success-ink)", fontFamily: "var(--font-mono)", fontSize: "var(--text-2xs)" }}>
                  +{f.added}
                </span>
                <span style={{ color: "var(--status-danger-ink)", fontFamily: "var(--font-mono)", fontSize: "var(--text-2xs)" }}>
                  -{f.removed}
                </span>
              </button>
              {!isCollapsed && f.patch && (
                <>
                <pre
                  className="iab-diff-patch"
                  style={{
                    margin: 0,
                    padding: "6px 0",
                    fontFamily: "var(--font-mono)",
                    fontSize: "var(--text-2xs)",
                    lineHeight: 1.55,
                    overflowX: "auto",
                    background: "var(--bg-canvas)",
                  }}
                >
                  {visiblePatchLines.map((line, i) => {
                    return (
                      <div
                        key={i}
                        className={`iab-diff-line ${line.isAdd ? "add" : line.isDel ? "del" : line.isHunk ? "hunk" : ""}`}
                        style={{
                          padding: "0 14px",
                          whiteSpace: "pre",
                          background: line.isAdd
                            ? "var(--status-success-bg)"
                            : line.isDel
                              ? "var(--status-danger-bg)"
                              : line.isHunk
                                ? "var(--status-active-bg)"
                                : "transparent",
                          color: line.isAdd
                            ? "var(--status-success-ink)"
                            : line.isDel
                              ? "var(--status-danger-ink)"
                              : line.isHunk
                                ? "var(--status-active-ink)"
                                : line.isMeta
                                  ? "var(--ink-faint)"
                                  : "var(--ink-secondary)",
                        }}
                      >
                        {line.text.length === 0 ? " " : line.text}
                      </div>
                    );
                  })}
                </pre>
                {patchLines.length > LARGE_PATCH_THRESHOLD && visibleLineCount < patchLines.length && (
                  <div
                    style={{
                      display: "flex",
                      justifyContent: "center",
                      gap: 8,
                      padding: "8px 12px 12px",
                      borderTop: "1px solid var(--border-hairline)",
                      background: "var(--bg-surface)",
                    }}
                  >
                    <button
                      type="button"
                      className="btn xs"
                      onClick={() =>
                        setVisibleLineCounts((counts) => ({
                          ...counts,
                          [f.path]: Math.min(patchLines.length, visibleLineCount + PATCH_PAGE_SIZE),
                        }))
                      }
                    >
                      Load 1000 more lines
                    </button>
                    <button
                      type="button"
                      className="btn xs ghost"
                      onClick={() => setVisibleLineCounts((counts) => ({ ...counts, [f.path]: patchLines.length }))}
                    >
                      Show all {patchLines.length.toLocaleString()} lines
                    </button>
                  </div>
                )}
                </>
              )}
              {!isCollapsed && !f.patch && (
                <div style={{ padding: "8px 14px", color: "var(--ink-faint)", fontSize: "var(--text-2xs)" }}>
                  No text patch preview available (binary or oversized file).
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
