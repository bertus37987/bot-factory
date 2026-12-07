import type { PreviewMeta } from "@gallery/lib/manifest";

export const meta: PreviewMeta = {
  title: "Billing: plan, usage, invoices",
  kind: "page",
  description: "A full billing screen: plan summary, three usage meters and an invoice table with a paid column.",
  tags: ["pages", "app-screen", "billing"],
};

const METERS = [
  { id: "runs", label: "Runs this month", used: 1204, limit: 2000, unit: "" },
  { id: "tokens", label: "Tokens", used: 4.2, limit: 8, unit: "M" },
  { id: "storage", label: "Artifact storage", used: 3.1, limit: 10, unit: " GB" },
];

const INVOICES = [
  { date: "2026-02-01", amount: "$120.00", id: "INV-2026-02" },
  { date: "2026-01-01", amount: "$120.00", id: "INV-2026-01" },
  { date: "2025-12-01", amount: "$96.00", id: "INV-2025-12" },
  { date: "2025-11-01", amount: "$96.00", id: "INV-2025-11" },
  { date: "2025-10-01", amount: "$48.00", id: "INV-2025-10" },
];

export default function UsageBillingPreview() {
  return (
    <div style={{ maxWidth: 900, margin: "0 auto", padding: "22px 24px 40px" }}>
      <div style={{ display: "flex", alignItems: "flex-start", justifyContent: "space-between", gap: 20 }}>
        <div>
          <p
            style={{
              margin: 0,
              fontFamily: "var(--f-mono)",
              fontSize: 10,
              letterSpacing: "0.08em",
              textTransform: "uppercase",
              color: "var(--f-ink-muted)",
            }}
          >
            workspace / billing
          </p>
          <h1 style={{ margin: "6px 0 4px", fontSize: 24, fontWeight: 600, letterSpacing: "-0.02em" }}>Plan and usage</h1>
          <p style={{ margin: 0, fontSize: 12.5, color: "var(--f-ink-muted)" }}>
            Resets on 1 March 2026. Overage stops the run queue rather than billing silently.
          </p>
        </div>
        <button
          type="button"
          style={{
            height: 32,
            padding: "0 12px",
            flex: "0 0 auto",
            border: "1px solid var(--f-border)",
            borderRadius: 7,
            background: "transparent",
            color: "var(--f-ink)",
            font: "inherit",
            fontSize: 12,
            cursor: "pointer",
          }}
        >
          Change plan
        </button>
      </div>

      <div style={{ display: "grid", gridTemplateColumns: "minmax(0, 1.15fr) minmax(0, 1fr)", gap: 14, marginTop: 20 }}>
        <section
          aria-labelledby="plan-summary"
          style={{ padding: 18, border: "1px solid var(--f-border)", borderRadius: 12 }}
        >
          <h2 id="plan-summary" style={{ margin: 0, fontSize: 13, fontWeight: 600 }}>
            Team plan
          </h2>
          <p style={{ margin: "2px 0 14px", fontSize: 11.5, color: "var(--f-ink-muted)" }}>
            6 of 10 seats used · renews 1 March 2026
          </p>
          <p style={{ margin: 0, display: "flex", alignItems: "baseline", gap: 6 }}>
            <span style={{ fontSize: 30, fontWeight: 600, letterSpacing: "-0.03em", fontVariantNumeric: "tabular-nums" }}>
              $120
            </span>
            <span style={{ fontSize: 12, color: "var(--f-ink-muted)" }}>per month</span>
          </p>
          <div style={{ display: "flex", gap: 18, marginTop: 16, paddingTop: 14, borderTop: "1px solid var(--f-border)" }}>
            <div>
              <p style={{ margin: 0, fontSize: 10, letterSpacing: "0.07em", textTransform: "uppercase", color: "var(--f-ink-muted)" }}>
                Seats
              </p>
              <p style={{ margin: "2px 0 0", fontSize: 14, fontVariantNumeric: "tabular-nums" }}>6 / 10</p>
            </div>
            <div>
              <p style={{ margin: 0, fontSize: 10, letterSpacing: "0.07em", textTransform: "uppercase", color: "var(--f-ink-muted)" }}>
                Bots
              </p>
              <p style={{ margin: "2px 0 0", fontSize: 14, fontVariantNumeric: "tabular-nums" }}>8 / 25</p>
            </div>
            <div>
              <p style={{ margin: 0, fontSize: 10, letterSpacing: "0.07em", textTransform: "uppercase", color: "var(--f-ink-muted)" }}>
                Retain
              </p>
              <p style={{ margin: "2px 0 0", fontSize: 14, fontVariantNumeric: "tabular-nums" }}>14 days</p>
            </div>
          </div>
        </section>

        <section
          aria-labelledby="usage-summary"
          style={{ padding: 18, border: "1px solid var(--f-border)", borderRadius: 12 }}
        >
          <h2 id="usage-summary" style={{ margin: "0 0 12px", fontSize: 13, fontWeight: 600 }}>
            This cycle
          </h2>
          <div style={{ display: "grid", gap: 13 }}>
            {METERS.map((meter) => {
              const percent = Math.min(100, Math.round((meter.used / meter.limit) * 1000) / 10);
              return (
                <div key={meter.id}>
                  <div style={{ display: "flex", justifyContent: "space-between", gap: 10, marginBottom: 5 }}>
                    <span style={{ fontSize: 11.5, color: "var(--f-ink-muted)" }}>{meter.label}</span>
                    <span style={{ fontFamily: "var(--f-mono)", fontSize: 10.5, fontVariantNumeric: "tabular-nums" }}>
                      {meter.used}
                      {meter.unit} / {meter.limit}
                      {meter.unit}
                    </span>
                  </div>
                  <div
                    role="progressbar"
                    aria-label={meter.label}
                    aria-valuenow={meter.used}
                    aria-valuemin={0}
                    aria-valuemax={meter.limit}
                    aria-valuetext={`${percent} percent of plan`}
                    style={{
                      height: 6,
                      borderRadius: 999,
                      overflow: "hidden",
                      background: "color-mix(in srgb, var(--f-ink) 9%, transparent)",
                    }}
                  >
                    <div
                      style={{
                        width: `${percent}%`,
                        height: "100%",
                        borderRadius: 999,
                        background: percent > 85 ? "var(--f-danger)" : "#d97a35",
                      }}
                    />
                  </div>
                </div>
              );
            })}
          </div>
        </section>
      </div>

      <section aria-labelledby="invoices" style={{ marginTop: 26 }}>
        <div style={{ display: "flex", alignItems: "baseline", justifyContent: "space-between", marginBottom: 8 }}>
          <h2 id="invoices" style={{ margin: 0, fontSize: 14, fontWeight: 600 }}>
            Invoices
          </h2>
          <span style={{ fontFamily: "var(--f-mono)", fontSize: 10.5, color: "var(--f-ink-muted)" }}>5 of 24</span>
        </div>
        <table style={{ width: "100%", borderCollapse: "collapse" }} aria-label="Invoices">
          <thead>
            <tr>
              {["Invoice", "Period start", "Amount", "Status", ""].map((heading) => (
                <th
                  key={heading || "action"}
                  scope="col"
                  style={{
                    padding: "7px 10px",
                    borderBottom: "1px solid var(--f-border)",
                    fontFamily: "var(--f-mono)",
                    fontSize: 9.5,
                    fontWeight: 600,
                    letterSpacing: "0.07em",
                    textTransform: "uppercase",
                    textAlign: heading === "Amount" ? "right" : "left",
                    color: "var(--f-ink-muted)",
                  }}
                >
                  {heading}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {INVOICES.map((invoice) => (
              <tr key={invoice.id}>
                <td style={{ padding: "9px 10px", borderBottom: "1px solid color-mix(in srgb, var(--f-border) 55%, transparent)", fontFamily: "var(--f-mono)", fontSize: 11.5 }}>
                  {invoice.id}
                </td>
                <td style={{ padding: "9px 10px", borderBottom: "1px solid color-mix(in srgb, var(--f-border) 55%, transparent)", fontSize: 12.5, color: "var(--f-ink-muted)" }}>
                  {invoice.date}
                </td>
                <td style={{ padding: "9px 10px", borderBottom: "1px solid color-mix(in srgb, var(--f-border) 55%, transparent)", fontSize: 12.5, textAlign: "right", fontVariantNumeric: "tabular-nums" }}>
                  {invoice.amount}
                </td>
                <td style={{ padding: "9px 10px", borderBottom: "1px solid color-mix(in srgb, var(--f-border) 55%, transparent)" }}>
                  <span
                    style={{
                      display: "inline-flex",
                      alignItems: "center",
                      height: 19,
                      padding: "0 8px",
                      borderRadius: 999,
                      border: "1px solid var(--f-border)",
                      background: "color-mix(in srgb, var(--f-ink) 5%, transparent)",
                      fontSize: 10.5,
                      color: "var(--f-ink-muted)",
                    }}
                  >
                    paid
                  </span>
                </td>
                <td style={{ padding: "9px 10px", borderBottom: "1px solid color-mix(in srgb, var(--f-border) 55%, transparent)", textAlign: "right" }}>
                  <button
                    type="button"
                    style={{
                      height: 24,
                      padding: "0 9px",
                      border: "1px solid var(--f-border)",
                      borderRadius: 6,
                      background: "transparent",
                      color: "var(--f-ink-muted)",
                      font: "inherit",
                      fontSize: 11,
                      cursor: "pointer",
                    }}
                  >
                    PDF
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </section>

      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 16, marginTop: 22, padding: 16, border: "1px solid var(--f-border)", borderRadius: 12 }}>
        <div>
          <p style={{ margin: 0, fontSize: 12.5, fontWeight: 550 }}>Visa ending 4242</p>
          <p style={{ margin: "2px 0 0", fontSize: 11.5, color: "var(--f-ink-muted)" }}>Expires 04 / 2028 · billed to Bot Factory GmbH</p>
        </div>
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
          Update payment method
        </button>
      </div>
    </div>
  );
}
