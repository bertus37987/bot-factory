import type { SelfModKind, SelfModProposalRecord } from "@bot-factory/shared";
import { Layers, RotateCcw, ShieldCheck, Upload } from "lucide-react";
import { useState, type JSX } from "react";
import { BotThinkingOrb } from "../components/BotThinkingOrb";

export interface SelfModPanelProps {
  proposals: SelfModProposalRecord[];
  onPropose: (params: {
    kind: SelfModKind;
    targetId: string;
    title: string;
    rationale: string;
    content: string;
    autoVerify: boolean;
  }) => Promise<void>;
  onVerify: (proposalId: string) => Promise<void>;
  onPromote: (proposalId: string) => Promise<void>;
  onRollback: (proposalId: string, reason?: string) => Promise<void>;
}

export function SelfModPanel(props: SelfModPanelProps): JSX.Element {
  const { proposals } = props;
  const [kind, setKind] = useState<SelfModKind>("plugin");
  const [targetId, setTargetId] = useState("clean-handoff-helper");
  const [title, setTitle] = useState("");
  const [rationale, setRationale] = useState("");
  const [content, setContent] = useState("");
  const [autoVerify, setAutoVerify] = useState(true);
  const [rollbackConfirmId, setRollbackConfirmId] = useState<string | null>(null);
  const [rollbackReason, setRollbackReason] = useState("");
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const runAction = async (fn: () => Promise<void>) => {
    if (busy) return;
    setBusy(true);
    setErrorMsg(null);
    try {
      await fn();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
      {errorMsg && <div className="inline-error">{errorMsg}</div>}
      <div className="phase3-split selfmod">
        <div className="kanban-col">
          <div className="section-eyebrow">
            <span style={{ display: "flex", alignItems: "center", gap: 6 }}>
              <Layers size={14} strokeWidth={1.6} color="var(--ink-secondary)" />
              Self-Mod Staging (Sandbox)
            </span>
            <span style={{ display: "flex", alignItems: "center", gap: 7 }}>
              {busy && <BotThinkingOrb activity="solving" size={20} />}
              <span className="mono-tag">Verifier-Gated</span>
            </span>
          </div>

          <div className="task-card">
            <div className="subview-tabs" style={{ alignSelf: "flex-start" }}>
              <button
                type="button"
                className={`subview-tab ${kind === "plugin" ? "active" : ""}`}
                onClick={() => {
                  setKind("plugin");
                  if (targetId === "config") setTargetId("clean-handoff-helper");
                }}
              >
                Plugin
              </button>
              <button
                type="button"
                className={`subview-tab ${kind === "config_patch" ? "active" : ""}`}
                onClick={() => {
                  setKind("config_patch");
                  setTargetId("config");
                }}
              >
                Config Patch
              </button>
            </div>
            <input
              className="field-input"
              placeholder={kind === "plugin" ? "Plugin slug (e.g. clean-handoff-helper)" : "Target ID (config)"}
              value={targetId}
              disabled={busy}
              onChange={(e) => setTargetId(e.target.value)}
            />
            <input
              className="field-input"
              placeholder="Proposal title"
              value={title}
              disabled={busy}
              onChange={(e) => setTitle(e.target.value)}
            />
            <input
              className="field-input"
              placeholder="Rationale and expected effect"
              value={rationale}
              disabled={busy}
              onChange={(e) => setRationale(e.target.value)}
            />
            <textarea
              className="field-textarea mono"
              rows={5}
              placeholder={
                kind === "plugin"
                  ? "Plugin prompt markdown (<= 4000 chars)…"
                  : 'JSON patch for config.json (e.g. {"guardrails":{"maxDebateRounds":4}})'
              }
              value={content}
              disabled={busy}
              onChange={(e) => setContent(e.target.value)}
            />

            <label
              style={{
                display: "flex",
                alignItems: "center",
                gap: 8,
                padding: "6px 8px",
                borderRadius: "var(--radius-sm)",
                background: "var(--bg-surface)",
                border: "var(--hairline)",
                cursor: "pointer",
                fontSize: "var(--text-xs)",
                color: "var(--ink-secondary)",
              }}
            >
              <input
                type="checkbox"
                checked={autoVerify}
                disabled={busy}
                onChange={(e) => setAutoVerify(e.target.checked)}
                style={{ accentColor: "var(--accent-orange)" }}
              />
              <span>Auto-verify in fresh cross-family session immediately after staging</span>
            </label>

            <button
              type="button"
              className="btn sm primary"
              disabled={busy || !targetId.trim() || !title.trim() || !rationale.trim() || !content.trim()}
              onClick={() => {
                const payload = {
                  kind,
                  targetId: targetId.trim(),
                  title: title.trim(),
                  rationale: rationale.trim(),
                  content,
                  autoVerify,
                };
                void runAction(async () => {
                  await props.onPropose(payload);
                  setTitle("");
                  setRationale("");
                  setContent("");
                });
              }}
            >
              {autoVerify ? "Stage in Sandbox & Verify" : "Stage in Sandbox"}
            </button>
          </div>
        </div>

        <div className="kanban-col">
          <div className="section-eyebrow">
            <span>Self-Mod Pipeline ({proposals.length})</span>
            <span className="mono-tag">Stage → Verify → Promote → Rollback</span>
          </div>

          {proposals.length === 0 && (
            <div style={{ fontSize: "var(--text-xs)", color: "var(--ink-muted)", padding: 6 }}>
              No self-modification proposals yet. Every proposal is isolated in <code>system/staging/</code> and
              checked by the independent verifier before promotion.
            </div>
          )}

          {proposals.map((p) => {
            const confirmingRollback = rollbackConfirmId === p.id;
            return (
              <div key={p.id} className="task-card">
                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", gap: 6 }}>
                  <span style={{ fontWeight: 600, fontSize: "var(--text-sm)" }}>{p.title}</span>
                  <span
                    className={`pill ${
                      p.status === "promoted" || p.status === "verified"
                        ? "success"
                        : p.status === "rejected"
                          ? "danger"
                          : p.status === "rolled_back"
                            ? "warning"
                            : "active"
                    }`}
                  >
                    {p.status}
                  </span>
                </div>
                <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                  <span className="mono-tag">{p.kind}</span>
                  <span className="mono-tag">{p.targetId}</span>
                  <span className="mono-tag">sha256:{p.contentSha256.slice(0, 10)}</span>
                </div>
                <div style={{ fontSize: "var(--text-xs)", color: "var(--ink-muted)" }}>{p.rationale}</div>
                <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                  <span className="mono-tag" title={p.stagingPath}>
                    stage: {p.stagingPath.split(/[/\\]/).slice(-2).join("/")}
                  </span>
                  <span className="mono-tag" title={p.livePath}>
                    live: {p.livePath.split(/[/\\]/).slice(-2).join("/")}
                  </span>
                  {p.backupPath && (
                    <span className="mono-tag" title={p.backupPath}>
                      backup: ready
                    </span>
                  )}
                </div>
                {p.verificationSummary && (
                  <div style={{ fontSize: "var(--text-xs)", color: "var(--ink-primary)" }}>
                    Verifier: {p.verificationSummary}
                  </div>
                )}

                {confirmingRollback && (
                  <div
                    style={{
                      padding: "8px 9px",
                      borderRadius: "var(--radius-sm)",
                      background: "var(--status-warning-bg)",
                      border: "1px solid var(--status-warning-border)",
                      display: "flex",
                      flexDirection: "column",
                      gap: 6,
                    }}
                  >
                    <span style={{ fontSize: "var(--text-2xs)", color: "var(--status-warning-ink)", fontWeight: 500 }}>
                      Confirm rollback for "{p.title}"? This restores the pre-promotion backup.
                    </span>
                    <input
                      className="field-input"
                      placeholder="Optional rollback reason…"
                      value={rollbackReason}
                      disabled={busy}
                      onChange={(e) => setRollbackReason(e.target.value)}
                    />
                    <div style={{ display: "flex", gap: 6 }}>
                      <button
                        type="button"
                        className="btn xs danger"
                        disabled={busy}
                        onClick={() => {
                          const reasonArg = rollbackReason.trim() || undefined;
                          void runAction(async () => {
                            await props.onRollback(p.id, reasonArg);
                            setRollbackConfirmId(null);
                            setRollbackReason("");
                          });
                        }}
                      >
                        Confirm Rollback
                      </button>
                      <button
                        type="button"
                        className="btn xs"
                        disabled={busy}
                        onClick={() => {
                          setRollbackConfirmId(null);
                          setRollbackReason("");
                        }}
                      >
                        Cancel
                      </button>
                    </div>
                  </div>
                )}

                <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                  {(p.status === "staged" || p.status === "rejected") && (
                    <button
                      type="button"
                      className="btn sm"
                      disabled={busy}
                      onClick={() => void runAction(() => props.onVerify(p.id))}
                    >
                      <ShieldCheck size={12} strokeWidth={1.6} />
                      <span>Verify (Fresh)</span>
                    </button>
                  )}
                  {p.status === "verified" && (
                    <button
                      type="button"
                      className="btn sm primary"
                      disabled={busy}
                      onClick={() => void runAction(() => props.onPromote(p.id))}
                    >
                      <Upload size={12} strokeWidth={1.6} />
                      <span>Promote (with Backup)</span>
                    </button>
                  )}
                  {p.status === "promoted" && !confirmingRollback && (
                    <button
                      type="button"
                      className="btn sm danger"
                      disabled={busy}
                      onClick={() => {
                        setRollbackConfirmId(p.id);
                        setRollbackReason("");
                      }}
                    >
                      <RotateCcw size={12} strokeWidth={1.6} />
                      <span>Rollback</span>
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}
