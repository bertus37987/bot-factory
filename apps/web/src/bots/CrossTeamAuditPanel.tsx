import type { CrossTeamAuditRecord, CrossTeamAuditStatus, EngagementRole, ProjectEngagementRecord, ProjectRecord } from "@bot-factory/shared";
import { CheckCircle2, Clock, EyeOff, Play, ShieldAlert, X } from "lucide-react";
import { useEffect, useMemo, useState, type FormEvent, type JSX } from "react";
import type { RpcCommandInput } from "../client/useBotFactory";

const ENGAGEMENT_ROLE_LABEL: Partial<Record<EngagementRole, string>> = {
  primary: "Primär",
  reviewer: "Prüfung",
  parallel: "Parallel",
};

const AUDIT_STATUS_LABEL: Partial<Record<CrossTeamAuditStatus, string>> = {
  queued: "Wartet",
  running: "Läuft",
  passed: "Bestanden",
  changes_requested: "Änderungen angefordert",
};

export interface CrossTeamAuditPanelProps {
  project: ProjectRecord;
  engagements: ProjectEngagementRecord[];
  audits: CrossTeamAuditRecord[];
  onSendCommand: <T = unknown>(cmd: RpcCommandInput) => Promise<T>;
  onNotifyError?: (msg: string) => void;
  onClose?: () => void;
}

export function CrossTeamAuditPanel({
  project,
  engagements,
  audits,
  onSendCommand,
  onNotifyError,
  onClose,
}: CrossTeamAuditPanelProps): JSX.Element {
  const activeEngagements = useMemo(
    () => engagements.filter((e) => e.status === "active"),
    [engagements],
  );

  const [builderId, setBuilderId] = useState("");
  const [reviewerId, setReviewerId] = useState("");
  const [scopeSummary, setScopeSummary] = useState("");
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    const primary = activeEngagements.find((e) => e.role === "primary") ?? activeEngagements[0];
    if (!builderId || !activeEngagements.some((e) => e.id === builderId)) {
      setBuilderId(primary?.id ?? "");
    }
    const distinctReviewer = activeEngagements.find(
      (e) => e.id !== (primary?.id ?? builderId) && e.role === "reviewer",
    );
    if (reviewerId && !activeEngagements.some((e) => e.id === reviewerId && e.id !== builderId)) {
      setReviewerId(distinctReviewer?.id ?? "");
    } else if (!reviewerId && distinctReviewer) {
      setReviewerId(distinctReviewer.id);
    }
  }, [activeEngagements, builderId, reviewerId]);

  const engagementById = useMemo(() => {
    const map = new Map<string, ProjectEngagementRecord>();
    for (const e of engagements) map.set(e.id, e);
    return map;
  }, [engagements]);

  const reviewerCandidates = useMemo(
    () => activeEngagements.filter((e) => e.id !== builderId),
    [activeEngagements, builderId],
  );

  const handleRunAudit = async (e: FormEvent) => {
    e.preventDefault();
    if (!builderId || submitting) return;
    setSubmitting(true);
    try {
      await onSendCommand({
        type: "engagement.cross_check",
        projectId: project.id,
        builderEngagementId: builderId,
        ...(reviewerId ? { reviewerEngagementId: reviewerId } : {}),
        ...(scopeSummary.trim() ? { scopeSummary: scopeSummary.trim() } : {}),
      });
      setScopeSummary("");
    } catch (err) {
      onNotifyError?.(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  const sortedAudits = useMemo(
    () => [...audits].sort((a, b) => b.createdAt - a.createdAt),
    [audits],
  );

  return (
    <section className="w6-audit-panel" data-testid="cross-team-audit-panel" aria-label="Blindes teamübergreifendes Audit">
      <div className="w6-audit-head">
        <div className="w6-audit-title-group">
          <EyeOff size={14} strokeWidth={1.7} />
          <h3 className="w6-section-title">Blindes teamübergreifendes Audit</h3>
          <span className="w6-mono-meta">
            Die Prüfung sieht nur Diffs, Übergaben und Artefakte, niemals Chat oder Gedanken des Builder-Teams
          </span>
        </div>
        {onClose && (
          <button type="button" className="btn xs ghost" onClick={onClose} aria-label="Audit-Panel schließen">
            <X size={12} strokeWidth={1.8} />
          </button>
        )}
      </div>

      <form className="w6-audit-form" onSubmit={(e) => void handleRunAudit(e)}>
        <label className="w6-field">
          <span>Builder-Team</span>
          <select
            aria-label="Builder-Team"
            value={builderId}
            disabled={activeEngagements.length === 0 || submitting}
            onChange={(e) => setBuilderId(e.target.value)}
          >
            {activeEngagements.length === 0 && <option value="">Keine aktiven Teams</option>}
            {activeEngagements.map((eng) => (
              <option key={eng.id} value={eng.id}>
                {eng.name} · {ENGAGEMENT_ROLE_LABEL[eng.role] ?? eng.role}
              </option>
            ))}
          </select>
        </label>

        <label className="w6-field">
          <span>Prüfteam</span>
          <select
            aria-label="Prüfteam"
            value={reviewerId}
            disabled={submitting}
            onChange={(e) => setReviewerId(e.target.value)}
          >
            <option value="">Eigenständigen Prüfer automatisch bereitstellen</option>
            {reviewerCandidates.map((eng) => (
              <option key={eng.id} value={eng.id}>
                {eng.name} · {ENGAGEMENT_ROLE_LABEL[eng.role] ?? eng.role}
              </option>
            ))}
          </select>
        </label>

        <label className="w6-field w6-audit-scope-field">
          <span>Umfang (optional)</span>
          <input
            type="text"
            placeholder="z. B. Auth-Änderungen und Randfälle prüfen"
            value={scopeSummary}
            disabled={submitting}
            onChange={(e) => setScopeSummary(e.target.value)}
          />
        </label>

        <button
          type="submit"
          data-testid="run-cross-team-audit-btn"
          className="btn xs primary"
          disabled={!builderId || submitting}
        >
          <Play size={11} strokeWidth={1.8} />
          <span>{submitting ? "Prüfung läuft…" : "Blindes Audit starten"}</span>
        </button>
      </form>

      {sortedAudits.length > 0 && (
        <div className="w6-audit-list">
          {sortedAudits.map((audit) => {
            const builder = engagementById.get(audit.builderEngagementId);
            const reviewer = engagementById.get(audit.reviewerEngagementId);
            const isPassed = audit.status === "passed";
            const isChanges = audit.status === "changes_requested";
            return (
              <article key={audit.id} className="w6-card w6-audit-card" data-testid={`audit-card-${audit.id}`}>
                <div className="w6-card-head">
                  <div className="w6-card-title-group">
                    <span className={`w6-status-badge is-${audit.status}`}>
                      {isPassed ? (
                        <CheckCircle2 size={11} strokeWidth={1.8} />
                      ) : isChanges ? (
                        <ShieldAlert size={11} strokeWidth={1.8} />
                      ) : (
                        <Clock size={11} strokeWidth={1.8} />
                      )}
                      <span>{AUDIT_STATUS_LABEL[audit.status] ?? audit.status}</span>
                    </span>
                    <span className="w6-card-title">
                      {builder?.name ?? audit.builderEngagementId} → {reviewer?.name ?? audit.reviewerEngagementId}
                    </span>
                  </div>
                  <div className="w6-card-actions">
                    {audit.feedbackDispatched && (
                      <span className="w6-pill is-subtle">Feedback ans Team übermittelt</span>
                    )}
                    <span className="w6-mono-meta">
                      {new Date(audit.updatedAt).toLocaleTimeString("de-DE", { hour: "2-digit", minute: "2-digit" })}
                    </span>
                  </div>
                </div>
                <p className="w6-card-desc">{audit.scopeSummary}</p>
                {audit.findingsMd.trim() && (
                  <pre className="w6-findings-pre">{audit.findingsMd}</pre>
                )}
              </article>
            );
          })}
        </div>
      )}
    </section>
  );
}
