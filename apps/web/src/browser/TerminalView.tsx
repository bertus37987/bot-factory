import { Play, RotateCcw, Square, Terminal, Trash2 } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type FormEvent, type JSX } from "react";

interface PtySessionView {
  id: string;
  projectId: string;
  cwd: string;
  shell: string;
  status: "running" | "exited" | "closed";
  pid: number | null;
  cols: number;
  rows: number;
  seq: number;
  exitCode: number | null;
}

interface PtyChunk {
  seq: number;
  stream: "stdout" | "stderr" | "system";
  data: string;
  ts: number;
}

export interface TerminalViewProps {
  projectId: string;
}

const PRESET_COMMANDS = ["git status --short", "git log -n 5 --oneline", "bun --version"];

export function TerminalView({ projectId }: TerminalViewProps): JSX.Element {
  const [command, setCommand] = useState("");
  const [session, setSession] = useState<PtySessionView | null>(null);
  const [chunks, setChunks] = useState<PtyChunk[]>([]);
  const [connecting, setConnecting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const sessionIdRef = useRef<string | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const lastSeqRef = useRef(0);
  const mountedRef = useRef(true);
  const genRef = useRef(0);

  const deleteSessionBestEffort = useCallback((targetProjectId: string, sid: string) => {
    void fetch(`/api/projects/${encodeURIComponent(targetProjectId)}/terminal/sessions/${encodeURIComponent(sid)}`, {
      method: "DELETE",
    }).catch(() => {});
  }, []);

  const closeActiveSession = useCallback(async () => {
    genRef.current += 1;
    abortRef.current?.abort();
    abortRef.current = null;
    const sid = sessionIdRef.current;
    sessionIdRef.current = null;
    if (sid) {
      await fetch(`/api/projects/${encodeURIComponent(projectId)}/terminal/sessions/${encodeURIComponent(sid)}`, {
        method: "DELETE",
      }).catch(() => {});
    }
  }, [projectId]);

  const startSession = useCallback(async () => {
    await closeActiveSession();
    if (!mountedRef.current) return;
    const gen = ++genRef.current;
    const controller = new AbortController();
    abortRef.current = controller;
    setConnecting(true);
    setErrorMsg(null);
    setChunks([]);
    lastSeqRef.current = 0;

    try {
      const res = await fetch(`/api/projects/${encodeURIComponent(projectId)}/terminal/sessions`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ cols: 100, rows: 28 }),
        signal: controller.signal,
      });
      const data = (await res.json()) as { ok?: boolean; session?: PtySessionView; error?: string };
      if (!res.ok || !data.ok || !data.session) {
        throw new Error(data.error ?? `HTTP ${res.status}`);
      }
      const opened = data.session;
      // StrictMode / unmount / project-switch race guard: immediately reap orphaned daemon PTY
      if (!mountedRef.current || gen !== genRef.current || controller.signal.aborted) {
        deleteSessionBestEffort(projectId, opened.id);
        return;
      }
      sessionIdRef.current = opened.id;
      setSession(opened);

      // Subscribe to live SSE output stream with sequence resume
      void (async () => {
        let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
        try {
          const streamRes = await fetch(
            `/api/projects/${encodeURIComponent(projectId)}/terminal/sessions/${encodeURIComponent(opened.id)}/stream?afterSeq=${lastSeqRef.current}`,
            { signal: controller.signal },
          );
          if (!streamRes.ok || !streamRes.body) return;
          reader = streamRes.body.getReader();
          const decoder = new TextDecoder();
          let buf = "";
          while (!controller.signal.aborted && mountedRef.current && gen === genRef.current) {
            const { value, done } = await reader.read();
            if (done) break;
            if (!mountedRef.current || gen !== genRef.current) break;
            buf += decoder.decode(value, { stream: true });
            const frames = buf.split("\n\n");
            buf = frames.pop() ?? "";
            for (const frame of frames) {
              const dataLine = frame
                .split("\n")
                .find((l) => l.startsWith("data: "));
              if (!dataLine) continue;
              try {
                const payload = JSON.parse(dataLine.slice(6)) as {
                  kind?: string;
                  session?: PtySessionView;
                  chunk?: PtyChunk;
                  chunks?: PtyChunk[];
                };
                if (!mountedRef.current || gen !== genRef.current) break;
                if (payload.session) setSession(payload.session);
                if (payload.kind === "snapshot" && Array.isArray(payload.chunks)) {
                  const fresh = payload.chunks.filter((c) => c.seq > lastSeqRef.current);
                  if (fresh.length > 0) {
                    lastSeqRef.current = fresh[fresh.length - 1]!.seq;
                    setChunks((prev) => [...prev, ...fresh].slice(-300));
                  }
                } else if (payload.kind === "chunk" && payload.chunk) {
                  if (payload.chunk.seq > lastSeqRef.current) {
                    lastSeqRef.current = payload.chunk.seq;
                    setChunks((prev) => [...prev, payload.chunk!].slice(-300));
                  }
                }
              } catch {
                // ignore malformed SSE frame
              }
            }
          }
        } catch {
          // aborted or stream closed
        } finally {
          if (reader) {
            await reader.cancel().catch(() => {});
          }
        }
      })();
    } catch (err) {
      if (mountedRef.current && gen === genRef.current && !controller.signal.aborted) {
        setErrorMsg(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (mountedRef.current && gen === genRef.current) {
        setConnecting(false);
      }
    }
  }, [closeActiveSession, deleteSessionBestEffort, projectId]);

  useEffect(() => {
    mountedRef.current = true;
    void startSession();
    return () => {
      mountedRef.current = false;
      void closeActiveSession();
    };
  }, [startSession, closeActiveSession]);

  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [chunks.length]);

  const sendLine = async (rawCmd: string) => {
    const sid = sessionIdRef.current;
    if (!sid || !rawCmd.trim()) return;
    setErrorMsg(null);
    try {
      const res = await fetch(
        `/api/projects/${encodeURIComponent(projectId)}/terminal/sessions/${encodeURIComponent(sid)}/write`,
        {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ data: `${rawCmd}\n` }),
        },
      );
      if (!res.ok) {
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(body.error ?? `HTTP ${res.status}`);
      }
      setCommand("");
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : String(err));
    }
  };

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    void sendLine(command);
  };

  const isRunning = session?.status === "running";

  return (
    <div className="p12-view-root p12-terminal-root" data-testid="integrated-terminal-view" data-terminal-owner="true">
      <div className="p12-toolbar">
        <div className="p12-tool-group">
          <Terminal size={13} strokeWidth={1.7} />
          <strong>Interactive Project Shell</strong>
          {session && (
            <span className={`mono-tag ${isRunning ? "ok" : "err"}`}>
              {session.shell} · {session.status}
              {session.pid ? ` · pid ${session.pid}` : ""}
            </span>
          )}
          {PRESET_COMMANDS.map((preset) => (
            <button
              key={preset}
              type="button"
              className="btn xs ghost"
              disabled={!isRunning || connecting}
              onClick={() => void sendLine(preset)}
            >
              {preset}
            </button>
          ))}
        </div>
        <div className="p12-tool-group">
          <button
            type="button"
            className="btn xs ghost"
            disabled={connecting}
            onClick={() => void startSession()}
            title="Restart persistent shell session"
          >
            <RotateCcw size={11} strokeWidth={1.6} />
            <span>Restart</span>
          </button>
          {isRunning && (
            <button
              type="button"
              className="btn xs ghost"
              onClick={() => {
                void closeActiveSession().then(() =>
                  setSession((prev) => (prev ? { ...prev, status: "closed" } : prev)),
                );
              }}
              title="Terminate shell process tree"
            >
              <Square size={11} strokeWidth={1.6} />
              <span>Kill</span>
            </button>
          )}
          <button type="button" className="btn xs ghost" onClick={() => setChunks([])} title="Clear terminal output">
            <Trash2 size={11} strokeWidth={1.6} />
            <span>Clear</span>
          </button>
        </div>
      </div>

      {errorMsg && (
        <div className="inline-error" role="alert" style={{ margin: "6px 12px 0" }}>
          <span>{errorMsg}</span>
        </div>
      )}

      <div className="p12-terminal-scroll" ref={scrollRef}>
        {chunks.length === 0 ? (
          <div className="p12-terminal-empty">
            {connecting
              ? "Starting persistent project-scoped shell..."
              : "Persistent interactive shell scoped to the project repository (env scrubbed, secret-redacted output, stateful working directory)."}
          </div>
        ) : (
          <pre className="p12-terminal-out" data-testid="pty-terminal-output">
            {chunks.map((c) => (
              <span key={c.seq} className={c.stream === "stderr" ? "p12-terminal-err" : undefined}>
                {c.data}
              </span>
            ))}
          </pre>
        )}
      </div>

      <form className="p12-terminal-form" onSubmit={handleSubmit}>
        <span className="p12-term-prompt">$</span>
        <input
          type="text"
          className="p12-terminal-input"
          value={command}
          onChange={(e) => setCommand(e.target.value)}
          placeholder={isRunning ? "Send interactive stdin line to persistent shell..." : "Session closed — click Restart"}
          aria-label="Scoped terminal command"
          disabled={!isRunning || connecting}
        />
        <button type="submit" className="btn xs primary" disabled={!isRunning || connecting || !command.trim()}>
          <Play size={11} strokeWidth={1.8} />
          <span>Send</span>
        </button>
      </form>
    </div>
  );
}
