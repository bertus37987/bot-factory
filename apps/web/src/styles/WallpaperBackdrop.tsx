import type { WallpaperPreset } from "./wallpaper";

export interface WallpaperBackdropProps {
  preset?: WallpaperPreset;
  className?: string;
}

export function WallpaperBackdrop({ preset = "mist-slate", className }: WallpaperBackdropProps) {
  return (
    <div
      className={`nous-wallpaper-backdrop ${className ?? ""}`.trim()}
      data-wallpaper-preset={preset}
      data-testid="wallpaper-backdrop"
      aria-hidden="true"
    />
  );
}
