import type { DecisionRecord, ProjectRecord } from "@bot-factory/shared";
import { ArrowRight, BookOpen, FileCode2, Lock, Plus, RefreshCw } from "lucide-react";
import { useMemo, useState, type JSX } from "react";
import type { RpcCommandInput } from "../client/useBotFactory";

export interface DecisionLedgerPanelProps {
  project: ProjectRecord | null;
  decisions: DecisionRecord[];
  highlightedDecisionId?: string | null;
  onSendCommand: <T = unknown>(cmd: RpcCommandInput) => Promise<T>;
  onOpenBrowserItem: (
    projectId: string,
    kind: "doc" | "image" | "model_3d" | "code" | "diff",
    target: string,
    label?: string,
  ) => void;
  onNotifyError: (msg: string) => void;
}

const CATEGORIES = ["architecture", "design", "ux", "api", "data", "security", "general"] as const;

export function DecisionLedgerPanel({
  project,
  decisions,
  highlightedDecisionId,
  onSendCommand,
  onOpenBrowserItem,
  onNotifyError,
}: DecisionLedgerPanelProps): JSX.Element {
  const [filter, setFilter] = useState<"locked" | "all">("all");
  const [creating, setCreating] = useState(false);
  const [title, setTitle] = useState("");
  const [summary, setSummary] = useState("");
  const [category, setCategory] = useState<string>("architecture");
  const [tagsRaw, setTagsRaw] = useState("");
  const [artifactSnippet, setArtifactSnippet] = useState("");
  const [userComments, setUserComments] = useState("");
  const [busy, setBusy] = useState(false);

  const [supersedingId, setSupersedingId] = useState<string | null>(null);
  const [superTitle, setSuperTitle] = useState("");
  const [superSummary, setSuperSummary] = useState("");

  const visible = useMemo(() => {
    const sorted = [...decisions].sort((a, b) => a.seqNum - b.seqNum);
    return filter === "locked" ? sorted.filter((d) => d.status === "locked") : sorted;
  }, [decisions, filter]);

  const lockedCount = useMemo(() => decisions.filter((d) => d.status === "locked").length, [decisions]);

  if (!project) {
    return (
      <div className="panel-card" data-testid="decision-ledger-empty">
        <p className="muted-copy">Select a project to inspect its canonical Decision Ledger (.botfactory/decisions.json &amp; Plan.md).</p>
      </div>
    );
  }

  const handleLock = async () => {
    const cleanTitle = title.trim();
    const cleanSummary = summary.trim();
    if (!cleanTitle || !cleanSummary) return;
    setBusy(true);
    try {
      const tags = tagsRaw
        .split(",")
        .map((t) => t.trim())
        .filter(Boolean);
      await onSendCommand({
        type: "decision.lock",
        projectId: project.id,
        title: cleanTitle,
        summary: cleanSummary,
        category,
        tags,
        sourceKind: "manual",
        artifactSnippet: artifactSnippet.trim() || undefined,
        userComments: userComments.trim() || undefined,
      });
      setTitle("");
      setSummary("");
      setTagsRaw("");
      setArtifactSnippet("");
      setUserComments("");
      setCreating(false);
    } catch (err) {
      onNotifyError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleSupersede = async (oldId: string) => {
    const cleanSummary = superSummary.trim();
    if (!cleanSummary) return;
    setBusy(true);
    try {
      await onSendCommand({
        type: "decision.supersede",
        projectId: project.id,
        decisionId: oldId,
        newTitle: superTitle.trim() || undefined,
        newSummary: cleanSummary,
      });
      setSupersedingId(null);
      setSuperTitle("");
      setSuperSummary("");
    } catch (err) {
      onNotifyError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="decision-ledger-root" data-testid="decision-ledger-panel">
      <div className="decision-ledger-header">
        <div className="decision-ledger-head">
          <h3 className="panel-heading decision-ledger-title">
            <Lock size={15} strokeWidth={1.7} aria-hidden="true" />
            <span>Enforced Decision Ledger</span>
            <span className="mono-tag">{lockedCount} locked</span>
          </h3>
          <p className="muted-copy decision-ledger-sub">
            Synced automatically to <code>.botfactory/decisions.json</code> and <code>Plan.md</code> and injected into worker briefs.
          </p>
        </div>
        <div className="decision-ledger-actions">
          <button
            type="button"
            className="btn xs"
            onClick={() => onOpenBrowserItem(project.id, "code", "Plan.md", "Plan.md")}
            title="Open Plan.md in Mini-Browser"
          >
            <BookOpen size={12} strokeWidth={1.6} />
            <span>Plan.md</span>
          </button>
          <button
            type="button"
            className="btn xs"
            onClick={() => onOpenBrowserItem(project.id, "code", ".botfactory/decisions.json", "decisions.json")}
            title="Open .botfactory/decisions.json in Mini-Browser"
          >
            <FileCode2 size={12} strokeWidth={1.6} />
            <span>decisions.json</span>
          </button>
          <button
            type="button"
            className={`btn xs ${filter === "all" ? "active-outline" : ""}`}
            onClick={() => setFilter(filter === "all" ? "locked" : "all")}
          >
            <span>{filter === "all" ? "Showing All" : "Locked Only"}</span>
          </button>
          <button
            type="button"
            className="btn xs primary"
            data-testid="decision-new-btn"
            onClick={() => setCreating((v) => !v)}
          >
            <Plus size={12} strokeWidth={1.8} />
            <span>Lock Decision</span>
          </button>
        </div>
      </div>

      {creating && (
        <div className="decision-form-card" data-testid="decision-lock-form">
          <div className="decision-form-row">
            <input
              type="text"
              className="input"
              placeholder="Decision title (e.g., Dark Glassmorphism Tokens)"
              value={title}
              onChange={(e) => setTitle(e.target.value)}
              disabled={busy}
              data-testid="decision-title-input"
            />
            <select
              className="input decision-category-select"
              value={category}
              onChange={(e) => setCategory(e.target.value)}
              disabled={busy}
              aria-label="Decision category"
            >
              {CATEGORIES.map((cat) => (
                <option key={cat} value={cat}>
                  {cat}
                </option>
              ))}
            </select>
          </div>
          <textarea
            className="input"
            rows={3}
            placeholder="Binding decision statement (workers and PR reviewers will enforce this)"
            value={summary}
            onChange={(e) => setSummary(e.target.value)}
            disabled={busy}
            data-testid="decision-summary-input"
          />
          <div className="decision-form-row">
            <input
              type="text"
              className="input"
              placeholder="Tags (comma-separated, e.g. ui, tokens, auth)"
              value={tagsRaw}
              onChange={(e) => setTagsRaw(e.target.value)}
              disabled={busy}
            />
            <input
              type="text"
              className="input"
              placeholder="Optional user comment / rationale"
              value={userComments}
              onChange={(e) => setUserComments(e.target.value)}
              disabled={busy}
            />
          </div>
          <textarea
            className="input"
            rows={2}
            placeholder="Optional locked code/token snippet"
            value={artifactSnippet}
            onChange={(e) => setArtifactSnippet(e.target.value)}
            disabled={busy}
          />
          <div className="decision-form-actions">
            <button type="button" className="btn xs" onClick={() => setCreating(false)} disabled={busy}>
              Cancel
            </button>
            <button
              type="button"
              className="btn xs primary"
              data-testid="decision-submit-btn"
              disabled={busy || !title.trim() || !summary.trim()}
              onClick={() => void handleLock()}
            >
              <Lock size={11} strokeWidth={1.8} aria-hidden="true" />
              <span>{busy ? "Locking..." : "Lock & Sync Repo"}</span>
            </button>
          </div>
        </div>
      )}

      {visible.length === 0 ? (
        <div className="decision-empty-card">
          <p className="muted-copy">
            No canonical decisions locked yet for {project.name}. Lock a decision here or ask the Main Agent to record one.
          </p>
        </div>
      ) : (
        <div className="decision-list">
          {visible.map((dec) => {
            const isHighlighted = highlightedDecisionId === dec.id;
            const isSuperseded = dec.status === "superseded";
            return (
              <article
                key={dec.id}
                data-decision-id={dec.id}
                className={`decision-card ${isSuperseded ? "superseded" : "locked"} ${isHighlighted ? "highlighted" : ""}`.trim()}
              >
                <div className="decision-card-top">
                  <div className="decision-card-meta">
                    <span className="decision-id-chip">{dec.id}</span>
                    <strong className="decision-card-title">{dec.title}</strong>
                    <span className="mono-tag">{dec.category}</span>
                    <span className={`pill ${isSuperseded ? "" : "success"}`}>
                      {isSuperseded ? `superseded -> ${dec.supersededBy ?? "?"}` : "locked"}
                    </span>
                  </div>
                  <div className="decision-card-tools">
                    <span className="mono-tag" title={`Source: ${dec.sourceKind}`}>
                      {dec.sourceKind}
                    </span>
                    {!isSuperseded && (
                      <button
                        type="button"
                        className="btn xs"
                        onClick={() => {
                          setSupersedingId(supersedingId === dec.id ? null : dec.id);
                          setSuperTitle(dec.title);
                          setSuperSummary("");
                        }}
                        title={`Supersede ${dec.id} with a newer decision`}
                      >
                        <RefreshCw size={11} strokeWidth={1.6} aria-hidden="true" />
                        <span>Supersede</span>
                      </button>
                    )}
                  </div>
                </div>

                <p className="decision-card-summary">{dec.summary}</p>

                {dec.userComments && (
                  <p className="decision-card-comment">
                    <strong>Note:</strong> {dec.userComments}
                  </p>
                )}

                {dec.artifactSnippet && (
                  <pre className="decision-card-snippet">
                    <code>{dec.artifactSnippet}</code>
                  </pre>
                )}

                {dec.tags.length > 0 && (
                  <div className="decision-card-tags">
                    {dec.tags.map((tag) => (
                      <span key={tag} className="mono-tag">
                        #{tag}
                      </span>
                    ))}
                  </div>
                )}

                {(dec.sourceMessageId || dec.sourceWidgetId || dec.sourceAnnotationId) && (
                  <div className="decision-card-provenance">
                    <span>Provenance:</span>
                    {dec.sourceMessageId && <span className="mono-tag">msg:{dec.sourceMessageId}</span>}
                    {dec.sourceWidgetId && <span className="mono-tag">widget:{dec.sourceWidgetId}</span>}
                    {dec.sourceAnnotationId && <span className="mono-tag">ann:{dec.sourceAnnotationId}</span>}
                    <button
                      type="button"
                      className="btn xs ghost"
                      onClick={() => onOpenBrowserItem(project.id, "code", "Plan.md", "Plan.md")}
                    >
                      <span>View in Plan.md</span>
                      <ArrowRight size={11} strokeWidth={1.6} aria-hidden="true" />
                    </button>
                  </div>
                )}

                {supersedingId === dec.id && (
                  <div className="decision-supersede-box">
                    <input
                      type="text"
                      className="input"
                      placeholder="Replacement title"
                      value={superTitle}
                      onChange={(e) => setSuperTitle(e.target.value)}
                      disabled={busy}
                      aria-label={`Replacement title superseding ${dec.id}`}
                    />
                    <textarea
                      className="input"
                      rows={2}
                      placeholder={`Replacement decision superseding ${dec.id}`}
                      value={superSummary}
                      onChange={(e) => setSuperSummary(e.target.value)}
                      disabled={busy}
                      aria-label={`Replacement decision body superseding ${dec.id}`}
                    />
                    <div className="decision-supersede-actions">
                      <button type="button" className="btn xs" onClick={() => setSupersedingId(null)} disabled={busy}>
                        Cancel
                      </button>
                      <button
                        type="button"
                        className="btn xs primary"
                        disabled={busy || !superSummary.trim()}
                        onClick={() => void handleSupersede(dec.id)}
                      >
                        <span>Confirm Supersede</span>
                      </button>
                    </div>
                  </div>
                )}
              </article>
            );
          })}
        </div>
      )}
    </div>
  );
}
