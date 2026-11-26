import type { ReactNode } from "react";

/* --------------------------------------------------------------------------
 * Bot-Factory Harness — Omarchy Pixel Icon Set (16x16 Integer Pixel Grid)
 * Every glyph is constructed from integer-aligned <rect> pixels rendered
 * with shape-rendering="crispEdges" and fill="currentColor".
 * Zero smooth curves, zero rounded strokes, zero emojis, zero external CDNs.
 * ------------------------------------------------------------------------ */

export interface BotFactoryIconProps {
  size?: number;
  className?: string;
  strokeWidth?: number;
  "aria-hidden"?: boolean | "true" | "false";
}

function PixelFrame({
  size = 16,
  className,
  children,
}: BotFactoryIconProps & { children: ReactNode }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="currentColor"
      shapeRendering="crispEdges"
      className={className ? `bf-pixel-icon ${className}` : "bf-pixel-icon"}
      aria-hidden="true"
      focusable="false"
    >
      {children}
    </svg>
  );
}

/** Top-left rail #1 — Omarchy pixel terminal window `[>_]` for Main Agent. */
export function AgentChatApertureIcon({ size, className }: BotFactoryIconProps) {
  return (
    <PixelFrame size={size} className={className}>
      {/* Outer sharp terminal border */}
      <rect x="1" y="2" width="14" height="1" />
      <rect x="1" y="13" width="14" height="1" />
      <rect x="1" y="3" width="1" height="10" />
      <rect x="14" y="3" width="1" height="10" />
      {/* Prompt chevron > */}
      <rect x="4" y="5" width="1" height="1" />
      <rect x="5" y="6" width="1" height="1" />
      <rect x="6" y="7" width="1" height="2" />
      <rect x="5" y="9" width="1" height="1" />
      <rect x="4" y="10" width="1" height="1" />
      {/* Pixel cursor block _ */}
      <rect x="8" y="9" width="4" height="2" />
    </PixelFrame>
  );
}

/** Top-left rail #2 — 3-node pixel bot swarm lattice for Engineering Teams. */
export function BotsLatticeIcon({ size, className }: BotFactoryIconProps) {
  return (
    <PixelFrame size={size} className={className}>
      {/* Top commander node */}
      <rect x="6" y="1" width="4" height="4" />
      {/* Conduits */}
      <rect x="7" y="5" width="2" height="3" />
      <rect x="3" y="7" width="10" height="1" />
      <rect x="3" y="8" width="1" height="3" />
      <rect x="12" y="8" width="1" height="3" />
      {/* Bottom worker nodes */}
      <rect x="1" y="11" width="5" height="4" />
      <rect x="10" y="11" width="5" height="4" />
      {/* Pixel eye cutouts via opacity strips */}
      <rect x="7" y="2" width="2" height="1" opacity="0.25" />
      <rect x="3" y="12" width="1" height="1" opacity="0.25" />
      <rect x="12" y="12" width="1" height="1" opacity="0.25" />
    </PixelFrame>
  );
}

/** Split-pane pixel browser frame with address bar + split divider. */
export function BrowserPaneIcon({ size, className }: BotFactoryIconProps) {
  return (
    <PixelFrame size={size} className={className}>
      <rect x="1" y="2" width="14" height="1" />
      <rect x="1" y="13" width="14" height="1" />
      <rect x="1" y="3" width="1" height="10" />
      <rect x="14" y="3" width="1" height="10" />
      {/* Top chrome divider */}
      <rect x="2" y="5" width="12" height="1" />
      {/* Window pixel controls */}
      <rect x="3" y="3" width="1" height="1" />
      <rect x="5" y="3" width="1" height="1" />
      <rect x="8" y="3" width="4" height="1" opacity="0.6" />
      {/* Vertical split */}
      <rect x="9" y="6" width="1" height="7" />
      <rect x="4" y="8" width="3" height="1" opacity="0.65" />
      <rect x="4" y="10" width="3" height="1" opacity="0.65" />
    </PixelFrame>
  );
}

/** Pixel search loupe for Quick Jump (Ctrl+K). */
export function SearchApertureIcon({ size, className }: BotFactoryIconProps) {
  return (
    <PixelFrame size={size} className={className}>
      <rect x="4" y="2" width="5" height="1" />
      <rect x="3" y="3" width="1" height="1" />
      <rect x="9" y="3" width="1" height="1" />
      <rect x="2" y="4" width="1" height="5" />
      <rect x="10" y="4" width="1" height="5" />
      <rect x="3" y="9" width="1" height="1" />
      <rect x="9" y="9" width="1" height="1" />
      <rect x="4" y="10" width="5" height="1" />
      {/* Focal pixel */}
      <rect x="6" y="6" width="1" height="1" />
      {/* Stepped pixel handle */}
      <rect x="10" y="10" width="2" height="2" />
      <rect x="11" y="11" width="2" height="2" />
      <rect x="12" y="12" width="2" height="2" />
    </PixelFrame>
  );
}

/** Pixel escalation inbox tray with rising beacon pixel. */
export function InboxSignalIcon({ size, className }: BotFactoryIconProps) {
  return (
    <PixelFrame size={size} className={className}>
      {/* Rising signal */}
      <rect x="7" y="1" width="2" height="2" />
      <rect x="7" y="4" width="2" height="3" opacity="0.7" />
      {/* Tray */}
      <rect x="2" y="6" width="3" height="1" />
      <rect x="11" y="6" width="3" height="1" />
      <rect x="1" y="7" width="1" height="7" />
      <rect x="14" y="7" width="1" height="7" />
      <rect x="1" y="13" width="14" height="1" />
      {/* Tray lip */}
      <rect x="2" y="9" width="4" height="1" />
      <rect x="10" y="9" width="4" height="1" />
      <rect x="5" y="10" width="1" height="1" />
      <rect x="10" y="10" width="1" height="1" />
      <rect x="6" y="11" width="4" height="1" />
    </PixelFrame>
  );
}

/** Memory Studio — pixel memory chip / diamond core. */
export function MemoryCoreIcon({ size, className }: BotFactoryIconProps) {
  return (
    <PixelFrame size={size} className={className}>
      {/* Pins top/bottom */}
      <rect x="5" y="1" width="1" height="2" />
      <rect x="10" y="1" width="1" height="2" />
      <rect x="5" y="13" width="1" height="2" />
      <rect x="10" y="13" width="1" height="2" />
      {/* Pins left/right */}
      <rect x="1" y="5" width="2" height="1" />
      <rect x="1" y="10" width="2" height="1" />
      <rect x="13" y="5" width="2" height="1" />
      <rect x="13" y="10" width="2" height="1" />
      {/* Outer chip package */}
      <rect x="3" y="3" width="10" height="1" />
      <rect x="3" y="12" width="10" height="1" />
      <rect x="3" y="4" width="1" height="8" />
      <rect x="12" y="4" width="1" height="8" />
      {/* Inner core die */}
      <rect x="6" y="6" width="4" height="4" />
    </PixelFrame>
  );
}

/** Settings — crisp 8-tooth pixel cog. */
export function SettingsFactoryIcon({ size, className }: BotFactoryIconProps) {
  return (
    <PixelFrame size={size} className={className}>
      {/* Cardinal teeth */}
      <rect x="7" y="1" width="2" height="2" />
      <rect x="7" y="13" width="2" height="2" />
      <rect x="1" y="7" width="2" height="2" />
      <rect x="13" y="7" width="2" height="2" />
      {/* Diagonal teeth */}
      <rect x="3" y="3" width="2" height="2" />
      <rect x="11" y="3" width="2" height="2" />
      <rect x="3" y="11" width="2" height="2" />
      <rect x="11" y="11" width="2" height="2" />
      {/* Gear ring */}
      <rect x="5" y="3" width="6" height="2" />
      <rect x="5" y="11" width="6" height="2" />
      <rect x="3" y="5" width="2" height="6" />
      <rect x="11" y="5" width="2" height="6" />
      {/* Center bolt */}
      <rect x="7" y="7" width="2" height="2" />
    </PixelFrame>
  );
}

/** Theme toggle — Omarchy pixel half-contrast square. */
export function ThemeEclipseIcon({ size, className }: BotFactoryIconProps) {
  return (
    <PixelFrame size={size} className={className}>
      <rect x="2" y="2" width="12" height="1" />
      <rect x="2" y="13" width="12" height="1" />
      <rect x="2" y="3" width="1" height="10" />
      <rect x="13" y="3" width="1" height="10" />
      {/* Filled right half */}
      <rect x="8" y="3" width="5" height="10" />
      {/* Dithered seam pixels */}
      <rect x="6" y="4" width="1" height="1" opacity="0.5" />
      <rect x="6" y="7" width="1" height="1" opacity="0.5" />
      <rect x="6" y="10" width="1" height="1" opacity="0.5" />
    </PixelFrame>
  );
}

/** Pixel bear-paw control mark for the retractable bot-control tab. */
export function BearPawControlIcon({ size, className }: BotFactoryIconProps) {
  return (
    <PixelFrame size={size} className={className}>
      {/* 3 toe pads */}
      <rect x="2" y="4" width="3" height="3" />
      <rect x="6" y="2" width="4" height="3" />
      <rect x="11" y="4" width="3" height="3" />
      {/* Main palm pad */}
      <rect x="4" y="7" width="8" height="2" />
      <rect x="3" y="9" width="10" height="4" />
      <rect x="5" y="13" width="6" height="2" />
    </PixelFrame>
  );
}

export type AutonomyLevel = "spec" | "low" | "medium" | "high";

export interface AutonomyBarsIconProps extends BotFactoryIconProps {
  level: AutonomyLevel;
}

/**
 * Pixel signal-bar autonomy readout — 3 crisp stepped pixel columns.
 * spec = hollow pixel frames · low = 1 bar · medium = 2 bars · high = 3 bars.
 */
export function AutonomyBarsIcon({ level, size, className }: AutonomyBarsIconProps) {
  const bars = [
    { x: 2, y: 10, h: 4 },
    { x: 7, y: 6, h: 8 },
    { x: 12, y: 2, h: 12 },
  ];
  const lit = level === "high" ? 3 : level === "medium" ? 2 : level === "low" ? 1 : 0;
  return (
    <PixelFrame size={size} className={className}>
      {bars.map((b, i) => {
        if (level === "spec") {
          return (
            <g key={i} opacity="0.85">
              <rect x={b.x} y={b.y} width="3" height="1" />
              <rect x={b.x} y={b.y + b.h - 1} width="3" height="1" />
              <rect x={b.x} y={b.y} width="1" height={b.h} />
              <rect x={b.x + 2} y={b.y} width="1" height={b.h} />
            </g>
          );
        }
        if (i < lit) {
          return <rect key={i} x={b.x} y={b.y} width="3" height={b.h} />;
        }
        return (
          <g key={i} opacity="0.34">
            <rect x={b.x} y={b.y} width="3" height={b.h} />
          </g>
        );
      })}
    </PixelFrame>
  );
}

/** Pixel slash-command keycap `[ / ]`. */
export function SlashKeyIcon({ size, className }: BotFactoryIconProps) {
  return (
    <PixelFrame size={size} className={className}>
      <rect x="2" y="2" width="12" height="1" />
      <rect x="2" y="13" width="12" height="1" />
      <rect x="2" y="3" width="1" height="10" />
      <rect x="13" y="3" width="1" height="10" />
      {/* Pixel diagonal slash */}
      <rect x="9" y="5" width="2" height="1" />
      <rect x="8" y="6" width="2" height="2" />
      <rect x="7" y="8" width="2" height="2" />
      <rect x="6" y="10" width="2" height="1" />
    </PixelFrame>
  );
}

/** Pixel send / dispatch upward arrow. */
export function SendArrowIcon({ size, className }: BotFactoryIconProps) {
  return (
    <PixelFrame size={size} className={className}>
      <rect x="7" y="2" width="2" height="12" />
      <rect x="6" y="3" width="4" height="1" />
      <rect x="5" y="4" width="2" height="1" />
      <rect x="9" y="4" width="2" height="1" />
      <rect x="4" y="5" width="2" height="1" />
      <rect x="10" y="5" width="2" height="1" />
      <rect x="3" y="6" width="2" height="2" />
      <rect x="11" y="6" width="2" height="2" />
    </PixelFrame>
  );
}

/** Quick review — pixel loupe with pixel check verdict. */
export function QuickReviewIcon({ size, className }: BotFactoryIconProps) {
  return (
    <PixelFrame size={size} className={className}>
      <rect x="3" y="2" width="6" height="1" />
      <rect x="2" y="3" width="1" height="6" />
      <rect x="9" y="3" width="1" height="6" />
      <rect x="3" y="9" width="6" height="1" />
      {/* Check inside */}
      <rect x="4" y="6" width="1" height="1" />
      <rect x="5" y="7" width="1" height="1" />
      <rect x="6" y="6" width="1" height="1" />
      <rect x="7" y="5" width="1" height="1" />
      {/* Handle */}
      <rect x="10" y="10" width="2" height="2" />
      <rect x="12" y="12" width="2" height="2" />
    </PixelFrame>
  );
}

/** Pixel git diff / branch divergence icon. */
export function DiffBranchIcon({ size, className }: BotFactoryIconProps) {
  return (
    <PixelFrame size={size} className={className}>
      {/* Left trunk nodes */}
      <rect x="2" y="2" width="3" height="3" />
      <rect x="3" y="5" width="1" height="6" />
      <rect x="2" y="11" width="3" height="3" />
      {/* Branch spur to right node */}
      <rect x="4" y="7" width="4" height="1" />
      <rect x="8" y="8" width="1" height="3" />
      <rect x="9" y="10" width="2" height="1" />
      <rect x="11" y="9" width="3" height="3" />
    </PixelFrame>
  );
}

/** Pixel left sidebar toggle icon. */
export function SidebarToggleIcon({ size, className }: BotFactoryIconProps) {
  return (
    <PixelFrame size={size} className={className}>
      <rect x="1" y="2" width="14" height="1" />
      <rect x="1" y="13" width="14" height="1" />
      <rect x="1" y="3" width="1" height="10" />
      <rect x="14" y="3" width="1" height="10" />
      <rect x="5" y="3" width="1" height="10" />
      <rect x="3" y="5" width="1" height="1" />
      <rect x="3" y="7" width="1" height="1" />
      <rect x="3" y="9" width="1" height="1" />
    </PixelFrame>
  );
}

/** Shared pixel folder-tab chrome for artifact tabs. */
function PixelTabChrome() {
  return (
    <>
      <rect x="1" y="2" width="6" height="1" />
      <rect x="7" y="3" width="1" height="1" />
      <rect x="8" y="4" width="7" height="1" />
      <rect x="1" y="3" width="1" height="11" />
      <rect x="14" y="5" width="1" height="9" />
      <rect x="1" y="13" width="14" height="1" />
    </>
  );
}

/** Code artifact tab (`<>`). */
export function CodeTabIcon({ size, className }: BotFactoryIconProps) {
  return (
    <PixelFrame size={size} className={className}>
      <PixelTabChrome />
      <rect x="5" y="7" width="1" height="1" />
      <rect x="4" y="8" width="1" height="2" />
      <rect x="5" y="10" width="1" height="1" />
      <rect x="10" y="7" width="1" height="1" />
      <rect x="11" y="8" width="1" height="2" />
      <rect x="10" y="10" width="1" height="1" />
      <rect x="7" y="8" width="2" height="2" opacity="0.6" />
    </PixelFrame>
  );
}

/** Markdown / document artifact tab. */
export function DocTabIcon({ size, className }: BotFactoryIconProps) {
  return (
    <PixelFrame size={size} className={className}>
      <PixelTabChrome />
      <rect x="4" y="7" width="8" height="1" />
      <rect x="4" y="9" width="8" height="1" />
      <rect x="4" y="11" width="5" height="1" />
    </PixelFrame>
  );
}

/** Image artifact tab. */
export function ImageTabIcon({ size, className }: BotFactoryIconProps) {
  return (
    <PixelFrame size={size} className={className}>
      <PixelTabChrome />
      <rect x="4" y="6" width="2" height="2" />
      <rect x="4" y="11" width="8" height="1" />
      <rect x="5" y="10" width="3" height="1" />
      <rect x="6" y="9" width="1" height="1" />
      <rect x="9" y="9" width="3" height="2" />
      <rect x="10" y="8" width="1" height="1" />
    </PixelFrame>
  );
}

/** 3D model artifact tab — pixel cube. */
export function Cube3DTabIcon({ size, className }: BotFactoryIconProps) {
  return (
    <PixelFrame size={size} className={className}>
      <PixelTabChrome />
      <rect x="6" y="6" width="4" height="1" />
      <rect x="5" y="7" width="6" height="1" />
      <rect x="5" y="8" width="1" height="3" />
      <rect x="10" y="8" width="1" height="3" />
      <rect x="7" y="8" width="2" height="4" />
      <rect x="6" y="11" width="4" height="1" />
    </PixelFrame>
  );
}

/** Web preview artifact tab — pixel globe grid. */
export function WebTabIcon({ size, className }: BotFactoryIconProps) {
  return (
    <PixelFrame size={size} className={className}>
      <PixelTabChrome />
      <rect x="5" y="6" width="6" height="1" />
      <rect x="5" y="11" width="6" height="1" />
      <rect x="4" y="7" width="1" height="4" />
      <rect x="11" y="7" width="1" height="4" />
      <rect x="5" y="8" width="6" height="1" />
      <rect x="7" y="7" width="2" height="4" />
    </PixelFrame>
  );
}

/** "New" / plus tab. */
export function PlusTabIcon({ size, className }: BotFactoryIconProps) {
  return (
    <PixelFrame size={size} className={className}>
      <PixelTabChrome />
      <rect x="7" y="6" width="2" height="6" />
      <rect x="5" y="8" width="6" height="2" />
    </PixelFrame>
  );
}

/** Expand pane outward (pixel corner arrows). */
export function ExpandPaneIcon({ size, className }: BotFactoryIconProps) {
  return (
    <PixelFrame size={size} className={className}>
      {/* Top-right arrow */}
      <rect x="9" y="2" width="5" height="1" />
      <rect x="13" y="3" width="1" height="4" />
      <rect x="11" y="4" width="1" height="1" />
      <rect x="10" y="5" width="1" height="1" />
      <rect x="9" y="6" width="1" height="1" />
      {/* Bottom-left arrow */}
      <rect x="2" y="9" width="1" height="4" />
      <rect x="2" y="13" width="5" height="1" />
      <rect x="4" y="11" width="1" height="1" />
      <rect x="5" y="10" width="1" height="1" />
      <rect x="6" y="9" width="1" height="1" />
    </PixelFrame>
  );
}

/** Annotation pin / pinned comment marker. */
export function PinCommentIcon({ size, className }: BotFactoryIconProps) {
  return (
    <PixelFrame size={size} className={className}>
      <rect x="5" y="2" width="6" height="1" />
      <rect x="4" y="3" width="8" height="5" />
      <rect x="5" y="8" width="6" height="2" />
      <rect x="6" y="10" width="4" height="2" />
      <rect x="7" y="12" width="2" height="3" />
      <rect x="7" y="4" width="2" height="2" opacity="0.25" />
    </PixelFrame>
  );
}

/** Pixel plus icon for composer & chrome actions. */
export function PixelPlusIcon({ size, className }: BotFactoryIconProps) {
  return (
    <PixelFrame size={size} className={className}>
      <rect x="7" y="3" width="2" height="10" />
      <rect x="3" y="7" width="10" height="2" />
    </PixelFrame>
  );
}

/** Pixel chevron-down icon for selectors. */
export function PixelChevronDownIcon({ size, className }: BotFactoryIconProps) {
  return (
    <PixelFrame size={size} className={className}>
      <rect x="3" y="5" width="2" height="2" />
      <rect x="5" y="7" width="2" height="2" />
      <rect x="7" y="9" width="2" height="2" />
      <rect x="9" y="7" width="2" height="2" />
      <rect x="11" y="5" width="2" height="2" />
    </PixelFrame>
  );
}

/** Pixel folder-git icon for project selector. */
export function PixelFolderIcon({ size, className }: BotFactoryIconProps) {
  return (
    <PixelFrame size={size} className={className}>
      <rect x="1" y="3" width="5" height="1" />
      <rect x="6" y="4" width="1" height="1" />
      <rect x="7" y="5" width="8" height="1" />
      <rect x="1" y="4" width="1" height="9" />
      <rect x="14" y="6" width="1" height="7" />
      <rect x="1" y="12" width="14" height="1" />
      <rect x="5" y="8" width="6" height="1" opacity="0.65" />
    </PixelFrame>
  );
}

/** Pixel checkmark icon for selected options. */
export function PixelCheckIcon({ size, className }: BotFactoryIconProps) {
  return (
    <PixelFrame size={size} className={className}>
      <rect x="2" y="8" width="2" height="2" />
      <rect x="4" y="10" width="2" height="2" />
      <rect x="6" y="10" width="2" height="2" />
      <rect x="8" y="8" width="2" height="2" />
      <rect x="10" y="6" width="2" height="2" />
      <rect x="12" y="4" width="2" height="2" />
    </PixelFrame>
  );
}

/** Pixel close X icon. */
export function PixelCloseIcon({ size, className }: BotFactoryIconProps) {
  return (
    <PixelFrame size={size} className={className}>
      <rect x="3" y="3" width="2" height="2" />
      <rect x="5" y="5" width="2" height="2" />
      <rect x="7" y="7" width="2" height="2" />
      <rect x="9" y="9" width="2" height="2" />
      <rect x="11" y="11" width="2" height="2" />
      <rect x="11" y="3" width="2" height="2" />
      <rect x="9" y="5" width="2" height="2" />
      <rect x="5" y="9" width="2" height="2" />
      <rect x="3" y="11" width="2" height="2" />
    </PixelFrame>
  );
}
