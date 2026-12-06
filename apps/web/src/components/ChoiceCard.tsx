import type { ChoiceCardOption, ChoiceCardRecord } from "@bot-factory/shared";
import { Check, CheckCircle2, Layers, Lock, MessageSquare, Sparkles } from "lucide-react";
import { useEffect, useMemo, useState, type JSX, type KeyboardEvent } from "react";
import {
  buildSandboxedWidgetSrcdoc,
  parseWidgetSnapshotMessage,
  validateSafeImageDataUrl,
  WIDGET_IFRAME_SANDBOX_ATTR,
} from "./widgetSandbox";

const SPRINT_STEP_LABELS = ["Layout", "Typography", "Surfaces", "Buttons", "Data"];

export interface ChoiceCardRespondInput {
  cardId: string;
  selectedOptionIds: string[];
  commentsByOption: Record<string, string>;
  customReply?: string;
  frozenSnapshots: Record<string, string>;
}

export interface ChoiceCardProps {
  card: ChoiceCardRecord;
  theme?: "dark" | "light";
  onRespond: (input: ChoiceCardRespondInput) => Promise<void>;
}

function WidgetOptionFrame({
  cardId,
  option,
  theme,
  height,
}: {
  cardId: string;
  option: ChoiceCardOption;
  theme: "dark" | "light";
  height: number;
}): JSX.Element {
  const srcdoc = useMemo(
    () =>
      buildSandboxedWidgetSrcdoc({
        cardId,
        optionId: option.id,
        widgetHtml: option.widgetHtml ?? "",
        theme,
      }),
    [cardId, option.id, option.widgetHtml, theme],
  );

  return (
    <div className="choice-widget-frame-wrap">
      <iframe
        title={`Interactive choice preview ${option.id}: ${option.label}`}
        sandbox={WIDGET_IFRAME_SANDBOX_ATTR}
        referrerPolicy="no-referrer"
        srcDoc={srcdoc}
        className="choice-widget-iframe"
        style={{ height }}
      />
    </div>
  );
}

export function ChoiceCard({ card, theme = "dark", onRespond }: ChoiceCardProps): JSX.Element {
  const [selectedIds, setSelectedIds] = useState<string[]>([]);
  const [comments, setComments] = useState<Record<string, string>>({});
  const [customReply, setCustomReply] = useState("");
  const [snapshots, setSnapshots] = useState<Record<string, string>>({});
  const [frameHeights, setFrameHeights] = useState<Record<string, number>>({});
  const [submitting, setSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const isAnswered = card.status === "answered";
  const isMultiSelect = card.multiSelect === true;

  // Listen to sandboxed widget self-snapshots ONLY while the card is open
  useEffect(() => {
    if (isAnswered) return;
    const onMessage = (ev: MessageEvent) => {
      const parsed = parseWidgetSnapshotMessage(ev.data, card.id);
      if (!parsed) return;
      setSnapshots((prev) =>
        prev[parsed.optionId] === parsed.textSummary
          ? prev
          : { ...prev, [parsed.optionId]: parsed.textSummary },
      );
      setFrameHeights((prev) =>
        prev[parsed.optionId] === parsed.height ? prev : { ...prev, [parsed.optionId]: parsed.height },
      );
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, [card.id, isAnswered]);

  const applySelection = (optionId: string, allowToggle: boolean) => {
    if (isAnswered || submitting) return;
    setErrorMsg(null);
    setSelectedIds((prev) => {
      if (isMultiSelect) {
        if (prev.includes(optionId)) return allowToggle ? prev.filter((id) => id !== optionId) : prev;
        return [...prev, optionId];
      }
      if (allowToggle && prev.includes(optionId)) return [];
      return [optionId];
    });
  };

  const toggleSelect = (optionId: string) => applySelection(optionId, true);

  // Ordinal digit shortcuts: 1..9 selects the option at that position while focus is in the card.
  const onCardKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (isAnswered || submitting) return;
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    if (!/^[1-9]$/.test(event.key)) return;
    const target = event.target as HTMLElement | null;
    const tagName = target?.tagName;
    if (tagName === "INPUT" || tagName === "TEXTAREA" || tagName === "SELECT" || target?.isContentEditable) {
      return;
    }
    const option = card.options[Number(event.key) - 1];
    if (!option) return;
    event.preventDefault();
    applySelection(option.id, false);
  };

  const handleSubmit = async () => {
    if (isAnswered || submitting) return;
    if (selectedIds.length === 0) {
      setErrorMsg("Select at least one option before locking your choice.");
      return;
    }
    setSubmitting(true);
    setErrorMsg(null);
    try {
      await onRespond({
        cardId: card.id,
        selectedOptionIds: selectedIds,
        commentsByOption: comments,
        customReply: customReply.trim() || undefined,
        frozenSnapshots: snapshots,
      });
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <section
      className={`choice-card ${isAnswered ? "answered" : "open"}`}
      data-choice-card-id={card.id}
      data-choice-status={card.status}
      data-sprint-step={card.sprintStep ?? undefined}
      aria-label={`Decision choice card: ${card.title}`}
      onKeyDown={onCardKeyDown}
    >
      <header className="choice-card-header">
        <div className="choice-card-title-row">
          <span className="choice-card-icon" aria-hidden="true">
            {isAnswered ? <CheckCircle2 size={15} strokeWidth={1.8} /> : <Layers size={15} strokeWidth={1.8} />}
          </span>
          <div className="choice-card-heading">
            <h4 className="choice-card-title">{card.title}</h4>
            <p className="choice-card-prompt">{card.prompt}</p>
          </div>
          <div className="choice-card-badges">
            <span className="mono-tag">{card.category}</span>
            {card.response?.decisionId && (
              <span className="choice-decision-chip mono-tag" data-decision-id={card.response.decisionId}>
                <Lock size={10} strokeWidth={1.8} />
                <span>{card.response.decisionId}</span>
              </span>
            )}
            {isAnswered && <span className="mono-tag choice-frozen-badge">Snapshot Frozen</span>}
          </div>
        </div>

        {card.sprintId && card.sprintStepIndex !== null && (
          <ol className="choice-sprint-stepper" aria-label="Design System Sprint progress">
            {SPRINT_STEP_LABELS.map((label, idx) => {
              const stepIdx = card.sprintStepIndex ?? 0;
              const state =
                idx < stepIdx || (idx === stepIdx && isAnswered)
                  ? "done"
                  : idx === stepIdx
                    ? "active"
                    : "upcoming";
              return (
                <li key={label} className={`choice-sprint-pill ${state}`}>
                  <span className="choice-sprint-num">{idx + 1}</span>
                  <span>{label}</span>
                </li>
              );
            })}
          </ol>
        )}
      </header>

      {/* Post-Answer Static Snapshot Freeze: zero mounted iframes once answered */}
      {isAnswered && card.response ? (
        <div className="choice-frozen-summary" data-testid="choice-frozen-snapshot">
          <div className="choice-frozen-winners">
            {card.options
              .filter((o) => card.response?.selectedOptionIds.includes(o.id))
              .map((opt) => (
                <div key={opt.id} className="choice-frozen-option" data-option-id={opt.id}>
                  <div className="choice-frozen-option-head">
                    <span className="choice-opt-key selected" aria-hidden="true">
                      <Check size={11} strokeWidth={2.4} color="var(--bg-canvas)" />
                    </span>
                    <strong title={opt.id}>{opt.label}</strong>
                  </div>
                  {card.response?.frozenSnapshots[opt.id] && (
                    <div className="choice-frozen-snap-text">{card.response.frozenSnapshots[opt.id]}</div>
                  )}
                  {card.response?.commentsByOption[opt.id] && (
                    <div className="choice-frozen-comment">
                      <MessageSquare size={11} strokeWidth={1.6} />
                      <span>{card.response.commentsByOption[opt.id]}</span>
                    </div>
                  )}
                </div>
              ))}
          </div>

          {card.response.customReply && (
            <div className="choice-frozen-custom-reply">
              <strong>Custom note:</strong> {card.response.customReply}
            </div>
          )}

          {Object.keys(card.response.extractedTokens ?? {}).length > 0 && (
            <ul className="choice-token-pills" aria-label="Locked design tokens">
              {Object.entries(card.response.extractedTokens).map(([k, v]) => (
                <li key={k} className="mono-tag choice-token-pill">
                  {k}: {v}
                </li>
              ))}
            </ul>
          )}
        </div>
      ) : (
        <>
          <div
            className="choice-options-grid"
            role={isMultiSelect ? "group" : "radiogroup"}
            aria-label={isMultiSelect ? "Select one or more options" : "Select one option"}
          >
            {card.options.map((opt, index) => {
              const isSelected = selectedIds.includes(opt.id);
              const safeImg = opt.kind === "image" ? validateSafeImageDataUrl(opt.imageDataUrl) : null;
              const ordinal = index + 1;
              return (
                <div
                  key={opt.id}
                  className={`choice-option-card ${isSelected ? "selected" : ""}`}
                  data-option-id={opt.id}
                  data-option-kind={opt.kind}
                >
                  <button
                    type="button"
                    className="choice-option-select-btn"
                    onClick={() => toggleSelect(opt.id)}
                    data-option-id={opt.id}
                    title={opt.id}
                    role={isMultiSelect ? undefined : "radio"}
                    aria-checked={isMultiSelect ? undefined : isSelected}
                    aria-pressed={isMultiSelect ? isSelected : undefined}
                  >
                    <span className={`choice-opt-key ${isSelected ? "selected" : ""}`} aria-hidden="true">
                      {isSelected ? <Check size={11} strokeWidth={2.4} color="var(--bg-canvas)" /> : ordinal}
                    </span>
                    <span className="choice-opt-label-col">
                      <span className="choice-opt-label">{opt.label}</span>
                      {opt.description && <span className="choice-opt-desc">{opt.description}</span>}
                    </span>
                  </button>

                  {opt.kind === "widget" && opt.widgetHtml && (
                    <WidgetOptionFrame
                      cardId={card.id}
                      option={opt}
                      theme={theme}
                      height={frameHeights[opt.id] ?? 120}
                    />
                  )}

                  {opt.kind === "image" && (
                    <div className="choice-image-wrap">
                      {safeImg ? (
                        <img src={safeImg} alt={opt.label} className="choice-option-img" />
                      ) : (
                        <div className="choice-image-blocked">Unsafe or missing image URL blocked</div>
                      )}
                    </div>
                  )}

                  {opt.tokens && Object.keys(opt.tokens).length > 0 && (
                    <div className="choice-token-pills">
                      {Object.entries(opt.tokens)
                        .slice(0, 3)
                        .map(([k, v]) => (
                          <span key={k} className="mono-tag choice-token-pill">
                            {k}: {v}
                          </span>
                        ))}
                    </div>
                  )}

                  <div className="choice-option-comment-row">
                    <input
                      type="text"
                      className="choice-option-comment-input"
                      value={comments[opt.id] ?? ""}
                      onChange={(e) => setComments((prev) => ({ ...prev, [opt.id]: e.target.value }))}
                      placeholder={`Comment on option ${opt.id} (optional)...`}
                      aria-label={`Comment on option ${opt.id}`}
                      maxLength={2000}
                      disabled={submitting}
                    />
                  </div>
                </div>
              );
            })}
          </div>

          <footer className="choice-card-footer">
            <input
              type="text"
              className="choice-custom-reply-input"
              value={customReply}
              onChange={(e) => setCustomReply(e.target.value)}
              placeholder="Optional custom guidance or hybrid mix note..."
              aria-label="Optional custom guidance"
              maxLength={4000}
              disabled={submitting}
            />
            <button
              type="button"
              className="btn sm primary"
              onClick={() => void handleSubmit()}
              disabled={submitting || selectedIds.length === 0}
            >
              <Sparkles size={13} strokeWidth={1.7} />
              <span>{submitting ? "Locking..." : card.sprintId ? "Lock & Next Round" : "Lock Choice"}</span>
            </button>
          </footer>
          {errorMsg && <div className="choice-card-error">{errorMsg}</div>}
        </>
      )}
    </section>
  );
}
