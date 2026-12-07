import { StrictMode, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { errorMessage } from "./lib/errors";
import type { PreviewKind } from "./lib/manifest";
import { findEntry, manifestEntries } from "./lib/manifestModule";
import { PreviewErrorBoundary } from "./lib/PreviewErrorBoundary";
import {
  FRAME_CONFIG,
  FRAME_ERROR,
  FRAME_READY,
  isPreviewKind,
  isThemeName,
  readFrameRoute,
  type ThemeName,
} from "./lib/protocol";
import "./styles/frame.css";

/**
 * Frame entry point.
 *
 * One preview renders per document, in its own React root, inside its own iframe. That is
 * what keeps two previews from sharing a stylesheet's `:root` block, a global event
 * listener, or a portal target — the isolation is the reason the iframe exists at all.
 */

const ZOOM_VAR = "--gallery-zoom";

function applyTheme(theme: ThemeName): void {
  document.documentElement.dataset.theme = theme;
}

function applyZoom(zoom: number): void {
  const safe = Number.isFinite(zoom) && zoom > 0 ? zoom : 1;
  document.documentElement.style.setProperty(ZOOM_VAR, String(safe));
}

function applyKind(kind: PreviewKind): void {
  document.documentElement.dataset.kind = kind;
}

function postToShell(message: unknown): void {
  // Same-origin frame, so the parent can be addressed with a concrete origin. When this
  // document is opened directly (no parent) the post goes to itself and is ignored.
  try {
    window.parent.postMessage(message, window.location.origin);
  } catch {
    // A closed or navigated-away parent is not an error worth surfacing.
  }
}

function reportError(id: string, message: string): void {
  postToShell({ type: FRAME_ERROR, id, message });
}

function renderFailure(root: Root, id: string, message: string): void {
  postToShell({ type: FRAME_ERROR, id, message });
  root.render(
    <div className="frame-failure" role="alert">
      <p className="frame-failure-title">Preview failed</p>
      <pre className="frame-failure-message">{message}</pre>
      {id && !message.includes(id) ? <p className="frame-failure-hint">id: {id}</p> : null}
    </div>,
  );
}

function renderPreview(root: Root, id: string, node: ReactNode, onError: (message: string) => void): void {
  root.render(
    <StrictMode>
      <PreviewErrorBoundary
        onError={onError}
        fallback={(message) => (
          <div className="frame-failure" role="alert">
            <p className="frame-failure-title">Preview threw</p>
            <pre className="frame-failure-message">{message}</pre>
            <p className="frame-failure-hint">{id}</p>
          </div>
        )}
      >
        {node}
      </PreviewErrorBoundary>
    </StrictMode>,
  );
}

async function boot(): Promise<void> {
  const rootElement = document.getElementById("root");
  if (!rootElement) return;
  const root = createRoot(rootElement);
  const { id, theme } = readFrameRoute(window.location.search);
  applyTheme(theme);
  applyZoom(1);

  if (manifestEntries.length === 0) {
    renderFailure(root, id, "No previews found. Add a *.preview.tsx file under a preview root.");
    return;
  }

  const entry = findEntry(id);
  if (!entry) {
    renderFailure(root, id, `Unknown preview id: ${id || "(none)"}`);
    return;
  }

  let loaded: Awaited<ReturnType<typeof entry.load>>;
  try {
    loaded = await entry.load();
  } catch (error) {
    // Module-level throw: a broken import never reaches an error boundary.
    renderFailure(root, id, `Import failed: ${errorMessage(error)}`);
    return;
  }

  const Component = loaded?.default;
  if (typeof Component !== "function") {
    renderFailure(root, id, "Preview module has no default React component export.");
    return;
  }

  const meta = loaded.meta;
  const kind: PreviewKind = isPreviewKind(meta?.kind) ? meta.kind : "element";
  const title = meta?.title?.trim() || entry.titleHint.trim() || entry.name;
  applyKind(kind);

  renderPreview(root, id, <Component />, (message) => reportError(id, message));

  postToShell({ type: FRAME_READY, id, kind, title });
}

window.addEventListener("message", (event: MessageEvent) => {
  if (event.origin !== window.location.origin) return;
  const data = event.data;
  if (typeof data !== "object" || data === null) return;
  const record = data as Record<string, unknown>;
  if (record.type !== FRAME_CONFIG) return;
  if (isThemeName(record.theme)) applyTheme(record.theme);
  if (typeof record.zoom === "number") applyZoom(record.zoom);
});

void boot();
