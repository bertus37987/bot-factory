import type { PreviewMeta } from "@gallery/lib/manifest";
import "./patterns.css";

export const meta: PreviewMeta = {
  title: "Dense list: bot roster",
  kind: "element",
  description: "Forty-pixel rows with initials, metadata and a trailing status, sized for scanning rather than reading.",
  tags: ["patterns", "list", "density"],
};

interface Bot {
  name: string;
  role: string;
  last: string;
  tokens: string;
  status: "active" | "idle" | "blocked";
}

const BOTS: Bot[] = [
  { name: "Scout", role: "Research", last: "2 min ago", tokens: "18.2k", status: "active" },
  { name: "Forge", role: "Builder", last: "4 min ago", tokens: "41.7k", status: "active" },
  { name: "Ledger", role: "Finance", last: "11 min ago", tokens: "6.4k", status: "idle" },
  { name: "Canvas", role: "3D artist", last: "26 min ago", tokens: "22.9k", status: "active" },
  { name: "Verdict", role: "Verifier", last: "31 min ago", tokens: "9.1k", status: "blocked" },
  { name: "Warden", role: "Team lead", last: "48 min ago", tokens: "12.6k", status: "idle" },
  { name: "Probe", role: "Research", last: "1 h ago", tokens: "4.8k", status: "idle" },
  { name: "Anvil", role: "Builder", last: "1 h ago", tokens: "31.0k", status: "active" },
  { name: "Tally", role: "Finance", last: "2 h ago", tokens: "2.2k", status: "idle" },
  { name: "Loom", role: "3D artist", last: "3 h ago", tokens: "17.3k", status: "active" },
  { name: "Audit", role: "Verifier", last: "5 h ago", tokens: "8.0k", status: "blocked" },
  { name: "Harbor", role: "Team lead", last: "yesterday", tokens: "23.5k", status: "idle" },
];

const STATUS_PAINT: Record<Bot["status"], { dot: string; label: string }> = {
  active: { dot: "#d97a35", label: "var(--f-ink)" },
  idle: { dot: "color-mix(in srgb, var(--f-ink) 34%, transparent)", label: "var(--f-ink-muted)" },
  blocked: { dot: "var(--f-danger)", label: "var(--f-danger)" },
};

export default function DenseListPreview() {
  return (
    <div style={{ width: "100%", maxWidth: 560, border: "1px solid var(--f-border)", borderRadius: 12, overflow: "hidden" }}>
      <header
        style={{
          display: "flex",
          alignItems: "baseline",
          justifyContent: "space-between",
          padding: "14px 14px 10px",
          borderBottom: "1px solid var(--f-border)",
        }}
      >
        <h2 style={{ margin: 0, fontSize: 14, fontWeight: 600 }}>Bots</h2>
        <span style={{ fontFamily: "var(--f-mono)", fontSize: 10.5, color: "var(--f-ink-muted)" }}>12 of 12</span>
      </header>

      <div
        style={{
          display: "grid",
          gridTemplateColumns: "26px minmax(0, 1fr) 58px 76px",
          gap: 10,
          alignItems: "center",
          padding: "5px 14px 6px",
          borderBottom: "1px solid var(--f-border)",
          fontFamily: "var(--f-mono)",
          fontSize: 9.5,
          letterSpacing: "0.07em",
          textTransform: "uppercase",
          color: "var(--f-ink-muted)",
        }}
      >
        <span aria-hidden="true" />
        <span>Bot</span>
        <span style={{ textAlign: "right" }}>Tokens</span>
        <span style={{ textAlign: "right" }}>Status</span>
      </div>

      <ul style={{ margin: 0, padding: "4px 0", listStyle: "none" }}>
        {BOTS.map((bot) => (
          <li key={bot.name}>
            <button
              type="button"
              className="fx-row"
              style={{
                display: "grid",
                gridTemplateColumns: "26px minmax(0, 1fr) 58px 76px",
                alignItems: "center",
                gap: 10,
                width: "100%",
                height: 40,
                padding: "0 14px",
                border: 0,
                borderRadius: 0,
                background: "transparent",
                color: "inherit",
                font: "inherit",
                textAlign: "left",
                cursor: "pointer",
              }}
            >
              <span
                aria-hidden="true"
                style={{
                  display: "grid",
                  placeItems: "center",
                  width: 26,
                  height: 26,
                  borderRadius: 7,
                  border: "1px solid var(--f-border)",
                  background: "color-mix(in srgb, var(--f-ink) 6%, transparent)",
                  fontFamily: "var(--f-mono)",
                  fontSize: 10.5,
                  color: "var(--f-ink-muted)",
                }}
              >
                {bot.name.slice(0, 1)}
              </span>
              <span style={{ minWidth: 0 }}>
                <span style={{ display: "block", fontSize: 13, fontWeight: 550, whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                  {bot.name}
                </span>
                <span style={{ display: "block", fontSize: 11, color: "var(--f-ink-muted)", whiteSpace: "nowrap", overflow: "hidden", textOverflow: "ellipsis" }}>
                  {bot.role} · {bot.last}
                </span>
              </span>
              <span
                style={{
                  fontFamily: "var(--f-mono)",
                  fontSize: 11,
                  color: "var(--f-ink-muted)",
                  fontVariantNumeric: "tabular-nums",
                  textAlign: "right",
                }}
              >
                {bot.tokens}
              </span>
              <span style={{ display: "inline-flex", alignItems: "center", gap: 6, justifyContent: "flex-end" }}>
                <span
                  aria-hidden="true"
                  style={{ width: 6, height: 6, borderRadius: "50%", background: STATUS_PAINT[bot.status].dot }}
                />
                <span style={{ fontSize: 11.5, color: STATUS_PAINT[bot.status].label }}>{bot.status}</span>
              </span>
            </button>
          </li>
        ))}
      </ul>

      <footer
        style={{
          display: "flex",
          justifyContent: "space-between",
          padding: "9px 14px",
          borderTop: "1px solid var(--f-border)",
          fontFamily: "var(--f-mono)",
          fontSize: 10.5,
          color: "var(--f-ink-muted)",
        }}
      >
        <span>40px rows</span>
        <span>3 blocked</span>
      </footer>
    </div>
  );
}
