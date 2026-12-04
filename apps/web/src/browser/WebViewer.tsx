import { ShieldAlert } from "lucide-react";
import type { CSSProperties, JSX } from "react";
import { validateLoopbackWebUrl, validateWebViewerSource } from "./types";

export interface WebViewerProps {
  url: string;
  proxyUrl?: string | null;
  viewportWidth?: number;
  viewportHeight?: number;
}

export function WebViewer({
  url,
  proxyUrl,
  viewportWidth,
  viewportHeight,
}: WebViewerProps): JSX.Element {
  const targetValidation = validateWebViewerSource(url);
  const proxyValidation = proxyUrl ? validateWebViewerSource(proxyUrl) : null;

  // When a non-proxy target URL is supplied, still require strict loopback validation on it
  // even if a proxyUrl is also provided.
  const urlGuard = url.trim().startsWith("/api/projects/")
    ? targetValidation
    : validateLoopbackWebUrl(url);

  if (!urlGuard.allowed) {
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
          background: "var(--bg-surface)",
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
          <div>{urlGuard.message}</div>
          <div style={{ marginTop: 6, fontSize: "var(--text-xs)", color: "var(--ink-secondary)" }}>
            Allowed examples: <code>http://127.0.0.1:3000</code>, <code>http://localhost:8080</code>, or a daemon
            preview proxy path.
          </div>
        </div>
      </div>
    );
  }

  const activeSrc = proxyValidation?.allowed ? proxyValidation.normalizedUrl : urlGuard.normalizedUrl;

  const frameStyle: CSSProperties =
    viewportWidth && viewportHeight
      ? {
          width: viewportWidth,
          maxWidth: "100%",
          height: viewportHeight,
          minHeight: Math.min(480, viewportHeight),
          border: "var(--nous-hairline)",
          display: "block",
          background: "var(--web-viewer-canvas)",
          margin: "0 auto",
        }
      : {
          width: "100%",
          height: "100%",
          border: "none",
          display: "block",
          background: "var(--bg-canvas)",
        };

  return (
    <iframe
      className="iab-web-frame"
      title={urlGuard.normalizedUrl}
      src={activeSrc}
      sandbox="allow-same-origin allow-scripts allow-forms allow-popups"
      referrerPolicy="no-referrer"
      style={frameStyle}
    />
  );
}
