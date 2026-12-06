import { Monitor, ShieldAlert, Smartphone, Tablet } from "lucide-react";
import { useState, type JSX } from "react";
import { validateLoopbackWebUrl, type WebViewportPreset } from "./types";

export interface WebViewerProps {
  url: string;
  initialViewport?: WebViewportPreset;
}

const VIEWPORT_WIDTHS: Record<WebViewportPreset, string> = {
  desktop: "100%",
  tablet: "768px",
  mobile: "390px",
};

export function WebViewer({ url, initialViewport = "desktop" }: WebViewerProps): JSX.Element {
  const [viewport, setViewport] = useState<WebViewportPreset>(initialViewport);
  const validation = validateLoopbackWebUrl(url);

  if (!validation.allowed) {
    return (
      <div
        className="iab-web-blocked"
        style={{
          height: "100%",
          display: "flex",
          flexDirection: "column",
          alignItems: "center",
          justifyContent: "center",
          gap: 10,
          padding: 32,
          textAlign: "center",
          background: "var(--bg-surface-subtle)",
        }}
      >
        <ShieldAlert size={22} strokeWidth={1.4} color="var(--status-warning-ink)" />
        <div
          role="alert"
          style={{
            maxWidth: 440,
            padding: "12px 16px",
            borderRadius: "var(--radius-md)",
            border: "1px solid var(--status-warning-border)",
            background: "var(--status-warning-bg)",
            color: "var(--status-warning-ink)",
            fontSize: "var(--text-sm)",
            lineHeight: "var(--leading-normal)",
          }}
        >
          <div>{validation.message}</div>
          <div style={{ marginTop: 6, fontSize: "var(--text-xs)", color: "var(--ink-secondary)" }}>
            Allowed examples: <code>http://127.0.0.1:3000</code> or <code>http://localhost:8080</code>.
          </div>
        </div>
      </div>
    );
  }

  return (
    <div
      className="iab-web-shell"
      style={{
        height: "100%",
        display: "flex",
        flexDirection: "column",
        background: "var(--bg-canvas)",
      }}
    >
      <div
        className="iab-viewport-bar"
        style={{
          display: "flex",
          alignItems: "center",
          justifyContent: "space-between",
          padding: "6px 10px",
          borderBottom: "var(--hairline)",
          background: "var(--bg-surface)",
          gap: 8,
        }}
      >
        <div style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
          <button
            type="button"
            className={`btn xs ${viewport === "desktop" ? "primary" : "ghost"}`}
            onClick={() => setViewport("desktop")}
            title="Desktop viewport (100%)"
          >
            <Monitor size={12} strokeWidth={1.6} />
            <span>Desktop</span>
          </button>
          <button
            type="button"
            className={`btn xs ${viewport === "tablet" ? "primary" : "ghost"}`}
            onClick={() => setViewport("tablet")}
            title="Tablet viewport (768px)"
          >
            <Tablet size={12} strokeWidth={1.6} />
            <span>768px</span>
          </button>
          <button
            type="button"
            className={`btn xs ${viewport === "mobile" ? "primary" : "ghost"}`}
            onClick={() => setViewport("mobile")}
            title="Mobile viewport (390px)"
          >
            <Smartphone size={12} strokeWidth={1.6} />
            <span>390px</span>
          </button>
        </div>
        <span className="mono-tag">{viewport} ({VIEWPORT_WIDTHS[viewport]})</span>
      </div>

      <div
        style={{
          flex: 1,
          display: "flex",
          justifyContent: "center",
          alignItems: "stretch",
          overflow: "auto",
          padding: viewport === "desktop" ? 0 : 12,
          background: "var(--bg-canvas)",
        }}
      >
        <iframe
          className="iab-web-frame"
          title={validation.normalizedUrl}
          src={validation.normalizedUrl}
          sandbox="allow-scripts allow-forms"
          style={{
            width: VIEWPORT_WIDTHS[viewport],
            maxWidth: "100%",
            height: "100%",
            border: viewport === "desktop" ? "none" : "var(--hairline)",
            borderRadius: viewport === "desktop" ? 0 : "var(--radius-md)",
            display: "block",
            background: "var(--bg-elevated)",
          }}
        />
      </div>
    </div>
  );
}
