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

function extractLightBlock(css: string): string {
  const start = css.indexOf('[data-theme="light"]');
  if (start === -1) {
    throw new Error("Could not isolate light theme block in tokens.css");
  }
  const end = css.indexOf("\n}", start);
  return css.slice(start, end === -1 ? css.length : end + 2);
}

function parseHexToken(block: string, tokenName: string): string {
  const re = new RegExp(`${tokenName}:\\s*(#[0-9a-fA-F]{6})\\b`);
  const match = re.exec(block);
  if (!match?.[1]) {
    throw new Error(`Token ${tokenName} not found as 6-digit hex`);
  }
  return match[1].toLowerCase();
}

function parseRgbaAlpha(block: string, tokenName: string): [number, number, number, number] {
  const re = new RegExp(`${tokenName}:\\s*rgba\\(\\s*(\\d+)\\s*,\\s*(\\d+)\\s*,\\s*(\\d+)\\s*,\\s*([0-9.]+)\\s*\\)`);
  const match = re.exec(block);
  if (!match) {
    throw new Error(`Token ${tokenName} not found as rgba(...)`);
  }
  return [Number(match[1]), Number(match[2]), Number(match[3]), Number(match[4])];
}

function hexToRgb(hex: string): [number, number, number] {
  return [
    Number.parseInt(hex.slice(1, 3), 16),
    Number.parseInt(hex.slice(3, 5), 16),
    Number.parseInt(hex.slice(5, 7), 16),
  ];
}

function compositeOver(fg: [number, number, number, number], bgHex: string): [number, number, number] {
  const [br, bg, bb] = hexToRgb(bgHex);
  const [fr, fgC, fb, a] = fg;
  return [fr * a + br * (1 - a), fgC * a + bg * (1 - a), fb * a + bb * (1 - a)];
}

function relativeLuminanceRgb(rgb: [number, number, number]): number {
  const toLinear = (channel: number) => {
    const c = channel / 255;
    return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * toLinear(rgb[0]) + 0.7152 * toLinear(rgb[1]) + 0.0722 * toLinear(rgb[2]);
}

function relativeLuminance(hex: string): number {
  return relativeLuminanceRgb(hexToRgb(hex));
}

function contrastRatioRgb(fg: [number, number, number], bg: [number, number, number]): number {
  const l1 = relativeLuminanceRgb(fg);
  const l2 = relativeLuminanceRgb(bg);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

function contrastRatio(fgHex: string, bgHex: string): number {
  return contrastRatioRgb(hexToRgb(fgHex), hexToRgb(bgHex));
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

    // All 4 live glass surfaces in app.css have @supports not (backdrop-filter) fallback to opaque surface.
    const appSupportsMatch = /@supports not \(\(backdrop-filter: blur\(1px\)\)[\s\S]*?\n\}/.exec(APP_CSS)?.[0] ?? "";
    expect(appSupportsMatch).toContain(".icon-rail");
    expect(appSupportsMatch).toContain(".side-drawer");
    expect(appSupportsMatch).toContain(".pc-card");
    expect(appSupportsMatch).toContain(".modal-card");
    expect(appSupportsMatch).toContain("background: var(--bg-elevated)");

    // Single-layer stacking discipline: modal-backdrop does not double-blur behind modal-card.
    const backdropBlock = /\.modal-backdrop\s*\{[\s\S]*?\}/.exec(APP_CSS)?.[0] ?? "";
    expect(backdropBlock).not.toContain("backdrop-filter");
    const modalCardBlock = /\.modal-card\s*\{[\s\S]*?\}/.exec(APP_CSS)?.[0] ?? "";
    expect(modalCardBlock).toContain("backdrop-filter: var(--glass-blur-strong)");
  });

  it("meets WCAG AA (>= 4.5:1) for all dark and light ink tokens and WCAG 1.4.11 (>= 3.0:1) for control borders", () => {
    const dark = extractDarkBlock(TOKENS_CSS);
    const darkSurfaces = [
      parseHexToken(dark, "--bg-canvas"),
      parseHexToken(dark, "--bg-surface"),
      parseHexToken(dark, "--bg-surface-subtle"),
      parseHexToken(dark, "--bg-elevated"),
    ];
    const darkInks = {
      primary: parseHexToken(dark, "--ink-primary"),
      secondary: parseHexToken(dark, "--ink-secondary"),
      muted: parseHexToken(dark, "--ink-muted"),
      faint: parseHexToken(dark, "--ink-faint"),
    };

    // Preserve monotonic luminance hierarchy: primary > secondary > muted > faint.
    expect(relativeLuminance(darkInks.primary)).toBeGreaterThan(relativeLuminance(darkInks.secondary));
    expect(relativeLuminance(darkInks.secondary)).toBeGreaterThan(relativeLuminance(darkInks.muted));
    expect(relativeLuminance(darkInks.muted)).toBeGreaterThan(relativeLuminance(darkInks.faint));

    const darkControlBorder = parseRgbaAlpha(dark, "--border-control");
    for (const surface of darkSurfaces) {
      for (const ink of Object.values(darkInks)) {
        expect(contrastRatio(ink, surface)).toBeGreaterThanOrEqual(4.5);
      }
      expect(contrastRatioRgb(compositeOver(darkControlBorder, surface), hexToRgb(surface))).toBeGreaterThanOrEqual(
        3.0,
      );
    }

    const light = extractLightBlock(TOKENS_CSS);
    const lightSurfaces = [
      parseHexToken(light, "--bg-canvas"),
      parseHexToken(light, "--bg-surface"),
      parseHexToken(light, "--bg-surface-subtle"),
      parseHexToken(light, "--bg-elevated"),
    ];
    const lightInks = [
      parseHexToken(light, "--ink-primary"),
      parseHexToken(light, "--ink-secondary"),
      parseHexToken(light, "--ink-muted"),
      parseHexToken(light, "--ink-faint"),
    ];
    const lightControlBorder = parseHexToken(light, "--border-control");
    for (const surface of lightSurfaces) {
      for (const ink of lightInks) {
        expect(contrastRatio(ink, surface)).toBeGreaterThanOrEqual(4.5);
      }
      expect(contrastRatio(lightControlBorder, surface)).toBeGreaterThanOrEqual(3.0);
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

  it("closes G-07 protocol-relative and control-char link bypasses in MarkdownRenderer.isSafeLink", () => {
    const blocked = [
      "//evil.com/phish",
      "  //evil.com/phish",
      "/\\evil.com/phish",
      "\\\\evil.com/phish",
      "/\t/evil.com/phish",
      "/\n/evil.com/phish",
      "/\r/evil.com/phish",
      "/\r\n/evil.com/phish",
      "/\t\\evil.com/phish",
      "\u0000//evil.com/phish",
      "javascript:alert(1)",
      "java\tscript:alert(1)",
      "vbscript:msgbox(1)",
      "data:text/html,<script>alert(1)</script>",
      "file:///etc/passwd",
    ];
    for (const url of blocked) {
      expect(isSafeLink(url)).toBe(false);
    }

    expect(isSafeLink("/relative/path")).toBe(true);
    expect(isSafeLink("#anchor")).toBe(true);
    expect(isSafeLink("https://example.com/docs")).toBe(true);
    expect(isSafeLink("http://127.0.0.1:4310/")).toBe(true);
    expect(isSafeLink("mailto:ops@example.com")).toBe(true);
  });

  it("enforces G-03 Main Chat thought discipline with collapsed disclosure", () => {
    const chatTab = readFileSync(resolve(REPO_ROOT, "apps/web/src/chat/ChatTab.tsx"), "utf8");
    expect(chatTab).toContain("streamingThought.trim().length > 0");
    expect(chatTab).toContain('<details className="chat-thought-disclosure">');
    expect(chatTab).not.toMatch(/<details className="chat-thought-disclosure"\s+open/);
  });
});
