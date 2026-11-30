import type { AgentRecord, BotProfileRecord, HtirSpanRecord, ProjectRecord } from "@bot-factory/shared";
import { Activity, AlertCircle, ChevronDown, ChevronRight, RefreshCw, Search } from "lucide-react";
import { useCallback, useEffect, useMemo, useState, type JSX } from "react";
import type { TraceSummary } from "../client/useBotFactory";

export interface TraceInspectorViewProps {
  projects: ProjectRecord[];
  profiles: BotProfileRecord[];
  agents: AgentRecord[];
  activeProjectId?: string | null;
  initialTraces?: TraceSummary[];
  onFetchTraces: (opts?: { projectId?: string; profileId?: string; limit?: number }) => Promise<TraceSummary[]>;
  onFetchTraceSpans: (traceId: string) => Promise<HtirSpanRecord[]>;
  onNotifyError?: (msg: string) => void;
}

interface SpanTreeNode {
  span: HtirSpanRecord;
  depth: number;
}

function flattenSpanTree(spans: HtirSpanRecord[]): SpanTreeNode[] {
  const byId = new Map<string, HtirSpanRecord>();
  const childrenByParent = new Map<string, HtirSpanRecord[]>();
  const roots: HtirSpanRecord[] = [];

  for (const s of spans) {
    byId.set(s.id, s);
  }
  for (const s of spans) {
    if (s.parentSpanId && byId.has(s.parentSpanId)) {
      const list = childrenByParent.get(s.parentSpanId) ?? [];
      list.push(s);
      childrenByParent.set(s.parentSpanId, list);
    } else {
      roots.push(s);
    }
  }

  const sortSpans = (list: HtirSpanRecord[]) =>
    [...list].sort((a, b) => a.startTs - b.startTs);

  const out: SpanTreeNode[] = [];
  const visited = new Set<string>();

  const walk = (span: HtirSpanRecord, depth: number) => {
    if (visited.has(span.id)) return;
    visited.add(span.id);
    out.push({ span, depth });
    const kids = sortSpans(childrenByParent.get(span.id) ?? []);
    for (const k of kids) {
      walk(k, depth + 1);
    }
  };

  for (const r of sortSpans(roots)) {
    walk(r, 0);
  }
  for (const s of sortSpans(spans)) {
    if (!visited.has(s.id)) walk(s, 0);
  }
  return out;
}

function formatDuration(startTs: number, endTs: number | null): string {
  if (endTs === null) return "running";
  const ms = Math.max(0, endTs - startTs);
  if (ms < 1000) return `${ms}ms`;
  return `${(ms / 1000).toFixed(2)}s`;
}

function readRuntimeLabel(span: HtirSpanRecord): string | null {
  const attrs = span.attributes ?? {};
  const raw = attrs.runtimeKind ?? attrs.runtime;
  return typeof raw === "string" && raw.trim() ? raw.trim() : null;
}

function readErrorDetail(span: HtirSpanRecord): string | null {
  const attrs = span.attributes ?? {};
  const raw = attrs.errorMessage ?? attrs.error;
  return typeof raw === "string" && raw.trim() ? raw.trim() : null;
}

export function TraceInspectorView({
  projects,
  profiles,
  agents,
  activeProjectId,
  initialTraces = [],
  onFetchTraces,
  onFetchTraceSpans,
  onNotifyError,
}: TraceInspectorViewProps): JSX.Element {
  const [projectFilter, setProjectFilter] = useState<string>(activeProjectId ?? "");
  const [profileFilter, setProfileFilter] = useState<string>("");
  const [searchQuery, setSearchQuery] = useState("");
  const [traces, setTraces] = useState<TraceSummary[]>(initialTraces);
  const [loading, setLoading] = useState(false);
  const [expandedTraceId, setExpandedTraceId] = useState<string | null>(null);
  const [spansByTrace, setSpansByTrace] = useState<Record<string, HtirSpanRecord[]>>({});
  const [loadingTraceId, setLoadingTraceId] = useState<string | null>(null);

  useEffect(() => {
    if (initialTraces.length > 0 && traces.length === 0) {
      setTraces(initialTraces);
    }
  }, [initialTraces, traces.length]);

  const loadTraces = useCallback(async () => {
    setLoading(true);
    try {
      const list = await onFetchTraces({
        ...(projectFilter ? { projectId: projectFilter } : {}),
        ...(profileFilter ? { profileId: profileFilter } : {}),
        limit: 60,
      });
      setTraces(list);
    } catch (err) {
      onNotifyError?.(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [onFetchTraces, projectFilter, profileFilter, onNotifyError]);

  useEffect(() => {
    void loadTraces();
  }, [loadTraces]);

  const toggleTrace = async (traceId: string) => {
    if (expandedTraceId === traceId) {
      setExpandedTraceId(null);
      return;
    }
    setExpandedTraceId(traceId);
    if (spansByTrace[traceId]) return;
    setLoadingTraceId(traceId);
    try {
      const spans = await onFetchTraceSpans(traceId);
      setSpansByTrace((prev) => ({ ...prev, [traceId]: spans }));
    } catch (err) {
      onNotifyError?.(err instanceof Error ? err.message : String(err));
    } finally {
      setLoadingTraceId(null);
    }
  };

  const projectById = useMemo(() => {
    const map = new Map<string, ProjectRecord>();
    for (const p of projects) map.set(p.id, p);
    return map;
  }, [projects]);

  const profileById = useMemo(() => {
    const map = new Map<string, BotProfileRecord>();
    for (const p of profiles) map.set(p.id, p);
    return map;
  }, [profiles]);

  const agentById = useMemo(() => {
    const map = new Map<string, AgentRecord>();
    for (const a of agents) map.set(a.id, a);
    return map;
  }, [agents]);

  const visibleTraces = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return traces;
    return traces.filter((t) => {
      const root = t.rootSpan;
      const profName = root.profileId ? profileById.get(root.profileId)?.name ?? "" : "";
      const agentName = root.agentId ? agentById.get(root.agentId)?.name ?? "" : "";
      const runtime = readRuntimeLabel(root) ?? "";
      const hay = `${t.traceId} ${root.name} ${root.kind} ${profName} ${agentName} ${runtime}`.toLowerCase();
      return hay.includes(q);
    });
  }, [traces, searchQuery, profileById, agentById]);

  return (
    <div className="w6-studio-view" data-testid="trace-inspector-view">
      <div className="w6-studio-header">
        <div>
          <h2 className="w6-studio-title">HTIR Trace Waterfall</h2>
          <p className="w6-studio-subtitle">
            Hierarchical Trace &amp; Instrumentation Records across ACP, CLI, and native HTTP turns, tools, and evolutions.
          </p>
        </div>
        <div className="w6-studio-header-actions">
          <button
            type="button"
            className="btn xs"
            disabled={loading}
            onClick={() => void loadTraces()}
          >
            <RefreshCw size={12} strokeWidth={1.6} />
            <span>{loading ? "Loading…" : "Refresh"}</span>
          </button>
        </div>
      </div>

      <div className="w6-trace-filters">
        <label className="w6-search-box">
          <Search size={13} strokeWidth={1.7} />
          <input
            type="text"
            placeholder="Search traces, spans, bots, runtime…"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
          />
        </label>

        <select
          className="todo-board-select"
          aria-label="Filter traces by project"
          value={projectFilter}
          onChange={(e) => setProjectFilter(e.target.value)}
        >
          <option value="">All Projects</option>
          {projects.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>

        <select
          className="todo-board-select"
          aria-label="Filter traces by bot profile"
          value={profileFilter}
          onChange={(e) => setProfileFilter(e.target.value)}
        >
          <option value="">All Bot Profiles</option>
          {profiles.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
        </select>
      </div>

      {visibleTraces.length === 0 ? (
        <div className="w6-empty-box">
          <Activity size={18} strokeWidth={1.5} />
          <span>{loading ? "Loading HTIR traces…" : "No traces recorded yet for this filter."}</span>
        </div>
      ) : (
        <div className="w6-trace-list">
          {visibleTraces.map((trace) => {
            const root = trace.rootSpan;
            const isOpen = expandedTraceId === trace.traceId;
            const spans = spansByTrace[trace.traceId] ?? [];
            const treeNodes = isOpen ? flattenSpanTree(spans) : [];
            const traceStart = trace.startTs;
            const traceEnd = trace.endTs ?? Math.max(...spans.map((s) => s.endTs ?? s.startTs), traceStart + 1);
            const totalMs = Math.max(1, traceEnd - traceStart);
            const runtime = readRuntimeLabel(root);
            const prof = root.profileId ? profileById.get(root.profileId) : null;
            const proj = root.projectId ? projectById.get(root.projectId) : null;
            const ag = root.agentId ? agentById.get(root.agentId) : null;

            return (
              <div key={trace.traceId} className="w6-trace-card" data-testid={`trace-row-${trace.traceId}`}>
                <button
                  type="button"
                  className="w6-trace-summary-btn"
                  aria-expanded={isOpen}
                  onClick={() => void toggleTrace(trace.traceId)}
                >
                  <div className="w6-trace-summary-left">
                    {isOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                    <span className={`w6-status-dot is-${trace.status}`} title={trace.status} />
                    <span className="w6-trace-name">{root.name}</span>
                    <span className="w6-pill is-subtle">{root.kind}</span>
                    {runtime && <span className="w6-pill is-subtle">{runtime}</span>}
                    {(prof || ag) && (
                      <span className="w6-mono-meta">{prof?.name ?? ag?.name}</span>
                    )}
                    {proj && <span className="w6-mono-meta">{proj.name}</span>}
                  </div>
                  <div className="w6-trace-summary-right">
                    <span className="w6-mono-meta">{trace.spanCount} spans</span>
                    <span className="w6-mono-meta">{formatDuration(trace.startTs, trace.endTs)}</span>
                    <span className="w6-mono-meta">
                      {new Date(trace.startTs).toLocaleTimeString()}
                    </span>
                  </div>
                </button>

                {isOpen && (
                  <div className="w6-waterfall-body">
                    {loadingTraceId === trace.traceId ? (
                      <div className="w6-muted-note">Loading span waterfall…</div>
                    ) : treeNodes.length === 0 ? (
                      <div className="w6-muted-note">No child spans found.</div>
                    ) : (
                      <div className="w6-waterfall-rows">
                        {treeNodes.map(({ span, depth }) => {
                          const spanDur = Math.max(0, (span.endTs ?? traceEnd) - span.startTs);
                          const leftPct = Math.min(98, Math.max(0, ((span.startTs - traceStart) / totalMs) * 100));
                          const widthPct = Math.min(100 - leftPct, Math.max(2, (spanDur / totalMs) * 100));
                          const spanRuntime = readRuntimeLabel(span);
                          const errDetail = readErrorDetail(span);

                          return (
                            <div key={span.id} className="w6-waterfall-row">
                              <div
                                className="w6-waterfall-label"
                                style={{ paddingLeft: `${depth * 16 + 6}px` }}
                              >
                                <span className={`w6-status-dot is-${span.status}`} />
                                <span className="w6-waterfall-span-name" title={span.name}>
                                  {span.name}
                                </span>
                                <span className="w6-pill is-subtle">{span.kind}</span>
                                {spanRuntime && <span className="w6-pill is-subtle">{spanRuntime}</span>}
                                {errDetail && (
                                  <span className="w6-span-error" title={errDetail}>
                                    <AlertCircle size={11} strokeWidth={1.8} />
                                    <span>{errDetail}</span>
                                  </span>
                                )}
                              </div>
                              <div className="w6-waterfall-track-col">
                                <div className="w6-waterfall-track">
                                  <div
                                    className={`w6-waterfall-bar is-${span.status}`.trim()}
                                    style={{ left: `${leftPct}%`, width: `${widthPct}%` }}
                                    title={`${span.name}: ${formatDuration(span.startTs, span.endTs)}`}
                                  />
                                </div>
                                <span className="w6-mono-meta w6-waterfall-dur">
                                  {formatDuration(span.startTs, span.endTs)}
                                </span>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
