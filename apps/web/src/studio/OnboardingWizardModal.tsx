import { CheckCircle2, Cpu, GitMerge, ShieldCheck, Sparkles, X } from "lucide-react";
import { useEffect, useRef, useState, type JSX } from "react";
import type { MergeAuthorityMode } from "@bot-factory/shared";

interface WizardProfilePayload {
  host: { platform: string; arch: string; cpuCount: number; totalMemoryGb: number };
  harnesses: Array<{ id: string; label: string; installed: boolean; binaryPath: string | null }>;
  recommendations: {
    maxConcurrentPeers: number;
    maxSubagentsPerPeer: number;
    tier: string;
    rationale: string;
  };
}

export interface OnboardingWizardModalProps {
  open: boolean;
  onClose: () => void;
  onApplyRecommendedConcurrency: () => Promise<void>;
  onSelectDefaultMergeMode?: (mode: MergeAuthorityMode) => Promise<void>;
  onOpenSettings: () => void;
}

const MERGE_MODES: Array<{ mode: MergeAuthorityMode; title: string; desc: string }> = [
  {
    mode: "review_team",
    title: "Cross-Family Review Team (Recommended)",
    desc: "Autonomous merge requires a PASS verdict from an independent cross-family verifier with all checks green.",
  },
  {
    mode: "single_bot",
    title: "Single Verifier Bot",
    desc: "Fastest solo loop: any independent verifier PASS with clean checks authorizes merge.",
  },
  {
    mode: "pm",
    title: "Project Manager Sign-Off",
    desc: "Requires both verifier PASS and explicit PM approval (bf_approve_merge) before merging.",
  },
  {
    mode: "manual",
    title: "Strict Manual Only",
    desc: "Never auto-merge; every verified task waits for your manual click in Bot Factory.",
  },
];

export function OnboardingWizardModal({
  open,
  onClose,
  onApplyRecommendedConcurrency,
  onSelectDefaultMergeMode,
  onOpenSettings,
}: OnboardingWizardModalProps): JSX.Element | null {
  const [step, setStep] = useState<0 | 1 | 2>(0);
  const [profile, setProfile] = useState<WizardProfilePayload | null>(null);
  const [applying, setApplying] = useState(false);
  const [appliedConcurrency, setAppliedConcurrency] = useState(false);
  const [mergeMode, setMergeMode] = useState<MergeAuthorityMode>("review_team");
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const cardRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    if (!open) return;
    setStep(0);
    setErrorMsg(null);
    setAppliedConcurrency(false);
    let cancelled = false;
    fetch("/api/system/profile")
      .then((r) => {
        if (!r.ok) throw new Error(`Profile probe failed (HTTP ${r.status})`);
        return r.json();
      })
      .then((data: { profile?: WizardProfilePayload } | null) => {
        if (!cancelled && data?.profile) setProfile(data.profile);
      })
      .catch((err) => {
        if (!cancelled) setErrorMsg(err instanceof Error ? err.message : "Failed to load machine profile");
      });
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !applying) {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    cardRef.current?.focus();
    return () => {
      cancelled = true;
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [open, onClose]);

  if (!open) return null;

  const finishWizard = () => {
    try {
      window.localStorage.setItem("bf.onboarding.completed", "1");
    } catch {
      // ignore storage failure
    }
    onClose();
  };

  const handleApplyConcurrency = async () => {
    setApplying(true);
    setErrorMsg(null);
    try {
      await onApplyRecommendedConcurrency();
      setAppliedConcurrency(true);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setApplying(false);
    }
  };

  const handleFinish = async () => {
    setApplying(true);
    setErrorMsg(null);
    try {
      if (onSelectDefaultMergeMode) {
        await onSelectDefaultMergeMode(mergeMode);
      }
      finishWizard();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setApplying(false);
    }
  };

  return (
    <div
      className="modal-backdrop"
      role="presentation"
      data-testid="onboarding-wizard-modal"
    >
      <div
        ref={cardRef}
        className="modal-card"
        role="dialog"
        aria-modal="true"
        aria-label="Bot Factory First-Run Setup Wizard"
        tabIndex={-1}
        style={{ maxWidth: 620 }}
      >
        <div className="modal-header">
          <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <Sparkles size={16} strokeWidth={1.8} />
            <strong>Welcome to Bot Factory v2.5</strong>
            <span className="mono-tag">Step {step + 1} / 3</span>
          </div>
          <button
            type="button"
            className="btn xs ghost"
            aria-label="Skip setup wizard"
            onClick={finishWizard}
          >
            <X size={14} />
          </button>
        </div>

        <div className="modal-body" style={{ display: "flex", flexDirection: "column", gap: 14 }}>
          {errorMsg && (
            <div className="inline-error" role="alert">
              <span>{errorMsg}</span>
            </div>
          )}

          {step === 0 && (
            <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <Cpu size={15} />
                <strong>1. Hardware &amp; Installed Agent Harnesses</strong>
              </div>
              {profile ? (
                <>
                  <p style={{ margin: 0, fontSize: "var(--text-xs)", color: "var(--ink-secondary)" }}>
                    Detected <strong>{profile.host.cpuCount} CPUs</strong>,{" "}
                    <strong>{profile.host.totalMemoryGb} GB RAM</strong> ({profile.host.platform}/{profile.host.arch}).
                    Recommended tier: <strong>{profile.recommendations.tier}</strong> (
                    {profile.recommendations.maxConcurrentPeers} parallel peers ·{" "}
                    {profile.recommendations.maxSubagentsPerPeer} subagents/peer).
                  </p>
                  <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                    {profile.harnesses.map((h) => (
                      <span
                        key={h.id}
                        className={`pill ${h.installed ? "active" : ""}`}
                        title={h.binaryPath ?? "Not detected on PATH"}
                      >
                        {h.label}: {h.installed ? "Detected" : "Not Found"}
                      </span>
                    ))}
                  </div>
                  <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                    <button
                      type="button"
                      className="btn sm primary"
                      disabled={applying || appliedConcurrency}
                      onClick={() => void handleApplyConcurrency()}
                    >
                      {appliedConcurrency ? (
                        <>
                          <CheckCircle2 size={13} />
                          <span>Recommended Concurrency Applied</span>
                        </>
                      ) : (
                        <span>Apply Recommended Concurrency</span>
                      )}
                    </button>
                  </div>
                </>
              ) : (
                <p style={{ margin: 0, fontSize: "var(--text-xs)", color: "var(--ink-muted)" }}>
                  Probing local machine profile and CLI harnesses...
                </p>
              )}
            </div>
          )}

          {step === 1 && (
            <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <ShieldCheck size={15} />
                <strong>2. Provider Keys &amp; Safety Guardrails</strong>
              </div>
              <p style={{ margin: 0, fontSize: "var(--text-xs)", color: "var(--ink-secondary)" }}>
                Bot Factory keeps API keys isolated inside local <code>secrets.env</code>, scrubs every log and trace
                boundary, and gates costly model swaps or bot firing behind explicit approval cards by default.
              </p>
              <button
                type="button"
                className="btn sm"
                onClick={() => {
                  finishWizard();
                  onOpenSettings();
                }}
              >
                Open Settings &amp; API Keys
              </button>
            </div>
          )}

          {step === 2 && (
            <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                <GitMerge size={15} />
                <strong>3. PR Merge Authority Mode</strong>
              </div>
              <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                {MERGE_MODES.map((opt) => (
                  <label
                    key={opt.mode}
                    style={{
                      display: "flex",
                      alignItems: "flex-start",
                      gap: 10,
                      padding: "8px 10px",
                      borderRadius: "var(--radius-control)",
                      border: mergeMode === opt.mode ? "1px solid var(--accent-orange)" : "var(--hairline)",
                      background: "var(--bg-surface)",
                      cursor: "pointer",
                    }}
                  >
                    <input
                      type="radio"
                      name="onboarding-merge-mode"
                      checked={mergeMode === opt.mode}
                      onChange={() => setMergeMode(opt.mode)}
                    />
                    <span style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                      <strong style={{ fontSize: "var(--text-xs)" }}>{opt.title}</strong>
                      <span style={{ fontSize: "var(--text-2xs)", color: "var(--ink-secondary)" }}>{opt.desc}</span>
                    </span>
                  </label>
                ))}
              </div>
            </div>
          )}
        </div>

        <div className="modal-footer" style={{ justifyContent: "space-between" }}>
          <button type="button" className="btn sm ghost" onClick={finishWizard}>
            Skip
          </button>
          <div style={{ display: "flex", gap: 8 }}>
            {step > 0 && (
              <button type="button" className="btn sm" onClick={() => setStep((s) => (s > 0 ? ((s - 1) as 0 | 1 | 2) : s))}>
                Back
              </button>
            )}
            {step < 2 ? (
              <button type="button" className="btn sm primary" onClick={() => setStep((s) => ((s + 1) as 0 | 1 | 2))}>
                Next
              </button>
            ) : (
              <button type="button" className="btn sm primary" disabled={applying} onClick={() => void handleFinish()}>
                Enter Bot Factory
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
