import type { AgentRecord, ProjectEngagementRecord } from "@bot-factory/shared";
import { useMemo, type JSX } from "react";
import { BotAvatar, resolveBotRole } from "../components/BotAvatars";
import { assignDistinctPlanets } from "../components/PlanetAvatar";

/**
 * Multi-team engagement switcher strip (Wave 7B): one line, one pill per
 * Bot Team (engagement) of the project, each with the team's PM planet avatar,
 * the team name and its bot count. Shared by the Teams surface and the Team
 * group chat so both switch engagements the same way.
 */

const ACTIVE_STATUSES: ReadonlySet<AgentRecord["status"]> = new Set([
  "working",
  "debating",
  "requires_action",
  "waiting_review",
]);

export interface EngagementSwitcherProps {
  engagements: ProjectEngagementRecord[];
  agents: AgentRecord[];
  activeEngagementId: string | null;
  onSelectEngagement?: (engagementId: string | null) => void;
  ariaLabel: string;
  showActiveCount?: boolean;
}

export function EngagementSwitcher({
  engagements,
  agents,
  activeEngagementId,
  onSelectEngagement,
  ariaLabel,
  showActiveCount = false,
}: EngagementSwitcherProps): JSX.Element | null {
  const visible = useMemo(() => engagements.filter((eng) => eng.status !== "archived"), [engagements]);
  const selectedId = activeEngagementId ?? visible[0]?.id ?? null;

  const planetByAgentId = useMemo(() => {
    const ordered = [...agents].sort((a, b) => a.id.localeCompare(b.id));
    return assignDistinctPlanets(ordered, (a) => a.id, (a) => `${a.id}:${a.name}`, ["saturn"]);
  }, [agents]);

  const teamFor = (eng: ProjectEngagementRecord) => {
    const bots = agents.filter(
      (a) => a.engagementId === eng.id || (eng.leadAgentId && a.id === eng.leadAgentId),
    );
    const pm =
      (eng.leadAgentId ? agents.find((a) => a.id === eng.leadAgentId) ?? null : null) ??
      bots.find((a) => a.scope === "project") ??
      null;
    const pmWithPlanet = pm ? agents.find((a) => a.id === pm.id) ?? pm : null;
    return { bots, pm: pmWithPlanet };
  };

  if (visible.length < 2) return null;

  return (
    <nav className="teams-eng-strip" aria-label={ariaLabel} data-testid="teams-eng-strip">
      {visible.map((eng) => {
        const { bots, pm } = teamFor(eng);
        const selected = selectedId === eng.id;
        const workingCount = bots.filter((a) => ACTIVE_STATUSES.has(a.status)).length;
        return (
          <button
            key={eng.id}
            type="button"
            className={`teams-eng-pill ${selected ? "is-active" : ""}`.trim()}
            aria-pressed={selected}
            data-testid={`teams-eng-pill-${eng.id}`}
            onClick={() => onSelectEngagement?.(eng.id)}
          >
            {pm && (
              <BotAvatar
                planet={planetByAgentId[pm.id]}
                role={resolveBotRole(pm).role}
                size={18}
                live={ACTIVE_STATUSES.has(pm.status)}
                agentStatus={pm.status}
                seed={pm.id}
                decorative
              />
            )}
            <span className="teams-eng-name">{eng.name}</span>
            <span className="teams-eng-count bf-tabular">
              {bots.length} {bots.length === 1 ? "Bot" : "Bots"}
              {showActiveCount && workingCount > 0 ? ` · ${workingCount} aktiv` : ""}
            </span>
          </button>
        );
      })}
    </nav>
  );
}
