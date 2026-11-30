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
    label: "Monochrome Canvas",
    description: "Clean solid monochrome workspace canvas",
  },
  "vanta-field": {
    id: "vanta-field",
    label: "Pure Obsidian",
    description: "Deep monochrome workspace canvas",
  },
};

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
