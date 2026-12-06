import type { ConflictResolutionChoice, DecisionConflictRecord } from "@bot-factory/shared";
import { AlertTriangle, Check, MessageSquare, RefreshCw } from "lucide-react";
import { useState, type JSX } from "react";

export interface ConflictCardProps {
  conflict: DecisionConflictRecord;
  projectName?: string;
  onResolve: (params: {
    projectId: string;
    conflictId: string;
    resolution: ConflictResolutionChoice;
    note?: string;
    adjustedSummary?: string;
  }) => Promise<void>;
}

export function ConflictCard({ conflict, projectName, onResolve }: ConflictCardProps): JSX.Element {
  const [busy, setBusy] = useState(false);
  const [adjustOpen, setAdjustOpen] = useState(false);
  const [adjustedSummary, setAdjustedSummary] = useState(conflict.proposedAlternative);
  const [note, setNote] = useState("");
  const [error, setError] = useState<string | null>(null);

  const run = async (resolution: ConflictResolutionChoice, customSummary?: string) => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await onResolve({
        projectId: conflict.projectId,
        conflictId: conflict.id,
        resolution,
        note: note.trim() || undefined,
        adjustedSummary: customSummary?.trim() || undefined,
      });
      setAdjustOpen(false);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="conflict-card" data-testid={`conflict-card-${conflict.decisionId}`} data-conflict-id={conflict.id}>
      <div className="conflict-card-header">
        <div className="conflict-card-title-row">
          <AlertTriangle size={14} strokeWidth={1.8} color="var(--status-warning-ink)" aria-hidden="true" />
          <strong className="conflict-card-title">{conflict.decisionTitle}</strong>
          <span className="pill warning">Conflict</span>
          <span className="conflict-dec-badge">{conflict.decisionId}</span>
        </div>
        {projectName && <span className="mono-tag">{projectName}</span>}
      </div>

      <div className="conflict-card-body">
        <p className="conflict-row">
          <strong>Conflict</strong>
          <span className="conflict-row-text">{conflict.reason}</span>
        </p>
        <p className="conflict-row">
          <strong>Trade-off if kept exact</strong>
          <span className="conflict-row-text">{conflict.tradeOffSummary}</span>
        </p>
        <p className="conflict-row">
          <strong>Proposed alternative</strong>
          <span className="conflict-row-text">{conflict.proposedAlternative}</span>
        </p>
      </div>

      {error && (
        <div className="inline-error" role="alert">
          <span>{error}</span>
        </div>
      )}

      {adjustOpen ? (
        <div className="conflict-adjust-box">
          <textarea
            className="input"
            rows={2}
            maxLength={4000}
            aria-label={`Adjusted decision summary replacing ${conflict.decisionId}`}
            value={adjustedSummary}
            onChange={(e) => setAdjustedSummary(e.target.value)}
            placeholder={`Adjusted decision replacing ${conflict.decisionId}…`}
            disabled={busy}
            data-testid={`conflict-adjust-input-${conflict.decisionId}`}
          />
          <input
            type="text"
            className="input"
            maxLength={2000}
            aria-label="Optional resolution note for the Decision Ledger"
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder="Optional note for the Decision Ledger"
            disabled={busy}
          />
          <div className="conflict-card-actions">
            <button
              type="button"
              className="btn xs"
              disabled={busy}
              onClick={() => {
                setAdjustOpen(false);
                setNote("");
              }}
            >
              Cancel
            </button>
            <button
              type="button"
              className="btn xs primary"
              disabled={busy || !adjustedSummary.trim()}
              data-testid={`conflict-confirm-adjust-${conflict.decisionId}`}
              onClick={() => void run("adjust_decision", adjustedSummary)}
            >
              <RefreshCw size={11} strokeWidth={1.8} />
              <span>Confirm Adjust &amp; Supersede</span>
            </button>
          </div>
        </div>
      ) : (
        <div className="conflict-card-actions">
          <button
            type="button"
            className="btn xs primary"
            disabled={busy}
            data-testid={`conflict-keep-${conflict.decisionId}`}
            onClick={() => void run("keep_exact")}
            title="Enforce exact locked decision and accept trade-off"
          >
            <Check size={11} strokeWidth={1.8} />
            <span>Keep Exact Decision</span>
          </button>
          <button
            type="button"
            className="btn xs"
            disabled={busy}
            data-testid={`conflict-adjust-${conflict.decisionId}`}
            onClick={() => setAdjustOpen(true)}
            title="Supersede locked decision with an explicit adjustment"
          >
            <RefreshCw size={11} strokeWidth={1.7} />
            <span>Adjust &amp; Supersede</span>
          </button>
          <button
            type="button"
            className="btn xs ghost"
            disabled={busy}
            data-testid={`conflict-discuss-${conflict.decisionId}`}
            onClick={() => void run("discuss")}
            title="Open a discussion in Main Chat before deciding"
          >
            <MessageSquare size={11} strokeWidth={1.7} />
            <span>Discuss</span>
          </button>
        </div>
      )}
    </div>
  );
}
