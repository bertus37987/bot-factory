export type WallpaperPreset = "mist-slate" | "vanta-field";

export const WALLPAPER_STORAGE_KEY = "bf_wallpaper";

export interface WallpaperPresetMeta {
  id: WallpaperPreset;
  label: string;
  description: string;
}

export const WALLPAPER_PRESETS: Record<WallpaperPreset, WallpaperPresetMeta> = {
  "mist-slate": {
    id: "mist-slate",
    label: "Mist Slate",
    description: "Sculpted blue-grey, alabaster, and Vanta obsidian light folds",
  },
  "vanta-field": {
    id: "vanta-field",
    label: "Vanta Field",
    description: "Deep obsidian light-fold field with restrained cobalt refraction",
  },
};

export interface WallpaperLayer {
  id: string;
  points: string;
  fill: string;
  opacity: number;
}

export const WALLPAPER_FOLD_LAYERS: readonly WallpaperLayer[] = [
  {
    id: "fold-primary-wing",
    points: "0,0 1120,0 640,1000 0,1000",
    fill: "fold-a",
    opacity: 0.94,
  },
  {
    id: "fold-diagonal-prism",
    points: "460,0 1600,0 1600,520 210,1000",
    fill: "fold-b",
    opacity: 0.86,
  },
  {
    id: "fold-cobalt-refraction",
    points: "760,0 1600,0 1600,1000 390,1000",
    fill: "cobalt-fold",
    opacity: 0.78,
  },
  {
    id: "fold-upper-sheen",
    points: "180,0 980,0 420,1000 0,1000 0,240",
    fill: "fold-c",
    opacity: 0.42,
  },
  {
    id: "fold-specular-crease",
    points: "890,0 1240,0 590,1000 440,1000",
    fill: "fold-edge",
    opacity: 0.55,
  },
  {
    id: "fold-lower-obsidian-wedge",
    points: "1020,280 1600,0 1600,1000 720,1000",
    fill: "fold-a",
    opacity: 0.88,
  },
  {
    id: "fold-mist-ribbon",
    points: "680,0 740,0 240,1000 190,1000",
    fill: "cobalt-mist",
    opacity: 0.9,
  },
];

export function readStoredWallpaperPreset(): WallpaperPreset {
  try {
    const raw = localStorage.getItem(WALLPAPER_STORAGE_KEY);
    return raw === "vanta-field" ? "vanta-field" : "mist-slate";
  } catch {
    return "mist-slate";
  }
}

export function writeStoredWallpaperPreset(preset: WallpaperPreset): void {
  try {
    localStorage.setItem(WALLPAPER_STORAGE_KEY, preset);
  } catch {
    // Ignore storage failures in restricted contexts.
  }
}
