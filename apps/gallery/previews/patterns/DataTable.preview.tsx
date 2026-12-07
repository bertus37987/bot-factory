import type { PreviewMeta } from "@gallery/lib/manifest";
import "./patterns.css";

export const meta: PreviewMeta = {
  title: "Table: run history",
  kind: "element",
  description: "Thirty rows, a sticky header and right-aligned figures, the case where a table stops behaving.",
  tags: ["patterns", "data", "table"],
};

const BOTS = ["Scout", "Forge", "Ledger", "Canvas", "Verdict"];
const BRANCHES = ["feat/gallery-browser", "fix/daemon-reconnect", "chore/deps", "feat/ledger-export"];
const STATUS = ["passed", "passed", "running", "failed", "passed", "queued"] as const;

interface Run {
  id: number;
  bot: string;
  branch: string;
  duration: string;
  tokens: number;
  cost: string;
  status: (typeof STATUS)[number];
}

const RUNS: Run[] = Array.from({ length: 30 }, (_, index) => {
  const id = 4182 - index;
  return {
    id,
    bot: BOTS[index % BOTS.length],
    branch: BRANCHES[index % BRANCHES.length],
    duration: `${42 + ((index * 17) % 208)}s`,
    tokens: 1840 + index * 137,
    cost: `$${(((index * 37) % 90) / 100 + 0.02).toFixed(2)}`,
    status: STATUS[index % STATUS.length],
  };
});

const STATUS_PAINT: Record<Run["status"], { color: string; background: string }> = {
  passed: { color: "var(--f-ink-muted)", background: "color-mix(in srgb, var(--f-ink) 7%, transparent)" },
  running: { color: "var(--f-ink)", background: "color-mix(in srgb, #d97a35 16%, transparent)" },
  failed: { color: "var(--f-danger)", background: "color-mix(in srgb, var(--f-danger) 12%, transparent)" },
  queued: { color: "var(--f-ink-muted)", background: "transparent" },
};

export default function DataTablePreview() {
  const headCell = {
    position: "sticky" as const,
    top: 0,
    zIndex: 1,
    padding: "9px 12px",
    background: "var(--f-bg)",
    borderBottom: "1px solid var(--f-border)",
    fontFamily: "var(--f-mono)",
    fontSize: 10,
    fontWeight: 600,
    letterSpacing: "0.07em",
    textTransform: "uppercase" as const,
    color: "var(--f-ink-muted)",
    textAlign: "left" as const,
    whiteSpace: "nowrap" as const,
  };

  const cell = {
    padding: "9px 12px",
    borderBottom: "1px solid color-mix(in srgb, var(--f-border) 60%, transparent)",
    fontSize: 12.5,
    color: "var(--f-ink)",
    whiteSpace: "nowrap" as const,
  };

  const numeric = { ...cell, textAlign: "right" as const, fontVariantNumeric: "tabular-nums" as const };

  return (
    <div style={{ width: "100%", maxWidth: 860, border: "1px solid var(--f-border)", borderRadius: 12, overflow: "hidden" }}>
      <header
        style={{
          display: "flex",
          alignItems: "baseline",
          justifyContent: "space-between",
          gap: 16,
          padding: "16px 16px 12px",
          borderBottom: "1px solid var(--f-border)",
        }}
      >
        <div>
          <h2 style={{ margin: 0, fontSize: 15, fontWeight: 600 }}>Run history</h2>
          <p style={{ margin: "3px 0 0", fontSize: 12, color: "var(--f-ink-muted)" }}>
            Last 30 runs across 5 bots. Duration excludes queue time.
          </p>
        </div>
        <span style={{ fontFamily: "var(--f-mono)", fontSize: 10.5, color: "var(--f-ink-muted)", letterSpacing: "0.04em" }}>
          30 rows
        </span>
      </header>

      <div style={{ maxHeight: 340, overflow: "auto" }}>
        <table style={{ width: "100%", borderCollapse: "collapse" }} aria-label="Run history, most recent first">
          <thead>
            <tr>
              <th scope="col" style={headCell}>
                Run
              </th>
              <th scope="col" style={headCell}>
                Bot
              </th>
              <th scope="col" style={headCell}>
                Branch
              </th>
              <th scope="col" style={{ ...headCell, textAlign: "right" }}>
                Duration
              </th>
              <th scope="col" style={{ ...headCell, textAlign: "right" }}>
                Tokens
              </th>
              <th scope="col" style={{ ...headCell, textAlign: "right" }}>
                Cost
              </th>
              <th scope="col" style={headCell}>
                Status
              </th>
            </tr>
          </thead>
          <tbody>
            {RUNS.map((run) => (
              <tr key={run.id} className="fx-row">
                <td style={{ ...cell, fontFamily: "var(--f-mono)", fontSize: 11.5, color: "var(--f-ink-muted)" }}>#{run.id}</td>
                <td style={{ ...cell, fontWeight: 550 }}>{run.bot}</td>
                <td style={{ ...cell, fontFamily: "var(--f-mono)", fontSize: 11.5, color: "var(--f-ink-muted)" }}>{run.branch}</td>
                <td style={numeric}>{run.duration}</td>
                <td style={numeric}>{run.tokens.toLocaleString("en-US")}</td>
                <td style={numeric}>{run.cost}</td>
                <td style={cell}>
                  <span
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      height: 19,
                      padding: "0 8px",
                      borderRadius: 999,
                      fontSize: 11,
                      fontWeight: 550,
                      color: STATUS_PAINT[run.status].color,
                      background: STATUS_PAINT[run.status].background,
                      border: "1px solid var(--f-border)",
                    }}
                  >
                    {run.status}
                  </span>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
