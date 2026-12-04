import { useEffect, useId, useRef, useState } from "react";
import type { AgentRecord, SealOrder } from "@bot-factory/shared";
import type { BotRoleKind } from "./BotAvatars";
import { PlanetAvatar } from "./PlanetAvatar";

export interface AgentProfileProps {
  name: string;
  role: BotRoleKind;
  job: string;
  status?: AgentRecord["status"];
  model?: string;
  seed: string;
  order?: SealOrder;
  monogramMode?: boolean;
  onOpenDrawer?: () => void;
}

export function AgentProfile({
  name,
  role,
  job,
  status,
  model,
  seed,
  onOpenDrawer,
}: AgentProfileProps) {
  const id = useId();
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (!open || onOpenDrawer) return;
    const dismissOutside = (e: PointerEvent | FocusEvent) => {
      if (e.target instanceof Node && !root.current?.contains(e.target)) setOpen(false);
    };
    const dismissOnEscape = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setOpen(false);
        trigger.current?.focus();
      }
    };
    document.addEventListener("pointerdown", dismissOutside);
    document.addEventListener("focusin", dismissOutside);
    document.addEventListener("keydown", dismissOnEscape);
    return () => {
      document.removeEventListener("pointerdown", dismissOutside);
      document.removeEventListener("focusin", dismissOutside);
      document.removeEventListener("keydown", dismissOnEscape);
    };
  }, [open, onOpenDrawer]);

  const handleClick = () => {
    if (onOpenDrawer) {
      setOpen(false);
      onOpenDrawer();
      return;
    }
    setOpen((prev) => !prev);
  };

  return (
    <div className="agent-profile" ref={root}>
      <button
        ref={trigger}
        type="button"
        className="agent-profile-trigger"
        aria-label={`${name} Profil`}
        aria-expanded={onOpenDrawer ? undefined : open}
        aria-controls={!onOpenDrawer && open ? id : undefined}
        title={`${name} Profil anzeigen`}
        onClick={handleClick}
      >
        <PlanetAvatar
          role={role}
          seed={seed}
          size={32}
          agentStatus={status}
          live
          decorative
        />
      </button>
      {!onOpenDrawer && open && (
        <section className="agent-profile-card" id={id} aria-label={`${name} Details`}>
          <strong>{name}</strong>
          <dl>
            <dt>Rolle</dt><dd>{job}</dd>
            <dt>Status</dt><dd>{status?.replaceAll("_", " ") ?? "Nicht verfügbar"}</dd>
            {model && <><dt>Modell</dt><dd>{model}</dd></>}
          </dl>
        </section>
      )}
    </div>
  );
}
