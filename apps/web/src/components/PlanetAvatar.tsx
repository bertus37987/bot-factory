import type { AgentRecord } from "@bot-factory/shared";
import { type CSSProperties, type JSX, memo, useId } from "react";
import type { BotRoleKind } from "./BotAvatars";

export type SolarPlanetKind =
  | "saturn"
  | "venus"
  | "mars"
  | "earth"
  | "jupiter"
  | "neptune"
  | "uranus"
  | "mercury";

export type PlanetAvatarState = "idle" | "working" | "waiting" | "needs";

export const SOLAR_PLANETS: readonly SolarPlanetKind[] = [
  "saturn",
  "venus",
  "mars",
  "earth",
  "jupiter",
  "neptune",
  "uranus",
  "mercury",
];

function hashSeed(seed: string): number {
  let fnv = 2166136261;
  let djb = 5381;
  for (let i = 0; i < seed.length; i++) {
    const ch = seed.charCodeAt(i);
    fnv ^= ch;
    fnv = Math.imul(fnv, 16777619);
    djb = Math.imul(djb, 33) ^ ch;
  }
  let h = (fnv ^ (djb >>> 0)) >>> 0;
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

const ROLE_DEFAULT_PLANET: Record<BotRoleKind, SolarPlanetKind> = {
  orchestrator: "saturn",
  team_lead: "venus",
  verifier: "mars",
  builder: "earth",
  research: "neptune",
  artist_3d: "uranus",
  cub: "mercury",
};

export function resolvePlanetKind(
  role?: BotRoleKind,
  seed?: string,
  explicit?: SolarPlanetKind,
): SolarPlanetKind {
  if (explicit) return explicit;
  const s = (seed ?? "").trim().toLowerCase();
  if (s === "main" || s === "main-agent" || s === "empty-bot") return "saturn";
  if (s.length > 0 && s !== role) {
    return SOLAR_PLANETS[hashSeed(s) % SOLAR_PLANETS.length] ?? "venus";
  }
  if (role) return ROLE_DEFAULT_PLANET[role] ?? "venus";
  return "venus";
}

export function assignDistinctPlanets<T>(
  items: readonly T[],
  getId: (item: T) => string,
  getSeed: (item: T) => string,
  reserved: readonly SolarPlanetKind[] = ["saturn"],
): Record<string, SolarPlanetKind> {
  const used = new Set<SolarPlanetKind>(reserved);
  const map: Record<string, SolarPlanetKind> = {};
  for (const item of items) {
    const id = getId(item);
    const seed = getSeed(item);
    const startIdx = hashSeed(seed.toLowerCase()) % SOLAR_PLANETS.length;
    let chosen = SOLAR_PLANETS[startIdx] ?? "venus";
    if (used.size < SOLAR_PLANETS.length) {
      for (let offset = 0; offset < SOLAR_PLANETS.length; offset++) {
        const candidate = SOLAR_PLANETS[(startIdx + offset) % SOLAR_PLANETS.length];
        if (candidate && !used.has(candidate)) {
          chosen = candidate;
          break;
        }
      }
      used.add(chosen);
    }
    map[id] = chosen;
  }
  return map;
}

export function mapAgentStatusToPlanetState(
  agentStatus?: AgentRecord["status"],
  active?: boolean,
): PlanetAvatarState {
  if (agentStatus === "working" || agentStatus === "debating") return "working";
  if (agentStatus === "requires_action") return "needs";
  if (agentStatus === "waiting_review" || agentStatus === "paused") return "waiting";
  return active ? "working" : "idle";
}

export interface PlanetAvatarProps {
  planet?: SolarPlanetKind;
  role?: BotRoleKind;
  seed?: string;
  size?: number;
  state?: PlanetAvatarState;
  agentStatus?: AgentRecord["status"];
  active?: boolean;
  live?: boolean;
  decorative?: boolean;
  label?: string;
  className?: string;
}

export const PlanetAvatar = memo(function PlanetAvatar({
  planet,
  role,
  seed,
  size = 32,
  state,
  agentStatus,
  active = false,
  live = false,
  decorative = true,
  label,
  className,
}: PlanetAvatarProps): JSX.Element {
  const uid = useId().replace(/:/g, "");
  const kind = resolvePlanetKind(role, seed, planet);
  const resolvedState: PlanetAvatarState =
    state ?? (live || agentStatus || active ? mapAgentStatusToPlanetState(agentStatus, active) : "idle");

  const clipId = `planet-clip-${uid}`;
  const isSaturn = kind === "saturn";
  const isUranus = kind === "uranus";
  const eyeY = isSaturn ? 29.5 : 31.5;
  const pupilRadius = resolvedState === "needs" ? 2.1 : 2.45;
  const eyeRy = resolvedState === "needs" ? 4.9 : 4.5;

  const wrapStyle = {
    width: size,
    height: size,
  } as CSSProperties;

  return (
    <span
      className={`planet-avatar-wrap ${className ?? ""}`.trim()}
      data-planet={kind}
      data-state={resolvedState}
      style={wrapStyle}
      aria-hidden={decorative ? true : undefined}
    >
      {!decorative && <span className="pc-sr-only">{label ?? `Planet ${kind}`}</span>}
      <svg
        className="planet-avatar-svg"
        viewBox="0 0 64 64"
        width={size}
        height={size}
        aria-hidden="true"
      >
        <defs>
          <clipPath id={clipId}>
            <circle cx="32" cy="32" r="21" />
          </clipPath>
        </defs>

        <g className="planet-stage">
          {/* Back ring arc for Saturn & Uranus */}
          {isSaturn && (
            <ellipse
              cx="32"
              cy="34"
              rx="30"
              ry="8.5"
              transform="rotate(-18 32 34)"
              fill="none"
              stroke="var(--planet-saturn-ring-shade)"
              strokeWidth="4.2"
              opacity="0.9"
            />
          )}
          {isUranus && (
            <ellipse
              cx="32"
              cy="32"
              rx="28"
              ry="7.5"
              transform="rotate(-58 32 32)"
              fill="none"
              stroke="var(--planet-uranus-ring)"
              strokeWidth="2.2"
              opacity="0.72"
            />
          )}

          {/* Planet Sphere + Clipped Surface Details */}
          <g clipPath={`url(#${clipId})`}>
            {kind === "saturn" && (
              <>
                <circle cx="32" cy="32" r="21" fill="var(--planet-saturn-base)" />
                <path d="M9 22 Q32 18 55 22 L55 27 Q32 23 9 27 Z" fill="var(--planet-saturn-band)" opacity="0.75" />
                <path d="M9 36 Q32 32 55 36 L55 43 Q32 39 9 43 Z" fill="var(--planet-saturn-shade)" opacity="0.34" />
                <circle cx="38" cy="39" r="20" fill="var(--planet-saturn-shade)" opacity="0.18" />
              </>
            )}

            {kind === "venus" && (
              <>
                <circle cx="32" cy="32" r="21" fill="var(--planet-venus-base)" />
                <path d="M8 20 Q28 13 56 22 L56 28 Q28 19 8 26 Z" fill="var(--planet-venus-swirl)" opacity="0.72" />
                <path d="M10 38 Q34 32 54 41 L54 48 Q32 40 10 46 Z" fill="var(--planet-venus-shade)" opacity="0.38" />
                <path d="M12 46 Q30 43 52 50 L52 55 L12 55 Z" fill="var(--planet-venus-shade)" opacity="0.28" />
              </>
            )}

            {kind === "mars" && (
              <>
                <circle cx="32" cy="32" r="21" fill="var(--planet-mars-base)" />
                <ellipse cx="22" cy="40" rx="7" ry="4.5" fill="var(--planet-mars-spot)" opacity="0.55" />
                <circle cx="43" cy="22" r="4" fill="var(--planet-mars-spot)" opacity="0.48" />
                <circle cx="41" cy="43" r="3" fill="var(--planet-mars-shade)" opacity="0.5" />
                <ellipse cx="32" cy="13" rx="9" ry="3.2" fill="var(--planet-mars-cap)" opacity="0.85" />
                <path d="M36 12 A21 21 0 0 1 36 52 A16 21 0 0 0 36 12 Z" fill="var(--planet-mars-shade)" opacity="0.24" />
              </>
            )}

            {kind === "earth" && (
              <>
                <circle cx="32" cy="32" r="21" fill="var(--planet-earth-ocean)" />
                <path
                  d="M14 22 C19 17 26 20 27 26 C28 31 22 36 25 43 C20 45 14 39 13 31 Z"
                  fill="var(--planet-earth-land)"
                />
                <path
                  d="M36 17 C43 16 49 21 48 27 C46 31 41 31 43 37 C46 41 42 48 36 47 C33 43 36 37 33 32 C31 27 33 20 36 17 Z"
                  fill="var(--planet-earth-land)"
                />
                <ellipse cx="26" cy="17" rx="8" ry="2.2" fill="var(--planet-earth-cloud)" opacity="0.72" />
                <ellipse cx="42" cy="45" rx="7" ry="2" fill="var(--planet-earth-cloud)" opacity="0.6" />
                <path d="M36 12 A21 21 0 0 1 36 52 A16 21 0 0 0 36 12 Z" fill="var(--planet-earth-ocean-shade)" opacity="0.28" />
              </>
            )}

            {kind === "jupiter" && (
              <>
                <circle cx="32" cy="32" r="21" fill="var(--planet-jupiter-base)" />
                <rect x="10" y="18" width="44" height="5" fill="var(--planet-jupiter-band)" opacity="0.82" />
                <rect x="10" y="27" width="44" height="4" fill="var(--planet-jupiter-shade)" opacity="0.34" />
                <rect x="10" y="36" width="44" height="5" fill="var(--planet-jupiter-band)" opacity="0.74" />
                <rect x="10" y="43" width="44" height="4" fill="var(--planet-jupiter-shade)" opacity="0.4" />
                <ellipse cx="41" cy="39" rx="5.2" ry="3.2" fill="var(--planet-jupiter-spot)" opacity="0.88" />
              </>
            )}

            {kind === "neptune" && (
              <>
                <circle cx="32" cy="32" r="21" fill="var(--planet-neptune-base)" />
                <path d="M10 21 Q32 16 54 22 L54 27 Q32 21 10 26 Z" fill="var(--planet-neptune-band)" opacity="0.65" />
                <path d="M10 40 Q32 36 54 41 L54 47 Q32 42 10 46 Z" fill="var(--planet-neptune-shade)" opacity="0.48" />
                <ellipse cx="23" cy="41" rx="4.5" ry="2.5" fill="var(--planet-neptune-shade)" opacity="0.6" />
              </>
            )}

            {kind === "uranus" && (
              <>
                <circle cx="32" cy="32" r="21" fill="var(--planet-uranus-base)" />
                <path d="M10 22 Q32 19 54 22 L54 26 Q32 23 10 26 Z" fill="var(--planet-uranus-ring)" opacity="0.45" />
                <path d="M36 12 A21 21 0 0 1 36 52 A16 21 0 0 0 36 12 Z" fill="var(--planet-uranus-shade)" opacity="0.32" />
              </>
            )}

            {kind === "mercury" && (
              <>
                <circle cx="32" cy="32" r="21" fill="var(--planet-mercury-base)" />
                <circle cx="21" cy="20" r="3.4" fill="var(--planet-mercury-crater)" opacity="0.72" />
                <circle cx="43" cy="23" r="2.6" fill="var(--planet-mercury-crater)" opacity="0.65" />
                <circle cx="25" cy="43" r="4" fill="var(--planet-mercury-crater)" opacity="0.68" />
                <circle cx="41" cy="42" r="2.4" fill="var(--planet-mercury-shade)" opacity="0.7" />
                <path d="M36 12 A21 21 0 0 1 36 52 A16 21 0 0 0 36 12 Z" fill="var(--planet-mercury-shade)" opacity="0.28" />
              </>
            )}

            {/* Expressive Eyes (sclera + animated glance pupils + specular glint) */}
            <g className="planet-eyes">
              <ellipse
                cx="25"
                cy={eyeY}
                rx="4.2"
                ry={eyeRy}
                fill="var(--planet-eye-sclera)"
                stroke="var(--planet-eye-rim)"
                strokeWidth="1.2"
              />
              <ellipse
                cx="39"
                cy={eyeY}
                rx="4.2"
                ry={eyeRy}
                fill="var(--planet-eye-sclera)"
                stroke="var(--planet-eye-rim)"
                strokeWidth="1.2"
              />
              <g className="planet-pupils">
                <circle cx="25.4" cy={eyeY + 0.3} r={pupilRadius} fill="var(--planet-eye-pupil)" />
                <circle cx="39.4" cy={eyeY + 0.3} r={pupilRadius} fill="var(--planet-eye-pupil)" />
                <circle cx="24.4" cy={eyeY - 0.8} r="1.05" fill="var(--planet-eye-glint)" />
                <circle cx="38.4" cy={eyeY - 0.8} r="1.05" fill="var(--planet-eye-glint)" />
              </g>
            </g>
          </g>

          {/* Subtle planet rim */}
          <circle
            cx="32"
            cy="32"
            r="21"
            fill="none"
            stroke="var(--planet-eye-rim)"
            strokeOpacity="0.28"
            strokeWidth="1.1"
          />

          {/* Front ring arc crossing cleanly over lower hemisphere */}
          {isSaturn && (
            <path
              d="M3.6 43.2 A30 8.5 -18 0 0 60.4 24.8"
              fill="none"
              stroke="var(--planet-saturn-ring)"
              strokeWidth="4.4"
              strokeLinecap="round"
            />
          )}
          {isUranus && (
            <path
              d="M17.1 55.8 A28 7.5 -58 0 0 46.9 8.2"
              fill="none"
              stroke="var(--planet-uranus-ring)"
              strokeWidth="2.3"
              strokeLinecap="round"
            />
          )}
        </g>
      </svg>
    </span>
  );
});
