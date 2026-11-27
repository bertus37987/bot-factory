import { WALLPAPER_FOLD_LAYERS, type WallpaperPreset } from "./wallpaper";

export interface WallpaperBackdropProps {
  preset?: WallpaperPreset;
  className?: string;
}

export function WallpaperBackdrop({ preset = "mist-slate", className }: WallpaperBackdropProps) {
  const prefix = `nous-wp-${preset}`;
  return (
    <div
      className={`nous-wallpaper-backdrop ${className ?? ""}`.trim()}
      data-wallpaper-preset={preset}
      data-testid="wallpaper-backdrop"
      aria-hidden="true"
    >
      <svg
        className="nous-wallpaper-svg"
        viewBox="0 0 1600 1000"
        preserveAspectRatio="xMidYMid slice"
        focusable="false"
      >
        <title>Nous Optical Light-Fold Backdrop</title>
        <defs>
          <linearGradient id={`${prefix}-fold-a`} x1="0%" y1="0%" x2="100%" y2="100%">
            <stop offset="0%" stopColor="var(--wp-base)" />
            <stop offset="55%" stopColor="var(--wp-fold-a)" />
            <stop offset="100%" stopColor="var(--wp-base)" />
          </linearGradient>
          <linearGradient id={`${prefix}-fold-b`} x1="15%" y1="0%" x2="88%" y2="100%">
            <stop offset="0%" stopColor="var(--wp-fold-b)" stopOpacity="0.95" />
            <stop offset="48%" stopColor="var(--wp-fold-c)" stopOpacity="0.72" />
            <stop offset="100%" stopColor="var(--wp-fold-a)" stopOpacity="0.95" />
          </linearGradient>
          <linearGradient id={`${prefix}-fold-c`} x1="0%" y1="15%" x2="100%" y2="85%">
            <stop offset="0%" stopColor="var(--wp-fold-c)" stopOpacity="0.85" />
            <stop offset="52%" stopColor="var(--wp-fold-b)" stopOpacity="0.45" />
            <stop offset="100%" stopColor="var(--wp-base)" stopOpacity="0" />
          </linearGradient>
          <linearGradient id={`${prefix}-cobalt-fold`} x1="100%" y1="0%" x2="12%" y2="100%">
            <stop offset="0%" stopColor="var(--wp-cobalt-fold)" />
            <stop offset="52%" stopColor="var(--wp-fold-b)" stopOpacity="0.52" />
            <stop offset="100%" stopColor="var(--wp-base)" stopOpacity="0.9" />
          </linearGradient>
          <linearGradient id={`${prefix}-fold-edge`} x1="0%" y1="0%" x2="100%" y2="100%">
            <stop offset="0%" stopColor="var(--wp-fold-edge)" />
            <stop offset="42%" stopColor="var(--wp-cobalt-mist)" />
            <stop offset="100%" stopColor="transparent" />
          </linearGradient>
          <linearGradient id={`${prefix}-cobalt-mist`} x1="0%" y1="0%" x2="0%" y2="100%">
            <stop offset="0%" stopColor="var(--wp-cobalt-mist)" />
            <stop offset="50%" stopColor="var(--wp-fold-edge)" />
            <stop offset="100%" stopColor="transparent" />
          </linearGradient>
          <radialGradient id={`${prefix}-vignette`} cx="50%" cy="46%" r="68%">
            <stop offset="35%" stopColor="transparent" />
            <stop offset="100%" stopColor="var(--wp-vignette)" />
          </radialGradient>
        </defs>

        <rect width="1600" height="1000" fill="var(--wp-base)" />
        {WALLPAPER_FOLD_LAYERS.map((layer) => (
          <polygon
            key={layer.id}
            points={layer.points}
            fill={`url(#${prefix}-${layer.fill})`}
            opacity={layer.opacity}
          />
        ))}
        <rect width="1600" height="1000" fill={`url(#${prefix}-vignette)`} />
      </svg>
    </div>
  );
}
