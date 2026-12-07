import type { ThemeId, ThemePalette } from "../types";

/**
 * Theme rotation order. `classic-blue` is the flagship ("Aggressive White /
 * Classic Blue"): crisp white on deep space navy with cobalt accents, Saturn
 * gold, and active cyan. No purple or violet appears anywhere in it.
 */
export const THEME_ORDER: ThemeId[] = [
  "classic-blue",
  "catppuccin",
  "tokyo-night",
  "monochrome",
  "terminal",
];

export const DEFAULT_THEME_ID: ThemeId = "classic-blue";

export const THEMES: Record<ThemeId, ThemePalette> = {
  "classic-blue": {
    id: "classic-blue",
    label: "Classic Blue",
    description: "Aggressive white on deep space navy, cobalt accents, zero purple",
    useAnsi16: false,
    bg: "#060B18",
    bgSubtle: "#0A1226",
    bgActive: "#132043",
    fg: "#FFFFFF",
    fgMuted: "#E2EEFF",
    fgDim: "#93C5FD",
    accent: "#2563EB",
    accentBright: "#60A5FA",
    accentFg: "#FFFFFF",
    border: "#1E2B4A",
    borderStrong: "#2563EB",
    success: "#34D399",
    warning: "#FBBF24",
    danger: "#F87171",
    diffAdd: "#34D399",
    diffDel: "#F87171",
    diffHunk: "#60A5FA",
    starDim: "#26406E",
    starBright: "#FFFFFF",
    saturnBody: "#F8FAFC",
    saturnRing: "#93C5FD",
  },
  catppuccin: {
    id: "catppuccin",
    label: "Catppuccin Mocha",
    description: "Catppuccin Mocha: warm pastel mauve base with soft blue accents",
    useAnsi16: false,
    bg: "#1e1e2e",
    bgSubtle: "#181825",
    bgActive: "#313244",
    fg: "#cdd6f4",
    fgMuted: "#bac2de",
    fgDim: "#6c7086",
    accent: "#89b4fa",
    accentBright: "#b4befe",
    accentFg: "#1e1e2e",
    border: "#313244",
    borderStrong: "#45475a",
    success: "#a6e3a1",
    warning: "#f9e2af",
    danger: "#f38ba8",
    diffAdd: "#a6e3a1",
    diffDel: "#f38ba8",
    diffHunk: "#89b4fa",
    starDim: "#45475a",
    starBright: "#cdd6f4",
    saturnBody: "#f5e0dc",
    saturnRing: "#89b4fa",
  },
  "tokyo-night": {
    id: "tokyo-night",
    label: "Tokyo Night",
    description: "Tokyo Night: stormy indigo base with electric blue and neon green",
    useAnsi16: false,
    bg: "#1a1b26",
    bgSubtle: "#16161e",
    bgActive: "#292e42",
    fg: "#c0caf5",
    fgMuted: "#a9b1d6",
    fgDim: "#565f89",
    accent: "#7aa2f7",
    accentBright: "#7dcfff",
    accentFg: "#1a1b26",
    border: "#292e42",
    borderStrong: "#3b4261",
    success: "#9ece6a",
    warning: "#e0af68",
    danger: "#f7768e",
    diffAdd: "#9ece6a",
    diffDel: "#f7768e",
    diffHunk: "#7aa2f7",
    starDim: "#3b4261",
    starBright: "#c0caf5",
    saturnBody: "#c0caf5",
    saturnRing: "#7aa2f7",
  },
  monochrome: {
    id: "monochrome",
    label: "Monochrome",
    description: "Pure high-contrast monochrome: white ink, hairline grays, inverted emphasis",
    useAnsi16: false,
    bg: "#0a0a0a",
    bgSubtle: "#141414",
    bgActive: "#1f1f1f",
    fg: "#ffffff",
    fgMuted: "#a3a3a3",
    fgDim: "#737373",
    accent: "#ffffff",
    accentBright: "#ffffff",
    accentFg: "#0a0a0a",
    border: "#525252",
    borderStrong: "#a3a3a3",
    success: "#ffffff",
    warning: "#d4d4d4",
    danger: "#ffffff",
    diffAdd: "#ffffff",
    diffDel: "#a3a3a3",
    diffHunk: "#525252",
    starDim: "#525252",
    starBright: "#ffffff",
    saturnBody: "#ffffff",
    saturnRing: "#a3a3a3",
  },
  terminal: {
    id: "terminal",
    label: "Terminal Native",
    description: "Standard ANSI 16 colors, inherited from your terminal profile",
    useAnsi16: true,
    bg: "default",
    bgSubtle: "default",
    bgActive: "blue",
    fg: "default",
    fgMuted: "white",
    fgDim: "gray",
    accent: "blue",
    accentBright: "brightBlue",
    accentFg: "brightWhite",
    border: "gray",
    borderStrong: "brightBlue",
    success: "green",
    warning: "yellow",
    danger: "red",
    diffAdd: "green",
    diffDel: "red",
    diffHunk: "cyan",
    starDim: "gray",
    starBright: "white",
    saturnBody: "white",
    saturnRing: "brightBlue",
  },
};

export function isThemeId(value: string): value is ThemeId {
  return (THEME_ORDER as string[]).includes(value);
}

/** Unknown or missing ids fall back to the flagship `classic-blue` palette. */
export function getTheme(id?: string | null): ThemePalette {
  if (id && isThemeId(id)) return THEMES[id];
  return THEMES[DEFAULT_THEME_ID];
}

/** Cycles through `THEME_ORDER`, wrapping from the last theme to the first. */
export function nextTheme(current: ThemeId): ThemeId {
  const index = THEME_ORDER.indexOf(current);
  if (index < 0) return DEFAULT_THEME_ID;
  return THEME_ORDER[(index + 1) % THEME_ORDER.length];
}
