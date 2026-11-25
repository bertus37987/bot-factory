import { Lock } from "lucide-react";
import type { JSX } from "react";
import { BotAvatar } from "./components/BotAvatars";
import { BotThinkingOrb } from "./components/BotThinkingOrb";

interface AuthUnlockGateProps {
  unlockToken: string;
  unlockBusy: boolean;
  unlockError: string | null;
  onTokenChange: (value: string) => void;
  onBusyChange: (busy: boolean) => void;
  onErrorChange: (error: string | null) => void;
  onUnlock: (token: string) => Promise<void>;
}

export function AuthUnlockGate({
  unlockToken,
  unlockBusy,
  unlockError,
  onTokenChange,
  onBusyChange,
  onErrorChange,
  onUnlock,
}: AuthUnlockGateProps): JSX.Element {
  return (
    <div className="auth-gate-backdrop">
      <div className="auth-gate-card" role="dialog" aria-label="Unlock Bot-Factory Studio">
        <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
          <BotAvatar role="orchestrator" size={40} />
          <div>
            <h1 style={{ margin: 0, fontSize: "var(--text-lg)", fontWeight: 600 }}>
              Unlock Bot-Factory Studio
            </h1>
            <div style={{ fontSize: "var(--text-xs)", color: "var(--ink-muted)" }}>
              Local loopback authentication required (127.0.0.1)
            </div>
          </div>
        </div>
        <p style={{ margin: 0, fontSize: "var(--text-xs)", color: "var(--ink-secondary)", lineHeight: 1.5 }}>
          Paste your session token from <code className="md-inline-code">~/bot-factory/system/.daemon-token</code>{" "}
          or launch via <code className="md-inline-code">bun run dev</code> to authenticate automatically.
        </p>
        {unlockError && <div className="inline-error">{unlockError}</div>}
        <form
          className="auth-gate-form"
          onSubmit={async (e) => {
            e.preventDefault();
            if (unlockBusy) return;
            onBusyChange(true);
            onErrorChange(null);
            try {
              await onUnlock(unlockToken);
              onTokenChange("");
            } catch (err) {
              onErrorChange(err instanceof Error ? err.message : String(err));
            } finally {
              onBusyChange(false);
            }
          }}
        >
          <input
            type="password"
            className="field-input"
            placeholder="bf_…"
            autoFocus
            value={unlockToken}
            onChange={(e) => onTokenChange(e.target.value)}
          />
          <button type="submit" className="btn primary" disabled={unlockBusy || !unlockToken.trim()}>
            <Lock size={13} strokeWidth={1.7} />
            <span>{unlockBusy ? "Unlocking…" : "Unlock Studio"}</span>
          </button>
        </form>
      </div>
    </div>
  );
}

export function HydrationShell(): JSX.Element {
  return (
    <div className="app-shell-v3">
      <div className="hydration-shell">
        <BotThinkingOrb activity="connecting" size={32} label="Connecting to local daemon…" />
        <div style={{ fontWeight: 500, color: "var(--ink-primary)" }}>
          Connecting to Bot-Factory Daemon…
        </div>
        <div className="skeleton-stack" aria-hidden="true">
          <div className="skeleton-bar" style={{ width: "86%" }} />
          <div className="skeleton-bar" style={{ width: "68%" }} />
          <div className="skeleton-bar" style={{ width: "74%" }} />
        </div>
      </div>
    </div>
  );
}
