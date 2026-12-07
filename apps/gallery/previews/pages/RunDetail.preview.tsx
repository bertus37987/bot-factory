import type { PreviewMeta } from "@gallery/lib/manifest";

export const meta: PreviewMeta = {
  title: "Run detail: logs and diff",
  kind: "page",
  description: "A full run screen with navigation rail, status header, log stream and a metadata column.",
  tags: ["pages", "app-screen", "logs"],
};

const NAV = [
  { label: "Chat", active: false },
  { label: "Bots", active: false },
  { label: "Runs", active: true },
  { label: "Ledger", active: false },
  { label: "Settings", active: false },
];

const LOG_LINES = [
  { level: "info", time: "09:12:04", text: "run 4182 started for bot Forge on feat/gallery-browser" },
  { level: "info", time: "09:12:04", text: "resolved 42 specs from tests/, 4 marked slow" },
  { level: "info", time: "09:12:05", text: "daemon connected at 127.0.0.1:7788, protocol v3" },
  { level: "info", time: "09:12:09", text: "checkout › applies a coupon before tax passed in 412ms" },
  { level: "info", time: "09:12:11", text: "checkout › rejects an expired coupon passed in 96ms" },
  { level: "warn", time: "09:12:14", text: "checkout › retries after a gateway timeout (attempt 2 of 4)" },
  { level: "info", time: "09:12:18", text: "checkout › retries after a gateway timeout passed in 3.1s" },
  { level: "info", time: "09:12:22", text: "ledger › balances a transfer in two currencies passed in 188ms" },
  { level: "error", time: "09:12:31", text: "ledger › exports a quarterly statement failed: expected 14 columns, received 13" },
  { level: "warn", time: "09:12:31", text: "retry budget 2 of 4 used, backing off 1.5s" },
  { level: "info", time: "09:12:36", text: "ledger › exports a quarterly statement passed in 4.8s" },
  { level: "info", time: "09:12:40", text: "gallery › renders a preview in its own document passed in 240ms" },
  { level: "info", time: "09:12:44", text: "gallery › keeps the theme after a reload passed in 190ms" },
  { level: "info", time: "09:12:49", text: "48 passed, 0 failed, 1 flaky, 4 skipped" },
  { level: "info", time: "09:12:50", text: "artifacts written to .dev-runtime/run-4182" },
  { level: "info", time: "09:12:51", text: "gallery › caps live frames at twelve passed in 140ms" },
  { level: "info", time: "09:12:53", text: "gallery › restores the theme after a full reload passed in 210ms" },
  { level: "warn", time: "09:12:57", text: "web › hydration mismatch in the chat header (attempt 1 of 3)" },
  { level: "info", time: "09:13:02", text: "web › hydration mismatch in the chat header passed in 5.2s" },
  { level: "info", time: "09:13:05", text: "daemon › reconnects after a two second drop passed in 2.1s" },
  { level: "info", time: "09:13:07", text: "daemon › rejects an unknown protocol version passed in 40ms" },
  { level: "info", time: "09:13:11", text: "ledger › sums a mixed currency basket passed in 320ms" },
  { level: "info", time: "09:13:15", text: "ledger › rounds before summing passed in 96ms" },
  { level: "error", time: "09:13:22", text: "web › exports a run as csv failed: expected 9 columns, received 8" },
  { level: "warn", time: "09:13:22", text: "retry budget 1 of 4 used, backing off 1.5s" },
  { level: "info", time: "09:13:28", text: "web › exports a run as csv passed in 5.6s" },
  { level: "info", time: "09:13:31", text: "checkout › waits for the gateway before asserting passed in 640ms" },
  { level: "info", time: "09:13:35", text: "checkout › rolls back a partial order passed in 220ms" },
  { level: "info", time: "09:13:39", text: "gallery › keeps hover off touch devices passed in 180ms" },
  { level: "info", time: "09:13:44", text: "summary written, 52 specs, 2 retries, 0 regressions" },
];

const LEVEL_PAINT: Record<string, string> = {
  info: "var(--f-ink-muted)",
  warn: "#d97a35",
  error: "var(--f-danger)",
};

export default function RunDetailPreview() {
  return (
    <div style={{ display: "grid", gridTemplateColumns: "188px minmax(0, 1fr)", minHeight: "100%" }}>
      <nav
        aria-label="Main"
        style={{
          display: "flex",
          flexDirection: "column",
          gap: 2,
          padding: "14px 10px",
          borderRight: "1px solid var(--f-border)",
        }}
      >
        <div style={{ display: "flex", alignItems: "center", gap: 8, padding: "0 6px 14px" }}>
          <span
            aria-hidden="true"
            style={{ width: 16, height: 16, borderRadius: 4, background: "#d97a35" }}
          />
          <span style={{ fontSize: 12.5, fontWeight: 600 }}>Bot Factory</span>
        </div>
        {NAV.map((item) => (
          <span
            key={item.label}
            aria-current={item.active ? "page" : undefined}
            style={{
              display: "flex",
              alignItems: "center",
              height: 28,
              padding: "0 8px",
              borderRadius: 6,
              fontSize: 12.5,
              background: item.active ? "color-mix(in srgb, var(--f-ink) 7%, transparent)" : "transparent",
              color: item.active ? "var(--f-ink)" : "var(--f-ink-muted)",
            }}
          >
            {item.label}
          </span>
        ))}
        <div style={{ marginTop: "auto", padding: "10px 8px 0", borderTop: "1px solid var(--f-border)" }}>
          <p style={{ margin: 0, fontSize: 11, color: "var(--f-ink-muted)" }}>ada@bot-factory.dev</p>
          <p style={{ margin: "2px 0 0", fontFamily: "var(--f-mono)", fontSize: 10, color: "var(--f-ink-muted)" }}>
            eu-west-1
          </p>
        </div>
      </nav>

      <main style={{ minWidth: 0, padding: "18px 22px 30px" }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8, fontFamily: "var(--f-mono)", fontSize: 10.5, color: "var(--f-ink-muted)" }}>
          <span>runs</span>
          <span aria-hidden="true">/</span>
          <span>4182</span>
        </div>

        <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 20, marginTop: 6 }}>
          <div style={{ minWidth: 0 }}>
            <h1 style={{ margin: 0, fontSize: 22, fontWeight: 600, letterSpacing: "-0.02em" }}>Checkout retry verification</h1>
            <p style={{ margin: "5px 0 0", fontSize: 12.5, color: "var(--f-ink-muted)" }}>
              Forge · feat/gallery-browser · 2m 14s · $0.41
            </p>
          </div>
          <div style={{ display: "flex", gap: 8, flex: "0 0 auto" }}>
            <button
              type="button"
              style={{
                height: 30,
                padding: "0 11px",
                border: "1px solid var(--f-border)",
                borderRadius: 7,
                background: "transparent",
                color: "var(--f-ink)",
                font: "inherit",
                fontSize: 12,
                cursor: "pointer",
              }}
            >
              Open diff
            </button>
            <button
              type="button"
              style={{
                height: 30,
                padding: "0 11px",
                border: "1px solid #d97a35",
                borderRadius: 7,
                background: "#d97a35",
                color: "#1a1208",
                font: "inherit",
                fontSize: 12,
                fontWeight: 550,
                cursor: "pointer",
              }}
            >
              Re-run
            </button>
          </div>
        </div>

        <div style={{ display: "flex", gap: 18, marginTop: 16, borderBottom: "1px solid var(--f-border)" }}>
          {["Overview", "Logs", "Diff", "Artifacts"].map((tab) => (
            <span
              key={tab}
              aria-current={tab === "Logs" ? "page" : undefined}
              style={{
                padding: "0 0 8px",
                marginBottom: -1,
                borderBottom: `2px solid ${tab === "Logs" ? "#d97a35" : "transparent"}`,
                fontSize: 12.5,
                color: tab === "Logs" ? "var(--f-ink)" : "var(--f-ink-muted)",
              }}
            >
              {tab}
            </span>
          ))}
        </div>

        <div style={{ display: "grid", gridTemplateColumns: "minmax(0, 1fr) 190px", gap: 18, marginTop: 16 }}>
          <section aria-label="Log stream">
            <div style={{ border: "1px solid var(--f-border)", borderRadius: 10, overflow: "hidden" }}>
              <div
                style={{
                  display: "flex",
                  justifyContent: "space-between",
                  padding: "7px 12px",
                  borderBottom: "1px solid var(--f-border)",
                  fontFamily: "var(--f-mono)",
                  fontSize: 10,
                  color: "var(--f-ink-muted)",
                  background: "color-mix(in srgb, var(--f-ink) 3%, transparent)",
                }}
              >
                <span>stream</span>
                <span>30 of 1,842 lines</span>
              </div>
              <ol style={{ margin: 0, padding: "6px 0", listStyle: "none" }}>
                {LOG_LINES.map((line, index) => (
                  <li
                    key={`${line.time}-${index}`}
                    style={{
                      display: "grid",
                      gridTemplateColumns: "54px 34px minmax(0, 1fr)",
                      gap: 8,
                      padding: "2px 12px",
                      fontFamily: "var(--f-mono)",
                      fontSize: 11,
                      lineHeight: 1.7,
                    }}
                  >
                    <span style={{ color: "var(--f-ink-muted)" }}>{line.time}</span>
                    <span style={{ color: LEVEL_PAINT[line.level], textTransform: "uppercase", letterSpacing: "0.04em" }}>
                      {line.level}
                    </span>
                    <span style={{ color: "var(--f-ink)", overflowWrap: "anywhere" }}>{line.text}</span>
                  </li>
                ))}
              </ol>
            </div>
          </section>

          <aside aria-label="Run metadata" style={{ minWidth: 0 }}>
            <div style={{ padding: "12px 13px", border: "1px solid var(--f-border)", borderRadius: 10 }}>
            <dl style={{ margin: 0, display: "grid", gap: 14 }}>
              {[
                { label: "Passed", value: "48" },
                { label: "Failed", value: "0" },
                { label: "Flaky", value: "1" },
                { label: "Skipped", value: "4" },
                { label: "Tokens", value: "18,240" },
                { label: "Retries", value: "2 of 4" },
              ].map((item) => (
                <div key={item.label}>
                  <dt style={{ fontFamily: "var(--f-mono)", fontSize: 9.5, letterSpacing: "0.07em", textTransform: "uppercase", color: "var(--f-ink-muted)" }}>
                    {item.label}
                  </dt>
                  <dd style={{ margin: "3px 0 0", fontSize: 13, fontVariantNumeric: "tabular-nums" }}>{item.value}</dd>
                </div>
              ))}
            </dl>
            </div>

            <div style={{ marginTop: 12, border: "1px solid var(--f-border)", borderRadius: 10, overflow: "hidden" }}>
              <p
                style={{
                  margin: 0,
                  padding: "7px 12px",
                  borderBottom: "1px solid var(--f-border)",
                  fontFamily: "var(--f-mono)",
                  fontSize: 9.5,
                  letterSpacing: "0.07em",
                  textTransform: "uppercase",
                  color: "var(--f-ink-muted)",
                }}
              >
                Artifacts
              </p>
              <ul style={{ margin: 0, padding: 0, listStyle: "none" }}>
                {["run-4182.log", "coverage.json", "trace.zip", "report.html"].map((artifact) => (
                  <li
                    key={artifact}
                    style={{
                      padding: "7px 12px",
                      borderTop: "1px solid color-mix(in srgb, var(--f-border) 55%, transparent)",
                      fontFamily: "var(--f-mono)",
                      fontSize: 10.5,
                      color: "var(--f-ink)",
                      overflow: "hidden",
                      textOverflow: "ellipsis",
                      whiteSpace: "nowrap",
                    }}
                  >
                    {artifact}
                  </li>
                ))}
              </ul>
            </div>
          </aside>
        </div>
      </main>
    </div>
  );
}
