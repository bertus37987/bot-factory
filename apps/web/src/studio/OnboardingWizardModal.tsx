import { CheckCircle2, Cpu, GitMerge, ShieldCheck, Sparkles, X } from "lucide-react";
import { useEffect, useRef, useState, type JSX } from "react";
import type { MergeAuthorityMode } from "@bot-factory/shared";

/**
 * Shape of `/api/system/profile` as returned by the daemon. The persisted
 * profile in `system/profile.json` is authored by `machineProfile.ts`, so the
 * field names here mirror `MachineProfile` exactly. The optional legacy fields
 * keep a profile written by an older daemon build readable.
 */
interface WizardHostInfo {
  platform: string;
  arch: string;
  cpuCount: number;
  totalRamGb?: number;
  totalMemoryGb?: number;
  totalMemGb?: number;
}

interface WizardHarnessInfo {
  id: string;
  label: string;
  installed: boolean;
  resolvedPath?: string | null;
  binaryPath?: string | null;
}

interface WizardProfilePayload {
  host: WizardHostInfo;
  harnesses: WizardHarnessInfo[];
  recommendations: {
    maxConcurrentPeers: number;
    maxSubagentsPerPeer: number;
    tier: string;
  };
}

export interface OnboardingWizardModalProps {
  open: boolean;
  onClose: () => void;
  onApplyRecommendedConcurrency: () => Promise<void>;
  onSelectDefaultMergeMode?: (mode: MergeAuthorityMode) => Promise<void>;
  onOpenSettings: () => void;
}

const STEPS: ReadonlyArray<{ title: string }> = [
  { title: "Hardware" },
  { title: "Keys" },
  { title: "Merge authority" },
];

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

/** RAM in GB, tolerant of the legacy field names older daemon builds persisted. */
function readRamGb(host: WizardHostInfo | null | undefined): number | null {
  if (!host) return null;
  for (const value of [host.totalRamGb, host.totalMemoryGb, host.totalMemGb]) {
    if (typeof value === "number" && Number.isFinite(value) && value > 0) return Math.round(value);
  }
  return null;
}

function readHarnessPath(harness: WizardHarnessInfo): string | null {
  return harness.resolvedPath ?? harness.binaryPath ?? null;
}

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
    return () => {
      cancelled = true;
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    cardRef.current?.focus();
    const onKeyDown = (event: KeyboardEvent) => {
      const node = cardRef.current;
      if (event.key === "Escape") {
        if (applying) return;
        event.preventDefault();
        onClose();
        return;
      }
      if (event.key !== "Tab" || !node) return;
      const focusables = Array.from(
        node.querySelectorAll<HTMLElement>(
          'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
        ),
      );
      if (focusables.length === 0) return;
      const first = focusables[0];
      const last = focusables[focusables.length - 1];
      const active = document.activeElement;
      if (!event.shiftKey && active === last) {
        event.preventDefault();
        first.focus();
      } else if (event.shiftKey && (active === first || active === node)) {
        event.preventDefault();
        last.focus();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose, applying]);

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

  const ramGb = readRamGb(profile?.host);
  const goToStep = (next: 0 | 1 | 2) => setStep(next);

  return (
    <div className="modal-backdrop" role="presentation" data-testid="onboarding-wizard-modal">
      <div
        ref={cardRef}
        className="modal-card wizard-modal-card"
        role="dialog"
        aria-modal="true"
        aria-label="Bot Factory First-Run Setup Wizard"
        tabIndex={-1}
      >
        <div className="modal-header wizard-header">
          <div className="wizard-title-row">
            <Sparkles size={16} strokeWidth={1.8} aria-hidden="true" />
            <strong className="wizard-title">Welcome to Bot Factory</strong>
          </div>
          <button type="button" className="btn xs ghost" aria-label="Skip setup wizard" onClick={finishWizard}>
            <X size={14} aria-hidden="true" />
          </button>
        </div>

        <ol className="wizard-steps" aria-label="Setup steps">
          {STEPS.map((item, index) => (
            <li key={item.title}>
              <button
                type="button"
                className={`wizard-step-pill ${index === step ? "active" : ""} ${index < step ? "done" : ""}`}
                aria-current={index === step ? "step" : undefined}
                onClick={() => goToStep(index as 0 | 1 | 2)}
              >
                {item.title}
              </button>
            </li>
          ))}
        </ol>

        <div className="modal-body wizard-body">
          {errorMsg && (
            <div className="inline-error" role="alert">
              <span>{errorMsg}</span>
            </div>
          )}

          {step === 0 && (
            <section className="wizard-section">
              <div className="wizard-section-title">
                <Cpu size={15} strokeWidth={1.7} aria-hidden="true" />
                <strong>Hardware &amp; installed agent harnesses</strong>
              </div>
              {profile ? (
                <>
                  <div className="wizard-hw-grid">
                    <div className="wizard-hw-card">
                      <span className="wizard-hw-label">CPUs</span>
                      <strong className="wizard-hw-value">{profile.host.cpuCount}</strong>
                    </div>
                    <div className="wizard-hw-card">
                      <span className="wizard-hw-label">RAM</span>
                      <strong className="wizard-hw-value">{ramGb === null ? "Unknown" : `${ramGb} GB`}</strong>
                    </div>
                    <div className="wizard-hw-card">
                      <span className="wizard-hw-label">Recommended tier</span>
                      <strong className="wizard-hw-value">{profile.recommendations.tier}</strong>
                    </div>
                  </div>

                  <p className="wizard-copy">
                    {profile.host.platform}/{profile.host.arch} · {profile.recommendations.maxConcurrentPeers}{" "}
                    parallel peers · {profile.recommendations.maxSubagentsPerPeer} subagents per peer.
                  </p>

                  <div className="wizard-harness-list">
                    {profile.harnesses.map((harness) => (
                      <div key={harness.id} className="wizard-harness-row" data-harness-id={harness.id}>
                        <span className="wizard-harness-label">{harness.label}</span>
                        <span className={`pill ${harness.installed ? "success" : ""}`}>
                          {harness.installed ? "Detected" : "Not found"}
                        </span>
                        {readHarnessPath(harness) && (
                          <span className="mono-tag" title={readHarnessPath(harness) ?? undefined}>
                            {readHarnessPath(harness)}
                          </span>
                        )}
                      </div>
                    ))}
                  </div>

                  <div className="wizard-actions">
                    <button
                      type="button"
                      className="btn sm primary"
                      disabled={applying || appliedConcurrency}
                      onClick={() => void handleApplyConcurrency()}
                    >
                      {appliedConcurrency ? (
                        <>
                          <CheckCircle2 size={13} aria-hidden="true" />
                          <span>Recommended Concurrency Applied</span>
                        </>
                      ) : (
                        <span>Apply Recommended Concurrency</span>
                      )}
                    </button>
                  </div>
                </>
              ) : (
                <p className="wizard-copy">Probing local machine profile and CLI harnesses...</p>
              )}
            </section>
          )}

          {step === 1 && (
            <section className="wizard-section">
              <div className="wizard-section-title">
                <ShieldCheck size={15} strokeWidth={1.7} aria-hidden="true" />
                <strong>Provider keys &amp; safety guardrails</strong>
              </div>
              <p className="wizard-copy">
                Bot Factory keeps API keys isolated inside local <code>secrets.env</code>, scrubs every log and trace
                boundary, and gates costly model swaps or bot firing behind explicit approval cards by default.
              </p>
              <div className="wizard-actions">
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
            </section>
          )}

          {step === 2 && (
            <section className="wizard-section">
              <div className="wizard-section-title">
                <GitMerge size={15} strokeWidth={1.7} aria-hidden="true" />
                <strong>PR merge authority mode</strong>
              </div>
              <div className="wizard-merge-list" role="radiogroup" aria-label="PR merge authority mode">
                {MERGE_MODES.map((opt) => (
                  <label
                    key={opt.mode}
                    className={`wizard-merge-option ${mergeMode === opt.mode ? "active" : ""}`}
                  >
                    <input
                      type="radio"
                      name="onboarding-merge-mode"
                      checked={mergeMode === opt.mode}
                      onChange={() => setMergeMode(opt.mode)}
                    />
                    <span className="wizard-merge-copy">
                      <strong>{opt.title}</strong>
                      <span className="wizard-merge-desc">{opt.desc}</span>
                    </span>
                  </label>
                ))}
              </div>
            </section>
          )}
        </div>

        <div className="modal-footer wizard-footer">
          <button type="button" className="btn sm ghost" onClick={finishWizard}>
            Skip
          </button>
          <div className="wizard-footer-actions">
            {step > 0 && (
              <button
                type="button"
                className="btn sm"
                onClick={() => setStep((current) => (current > 0 ? ((current - 1) as 0 | 1 | 2) : current))}
              >
                Back
              </button>
            )}
            {step < 2 ? (
              <button
                type="button"
                className="btn sm primary"
                onClick={() => setStep((current) => ((current + 1) as 0 | 1 | 2))}
              >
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
