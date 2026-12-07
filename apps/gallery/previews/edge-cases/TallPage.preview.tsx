import type { PreviewMeta } from "@gallery/lib/manifest";

export const meta: PreviewMeta = {
  title: "Tall page: full release history",
  kind: "page",
  description: "About 4200px of release notes with a sticky header, to prove the frame owns its own scroll.",
  tags: ["edge-cases", "page", "scroll"],
};

const TOPICS = [
  "Gallery shell",
  "Daemon reconnect",
  "Ledger export",
  "Prompt cache",
  "Verification fleet",
  "Studio layout",
];

const CHANGES = [
  "Retry budget is now per-spec instead of per-suite, so one flaky test cannot drain a run.",
  "Disconnects shorter than two seconds no longer restart the stream.",
  "CSV export keeps the original column order and no longer quotes empty cells.",
  "Cached prefixes are dropped after a model switch instead of being reused.",
  "The verifier reports skipped specs separately from passing ones.",
  "Sidebar width is remembered per workspace rather than per browser.",
  "Long preview ids are truncated in the tree but kept whole in the url.",
  "A failed iframe now shows the error message instead of a blank rectangle.",
  "Theme changes are posted into an open frame, so previews stop reloading.",
  "Grid mode caps live frames at sixteen and queues the rest.",
  "Search matches folder names, so a product area can be reached by typing it.",
  "Run logs stream in 500 line batches to keep the reader responsive.",
  "Invoice downloads use a signed link that expires after ten minutes.",
  "A stopped daemon now surfaces as one banner instead of one per request.",
  "Keyboard focus returns to the tree after a preview is closed.",
  "The ledger rounds to cents before summing, not after.",
];

// Notes are their own pool so a note never repeats the summary of a nearby entry.
const NOTES = [
  "No migration needed for existing workspaces.",
  "One index added on run_id; the first start after upgrading is slower.",
  "Old config keys keep working until 1.0.",
  "Only affects runs started after the upgrade.",
  "Rollback is a single image tag, no data change.",
  "Costs about 40ms per run on the first call.",
  "Applies to new sessions only.",
  "No action required.",
];

const RELEASES = Array.from({ length: 40 }, (_, index) => {
  const month = index < 28 ? "02" : "01";
  const day = index < 28 ? 28 - index : 59 - index;
  return {
    version: `0.9.${40 - index}`,
    date: `2026-${month}-${String(day).padStart(2, "0")}`,
    topic: TOPICS[index % TOPICS.length],
    summary: CHANGES[index % CHANGES.length],
    note: index % 3 === 0 ? NOTES[index % NOTES.length] : null,
  };
});

export default function TallPagePreview() {
  return (
    <div style={{ minHeight: "100%", paddingBottom: 48 }}>
      <header
        style={{
          position: "sticky",
          top: 0,
          zIndex: 2,
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 16,
          padding: "12px 24px",
          borderBottom: "1px solid var(--f-border)",
          background: "var(--f-bg)",
        }}
      >
        <div style={{ display: "flex", alignItems: "baseline", gap: 10, minWidth: 0 }}>
          <strong style={{ fontSize: 13.5 }}>Release history</strong>
          <span style={{ fontFamily: "var(--f-mono)", fontSize: 10.5, color: "var(--f-ink-muted)", whiteSpace: "nowrap" }}>
            40 releases
          </span>
        </div>
        <span style={{ fontFamily: "var(--f-mono)", fontSize: 10.5, color: "var(--f-ink-muted)", whiteSpace: "nowrap" }}>
          newest first
        </span>
      </header>

      <div style={{ maxWidth: 860, margin: "0 auto", padding: "20px 24px" }}>
        <h1 style={{ margin: "0 0 4px", fontSize: 24, fontWeight: 600, letterSpacing: "-0.02em" }}>Everything that shipped</h1>
        <p style={{ margin: "0 0 24px", fontSize: 13, color: "var(--f-ink-muted)", maxWidth: 560, lineHeight: 1.55 }}>
          One entry per release, newest first. The page is deliberately long: it exists so a scrolling preview can be
          judged without inventing content, and so a four thousand pixel document can be checked for jank.
        </p>

        <ol style={{ margin: 0, padding: 0, listStyle: "none", borderLeft: "1px solid var(--f-border)" }}>
          {RELEASES.map((release) => (
            <li
              key={release.version}
              style={{
                position: "relative",
                padding: "0 0 26px 22px",
                borderBottom: "1px solid color-mix(in srgb, var(--f-border) 45%, transparent)",
                marginBottom: 22,
              }}
            >
              <span
                aria-hidden="true"
                style={{
                  position: "absolute",
                  left: -4,
                  top: 5,
                  width: 7,
                  height: 7,
                  borderRadius: "50%",
                  background: release.version === "0.9.28" ? "#d97a35" : "var(--f-border)",
                  border: "1px solid var(--f-bg)",
                }}
              />
              <div style={{ display: "flex", alignItems: "baseline", gap: 10, flexWrap: "wrap" }}>
                <span style={{ fontFamily: "var(--f-mono)", fontSize: 12, fontWeight: 600 }}>{release.version}</span>
                <span style={{ fontFamily: "var(--f-mono)", fontSize: 10.5, color: "var(--f-ink-muted)" }}>{release.date}</span>
                <span style={{ fontSize: 11.5, color: "var(--f-ink-muted)" }}>{release.topic}</span>
              </div>
              <p style={{ margin: "6px 0 0", fontSize: 12.5, lineHeight: 1.55, maxWidth: 620 }}>{release.summary}</p>
              {release.note ? (
                <p style={{ margin: "5px 0 0", fontSize: 12, lineHeight: 1.55, color: "var(--f-ink-muted)", maxWidth: 620 }}>
                  {release.note}
                </p>
              ) : null}
            </li>
          ))}
        </ol>

        <p style={{ margin: "0 0 8px", fontSize: 12, color: "var(--f-ink-muted)" }}>Releases older than 0.9.1 are in the archive.</p>
      </div>
    </div>
  );
}
