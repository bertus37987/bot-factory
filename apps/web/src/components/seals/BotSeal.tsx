import { useMemo } from "react";
import type { JSX } from "react";
import type { AgentRecord, SealOrder } from "@bot-factory/shared";
import { mintSeal } from "./mintSeal";
import "./seals.css";

export type SealState =
  | "idle"
  | "thinking"
  | "working"
  | "needs-you"
  | "verifying"
  | "done"
  | "error";

export type { SealOrder };

export interface BotSealProps {
  order: SealOrder;
  seed: string;
  name?: string;
  roleLabel?: string;
  state?: SealState;
  size?: number;
  specialistCount?: number;
  monogramMode?: boolean;
  className?: string;
  onClick?: () => void;
  sealSvgPath?: string | null;
  decorative?: boolean;
}

const OCTAGON_BEZEL_PATH =
  "M 10.6 2.7 L 21.4 2.7 L 29.3 10.6 L 29.3 21.4 L 21.4 29.3 L 10.6 29.3 L 2.7 21.4 L 2.7 10.6 Z";
const OCTAGON_INNER_PATH =
  "M 11.4 4.9 L 20.6 4.9 L 27.1 11.4 L 27.1 20.6 L 20.6 27.1 L 11.4 27.1 L 4.9 20.6 L 4.9 11.4 Z";
const HEXAGON_BEZEL_PATH =
  "M 16 2.8 L 27.4 9.4 L 27.4 22.6 L 16 29.2 L 4.6 22.6 L 4.6 9.4 Z";
const HEXAGON_INNER_PATH =
  "M 16 5.1 L 25.4 10.5 L 25.4 21.5 L 16 26.9 L 6.6 21.5 L 6.6 10.5 Z";
const CIRCLE_BEZEL_PATH =
  "M 16 2.6 A 13.4 13.4 0 1 1 15.999 2.6 Z";
const NOUS_BEZEL_PATH =
  "M 16 2.5 A 13.5 13.5 0 1 1 15.999 2.5 Z";

export function mapAgentStatusToSealState(
  status?: AgentRecord["status"],
  active?: boolean,
): SealState {
  if (status === "working") return "working";
  if (status === "requires_action" || status === "waiting_review") return "needs-you";
  if (status === "debating") return "verifying";
  if (status === "error") return "error";
  if (status === "paused" || status === "stopped") return "idle";
  return active ? "working" : "idle";
}

function renderBezelTrackAndRing(order: SealOrder): JSX.Element {
  if (order === "octal") {
    return (
      <>
        <path className="bf-seal-plate" d={OCTAGON_BEZEL_PATH} />
        <path className="bf-seal-inner-rule" d={OCTAGON_INNER_PATH} />
        <path className="bf-seal-ring-track" d={OCTAGON_BEZEL_PATH} pathLength={100} />
        <path className="bf-seal-ring" d={OCTAGON_BEZEL_PATH} pathLength={100} />
      </>
    );
  }
  if (order === "draft") {
    return (
      <>
        <path className="bf-seal-plate" d={HEXAGON_BEZEL_PATH} />
        <path className="bf-seal-inner-rule" d={HEXAGON_INNER_PATH} />
        <path className="bf-seal-ring-track" d={HEXAGON_BEZEL_PATH} pathLength={100} />
        <path className="bf-seal-ring" d={HEXAGON_BEZEL_PATH} pathLength={100} />
      </>
    );
  }
  if (order === "nous") {
    return (
      <>
        <circle className="bf-seal-plate" cx={16} cy={16} r={13.5} />
        <circle className="bf-seal-inner-rule" cx={16} cy={16} r={11.1} />
        <path className="bf-seal-ring-track" d={NOUS_BEZEL_PATH} pathLength={100} />
        <path className="bf-seal-ring" d={NOUS_BEZEL_PATH} pathLength={100} />
        <rect className="bf-seal-stud" x={15.05} y={1.05} width={1.9} height={1.9} />
        <rect className="bf-seal-stud" x={29.05} y={15.05} width={1.9} height={1.9} />
        <rect className="bf-seal-stud" x={15.05} y={29.05} width={1.9} height={1.9} />
        <rect className="bf-seal-stud" x={1.05} y={15.05} width={1.9} height={1.9} />
      </>
    );
  }
  return (
    <>
      <circle className="bf-seal-plate" cx={16} cy={16} r={13.4} />
      <circle className="bf-seal-inner-rule" cx={16} cy={16} r={11.0} />
      <path className="bf-seal-ring-track" d={CIRCLE_BEZEL_PATH} pathLength={100} />
      <path className="bf-seal-ring" d={CIRCLE_BEZEL_PATH} pathLength={100} />
    </>
  );
}

function renderOrbitTicks(specialistCount: number, isWorking: boolean): JSX.Element | null {
  const count = Math.max(0, Math.min(12, Math.floor(specialistCount)));
  if (count === 0) return null;

  const ticks: JSX.Element[] = [];
  for (let i = 0; i < count; i++) {
    const angle = (-Math.PI / 2) + (i * Math.PI * 2) / count;
    const x1 = 16 + Math.cos(angle) * 14.35;
    const y1 = 16 + Math.sin(angle) * 14.35;
    const x2 = 16 + Math.cos(angle) * 15.65;
    const y2 = 16 + Math.sin(angle) * 15.65;
    ticks.push(
      <line
        key={i}
        className={`bf-seal-tick ${isWorking ? "active" : ""}`.trim()}
        x1={x1.toFixed(2)}
        y1={y1.toFixed(2)}
        x2={x2.toFixed(2)}
        y2={y2.toFixed(2)}
      />,
    );
  }
  return <g>{ticks}</g>;
}

export function BotSeal({
  order,
  seed,
  name,
  roleLabel,
  state = "idle",
  size = 28,
  specialistCount = 0,
  monogramMode = false,
  className,
  onClick,
  sealSvgPath,
  decorative = false,
}: BotSealProps): JSX.Element {
  const clampedSize = Math.max(24, Math.round(size));
  const minted = useMemo(() => mintSeal(seed || name || order), [seed, name, order]);
  const callsign = useMemo(
    () => (name ? mintSeal(name).callsign : minted.callsign),
    [name, minted.callsign],
  );
  const sigilPath = sealSvgPath && sealSvgPath.trim().length > 0 ? sealSvgPath : minted.d;
  const label = [name, roleLabel, state !== "idle" ? state : null].filter(Boolean).join(" · ") || `${order} seal`;

  const svg = (
    <svg
      className="bf-seal-svg"
      viewBox="0 0 32 32"
      width={clampedSize}
      height={clampedSize}
      aria-hidden="true"
      focusable="false"
    >
      {renderBezelTrackAndRing(order)}
      {order === "octal" && renderOrbitTicks(specialistCount, state === "working" || state === "thinking")}
      {monogramMode ? (
        <text className="bf-seal-monogram" x={16} y={16.3}>
          {callsign}
        </text>
      ) : (
        <g>
          <path className="bf-seal-glyph" d={sigilPath} />
          <circle
            className="bf-seal-anchor"
            cx={minted.terminalPoint.x}
            cy={minted.terminalPoint.y}
            r={1.05}
          />
        </g>
      )}
    </svg>
  );

  const statusDot =
    !decorative && state !== "idle" ? (
      <span className="bf-seal-status-dot" data-state={state} aria-hidden="true" />
    ) : null;

  const classes = `bf-seal ${className ?? ""}`.trim();
  const style = { width: clampedSize, height: clampedSize };

  if (onClick) {
    return (
      <button
        type="button"
        className={classes}
        data-order={order}
        data-state={state}
        style={style}
        aria-label={label}
        title={label}
        onClick={onClick}
      >
        {svg}
        {statusDot}
      </button>
    );
  }

  if (decorative) {
    return (
      <span
        className={classes}
        data-order={order}
        data-state={state}
        style={style}
        aria-hidden="true"
      >
        {svg}
      </span>
    );
  }

  return (
    <span
      className={classes}
      data-order={order}
      data-state={state}
      style={style}
      role="img"
      aria-label={label}
      title={label}
    >
      {svg}
      {statusDot}
    </span>
  );
}

export interface TeamCrestProps {
  memberCount: number;
  activeCount?: number;
  seed?: string;
  size?: number;
  state?: SealState;
  label?: string;
  className?: string;
  onClick?: () => void;
}

export function TeamCrest({
  memberCount,
  activeCount = 0,
  seed = "team-crest",
  size = 28,
  state,
  label,
  className,
  onClick,
}: TeamCrestProps): JSX.Element {
  const clampedSize = Math.max(24, Math.round(size));
  const crestState: SealState = state ?? (activeCount > 0 ? "working" : "idle");
  const crestLabel = label ?? `Bot team (${memberCount})`;
  const badgeText = memberCount > 99 ? "99+" : `${Math.max(0, memberCount)}`;

  const inner = (
    <>
      <BotSeal
        order="octal"
        seed={seed}
        state={crestState}
        size={clampedSize}
        specialistCount={memberCount}
        decorative
      />
      {memberCount > 0 && (
        <span className="bf-team-crest-badge bf-tabular" aria-hidden="true">
          {badgeText}
        </span>
      )}
    </>
  );

  const classes = `bf-team-crest ${className ?? ""}`.trim();
  const style = { width: clampedSize, height: clampedSize };

  if (onClick) {
    return (
      <button
        type="button"
        className={classes}
        style={style}
        aria-label={crestLabel}
        title={crestLabel}
        onClick={onClick}
      >
        {inner}
      </button>
    );
  }

  return (
    <span
      className={classes}
      style={style}
      role="img"
      aria-label={crestLabel}
      title={crestLabel}
    >
      {inner}
    </span>
  );
}
