import type { PreviewMeta } from "@gallery/lib/manifest";
// Button paint comes from the atoms preview stylesheet so this fixture does not need a copy.
import "../atoms/atoms.css";

export const meta: PreviewMeta = {
  title: "Empty states: first run and no results",
  kind: "element",
  description: "Two empty screens that have to earn their space: nothing created yet, and nothing matching a search.",
  tags: ["patterns", "empty", "copy"],
};

function TrayIcon() {
  return (
    <svg width="34" height="34" viewBox="0 0 40 40" fill="none" aria-hidden="true" focusable="false">
      <path
        d="M7 22.5h7l2.4 4h7.2l2.4-4h7"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M7 22.5 10.8 12h18.4L33 22.5V28a2.5 2.5 0 0 1-2.5 2.5h-21A2.5 2.5 0 0 1 7 28v-5.5Z"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinejoin="round"
      />
    </svg>
  );
}

function SearchEmptyIcon() {
  return (
    <svg width="30" height="30" viewBox="0 0 40 40" fill="none" aria-hidden="true" focusable="false">
      <circle cx="18" cy="18" r="9.5" stroke="currentColor" strokeWidth="1.6" />
      <path d="m25.2 25.2 6.3 6.3" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
      <path d="M14 18h8" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
    </svg>
  );
}

const card = {
  display: "grid",
  justifyItems: "center",
  gap: 0,
  padding: "34px 24px",
  border: "1px dashed var(--f-border)",
  borderRadius: 12,
  textAlign: "center" as const,
};

export default function EmptyStatePreview() {
  return (
    <div style={{ display: "grid", gap: 16, width: "100%", maxWidth: 560 }}>
      <section style={card} aria-labelledby="fx-empty-new">
        <span
          style={{
            display: "grid",
            placeItems: "center",
            width: 58,
            height: 58,
            marginBottom: 14,
            borderRadius: 14,
            border: "1px solid var(--f-border)",
            background: "color-mix(in srgb, var(--f-ink) 4%, transparent)",
            color: "var(--f-ink-muted)",
          }}
        >
          <TrayIcon />
        </span>
        <h2 id="fx-empty-new" style={{ margin: 0, fontSize: 15, fontWeight: 600 }}>
          No runs yet
        </h2>
        <p style={{ margin: "6px 0 18px", fontSize: 12.5, color: "var(--f-ink-muted)", maxWidth: 330, lineHeight: 1.5 }}>
          Pick a bot and send it a task. The first run usually finishes in under a minute, and every run keeps its
          diff for a week.
        </p>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", justifyContent: "center" }}>
          <button type="button" className="fx-btn" data-variant="primary">
            Start a run
          </button>
          <button type="button" className="fx-btn" data-variant="ghost">
            Read the guide
          </button>
        </div>
      </section>

      <section style={{ ...card, padding: "26px 24px" }} aria-labelledby="fx-empty-search">
        <span
          style={{
            display: "grid",
            placeItems: "center",
            width: 46,
            height: 46,
            marginBottom: 12,
            borderRadius: 12,
            border: "1px solid var(--f-border)",
            color: "var(--f-ink-muted)",
          }}
        >
          <SearchEmptyIcon />
        </span>
        <h2 id="fx-empty-search" style={{ margin: 0, fontSize: 14, fontWeight: 600 }}>
          No results for "ledger export"
        </h2>
        <p style={{ margin: "6px 0 14px", fontSize: 12.5, color: "var(--f-ink-muted)" }}>
          Search covers bot names, branches and run ids. Try a shorter term.
        </p>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap", justifyContent: "center" }}>
          <button type="button" className="fx-btn" data-variant="secondary" data-size="sm">
            Clear search
          </button>
          <button type="button" className="fx-btn" data-variant="ghost" data-size="sm">
            Show all runs
          </button>
        </div>
      </section>
    </div>
  );
}
