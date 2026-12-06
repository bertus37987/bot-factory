import type { AgentRecord } from "@bot-factory/shared";
import { useId, type CSSProperties, type JSX } from "react";
import {
  CELESTIAL_ARCHETYPES,
  mapAgentStatusToCelestialStatus,
  ROLE_META,
  type BotRoleKind,
  type CelestialArchetype,
  type CelestialAvatarStatus,
  type CelestialBodyKind,
} from "./celestialMeta";

export {
  CELESTIAL_ARCHETYPES,
  mapAgentStatusToBearStatus,
  mapAgentStatusToCelestialStatus,
  ROLE_META,
  resolveBotRole,
  type BearAvatarStatus,
  type BotRoleKind,
  type CelestialAccessoryKind,
  type CelestialArchetype,
  type CelestialAvatarStatus,
  type CelestialBodyKind,
  type ResolvedBotMeta,
} from "./celestialMeta";

/* --------------------------------------------------------------------------
 * Bot-Factory Studio (v2.6) - 3D-Shaded Celestial Cybernetic Bot Avatars
 *
 * Authentic real celestial bodies (The Sun, Jupiter, Mars, Earth, Saturn,
 * Meteorite, The Moon) fused with role-adaptable cybernetic wearables
 * (neural visors, holographic cyber glasses, orbital rings, solar arrays,
 * comms antennae, plasma probes, micro-thrusters).
 *
 * Visual Calm Discipline (Spec §2):
 *  - Idle avatars have ZERO running animations and ZERO will-change layers.
 *  - Dual-layer motion (eyes/ocular lenses + cybernetic accessories) activates
 *    only on active/working, waiting, hovered, or focused bots.
 * ------------------------------------------------------------------------ */

function hashSeed(input: string): number {
  let h = 2166136261;
  for (let i = 0; i < input.length; i++) {
    h ^= input.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

function CelestialSurfaceLayer({
  body,
  sphereGradId,
  clipId,
}: {
  body: CelestialBodyKind;
  sphereGradId: string;
  clipId: string;
}): JSX.Element {
  if (body === "meteorite") {
    return (
      <g className="celestial-body-layer" data-body="meteorite">
        <polygon
          points="50,15 73,22 84,42 79,68 62,83 36,82 20,65 17,40 29,21"
          fill={`url(#${sphereGradId})`}
          stroke="rgba(168, 162, 154, 0.44)"
          strokeWidth="1.2"
          strokeLinejoin="round"
        />
        {/* Facet shadows & glowing molten plasma seams */}
        <polygon points="50,15 73,22 58,42 36,34" fill="rgba(255,255,255,0.09)" />
        <polygon points="20,65 36,82 62,83 54,60 32,57" fill="rgba(12,10,8,0.36)" />
        <path
          className="celestial-plasma-seam"
          d="M 30 24 L 40 38 L 33 56 M 71 27 L 60 44 L 74 63 M 43 68 L 57 74"
          stroke="#E0453A"
          strokeWidth="1.4"
          strokeLinecap="round"
          fill="none"
          opacity="0.72"
        />
        <circle cx="31" cy="64" r="3.4" fill="rgba(23,19,16,0.52)" />
        <circle cx="67" cy="65" r="2.6" fill="rgba(23,19,16,0.48)" />
      </g>
    );
  }

  return (
    <g className="celestial-body-layer" data-body={body}>
      {/* Base 3D sphere */}
      <circle cx="50" cy="50" r="33" fill={`url(#${sphereGradId})`} />

      {/* Surface geological / atmospheric features clipped to sphere */}
      <g clipPath={`url(#${clipId})`}>
        {body === "sun" && (
          <>
            <circle cx="36" cy="36" r="10" fill="rgba(255,251,210,0.38)" />
            <ellipse cx="64" cy="63" rx="14" ry="8" fill="rgba(180,60,8,0.28)" transform="rotate(-18 64 63)" />
            <path
              d="M 22 61 Q 44 54 68 66 Q 76 70 84 64"
              stroke="rgba(255,237,160,0.46)"
              strokeWidth="2.4"
              fill="none"
            />
            <circle cx="66" cy="32" r="5" fill="rgba(255,244,184,0.32)" />
          </>
        )}

        {body === "jupiter" && (
          <>
            <path d="M 14 31 Q 50 26 86 31" stroke="#f5d5a7" strokeWidth="5.5" fill="none" opacity="0.72" />
            <path d="M 14 42 Q 50 38 86 42" stroke="#9a4420" strokeWidth="4.4" fill="none" opacity="0.65" />
            <path d="M 14 57 Q 50 61 86 57" stroke="#f2dfc2" strokeWidth="4.8" fill="none" opacity="0.68" />
            <path d="M 14 68 Q 50 72 86 67" stroke="#853c1f" strokeWidth="4.2" fill="none" opacity="0.65" />
            <ellipse cx="63" cy="62" rx="7.2" ry="4.1" fill="#c2410c" stroke="#fed7aa" strokeWidth="0.9" opacity="0.88" />
          </>
        )}

        {body === "mars" && (
          <>
            <ellipse cx="50" cy="19" rx="13" ry="4.2" fill="rgba(255,250,242,0.58)" />
            <path
              d="M 24 58 Q 44 54 68 62"
              stroke="rgba(76,20,10,0.62)"
              strokeWidth="3.2"
              strokeLinecap="round"
              fill="none"
            />
            <circle cx="33" cy="66" r="5.2" fill="rgba(88,24,14,0.38)" />
            <circle cx="67" cy="34" r="4.1" fill="rgba(254,215,170,0.2)" />
            <circle cx="64" cy="69" r="3.4" fill="rgba(88,24,14,0.34)" />
          </>
        )}

        {body === "earth" && (
          <>
            {/* Continents */}
            <path
              d="M 23 36 C 28 29, 39 29, 43 35 C 45 40, 39 45, 36 51 C 32 55, 25 54, 23 47 Z"
              fill="#22a06b"
              opacity="0.88"
            />
            <path
              d="M 55 32 C 63 29, 75 34, 77 44 C 78 52, 71 61, 63 63 C 58 62, 57 55, 60 49 C 56 45, 52 38, 55 32 Z"
              fill="#2ea86f"
              opacity="0.86"
            />
            <path d="M 38 66 C 45 63, 55 66, 56 74 C 50 79, 39 77, 36 71 Z" fill="#1f8c60" opacity="0.82" />
            {/* Polar ice & wispy cloud bands */}
            <ellipse cx="50" cy="19" rx="14" ry="3.8" fill="rgba(255,252,246,0.62)" />
            <path
              d="M 21 62 Q 45 57 74 64"
              stroke="rgba(255,255,255,0.44)"
              strokeWidth="2.4"
              strokeLinecap="round"
              fill="none"
            />
            <path
              d="M 28 31 Q 52 27 72 32"
              stroke="rgba(255,255,255,0.35)"
              strokeWidth="1.8"
              strokeLinecap="round"
              fill="none"
            />
          </>
        )}

        {body === "saturn" && (
          <>
            <path d="M 14 34 Q 50 30 86 34" stroke="#fef3c7" strokeWidth="4.2" fill="none" opacity="0.58" />
            <path d="M 14 45 Q 50 41 86 45" stroke="#927541" strokeWidth="3.8" fill="none" opacity="0.45" />
            <path d="M 14 61 Q 50 65 86 61" stroke="#fde68a" strokeWidth="4.5" fill="none" opacity="0.52" />
            <path d="M 14 71 Q 50 75 86 70" stroke="#785d32" strokeWidth="3.8" fill="none" opacity="0.5" />
          </>
        )}

        {body === "moon" && (
          <>
            <circle cx="34" cy="34" r="6.2" fill="rgba(58,52,46,0.34)" />
            <circle cx="34.8" cy="34.8" r="4.8" fill="rgba(168,162,154,0.22)" />
            <circle cx="65" cy="64" r="7.4" fill="rgba(58,52,46,0.36)" />
            <circle cx="32" cy="65" r="4.3" fill="rgba(58,52,46,0.32)" />
            <circle cx="67" cy="32" r="3.8" fill="rgba(58,52,46,0.28)" />
            <circle cx="51" cy="73" r="3.1" fill="rgba(58,52,46,0.3)" />
          </>
        )}

        {/* Terminator crescent shadow for realistic 3D depth */}
        <path
          d="M 67 20 A 33 33 0 0 1 28 77 A 36 36 0 0 0 67 20 Z"
          fill="rgba(12, 10, 8, 0.36)"
        />
      </g>

      {/* Atmospheric specular + Fresnel rim */}
      <circle
        cx="50"
        cy="50"
        r="32.4"
        fill="none"
        stroke="rgba(255, 255, 255, 0.24)"
        strokeWidth="1.2"
      />
      <ellipse cx="37" cy="28" rx="9" ry="4.5" fill="rgba(255,255,255,0.22)" transform="rotate(-28 37 28)" />
    </g>
  );
}

function CelestialBackAccessories({
  role,
  archetype,
}: {
  role: BotRoleKind;
  archetype: CelestialArchetype;
}): JSX.Element | null {
  if (role === "orchestrator") {
    return (
      <g className="celestial-accessory-layer celestial-probe-motion" data-accessory={archetype.accessory}>
        {/* Solar corona halo */}
        <circle cx="50" cy="50" r="38" fill="none" stroke="rgba(251, 191, 36, 0.34)" strokeWidth="2.6" strokeDasharray="7 4" />
        {/* Dual cybernetic solar panel wings */}
        <g stroke="#fde68a" strokeWidth="1.1" fill="#26231F">
          <rect x="4" y="42" width="12" height="16" rx="2.2" />
          <line x1="10" y1="42" x2="10" y2="58" stroke="rgba(251,191,36,0.55)" strokeWidth="0.9" />
          <line x1="4" y1="50" x2="16" y2="50" stroke="rgba(251,191,36,0.55)" strokeWidth="0.9" />
          <rect x="84" y="42" width="12" height="16" rx="2.2" />
          <line x1="90" y1="42" x2="90" y2="58" stroke="rgba(251,191,36,0.55)" strokeWidth="0.9" />
          <line x1="84" y1="50" x2="96" y2="50" stroke="rgba(251,191,36,0.55)" strokeWidth="0.9" />
        </g>
      </g>
    );
  }

  if (role === "research") {
    return (
      <g className="celestial-accessory-layer celestial-orbit-ring" data-accessory={archetype.accessory}>
        {/* Saturn back planetary ring arc */}
        <path
          d="M 11 58 A 43 13 -16 0 1 89 42"
          fill="none"
          stroke="rgba(253, 224, 146, 0.45)"
          strokeWidth="5.2"
          strokeLinecap="round"
        />
      </g>
    );
  }

  if (role === "builder") {
    return (
      <g className="celestial-accessory-layer" data-accessory={archetype.accessory}>
        {/* Mars tactical comms antenna + beacon */}
        <line x1="74" y1="27" x2="86" y2="14" stroke="#A8A29A" strokeWidth="2.2" strokeLinecap="round" />
        <circle className="celestial-antenna-pulse" cx="87" cy="13" r="3.4" fill="#22D3EE" stroke="#E4FAFD" strokeWidth="1" />
      </g>
    );
  }

  if (role === "cub") {
    return (
      <g className="celestial-accessory-layer celestial-probe-motion" data-accessory={archetype.accessory}>
        {/* Twin compact lunar micro-thruster pods */}
        <rect x="8" y="45" width="7" height="11" rx="3" fill="#322E2A" stroke="#A8A29A" strokeWidth="1" />
        <rect x="85" y="45" width="7" height="11" rx="3" fill="#322E2A" stroke="#A8A29A" strokeWidth="1" />
        <circle className="celestial-antenna-pulse" cx="11.5" cy="59" r="2" fill="#22D3EE" opacity="0.85" />
        <circle className="celestial-antenna-pulse" cx="88.5" cy="59" r="2" fill="#22D3EE" opacity="0.85" />
      </g>
    );
  }

  return null;
}

function CelestialFrontAccessories({
  role,
  archetype,
}: {
  role: BotRoleKind;
  archetype: CelestialArchetype;
}): JSX.Element | null {
  if (role === "research") {
    return (
      <g className="celestial-accessory-layer celestial-orbit-ring" data-accessory={archetype.accessory}>
        {/* Saturn front planetary ring arc + dish probe */}
        <path
          d="M 11 58 A 43 13 -16 0 0 89 42"
          fill="none"
          stroke="rgba(254, 240, 185, 0.78)"
          strokeWidth="4.4"
          strokeLinecap="round"
        />
        <path
          d="M 14 57 A 40 11 -16 0 0 86 43"
          fill="none"
          stroke="rgba(45, 212, 191, 0.55)"
          strokeWidth="1.5"
          strokeDasharray="6 4"
        />
        <circle className="celestial-antenna-pulse" cx="84" cy="43" r="3" fill="#2DD4BF" stroke="#DFFBF4" strokeWidth="0.9" />
      </g>
    );
  }

  if (role === "artist_3d") {
    return (
      <g className="celestial-accessory-layer celestial-orbit-ring" data-accessory={archetype.accessory}>
        {/* Earth inclined orbital track + micro-satellite */}
        <ellipse
          cx="50"
          cy="50"
          rx="41"
          ry="16"
          fill="none"
          stroke="rgba(103, 232, 249, 0.45)"
          strokeWidth="1.3"
          strokeDasharray="5 4"
          transform="rotate(-24 50 50)"
        />
        <g className="celestial-probe-motion" transform="translate(82, 31)">
          <rect x="-3.2" y="-2.2" width="6.4" height="4.4" rx="1" fill="#171513" stroke="#67E8F9" strokeWidth="1" />
          <line x1="-6.5" y1="0" x2="-3.2" y2="0" stroke="#22D3EE" strokeWidth="1.4" />
          <line x1="3.2" y1="0" x2="6.5" y2="0" stroke="#22D3EE" strokeWidth="1.4" />
        </g>
      </g>
    );
  }

  if (role === "team_lead") {
    return (
      <g className="celestial-accessory-layer celestial-orbit-ring" data-accessory={archetype.accessory}>
        {/* Jupiter orbital command telemetry arc */}
        <path
          d="M 16 70 A 40 14 14 0 0 84 62"
          fill="none"
          stroke="rgba(251, 146, 60, 0.72)"
          strokeWidth="2.1"
          strokeDasharray="8 3"
          strokeLinecap="round"
        />
        <circle className="celestial-antenna-pulse" cx="19" cy="69" r="2.8" fill="#fdba74" stroke="#7c2d12" strokeWidth="0.9" />
      </g>
    );
  }

  if (role === "builder") {
    return (
      <g className="celestial-accessory-layer celestial-orbit-ring" data-accessory={archetype.accessory}>
        {/* Mars lower HUD tool arc */}
        <path
          d="M 22 76 Q 50 86 78 76"
          fill="none"
          stroke="rgba(34, 211, 238, 0.65)"
          strokeWidth="1.8"
          strokeDasharray="5 3"
          strokeLinecap="round"
        />
      </g>
    );
  }

  if (role === "verifier") {
    return (
      <g className="celestial-accessory-layer celestial-probe-motion" data-accessory={archetype.accessory}>
        {/* Meteorite orbiting diagnostic spark probes */}
        <circle className="celestial-antenna-pulse" cx="14" cy="28" r="3" fill="#E0453A" stroke="#FFE3DC" strokeWidth="0.9" />
        <circle className="celestial-antenna-pulse" cx="87" cy="68" r="2.6" fill="#FF8C7A" stroke="#FFF4F0" strokeWidth="0.8" />
        <path
          d="M 15 31 Q 10 49 18 67"
          fill="none"
          stroke="rgba(224, 69, 58, 0.45)"
          strokeWidth="1.2"
          strokeDasharray="3 3"
        />
      </g>
    );
  }

  return null;
}

function CelestialVisorAndEyes({
  role,
  archetype,
  status,
  uid,
  blinkDelay,
  glanceDelay,
}: {
  role: BotRoleKind;
  archetype: CelestialArchetype;
  status: CelestialAvatarStatus;
  uid: string;
  blinkDelay: string;
  glanceDelay: string;
}): JSX.Element {
  const visorClipId = `visor-clip-${uid}`;
  const sweepGradId = `visor-sweep-${uid}`;
  const isGlasses = role === "artist_3d" || role === "research";
  const isWaiting = status === "waiting";
  const isError = status === "error";

  const activeVisorStroke = isError
    ? "#E0453A"
    : isWaiting
      ? "#fbbf24"
      : archetype.visorColor;
  const activeEyeFill = isError
    ? "#FFE3DC"
    : isWaiting
      ? "#fef08a"
      : archetype.eyeColor;

  const lx = 39;
  const rx = 61;
  const ey = 49;

  return (
    <g className="celestial-visor-rig" data-visor-kind={isGlasses ? "cyber-glasses" : "scanner-visor"}>
      <defs>
        <clipPath id={visorClipId}>
          {isGlasses ? (
            <>
              <rect x="26" y="40.5" width="21" height="16.5" rx="6.5" />
              <rect x="53" y="40.5" width="21" height="16.5" rx="6.5" />
            </>
          ) : (
            <rect x="25" y="40.5" width="50" height="17" rx="8.5" />
          )}
        </clipPath>
        <linearGradient id={sweepGradId} x1="0%" y1="0%" x2="100%" y2="0%">
          <stop offset="0%" stopColor={activeVisorStroke} stopOpacity="0" />
          <stop offset="50%" stopColor={activeVisorStroke} stopOpacity="0.88" />
          <stop offset="100%" stopColor={activeVisorStroke} stopOpacity="0" />
        </linearGradient>
      </defs>

      {/* Cybernetic Visor or Dual-Lens Cyber Glasses frame */}
      {isGlasses ? (
        <g className="celestial-visor-frame">
          <rect
            x="25.5"
            y="40"
            width="22"
            height="17.5"
            rx="7"
            fill="rgba(18, 15, 13, 0.88)"
            stroke={activeVisorStroke}
            strokeWidth="1.9"
          />
          <rect
            x="52.5"
            y="40"
            width="22"
            height="17.5"
            rx="7"
            fill="rgba(18, 15, 13, 0.88)"
            stroke={activeVisorStroke}
            strokeWidth="1.9"
          />
          {/* Cyber bridge & temples */}
          <line x1="47.5" y1="48" x2="52.5" y2="48" stroke={activeVisorStroke} strokeWidth="2.1" />
          <line x1="21" y1="47" x2="25.5" y2="47" stroke={activeVisorStroke} strokeWidth="1.6" strokeLinecap="round" />
          <line x1="74.5" y1="47" x2="79" y2="47" stroke={activeVisorStroke} strokeWidth="1.6" strokeLinecap="round" />
        </g>
      ) : (
        <g className="celestial-visor-frame">
          <rect
            x="24.5"
            y="40"
            width="51"
            height="18"
            rx="9"
            fill="rgba(18, 15, 13, 0.88)"
            stroke={activeVisorStroke}
            strokeWidth="1.9"
          />
          {/* Side mounting clasps */}
          <rect x="20.5" y="45" width="4.5" height="8" rx="1.5" fill="#26231F" stroke={activeVisorStroke} strokeWidth="1" />
          <rect x="75" y="45" width="4.5" height="8" rx="1.5" fill="#26231F" stroke={activeVisorStroke} strokeWidth="1" />
        </g>
      )}

      {/* Animated digital scanner sweep inside visor/glasses */}
      <g clipPath={`url(#${visorClipId})`}>
        <g className="celestial-visor-scan" style={{ animationDelay: blinkDelay }}>
          <polygon points="16,38 28,38 18,60 6,60" fill={`url(#${sweepGradId})`} />
          <polygon points="30,38 34,38 24,60 20,60" fill="rgba(255,255,255,0.38)" />
        </g>
      </g>

      {/* Expressive Ocular Lenses / Eyes inside visor */}
      {(
        [
          [lx, ey, "left"],
          [rx, ey, "right"],
        ] as Array<[number, number, "left" | "right"]>
      ).map(([cx, cy, side]) => {
        if (status === "done") {
          return (
            <g key={side} className="celestial-eye-happy">
              <path
                d={`M ${cx - 4.4} ${cy + 1.2} Q ${cx} ${cy - 4.8} ${cx + 4.4} ${cy + 1.2}`}
                stroke={activeEyeFill}
                strokeWidth="2.6"
                strokeLinecap="round"
                fill="none"
              />
            </g>
          );
        }

        if (status === "error") {
          const dir = side === "left" ? 1 : -1;
          return (
            <g key={side} className="celestial-eye-error">
              <path
                d={`M ${cx - 3.4 * dir} ${cy - 2.9} L ${cx + 3.0 * dir} ${cy} L ${cx - 3.4 * dir} ${cy + 2.9}`}
                stroke="#E0453A"
                strokeWidth="2.5"
                strokeLinecap="round"
                strokeLinejoin="round"
                fill="none"
              />
            </g>
          );
        }

        const eyeRx = status === "working" ? 4.4 : status === "waiting" ? 4.8 : 4.1;
        const eyeRy = status === "working" ? 3.5 : status === "waiting" ? 5.2 : 4.5;

        return (
          <g key={side} className="celestial-eye-group bear-eye-group" style={{ animationDelay: blinkDelay }}>
            <g className="celestial-eye-glance bear-eye-glance" style={{ animationDelay: glanceDelay }}>
              <ellipse cx={cx} cy={cy} rx={eyeRx} ry={eyeRy} fill={activeEyeFill} />
              <circle cx={cx + 1.3} cy={cy - 1.3} r="1.45" fill="#FFFDF8" />
            </g>
          </g>
        );
      })}

      {/* Done status visor star glint */}
      {status === "done" && (
        <path
          d="M 70 42 L 71 44.3 L 73.3 45.3 L 71 46.3 L 70 48.6 L 69 46.3 L 66.7 45.3 L 69 44.3 Z"
          fill="#FFFDF8"
          opacity="0.92"
        />
      )}
    </g>
  );
}

export interface BotAvatarProps {
  role: BotRoleKind;
  size?: number;
  active?: boolean;
  badgeCount?: number;
  status?: CelestialAvatarStatus;
  agentStatus?: AgentRecord["status"];
  seed?: string;
  className?: string;
}

export function BotAvatar({
  role,
  size = 32,
  active = false,
  badgeCount,
  status,
  agentStatus,
  seed,
  className,
}: BotAvatarProps): JSX.Element {
  const uid = useId().replace(/:/g, "");
  const meta = ROLE_META[role];
  const archetype = CELESTIAL_ARCHETYPES[role];
  const effectiveStatus = status ?? mapAgentStatusToCelestialStatus(agentStatus, active);
  const badgeSize = Math.max(13, Math.round(size * 0.4));
  const badgeLabel =
    badgeCount !== undefined && badgeCount > 0 ? (badgeCount > 9 ? "9+" : `${badgeCount}`) : null;

  const h = hashSeed(seed || role);
  const blinkDelay = `${(-((h % 41) * 0.11)).toFixed(2)}s`;
  const glanceDelay = `${(-((h % 29) * 0.17)).toFixed(2)}s`;

  const sphereGradId = `celestial-sphere-${uid}`;
  const clipId = `celestial-clip-${uid}`;

  const wrapStyle = {
    width: size,
    height: size,
    "--bear-accent": meta.accentVar,
    "--celestial-glow": archetype.visorGlow,
  } as CSSProperties;

  return (
    <div
      className={`celestial-avatar-wrap bear-avatar-wrap bf-beaver-wrap ${className ?? ""}`.trim()}
      data-role={role}
      data-celestial={archetype.body}
      data-accessory={archetype.accessory}
      data-status={effectiveStatus}
      data-active={active ? "true" : "false"}
      role="img"
      aria-label={`${meta.displayName} · ${archetype.bodyLabel} · ${meta.jobTitle}`}
      title={`${meta.displayName} (${archetype.bodyLabel}) · ${meta.jobTitle} · ${archetype.visorLabel}`}
      style={wrapStyle}
    >
      <svg
        className="celestial-avatar-svg"
        width="100%"
        height="100%"
        viewBox="0 0 100 100"
        aria-hidden="true"
      >
        <defs>
          <radialGradient id={sphereGradId} cx="35%" cy="30%" r="72%" fx="30%" fy="26%">
            <stop offset="0%" stopColor={archetype.sphereStops[0]} />
            <stop offset="56%" stopColor={archetype.sphereStops[1]} />
            <stop offset="100%" stopColor={archetype.sphereStops[2]} />
          </radialGradient>
          <clipPath id={clipId}>
            <circle cx="50" cy="50" r="33" />
          </clipPath>
        </defs>

        <CelestialBackAccessories role={role} archetype={archetype} />
        <CelestialSurfaceLayer body={archetype.body} sphereGradId={sphereGradId} clipId={clipId} />
        <CelestialFrontAccessories role={role} archetype={archetype} />
        <CelestialVisorAndEyes
          role={role}
          archetype={archetype}
          status={effectiveStatus}
          uid={uid}
          blinkDelay={blinkDelay}
          glanceDelay={glanceDelay}
        />
      </svg>

      {(active || effectiveStatus === "working") && (
        <span className="bear-active-aura celestial-active-aura" aria-hidden="true" />
      )}

      {effectiveStatus === "waiting" && badgeLabel === null && (
        <span className="bear-waiting-dot celestial-waiting-dot" aria-hidden="true" />
      )}

      {badgeLabel !== null && (
        <span
          role="status"
          aria-label={`${badgeCount} unread`}
          className="bf-beaver-badge bf-tabular"
          style={{
            minWidth: badgeSize,
            height: badgeSize,
            fontSize: Math.max(8, Math.round(badgeSize * 0.62)),
          }}
        >
          {badgeLabel}
        </span>
      )}
    </div>
  );
}

/** Backward-compatible alias preserved for existing callers. */
export const BearAvatar = BotAvatar;

export interface JobTitlePillProps {
  label: string;
  tone?: "neutral" | "accent";
  role?: BotRoleKind;
}

export function JobTitlePill({ label, tone = "neutral", role }: JobTitlePillProps): JSX.Element {
  return (
    <span
      className={`bf-job-pill ${tone === "accent" ? "accent" : ""}`.trim()}
      data-role={role}
    >
      {label}
    </span>
  );
}

export interface GroupAvatarClusterProps {
  roles: BotRoleKind[];
  size?: number;
}

export function GroupAvatarCluster({ roles, size = 32 }: GroupAvatarClusterProps): JSX.Element {
  const cells = roles.slice(0, 4);
  const gap = Math.max(1, Math.round(size * 0.05));
  const cellSize = Math.max(10, Math.floor((size - gap) / 2));
  const cellRadius = Math.max(3, Math.round(size * 0.14));

  return (
    <span
      className="bf-group-cluster"
      role="img"
      aria-label={`Bot team (${cells.length})`}
      style={{ gap, width: size, height: size }}
    >
      {[0, 1, 2, 3].map((i) =>
        cells[i] ? (
          <BotAvatar
            key={`${i}-${cells[i]}`}
            role={cells[i]}
            size={cellSize}
            seed={`cluster-${i}-${cells[i]}`}
          />
        ) : (
          <span
            key={i}
            className="bf-group-empty-cell"
            aria-hidden="true"
            style={{ borderRadius: cellRadius }}
          />
        ),
      )}
    </span>
  );
}
