/* --------------------------------------------------------------------------
 * Phase P10 — Sandboxed Choice Widget Runtime & Security Validators
 *
 * Pure TypeScript module (no React dependency) so both the web UI and daemon/
 * security test suites can fuzz CSP, srcdoc isolation, image URL safety, and
 * postMessage snapshot parsing directly.
 * ------------------------------------------------------------------------ */

export const WIDGET_IFRAME_SANDBOX_ATTR = "allow-scripts";

export const WIDGET_SANDBOX_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data:; font-src data:; connect-src 'none'; form-action 'none'; base-uri 'none';";

const SAFE_BASE64_IMAGE_RE = /^data:image\/(png|jpeg|jpg|webp|gif);base64,[A-Za-z0-9+/=\s]+$/i;
const SAFE_LOCAL_PROJECT_FILE_RE = /^\/api\/projects\/[A-Za-z0-9_-]+\/file\?path=[^\s"'<>]+$/;

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/**
 * Allows ONLY safe raster data URLs (PNG/JPEG/WebP/GIF — explicitly excluding SVG
 * script vectors) or same-origin local project file API endpoints.
 */
export function validateSafeImageDataUrl(raw: string | undefined | null): string | null {
  if (!raw || typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 500_000 || hasControlChars(trimmed)) return null;
  if (SAFE_BASE64_IMAGE_RE.test(trimmed)) return trimmed;
  if (SAFE_LOCAL_PROJECT_FILE_RE.test(trimmed)) return trimmed;
  return null;
}

function safeJsonForInlineScript(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

/**
 * Sanitizes dangerous head/navigation tags before embedding untrusted widget
 * HTML inside a CSP-locked, null-origin srcdoc iframe.
 */
export function sanitizeWidgetMarkup(rawHtml: string): string {
  return rawHtml
    .slice(0, 48_000)
    .replace(/<\s*base\b[^>]*>/gi, "")
    .replace(/<\s*meta\b[^>]*http-equiv\s*=\s*["']?refresh["']?[^>]*>/gi, "")
    .replace(/<\s*\/?\s*(?:html|head|body)\b[^>]*>/gi, "");
}

export interface BuildWidgetSrcdocOptions {
  cardId: string;
  optionId: string;
  widgetHtml: string;
  theme?: "dark" | "light";
}

/**
 * Builds a self-contained sub-50ms local srcdoc document with:
 * - Strict CSP blocking all network, external scripts, and base-uri hijacks
 * - Lightweight pre-bundled window.BFWidget helper (h/render/reportSnapshot)
 * - Automatic postMessage self-snapshot reporting for post-answer freezing
 */
export function buildSandboxedWidgetSrcdoc(opts: BuildWidgetSrcdocOptions): string {
  const cleanHtml = sanitizeWidgetMarkup(opts.widgetHtml || "");
  const safeCardId = safeJsonForInlineScript(opts.cardId);
  const safeOptionId = safeJsonForInlineScript(opts.optionId);
  const bg = opts.theme === "light" ? "#faf9f6" : "#080a10";
  const fg = opts.theme === "light" ? "#18181b" : "#f4f4f5";

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta http-equiv="Content-Security-Policy" content="${WIDGET_SANDBOX_CSP}" />
<style>
*,*::before,*::after{box-sizing:border-box}
html,body{margin:0;padding:0;background:${bg};color:${fg};font-family:system-ui,-apple-system,sans-serif;overflow:hidden}
#bf-widget-root{width:100%;min-height:96px}
</style>
<script>
(function(){
  var CARD_ID = ${safeCardId};
  var OPTION_ID = ${safeOptionId};
  function h(tag, props) {
    var el = document.createElement(tag);
    if (props) {
      for (var k in props) {
        if (!Object.prototype.hasOwnProperty.call(props, k)) continue;
        if (k === "style" && typeof props[k] === "object") Object.assign(el.style, props[k]);
        else if (k.slice(0, 2) === "on" && typeof props[k] === "function") el.addEventListener(k.slice(2).toLowerCase(), props[k]);
        else if (k === "className") el.className = String(props[k]);
        else el.setAttribute(k, String(props[k]));
      }
    }
    for (var i = 2; i < arguments.length; i++) {
      var child = arguments[i];
      if (child == null || child === false) continue;
      if (typeof child === "string" || typeof child === "number") el.appendChild(document.createTextNode(String(child)));
      else if (child instanceof Node) el.appendChild(child);
    }
    return el;
  }
  function reportSnapshot(customSummary) {
    try {
      var root = document.getElementById("bf-widget-root");
      var text = typeof customSummary === "string" && customSummary.trim()
        ? customSummary.trim()
        : (root && root.innerText ? root.innerText.replace(/\\s+/g, " ").trim() : "");
      var rect = root ? root.getBoundingClientRect() : { height: 116 };
      window.parent.postMessage({
        type: "bf_widget_snapshot",
        cardId: CARD_ID,
        optionId: OPTION_ID,
        textSummary: text.slice(0, 2000),
        height: Math.max(96, Math.min(280, Math.ceil(rect.height || 116)))
      }, "*");
    } catch (_e) {}
  }
  window.BFWidget = {
    h: h,
    render: function(node) {
      var root = document.getElementById("bf-widget-root");
      if (!root) return;
      root.innerHTML = "";
      if (node instanceof Node) root.appendChild(node);
      reportSnapshot();
    },
    reportSnapshot: reportSnapshot
  };
  window.addEventListener("load", function(){ reportSnapshot(); });
  document.addEventListener("click", function(){ setTimeout(reportSnapshot, 20); }, true);
  document.addEventListener("input", function(){ setTimeout(reportSnapshot, 20); }, true);
})();
</script>
</head>
<body>
<div id="bf-widget-root">${cleanHtml}</div>
</body>
</html>`;
}

export interface WidgetSnapshotEvent {
  cardId: string;
  optionId: string;
  textSummary: string;
  height: number;
}

export function parseWidgetSnapshotMessage(
  data: unknown,
  expectedCardId: string,
): WidgetSnapshotEvent | null {
  if (!data || typeof data !== "object") return null;
  const msg = data as Record<string, unknown>;
  if (msg.type !== "bf_widget_snapshot") return null;
  if (msg.cardId !== expectedCardId) return null;
  if (typeof msg.optionId !== "string" || !msg.optionId.trim() || msg.optionId.length > 64) return null;
  const textSummary =
    typeof msg.textSummary === "string" ? msg.textSummary.replace(/\s+/g, " ").trim().slice(0, 2000) : "";
  const rawHeight = typeof msg.height === "number" && Number.isFinite(msg.height) ? msg.height : 120;
  const height = Math.max(96, Math.min(280, Math.round(rawHeight)));
  return {
    cardId: expectedCardId,
    optionId: msg.optionId.trim(),
    textSummary,
    height,
  };
}
