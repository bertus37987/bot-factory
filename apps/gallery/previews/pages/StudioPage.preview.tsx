import type { PreviewMeta } from "@gallery/lib/manifest";

export const meta: PreviewMeta = {
  title: "Studio dashboard",
  kind: "page",
  description: "The landing screen: four stat tiles, a recent run feed and the bot roster, in page mode.",
  tags: ["pages", "app-screen", "dashboard"],
};

const TILES = [
  { label: "Runs today", value: "38", delta: "+12%", good: true },
  { label: "Pass rate", value: "96.4%", delta: "+1.8 pts", good: true },
  { label: "Spend", value: "$18.40", delta: "+$2.10", good: false },
  { label: "Median run", value: "1m 48s", delta: "-14s", good: true },
];

const FEED = [
  { id: "4182", bot: "Forge", what: "checkout retry verification", status: "running", when: "now" },
  { id: "4181", bot: "Verdict", what: "regression sweep, 42 specs", status: "passed", when: "6 min" },
  { id: "4180", bot: "Scout", what: "answer: where is the theme stored", status: "passed", when: "11 min" },
  { id: "4179", bot: "Ledger", what: "quarterly export", status: "failed", when: "26 min" },
  { id: "4178", bot: "Canvas", what: "gateway kit, 3 modules", status: "passed", when: "41 min" },
  { id: "4177", bot: "Forge", what: "fix daemon reconnect", status: "passed", when: "1 h" },
  { id: "4176", bot: "Canvas", what: "gateway kit, texture pass", status: "passed", when: "2 h" },
  { id: "4175", bot: "Scout", what: "answer: which specs are slowest", status: "passed", when: "2 h" },
];

const ROSTER = [
  { name: "Forge", role: "Builder", load: 78 },
  { name: "Scout", role: "Research", load: 34 },
  { name: "Verdict", role: "Verifier", load: 52 },
  { name: "Canvas", role: "3D artist", load: 19 },
];

const SPEND = [
  { label: "Mon", value: 42, today: false },
  { label: "Tue", value: 64, today: false },
  { label: "Wed", value: 38, today: false },
  { label: "Thu", value: 81, today: false },
  { label: "Fri", value: 57, today: false },
  { label: "Sat", value: 26, today: false },
  { label: "Sun", value: 47, today: true },
];

const QUEUED = [
  { what: "checkout retry verification", bot: "Forge" },
  { what: "quarterly statement export", bot: "Ledger" },
  { what: "gateway kit, 3 modules", bot: "Canvas" },
  { what: "nightly regression sweep", bot: "Verdict" },
  { what: "prompt cache warmup", bot: "Scout" },
];

const STATUS_COLOR: Record<string, string> = {
  running: "#d97a35",
  passed: "var(--f-ink-muted)",
  failed: "var(--f-danger)",
};

export default function StudioPagePreview() {
  return (
    <div style={{ display: "grid", gridTemplateColumns: "184px minmax(0, 1fr)", minHeight: "100%" }}>
      <nav
        aria-label="Main"
        style={{ display: "flex", flexDirection: "column", gap: 2, padding: "14px 10px", borderRight: "1px solid var(--f-border)" }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 8, padding: "0 6px 14px" }}>
          <span aria-hidden="true" style={{ width: 16, height: 16, borderRadius: 4, background: "#d97a35" }} />
          <span style={{ fontSize: 12.5, fontWeight: 600 }}>Bot Factory</span>
        </div>
        {[
          { label: "Overview", active: true },
          { label: "Bots", active: false },
          { label: "Runs", active: false },
          { label: "Ledger", active: false },
          { label: "Settings", active: false },
        ].map((item) => (
          <span
            key={item.label}
            aria-current={item.active ? "page" : undefined}
            style={{
              height: 28,
              padding: "0 8px",
              display: "flex",
              alignItems: "center",
              borderRadius: 6,
              fontSize: 12.5,
              background: item.active ? "color-mix(in srgb, var(--f-ink) 7%, transparent)" : "transparent",
              color: item.active ? "var(--f-ink)" : "var(--f-ink-muted)",
            }}
          >
            {item.label}
          </span>
        ))}
      </nav>

      <main style={{ minWidth: 0, padding: "18px 22px 36px" }}>
        <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 20 }}>
          <div>
            <h1 style={{ margin: 0, fontSize: 22, fontWeight: 600, letterSpacing: "-0.02em" }}>Good morning, Ada</h1>
            <p style={{ margin: "4px 0 0", fontSize: 12.5, color: "var(--f-ink-muted)" }}>
              38 runs since midnight, one failure worth reading.
            </p>
          </div>
          <button
            type="button"
            style={{
              height: 32,
              padding: "0 13px",
              flex: "0 0 auto",
              border: "1px solid #d97a35",
              borderRadius: 7,
              background: "#d97a35",
              color: "#1a1208",
              font: "inherit",
              fontSize: 12.5,
              fontWeight: 550,
              cursor: "pointer",
            }}
          >
            New run
          </button>
        </div>

        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(148px, 1fr))", gap: 10, marginTop: 18 }}>
          {TILES.map((tile) => (
            <div key={tile.label} style={{ padding: "12px 13px", border: "1px solid var(--f-border)", borderRadius: 10 }}>
              <p style={{ margin: 0, fontSize: 10.5, letterSpacing: "0.05em", textTransform: "uppercase", color: "var(--f-ink-muted)" }}>
                {tile.label}
              </p>
              <p style={{ margin: "4px 0 0", fontSize: 21, fontWeight: 600, letterSpacing: "-0.02em", fontVariantNumeric: "tabular-nums" }}>
                {tile.value}
              </p>
              <p style={{ margin: "3px 0 0", fontSize: 11, color: tile.good ? "var(--f-ink-muted)" : "var(--f-danger)" }}>{tile.delta}</p>
            </div>
          ))}
        </div>

        <div style={{ display: "grid", gridTemplateColumns: "minmax(0, 1.5fr) minmax(0, 1fr)", gap: 16, marginTop: 22 }}>
          <section aria-labelledby="feed" style={{ minWidth: 0 }}>
            <h2 id="feed" style={{ margin: "0 0 8px", fontSize: 13, fontWeight: 600 }}>
              Recent runs
            </h2>
            <ul style={{ margin: 0, padding: 0, listStyle: "none", border: "1px solid var(--f-border)", borderRadius: 10, overflow: "hidden" }}>
              {FEED.map((item) => (
                <li
                  key={item.id}
                  style={{
                    display: "grid",
                    gridTemplateColumns: "minmax(0, 1fr) auto",
                    alignItems: "center",
                    gap: 12,
                    padding: "9px 12px",
                    borderTop: "1px solid color-mix(in srgb, var(--f-border) 60%, transparent)",
                  }}
                >
                  <div style={{ minWidth: 0 }}>
                    <p style={{ margin: 0, fontSize: 12.5, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                      <span style={{ color: "var(--f-ink-muted)" }}>#{item.id}</span> {item.what}
                    </p>
                    <p style={{ margin: "1px 0 0", fontSize: 11, color: "var(--f-ink-muted)" }}>
                      {item.bot} · {item.when} ago
                    </p>
                  </div>
                  <span style={{ fontSize: 11, color: STATUS_COLOR[item.status] }}>{item.status}</span>
                </li>
              ))}
            </ul>
          </section>

          <section aria-labelledby="roster" style={{ minWidth: 0 }}>
            <h2 id="roster" style={{ margin: "0 0 8px", fontSize: 13, fontWeight: 600 }}>
              Bots
            </h2>
            <ul style={{ margin: 0, padding: 0, listStyle: "none", display: "grid", gap: 8 }}>
              {ROSTER.map((bot) => (
                <li key={bot.name} style={{ padding: "9px 11px", border: "1px solid var(--f-border)", borderRadius: 9 }}>
                  <div style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between", gap: 8 }}>
                    <span style={{ fontSize: 12.5, fontWeight: 550 }}>{bot.name}</span>
                    <span style={{ fontFamily: "var(--f-mono)", fontSize: 10, color: "var(--f-ink-muted)" }}>{bot.load}%</span>
                  </div>
                  <p style={{ margin: "1px 0 6px", fontSize: 11, color: "var(--f-ink-muted)" }}>{bot.role}</p>
                  <div style={{ height: 4, borderRadius: 999, background: "color-mix(in srgb, var(--f-ink) 9%, transparent)" }}>
                    <div style={{ width: `${bot.load}%`, height: "100%", borderRadius: 999, background: "#d97a35" }} />
                  </div>
                </li>
              ))}
            </ul>
          </section>
        </div>

        <div style={{ display: "grid", gridTemplateColumns: "minmax(0, 1.5fr) minmax(0, 1fr)", gap: 16, marginTop: 16 }}>
          <section aria-labelledby="spend" style={{ minWidth: 0 }}>
            <div style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between", marginBottom: 8 }}>
              <h2 id="spend" style={{ margin: 0, fontSize: 13, fontWeight: 600 }}>
                Spend this week
              </h2>
              <span style={{ fontFamily: "var(--f-mono)", fontSize: 10.5, color: "var(--f-ink-muted)" }}>$18.40 / $28.00</span>
            </div>
            <div style={{ padding: "12px 14px", border: "1px solid var(--f-border)", borderRadius: 10 }}>
            <div style={{ display: "flex", alignItems: "flex-end", gap: 8, height: 96 }}>
              {SPEND.map((day) => (
                <div key={day.label} style={{ flex: 1, display: "grid", justifyItems: "center", gap: 6, minWidth: 0 }}>
                  <div
                    style={{
                      width: "100%",
                      maxWidth: 26,
                      height: Math.round((day.value / 100) * 84),
                      borderRadius: 4,
                      background: day.today ? "#d97a35" : "color-mix(in srgb, var(--f-ink) 22%, transparent)",
                    }}
                  />
                  <span style={{ fontFamily: "var(--f-mono)", fontSize: 9.5, color: "var(--f-ink-muted)" }}>{day.label}</span>
                </div>
              ))}
            </div>
            </div>
          </section>

          <section aria-labelledby="queued" style={{ minWidth: 0 }}>
            <h2 id="queued" style={{ margin: "0 0 8px", fontSize: 13, fontWeight: 600 }}>
              Queued
            </h2>
            <ul style={{ margin: 0, padding: 0, listStyle: "none", border: "1px solid var(--f-border)", borderRadius: 10 }}>
              {QUEUED.map((job) => (
                <li
                  key={job.what}
                  style={{
                    display: "flex",
                    alignItems: "center",
                    justifyContent: "space-between",
                    gap: 10,
                    padding: "8px 11px",
                    borderTop: "1px solid color-mix(in srgb, var(--f-border) 60%, transparent)",
                    fontSize: 12,
                  }}
                >
                  <span style={{ minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>{job.what}</span>
                  <span style={{ fontFamily: "var(--f-mono)", fontSize: 10, color: "var(--f-ink-muted)", flex: "0 0 auto" }}>{job.bot}</span>
                </li>
              ))}
            </ul>
          </section>
        </div>
      </main>
    </div>
  );
}
