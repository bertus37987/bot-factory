import type { PreviewMeta } from "@gallery/lib/manifest";
import "./atoms.css";

export const meta: PreviewMeta = {
  title: "Buttons: variants, sizes, states",
  kind: "element",
  description:
    "Every button variant at every size, with the live control and a static replica of hover, pressed, focus and disabled beside it.",
  tags: ["atoms", "control", "states"],
};

const VARIANTS = ["primary", "ghost", "danger"] as const;
const SIZES = ["sm", "md", "lg"] as const;
const STATES = ["default", "hover", "pressed", "focus", "disabled", "loading"] as const;

const eyebrow = {
  margin: "0 0 10px",
  fontFamily: "var(--f-mono)",
  fontSize: 10,
  letterSpacing: "0.09em",
  textTransform: "uppercase" as const,
  color: "var(--f-ink-muted)",
};

const row = { display: "flex", flexWrap: "wrap" as const, alignItems: "center", gap: 10 };

function Label({ children }: { children: string }) {
  return <p style={eyebrow}>{children}</p>;
}

function PlusIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">
      <path d="M8 3.2v9.6M3.2 8h9.6" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
    </svg>
  );
}

function GearIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true" focusable="false">
      <circle cx="8" cy="8" r="2.4" stroke="currentColor" strokeWidth="1.5" />
      <path
        d="M8 1.8v1.7M8 12.5v1.7M2.2 8h1.7M12.1 8h1.7M3.9 3.9l1.2 1.2M10.9 10.9l1.2 1.2M12.1 3.9l-1.2 1.2M5.1 10.9l-1.2 1.2"
        stroke="currentColor"
        strokeWidth="1.4"
        strokeLinecap="round"
      />
    </svg>
  );
}

export default function ButtonsPreview() {
  return (
    <div
      style={{
        display: "grid",
        gap: 26,
        boxSizing: "border-box",
        width: "100%",
        maxWidth: 720,
        padding: 28,
        border: "1px solid var(--f-border)",
        borderRadius: 14,
      }}
    >
      <header>
        <Label>atoms / buttons</Label>
        <h2 style={{ margin: "0 0 4px", fontSize: 20, fontWeight: 600, letterSpacing: "-0.01em" }}>Buttons</h2>
        <p style={{ margin: 0, fontSize: 13, lineHeight: 1.55, color: "var(--f-ink-muted)", maxWidth: 520 }}>
          One primary action per screen. Ghost is for inline dismissal, danger only for work that cannot be undone.
        </p>
      </header>

      <section>
        <Label>Variants</Label>
        <div style={row}>
          {VARIANTS.map((variant) => (
            <button key={variant} type="button" className="fx-btn" data-variant={variant}>
              {variant === "primary" ? "Create bot" : variant === "ghost" ? "Open ledger" : "Stop run"}
            </button>
          ))}
          <button type="button" className="fx-btn" data-variant="secondary" disabled>
            Disabled
          </button>
        </div>
      </section>

      <section>
        <Label>Sizes</Label>
        <div style={row}>
          {SIZES.map((size) => (
            <button
              key={size}
              type="button"
              className="fx-btn"
              data-variant="primary"
              data-size={size === "md" ? undefined : size}
            >
              {size.toUpperCase()}
            </button>
          ))}
          <button type="button" className="fx-btn" data-size="sm">
            Compact
          </button>
        </div>
      </section>

      <section>
        <Label>States, live and replicated</Label>
        <div style={{ display: "grid", gap: 10 }}>
          {VARIANTS.map((variant) => (
            <div key={variant} style={row}>
              <span style={{ ...eyebrow, margin: 0, width: 64 }}>{variant}</span>
              {STATES.map((state) =>
                state === "default" ? (
                  <button key={state} type="button" className="fx-btn" data-variant={variant}>
                    default
                  </button>
                ) : (
                  <button
                    // Replicated states are not interactive: a real hover cannot be rendered.
                    key={state}
                    type="button"
                    className="fx-btn"
                    data-variant={variant}
                    data-state={state}
                    disabled={state === "disabled"}
                    tabIndex={-1}
                    aria-hidden="true"
                  >
                    {state === "loading" ? (
                      <>
                        <span className="fx-spinner" aria-hidden="true" />
                        loading
                      </>
                    ) : (
                      state
                    )}
                  </button>
                ),
              )}
            </div>
          ))}
        </div>
      </section>

      <section>
        <Label>Icon and full width</Label>
        <div style={row}>
          <button type="button" className="fx-btn" data-variant="primary">
            <PlusIcon />
            New project
          </button>
          <button type="button" className="fx-btn" data-variant="ghost">
            <GearIcon />
            Settings
          </button>
        </div>
        <button type="button" className="fx-btn" data-variant="primary" style={{ width: "100%", marginTop: 10 }}>
          Full-width action
        </button>
      </section>
    </div>
  );
}
