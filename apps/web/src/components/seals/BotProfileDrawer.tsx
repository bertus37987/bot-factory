import { useEffect, useMemo, useRef, useState } from "react";
import type { JSX } from "react";
import type { AgentRecord } from "@bot-factory/shared";
import { X } from "lucide-react";
import { resolveBotRole } from "../BotAvatars";
import { BotSeal, mapAgentStatusToSealState } from "./BotSeal";
import { mintSeal, resolveSealOrder, SEAL_ORDER_META } from "./mintSeal";
import "./seals.css";

export interface BotProfileDrawerProps {
  agent: AgentRecord | null;
  agents: AgentRecord[];
  open: boolean;
  onClose: () => void;
  onPause: (id: string) => Promise<void> | void;
  onResume: (id: string) => Promise<void> | void;
  onStop: (id: string) => Promise<void> | void;
  monogramMode?: boolean;
  onToggleMonogram?: () => void;
  onSteer?: (id: string, note: string) => Promise<void> | void;
  costUsd?: number;
  costSeries?: number[];
  skills?: string[];
  memoryFactsCount?: number;
}

function buildSparklinePoints(series: number[], width: number, height: number): string {
  const safe = series.length > 1 ? series : [0.2, 0.28, 0.24, 0.42, 0.36, 0.55, 0.48];
  const min = Math.min(...safe);
  const max = Math.max(...safe);
  const span = Math.max(0.001, max - min);
  return safe
    .map((value, idx) => {
      const x = (idx / Math.max(1, safe.length - 1)) * width;
      const y = height - 4 - ((value - min) / span) * (height - 8);
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(" ");
}

function deriveAgentCapabilities(agent: AgentRecord): string[] {
  if (agent.scope === "global") {
    return ["repo.read", "plan.author", "crew.spawn", "schedule.cron", "quick.run"];
  }
  if (agent.scope === "project") {
    return ["task.dag", "worktree.assign", "team.steer", "verify.dispatch"];
  }
  if (agent.scope === "verifier") {
    return ["diff.audit", "test.run", "visual.check", "verdict.issue"];
  }
  if (agent.subagentMode === "readonly") {
    return ["repo.read", "search.grep", "context.summarize"];
  }
  return ["worktree.edit", "terminal.exec", "test.run", "handoff.write"];
}

export function BotProfileDrawer({
  agent,
  agents,
  open,
  onClose,
  onPause,
  onResume,
  onStop,
  monogramMode = false,
  onToggleMonogram,
  onSteer,
  costUsd,
  costSeries,
  skills,
  memoryFactsCount,
}: BotProfileDrawerProps): JSX.Element | null {
  const [busyAction, setBusyAction] = useState<"pause" | "resume" | "stop" | "steer" | null>(null);
  const [confirmRetire, setConfirmRetire] = useState(false);
  const [steerOpen, setSteerOpen] = useState(false);
  const [steerText, setSteerText] = useState("");
  const drawerRef = useRef<HTMLElement>(null);

  useEffect(() => {
    if (!open) {
      setConfirmRetire(false);
      setSteerOpen(false);
      setSteerText("");
      return;
    }
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [open, onClose]);

  const order = useMemo(() => (agent ? resolveSealOrder(agent) : "round"), [agent]);
  const roleMeta = useMemo(() => (agent ? resolveBotRole(agent) : null), [agent]);
  const seal = useMemo(
    () => (agent ? mintSeal(agent.name || agent.id) : null),
    [agent],
  );
  const subagents = useMemo(
    () => (agent ? agents.filter((candidate) => candidate.parentAgentId === agent.id) : []),
    [agent, agents],
  );
  const parentAgent = useMemo(
    () =>
      agent?.parentAgentId
        ? agents.find((candidate) => candidate.id === agent.parentAgentId) ?? null
        : null,
    [agent, agents],
  );

  if (!open || !agent) return null;

  const sealState = mapAgentStatusToSealState(agent.status);
  const orderMeta = SEAL_ORDER_META[order];
  const sandboxTier =
    agent.worktreePath || agent.worktreeBranch
      ? "Isolated Worktree"
      : agent.subagentMode === "readonly"
        ? "Read-Only Sandbox"
        : "Project Workspace";
  const activeSkills = skills && skills.length > 0 ? skills : deriveAgentCapabilities(agent);
  const turns = agent.turnCounter ?? 0;
  const derivedSeries =
    costSeries && costSeries.length > 1
      ? costSeries
      : Array.from({ length: 8 }, (_, idx) => {
          const base = Math.max(1, turns);
          return ((idx + 1) / 8) * base * (0.75 + ((idx * 17) % 5) * 0.08);
        });
  const sparkPoints = buildSparklinePoints(derivedSeries, 220, 36);
  const isPaused = agent.status === "paused" || agent.status === "stopped";
  const isStopped = agent.status === "stopped";

  const runAction = async (
    kind: "pause" | "resume" | "stop" | "steer",
    fn: () => Promise<void> | void,
  ) => {
    setBusyAction(kind);
    try {
      await fn();
    } finally {
      setBusyAction(null);
    }
  };

  const handleSteerSubmit = async () => {
    const trimmed = steerText.trim();
    if (!trimmed || !onSteer) return;
    await runAction("steer", async () => {
      await onSteer(agent.id, trimmed);
      setSteerText("");
      setSteerOpen(false);
    });
  };

  return (
    <div className="bf-profile-backdrop">
      <button
        type="button"
        className="bf-profile-backdrop-dismiss"
        aria-label="Close bot profile"
        tabIndex={-1}
        onClick={onClose}
      />
      <aside
        ref={drawerRef}
        className="bf-profile-drawer"
        role="dialog"
        aria-modal="true"
        aria-label="Bot Profile"
      >
        <header className="bf-profile-header">
          <div className="bf-profile-identity">
            <BotSeal
              order={order}
              seed={agent.name || agent.id}
              name={agent.name}
              roleLabel={roleMeta?.jobTitle}
              state={sealState}
              size={46}
              specialistCount={order === "octal" ? subagents.length : 0}
              monogramMode={monogramMode}
              sealSvgPath={agent.sealSvgPath}
            />
            <div className="bf-profile-title-col">
              <div className="bf-profile-eyebrow">
                <span>{orderMeta.tier}</span>
                <span>·</span>
                <span>{seal?.callsign ?? "BF"}</span>
              </div>
              <h2 className="bf-profile-name">{agent.name}</h2>
              <div className="bf-profile-subtitle">
                <span>{roleMeta?.jobTitle ?? orderMeta.title}</span>
                <span className="bf-profile-status-pill" data-state={sealState}>
                  {agent.status.replaceAll("_", " ")}
                </span>
              </div>
            </div>
          </div>

          <div className="bf-profile-header-actions">
            <button
              type="button"
              className="bf-profile-icon-btn"
              onClick={onClose}
              aria-label="Close bot profile"
              title="Close (Esc)"
            >
              <X size={15} strokeWidth={1.7} />
            </button>
          </div>
        </header>

        <div className="bf-profile-body">
          <section className="bf-profile-section">
            <div className="bf-profile-section-head">
              <h3 className="bf-profile-section-title">Writ &amp; Identity</h3>
              <span className="bf-profile-subagent-meta">{seal?.seed ?? "seal/v1"}</span>
            </div>
            <p className="bf-profile-writ-summary">
              {agent.lastSummary?.trim() ||
                `${orderMeta.label} order operative assigned to ${roleMeta?.jobTitle ?? "project execution"}.`}
            </p>
            <dl className="bf-profile-kv-grid">
              <div className="bf-profile-kv">
                <dt>Scope / Depth</dt>
                <dd>
                  {agent.scope} · d{agent.depth ?? 0}
                </dd>
              </div>
              <div className="bf-profile-kv">
                <dt>Profile / Mission</dt>
                <dd>{agent.profileId ?? agent.missionId ?? "ad-hoc"}</dd>
              </div>
            </dl>
            <div className="bf-profile-toggle-row">
              <div>
                <div style={{ fontSize: "12.5px", fontWeight: 500 }}>Atelier Monogram</div>
                <div className="bf-profile-subagent-meta">
                  Swap octilinear sigil for 2-letter {seal?.callsign ?? "BF"} hallmark
                </div>
              </div>
              <button
                type="button"
                className="bf-profile-toggle-btn"
                aria-pressed={monogramMode}
                disabled={!onToggleMonogram}
                onClick={onToggleMonogram}
              >
                {monogramMode ? "MONOGRAM ON" : "SIGIL ON"}
              </button>
            </div>
          </section>

          <section className="bf-profile-section">
            <div className="bf-profile-section-head">
              <h3 className="bf-profile-section-title">Compute &amp; Sandbox</h3>
              <span className="bf-profile-subagent-meta">{sandboxTier}</span>
            </div>
            <dl className="bf-profile-kv-grid">
              <div className="bf-profile-kv">
                <dt>Provider</dt>
                <dd>{agent.provider}</dd>
              </div>
              <div className="bf-profile-kv">
                <dt>Model</dt>
                <dd>{agent.model}</dd>
              </div>
              <div className="bf-profile-kv">
                <dt>Runtime</dt>
                <dd>{agent.runtimeType}</dd>
              </div>
              <div className="bf-profile-kv">
                <dt>Worktree</dt>
                <dd>{agent.worktreeBranch ?? agent.worktreePath ?? "shared root"}</dd>
              </div>
              <div className="bf-profile-kv">
                <dt>Reasoning / Autonomy</dt>
                <dd>
                  {agent.reasoningEffort ?? "default"} / {agent.autonomyLevel ?? "medium"}
                </dd>
              </div>
              <div className="bf-profile-kv">
                <dt>Process / Session</dt>
                <dd>
                  {agent.pid ? `pid ${agent.pid}` : "parked"} ·{" "}
                  {agent.activeSessionId ? agent.activeSessionId.slice(0, 8) : "no session"}
                </dd>
              </div>
            </dl>
          </section>

          <section className="bf-profile-section">
            <div className="bf-profile-section-head">
              <h3 className="bf-profile-section-title">Active Skills &amp; Memory</h3>
              <span className="bf-profile-subagent-meta">
                {memoryFactsCount !== undefined ? `${memoryFactsCount} facts` : `${turns} turns`}
              </span>
            </div>
            <div className="bf-profile-chip-list">
              {activeSkills.map((skill) => (
                <span key={skill} className="bf-profile-chip">
                  {skill}
                </span>
              ))}
            </div>
          </section>

          <section className="bf-profile-section">
            <div className="bf-profile-section-head">
              <h3 className="bf-profile-section-title">Cost &amp; Activity Cadence</h3>
              <span className="bf-profile-subagent-meta bf-tabular">
                {costUsd !== undefined ? `$${costUsd.toFixed(4)} USD` : `${turns} turns logged`}
              </span>
            </div>
            <svg
              className="bf-profile-sparkline"
              viewBox="0 0 220 36"
              preserveAspectRatio="none"
              aria-hidden="true"
            >
              <line
                x1={0}
                y1={33}
                x2={220}
                y2={33}
                stroke="rgba(169,198,220,0.14)"
                strokeWidth={1}
              />
              <polyline
                fill="none"
                stroke="#6eddff"
                strokeWidth={1.6}
                points={sparkPoints}
              />
            </svg>
          </section>

          <section className="bf-profile-section">
            <div className="bf-profile-section-head">
              <h3 className="bf-profile-section-title">Subagents ({subagents.length})</h3>
              {parentAgent && (
                <span className="bf-profile-subagent-meta">Parent: {parentAgent.name}</span>
              )}
            </div>
            {subagents.length === 0 ? (
              <div className="bf-profile-subagent-meta">No child subagents attached.</div>
            ) : (
              <ul className="bf-profile-subagent-list">
                {subagents.map((child) => (
                  <li key={child.id} className="bf-profile-subagent-item">
                    <div className="bf-profile-subagent-left">
                      <BotSeal
                        order={resolveSealOrder(child)}
                        seed={child.name || child.id}
                        name={child.name}
                        state={mapAgentStatusToSealState(child.status)}
                        size={24}
                        monogramMode={monogramMode}
                        decorative
                      />
                      <span className="bf-profile-subagent-name">{child.name}</span>
                    </div>
                    <span className="bf-profile-subagent-meta">
                      {child.status.replaceAll("_", " ")} · {child.model}
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </section>

          <section className="bf-profile-section">
            <h3 className="bf-profile-section-title">Permissions Matrix</h3>
            <table className="bf-profile-perm-matrix">
              <thead>
                <tr>
                  <th>Capability</th>
                  <th>Policy</th>
                  <th>Boundary</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <td>File Mutations</td>
                  <td>{agent.subagentMode === "readonly" ? "Denied" : "Allowed"}</td>
                  <td>{agent.worktreePath ? "Worktree" : "Project"}</td>
                </tr>
                <tr>
                  <td>Shell / Verify</td>
                  <td>{agent.autonomyLevel === "spec" ? "Ask" : "Gate-checked"}</td>
                  <td>{sandboxTier}</td>
                </tr>
                <tr>
                  <td>Subagent Spawn</td>
                  <td>{agent.scope === "sidekick" ? "Blocked" : "Bounded"}</td>
                  <td>Depth {agent.depth ?? 0}</td>
                </tr>
              </tbody>
            </table>
          </section>

          {steerOpen && (
            <section className="bf-profile-section">
              <h3 className="bf-profile-section-title">Direct Steer</h3>
              <div className="bf-profile-steer-row">
                <input
                  type="text"
                  className="bf-profile-steer-input"
                  placeholder={`Steer ${agent.name}...`}
                  value={steerText}
                  onChange={(e) => setSteerText(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      void handleSteerSubmit();
                    }
                  }}
                />
                <button
                  type="button"
                  className="bf-profile-btn primary"
                  disabled={!steerText.trim() || !onSteer || busyAction === "steer"}
                  onClick={() => void handleSteerSubmit()}
                >
                  Send
                </button>
              </div>
            </section>
          )}
        </div>

        <footer className="bf-profile-footer">
          <div className="bf-profile-actions">
            {isPaused ? (
              <button
                type="button"
                className="bf-profile-btn primary"
                disabled={busyAction !== null}
                onClick={() => void runAction("resume", () => onResume(agent.id))}
              >
                {busyAction === "resume" ? "Resuming..." : "Resume"}
              </button>
            ) : (
              <button
                type="button"
                className="bf-profile-btn"
                disabled={busyAction !== null}
                onClick={() => void runAction("pause", () => onPause(agent.id))}
              >
                {busyAction === "pause" ? "Pausing..." : "Pause"}
              </button>
            )}

            <button
              type="button"
              className="bf-profile-btn"
              title={onSteer ? "Send steering instruction" : "Direct steer preview"}
              onClick={() => setSteerOpen((prev) => !prev)}
            >
              Steer
            </button>

            {confirmRetire ? (
              <button
                type="button"
                className="bf-profile-btn danger"
                disabled={busyAction !== null || isStopped}
                onClick={() =>
                  void runAction("stop", async () => {
                    await onStop(agent.id);
                    setConfirmRetire(false);
                  })
                }
              >
                {busyAction === "stop" ? "Retiring..." : "Confirm Retire"}
              </button>
            ) : (
              <button
                type="button"
                className="bf-profile-btn danger"
                disabled={busyAction !== null || isStopped}
                onClick={() => setConfirmRetire(true)}
              >
                Retire
              </button>
            )}
          </div>

          <button type="button" className="bf-profile-btn" onClick={onClose}>
            Close
          </button>
        </footer>
      </aside>
    </div>
  );
}
