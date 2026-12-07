import type { PreviewMeta } from "@gallery/lib/manifest";

export const meta: PreviewMeta = {
  title: "Long strings and hostile identifiers",
  kind: "element",
  description: "Hashes, emails and urls with no break opportunity, wrapped and clipped without pushing the layout wider.",
  tags: ["edge-cases", "text", "overflow"],
};

const SAMPLES = [
  {
    key: "commit",
    label: "Commit sha",
    value: "3c1f0a9b7d2e4f68a1b0c9d8e7f6a5b4c3d2e1f0a9b8c7d6e5f4a3b2c1d0e9f8",
    note: "overflow-wrap: anywhere",
  },
  {
    key: "email",
    label: "Owner email",
    value: "ada.lovelace+bot-factory-alerts@eng.platform.internal.example-company.com",
    note: "a plus-addressed mailbox and a five-label domain",
  },
  {
    key: "url",
    label: "Run link",
    value: "https://bot-factory.dev/runs/4182/logs?filter=daemon%3Dretry&since=2026-01-04T09%3A12%3A00Z#line-9704",
    note: "query string with no spaces",
  },
  {
    key: "file",
    label: "Artifact name",
    value: "verification-artifacts-run-4182-attempt-3-coverage-report-final-v2.xml",
    note: "single-line ellipsis, full value in the title attribute",
  },
] as const;

export default function LongStringsPreview() {
  return (
    <div style={{ width: "100%", maxWidth: 520, border: "1px solid var(--f-border)", borderRadius: 12, overflow: "hidden" }}>
      <header style={{ padding: "14px 16px 12px", borderBottom: "1px solid var(--f-border)" }}>
        <h2 style={{ margin: 0, fontSize: 14.5, fontWeight: 600 }}>Hostile identifiers</h2>
        <p style={{ margin: "4px 0 0", fontSize: 12, color: "var(--f-ink-muted)" }}>
          Values a user pastes in, not values a designer typed. None of these may widen their column.
        </p>
      </header>

      <dl style={{ margin: 0, padding: "4px 0" }}>
        {SAMPLES.map((sample) => {
          const clipped = sample.key === "file";
          return (
            <div
              key={sample.key}
              style={{
                display: "grid",
                gridTemplateColumns: "96px minmax(0, 1fr)",
                gap: 12,
                padding: "10px 16px",
                borderTop: "1px solid color-mix(in srgb, var(--f-border) 60%, transparent)",
              }}
            >
              <dt style={{ fontSize: 11, color: "var(--f-ink-muted)", paddingTop: 1 }}>{sample.label}</dt>
              <dd style={{ margin: 0, minWidth: 0 }}>
                <span
                  title={clipped ? sample.value : undefined}
                  style={{
                    display: "block",
                    fontFamily: "var(--f-mono)",
                    fontSize: 11.5,
                    lineHeight: 1.45,
                    color: "var(--f-ink)",
                    overflowWrap: clipped ? "normal" : "anywhere",
                    whiteSpace: clipped ? "nowrap" : "normal",
                    overflow: clipped ? "hidden" : "visible",
                    textOverflow: clipped ? "ellipsis" : "clip",
                  }}
                >
                  {sample.value}
                </span>
                <span style={{ display: "block", marginTop: 3, fontSize: 10.5, color: "var(--f-ink-muted)" }}>{sample.note}</span>
              </dd>
            </div>
          );
        })}
      </dl>

      <footer
        style={{
          display: "flex",
          gap: 10,
          alignItems: "center",
          padding: "10px 16px",
          borderTop: "1px solid var(--f-border)",
          fontFamily: "var(--f-mono)",
          fontSize: 10.5,
          color: "var(--f-ink-muted)",
        }}
      >
        <span>min-width: 0 on the grid child</span>
        <span style={{ marginLeft: "auto" }}>4 values</span>
      </footer>
    </div>
  );
}
