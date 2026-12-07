import type { PreviewMeta } from "@gallery/lib/manifest";
import "../atoms/atoms.css";

export const meta: PreviewMeta = {
  title: "Narrow width: 320px run card",
  kind: "element",
  description: "A card that has to survive a 320px viewport: wrapping actions, no fixed widths, nothing clipped.",
  tags: ["edge-cases", "responsive", "layout"],
};

export default function NarrowWidthPreview() {
  return (
    <div
      data-fixture="narrow"
      style={{
        display: "grid",
        gap: 12,
        boxSizing: "border-box",
        width: "100%",
        maxWidth: 320,
        padding: 14,
        border: "1px solid var(--f-border)",
        borderRadius: 12,
      }}
    >
      <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 10 }}>
        <div style={{ minWidth: 0 }}>
          <p
            style={{
              margin: 0,
              fontFamily: "var(--f-mono)",
              fontSize: 9.5,
              letterSpacing: "0.08em",
              textTransform: "uppercase",
              color: "var(--f-ink-muted)",
            }}
          >
            run 4182
          </p>
          <h2 style={{ margin: "3px 0 0", fontSize: 14, fontWeight: 600, overflowWrap: "anywhere" }}>
            Verify checkout retry
          </h2>
        </div>
        <span
          style={{
            display: "inline-flex",
            alignItems: "center",
            gap: 5,
            height: 20,
            padding: "0 8px",
            flex: "0 0 auto",
            borderRadius: 999,
            border: "1px solid color-mix(in srgb, #d97a35 45%, var(--f-border))",
            background: "color-mix(in srgb, #d97a35 14%, transparent)",
            fontSize: 10.5,
            fontWeight: 550,
          }}
        >
          <span aria-hidden="true" style={{ width: 5, height: 5, borderRadius: "50%", background: "#d97a35" }} />
          running
        </span>
      </div>

      <dl
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fit, minmax(84px, 1fr))",
          gap: 8,
          margin: 0,
          padding: "10px 0",
          borderTop: "1px solid color-mix(in srgb, var(--f-border) 65%, transparent)",
          borderBottom: "1px solid color-mix(in srgb, var(--f-border) 65%, transparent)",
        }}
      >
        {[
          { label: "Elapsed", value: "2m 14s" },
          { label: "Tests", value: "48 / 52" },
          { label: "Cost", value: "$0.41" },
        ].map((stat) => (
          <div key={stat.label} style={{ minWidth: 0 }}>
            <dt
              style={{
                fontSize: 9,
                letterSpacing: "0.07em",
                textTransform: "uppercase",
                color: "var(--f-ink-muted)",
                fontFamily: "var(--f-mono)",
              }}
            >
              {stat.label}
            </dt>
            <dd style={{ margin: "2px 0 0", fontSize: 13, fontVariantNumeric: "tabular-nums" }}>{stat.value}</dd>
          </div>
        ))}
      </dl>

      <p style={{ margin: 0, fontSize: 11.5, lineHeight: 1.5, color: "var(--f-ink-muted)", overflowWrap: "anywhere" }}>
        Four specs still queued behind the daemon. Reconnecting automatically, attempt 2 of 3.
      </p>

      <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
        <button type="button" className="fx-btn" data-variant="secondary" data-size="sm">
          View log
        </button>
        <button type="button" className="fx-btn" data-variant="ghost" data-size="sm">
          Stop run
        </button>
      </div>
    </div>
  );
}
