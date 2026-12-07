import type { PreviewMeta } from "@gallery/lib/manifest";
import { useState } from "react";
import "../atoms/atoms.css";
import "./patterns.css";

export const meta: PreviewMeta = {
  title: "Dialog over a dimmed surface",
  kind: "element",
  description: "A destructive confirmation on top of a live screen, with cancel as the safe default and one danger action.",
  tags: ["patterns", "dialog", "overlay"],
};

const surfaceRow = {
  display: "flex",
  justifyContent: "space-between",
  gap: 16,
  padding: "10px 14px",
  borderTop: "1px solid color-mix(in srgb, var(--f-border) 70%, transparent)",
  fontSize: 12.5,
  color: "var(--f-ink-muted)",
};

export default function DialogPreview() {
  const [open, setOpen] = useState(true);

  return (
    <div style={{ width: "100%", maxWidth: 620 }}>
      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 12, marginBottom: 10 }}>
        <span
          style={{
            fontFamily: "var(--f-mono)",
            fontSize: 10,
            letterSpacing: "0.08em",
            textTransform: "uppercase",
            color: "var(--f-ink-muted)",
          }}
        >
          modal surface
        </span>
        <button type="button" className="fx-btn" data-variant="secondary" data-size="sm" onClick={() => setOpen((current) => !current)}>
          {open ? "Hide dialog" : "Show dialog"}
        </button>
      </div>

      <div
        style={{
          position: "relative",
          height: 400,
          border: "1px solid var(--f-border)",
          borderRadius: 12,
          overflow: "hidden",
        }}
      >
        <div
          className="fx-surface"
          data-dim={open ? "true" : "false"}
          aria-hidden={open ? "true" : undefined}
          style={{ position: "absolute", inset: 0, paddingBottom: 14, overflow: "hidden" }}
        >
        <header style={{ padding: "14px 14px 10px" }}>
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
            settings / bots
          </p>
          <h2 style={{ margin: "6px 0 2px", fontSize: 15, fontWeight: 600 }}>Forge</h2>
          <p style={{ margin: 0, fontSize: 12, color: "var(--f-ink-muted)" }}>
            Builder bot, 3 repositories, last run 4 minutes ago.
          </p>
        </header>
        <div style={{ ...surfaceRow, color: "var(--f-ink)" }}>
          <span>Repository</span>
          <span>bot-factory-gh</span>
        </div>
        <div style={surfaceRow}>
          <span>Model</span>
          <span>large, temperature 0.2</span>
        </div>
        <div style={surfaceRow}>
          <span>Monthly spend</span>
          <span>$41.20 of $120.00</span>
        </div>
        <div style={surfaceRow}>
          <span>Pinned prompts</span>
          <span>4</span>
        </div>
        <div style={surfaceRow}>
          <span>Webhook</span>
          <span>ci.bot-factory.dev/forge</span>
        </div>
        <div style={surfaceRow}>
          <span>Owner</span>
          <span>ada@bot-factory.dev</span>
        </div>
      </div>

      {open ? (
        <>
          <div className="fx-backdrop" aria-hidden="true" />
          <div style={{ position: "absolute", inset: 0, display: "grid", placeItems: "center", padding: 20 }}>
            <div
              role="dialog"
              aria-labelledby="fx-dialog-title"
              aria-describedby="fx-dialog-body"
              style={{
                boxSizing: "border-box",
                width: "100%",
                maxWidth: 372,
                padding: 20,
                border: "1px solid color-mix(in srgb, var(--f-ink) 20%, var(--f-border))",
                borderRadius: 12,
                background: "color-mix(in srgb, var(--f-ink) 7%, var(--f-bg))",
                boxShadow: "0 24px 60px -30px rgba(0, 0, 0, 0.7)",
              }}
            >
              <div style={{ display: "flex", alignItems: "flex-start", gap: 12 }}>
                <span
                  aria-hidden="true"
                  style={{
                    display: "grid",
                    placeItems: "center",
                    width: 30,
                    height: 30,
                    flex: "0 0 auto",
                    borderRadius: 8,
                    border: "1px solid color-mix(in srgb, var(--f-danger) 40%, var(--f-border))",
                    background: "color-mix(in srgb, var(--f-danger) 12%, transparent)",
                    color: "var(--f-danger)",
                  }}
                >
                  <svg width="14" height="14" viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">
                    <path d="M8 2.5v7M8 12.4v.6" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" />
                  </svg>
                </span>
                <div style={{ minWidth: 0 }}>
                  <h3 id="fx-dialog-title" style={{ margin: "2px 0 6px", fontSize: 14.5, fontWeight: 600 }}>
                    Delete this bot?
                  </h3>
                  <p id="fx-dialog-body" style={{ margin: 0, fontSize: 12.5, lineHeight: 1.5, color: "var(--f-ink-muted)" }}>
                    Forge and its 12 run records will be removed. Scheduled jobs that reference it stop immediately.
                    This cannot be undone.
                  </p>
                </div>
              </div>

              <div style={{ display: "flex", justifyContent: "flex-end", gap: 8, marginTop: 20 }}>
                <button type="button" className="fx-btn" data-variant="ghost" onClick={() => setOpen(false)}>
                  Cancel
                </button>
                <button type="button" className="fx-btn" data-variant="danger" onClick={() => setOpen(false)}>
                  Delete bot
                </button>
              </div>
            </div>
          </div>
        </>
      ) : null}
      </div>
    </div>
  );
}
