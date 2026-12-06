import { Play, Terminal, Trash2 } from "lucide-react";
import { useState, type FormEvent, type JSX } from "react";

interface TerminalEntry {
  id: string;
  command: string;
  ok: boolean;
  exitCode: number;
  stdout: string;
  stderr: string;
  durationMs: number;
}

export interface TerminalViewProps {
  projectId: string;
}

const PRESET_COMMANDS = ["git status --short", "git log -n 5 --oneline", "bun --version"];

export function TerminalView({ projectId }: TerminalViewProps): JSX.Element {
  const [command, setCommand] = useState("");
  const [entries, setEntries] = useState<TerminalEntry[]>([]);
  const [running, setRunning] = useState(false);

  const runCommand = async (rawCmd: string) => {
    const clean = rawCmd.trim();
    if (!clean || running) return;
    setRunning(true);
    try {
      const res = await fetch(`/api/projects/${encodeURIComponent(projectId)}/terminal/exec`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ command: clean }),
      });
      const data = (await res.json()) as {
        ok?: boolean;
        exitCode?: number;
        stdout?: string;
        stderr?: string;
        durationMs?: number;
        error?: string;
      };
      setEntries((prev) => [
        ...prev,
        {
          id: `term_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          command: clean,
          ok: Boolean(data.ok),
          exitCode: typeof data.exitCode === "number" ? data.exitCode : res.ok ? 0 : 1,
          stdout: data.stdout ?? "",
          stderr: data.stderr ?? data.error ?? "",
          durationMs: data.durationMs ?? 1,
        },
      ]);
      setCommand("");
    } finally {
      setRunning(false);
    }
  };

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    void runCommand(command);
  };

  return (
    <div className="p12-view-root p12-terminal-root" data-testid="integrated-terminal-view">
      <div className="p12-toolbar">
        <div className="p12-tool-group">
          <Terminal size={13} strokeWidth={1.7} />
          <strong>Scoped Project Terminal</strong>
          {PRESET_COMMANDS.map((preset) => (
            <button
              key={preset}
              type="button"
              className="btn xs ghost"
              disabled={running}
              onClick={() => void runCommand(preset)}
            >
              {preset}
            </button>
          ))}
        </div>
        <button type="button" className="btn xs ghost" onClick={() => setEntries([])} title="Clear terminal output">
          <Trash2 size={11} strokeWidth={1.6} />
          <span>Clear</span>
        </button>
      </div>

      <div className="p12-terminal-scroll">
        {entries.length === 0 ? (
          <div className="p12-terminal-empty">
            Commands execute strictly inside the active project repository with secret scrubbing and 15s timeout protection.
          </div>
        ) : (
          entries.map((entry) => (
            <div key={entry.id} className="p12-terminal-entry" data-exit-code={entry.exitCode}>
              <div className="p12-terminal-cmd-line">
                <span className="p12-term-prompt">$</span>
                <code>{entry.command}</code>
                <span className={`mono-tag ${entry.ok ? "ok" : "err"}`}>
                  exit {entry.exitCode} · {entry.durationMs}ms
                </span>
              </div>
              {entry.stdout && <pre className="p12-terminal-out">{entry.stdout}</pre>}
              {entry.stderr && <pre className="p12-terminal-err">{entry.stderr}</pre>}
            </div>
          ))
        )}
      </div>

      <form className="p12-terminal-form" onSubmit={handleSubmit}>
        <span className="p12-term-prompt">$</span>
        <input
          type="text"
          className="p12-terminal-input"
          value={command}
          onChange={(e) => setCommand(e.target.value)}
          placeholder="Run a scoped project command (e.g. git status --short)..."
          aria-label="Scoped terminal command"
          disabled={running}
        />
        <button type="submit" className="btn xs primary" disabled={running || !command.trim()}>
          <Play size={11} strokeWidth={1.8} />
          <span>{running ? "Running..." : "Run"}</span>
        </button>
      </form>
    </div>
  );
}
