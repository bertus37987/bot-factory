import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { isSafeLink } from "../apps/web/src/components/MarkdownRenderer";

setDefaultTimeout(30_000);

const REPO_ROOT = resolve(import.meta.dir, "..");
const TOKENS_CSS = readFileSync(resolve(REPO_ROOT, "apps/web/src/styles/tokens.css"), "utf8");
const APP_CSS = readFileSync(resolve(REPO_ROOT, "apps/web/src/styles/app.css"), "utf8");

function extractDarkBlock(css: string): string {
  const start = css.indexOf('[data-theme="vanta"]');
  const end = css.indexOf('[data-theme="light"]');
  if (start === -1 || end === -1 || end <= start) {
    throw new Error("Could not isolate dark theme block in tokens.css");
  }
  return css.slice(start, end);
}

function parseHexToken(block: string, tokenName: string): string {
  const re = new RegExp(`${tokenName}:\\s*(#[0-9a-fA-F]{6})\\b`);
  const match = re.exec(block);
  if (!match?.[1]) {
    throw new Error(`Token ${tokenName} not found as 6-digit hex`);
  }
  return match[1].toLowerCase();
}

function relativeLuminance(hex: string): number {
  const r = Number.parseInt(hex.slice(1, 3), 16) / 255;
  const g = Number.parseInt(hex.slice(3, 5), 16) / 255;
  const b = Number.parseInt(hex.slice(5, 7), 16) / 255;
  const toLinear = (c: number) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4);
  return 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);
}

function contrastRatio(fgHex: string, bgHex: string): number {
  const l1 = relativeLuminance(fgHex);
  const l2 = relativeLuminance(bgHex);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

describe("Phase P7 — Dark glassmorphism token foundation, WCAG AA contrast, H-09, G-03, G-07", () => {
  it("replaces pure black canvas with soft charcoal + ambient gradients, white alpha hairlines, and frosted glass fallbacks", () => {
    const dark = extractDarkBlock(TOKENS_CSS);
    const canvas = parseHexToken(dark, "--bg-canvas");
    expect(canvas).not.toBe("#000000");
    expect(dark).toContain("--canvas-ambient:");
    expect(dark).toContain("radial-gradient(");
    expect(dark).toMatch(/--border-subtle:\s*rgba\(255,\s*255,\s*255,\s*0\.06\)/);
    expect(dark).toMatch(/--border-hairline:\s*rgba\(255,\s*255,\s*255,\s*0\.10?\)/);
    expect(dark).toMatch(/--border-control:\s*rgba\(255,\s*255,\s*255,\s*0\.3[4-9]\)/);

    expect(TOKENS_CSS).toContain(".glass {");
    expect(TOKENS_CSS).toContain("backdrop-filter: var(--glass-blur);");
    expect(TOKENS_CSS).toContain("@supports not ((backdrop-filter: blur(1px))");
    expect(TOKENS_CSS).toContain("prefers-reduced-transparency: reduce");

    // Single-layer stacking discipline: modal-backdrop does not double-blur behind modal-card.
    const backdropBlock = /\.modal-backdrop\s*\{[\s\S]*?\}/.exec(APP_CSS)?.[0] ?? "";
    expect(backdropBlock).not.toContain("backdrop-filter");
    const modalCardBlock = /\.modal-card\s*\{[\s\S]*?\}/.exec(APP_CSS)?.[0] ?? "";
    expect(modalCardBlock).toContain("backdrop-filter: var(--glass-blur-strong)");
  });

  it("meets WCAG AA (>= 4.5:1) for all dark ink tokens across every charcoal surface", () => {
    const dark = extractDarkBlock(TOKENS_CSS);
    const surfaces = [
      parseHexToken(dark, "--bg-canvas"),
      parseHexToken(dark, "--bg-surface"),
      parseHexToken(dark, "--bg-surface-subtle"),
      parseHexToken(dark, "--bg-elevated"),
    ];
    const inks = {
      primary: parseHexToken(dark, "--ink-primary"),
      secondary: parseHexToken(dark, "--ink-secondary"),
      muted: parseHexToken(dark, "--ink-muted"),
      faint: parseHexToken(dark, "--ink-faint"),
    };

    // Preserve monotonic luminance hierarchy: primary > secondary > muted > faint.
    expect(relativeLuminance(inks.primary)).toBeGreaterThan(relativeLuminance(inks.secondary));
    expect(relativeLuminance(inks.secondary)).toBeGreaterThan(relativeLuminance(inks.muted));
    expect(relativeLuminance(inks.muted)).toBeGreaterThan(relativeLuminance(inks.faint));

    for (const surface of surfaces) {
      for (const ink of Object.values(inks)) {
        expect(contrastRatio(ink, surface)).toBeGreaterThanOrEqual(4.5);
      }
    }
  });

  it("eliminates H-09 hardcoded white viewer surfaces in dark mode", () => {
    for (const rel of [
      "apps/web/src/browser/CodeViewer.tsx",
      "apps/web/src/browser/DiffViewer.tsx",
      "apps/web/src/browser/AnnotationOverlay.tsx",
    ]) {
      const src = readFileSync(resolve(REPO_ROOT, rel), "utf8");
      expect(src).not.toMatch(/background:\s*["']#(?:fff|ffffff|fafafa|f5f5f5|f0fdf4|fef2f2)["']/i);
    }
    const webViewer = readFileSync(resolve(REPO_ROOT, "apps/web/src/browser/WebViewer.tsx"), "utf8");
    expect(webViewer).not.toMatch(/background:\s*["']#fafafa["']/i);
  });

  it("closes G-07 protocol-relative link bypass in MarkdownRenderer.isSafeLink", () => {
    expect(isSafeLink("//evil.com/phish")).toBe(false);
    expect(isSafeLink("  //evil.com/phish")).toBe(false);
    expect(isSafeLink("/\\evil.com/phish")).toBe(false);
    expect(isSafeLink("javascript:alert(1)")).toBe(false);
    expect(isSafeLink("data:text/html,<script>alert(1)</script>")).toBe(false);

    expect(isSafeLink("/relative/path")).toBe(true);
    expect(isSafeLink("#anchor")).toBe(true);
    expect(isSafeLink("https://example.com/docs")).toBe(true);
    expect(isSafeLink("http://127.0.0.1:4310/")).toBe(true);
    expect(isSafeLink("mailto:ops@example.com")).toBe(true);
  });

  it("enforces G-03 Main Chat thought discipline with collapsed disclosure", () => {
    const chatTab = readFileSync(resolve(REPO_ROOT, "apps/web/src/chat/ChatTab.tsx"), "utf8");
    expect(chatTab).toContain('<details className="chat-thought-disclosure">');
    expect(chatTab).not.toMatch(/<details className="chat-thought-disclosure"\s+open/);
  });
});
