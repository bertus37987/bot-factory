import { useEffect, useId, useRef, useState } from "react";
import type { AgentRecord, SealOrder } from "@bot-factory/shared";
import { type BotRoleKind, mapBotRoleToSealOrder } from "./BotAvatars";
import { BotSeal, mapAgentStatusToSealState } from "./seals/BotSeal";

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
  order,
  monogramMode = false,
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

  const resolvedOrder = order ?? mapBotRoleToSealOrder(role);
  const sealState = mapAgentStatusToSealState(status);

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
        aria-label={`${name} profile`}
        aria-expanded={onOpenDrawer ? undefined : open}
        aria-controls={!onOpenDrawer && open ? id : undefined}
        title={`View ${name} profile`}
        onClick={handleClick}
      >
        <BotSeal
          order={resolvedOrder}
          seed={seed}
          name={name}
          roleLabel={job}
          state={sealState}
          size={32}
          monogramMode={monogramMode}
          decorative
        />
      </button>
      {!onOpenDrawer && open && (
        <section className="agent-profile-card" id={id} aria-label={`${name} details`}>
          <strong>{name}</strong>
          <dl>
            <dt>Role</dt><dd>{job}</dd>
            <dt>Status</dt><dd>{status?.replaceAll("_", " ") ?? "Unavailable"}</dd>
            {model && <><dt>Model</dt><dd>{model}</dd></>}
          </dl>
        </section>
      )}
    </div>
  );
}
