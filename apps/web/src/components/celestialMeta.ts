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
    visorColor: "#7dd3fc",
    visorGlow: "#38bdf8",
    eyeColor: "#e0f2fe",
    rimColor: "#fb923c",
    sphereStops: ["#ea7b4f", "#b84426", "#5c1f14"],
  },
  artist_3d: {
    body: "earth",
    bodyLabel: "Earth",
    accessory: "orbital_satellite",
    accessoryLabel: "Orbital Micro-Satellite",
    visorLabel: "Holographic Cyber Glasses",
    visorColor: "#67e8f9",
    visorGlow: "#22d3ee",
    eyeColor: "#cffafe",
    rimColor: "#60a5fa",
    sphereStops: ["#5bc0f8", "#1d5fa7", "#0b254d"],
  },
  research: {
    body: "saturn",
    bodyLabel: "Saturn",
    accessory: "planetary_ring_dish",
    accessoryLabel: "Planetary Ring & Dish Probe",
    visorLabel: "Deep-Space Scanner Shades",
    visorColor: "#c4b5fd",
    visorGlow: "#818cf8",
    eyeColor: "#ede9fe",
    rimColor: "#fcd34d",
    sphereStops: ["#f3dfa2", "#b69558", "#574326"],
  },
  verifier: {
    body: "meteorite",
    bodyLabel: "Meteorite",
    accessory: "plasma_probes",
    accessoryLabel: "Orbiting Spark Probes",
    visorLabel: "Diagnostic Dual-Lens Visor",
    visorColor: "#fda4af",
    visorGlow: "#f43f5e",
    eyeColor: "#ffe4e6",
    rimColor: "#fb7185",
    sphereStops: ["#64748b", "#334155", "#0f172a"],
  },
  cub: {
    body: "moon",
    bodyLabel: "The Moon",
    accessory: "micro_thrusters",
    accessoryLabel: "Twin Micro-Probes",
    visorLabel: "Lunar Ocular Band",
    visorColor: "#a5f3fc",
    visorGlow: "#38bdf8",
    eyeColor: "#ecfeff",
    rimColor: "#cbd5e1",
    sphereStops: ["#e2e8f0", "#94a3b8", "#475569"],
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
