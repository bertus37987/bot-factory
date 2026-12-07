import type { PreviewMeta } from "@gallery/lib/manifest";
import { useState } from "react";
import "./atoms.css";

export const meta: PreviewMeta = {
  title: "Fields: focus, error, disabled",
  kind: "element",
  description: "Text, password, search and textarea inputs with label, hint and error wiring, plus the focus ring.",
  tags: ["atoms", "form", "states"],
};

const eyebrow = {
  margin: 0,
  fontFamily: "var(--f-mono)",
  fontSize: 10,
  letterSpacing: "0.09em",
  textTransform: "uppercase" as const,
  color: "var(--f-ink-muted)",
};

const hint = { margin: "6px 0 0", fontSize: 11.5, color: "var(--f-ink-muted)", lineHeight: 1.45 };
const errorText = { ...hint, color: "var(--f-danger)" };

function SearchIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">
      <circle cx="7" cy="7" r="4.2" stroke="currentColor" strokeWidth="1.5" />
      <path d="m10.4 10.4 3 3" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
    </svg>
  );
}

export default function InputsPreview() {
  const [secret, setSecret] = useState("sk-live-3f9a41c27be8");
  const [revealed, setRevealed] = useState(false);

  return (
    <div style={{ boxSizing: "border-box", width: "100%", maxWidth: 620, padding: 28, border: "1px solid var(--f-border)", borderRadius: 14 }}>
      <p style={eyebrow}>atoms / fields</p>
      <h2 style={{ margin: "8px 0 4px", fontSize: 20, fontWeight: 600, letterSpacing: "-0.01em" }}>Fields</h2>
      <p style={{ margin: "0 0 22px", fontSize: 13, color: "var(--f-ink-muted)", maxWidth: 480 }}>
        Labels sit above the control, hints and errors below it, and the border carries validation so the text does
        not have to shout.
      </p>

      <div style={{ display: "grid", gap: 18 }}>
        <div>
          <label className="fx-label" htmlFor="fx-workspace">
            Workspace name
          </label>
          <input id="fx-workspace" className="fx-field" defaultValue="Bot Factory Studio" />
          <p style={hint}>Shown in the sidebar and on shared run links.</p>
        </div>

        <div>
          <label className="fx-label" htmlFor="fx-email">
            Owner email
          </label>
          <input id="fx-email" type="email" className="fx-field" defaultValue="ada@bot-factory.dev" />
        </div>

        <div>
          <label className="fx-label" htmlFor="fx-focus">
            Focus ring, shown without stealing focus
          </label>
          <input id="fx-focus" className="fx-field" data-state="focus" readOnly defaultValue="https://bot-factory.dev/runs/4182" />
          <p style={hint}>The ring is the same amber as the gallery selection, at 2px.</p>
        </div>

        <div>
          <label className="fx-label" htmlFor="fx-daemon">
            Daemon URL
          </label>
          <input
            id="fx-daemon"
            className="fx-field"
            defaultValue="http://127.0.0.1:9/"
            aria-invalid="true"
            aria-describedby="fx-daemon-error"
          />
          <p id="fx-daemon-error" style={errorText} role="alert">
            Connection refused. Start the daemon with bun run dev:daemon, then retry.
          </p>
        </div>

        <div>
          <label className="fx-label" htmlFor="fx-token">
            API token
          </label>
          <div style={{ position: "relative" }}>
            <input
              id="fx-token"
              className="fx-field"
              value={secret}
              type={revealed ? "text" : "password"}
              onChange={(event) => setSecret(event.target.value)}
              style={{ paddingRight: 64 }}
            />
            <button
              type="button"
              className="fx-btn"
              data-variant="ghost"
              data-size="sm"
              onClick={() => setRevealed((current) => !current)}
              aria-pressed={revealed}
              style={{ position: "absolute", top: 3, right: 3 }}
            >
              {revealed ? "Hide" : "Show"}
            </button>
          </div>
          <p style={hint}>Readable only from this machine. Reveal is a visual toggle, not a permission change.</p>
        </div>

        <div>
          <label className="fx-label" htmlFor="fx-search">
            Search runs
          </label>
          <div style={{ position: "relative", display: "flex", alignItems: "center" }}>
            <span style={{ position: "absolute", left: 10, display: "flex", color: "var(--f-ink-muted)" }}>
              <SearchIcon />
            </span>
            <input id="fx-search" type="search" className="fx-field" placeholder="Filter by bot or branch" style={{ paddingLeft: 30 }} />
          </div>
        </div>

        <div>
          <label className="fx-label" htmlFor="fx-notes">
            Review notes
          </label>
          <textarea id="fx-notes" className="fx-field" rows={3} defaultValue="Retried the flaky spec twice; both runs passed." />
          <p style={hint}>Markdown is not parsed here. Keep notes to one or two lines.</p>
        </div>

        <div>
          <label className="fx-label" htmlFor="fx-locked">
            Region
          </label>
          <input id="fx-locked" className="fx-field" defaultValue="eu-west-1 (locked by plan)" disabled />
          <p style={hint}>Set at workspace creation. Contact the owner to move it.</p>
        </div>

      </div>
    </div>
  );
}
