import type { AgentRecord } from "@bot-factory/shared";

export type BotRoleKind =
  | "orchestrator"
  | "team_lead"
  | "builder"
  | "artist_3d"
  | "research"
  | "verifier"
  | "cub";

export type CelestialBodyKind =
  | "sun"
  | "jupiter"
  | "mars"
  | "earth"
  | "saturn"
  | "meteorite"
  | "moon";

export type CelestialAccessoryKind =
  | "solar_wings"
  | "command_arc"
  | "comms_antenna"
  | "orbital_satellite"
  | "planetary_ring_dish"
  | "plasma_probes"
  | "micro_thrusters";

export type CelestialAvatarStatus = "idle" | "working" | "waiting" | "done" | "error";
/** Backward-compatible alias preserved for existing callers. */
export type BearAvatarStatus = CelestialAvatarStatus;

export interface CelestialArchetype {
  body: CelestialBodyKind;
  bodyLabel: string;
  accessory: CelestialAccessoryKind;
  accessoryLabel: string;
  visorLabel: string;
  visorColor: string;
  visorGlow: string;
  eyeColor: string;
  rimColor: string;
  sphereStops: [string, string, string];
}

export interface ResolvedBotMeta {
  role: BotRoleKind;
  jobTitle: string;
  displayName: string;
  celestialBody: CelestialBodyKind;
  celestialLabel: string;
  accessory: CelestialAccessoryKind;
  accessoryLabel: string;
  visorLabel: string;
  tintBg: string;
  tintBorder: string;
  tintInk: string;
  accentVar: string;
}

/* Palette rule (DESIGN.md §3, zero violet): no hue in 250-290 at any saturation, and every
 * neutral sits on the warm axis (hue 25-40, sat <= 6%). Slate and sky ramps are rejected
 * because they read as a second, cooler temperature next to warm obsidian ink.
 *
 * Five families, one accent per role so hardware stays legible at 18px:
 *   Ember     #E0453A  #FF8C7A  #FFE3DC
 *   Amber     #F5B041  #FFCF54  #B45309  #FFF2A6
 *   Emerald   #34D399  #2E9E6B  #1E7C52
 *   Ice       #22D3EE  #67E8F9  #1A5C74  #DFFAFD
 *   Patina    #2DD4BF  #7FE3D2  #0E6B60
 *   Titanium  #E9E4DC  #C9C4BD  #A8A29A  #6E6862  #332F2B  #26231F  #171513
 *
 * Role assignment has no collisions: orchestrator amber, team_lead copper, builder ice,
 * artist_3d ice over a teal body, research patina, verifier ember, cub titanium.
 */
export const CELESTIAL_ARCHETYPES: Record<BotRoleKind, CelestialArchetype> = {
  orchestrator: {
    body: "sun",
    bodyLabel: "The Sun",
    accessory: "solar_wings",
    accessoryLabel: "Solar Array Wings",
    visorLabel: "Neural Crown Visor",
    visorColor: "#fff4cc",
    visorGlow: "#ffb020",
    eyeColor: "#fff8dc",
    rimColor: "#ffcf54",
    sphereStops: ["#fff2a6", "#f59e0b", "#b45309"],
  },
  team_lead: {
    body: "jupiter",
    bodyLabel: "Jupiter",
    accessory: "command_arc",
    accessoryLabel: "Orbital Command Relay",
    visorLabel: "Tactical HUD Visor",
    visorColor: "#fde68a",
    visorGlow: "#f97316",
    eyeColor: "#fef3c7",
    rimColor: "#fdba74",
    sphereStops: ["#f7e1c0", "#c97e4a", "#6e3b23"],
  },
  builder: {
    body: "mars",
    bodyLabel: "Mars",
    accessory: "comms_antenna",
    accessoryLabel: "Comms Antenna & HUD Arc",
    visorLabel: "Precision Scanner Visor",
    visorColor: "#9BE9F5",
    visorGlow: "#22D3EE",
    eyeColor: "#E4FAFD",
    rimColor: "#fb923c",
    sphereStops: ["#ea7b4f", "#b84426", "#5c1f14"],
  },
  artist_3d: {
    body: "earth",
    bodyLabel: "Earth",
    accessory: "orbital_satellite",
    accessoryLabel: "Orbital Micro-Satellite",
    visorLabel: "Holographic Cyber Glasses",
    visorColor: "#67E8F9",
    visorGlow: "#22D3EE",
    eyeColor: "#DFFAFD",
    rimColor: "#7FE3F0",
    sphereStops: ["#48C6DE", "#1A5C74", "#08202B"],
  },
  research: {
    body: "saturn",
    bodyLabel: "Saturn",
    accessory: "planetary_ring_dish",
    accessoryLabel: "Planetary Ring & Dish Probe",
    visorLabel: "Deep-Space Scanner Shades",
    visorColor: "#7FE3D2",
    visorGlow: "#2DD4BF",
    eyeColor: "#DFFBF4",
    rimColor: "#fcd34d",
    sphereStops: ["#f3dfa2", "#b69558", "#574326"],
  },
  verifier: {
    body: "meteorite",
    bodyLabel: "Meteorite",
    accessory: "plasma_probes",
    accessoryLabel: "Orbiting Spark Probes",
    visorLabel: "Diagnostic Dual-Lens Visor",
    visorColor: "#FF8C7A",
    visorGlow: "#E0453A",
    eyeColor: "#FFE3DC",
    rimColor: "#E0453A",
    sphereStops: ["#6E6862", "#332F2B", "#171513"],
  },
  cub: {
    body: "moon",
    bodyLabel: "The Moon",
    accessory: "micro_thrusters",
    accessoryLabel: "Twin Micro-Probes",
    visorLabel: "Lunar Ocular Band",
    visorColor: "#a5f3fc",
    visorGlow: "#22D3EE",
    eyeColor: "#DFFAFD",
    rimColor: "#C9C4BD",
    sphereStops: ["#E9E4DC", "#9A938A", "#4A453F"],
  },
};

export const ROLE_META: Record<BotRoleKind, Omit<ResolvedBotMeta, "role">> = {
  orchestrator: {
    displayName: "Sol",
    jobTitle: "Orchestrator",
    celestialBody: CELESTIAL_ARCHETYPES.orchestrator.body,
    celestialLabel: CELESTIAL_ARCHETYPES.orchestrator.bodyLabel,
    accessory: CELESTIAL_ARCHETYPES.orchestrator.accessory,
    accessoryLabel: CELESTIAL_ARCHETYPES.orchestrator.accessoryLabel,
    visorLabel: CELESTIAL_ARCHETYPES.orchestrator.visorLabel,
    tintBg: "var(--bubble-orch-bg)",
    tintBorder: "var(--bubble-orch-border)",
    tintInk: "var(--bubble-orch-accent)",
    accentVar: "var(--bubble-orch-accent)",
  },
  team_lead: {
    displayName: "Jove",
    jobTitle: "Team Lead",
    celestialBody: CELESTIAL_ARCHETYPES.team_lead.body,
    celestialLabel: CELESTIAL_ARCHETYPES.team_lead.bodyLabel,
    accessory: CELESTIAL_ARCHETYPES.team_lead.accessory,
    accessoryLabel: CELESTIAL_ARCHETYPES.team_lead.accessoryLabel,
    visorLabel: CELESTIAL_ARCHETYPES.team_lead.visorLabel,
    tintBg: "var(--bubble-lead-bg)",
    tintBorder: "var(--bubble-lead-border)",
    tintInk: "var(--bubble-lead-accent)",
    accentVar: "var(--bubble-lead-accent)",
  },
  builder: {
    displayName: "Ares",
    jobTitle: "Builder",
    celestialBody: CELESTIAL_ARCHETYPES.builder.body,
    celestialLabel: CELESTIAL_ARCHETYPES.builder.bodyLabel,
    accessory: CELESTIAL_ARCHETYPES.builder.accessory,
    accessoryLabel: CELESTIAL_ARCHETYPES.builder.accessoryLabel,
    visorLabel: CELESTIAL_ARCHETYPES.builder.visorLabel,
    tintBg: "var(--bubble-builder-bg)",
    tintBorder: "var(--bubble-builder-border)",
    tintInk: "var(--bubble-builder-accent)",
    accentVar: "var(--bubble-builder-accent)",
  },
  artist_3d: {
    displayName: "Terra",
    jobTitle: "Product & UI Design",
    celestialBody: CELESTIAL_ARCHETYPES.artist_3d.body,
    celestialLabel: CELESTIAL_ARCHETYPES.artist_3d.bodyLabel,
    accessory: CELESTIAL_ARCHETYPES.artist_3d.accessory,
    accessoryLabel: CELESTIAL_ARCHETYPES.artist_3d.accessoryLabel,
    visorLabel: CELESTIAL_ARCHETYPES.artist_3d.visorLabel,
    tintBg: "var(--bubble-artist-bg)",
    tintBorder: "var(--bubble-artist-border)",
    tintInk: "var(--bubble-artist-accent)",
    accentVar: "var(--bubble-artist-accent)",
  },
  research: {
    displayName: "Chronos",
    jobTitle: "Research",
    celestialBody: CELESTIAL_ARCHETYPES.research.body,
    celestialLabel: CELESTIAL_ARCHETYPES.research.bodyLabel,
    accessory: CELESTIAL_ARCHETYPES.research.accessory,
    accessoryLabel: CELESTIAL_ARCHETYPES.research.accessoryLabel,
    visorLabel: CELESTIAL_ARCHETYPES.research.visorLabel,
    tintBg: "var(--bubble-research-bg)",
    tintBorder: "var(--bubble-research-border)",
    tintInk: "var(--bubble-research-accent)",
    accentVar: "var(--bubble-research-accent)",
  },
  verifier: {
    displayName: "Meteor",
    jobTitle: "Verifier",
    celestialBody: CELESTIAL_ARCHETYPES.verifier.body,
    celestialLabel: CELESTIAL_ARCHETYPES.verifier.bodyLabel,
    accessory: CELESTIAL_ARCHETYPES.verifier.accessory,
    accessoryLabel: CELESTIAL_ARCHETYPES.verifier.accessoryLabel,
    visorLabel: CELESTIAL_ARCHETYPES.verifier.visorLabel,
    tintBg: "var(--bubble-verifier-bg)",
    tintBorder: "var(--bubble-verifier-border)",
    tintInk: "var(--bubble-verifier-accent)",
    accentVar: "var(--bubble-verifier-accent)",
  },
  cub: {
    displayName: "Luna",
    jobTitle: "Subagent",
    celestialBody: CELESTIAL_ARCHETYPES.cub.body,
    celestialLabel: CELESTIAL_ARCHETYPES.cub.bodyLabel,
    accessory: CELESTIAL_ARCHETYPES.cub.accessory,
    accessoryLabel: CELESTIAL_ARCHETYPES.cub.accessoryLabel,
    visorLabel: CELESTIAL_ARCHETYPES.cub.visorLabel,
    tintBg: "var(--bubble-cub-bg)",
    tintBorder: "var(--bubble-cub-border)",
    tintInk: "var(--bubble-cub-accent)",
    accentVar: "var(--bubble-cub-accent)",
  },
};

export function resolveBotRole(
  agent: Pick<AgentRecord, "scope" | "name" | "model">,
): ResolvedBotMeta {
  let role: BotRoleKind;
  if (agent.scope === "global") {
    role = "orchestrator";
  } else if (agent.scope === "project") {
    role = "team_lead";
  } else if (agent.scope === "verifier") {
    role = "verifier";
  } else if (agent.scope === "sidekick") {
    role = "cub";
  } else {
    const n = `${agent.name} ${agent.model}`.toLowerCase();
    if (/3d|visual|asset|design|ui|ux|carver|terra|earth/.test(n)) {
      role = "artist_3d";
    } else if (/research|scout|memory|audit|saturn|chronos/.test(n)) {
      role = "research";
    } else if (/verify|inspect|bug|fix|meteor|qa/.test(n)) {
      role = "verifier";
    } else if (/forge|build|dev|code|eng|sys|mars|ares/.test(n)) {
      role = "builder";
    } else {
      let h = 0;
      const key = agent.name || agent.model || "peer";
      for (let i = 0; i < key.length; i++) h = (h * 31 + key.charCodeAt(i)) >>> 0;
      role = h % 2 === 0 ? "builder" : "research";
    }
  }
  return { role, ...ROLE_META[role] };
}

export function mapAgentStatusToCelestialStatus(
  agentStatus?: AgentRecord["status"],
  active?: boolean,
): CelestialAvatarStatus {
  if (agentStatus === "working") return "working";
  if (
    agentStatus === "waiting_review" ||
    agentStatus === "requires_action" ||
    agentStatus === "debating" ||
    agentStatus === "paused"
  ) {
    return "waiting";
  }
  if (agentStatus === "error" || agentStatus === "stopped") return "error";
  return active ? "working" : "idle";
}

/** Backward-compatible alias preserved for existing callers. */
export const mapAgentStatusToBearStatus = mapAgentStatusToCelestialStatus;
