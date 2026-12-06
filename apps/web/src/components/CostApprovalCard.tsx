import type { CostApprovalRecord } from "@bot-factory/shared";
import { Check, Cpu, ShieldAlert, X } from "lucide-react";
import { useState, type JSX } from "react";

export interface CostApprovalCardProps {
  approval: CostApprovalRecord;
  projectName?: string;
  onRespond: (approvalId: string, decision: "approve" | "deny", note?: string) => Promise<void>;
}

export function CostApprovalCard({ approval, projectName, onRespond }: CostApprovalCardProps): JSX.Element {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const run = async (decision: "approve" | "deny") => {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await onRespond(approval.id, decision);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const isModelSwap = approval.kind === "model_swap";

  return (
    <div
      className="cost-approval-card"
      data-testid={`cost-approval-card-${approval.kind}`}
      data-approval-id={approval.id}
    >
      <div className="cost-approval-header">
        <div className="cost-approval-title-row">
          {isModelSwap ? (
            <Cpu size={14} strokeWidth={1.7} color="var(--accent-orange-ink)" aria-hidden="true" />
          ) : (
            <ShieldAlert size={14} strokeWidth={1.7} color="var(--status-danger-ink)" aria-hidden="true" />
          )}
          <strong className="cost-approval-title">{approval.agentName}</strong>
          <span className={`pill ${isModelSwap ? "accent" : "danger"}`}>
            {isModelSwap ? "Model swap" : "Fire bot"}
          </span>
        </div>
        {projectName && <span className="mono-tag">{projectName}</span>}
      </div>

      <div className="cost-approval-body">
        {isModelSwap ? (
          <p className="cost-approval-row">
            <strong>Change</strong>
            <code>
              {approval.currentProvider}/{approval.currentModel}
            </code>
            <span aria-hidden="true">-&gt;</span>
            <code>
              {approval.targetProvider}/{approval.targetModel}
            </code>
          </p>
        ) : (
          <p className="cost-approval-row">
            <strong>Action</strong>
            <span>
              Permanently stop/fire <strong>{approval.agentName}</strong> (
              <code>
                {approval.currentProvider}/{approval.currentModel}
              </code>
              )
            </span>
          </p>
        )}
        {approval.reason && (
          <p className="cost-approval-row">
            <strong>Reason</strong>
            <span>{approval.reason}</span>
          </p>
        )}
      </div>

      {error && (
        <div className="inline-error" role="alert">
          <span>{error}</span>
        </div>
      )}

      <div className="cost-approval-actions">
        <button
          type="button"
          className="btn xs primary"
          disabled={busy}
          data-testid={`cost-approval-approve-${approval.kind}`}
          onClick={() => void run("approve")}
        >
          <Check size={11} strokeWidth={1.8} />
          <span>{isModelSwap ? "Approve Model Swap" : "Approve Fire Bot"}</span>
        </button>
        <button
          type="button"
          className="btn xs danger"
          disabled={busy}
          data-testid={`cost-approval-deny-${approval.kind}`}
          onClick={() => void run("deny")}
        >
          <X size={11} strokeWidth={1.8} />
          <span>Deny</span>
        </button>
      </div>
    </div>
  );
}
