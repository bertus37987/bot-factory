import type {
  AgentRecord,
  DecisionOption,
  EscalationRecord,
  ProjectRecord,
  QuietStatusProjection,
  TaskRecord,
} from "@bot-factory/shared";
import {
  AlertTriangle,
  ArrowLeft,
  Check,
  Clock,
  GitMerge,
  Lock,
  RefreshCw,
  ShieldAlert,
  Sparkles,
  Wrench,
} from "lucide-react";
import { type FormEvent, type JSX, useCallback, useEffect, useMemo, useState } from "react";

interface SnapshotResponse {
  status: QuietStatusProjection;
  projects: ProjectRecord[];
  agents: AgentRecord[];
  tasks?: TaskRecord[];
}

type ConnectionState = "live" | "syncing" | "offline" | "locked";

function formatReversibility(rev: DecisionOption["reversibility"]): string {
  if (rev === "reversible") return "REV: HIGH";
  if (rev === "partial") return "REV: MED";
  return "REV: LOW";
}

function makeCommandId(): string {
  return `cmd_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
}

export function MobileReviewApp(): JSX.Element {
  const [snapshot, setSnapshot] = useState<SnapshotResponse | null>(null);
  const [connState, setConnState] = useState<ConnectionState>("syncing");
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [bannerMsg, setBannerMsg] = useState<string | null>(null);
  const [unlockToken, setUnlockToken] = useState("");
  const [unlockBusy, setUnlockBusy] = useState(false);
  const [fixNotesByTask, setFixNotesByTask] = useState<Record<string, string>>({});
  const [openFixInputTaskId, setOpenFixInputTaskId] = useState<string | null>(null);
  const [lastSyncedAt, setLastSyncedAt] = useState<number | null>(null);

  const focusedEscalationId = useMemo(() => {
    try {
      return new URLSearchParams(window.location.search).get("escalation");
    } catch {
      return null;
    }
  }, []);

  useEffect(() => {
    try {
      const stored = localStorage.getItem("bf_theme");
      document.documentElement.dataset.theme = stored === "light" ? "light" : "vanta";
    } catch {
      document.documentElement.dataset.theme = "vanta";
    }
    document.title = "Bot-Factory // Mobile Review";
    if (!document.querySelector('link[rel="manifest"]')) {
      const link = document.createElement("link");
      link.rel = "manifest";
      link.href = "/manifest.webmanifest";
      document.head.appendChild(link);
    }
  }, []);

  const fetchSnapshot = useCallback(async () => {
    setConnState((prev) => (prev === "locked" ? "locked" : "syncing"));
    try {
      const res = await fetch("/api/snapshot", { cache: "no-store" });
      if (res.status === 401) {
        setConnState("locked");
        return;
      }
      if (!res.ok) {
        throw new Error(`Snapshot request failed (${res.status})`);
      }
      const data = (await res.json()) as SnapshotResponse;
      setSnapshot(data);
      setConnState("live");
      setLastSyncedAt(Date.now());
      setErrorMsg(null);
    } catch (err) {
      setConnState("offline");
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  }, []);

  useEffect(() => {
    void fetchSnapshot();
  }, [fetchSnapshot]);

  const sendRpcCommand = useCallback(
    async (payload: Record<string, unknown>) => {
      const res = await fetch("/api/command", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          commandId: makeCommandId(),
          ...payload,
        }),
      });
      if (res.status === 401) {
        setConnState("locked");
        throw new Error("Authentication required. Enter your daemon session token.");
      }
      const data = (await res.json().catch(() => ({}))) as { ok?: boolean; error?: string; result?: unknown };
      if (!res.ok || data.ok === false) {
        throw new Error(data.error || `Command failed (${res.status})`);
      }
      return data.result;
    },
    [],
  );

  const runAction = useCallback(
    async (key: string, successText: string, fn: () => Promise<void>) => {
      if (busyKey) return;
      setBusyKey(key);
      setErrorMsg(null);
      setBannerMsg(null);
      try {
        await fn();
        setBannerMsg(successText);
        await fetchSnapshot();
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : String(err));
      } finally {
        setBusyKey(null);
      }
    },
    [busyKey, fetchSnapshot],
  );

  const handleUnlock = async (e: FormEvent) => {
    e.preventDefault();
    const token = unlockToken.trim();
    if (!token || unlockBusy) return;
    setUnlockBusy(true);
    setErrorMsg(null);
    try {
      const res = await fetch("/api/auth/session", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ token }),
      });
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(body.error === "unauthorized" ? "Invalid daemon token" : `Unlock failed (${res.status})`);
      }
      setUnlockToken("");
      setConnState("syncing");
      await fetchSnapshot();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setUnlockBusy(false);
    }
  };

  const pendingEscalations: EscalationRecord[] = useMemo(() => {
    const list = snapshot?.status.pendingEscalations ?? [];
    if (!focusedEscalationId) return list;
    return [...list].sort((a, b) => (a.id === focusedEscalationId ? -1 : b.id === focusedEscalationId ? 1 : 0));
  }, [snapshot, focusedEscalationId]);

  const reviewTasks: TaskRecord[] = useMemo(() => {
    const tasks = snapshot?.tasks ?? [];
    return tasks.filter((t) => t.status === "verified" || t.status === "in_review");
  }, [snapshot]);

  const projectById = useMemo(() => {
    const map = new Map<string, ProjectRecord>();
    for (const p of snapshot?.projects ?? []) map.set(p.id, p);
    return map;
  }, [snapshot]);

  const agentById = useMemo(() => {
    const map = new Map<string, AgentRecord>();
    for (const a of snapshot?.agents ?? []) map.set(a.id, a);
    return map;
  }, [snapshot]);

  const connLabel =
    connState === "live"
      ? "LIVE"
      : connState === "syncing"
        ? "SYNC"
        : connState === "locked"
          ? "LOCKED"
          : "OFFLINE";

  return (
    <div className="m-review-shell" data-testid="mobile-review-app">
      <header className="m-topbar">
        <div className="m-topbar-inner">
          <div className="m-brand">
            <div className="m-brand-title">{"BOT-FACTORY // REMOTE"}</div>
            <div className="m-brand-sub">
              NEEDS YOU · MOBILE REVIEW{lastSyncedAt ? ` · ${new Date(lastSyncedAt).toLocaleTimeString()}` : ""}
            </div>
          </div>

          <div className="m-topbar-actions">
            <span className={`m-conn-badge is-${connState}`} data-testid="mobile-conn-badge">
              <span className="m-conn-dot" aria-hidden="true" />
              <span>{connLabel}</span>
            </span>

            <button
              type="button"
              className="m-icon-btn"
              onClick={() => void fetchSnapshot()}
              disabled={connState === "syncing" || busyKey !== null}
              aria-label="Refresh snapshot"
              title="Refresh snapshot"
            >
              <RefreshCw size={13} className={connState === "syncing" ? "m-spin" : undefined} />
            </button>

            <a href="/" className="m-icon-btn" title="Open Desktop Studio">
              <ArrowLeft size={12} />
              <span>Studio</span>
            </a>
          </div>
        </div>
      </header>

      <main className="m-container">
        {connState === "locked" && (
          <section className="m-card is-urgent" aria-label="Unlock Mobile Review">
            <div className="m-card-meta">
              <span className="m-tag is-amber">AUTH REQUIRED</span>
            </div>
            <h1 className="m-card-title">Unlock Remote Supervision</h1>
            <p className="m-card-summary">
              Enter your Bot-Factory daemon session token, or connect through Tailscale Serve proxy mode.
            </p>
            <form onSubmit={(e) => void handleUnlock(e)} style={{ display: "grid", gap: 8 }}>
              <input
                type="password"
                className="m-input"
                placeholder="bf_..."
                value={unlockToken}
                onChange={(e) => setUnlockToken(e.target.value)}
              />
              <button type="submit" className="m-btn is-primary" disabled={unlockBusy || !unlockToken.trim()}>
                <Lock size={13} />
                <span>{unlockBusy ? "Unlocking..." : "Unlock Mobile Review"}</span>
              </button>
            </form>
          </section>
        )}

        {errorMsg && (
          <div className="m-banner is-error" role="alert">
            <span>{errorMsg}</span>
          </div>
        )}

        {bannerMsg && (
          <div className="m-banner is-success" role="status">
            <span>{bannerMsg}</span>
          </div>
        )}

        <section className="m-telemetry-grid" aria-label="Queue Summary">
          <div className="m-telemetry-cell">
            <span className="m-telemetry-label">Needs You</span>
            <span className={`m-telemetry-val ${pendingEscalations.length > 0 ? "is-urgent" : ""}`}>
              {pendingEscalations.length}
            </span>
          </div>
          <div className="m-telemetry-cell">
            <span className="m-telemetry-label">Ready Merge</span>
            <span className={`m-telemetry-val ${reviewTasks.length > 0 ? "is-mint" : ""}`}>
              {reviewTasks.length}
            </span>
          </div>
          <div className="m-telemetry-cell">
            <span className="m-telemetry-label">Active Bots</span>
            <span className="m-telemetry-val is-active">{snapshot?.status.runningBots ?? 0}</span>
          </div>
        </section>

        {/* Section 1: NEEDS YOU Queue */}
        <section className="m-section" aria-label="NEEDS YOU Queue">
          <div className="m-section-head">
            <div className="m-section-title">
              <ShieldAlert size={14} className="m-icon-warning" />
              <span>Needs You Queue</span>
            </div>
            <span className={`m-count-tag ${pendingEscalations.length > 0 ? "is-urgent" : ""}`}>
              {pendingEscalations.length}
            </span>
          </div>

          {pendingEscalations.length === 0 ? (
            <div className="m-empty-card" data-testid="mobile-needs-you-empty">
              <strong className="m-empty-title">Queue Clear</strong>
              <span>No pending Needs You escalations or decision gates require your input.</span>
            </div>
          ) : (
            pendingEscalations.map((esc) => {
              const project = esc.projectId ? projectById.get(esc.projectId) : undefined;
              const agent = esc.agentId ? agentById.get(esc.agentId) : undefined;
              const isBusy = busyKey?.startsWith(`esc:${esc.id}`) ?? false;
              const isHighlighted = focusedEscalationId === esc.id;
              const riskClass =
                esc.riskTier === "critical" || esc.riskTier === "high"
                  ? "is-danger"
                  : esc.riskTier === "medium"
                    ? "is-amber"
                    : "is-neutral";
              const remainingSec =
                typeof esc.expiresAt === "number"
                  ? Math.max(0, Math.ceil((esc.expiresAt - Date.now()) / 1000))
                  : null;
              const secondOpinionPref = esc.report.secondOpinion
                ? esc.report.options.find((o) => o.id === esc.report.secondOpinion?.preferredOptionId)
                : undefined;

              return (
                <article
                  key={esc.id}
                  className={`m-card is-urgent ${isHighlighted ? "is-highlighted" : ""}`.trim()}
                  data-escalation-id={esc.id}
                >
                  <div className="m-card-meta">
                    <div className="m-tag-row">
                      <span className={`m-tag ${riskClass}`}>{esc.riskTier}</span>
                      <span className="m-tag">{esc.kind.replaceAll("_", " ")}</span>
                      {project && <span className="m-tag is-neutral">{project.name}</span>}
                      {agent && <span className="m-tag">{agent.name}</span>}
                    </div>
                    {remainingSec !== null && (
                      <span className="m-tag is-amber">
                        <Clock size={10} style={{ verticalAlign: "-1px", marginRight: 3 }} />
                        {remainingSec}s
                      </span>
                    )}
                  </div>

                  <h2 className="m-card-title">{esc.title}</h2>
                  <p className="m-card-summary">{esc.summary}</p>

                  {esc.report.evidence.length > 0 && (
                    <div className="m-evidence-box">
                      {esc.report.evidence.slice(0, 4).map((ev, idx) => (
                        <div key={`${esc.id}-ev-${idx}`}>• {ev}</div>
                      ))}
                    </div>
                  )}

                  {esc.report.options.length > 0 && (
                    <div className="m-options-list">
                      {esc.report.options.map((opt, idx) => {
                        const letter = String.fromCharCode(65 + idx);
                        const steelman = esc.report.steelman[opt.id];
                        return (
                          <div key={opt.id} className="m-option-card">
                            <div className="m-option-head">
                              <span className="m-option-name">
                                Option {letter}: {opt.label}
                              </span>
                              <span className="m-option-rev">{formatReversibility(opt.reversibility)}</span>
                            </div>
                            <div className="m-option-desc">{opt.summary}</div>
                            {steelman && <div className="m-steelman">Steelman: {steelman}</div>}
                          </div>
                        );
                      })}
                    </div>
                  )}

                  {esc.report.secondOpinion && (
                    <div className="m-second-opinion">
                      <div className="m-second-opinion-head">
                        2nd Opinion · {esc.report.secondOpinion.provider}/{esc.report.secondOpinion.model}
                      </div>
                      <div>
                        <strong>
                          Prefers: {secondOpinionPref?.label ?? esc.report.secondOpinion.preferredOptionId}
                        </strong>
                      </div>
                      <div>{esc.report.secondOpinion.critique}</div>
                    </div>
                  )}

                  <div className="m-utility-row">
                    <button
                      type="button"
                      className="m-btn is-ghost"
                      disabled={busyKey !== null}
                      onClick={() =>
                        void runAction(`esc:${esc.id}:second_opinion`, "Requested blind 2nd opinion.", async () => {
                          await sendRpcCommand({
                            type: "escalation.second_opinion",
                            escalationId: esc.id,
                          });
                        })
                      }
                    >
                      <Sparkles size={12} />
                      <span>{isBusy ? "Working..." : "Request 2nd Opinion"}</span>
                    </button>
                  </div>

                  {esc.kind === "merge_approval" ? (
                    <div className="m-ship-pair">
                      <button
                        type="button"
                        className="m-ship-pair-fix"
                        disabled={busyKey !== null}
                        onClick={() =>
                          void runAction(`esc:${esc.id}:reject_merge`, `Requested fix for ${esc.title}.`, async () => {
                            await sendRpcCommand({
                              type: "escalation.respond",
                              escalationId: esc.id,
                              decision: "reject_merge",
                              channel: "mobile_pwa",
                            });
                          })
                        }
                      >
                        <Wrench size={12} />
                        <span>REQUEST FIX</span>
                      </button>
                      <button
                        type="button"
                        className="m-ship-pair-merge"
                        disabled={busyKey !== null}
                        onClick={() =>
                          void runAction(`esc:${esc.id}:approve_merge`, `Approved & merged ${esc.title}.`, async () => {
                            await sendRpcCommand({
                              type: "escalation.respond",
                              escalationId: esc.id,
                              decision: "approve_merge",
                              channel: "mobile_pwa",
                            });
                          })
                        }
                      >
                        <GitMerge size={12} />
                        <span>APPROVE &amp; MERGE</span>
                      </button>
                    </div>
                  ) : esc.report.options.length > 0 ? (
                    <div className="m-decisions-grid">
                      {esc.report.options.map((opt, idx) => (
                        <button
                          key={opt.id}
                          type="button"
                          className={`m-btn ${
                            opt.id === "deny" ? "is-danger" : idx === 0 ? "is-primary" : ""
                          }`.trim()}
                          disabled={busyKey !== null}
                          onClick={() =>
                            void runAction(`esc:${esc.id}:${opt.id}`, `Submitted decision: ${opt.label}.`, async () => {
                              await sendRpcCommand({
                                type: "escalation.respond",
                                escalationId: esc.id,
                                decision: opt.id,
                                channel: "mobile_pwa",
                              });
                            })
                          }
                        >
                          {idx === 0 && <Check size={12} />}
                          <span>{opt.label}</span>
                        </button>
                      ))}
                    </div>
                  ) : (
                    <div className="m-decisions-grid">
                      <button
                        type="button"
                        className="m-btn is-primary"
                        disabled={busyKey !== null}
                        onClick={() =>
                          void runAction(`esc:${esc.id}:allow_once`, "Approved once.", async () => {
                            await sendRpcCommand({
                              type: "escalation.respond",
                              escalationId: esc.id,
                              decision: "allow_once",
                              channel: "mobile_pwa",
                            });
                          })
                        }
                      >
                        <Check size={12} />
                        <span>Allow Once</span>
                      </button>
                      <button
                        type="button"
                        className="m-btn is-danger"
                        disabled={busyKey !== null}
                        onClick={() =>
                          void runAction(`esc:${esc.id}:deny`, "Denied request.", async () => {
                            await sendRpcCommand({
                              type: "escalation.respond",
                              escalationId: esc.id,
                              decision: "deny",
                              channel: "mobile_pwa",
                            });
                          })
                        }
                      >
                        <AlertTriangle size={12} />
                        <span>Deny</span>
                      </button>
                    </div>
                  )}
                </article>
              );
            })
          )}
        </section>

        {/* Section 2: Verified Ready to Merge */}
        <section className="m-section" aria-label="Verified Ready to Merge">
          <div className="m-section-head">
            <div className="m-section-title">
              <GitMerge size={14} className="m-icon-success" />
              <span>Verified Ready to Merge</span>
            </div>
            <span className={`m-count-tag ${reviewTasks.length > 0 ? "is-mint" : ""}`}>
              {reviewTasks.length}
            </span>
          </div>

          {reviewTasks.length === 0 ? (
            <div className="m-empty-card" data-testid="mobile-merge-empty">
              <strong className="m-empty-title">No Pending Merges</strong>
              <span>Verified and in-review worktree deliverables will appear here for sign-off.</span>
            </div>
          ) : (
            reviewTasks.map((task) => {
              const project = projectById.get(task.projectId);
              const agent = task.assignedAgentId ? agentById.get(task.assignedAgentId) : undefined;
              const isVerified = task.status === "verified";
              const linkedMergeEsc = pendingEscalations.find(
                (e) => e.kind === "merge_approval" && e.taskId === task.id,
              );
              const fixOpen = openFixInputTaskId === task.id;
              const fixNote = fixNotesByTask[task.id] ?? "";

              return (
                <article
                  key={task.id}
                  className={`m-card ${isVerified ? "is-verified" : "is-review"}`}
                  data-task-id={task.id}
                >
                  <div className="m-card-meta">
                    <div className="m-tag-row">
                      <span className={`m-tag ${isVerified ? "is-mint" : "is-amber"}`}>
                        {isVerified ? "VERIFIED" : "IN REVIEW"}
                      </span>
                      {project && <span className="m-tag is-neutral">{project.name}</span>}
                      {agent && <span className="m-tag">{agent.name}</span>}
                    </div>
                    {task.worktreeBranch && <span className="m-tag">{task.worktreeBranch}</span>}
                  </div>

                  <h2 className="m-card-title">{task.title}</h2>
                  {task.specMd && (
                    <p className="m-card-summary">
                      {task.specMd.length > 180 ? `${task.specMd.slice(0, 179)}…` : task.specMd}
                    </p>
                  )}

                  {fixOpen && (
                    <input
                      type="text"
                      className="m-input"
                      placeholder="Optional fix instructions for Project Manager..."
                      value={fixNote}
                      onChange={(e) =>
                        setFixNotesByTask((prev) => ({
                          ...prev,
                          [task.id]: e.target.value,
                        }))
                      }
                    />
                  )}

                  <div className="m-utility-row">
                    <button
                      type="button"
                      className="m-btn is-ghost"
                      onClick={() => setOpenFixInputTaskId((prev) => (prev === task.id ? null : task.id))}
                    >
                      <span>{fixOpen ? "Hide Fix Note" : "Add Fix Note"}</span>
                    </button>
                  </div>

                  <div className="m-ship-pair">
                    <button
                      type="button"
                      className="m-ship-pair-fix"
                      disabled={busyKey !== null}
                      onClick={() =>
                        void runAction(`task:${task.id}:fix`, `Sent fix request for "${task.title}".`, async () => {
                          const detail = fixNote.trim();
                          if (linkedMergeEsc) {
                            await sendRpcCommand({
                              type: "escalation.respond",
                              escalationId: linkedMergeEsc.id,
                              decision: "reject_merge",
                              channel: "mobile_pwa",
                            });
                          }
                          await sendRpcCommand({
                            type: "steer.submit",
                            projectId: task.projectId,
                            message: detail
                              ? `Request fix on task "${task.title}" (${task.id}): ${detail}`
                              : `Request fix on task "${task.title}" (${task.id}) from mobile review.`,
                          });
                          setOpenFixInputTaskId(null);
                        })
                      }
                    >
                      <Wrench size={12} />
                      <span>REQUEST FIX</span>
                    </button>

                    <button
                      type="button"
                      className="m-ship-pair-merge"
                      disabled={busyKey !== null}
                      onClick={() =>
                        void runAction(
                          `task:${task.id}:merge`,
                          isVerified
                            ? `Queued squash merge for "${task.title}".`
                            : linkedMergeEsc
                              ? `Approved merge escalation for "${task.title}".`
                              : `Queued verification for "${task.title}".`,
                          async () => {
                            if (isVerified) {
                              await sendRpcCommand({
                                type: "task.merge",
                                projectId: task.projectId,
                                taskId: task.id,
                                strategy: "squash",
                              });
                            } else if (linkedMergeEsc) {
                              await sendRpcCommand({
                                type: "escalation.respond",
                                escalationId: linkedMergeEsc.id,
                                decision: "approve_merge",
                                channel: "mobile_pwa",
                              });
                            } else {
                              await sendRpcCommand({
                                type: "task.verify",
                                projectId: task.projectId,
                                taskId: task.id,
                              });
                            }
                          },
                        )
                      }
                    >
                      <GitMerge size={12} />
                      <span>APPROVE &amp; MERGE</span>
                    </button>
                  </div>
                </article>
              );
            })
          )}
        </section>

        <footer className="m-footer">
          <a href="/" className="m-studio-link">
            <ArrowLeft size={13} />
            <span>Back to Desktop Studio</span>
          </a>
          <span className="m-brand-sub">PWA /m · MONOCHROME</span>
        </footer>
      </main>
    </div>
  );
}
