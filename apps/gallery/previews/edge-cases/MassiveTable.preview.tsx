import type { PreviewMeta } from "@gallery/lib/manifest";
import "./edge-cases.css";

export const meta: PreviewMeta = {
  title: "200 rows in a fixed frame",
  kind: "element",
  description: "The scroll container and sticky header a large table needs, at a density that makes regressions obvious.",
  tags: ["edge-cases", "table", "volume"],
};

const SUITES = ["checkout", "daemon", "gallery", "ledger", "web"];
const VERBS = ["reconnects", "renders", "settles", "balances", "hydrates", "retries"];

interface Row {
  index: number;
  spec: string;
  duration: string;
  retries: number;
  status: "passed" | "failed" | "skipped";
}

const ROWS: Row[] = Array.from({ length: 200 }, (_, index) => {
  const suite = SUITES[index % SUITES.length];
  const verb = VERBS[index % VERBS.length];
  const status: Row["status"] = index % 23 === 0 ? "failed" : index % 17 === 0 ? "skipped" : "passed";
  return {
    index: index + 1,
    spec: `${suite} › ${verb} after ${(index % 4) + 1} attempt${(index % 4) === 0 ? "" : "s"}`,
    duration: `${0.4 + ((index * 13) % 120) / 10}s`.replace(/(\.\d)\d*/, "$1"),
    retries: index % 3,
    status,
  };
});

export default function MassiveTablePreview() {
  const head = {
    position: "sticky" as const,
    top: 0,
    zIndex: 1,
    padding: "7px 10px",
    background: "var(--f-bg)",
    borderBottom: "1px solid var(--f-border)",
    fontFamily: "var(--f-mono)",
    fontSize: 9.5,
    fontWeight: 600,
    letterSpacing: "0.07em",
    textTransform: "uppercase" as const,
    color: "var(--f-ink-muted)",
    textAlign: "left" as const,
  };

  const cell = {
    padding: "6px 10px",
    borderBottom: "1px solid color-mix(in srgb, var(--f-border) 50%, transparent)",
    fontSize: 11.5,
    color: "var(--f-ink)",
    whiteSpace: "nowrap" as const,
    overflow: "hidden",
    textOverflow: "ellipsis",
  };

  return (
    <div style={{ width: "100%", maxWidth: 640, border: "1px solid var(--f-border)", borderRadius: 12, overflow: "hidden" }}>
      <header
        style={{
          display: "flex",
          alignItems: "baseline",
          justifyContent: "space-between",
          gap: 12,
          padding: "11px 12px 9px",
          borderBottom: "1px solid var(--f-border)",
        }}
      >
        <h2 style={{ margin: 0, fontSize: 13.5, fontWeight: 600 }}>Suite results</h2>
        <span style={{ fontFamily: "var(--f-mono)", fontSize: 10, color: "var(--f-ink-muted)" }}>200 rows · 9 failed</span>
      </header>

      <div style={{ maxHeight: 320, overflow: "auto" }} className="fx-scroll">
        <table style={{ width: "100%", tableLayout: "fixed", borderCollapse: "collapse" }} aria-label="Suite results, 200 rows">
          <colgroup>
            <col style={{ width: 38 }} />
            <col />
            <col style={{ width: 62 }} />
            <col style={{ width: 58 }} />
            <col style={{ width: 72 }} />
          </colgroup>
          <thead>
            <tr>
              <th scope="col" style={{ ...head, textAlign: "right" }}>
                #
              </th>
              <th scope="col" style={head}>
                Spec
              </th>
              <th scope="col" style={{ ...head, textAlign: "right" }}>
                Time
              </th>
              <th scope="col" style={{ ...head, textAlign: "right" }}>
                Retry
              </th>
              <th scope="col" style={head}>
                Status
              </th>
            </tr>
          </thead>
          <tbody>
            {ROWS.map((row) => (
              <tr key={row.index}>
                <td
                  style={{
                    ...cell,
                    textAlign: "right",
                    fontFamily: "var(--f-mono)",
                    fontSize: 10.5,
                    color: "var(--f-ink-muted)",
                    fontVariantNumeric: "tabular-nums",
                  }}
                >
                  {row.index}
                </td>
                <td style={{ ...cell, whiteSpace: "normal" }}>{row.spec}</td>
                <td style={{ ...cell, textAlign: "right", fontVariantNumeric: "tabular-nums" }}>{row.duration}</td>
                <td
                  style={{
                    ...cell,
                    textAlign: "right",
                    fontVariantNumeric: "tabular-nums",
                    color: row.retries > 0 ? "var(--f-ink)" : "var(--f-ink-muted)",
                  }}
                >
                  {row.retries}
                </td>
                <td style={{ ...cell, color: row.status === "failed" ? "var(--f-danger)" : "var(--f-ink-muted)" }}>
                  {row.status}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <footer
        style={{
          display: "flex",
          justifyContent: "space-between",
          padding: "8px 12px",
          borderTop: "1px solid var(--f-border)",
          fontFamily: "var(--f-mono)",
          fontSize: 10,
          color: "var(--f-ink-muted)",
        }}
      >
        <span>scroll container 320px</span>
        <span>header stays put</span>
      </footer>
    </div>
  );
}
