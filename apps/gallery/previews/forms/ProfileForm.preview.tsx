import type { PreviewMeta } from "@gallery/lib/manifest";
import { useId, useState, type FormEvent } from "react";
import "../atoms/atoms.css";

export const meta: PreviewMeta = {
  title: "Form: create a workspace",
  kind: "element",
  description: "A two-column field layout with a prefixed slug, an inline error, a consent checkbox and a submit row.",
  tags: ["forms", "layout", "validation"],
};

const label = {
  display: "block",
  marginBottom: 6,
  fontSize: 12,
  fontWeight: 550,
  color: "var(--f-ink)",
};

const hint = { margin: "6px 0 0", fontSize: 11, lineHeight: 1.45, color: "var(--f-ink-muted)" };
const errorHint = { ...hint, color: "var(--f-danger)" };

export default function ProfileFormPreview() {
  const formId = useId();
  const [status, setStatus] = useState<"idle" | "saved">("idle");
  const slugError = "Slug is already taken by the staging workspace.";

  function onSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setStatus("saved");
  }

  return (
    <form
      onSubmit={onSubmit}
      style={{ width: "100%", maxWidth: 560, border: "1px solid var(--f-border)", borderRadius: 12, overflow: "hidden" }}
    >
      <header style={{ padding: "16px 18px 14px", borderBottom: "1px solid var(--f-border)" }}>
        <h2 style={{ margin: 0, fontSize: 15, fontWeight: 600 }}>Create a workspace</h2>
        <p style={{ margin: "4px 0 0", fontSize: 12, color: "var(--f-ink-muted)" }}>
          One workspace holds bots, runs and billing. You can move bots later.
        </p>
      </header>

      <div style={{ display: "grid", gap: 16, padding: "16px 18px" }}>
        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))", gap: 14 }}>
          <div>
            <label style={label} htmlFor={`${formId}-name`}>
              Workspace name
            </label>
            <input id={`${formId}-name`} className="fx-field" defaultValue="Bot Factory" />
          </div>
          <div>
            <label style={label} htmlFor={`${formId}-slug`}>
              Slug
            </label>
            <div
              style={{
                display: "flex",
                alignItems: "center",
                border: "1px solid var(--f-danger)",
                borderRadius: 8,
                background: "color-mix(in srgb, var(--f-danger) 6%, transparent)",
                overflow: "hidden",
              }}
            >
              <span
                style={{
                  padding: "0 2px 0 10px",
                  fontFamily: "var(--f-mono)",
                  fontSize: 11,
                  color: "var(--f-ink-muted)",
                  whiteSpace: "nowrap",
                }}
              >
                bot-factory.dev/
              </span>
              <input
                id={`${formId}-slug`}
                defaultValue="studio"
                aria-invalid="true"
                aria-describedby={`${formId}-slug-error`}
                style={{
                  minWidth: 0,
                  flex: 1,
                  height: 34,
                  padding: "0 10px 0 0",
                  border: 0,
                  background: "transparent",
                  color: "var(--f-ink)",
                  font: "inherit",
                  fontSize: 13,
                  outline: "none",
                }}
              />
            </div>
            <p id={`${formId}-slug-error`} style={errorHint}>
              {slugError}
            </p>
          </div>
        </div>

        <div>
          <label style={label} htmlFor={`${formId}-owner`}>
            Owner email
          </label>
          <input id={`${formId}-owner`} type="email" className="fx-field" defaultValue="ada@bot-factory.dev" />
          <p style={hint}>Ownership transfers need a second owner, so add one from settings after creating.</p>
        </div>

        <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(180px, 1fr))", gap: 14 }}>
          <div>
            <label style={label} htmlFor={`${formId}-region`}>
              Region
            </label>
            <select
              id={`${formId}-region`}
              className="fx-field"
              defaultValue="eu"
              style={{ paddingRight: 6 }}
            >
              <option value="eu">eu-west-1</option>
              <option value="us">us-east-1</option>
              <option value="ap">ap-south-1</option>
            </select>
          </div>
          <div>
            <label style={label} htmlFor={`${formId}-model`}>
              Default model
            </label>
            <select id={`${formId}-model`} className="fx-field" defaultValue="large" style={{ paddingRight: 6 }}>
              <option value="large">large, 128k context</option>
              <option value="medium">medium, 32k context</option>
            </select>
          </div>
        </div>

        <label
          style={{
            display: "grid",
            gridTemplateColumns: "16px minmax(0, 1fr)",
            gap: 10,
            alignItems: "start",
            padding: "12px 0 2px",
            borderTop: "1px solid color-mix(in srgb, var(--f-border) 65%, transparent)",
            cursor: "pointer",
          }}
        >
          <input
            type="checkbox"
            defaultChecked
            style={{ width: 14, height: 14, margin: "2px 0 0", accentColor: "#d97a35" }}
          />
          <span style={{ fontSize: 12, lineHeight: 1.5, color: "var(--f-ink-muted)" }}>
            <span style={{ display: "block", color: "var(--f-ink)", fontWeight: 550 }}>Send me the setup checklist</span>
            Four short emails over the first week: connect a repo, invite a teammate, run a bot, set a budget.
          </span>
        </label>

        <p
          role="status"
          style={{
            margin: 0,
            minHeight: 18,
            fontFamily: "var(--f-mono)",
            fontSize: 11,
            color: status === "saved" ? "#d97a35" : "var(--f-ink-muted)",
          }}
        >
          {status === "saved" ? "validated locally, nothing was submitted" : ""}
        </p>
      </div>

      <div
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          gap: 16,
          padding: "12px 18px",
          borderTop: "1px solid var(--f-border)",
          background: "color-mix(in srgb, var(--f-ink) 2%, transparent)",
        }}
      >
        <span style={{ fontFamily: "var(--f-mono)", fontSize: 10.5, color: "var(--f-ink-muted)" }}>1 of 3 steps</span>
        <div style={{ display: "flex", gap: 8 }}>
          <button type="button" className="fx-btn" data-variant="ghost" data-size="sm">
            Back
          </button>
          <button type="submit" className="fx-btn" data-variant="primary" data-size="sm">
            Create workspace
          </button>
        </div>
      </div>
    </form>
  );
}
