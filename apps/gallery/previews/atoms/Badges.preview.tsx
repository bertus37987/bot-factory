import type { PreviewMeta } from "@gallery/lib/manifest";
import { useState, type ReactNode } from "react";
import "./atoms.css";

export const meta: PreviewMeta = {
  title: "Pills: status, counts, tags",
  kind: "element",
  description: "Status pills, numeric counts, removable tags and keyboard hints sharing one set of sizes and tones.",
  tags: ["atoms", "status"],
};

const eyebrow = {
  margin: 0,
  fontFamily: "var(--f-mono)",
  fontSize: 10,
  letterSpacing: "0.09em",
  textTransform: "uppercase" as const,
  color: "var(--f-ink-muted)",
};

const groupLabel = {
  margin: "0 0 10px",
  fontSize: 11,
  fontWeight: 600,
  letterSpacing: "0.07em",
  textTransform: "uppercase" as const,
  color: "var(--f-ink-muted)",
};

type Tone = "neutral" | "accent" | "danger";

const TONE: Record<Tone, { color: string; background: string; border: string }> = {
  neutral: {
    color: "var(--f-ink-muted)",
    background: "color-mix(in srgb, var(--f-ink) 6%, transparent)",
    border: "var(--f-border)",
  },
  // Amber carries the tone in the border and dot; the label stays at ink contrast so the
  // same pill is legible on the dark and the light ground.
  accent: {
    color: "var(--f-ink)",
    background: "color-mix(in srgb, #d97a35 14%, transparent)",
    border: "color-mix(in srgb, #d97a35 45%, var(--f-border))",
  },
  danger: {
    color: "var(--f-danger)",
    background: "color-mix(in srgb, var(--f-danger) 10%, transparent)",
    border: "color-mix(in srgb, var(--f-danger) 42%, var(--f-border))",
  },
};

function Pill({ tone, children }: { tone: Tone; children: ReactNode }) {
  const palette = TONE[tone];
  return (
    <span
      style={{
        display: "inline-flex",
        alignItems: "center",
        gap: 6,
        height: 22,
        padding: "0 9px",
        borderRadius: 999,
        border: `1px solid ${palette.border}`,
        background: palette.background,
        color: palette.color,
        fontSize: 11.5,
        fontWeight: 550,
        letterSpacing: "0.01em",
        whiteSpace: "nowrap",
      }}
    >
      {children}
    </span>
  );
}

function Dot({ tone }: { tone: Tone }) {
  const color = tone === "danger" ? "var(--f-danger)" : tone === "accent" ? "#d97a35" : "var(--f-ink-muted)";
  return <span aria-hidden="true" style={{ width: 6, height: 6, borderRadius: "50%", background: color, flex: "0 0 auto" }} />;
}

const STATUSES = [
  { label: "Passing", tone: "neutral" as Tone, dot: "neutral" as Tone },
  { label: "Running", tone: "accent" as Tone, dot: "accent" as Tone },
  { label: "Flaky", tone: "danger" as Tone, dot: "danger" as Tone },
  { label: "Queued", tone: "neutral" as Tone, dot: "neutral" as Tone },
];

export default function BadgesPreview() {
  const [tags, setTags] = useState(["regression", "checkout", "needs-review", "p0"]);
  const [count, setCount] = useState(3);

  return (
    <div style={{ boxSizing: "border-box", width: "100%", maxWidth: 660, padding: 28, border: "1px solid var(--f-border)", borderRadius: 14 }}>
      <p style={eyebrow}>atoms / pills</p>
      <h2 style={{ margin: "8px 0 4px", fontSize: 20, fontWeight: 600, letterSpacing: "-0.01em" }}>Pills</h2>
      <p style={{ margin: "0 0 22px", fontSize: 13, color: "var(--f-ink-muted)", maxWidth: 470 }}>
        Status is carried by a dot and a word, not by hue alone. Counts use tabular figures so a row of them stays
        aligned.
      </p>

      <section aria-labelledby="pill-status" style={{ marginBottom: 24 }}>
        <h3 id="pill-status" style={groupLabel}>
          Run status
        </h3>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          {STATUSES.map((status) => (
            <Pill key={status.label} tone={status.tone}>
              <Dot tone={status.dot} />
              {status.label}
            </Pill>
          ))}
        </div>
      </section>

      <section aria-labelledby="pill-counts" style={{ marginBottom: 24 }}>
        <h3 id="pill-counts" style={groupLabel}>
          Counts
        </h3>
        <div style={{ display: "flex", gap: 10, flexWrap: "wrap", alignItems: "center" }}>
          <Pill tone="neutral">12 runs</Pill>
          <Pill tone="accent">{count} unread</Pill>
          <Pill tone="danger">2 failed</Pill>
          <Pill tone="neutral">9+</Pill>
          <button
            type="button"
            className="fx-btn"
            data-variant="secondary"
            data-size="sm"
            onClick={() => setCount((current) => (current >= 9 ? 0 : current + 1))}
            aria-label="Increase the unread counter"
          >
            Bump count
          </button>
        </div>
      </section>

      <section aria-labelledby="pill-tags" style={{ marginBottom: 24 }}>
        <h3 id="pill-tags" style={groupLabel}>
          Tags, removable
        </h3>
        {tags.length === 0 ? (
          <p style={{ margin: 0, fontSize: 12, color: "var(--f-ink-muted)" }}>No tags left. Reload the preview to reset.</p>
        ) : (
          <ul style={{ display: "flex", gap: 8, flexWrap: "wrap", margin: 0, padding: 0, listStyle: "none" }}>
            {tags.map((tag) => (
              <li
                key={tag}
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  height: 24,
                  paddingLeft: 10,
                  paddingRight: 4,
                  gap: 4,
                  borderRadius: 999,
                  border: "1px solid var(--f-border)",
                  background: "color-mix(in srgb, var(--f-ink) 5%, transparent)",
                  fontSize: 11.5,
                  color: "var(--f-ink)",
                }}
              >
                {tag}
                <button
                  type="button"
                  onClick={() => setTags((current) => current.filter((value) => value !== tag))}
                  aria-label={`Remove tag ${tag}`}
                  style={{
                    display: "grid",
                    placeItems: "center",
                    width: 18,
                    height: 18,
                    border: 0,
                    borderRadius: "50%",
                    background: "transparent",
                    color: "var(--f-ink-muted)",
                    cursor: "pointer",
                    padding: 0,
                  }}
                >
                  <svg width="9" height="9" viewBox="0 0 10 10" aria-hidden="true" focusable="false">
                    <path d="M1 1l8 8M9 1l-8 8" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
                  </svg>
                </button>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section aria-labelledby="pill-keys" style={{ paddingTop: 20, borderTop: "1px solid var(--f-border)" }}>
        <h3 id="pill-keys" style={groupLabel}>
          Keyboard hints
        </h3>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", alignItems: "center" }}>
          {["/", "g", "d", "0"].map((key) => (
            <kbd
              key={key}
              style={{
                minWidth: 24,
                height: 22,
                padding: "0 6px",
                border: "1px solid var(--f-border)",
                borderBottomColor: "color-mix(in srgb, var(--f-ink) 32%, var(--f-border))",
                borderRadius: 5,
                background: "color-mix(in srgb, var(--f-ink) 6%, transparent)",
                color: "var(--f-ink)",
                fontFamily: "var(--f-mono)",
                fontSize: 11,
                lineHeight: "20px",
                textAlign: "center",
              }}
            >
              {key}
            </kbd>
          ))}
          <span style={{ fontSize: 12, color: "var(--f-ink-muted)" }}>opens search / grid / theme / reset zoom</span>
        </div>
      </section>
    </div>
  );
}
