import { Paperclip, Wrench } from "lucide-react";
import { createContext } from "react";
import type { AttachmentDestination } from "./types";

export const AttachmentDestinations = createContext<AttachmentDestination[] | null>(null);

export interface AttachmentActionsProps {
  destinations: AttachmentDestination[] | null;
  disabled?: boolean;
  onAdd: (destinationKey?: string) => void;
  onFixNow?: () => void;
  fixNowDisabled?: boolean;
  fixNowBusy?: boolean;
  fixNowLabel?: string;
}

export function AttachmentActions({
  destinations,
  disabled,
  onAdd,
  onFixNow,
  fixNowDisabled,
  fixNowBusy,
  fixNowLabel = "Fix Now",
}: AttachmentActionsProps) {
  const hasDestinations = destinations === null || destinations.length > 0;
  if (!hasDestinations && !onFixNow) {
    return <span className="attachment-unavailable">Open a conversation to add this.</span>;
  }

  return (
    <fieldset className="attachment-actions" aria-label="Attachment and fix actions">
      {onFixNow && (
        <button
          type="button"
          className="btn xs primary attachment-fix-now"
          data-testid="attachment-fix-now-btn"
          disabled={fixNowDisabled ?? disabled ?? fixNowBusy}
          onClick={onFixNow}
          title="Create a grounded annotation and dispatch an immediate fix"
        >
          <Wrench size={13} />
          <span>{fixNowBusy ? "Sending..." : fixNowLabel}</span>
        </button>
      )}
      {hasDestinations ? (
        (destinations ?? [{ key: undefined, label: "Draft" }]).map(({ key, label }) => (
          <button
            key={key ?? "chat"}
            type="button"
            className="btn xs attachment-action"
            data-testid="attachment-add-draft-btn"
            disabled={disabled}
            onClick={() => onAdd(key)}
            title={`Add to ${label} draft without sending`}
          >
            <Paperclip size={13} />
            <span>Add to {label}</span>
          </button>
        ))
      ) : (
        <span className="attachment-unavailable">Open a conversation to add to draft.</span>
      )}
    </fieldset>
  );
}
