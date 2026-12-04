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

const ESCALATION_KIND_LABEL: Record<EscalationRecord["kind"], string> = {
  decision: "Entscheidung",
  pr_merge: "Merge-Freigabe",
  permission: "Berechtigung",
  report_fyi: "Info",
  merge_approval: "Freigabe · Merge",
  verifier_needs_human: "Prüfung",
  unknown_admission: "Unklare Sitzung",
  budget_breach: "Budget",
  mission_blocked: "Mission blockiert",
};

export interface NeedsYouRangefinderProps {
  open: boolean;
  escalations: EscalationRecord[];
  agents: AgentRecord[];
  projects: ProjectRecord[];
  onClose: () => void;
  onRespond: (escalationId: string, decision: string) => Promise<void>;
  onDecide?: (escalationId: string, decision: string, customReply?: string) => Promise<void>;
  onSnooze?: (escalationId: string, snoozeUntil: number) => Promise<void>;
  onRequestSecondOpinion: (escalationId: string) => Promise<void>;
  onOpenMerge?: (projectId: string) => void;
}

function formatReversibility(rev: DecisionOption["reversibility"]): string {
  if (rev === "reversible") return "Umkehrbar: hoch";
  if (rev === "partial") return "Umkehrbar: teilweise";
  return "Umkehrbar: gering";
}

function formatClockTime(epochMs: number): string {
  const date = new Date(epochMs);
  return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

const RISK_TIER_LABEL: Record<EscalationRecord["riskTier"], string> = {
  low: "Risiko niedrig",
  medium: "Risiko mittel",
  high: "Risiko hoch",
  critical: "Risiko kritisch",
};

const ASSUMPTION_CONFIDENCE_LABEL: Record<string, string> = {
  high: "hoch",
  medium: "mittel",
  low: "niedrig",
};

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
  onDecide,
  onSnooze,
  onRequestSecondOpinion,
  onOpenMerge,
}: NeedsYouRangefinderProps): JSX.Element | null {
  const [activeIdx, setActiveIdx] = useState(0);
  const [selectedOptionById, setSelectedOptionById] = useState<Record<string, string>>({});
  const [replyById, setReplyById] = useState<Record<string, string>>({});
  const [revealedById, setRevealedById] = useState<Record<string, boolean>>({});
  const [busyAction, setBusyAction] = useState<"respond" | "snooze" | "second_opinion" | null>(null);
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
  const currentReply = activeId ? (replyById[activeId] ?? "") : "";

  const handleRespond = useCallback(
    async (decision: string) => {
      if (!activeEscalation || busyAction) return;
      setBusyAction("respond");
      setErrorMsg(null);
      try {
        const reply = currentReply.trim() || undefined;
        if (onDecide) {
          await onDecide(activeEscalation.id, decision, reply);
        } else {
          await onRespond(activeEscalation.id, decision);
        }
        setReplyById((prev) => {
          if (!(activeEscalation.id in prev)) return prev;
          const next = { ...prev };
          delete next[activeEscalation.id];
          return next;
        });
      } catch (err) {
        setErrorMsg(err instanceof Error ? err.message : String(err));
      } finally {
        setBusyAction(null);
      }
    },
    [activeEscalation, busyAction, currentReply, onDecide, onRespond],
  );

  const handleSnooze = useCallback(async () => {
    if (!activeEscalation || !onSnooze || busyAction) return;
    setBusyAction("snooze");
    setErrorMsg(null);
    try {
      await onSnooze(activeEscalation.id, Date.now() + 15 * 60_000);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusyAction(null);
    }
  }, [activeEscalation, busyAction, onSnooze]);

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
                <span>Braucht dich</span>
              </span>
            </div>
            <h3 className="nyr-title">Keine offenen Entscheidungen</h3>
            <p className="nyr-summary">
              Aktuell warten keine Eskalationen, Merge-Freigaben oder Berechtigungen auf deine Rückmeldung.
            </p>
          </div>
          <div className="nyr-head-controls">
            <button
              type="button"
              className="nyr-icon-btn"
              onClick={onClose}
              aria-label="Entscheidungsfenster schließen"
              title="Schließen (Esc)"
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
  const typedOptions = activeEscalation.options ?? [];
  const isRevealed = Boolean(revealedById[activeEscalation.id]);
  const isMergeGate = activeEscalation.kind === "merge_approval" || activeEscalation.kind === "pr_merge";
  const remainingSec =
    typeof activeEscalation.expiresAt === "number"
      ? Math.max(0, Math.ceil((activeEscalation.expiresAt - nowMs) / 1000))
      : null;
  const isSnoozed =
    typeof activeEscalation.snoozeUntil === "number" && activeEscalation.snoozeUntil > nowMs;

  const recommendedId = activeEscalation.recommendedOption ?? report.recommendation?.optionId ?? null;
  const recommendedOption = recommendedId
    ? options.find((o) => o.id === recommendedId) ?? typedOptions.find((o) => o.id === recommendedId)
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
              <span>Braucht dich</span>
            </span>
            <span className={`nyr-meta-tag risk-${activeEscalation.riskTier}`}>
              {RISK_TIER_LABEL[activeEscalation.riskTier] ?? activeEscalation.riskTier}
            </span>
            <span className="nyr-meta-tag">{ESCALATION_KIND_LABEL[activeEscalation.kind]}</span>
            {recommendedOption && (
              <span className="nyr-meta-tag">
                <Sparkles size={10} style={{ verticalAlign: "-1px", marginRight: 3 }} />
                Empfohlen: {recommendedOption.label}
              </span>
            )}
            {agent && <span className="nyr-meta-tag">{agent.name}</span>}
            {project && <span className="nyr-meta-tag">{project.name}</span>}
            {isSnoozed && activeEscalation.snoozeUntil && (
              <span
                className="nyr-meta-tag nyr-meta-snoozed"
                data-testid="nyr-snoozed"
                title="Zurückgestellt; erscheint erst nach Ablauf der Frist wieder"
              >
                <Clock size={10} style={{ verticalAlign: "-1px", marginRight: 3 }} aria-hidden="true" />
                Zurückgestellt bis {formatClockTime(activeEscalation.snoozeUntil)}
              </span>
            )}
            {remainingSec !== null && (
              <span className="nyr-meta-tag" title="Restzeit vor Ablauf">
                <Clock size={10} style={{ verticalAlign: "-1px", marginRight: 3 }} aria-hidden="true" />
                {remainingSec >= 3600
                  ? `${Math.floor(remainingSec / 3600)}:${String(Math.floor((remainingSec % 3600) / 60)).padStart(2, "0")} h`
                  : remainingSec >= 60
                    ? `${Math.floor(remainingSec / 60)}:${String(remainingSec % 60).padStart(2, "0")} min`
                    : `${remainingSec} s`}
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
                aria-label="Vorherige Eskalation"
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
                aria-label="Nächste Eskalation"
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
            aria-label="Entscheidungsfenster schließen"
            title="Schließen (Esc)"
          >
            <X size={13} strokeWidth={1.8} />
          </button>
        </div>
      </div>

      <div className="nyr-body">
        {errorMsg && (
          <div className="inline-error" role="alert">
            <span>{errorMsg}</span>
            <button type="button" className="btn xs ghost" onClick={() => setErrorMsg(null)} aria-label="Fehlermeldung schließen">
              <X size={11} />
            </button>
          </div>
        )}

        {report.evidence.length > 0 && (
          <div>
            <div className="nyr-section-label">Belege</div>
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
          <div className="nyr-section-label">Optionen (gereiht nach Zufall · Optionen zuerst)</div>
          <div className="nyr-options-grid">
            {options.map((opt, idx) => {
              const letter = String.fromCharCode(65 + idx);
              const isSelected = selectedOptionId === opt.id;
              const isRecommended = recommendedId === opt.id;
              const steelmanText = report.steelman[opt.id];
              return (
                <button
                  key={opt.id}
                  type="button"
                  className={`nyr-option-card ${isSelected ? "selected" : ""} ${isRecommended ? "is-recommended" : ""}`.trim()}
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

                  {isRecommended && (
                    <span className="nyr-rec-tag" data-testid="nyr-recommended">
                      <Sparkles size={10} strokeWidth={1.8} aria-hidden="true" />
                      <span>Empfohlen</span>
                    </span>
                  )}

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
                      Kosten ca. {opt.estimatedCostUsd.toFixed(4).replace(".", ",")} $
                    </div>
                  )}

                  {steelmanText && (
                    <div className="nyr-steelman">
                      <span className="nyr-steelman-title">Stärkster Gegeneinwand</span>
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
            <div className="nyr-section-label">Annahmen</div>
            <div className="nyr-assumptions">
              {report.assumptions.map((asm) => (
                <div key={asm.id} className="nyr-assumption-row">
                  <span>{asm.statement}</span>
                  <span className="nyr-assumption-meta">
                    <span>
                      {ASSUMPTION_CONFIDENCE_LABEL[asm.confidence] ?? asm.confidence}
                    </span>
                    <span className={asm.verified ? "nyr-verified" : "nyr-unverified"}>
                      {asm.verified ? "geprüft" : "ungeprüft"}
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
            <span>{isRevealed ? "Modelltendenz verbergen" : "Modelltendenz zeigen"}</span>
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
                ? "Zweitmeinung wird angefragt…"
                : "Zweitmeinung anfragen [V]"}
            </span>
          </button>
        </div>

        {isRevealed && (
          <div className="nyr-reveal-box" data-testid="nyr-model-lean">
            {report.recommendation ? (
              <div>
                <strong>
                  Modelltendenz:{" "}
                  {recommendedOption?.label ?? report.recommendation.optionId} (
                  {Math.round(report.recommendation.confidence * 100)} % Sicherheit)
                </strong>
                <div>{report.recommendation.rationale}</div>
              </div>
            ) : (
              <div>
                Die Modell-Empfehlung wird vom Anti-Anker-Schutz des Servers zurückgehalten. Mit{" "}
                <strong>Zweitmeinung anfragen [V]</strong> gibt es eine blinde Kritik über Anbietergrenzen hinweg.
              </div>
            )}
          </div>
        )}

        {report.secondOpinion && (
          <div className="nyr-second-opinion" data-testid="nyr-second-opinion">
            <div className="nyr-section-label" style={{ marginBottom: 4 }}>
              Blinde Zweitmeinung · anderer Anbieter · {report.secondOpinion.provider}/
              {report.secondOpinion.model}
            </div>
            <div>
              <strong>
                Bevorzugt:{" "}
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

      <div className="nyr-foot" style={{ flexWrap: "wrap", gap: 10 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 8, flex: "1 1 220px", minWidth: 0 }}>
          <input
            type="text"
            className="field-input"
            style={{ minWidth: 0, flex: 1, height: 30, fontSize: "var(--text-xs)" }}
            aria-label="Optionale Antwort an den Bot"
            placeholder="Antwort (optional)…"
            value={currentReply}
            disabled={busyAction !== null}
            onChange={(e) =>
              setReplyById((prev) => ({ ...prev, [activeEscalation.id]: e.target.value }))
            }
          />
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
              <span>Merge-Queue öffnen</span>
            </button>
          )}

          {onSnooze && (
            <button
              type="button"
              className="nyr-ghost-btn"
              data-testid="nyr-snooze-btn"
              disabled={busyAction !== null}
              onClick={() => void handleSnooze()}
              title="Um 15 Minuten zurückstellen"
            >
              <Clock size={12} />
              <span>{busyAction === "snooze" ? "Wird verschoben…" : "Später"}</span>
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
                Ablehnen
              </button>
              <button
                type="button"
                className="nyr-ship-btn primary"
                disabled={busyAction !== null}
                onClick={() => void handleRespond("approve_merge")}
              >
                Freigeben
              </button>
            </div>
          ) : options.length >= 2 ? (
            <div className="nyr-ship-pair nous-ship-pair">
              <button
                type="button"
                className="nyr-ship-btn secondary"
                disabled={busyAction !== null}
                onClick={() => {
                  const denyOpt = options.find((o) => o.id !== recommendedId) ?? options[1];
                  if (denyOpt) void handleRespond(denyOpt.id);
                }}
              >
                Ablehnen
              </button>
              <button
                type="button"
                className="nyr-ship-btn primary"
                disabled={busyAction !== null}
                onClick={() => {
                  const approveOpt =
                    options.find((o) => o.id === (selectedOptionId ?? recommendedId)) ?? options[0];
                  if (approveOpt) void handleRespond(approveOpt.id);
                }}
              >
                Freigeben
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
                {options[0].label || "Freigeben"}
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
                Ablehnen
              </button>
              <button
                type="button"
                className="nyr-ship-btn primary"
                disabled={busyAction !== null}
                onClick={() => void handleRespond("allow_once")}
              >
                Freigeben
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
