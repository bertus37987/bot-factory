import type { PreviewMeta } from "@gallery/lib/manifest";
import { useState } from "react";
import "../atoms/atoms.css";
import "./patterns.css";

export const meta: PreviewMeta = {
  title: "Settings panel: notifications",
  kind: "element",
  description: "Grouped preferences with switches, a radio group and a select, plus the save bar a panel needs.",
  tags: ["patterns", "settings", "form"],
};

const sectionTitle = {
  margin: "0 0 2px",
  fontSize: 13,
  fontWeight: 600,
};

const sectionHint = {
  margin: 0,
  fontSize: 11.5,
  color: "var(--f-ink-muted)",
  lineHeight: 1.5,
};

const switchRow = {
  display: "flex",
  alignItems: "center",
  justifyContent: "space-between",
  gap: 24,
  padding: "12px 0",
  borderTop: "1px solid color-mix(in srgb, var(--f-border) 65%, transparent)",
};

function Switch({ checked, label, onChange }: { checked: boolean; label: string; onChange: (next: boolean) => void }) {
  return (
    <label className="fx-switch">
      <input type="checkbox" aria-label={label} checked={checked} onChange={(event) => onChange(event.target.checked)} />
      <span className="fx-switch-track" aria-hidden="true" />
    </label>
  );
}

export default function SettingsPanelPreview() {
  const [runDone, setRunDone] = useState(true);
  const [runFailed, setRunFailed] = useState(true);
  const [digest, setDigest] = useState(false);
  const [cadence, setCadence] = useState("daily");

  return (
    <div style={{ width: "100%", maxWidth: 580, border: "1px solid var(--f-border)", borderRadius: 12 }}>
      <div style={{ padding: "16px 18px 14px", borderBottom: "1px solid var(--f-border)" }}>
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
          workspace / notifications
        </p>
        <h2 style={{ margin: "6px 0 0", fontSize: 15, fontWeight: 600 }}>What reaches your inbox</h2>
      </div>

      <div style={{ padding: "4px 18px 0" }}>
        <div style={switchRow}>
          <div>
            <h3 style={sectionTitle}>Run finished</h3>
            <p style={sectionHint}>One email per successful run, batched after three in a row.</p>
          </div>
          <Switch checked={runDone} label="Email me when a run finishes" onChange={setRunDone} />
        </div>

        <div style={switchRow}>
          <div>
            <h3 style={sectionTitle}>Run failed</h3>
            <p style={sectionHint}>Sent immediately, ignoring quiet hours.</p>
          </div>
          <Switch checked={runFailed} label="Email me when a run fails" onChange={setRunFailed} />
        </div>

        <div style={switchRow}>
          <div>
            <h3 style={sectionTitle}>Weekly digest</h3>
            <p style={sectionHint}>Spend, pass rate and the three slowest runs.</p>
          </div>
          <Switch checked={digest} label="Email me a weekly digest" onChange={setDigest} />
        </div>

        <fieldset style={{ margin: 0, padding: "14px 0 4px", border: 0, borderTop: "1px solid color-mix(in srgb, var(--f-border) 65%, transparent)" }}>
          <legend style={{ ...sectionTitle, padding: 0 }}>Failure digest cadence</legend>
          <p style={{ ...sectionHint, margin: "2px 0 10px" }}>Applies only while run failures are muted overnight.</p>
          <div style={{ display: "grid", gap: 8 }}>
            {[
              { value: "immediate", label: "Immediately", hint: "one mail per failure" },
              { value: "daily", label: "Daily at 09:00", hint: "grouped by bot" },
              { value: "weekly", label: "Weekly on Monday", hint: "top five failures only" },
            ].map((option) => (
              <label
                key={option.value}
                style={{ display: "flex", alignItems: "center", gap: 9, fontSize: 12.5, cursor: "pointer" }}
              >
                <input
                  type="radio"
                  name="fx-cadence"
                  value={option.value}
                  checked={cadence === option.value}
                  onChange={() => setCadence(option.value)}
                  style={{ accentColor: "#d97a35", width: 14, height: 14, margin: 0 }}
                />
                <span>{option.label}</span>
                <span style={{ color: "var(--f-ink-muted)", fontSize: 11.5 }}>{option.hint}</span>
              </label>
            ))}
          </div>
        </fieldset>

        <div style={{ ...switchRow, paddingBottom: 18 }}>
          <div>
            <label htmlFor="fx-retention" style={sectionTitle}>
              Keep run logs for
            </label>
            <p style={sectionHint}>Older logs are dropped, not archived.</p>
          </div>
          <select
            id="fx-retention"
            defaultValue="14"
            style={{
              height: 32,
              padding: "0 8px",
              border: "1px solid var(--f-border)",
              borderRadius: 8,
              background: "color-mix(in srgb, var(--f-ink) 4%, transparent)",
              color: "var(--f-ink)",
              font: "inherit",
              fontSize: 12.5,
            }}
          >
            <option value="7">7 days</option>
            <option value="14">14 days</option>
            <option value="30">30 days</option>
            <option value="0">Forever</option>
          </select>
        </div>
      </div>

      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 16,
          padding: "12px 18px",
          borderTop: "1px solid var(--f-border)",
        }}
      >
        <span style={{ fontFamily: "var(--f-mono)", fontSize: 10.5, color: "var(--f-ink-muted)" }}>last saved 4 min ago</span>
        <div style={{ display: "flex", gap: 8 }}>
          <button type="button" className="fx-btn" data-variant="ghost" data-size="sm">
            Discard
          </button>
          <button type="button" className="fx-btn" data-variant="primary" data-size="sm">
            Save changes
          </button>
        </div>
      </div>
    </div>
  );
}
