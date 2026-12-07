import type { PreviewMeta } from "@gallery/lib/manifest";

export const meta: PreviewMeta = {
  title: "Card grid: bot shelf",
  kind: "element",
  description: "Three bot cards and a create tile in an auto-fit grid, so the shelf reflows instead of clipping.",
  tags: ["cards", "grid", "layout"],
};

interface BotCard {
  name: string;
  role: string;
  summary: string;
  runs: string;
  pass: string;
  accent: boolean;
}

const CARDS: BotCard[] = [
  {
    name: "Scout",
    role: "Research",
    summary: "Reads the repo, answers with file citations, never edits.",
    runs: "412",
    pass: "98.4%",
    accent: false,
  },
  {
    name: "Forge",
    role: "Builder",
    summary: "Writes the change, runs the tests and opens a branch for review.",
    runs: "1,204",
    pass: "91.2%",
    accent: true,
  },
  {
    name: "Canvas",
    role: "3D artist",
    summary: "Builds Blender assets from a brief and renders turntables.",
    runs: "87",
    pass: "88.0%",
    accent: false,
  },
];

export default function CardGridPreview() {
  return (
    <div style={{ width: "100%", maxWidth: 760 }}>
      <div style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between", marginBottom: 14 }}>
        <h2 style={{ margin: 0, fontSize: 15, fontWeight: 600 }}>Your bots</h2>
        <span style={{ fontFamily: "var(--f-mono)", fontSize: 10.5, letterSpacing: "0.04em", color: "var(--f-ink-muted)" }}>
          3 of 8 slots
        </span>
      </div>

      <ul
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fit, minmax(164px, 1fr))",
          gap: 12,
          margin: 0,
          padding: 0,
          listStyle: "none",
        }}
      >
        {CARDS.map((card) => (
          <li
            key={card.name}
            style={{
              display: "grid",
              gridTemplateRows: "auto auto 1fr auto",
              gap: 10,
              padding: 16,
              border: `1px solid ${card.accent ? "color-mix(in srgb, #d97a35 45%, var(--f-border))" : "var(--f-border)"}`,
              borderRadius: 10,
              background: "color-mix(in srgb, var(--f-ink) 2%, transparent)",
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
              <span
                aria-hidden="true"
                style={{
                  display: "grid",
                  placeItems: "center",
                  width: 30,
                  height: 30,
                  borderRadius: 8,
                  border: "1px solid var(--f-border)",
                  background: "color-mix(in srgb, var(--f-ink) 6%, transparent)",
                  fontFamily: "var(--f-mono)",
                  fontSize: 11,
                  color: "var(--f-ink-muted)",
                }}
              >
                {card.name.slice(0, 1)}
              </span>
              <div style={{ minWidth: 0 }}>
                <h3 style={{ margin: 0, fontSize: 13.5, fontWeight: 600 }}>{card.name}</h3>
                <p style={{ margin: 0, fontSize: 11, color: "var(--f-ink-muted)" }}>{card.role}</p>
              </div>
            </div>

            <p style={{ margin: 0, fontSize: 12, lineHeight: 1.5, color: "var(--f-ink-muted)" }}>{card.summary}</p>

            <dl style={{ display: "flex", gap: 14, margin: 0 }}>
              <div>
                <dt style={{ fontSize: 9.5, letterSpacing: "0.07em", textTransform: "uppercase", color: "var(--f-ink-muted)", fontFamily: "var(--f-mono)" }}>
                  Runs
                </dt>
                <dd style={{ margin: "1px 0 0", fontSize: 13, fontVariantNumeric: "tabular-nums" }}>{card.runs}</dd>
              </div>
              <div>
                <dt style={{ fontSize: 9.5, letterSpacing: "0.07em", textTransform: "uppercase", color: "var(--f-ink-muted)", fontFamily: "var(--f-mono)" }}>
                  Pass
                </dt>
                <dd style={{ margin: "1px 0 0", fontSize: 13, fontVariantNumeric: "tabular-nums" }}>{card.pass}</dd>
              </div>
            </dl>

            <button
              type="button"
              style={{
                height: 30,
                marginTop: 2,
                border: "1px solid var(--f-border)",
                borderRadius: 7,
                background: "transparent",
                color: "var(--f-ink)",
                font: "inherit",
                fontSize: 12,
                fontWeight: 550,
                cursor: "pointer",
              }}
            >
              Open {card.name}
            </button>
          </li>
        ))}

        <li>
          <button
            type="button"
            style={{
              display: "grid",
              placeItems: "center",
              alignContent: "center",
              gap: 6,
              width: "100%",
              minHeight: 196,
              padding: 16,
              border: "1px dashed var(--f-border)",
              borderRadius: 10,
              background: "transparent",
              color: "var(--f-ink-muted)",
              font: "inherit",
              fontSize: 12.5,
              cursor: "pointer",
            }}
          >
            <svg width="18" height="18" viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">
              <path d="M8 2.5v11M2.5 8h11" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
            </svg>
            New bot
          </button>
        </li>
      </ul>
    </div>
  );
}
