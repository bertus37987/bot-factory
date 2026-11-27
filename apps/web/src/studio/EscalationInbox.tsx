import type {
  AgentRecord,
  DecisionOption,
  EscalationRecord,
  PermissionDecision,
  PermissionRequestRecord,
  ProjectRecord,
  QuietStatusProjection,
} from "@bot-factory/shared";
import {
  AlertTriangle,
  Bell,
  Check,
  Clock,
  Eye,
  EyeOff,
  GitMerge,
  RefreshCw,
  ShieldAlert,
  Sparkles,
  X,
} from "lucide-react";
import { type JSX, useEffect, useRef, useState } from "react";

const MERGE_RELEVANT_NOTICE_RE =
  /ready for review|ready to merge|verification (passed|complete|succeeded)|merge conflict|merging|checkpoint|rollback/i;

function isMergeRelevantNotice(message: string): boolean {
  return MERGE_RELEVANT_NOTICE_RE.test(message);
}

function formatReversibility(rev: DecisionOption["reversibility"]): string {
  if (rev === "reversible") return "Reversible: High";
  if (rev === "partial") return "Reversible: Med";
  return "Reversible: Low";
}

function toLegacyPermissionDecision(decision: string): PermissionDecision | null {
  const norm = decision.trim().toLowerCase();
  if (norm === "allow_once" || norm === "allow_session" || norm === "deny") {
    return norm;
  }
  return null;
}

export interface EscalationInboxProps {
  open: boolean;
  onClose: () => void;
  quietStatus: QuietStatusProjection;
  pendingPermissions: PermissionRequestRecord[];
  agents: AgentRecord[];
  projects: ProjectRecord[];
  onPermissionRespond: (permissionId: string, decision: PermissionDecision) => Promise<void>;
  onEscalationRespond?: (escalationId: string, decision: string) => Promise<void>;
  onEscalationSecondOpinion?: (escalationId: string) => Promise<void>;
  onResolveUnknown: (admissionId: string, expectedGeneration: number) => Promise<void>;
  onDismissNotice: (noticeId: string) => Promise<void>;
  onJumpToProjectMerge: (projectId: string) => void;
}

export function EscalationInbox({
  open,
  onClose,
  quietStatus,
  pendingPermissions,
  agents,
  projects,
  onPermissionRespond,
  onEscalationRespond,
  onEscalationSecondOpinion,
  onResolveUnknown,
  onDismissNotice,
  onJumpToProjectMerge,
}: EscalationInboxProps): JSX.Element | null {
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [busyId, setBusyId] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [revealedLeanById, setRevealedLeanById] = useState<Record<string, boolean>>({});
  const panelRef = useRef<HTMLDivElement | null>(null);

  const pendingEscalations: EscalationRecord[] = quietStatus.pendingEscalations ?? [];
  const escalationIds = new Set(pendingEscalations.map((e) => e.id));
  const legacyPermissions = pendingPermissions.filter((p) => !escalationIds.has(p.id));
  const hasCountdowns =
    legacyPermissions.length > 0 ||
    pendingEscalations.some((e) => typeof e.expiresAt === "number");

  useEffect(() => {
    if (!open || !hasCountdowns) return;
    setNowMs(Date.now());
    const id = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(id);
  }, [open, hasCountdowns]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onClose();
      }
    };
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest("[data-inbox-trigger='true']")) return;
      if (panelRef.current && !panelRef.current.contains(target)) {
        onClose();
      }
    };
    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("mousedown", onPointerDown);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("mousedown", onPointerDown);
    };
  }, [open, onClose]);

  if (!open) return null;

  const unknownAdmissions = quietStatus.unknownAdmissions ?? [];
  const notices = quietStatus.inboxNotices ?? [];
  const totalActions = pendingEscalations.length + legacyPermissions.length;
  const hasAny =
    pendingEscalations.length > 0 ||
    legacyPermissions.length > 0 ||
    unknownAdmissions.length > 0 ||
    notices.length > 0;

  const runAction = async (id: string, fn: () => Promise<void>) => {
    if (busyId) return;
    setBusyId(id);
    setErrorMsg(null);
    try {
      await fn();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyId(null);
    }
  };

  const respondToEscalation = async (esc: EscalationRecord, decision: string) => {
    if (onEscalationRespond) {
      await onEscalationRespond(esc.id, decision);
      return;
    }
    const legacy = esc.kind === "permission" ? toLegacyPermissionDecision(decision) : null;
    if (legacy) {
      await onPermissionRespond(esc.id, legacy);
      return;
    }
    throw new Error("Escalation response handler is not connected for this escalation type.");
  };

  return (
    <div
      ref={panelRef}
      className="escalation-inbox"
      role="dialog"
      aria-label="Escalation Inbox"
    >
      <div className="escalation-header">
        <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <Bell size={14} strokeWidth={1.7} />
          <span style={{ fontWeight: 600, fontSize: "var(--text-sm)" }}>Escalation Inbox</span>
          {totalActions > 0 && <span className="pill accent">{totalActions} action</span>}
        </div>
        <button
          type="button"
          className="btn xs ghost"
          onClick={onClose}
          aria-label="Close escalation inbox"
        >
          <X size={13} strokeWidth={1.7} />
        </button>
      </div>

      <div className="escalation-scroll">
        {errorMsg && (
          <div className="inline-error" role="alert">
            <span>{errorMsg}</span>
            <button type="button" className="btn xs ghost" onClick={() => setErrorMsg(null)}>
              <X size={11} />
            </button>
          </div>
        )}

        {!hasAny && (
          <div
            style={{
              padding: "20px 8px",
              textAlign: "center",
              color: "var(--ink-muted)",
              fontSize: "var(--text-xs)",
            }}
          >
            All clear — no pending decision gates, permission prompts, crash recoveries, or notices.
          </div>
        )}

        {pendingEscalations.length > 0 && (
          <div className="escalation-section">
            <div className="section-eyebrow">
              <span>Needs You: Decision gates</span>
              <span className="mono-tag">{pendingEscalations.length}</span>
            </div>
            {pendingEscalations.map((esc) => {
              const agent = esc.agentId ? agents.find((a) => a.id === esc.agentId) : undefined;
              const project = esc.projectId
                ? projects.find((p) => p.id === esc.projectId)
                : undefined;
              const remainingSec =
                typeof esc.expiresAt === "number"
                  ? Math.max(0, Math.ceil((esc.expiresAt - nowMs) / 1000))
                  : null;
              const isBusy = busyId === esc.id;
              const isRevealed = Boolean(revealedLeanById[esc.id]);
              const recOption = esc.report.recommendation
                ? esc.report.options.find((o) => o.id === esc.report.recommendation?.optionId)
                : undefined;
              const secondOpOption = esc.report.secondOpinion
                ? esc.report.options.find(
                    (o) => o.id === esc.report.secondOpinion?.preferredOptionId,
                  )
                : undefined;

              return (
                <div key={esc.id} className="escalation-card urgent" data-escalation-id={esc.id}>
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 8,
                    }}
                  >
                    <div
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: 6,
                        minWidth: 0,
                        flexWrap: "wrap",
                      }}
                    >
                      <ShieldAlert size={14} strokeWidth={1.7} color="var(--nous-vermilion, #ff8442)" />
                      <span style={{ fontWeight: 600, fontSize: "var(--text-xs)" }}>
                        {agent?.name ?? esc.kind.replaceAll("_", " ")}
                      </span>
                      <span className="mono-tag">{esc.riskTier}</span>
                      {project && <span className="mono-tag">{project.name}</span>}
                    </div>
                    {remainingSec !== null && (
                      <span className="escalation-countdown" title="Time remaining before park/expiry">
                        <Clock size={10} style={{ verticalAlign: "-1px", marginRight: 3 }} />
                        {remainingSec}s
                      </span>
                    )}
                  </div>

                  <div style={{ fontSize: "var(--text-xs)", fontWeight: 600, color: "var(--ink-primary)" }}>
                    {esc.title}
                  </div>
                  <div style={{ fontSize: "var(--text-2xs)", color: "var(--ink-secondary)", lineHeight: 1.4 }}>
                    {esc.summary}
                  </div>

                  {esc.report.evidence.length > 0 && (
                    <div className="escalation-cmd">
                      {esc.report.evidence.slice(0, 3).join(" · ")}
                      {esc.report.evidence.length > 3 ? ` (+${esc.report.evidence.length - 3})` : ""}
                    </div>
                  )}

                  {esc.report.options.length > 0 && (
                    <div style={{ display: "grid", gap: 5 }}>
                      {esc.report.options.map((opt, idx) => {
                        const letter = String.fromCharCode(65 + idx);
                        const steelman = esc.report.steelman[opt.id];
                        return (
                          <div
                            key={opt.id}
                            style={{
                              padding: "6px 8px",
                              borderRadius: 6,
                              border: "1px solid var(--border-hairline)",
                              background: "var(--bg-canvas)",
                              display: "grid",
                              gap: 3,
                            }}
                          >
                            <div
                              style={{
                                display: "flex",
                                alignItems: "center",
                                justifyContent: "space-between",
                                gap: 6,
                                fontSize: "var(--text-2xs)",
                              }}
                            >
                              <span style={{ fontWeight: 600, color: "var(--ink-primary)" }}>
                                Option {letter}: {opt.label}
                              </span>
                              <span style={{ color: "var(--ink-muted)", fontFamily: "var(--font-mono)" }}>
                                {formatReversibility(opt.reversibility)}
                              </span>
                            </div>
                            <div style={{ fontSize: "var(--text-2xs)", color: "var(--ink-secondary)" }}>
                              {opt.summary}
                            </div>
                            {steelman && (
                              <div
                                style={{
                                  fontSize: "10.5px",
                                  color: "var(--nous-amber, #ffcd42)",
                                  borderLeft: "2px solid rgba(255, 205, 66, 0.65)",
                                  paddingLeft: 6,
                                }}
                              >
                                Counter-case: {steelman}
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}

                  <div className="escalation-actions" style={{ justifyContent: "space-between" }}>
                    <button
                      type="button"
                      className="btn xs ghost"
                      onClick={() =>
                        setRevealedLeanById((prev) => ({
                          ...prev,
                          [esc.id]: !prev[esc.id],
                        }))
                      }
                    >
                      {isRevealed ? <EyeOff size={11} /> : <Eye size={11} />}
                      <span>{isRevealed ? "Hide model lean" : "Reveal model lean"}</span>
                    </button>

                    <button
                      type="button"
                      className="btn xs ghost"
                      disabled={isBusy || !onEscalationSecondOpinion}
                      title={
                        onEscalationSecondOpinion
                          ? "Request blind cross-family 2nd opinion"
                          : "Second opinion handler unavailable"
                      }
                      onClick={() => {
                        if (!onEscalationSecondOpinion) return;
                        void runAction(esc.id, () => onEscalationSecondOpinion(esc.id));
                      }}
                    >
                      <Sparkles size={11} />
                      <span>2nd Opinion</span>
                    </button>
                  </div>

                  {isRevealed && (
                    <div
                      style={{
                        padding: "6px 8px",
                        borderRadius: 6,
                        border: "1px solid var(--border-hairline)",
                        background: "var(--bg-canvas)",
                        fontSize: "var(--text-2xs)",
                        color: "var(--ink-secondary)",
                      }}
                    >
                      {esc.report.recommendation ? (
                        <>
                          <strong>
                            Model lean: {recOption?.label ?? esc.report.recommendation.optionId} (
                            {Math.round(esc.report.recommendation.confidence * 100)}%)
                          </strong>
                          <div>{esc.report.recommendation.rationale}</div>
                        </>
                      ) : (
                        "Model lean withheld by server anti-anchoring redaction. Request a blind 2nd Opinion for cross-family critique."
                      )}
                    </div>
                  )}

                  {esc.report.secondOpinion && (
                    <div
                      style={{
                        padding: "6px 8px",
                        borderRadius: 6,
                        border: "1px solid rgba(110, 221, 255, 0.35)",
                        background: "var(--bg-canvas)",
                        fontSize: "var(--text-2xs)",
                        color: "var(--ink-secondary)",
                      }}
                    >
                      <strong>
                        2nd Opinion ({esc.report.secondOpinion.provider}/
                        {esc.report.secondOpinion.model}):{" "}
                        {secondOpOption?.label ?? esc.report.secondOpinion.preferredOptionId}
                      </strong>
                      <div>{esc.report.secondOpinion.critique}</div>
                    </div>
                  )}

                  <div className="escalation-actions">
                    {esc.kind === "merge_approval" ? (
                      <>
                        <button
                          type="button"
                          className="btn xs"
                          disabled={isBusy}
                          onClick={() =>
                            void runAction(esc.id, () => respondToEscalation(esc, "reject_merge"))
                          }
                        >
                          <span>REQUEST FIX</span>
                        </button>
                        <button
                          type="button"
                          className="btn xs accent"
                          disabled={isBusy}
                          onClick={() =>
                            void runAction(esc.id, () => respondToEscalation(esc, "approve_merge"))
                          }
                        >
                          <Check size={11} strokeWidth={1.8} />
                          <span>APPROVE &amp; MERGE</span>
                        </button>
                        {esc.projectId && (
                          <button
                            type="button"
                            className="btn xs ghost"
                            onClick={() => {
                              if (!esc.projectId) return;
                              onJumpToProjectMerge(esc.projectId);
                              onClose();
                            }}
                          >
                            <GitMerge size={11} strokeWidth={1.6} />
                            <span>Merge Queue</span>
                          </button>
                        )}
                      </>
                    ) : esc.report.options.length > 0 ? (
                      esc.report.options.map((opt, idx) => (
                        <button
                          key={opt.id}
                          type="button"
                          className={`btn xs ${idx === 0 ? "accent" : opt.id === "deny" ? "danger" : ""}`}
                          disabled={isBusy}
                          onClick={() =>
                            void runAction(esc.id, () => respondToEscalation(esc, opt.id))
                          }
                        >
                          <span>{opt.label}</span>
                        </button>
                      ))
                    ) : (
                      <>
                        <button
                          type="button"
                          className="btn xs accent"
                          disabled={isBusy}
                          onClick={() =>
                            void runAction(esc.id, () => respondToEscalation(esc, "allow_once"))
                          }
                        >
                          <span>Allow Once</span>
                        </button>
                        <button
                          type="button"
                          className="btn xs danger"
                          disabled={isBusy}
                          onClick={() =>
                            void runAction(esc.id, () => respondToEscalation(esc, "deny"))
                          }
                        >
                          <span>Deny</span>
                        </button>
                      </>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {legacyPermissions.length > 0 && (
          <div className="escalation-section">
            <div className="section-eyebrow">
              <span>Needs a decision: Permission requests</span>
              <span className="mono-tag">{legacyPermissions.length}</span>
            </div>
            {legacyPermissions.map((perm) => {
              const agent = agents.find((a) => a.id === perm.agentId);
              const project = projects.find((p) => p.id === (perm.projectId ?? agent?.projectId));
              const remainingSec = Math.max(0, Math.ceil((perm.expiresAt - nowMs) / 1000));
              const isBusy = busyId === perm.id;
              return (
                <div key={perm.id} className="escalation-card urgent">
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 8,
                    }}
                  >
                    <div style={{ display: "flex", alignItems: "center", gap: 6, minWidth: 0 }}>
                      <ShieldAlert size={14} strokeWidth={1.7} color="var(--accent-orange-ink)" />
                      <span style={{ fontWeight: 600, fontSize: "var(--text-xs)" }}>
                        {perm.agentName ?? agent?.name ?? perm.agentId}
                      </span>
                      {project && <span className="mono-tag">{project.name}</span>}
                    </div>
                    <span className="escalation-countdown" title="Time remaining before timeout">
                      <Clock size={10} style={{ verticalAlign: "-1px", marginRight: 3 }} />
                      {remainingSec}s
                    </span>
                  </div>

                  <div style={{ fontSize: "var(--text-xs)", fontWeight: 500, color: "var(--ink-primary)" }}>
                    {perm.title}
                  </div>
                  {perm.reason && (
                    <div style={{ fontSize: "var(--text-2xs)", color: "var(--ink-secondary)" }}>
                      {perm.reason}
                    </div>
                  )}
                  <div className="escalation-cmd">{perm.commandOrPath}</div>

                  <div className="escalation-actions">
                    <button
                      type="button"
                      className="btn xs accent"
                      disabled={isBusy}
                      onClick={() =>
                        void runAction(perm.id, () => onPermissionRespond(perm.id, "allow_once"))
                      }
                    >
                      <Check size={11} strokeWidth={1.8} />
                      <span>Allow Once</span>
                    </button>
                    <button
                      type="button"
                      className="btn xs"
                      disabled={isBusy}
                      onClick={() =>
                        void runAction(perm.id, () => onPermissionRespond(perm.id, "allow_session"))
                      }
                    >
                      <span>Allow Session</span>
                    </button>
                    <button
                      type="button"
                      className="btn xs danger"
                      disabled={isBusy}
                      onClick={() =>
                        void runAction(perm.id, () => onPermissionRespond(perm.id, "deny"))
                      }
                    >
                      <span>Deny</span>
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {unknownAdmissions.length > 0 && (
          <div className="escalation-section">
            <div className="section-eyebrow">
              <span>Needs a decision: Interrupted sessions</span>
              <span className="mono-tag">{unknownAdmissions.length}</span>
            </div>
            {unknownAdmissions.map((adm) => {
              const agent = agents.find((a) => a.id === adm.agentId);
              const isBusy = busyId === adm.id;
              return (
                <div key={adm.id} className="escalation-card">
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 8,
                    }}
                  >
                    <span
                      style={{
                        display: "inline-flex",
                        alignItems: "center",
                        gap: 6,
                        fontWeight: 600,
                        fontSize: "var(--text-xs)",
                      }}
                    >
                      <AlertTriangle
                        size={13}
                        strokeWidth={1.7}
                        color="var(--status-warning-ink)"
                      />
                      <span>{agent?.name ?? adm.agentId}</span>
                    </span>
                    <span className="mono-tag">gen #{adm.executionGeneration}</span>
                  </div>
                  <div style={{ fontSize: "var(--text-2xs)", color: "var(--ink-secondary)" }}>
                    Session <code className="md-inline-code">{adm.sessionId}</code> had an in-flight
                    turn when the daemon restarted. Confirm recovery to reset agent state safely.
                  </div>
                  <div className="escalation-actions">
                    <button
                      type="button"
                      className="btn xs primary"
                      disabled={isBusy}
                      onClick={() =>
                        void runAction(adm.id, () =>
                          onResolveUnknown(adm.id, adm.executionGeneration),
                        )
                      }
                    >
                      <RefreshCw size={11} strokeWidth={1.7} />
                      <span>{isBusy ? "Resolving…" : "Resolve & Resume"}</span>
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {notices.length > 0 && (
          <div className="escalation-section">
            <div className="section-eyebrow">
              <span>Activity &amp; Notices</span>
              <span className="mono-tag">{notices.length}</span>
            </div>
            {notices.map((notice) => {
              const projectId = notice.projectId;
              const project = projectId ? projects.find((p) => p.id === projectId) : null;
              const isBusy = busyId === notice.id;
              return (
                <div key={notice.id} className="escalation-card">
                  <div
                    style={{
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 8,
                    }}
                  >
                    <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                      <span
                        className={`pill ${
                          notice.level === "action"
                            ? "danger"
                            : notice.level === "warn"
                              ? "warning"
                              : "active"
                        }`}
                      >
                        {notice.level}
                      </span>
                      {project && <span className="mono-tag">{project.name}</span>}
                    </div>
                    <button
                      type="button"
                      className="btn xs ghost"
                      disabled={isBusy}
                      aria-label="Dismiss notice"
                      onClick={() => void runAction(notice.id, () => onDismissNotice(notice.id))}
                    >
                      <X size={11} strokeWidth={1.7} />
                    </button>
                  </div>
                  <div style={{ fontSize: "var(--text-xs)", color: "var(--ink-primary)", lineHeight: 1.45 }}>
                    {notice.message}
                  </div>
                  {projectId && isMergeRelevantNotice(notice.message) && (
                    <div className="escalation-actions">
                      <button
                        type="button"
                        className="btn xs"
                        onClick={() => {
                          if (!projectId) return;
                          onJumpToProjectMerge(projectId);
                          onClose();
                        }}
                      >
                        <GitMerge size={11} strokeWidth={1.6} />
                        <span>Open Checkpoints &amp; Merge</span>
                      </button>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>
    </div>
  );
}
