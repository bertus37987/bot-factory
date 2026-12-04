import type { AgentRecord, SealOrder } from "@bot-factory/shared";
import type { CSSProperties, JSX } from "react";
import { mapAgentStatusToSealState, type SealState } from "./seals/BotSeal";
import {
  mapAgentStatusToPlanetState,
  PlanetAvatar,
  type PlanetAvatarState,
  type SolarPlanetKind,
} from "./PlanetAvatar";

/* --------------------------------------------------------------------------
 * Bot-Factory Studio — Obsidian Sigil Seals & Role Registry
 * Replaces plush bears with deterministic 4x4 octilinear seals, 4 geometric
 * Orders (nous / octal / round / draft), and >=24px hard size floor.
 * ------------------------------------------------------------------------ */

export type BotRoleKind =
  | "orchestrator"
  | "team_lead"
  | "builder"
  | "artist_3d"
  | "research"
  | "verifier"
  | "cub";

export type BearAvatarStatus = "idle" | "working" | "waiting" | "done" | "error";

export interface ResolvedBotMeta {
  role: BotRoleKind;
  jobTitle: string;
  displayName: string;
  tintBg: string;
  tintBorder: string;
  tintInk: string;
  accentVar: string;
}

export const ROLE_META: Record<BotRoleKind, Omit<ResolvedBotMeta, "role">> = {
  orchestrator: {
    displayName: "Meta",
    jobTitle: "Orchestrator",
    tintBg: "var(--bubble-orch-bg)",
    tintBorder: "var(--bubble-orch-border)",
    tintInk: "var(--bubble-orch-accent)",
    accentVar: "var(--bubble-orch-accent)",
  },
  team_lead: {
    displayName: "Chief",
    jobTitle: "Team Lead",
    tintBg: "var(--bubble-lead-bg)",
    tintBorder: "var(--bubble-lead-border)",
    tintInk: "var(--bubble-lead-accent)",
    accentVar: "var(--bubble-lead-accent)",
  },
  builder: {
    displayName: "Forge",
    jobTitle: "Builder",
    tintBg: "var(--bubble-builder-bg)",
    tintBorder: "var(--bubble-builder-border)",
    tintInk: "var(--bubble-builder-accent)",
    accentVar: "var(--bubble-builder-accent)",
  },
  artist_3d: {
    displayName: "Carver",
    jobTitle: "3D Artist",
    tintBg: "var(--bubble-artist-bg)",
    tintBorder: "var(--bubble-artist-border)",
    tintInk: "var(--bubble-artist-accent)",
    accentVar: "var(--bubble-artist-accent)",
  },
  research: {
    displayName: "Scout",
    jobTitle: "Research",
    tintBg: "var(--bubble-research-bg)",
    tintBorder: "var(--bubble-research-border)",
    tintInk: "var(--bubble-research-accent)",
    accentVar: "var(--bubble-research-accent)",
  },
  verifier: {
    displayName: "Inspector",
    jobTitle: "Verifier",
    tintBg: "var(--bubble-verifier-bg)",
    tintBorder: "var(--bubble-verifier-border)",
    tintInk: "var(--bubble-verifier-accent)",
    accentVar: "var(--bubble-verifier-accent)",
  },
  cub: {
    displayName: "Cub",
    jobTitle: "Subagent",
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
    if (/verifier|inspect|review/.test(n)) {
      role = "verifier";
    } else if (/3d|artist|visual|asset|design|carver/.test(n)) {
      role = "artist_3d";
    } else if (/research|scout|memory|audit/.test(n)) {
      role = "research";
    } else if (/forge|build|dev|code|eng/.test(n)) {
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

export function mapBotRoleToSealOrder(role: BotRoleKind): SealOrder {
  if (role === "orchestrator") return "nous";
  if (role === "team_lead") return "octal";
  if (role === "cub") return "draft";
  return "round";
}

export function mapAgentStatusToBearStatus(
  agentStatus?: AgentRecord["status"],
  active?: boolean,
): BearAvatarStatus {
  if (agentStatus === "working") return "working";
  if (
    agentStatus === "waiting_review" ||
    agentStatus === "requires_action" ||
    agentStatus === "debating" ||
    agentStatus === "paused"
  ) {
    return "waiting";
  }
  if (agentStatus === "error") return "error";
  if (agentStatus === "stopped") return "idle";
  return active ? "working" : "idle";
}

function resolveAvatarSealState(
  live: boolean,
  status?: BearAvatarStatus,
  agentStatus?: AgentRecord["status"],
  active?: boolean,
): SealState {
  if (!live) return "idle";
  if (agentStatus) return mapAgentStatusToSealState(agentStatus, active);
  if (status === "working") return "working";
  if (status === "waiting") return "needs-you";
  if (status === "done") return "done";
  if (status === "error") return "error";
  return active ? "working" : "idle";
}

export interface BotAvatarProps {
  role: BotRoleKind;
  size?: number;
  active?: boolean;
  live?: boolean;
  decorative?: boolean;
  badgeCount?: number;
  status?: BearAvatarStatus;
  agentStatus?: AgentRecord["status"];
  seed?: string;
  planet?: SolarPlanetKind;
  className?: string;
  monogramMode?: boolean;
  sealOrder?: SealOrder;
  onClick?: () => void;
}

export function BotAvatar({
  role,
  size = 32,
  active = false,
  live = false,
  decorative = false,
  badgeCount,
  status,
  agentStatus,
  seed,
  planet,
  className,
  onClick,
}: BotAvatarProps): JSX.Element {
  const renderSize = Math.max(18, Math.round(size));
  const meta = ROLE_META[role];
  const effectiveStatus = live ? status ?? mapAgentStatusToBearStatus(agentStatus, active) : "idle";
  const planetState: PlanetAvatarState = live
    ? agentStatus
      ? mapAgentStatusToPlanetState(agentStatus, active)
      : status === "working"
        ? "working"
        : status === "waiting"
          ? "needs"
          : active
            ? "working"
            : "idle"
    : "idle";
  const badgeSize = Math.max(13, Math.round(renderSize * 0.4));
  const badgeLabel =
    badgeCount !== undefined && badgeCount > 0 ? (badgeCount > 9 ? "9+" : `${badgeCount}`) : null;

  const wrapStyle = {
    width: renderSize,
    height: renderSize,
  } as CSSProperties;

  const inner = (
    <>
      <PlanetAvatar
        planet={planet}
        role={role}
        seed={seed ?? role}
        size={renderSize}
        state={planetState}
        decorative={decorative || Boolean(onClick)}
        label={`${meta.displayName} · ${meta.jobTitle}`}
      />

      {badgeLabel !== null && (
        <span
          role="status"
          aria-label={`${badgeCount} ungelesen`}
          className="bear-avatar-badge bf-tabular"
          style={{
            minWidth: badgeSize,
            height: badgeSize,
            fontSize: "var(--text-2xs)",
          }}
        >
          {badgeLabel}
        </span>
      )}
    </>
  );

  if (onClick) {
    return (
      <button
        type="button"
        className={`bear-avatar-wrap bear-avatar-btn ${className ?? ""}`.trim()}
        data-role={role}
        data-status={effectiveStatus}
        data-live={live || undefined}
        aria-label={`${meta.displayName} · ${meta.jobTitle}`}
        onClick={onClick}
        style={wrapStyle}
      >
        {inner}
      </button>
    );
  }

  if (decorative) {
    return (
      <span
        className={`bear-avatar-wrap ${className ?? ""}`.trim()}
        data-role={role}
        data-status={effectiveStatus}
        data-live={live || undefined}
        aria-hidden={true}
        style={wrapStyle}
      >
        {inner}
      </span>
    );
  }

  return (
    <span
      className={`bear-avatar-wrap ${className ?? ""}`.trim()}
      data-role={role}
      data-status={effectiveStatus}
      data-live={live || undefined}
      role="img"
      aria-label={`${meta.displayName} · ${meta.jobTitle}`}
      title={`${meta.displayName} · ${meta.jobTitle}`}
      style={wrapStyle}
    >
      {inner}
    </span>
  );
}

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
  totalCount?: number;
}

export function GroupAvatarCluster({
  roles,
  size = 32,
  totalCount,
}: GroupAvatarClusterProps): JSX.Element {
  const count = totalCount ?? roles.length;
  const renderSize = Math.max(22, Math.round(size));
  const firstRole = roles[0] ?? "orchestrator";
  const secondRole = roles[1] ?? (firstRole === "orchestrator" ? "team_lead" : "builder");

  return (
    <span
      className="planet-cluster"
      role="img"
      aria-label={`Bot-Team (${count})`}
    >
      <PlanetAvatar
        planet="saturn"
        role={firstRole}
        seed={`cluster-a-${firstRole}`}
        size={renderSize}
        decorative
      />
      {count > 1 && (
        <span className="planet-cluster-second">
          <PlanetAvatar
            planet={secondRole === "orchestrator" ? "venus" : undefined}
            role={secondRole}
            seed={`cluster-b-${secondRole}`}
            size={renderSize}
            decorative
          />
        </span>
      )}
    </span>
  );
}

export { resolveAvatarSealState };
