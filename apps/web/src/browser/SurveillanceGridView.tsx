import { Activity, Eye, Maximize2, Plus, RefreshCw, Terminal, Trash2 } from "lucide-react";
import { useCallback, useEffect, useState, type JSX } from "react";

interface SurveillanceTile {
  id: string;
  projectId: string | null;
  label: string;
  url: string;
  fps: number;
  status: "streaming" | "paused" | "error";
  focused: boolean;
  frameSeq: number;
  lastFrameAt: number;
  lastFrameSvgDataUrl: string;
  consoleLogs: Array<{ ts: number; level: string; text: string }>;
  networkLogs: Array<{ ts: number; method: string; url: string; status: number; durationMs: number }>;
}

export interface SurveillanceGridViewProps {
  projectId: string | null;
}

export function SurveillanceGridView({ projectId }: SurveillanceGridViewProps): JSX.Element {
  const [sessions, setSessions] = useState<SurveillanceTile[]>([]);
  const [focusedId, setFocusedId] = useState<string | null>(null);
  const [showDevToolsId, setShowDevToolsId] = useState<string | null>(null);
  const [newLabel, setNewLabel] = useState("App Preview");
  const [newUrl, setNewUrl] = useState("http://127.0.0.1:3000");
  const [fps, setFps] = useState(1);
  const [busy, setBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const refresh = useCallback(async () => {
    const res = await fetch("/api/browser/sessions");
    if (!res.ok) return;
    const data = (await res.json()) as { sessions?: SurveillanceTile[] };
    if (Array.isArray(data.sessions)) {
      setSessions(data.sessions);
    }
  }, []);

  useEffect(() => {
    void refresh().catch(() => {});
  }, [refresh]);

  const handleAddTile = async () => {
    if (busy) return;
    setBusy(true);
    setErrorMsg(null);
    try {
      const res = await fetch("/api/browser/sessions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ projectId, label: newLabel, url: newUrl, fps }),
      });
      const data = (await res.json()) as { ok?: boolean; error?: string };
      if (!res.ok || !data.ok) throw new Error(data.error ?? `failed_${res.status}`);
      await refresh();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleProbe = async (id: string) => {
    await fetch(`/api/browser/sessions/${encodeURIComponent(id)}/probe`, { method: "POST" });
    await refresh();
  };

  const handleFocus = async (id: string) => {
    const next = focusedId === id ? null : id;
    setFocusedId(next);
    if (next) {
      await fetch(`/api/browser/sessions/${encodeURIComponent(id)}/focus`, { method: "POST" });
      await refresh();
    }
  };

  const handleRemove = async (id: string) => {
    await fetch(`/api/browser/sessions/${encodeURIComponent(id)}`, { method: "DELETE" });
    if (focusedId === id) setFocusedId(null);
    await refresh();
  };

  const visible = focusedId ? sessions.filter((s) => s.id === focusedId) : sessions;

  return (
    <div className="p12-view-root" data-testid="surveillance-grid-view">
      <div className="p12-toolbar" role="toolbar" aria-label="Surveillance controls">
        <div className="p12-tool-group">
          <Activity size={13} strokeWidth={1.7} />
          <strong>Low-FPS Surveillance Grid</strong>
          <span className="mono-tag">{sessions.length}/6 tiles</span>
        </div>
        <div className="p12-tool-group">
          <input
            type="text"
            className="p12-inline-input is-narrow"
            value={newLabel}
            onChange={(e) => setNewLabel(e.target.value)}
            placeholder="Tile label"
            aria-label="Surveillance tile label"
          />
          <input
            type="text"
            className="p12-inline-input"
            value={newUrl}
            onChange={(e) => setNewUrl(e.target.value)}
            placeholder="http://127.0.0.1:3000"
            aria-label="Surveillance loopback URL"
          />
          <select
            className="p12-fps-select"
            value={fps}
            onChange={(e) => setFps(Number(e.target.value))}
            aria-label="Surveillance FPS"
          >
            <option value={0.5}>0.5 FPS</option>
            <option value={1}>1 FPS</option>
            <option value={2}>2 FPS</option>
          </select>
          <button type="button" className="btn xs primary" disabled={busy} onClick={() => void handleAddTile()}>
            <Plus size={11} strokeWidth={1.8} />
            <span>Add Tile</span>
          </button>
        </div>
      </div>

      {errorMsg && (
        <div className="choice-card-error" role="alert">
          {errorMsg}
        </div>
      )}

      <div className={`p12-surv-grid ${focusedId ? "focused" : ""}`.trim()} aria-busy={busy}>
        {visible.length === 0 ? (
          <div className="p12-empty-state">
            <Eye size={20} strokeWidth={1.5} />
            <span>Add a loopback preview URL above to monitor live low-FPS tiles and DevTools logs.</span>
          </div>
        ) : (
          visible.map((s) => (
            <div key={s.id} className="p12-surv-tile" data-surv-id={s.id}>
              <div className="p12-tile-head">
                <div className="p12-tile-identity">
                  <span className={`p12-status-dot is-${s.status}`} aria-hidden="true" />
                  <div>
                    <strong>{s.label}</strong>
                    <div className="p12-tile-sub">
                      <span>{s.url}</span>
                      <span>{s.fps} FPS</span>
                      <span>frame {s.frameSeq}</span>
                    </div>
                  </div>
                </div>
                <div className="p12-tile-actions">
                  <span className={`p12-status-chip is-${s.status}`} role="status">
                    {s.status}
                  </span>
                  <button
                    type="button"
                    className="btn xs ghost"
                    aria-label={`Refresh frame for ${s.label}`}
                    onClick={() => void handleProbe(s.id)}
                  >
                    <RefreshCw size={11} strokeWidth={1.6} />
                  </button>
                  <button
                    type="button"
                    className={`btn xs ${showDevToolsId === s.id ? "primary" : "ghost"}`}
                    aria-pressed={showDevToolsId === s.id}
                    aria-label={`Toggle DevTools logs for ${s.label}`}
                    onClick={() => setShowDevToolsId(showDevToolsId === s.id ? null : s.id)}
                  >
                    <Terminal size={11} strokeWidth={1.6} />
                  </button>
                  <button
                    type="button"
                    className="btn xs ghost"
                    aria-pressed={focusedId === s.id}
                    aria-label={`Focus tile ${s.label}`}
                    onClick={() => void handleFocus(s.id)}
                  >
                    <Maximize2 size={11} strokeWidth={1.6} />
                  </button>
                  <button
                    type="button"
                    className="btn xs ghost"
                    aria-label={`Close tile ${s.label}`}
                    onClick={() => void handleRemove(s.id)}
                  >
                    <Trash2 size={11} strokeWidth={1.6} />
                  </button>
                </div>
              </div>
              <img src={s.lastFrameSvgDataUrl} alt={`${s.label} frame ${s.frameSeq}`} className="p12-surv-frame-img" />
              {showDevToolsId === s.id && (
                <div className="p12-devtools-panel">
                  <div className="p12-devtools-col">
                    <strong>Console ({s.consoleLogs.length})</strong>
                    <ul className="p12-log" role="log" aria-live="off" aria-label={`${s.label} console logs`}>
                      {s.consoleLogs.slice(-5).map((c, idx) => (
                        <li key={`${c.ts}-${idx}`} className="mono-tag">
                          [{c.level}] {c.text}
                        </li>
                      ))}
                    </ul>
                  </div>
                  <div className="p12-devtools-col">
                    <strong>Network ({s.networkLogs.length})</strong>
                    <ul className="p12-log" role="log" aria-live="off" aria-label={`${s.label} network logs`}>
                      {s.networkLogs.slice(-5).map((n, idx) => (
                        <li key={`${n.ts}-${idx}`} className="mono-tag">
                          {n.method} {n.status} ({n.durationMs}ms)
                        </li>
                      ))}
                    </ul>
                  </div>
                </div>
              )}
            </div>
          ))
        )}
      </div>
    </div>
  );
}
