import { AtSign, Lock, Sparkles, Terminal } from "lucide-react";
import { useMemo, useState, type JSX } from "react";
import { describeSmartToken, extractSmartTokens, type SmartToken } from "./smartTokens";

export interface SmartTokenChipsProps {
  text: string;
  compact?: boolean;
  onActivateToken?: (token: SmartToken) => void;
}

export function SmartTokenChips({
  text,
  compact = false,
  onActivateToken,
}: SmartTokenChipsProps): JSX.Element | null {
  const tokens = useMemo(() => extractSmartTokens(text), [text]);
  const [inspected, setInspected] = useState<SmartToken | null>(null);

  if (tokens.length === 0) return null;

  const renderIcon = (kind: SmartToken["kind"]) => {
    if (kind === "command") return <Terminal size={10} strokeWidth={1.8} />;
    if (kind === "mention") return <AtSign size={10} strokeWidth={1.8} />;
    if (kind === "decision") return <Lock size={10} strokeWidth={1.8} />;
    return <Sparkles size={10} strokeWidth={1.8} />;
  };

  return (
    <div className={`smart-token-wrap ${compact ? "compact" : ""}`}>
      <div className="smart-token-bar">
        {tokens.map((tok) => (
          <button
            key={`${tok.kind}:${tok.value}`}
            type="button"
            className={`smart-token-chip kind-${tok.kind}`}
            data-token-kind={tok.kind}
            data-token-value={tok.value}
            title={describeSmartToken(tok)}
            onClick={() => {
              setInspected((cur) => (cur?.raw === tok.raw ? null : tok));
              onActivateToken?.(tok);
            }}
          >
            {renderIcon(tok.kind)}
            <span>{tok.raw}</span>
          </button>
        ))}
      </div>
      {inspected && (
        <div className="smart-token-popover" data-testid="smart-token-inspector">
          <strong>{inspected.raw}</strong>
          <span>{describeSmartToken(inspected)}</span>
          <button type="button" className="btn xs ghost" onClick={() => setInspected(null)}>
            Close
          </button>
        </div>
      )}
    </div>
  );
}
