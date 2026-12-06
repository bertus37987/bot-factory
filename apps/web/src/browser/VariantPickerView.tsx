import {
  Camera,
  Check,
  Crop,
  Lasso,
  Layers,
  Lock,
  Maximize2,
  MousePointer,
  PenTool,
  Pin,
} from "lucide-react";
import { useState, type JSX, type MouseEvent as ReactMouseEvent } from "react";
import { validateLoopbackWebUrl } from "./types";

export type FeedbackToolKind = "select" | "region" | "lasso" | "freehand" | "capture";

interface VariantPin {
  id: string;
  variantIndex: number;
  tool: FeedbackToolKind;
  x: number;
  y: number;
  comment: string;
}

interface MixItem {
  variantIndex: number;
  aspect: string;
}

export interface VariantPickerViewProps {
  projectId: string;
  baseUrl?: string;
  onLockedDecision?: (decisionId: string) => void;
}

const BUILTIN_VARIANTS: ReadonlyArray<{
  index: number;
  title: string;
  subtitle: string;
  accent: string;
  surface: string;
  radius: string;
}> = [
  {
    index: 1,
    title: "Variant 1 — Obsidian Glass",
    subtitle: "/__bf-variant/1 · 20px cards · orange accent",
    accent: "#f97316",
    surface: "rgba(18, 22, 32, 0.84)",
    radius: "16px",
  },
  {
    index: 2,
    title: "Variant 2 — Tactical Cyan",
    subtitle: "/__bf-variant/2 · 8px sharp · cyan telemetry",
    accent: "#38bdf8",
    surface: "rgba(12, 18, 28, 0.92)",
    radius: "8px",
  },
  {
    index: 3,
    title: "Variant 3 — Nebula Violet",
    subtitle: "/__bf-variant/3 · pill controls · soft glow",
    accent: "#a78bfa",
    surface: "rgba(22, 17, 36, 0.86)",
    radius: "20px",
  },
  {
    index: 4,
    title: "Variant 4 — Emerald Studio",
    subtitle: "/__bf-variant/4 · dense grid · green status",
    accent: "#34d399",
    surface: "rgba(12, 24, 22, 0.88)",
    radius: "12px",
  },
];

const FEEDBACK_TOOLS: ReadonlyArray<{ id: FeedbackToolKind; label: string }> = [
  { id: "select", label: "Select Item" },
  { id: "region", label: "Region Select" },
  { id: "lasso", label: "Lasso" },
  { id: "freehand", label: "Freehand Draw" },
  { id: "capture", label: "Screen Capture" },
];

const MIX_ASPECTS = ["Header & Nav", "Card Surfaces", "Typography", "Buttons & Inputs"];

export function VariantPickerView({
  projectId,
  baseUrl = "",
  onLockedDecision,
}: VariantPickerViewProps): JSX.Element {
  const [serverUrl, setServerUrl] = useState(baseUrl);
  const [focusedVariant, setFocusedVariant] = useState<number | null>(null);
  const [winningVariant, setWinningVariant] = useState<number>(1);
  const [activeTool, setActiveTool] = useState<FeedbackToolKind>("select");
  const [pinDraft, setPinDraft] = useState("");
  const [pins, setPins] = useState<VariantPin[]>([]);
  const [mixSelections, setMixSelections] = useState<MixItem[]>([]);
  const [summaryNote, setSummaryNote] = useState("");
  const [locking, setLocking] = useState(false);
  const [lockedDecisionId, setLockedDecisionId] = useState<string | null>(null);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const serverValidation = serverUrl.trim() ? validateLoopbackWebUrl(serverUrl) : null;
  const useLiveServerRoutes = Boolean(serverValidation?.allowed);

  const handleTileAnnotate = (variantIndex: number, ev: ReactMouseEvent<HTMLDivElement>) => {
    const rect = ev.currentTarget.getBoundingClientRect();
    const x = Math.round(((ev.clientX - rect.left) / Math.max(1, rect.width)) * 100);
    const y = Math.round(((ev.clientY - rect.top) / Math.max(1, rect.height)) * 100);
    const text = pinDraft.trim() || `${activeTool} pin at (${x}%, ${y}%)`;
    setPins((prev) => [
      ...prev,
      {
        id: `pin_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        variantIndex,
        tool: activeTool,
        x,
        y,
        comment: text,
      },
    ]);
    setPinDraft("");
  };

  const toggleMix = (variantIndex: number, aspect: string) => {
    setMixSelections((prev) => {
      const exists = prev.some((m) => m.variantIndex === variantIndex && m.aspect === aspect);
      if (exists) return prev.filter((m) => !(m.variantIndex === variantIndex && m.aspect === aspect));
      return [...prev.filter((m) => m.aspect !== aspect), { variantIndex, aspect }];
    });
  };

  const handleLockMix = async () => {
    if (locking) return;
    setLocking(true);
    setErrorMsg(null);
    try {
      const res = await fetch(`/api/projects/${encodeURIComponent(projectId)}/variants/lock`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          title: `UI Variant Mix & Lock (V${winningVariant})`,
          winningVariant,
          mixSelections,
          pins: pins.map(({ variantIndex, tool, x, y, comment }) => ({ variantIndex, tool, x, y, comment })),
          summaryNote: summaryNote.trim() || undefined,
        }),
      });
      const data = (await res.json()) as { ok?: boolean; decisionId?: string; error?: string };
      if (!res.ok || !data.ok || !data.decisionId) {
        throw new Error(data.error ?? `lock_failed_${res.status}`);
      }
      setLockedDecisionId(data.decisionId);
      onLockedDecision?.(data.decisionId);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setLocking(false);
    }
  };

  const renderToolIcon = (id: FeedbackToolKind) => {
    if (id === "select") return <MousePointer size={12} strokeWidth={1.7} />;
    if (id === "region") return <Crop size={12} strokeWidth={1.7} />;
    if (id === "lasso") return <Lasso size={12} strokeWidth={1.7} />;
    if (id === "freehand") return <PenTool size={12} strokeWidth={1.7} />;
    return <Camera size={12} strokeWidth={1.7} />;
  };

  const visibleVariants =
    focusedVariant !== null ? BUILTIN_VARIANTS.filter((v) => v.index === focusedVariant) : BUILTIN_VARIANTS;

  return (
    <div className="p12-view-root" data-testid="variant-picker-view">
      {/* Unified Visual Feedback Toolbar */}
      <div className="p12-toolbar" role="toolbar" aria-label="Visual feedback tools">
        <div className="p12-tool-group">
          {FEEDBACK_TOOLS.map((t) => (
            <button
              key={t.id}
              type="button"
              className={`btn xs ${activeTool === t.id ? "primary" : "ghost"}`}
              data-feedback-tool={t.id}
              aria-pressed={activeTool === t.id}
              onClick={() => setActiveTool(t.id)}
            >
              {renderToolIcon(t.id)}
              <span>{t.label}</span>
            </button>
          ))}
        </div>
        <div className="p12-tool-group">
          <input
            type="text"
            className="p12-inline-input"
            value={serverUrl}
            onChange={(e) => setServerUrl(e.target.value)}
            placeholder="Optional loopback dev URL (e.g. http://127.0.0.1:3000) -> /__bf-variant/1..4"
            aria-label="Single-server variant base URL"
          />
          {focusedVariant !== null && (
            <button type="button" className="btn xs" onClick={() => setFocusedVariant(null)}>
              <Layers size={11} strokeWidth={1.6} />
              <span>All 4 Variants</span>
            </button>
          )}
        </div>
      </div>

      {/* Pin Draft Input */}
      <div className="p12-pin-bar">
        <Pin size={12} strokeWidth={1.7} />
        <input
          type="text"
          className="p12-inline-input"
          value={pinDraft}
          onChange={(e) => setPinDraft(e.target.value)}
          placeholder={`Click any variant preview with "${activeTool}" to drop a comment pin...`}
          aria-label="Variant comment pin text"
          maxLength={400}
        />
        <span className="mono-tag">{pins.length} pins</span>
      </div>

      {/* Multi-Tab Variant Grid */}
      <div className={`p12-variant-grid ${focusedVariant !== null ? "focused" : ""}`}>
        {visibleVariants.map((v) => {
          const tilePins = pins.filter((p) => p.variantIndex === v.index);
          const isWinner = winningVariant === v.index;
          const liveHref =
            useLiveServerRoutes && serverValidation?.allowed
              ? `${serverValidation.normalizedUrl.replace(/\/+$/, "")}/__bf-variant/${v.index}`
              : null;

          return (
            <div
              key={v.index}
              className={`p12-variant-tile ${isWinner ? "winner" : ""}`}
              data-variant-index={v.index}
            >
              <div className="p12-tile-head">
                <div>
                  <strong>{v.title}</strong>
                  <div className="p12-tile-sub">{liveHref ?? v.subtitle}</div>
                </div>
                <div className="p12-tile-actions">
                  <button
                    type="button"
                    className={`btn xs ${isWinner ? "primary" : ""}`}
                    onClick={() => setWinningVariant(v.index)}
                  >
                    <Check size={11} strokeWidth={2} />
                    <span>{isWinner ? "Primary" : "Pick"}</span>
                  </button>
                  <button
                    type="button"
                    className="btn xs ghost"
                    onClick={() => setFocusedVariant(focusedVariant === v.index ? null : v.index)}
                    title="Focus tile"
                  >
                    <Maximize2 size={11} strokeWidth={1.6} />
                  </button>
                </div>
              </div>

              <div
                className="p12-variant-stage"
                role="application"
                aria-label={`Variant ${v.index} annotation canvas`}
                onClick={(ev) => handleTileAnnotate(v.index, ev)}
                onKeyDown={(ev) => {
                  if (ev.key === "Enter" || ev.key === " ") {
                    ev.preventDefault();
                    setPins((prev) => [
                      ...prev,
                      {
                        id: `pin_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
                        variantIndex: v.index,
                        tool: activeTool,
                        x: 50,
                        y: 50,
                        comment: pinDraft.trim() || `${activeTool} pin (keyboard)`,
                      },
                    ]);
                    setPinDraft("");
                  }
                }}
              >
                {liveHref ? (
                  <iframe
                    src={liveHref}
                    title={v.title}
                    sandbox="allow-scripts allow-forms"
                    className="p12-variant-iframe"
                  />
                ) : (
                  <div
                    className="p12-variant-mockup"
                    style={{ background: v.surface, borderRadius: v.radius, borderColor: `${v.accent}55` }}
                  >
                    <div className="p12-mock-nav">
                      <span className="p12-mock-dot" style={{ background: v.accent }} />
                      <span>V{v.index} Workspace</span>
                      <span className="mono-tag">/__bf-variant/{v.index}</span>
                    </div>
                    <div className="p12-mock-cards">
                      <div className="p12-mock-card" style={{ borderRadius: v.radius }}>
                        Metric KPI
                      </div>
                      <div className="p12-mock-card" style={{ borderRadius: v.radius }}>
                        Action Panel
                      </div>
                    </div>
                  </div>
                )}

                {tilePins.map((p, idx) => (
                  <span
                    key={p.id}
                    className="p12-pin-marker"
                    style={{ left: `${p.x}%`, top: `${p.y}%` }}
                    title={`${p.tool}: ${p.comment}`}
                  >
                    {idx + 1}
                  </span>
                ))}
              </div>

              {/* Per-tile Cross-Tab Mix pills */}
              <div className="p12-mix-chip-row">
                {MIX_ASPECTS.map((aspect) => {
                  const active = mixSelections.some((m) => m.variantIndex === v.index && m.aspect === aspect);
                  return (
                    <button
                      key={aspect}
                      type="button"
                      className={`p12-mix-chip ${active ? "active" : ""}`}
                      onClick={() => toggleMix(v.index, aspect)}
                    >
                      {active ? "✓ " : "+ "}
                      {aspect}
                    </button>
                  );
                })}
              </div>
            </div>
          );
        })}
      </div>

      {/* Cross-Tab Mix & Lock Bar */}
      <div className="p12-mix-lock-bar">
        <div className="p12-mix-summary">
          <span className="mono-tag">Primary: V{winningVariant}</span>
          {mixSelections.map((m) => (
            <span key={`${m.variantIndex}-${m.aspect}`} className="mono-tag">
              V{m.variantIndex}: {m.aspect}
            </span>
          ))}
          {lockedDecisionId && (
            <span className="mono-tag p12-locked-badge" data-locked-decision={lockedDecisionId}>
              <Lock size={10} strokeWidth={1.8} />
              <span>Locked {lockedDecisionId}</span>
            </span>
          )}
        </div>
        <div className="p12-mix-submit">
          <input
            type="text"
            className="p12-inline-input"
            value={summaryNote}
            onChange={(e) => setSummaryNote(e.target.value)}
            placeholder="Optional Mix & Lock note for Plan.md..."
            aria-label="Mix and lock summary note"
          />
          <button type="button" className="btn sm primary" disabled={locking} onClick={() => void handleLockMix()}>
            <Lock size={12} strokeWidth={1.7} />
            <span>{locking ? "Locking..." : "Mix & Lock"}</span>
          </button>
        </div>
        {errorMsg && <div className="choice-card-error">{errorMsg}</div>}
      </div>
    </div>
  );
}
