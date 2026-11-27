import type {
  AgentRecord,
  DecisionOption,
  EscalationRecord,
  ProjectRecord,
} from "@bot-factory/shared";
import {
  AlertTriangle,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Clock,
  Eye,
  EyeOff,
  GitMerge,
  Sparkles,
  X,
} from "lucide-react";
import { type JSX, useCallback, useEffect, useState } from "react";
import "../components/PrecisionComposer.css";

export interface NeedsYouRangefinderProps {
  open: boolean;
  escalations: EscalationRecord[];
  agents: AgentRecord[];
  projects: ProjectRecord[];
  onClose: () => void;
  onRespond: (escalationId: string, decision: string) => Promise<void>;
  onRequestSecondOpinion: (escalationId: string) => Promise<void>;
  onOpenMerge?: (projectId: string) => void;
}

function formatReversibility(rev: DecisionOption["reversibility"]): string {
  if (rev === "reversible") return "Reversible: High";
  if (rev === "partial") return "Reversible: Med";
  return "Reversible: Low";
}

function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  return target.isContentEditable;
}

export function NeedsYouRangefinder({
  open,
  escalations,
  agents,
  projects,
  onClose,
  onRespond,
  onRequestSecondOpinion,
  onOpenMerge,
}: NeedsYouRangefinderProps): JSX.Element | null {
  const [activeIdx, setActiveIdx] = useState(0);
  const [selectedOptionById, setSelectedOptionById] = useState<Record<string, string>>({});
  const [revealedById, setRevealedById] = useState<Record<string, boolean>>({});
  const [busyAction, setBusyAction] = useState<"respond" | "second_opinion" | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (!open) return;
    setNowMs(Date.now());
    const id = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(id);
  }, [open]);

  useEffect(() => {
    if (activeIdx >= escalations.length && escalations.length > 0) {
      setActiveIdx(escalations.length - 1);
    } else if (escalations.length === 0 && activeIdx !== 0) {
      setActiveIdx(0);
    }
  }, [activeIdx, escalations.length]);

  const activeEscalation = escalations[activeIdx] ?? null;
  const activeId = activeEscalation?.id ?? null;
  const selectedOptionId = activeId ? (selectedOptionById[activeId] ?? null) : null;

  const handleRespond = useCallback(
    async (decision: string) => {
      if (!activeEscalation || busyAction) return;
      setBusyAction("respond");
      setErrorMsg(null);
      try {
        await onRespond(activeEscalation.id, decision);
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : String(err));
      } finally {
        setBusyAction(null);
      }
    },
    [activeEscalation, busyAction, onRespond],
  );

  const handleSecondOpinion = useCallback(async () => {
    if (!activeEscalation || busyAction) return;
    setBusyAction("second_opinion");
    setErrorMsg(null);
    try {
      await onRequestSecondOpinion(activeEscalation.id);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  }, [activeEscalation, busyAction, onRequestSecondOpinion]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
        return;
      }
      if (isEditableTarget(e.target)) return;
      if (!activeEscalation) return;

      const options = activeEscalation.report.options;
      if (e.key === "1" && !e.ctrlKey && !e.metaKey && !e.altKey && options[0]) {
        e.preventDefault();
        const opt = options[0];
        setSelectedOptionById((prev) => ({ ...prev, [activeEscalation.id]: opt.id }));
        return;
      }
      if (e.key === "2" && !e.ctrlKey && !e.metaKey && !e.altKey && options[1]) {
        e.preventDefault();
        const opt = options[1];
        setSelectedOptionById((prev) => ({ ...prev, [activeEscalation.id]: opt.id }));
        return;
      }
      if (
        (e.key === "v" || e.key === "V") &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.altKey
      ) {
        e.preventDefault();
        void handleSecondOpinion();
        return;
      }
      if (
        e.key === "Enter" &&
        !e.shiftKey &&
        !e.ctrlKey &&
        !e.metaKey &&
        !e.altKey &&
        selectedOptionId
      ) {
        e.preventDefault();
        void handleRespond(selectedOptionId);
        return;
      }
      if (e.key === "ArrowLeft" && escalations.length > 1) {
        e.preventDefault();
        setActiveIdx((i) => (i - 1 + escalations.length) % escalations.length);
      } else if (e.key === "ArrowRight" && escalations.length > 1) {
        e.preventDefault();
        setActiveIdx((i) => (i + 1) % escalations.length);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    activeEscalation,
    escalations.length,
    handleRespond,
    handleSecondOpinion,
    onClose,
    open,
    selectedOptionId,
  ]);

  if (!open) return null;

  if (!activeEscalation) {
    return (
      /* biome-ignore lint/a11y/useSemanticElements: explicit role="region" preserved for DOM/test selector parity alongside aria-label. */
      <div
        className="nyr-shell needs-you-rangefinder"
        role="region"
        aria-label="Needs You Decision Gate"
        data-testid="needs-you-rangefinder"
      >
        <div className="nyr-head">
          <div>
            <div className="nyr-eyebrow">
              <span className="nyr-badge">
                <AlertTriangle size={11} strokeWidth={2} aria-hidden="true" />
                <span>Needs You</span>
              </span>
            </div>
            <h3 className="nyr-title">Decision gate clear</h3>
            <p className="nyr-summary">
              No pending escalations, merge sign-offs, or permission gates require attention.
            </p>
          </div>
          <div className="nyr-head-controls">
            <button
              type="button"
              className="nyr-icon-btn"
              onClick={onClose}
              aria-label="Close Needs You decision gate"
              title="Close (Esc)"
            >
              <X size={13} strokeWidth={1.8} />
            </button>
          </div>
        </div>
      </div>
    );
  }

  const agent = activeEscalation.agentId
    ? agents.find((a) => a.id === activeEscalation.agentId)
    : undefined;
  const project = activeEscalation.projectId
    ? projects.find((p) => p.id === activeEscalation.projectId)
    : undefined;
  const { report } = activeEscalation;
  const options = report.options;
  const isRevealed = Boolean(revealedById[activeEscalation.id]);
  const isMergeGate = activeEscalation.kind === "merge_approval";
  const remainingSec =
    typeof activeEscalation.expiresAt === "number"
      ? Math.max(0, Math.ceil((activeEscalation.expiresAt - nowMs) / 1000))
      : null;

  const recommendedOption = report.recommendation
    ? options.find((o) => o.id === report.recommendation?.optionId)
    : undefined;
  const secondOpinionOption = report.secondOpinion
    ? options.find((o) => o.id === report.secondOpinion?.preferredOptionId)
    : undefined;

  const toggleReveal = () => {
    setRevealedById((prev) => ({
      ...prev,
      [activeEscalation.id]: !prev[activeEscalation.id],
    }));
  };

  return (
    /* biome-ignore lint/a11y/useSemanticElements: explicit role="region" preserved for DOM/test selector parity alongside aria-label. */
    <div
      className="nyr-shell needs-you-rangefinder"
      role="region"
      aria-label="Needs You Decision Gate"
      data-testid="needs-you-rangefinder"
    >
      <div className="nyr-head">
        <div style={{ minWidth: 0 }}>
          <div className="nyr-eyebrow">
            <span className="nyr-badge">
              <AlertTriangle size={11} strokeWidth={2} aria-hidden="true" />
              <span>Needs You</span>
            </span>
            <span className={`nyr-meta-tag risk-${activeEscalation.riskTier}`}>
              {activeEscalation.riskTier} risk
            </span>
            <span className="nyr-meta-tag">{activeEscalation.kind.replaceAll("_", " ")}</span>
            {agent && <span className="nyr-meta-tag">{agent.name}</span>}
            {project && <span className="nyr-meta-tag">{project.name}</span>}
            {remainingSec !== null && (
              <span className="nyr-meta-tag" title="Time before park/expiry">
                <Clock size={10} style={{ verticalAlign: "-1px", marginRight: 3 }} />
                {remainingSec}s
              </span>
            )}
          </div>
          <h3 className="nyr-title">{activeEscalation.title}</h3>
          <p className="nyr-summary">{activeEscalation.summary}</p>
        </div>

        <div className="nyr-head-controls">
          {escalations.length > 1 && (
            <div className="nyr-pager">
              <button
                type="button"
                className="nyr-icon-btn"
                aria-label="Previous escalation"
                onClick={() =>
                  setActiveIdx((i) => (i - 1 + escalations.length) % escalations.length)
                }
              >
                <ChevronLeft size={13} strokeWidth={1.8} />
              </button>
              <span>
                {activeIdx + 1} / {escalations.length}
              </span>
              <button
                type="button"
                className="nyr-icon-btn"
                aria-label="Next escalation"
                onClick={() => setActiveIdx((i) => (i + 1) % escalations.length)}
              >
                <ChevronRight size={13} strokeWidth={1.8} />
              </button>
            </div>
          )}
          <button
            type="button"
            className="nyr-icon-btn"
            onClick={onClose}
            aria-label="Close Needs You decision gate"
            title="Close (Esc)"
          >
            <X size={13} strokeWidth={1.8} />
          </button>
        </div>
      </div>

      <div className="nyr-body">
        {errorMsg && (
          <div className="inline-error" role="alert">
            <span>{errorMsg}</span>
            <button type="button" className="btn xs ghost" onClick={() => setErrorMsg(null)}>
              <X size={11} />
            </button>
          </div>
        )}

        {report.evidence.length > 0 && (
          <div>
            <div className="nyr-section-label">Evidence Summary</div>
            <div className="nyr-evidence-list">
              {report.evidence.map((item, idx) => (
                <span key={`${activeEscalation.id}-ev-${idx}`} className="nyr-evidence-chip">
                  {item}
                </span>
              ))}
            </div>
          </div>
        )}

        <div>
          <div className="nyr-section-label">Options (Randomized · Options-First)</div>
          <div className="nyr-options-grid">
            {options.map((opt, idx) => {
              const letter = String.fromCharCode(65 + idx);
              const isSelected = selectedOptionId === opt.id;
              const steelmanText = report.steelman[opt.id];
              return (
                <button
                  key={opt.id}
                  type="button"
                  className={`nyr-option-card ${isSelected ? "selected" : ""}`}
                  aria-pressed={isSelected}
                  data-testid={`nyr-option-${idx + 1}`}
                  onClick={() =>
                    setSelectedOptionById((prev) => ({
                      ...prev,
                      [activeEscalation.id]: opt.id,
                    }))
                  }
                >
                  <div className="nyr-option-top">
                    <span className="nyr-option-kicker">
                      <span className="nyr-kbd">{idx + 1}</span>
                      <span>Option {letter}</span>
                    </span>
                    <span className="nyr-reversibility">
                      {formatReversibility(opt.reversibility)}
                    </span>
                  </div>

                  <div className="nyr-option-label">{opt.label}</div>
                  <div className="nyr-option-summary">{opt.summary}</div>

                  {(opt.pros.length > 0 || opt.cons.length > 0) && (
                    <div className="nyr-pros-cons">
                      {opt.pros.map((pro, pIdx) => (
                        <div key={`${opt.id}-pro-${pIdx}`} className="nyr-pro">
                          + {pro}
                        </div>
                      ))}
                      {opt.cons.map((con, cIdx) => (
                        <div key={`${opt.id}-con-${cIdx}`} className="nyr-con">
                          − {con}
                        </div>
                      ))}
                    </div>
                  )}

                  {typeof opt.estimatedCostUsd === "number" && (
                    <div className="nyr-reversibility">
                      Est. cost: ${opt.estimatedCostUsd.toFixed(4)}
                    </div>
                  )}

                  {steelmanText && (
                    <div className="nyr-steelman">
                      <span className="nyr-steelman-title">Strongest counter-case</span>
                      <span>{steelmanText}</span>
                    </div>
                  )}
                </button>
              );
            })}
          </div>
        </div>

        {report.assumptions.length > 0 && (
          <div>
            <div className="nyr-section-label">Typed Assumptions</div>
            <div className="nyr-assumptions">
              {report.assumptions.map((asm) => (
                <div key={asm.id} className="nyr-assumption-row">
                  <span>{asm.statement}</span>
                  <span className="nyr-assumption-meta">
                    <span>{asm.confidence}</span>
                    <span className={asm.verified ? "nyr-verified" : "nyr-unverified"}>
                      {asm.verified ? "Verified" : "Unverified"}
                    </span>
                  </span>
                </div>
              ))}
            </div>
          </div>
        )}

        <div className="nyr-anti-anchor-bar">
          <button
            type="button"
            className="nyr-ghost-btn"
            data-testid="nyr-reveal-lean-btn"
            onClick={toggleReveal}
          >
            {isRevealed ? <EyeOff size={13} /> : <Eye size={13} />}
            <span>{isRevealed ? "Hide model lean" : "Reveal model lean"}</span>
          </button>

          <button
            type="button"
            className="nyr-ghost-btn"
            data-testid="nyr-second-opinion-btn"
            disabled={busyAction !== null}
            onClick={() => void handleSecondOpinion()}
          >
            <Sparkles size={13} />
            <span>
              {busyAction === "second_opinion"
                ? "Requesting 2nd Opinion…"
                : "Request 2nd Opinion [V]"}
            </span>
          </button>
        </div>

        {isRevealed && (
          <div className="nyr-reveal-box" data-testid="nyr-model-lean">
            {report.recommendation ? (
              <div>
                <strong>
                  Model lean:{" "}
                  {recommendedOption?.label ?? report.recommendation.optionId} (
                  {Math.round(report.recommendation.confidence * 100)}% confidence)
                </strong>
                <div>{report.recommendation.rationale}</div>
              </div>
            ) : (
              <div>
                Model recommendation is redacted by the server anti-anchoring guard. Use{" "}
                <strong>Request 2nd Opinion [V]</strong> for a blind cross-family critique.
              </div>
            )}
          </div>
        )}

        {report.secondOpinion && (
          <div className="nyr-second-opinion" data-testid="nyr-second-opinion">
            <div className="nyr-section-label" style={{ marginBottom: 4 }}>
              Blind Cross-Family 2nd Opinion · {report.secondOpinion.provider}/
              {report.secondOpinion.model}
            </div>
            <div>
              <strong>
                Prefers:{" "}
                {secondOpinionOption?.label ?? report.secondOpinion.preferredOptionId}
              </strong>
            </div>
            <div style={{ marginTop: 3 }}>{report.secondOpinion.critique}</div>
            {report.secondOpinion.blindSpots.length > 0 && (
              <ul style={{ margin: "5px 0 0 16px", padding: 0 }}>
                {report.secondOpinion.blindSpots.map((bs, idx) => (
                  <li key={`${activeEscalation.id}-bs-${idx}`}>{bs}</li>
                ))}
              </ul>
            )}
          </div>
        )}
      </div>

      <div className="nyr-foot">
        <div className="nyr-hotkeys-hint">
          <span>1 / 2 select · V 2nd opinion · Enter commit · Esc close</span>
        </div>

        <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
          {isMergeGate && onOpenMerge && activeEscalation.projectId && (
            <button
              type="button"
              className="nyr-ghost-btn"
              onClick={() => {
                if (activeEscalation.projectId) {
                  onOpenMerge(activeEscalation.projectId);
                }
              }}
            >
              <GitMerge size={12} />
              <span>Open Merge Queue</span>
            </button>
          )}

          {isMergeGate ? (
            <div className="nyr-ship-pair nous-ship-pair">
              <button
                type="button"
                className="nyr-ship-btn secondary"
                disabled={busyAction !== null}
                onClick={() => void handleRespond("reject_merge")}
              >
                REQUEST FIX
              </button>
              <button
                type="button"
                className="nyr-ship-btn primary"
                disabled={busyAction !== null}
                onClick={() => void handleRespond("approve_merge")}
              >
                APPROVE &amp; MERGE
              </button>
            </div>
          ) : options.length >= 2 ? (
            <div className="nyr-ship-pair nous-ship-pair">
              <button
                type="button"
                className="nyr-ship-btn secondary"
                disabled={busyAction !== null}
                onClick={() => {
                  const opt = options[0];
                  if (opt) void handleRespond(opt.id);
                }}
              >
                Choose Option 1
              </button>
              <button
                type="button"
                className="nyr-ship-btn primary"
                disabled={busyAction !== null}
                onClick={() => {
                  const opt = options[1];
                  if (opt) void handleRespond(opt.id);
                }}
              >
                Choose Option 2
              </button>
            </div>
          ) : options[0] ? (
            <div className="nyr-ship-pair nous-ship-pair">
              <button
                type="button"
                className="nyr-ship-btn primary"
                disabled={busyAction !== null}
                onClick={() => {
                  const opt = options[0];
                  if (opt) void handleRespond(opt.id);
                }}
              >
                <CheckCircle2 size={12} style={{ verticalAlign: "-1px", marginRight: 4 }} />
                {options[0].label}
              </button>
            </div>
          ) : (
            <div className="nyr-ship-pair nous-ship-pair">
              <button
                type="button"
                className="nyr-ship-btn secondary"
                disabled={busyAction !== null}
                onClick={() => void handleRespond("deny")}
              >
                Deny
              </button>
              <button
                type="button"
                className="nyr-ship-btn primary"
                disabled={busyAction !== null}
                onClick={() => void handleRespond("allow_once")}
              >
                Allow Once
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
