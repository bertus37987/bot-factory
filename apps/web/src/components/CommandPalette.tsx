import { Folder, Search } from "lucide-react";
import { useRef, type JSX } from "react";
import type { AgentRecord, ArtifactEntry, RepoFileEntry } from "@bot-factory/shared";
import { BotAvatar, resolveBotRole } from "./BotAvatars";
import { CodeTabIcon, Cube3DTabIcon, DocTabIcon, ImageTabIcon } from "./BotFactoryIcons";
import { ModalDialog } from "./ModalDialog";

export type PaletteEntry =
  | { kind: "bot"; id: string; title: string; subtitle: string; agent: AgentRecord }
  | { kind: "project"; id: string; title: string; subtitle: string; projectId: string }
  | { kind: "artifact"; id: string; title: string; subtitle: string; projectId: string; artifact: ArtifactEntry }
  | { kind: "file"; id: string; title: string; subtitle: string; projectId: string; file: RepoFileEntry };

export interface CommandPaletteProps {
  open: boolean;
  query: string;
  selectedIndex: number;
  entries: PaletteEntry[];
  onClose: () => void;
  onQueryChange: (query: string) => void;
  onSelectedIndexChange: (index: number) => void;
  onExecute: (entry: PaletteEntry) => void;
}

export function CommandPalette({
  open,
  query,
  selectedIndex,
  entries,
  onClose,
  onQueryChange,
  onSelectedIndexChange,
  onExecute,
}: CommandPaletteProps): JSX.Element {
  const inputRef = useRef<HTMLInputElement>(null);

  return (
    <ModalDialog
      open={open}
      onClose={onClose}
      ariaLabel="Schnellsuche"
      className="palette-card"
      initialFocusRef={inputRef}
    >
      <div className="palette-search-row">
        <Search size={14} strokeWidth={1.6} color="var(--ink-muted)" />
        <input
          ref={inputRef}
          className="composer-input"
          placeholder="Zu Bot, Subagent, Projekt, Artefakt oder Datei springen…"
          aria-label="Bots, Projekte, Artefakte und Dateien durchsuchen"
          value={query}
          onChange={(e) => onQueryChange(e.target.value)}
          onKeyDown={(e) => {
            if (entries.length === 0) return;
            if (e.key === "ArrowDown") {
              e.preventDefault();
              onSelectedIndexChange((selectedIndex + 1) % entries.length);
            } else if (e.key === "ArrowUp") {
              e.preventDefault();
              onSelectedIndexChange((selectedIndex - 1 + entries.length) % entries.length);
            } else if (e.key === "Enter") {
              e.preventDefault();
              const picked = entries[selectedIndex] ?? entries[0];
              if (picked) onExecute(picked);
            }
          }}
        />
        <span className="kbd-chip">Esc</span>
      </div>
      <div className="palette-list">
        {entries.length === 0 && (
          <div style={{ padding: "14px 10px", color: "var(--ink-muted)", fontSize: "var(--text-xs)" }}>
            No matching projects, bots, artifacts, or files found.
          </div>
        )}
        {entries.map((entry, idx) => {
          const isSelected = idx === selectedIndex;
          return (
            <button
              type="button"
              key={entry.id}
              className={`palette-item ${isSelected ? "selected" : ""}`}
              onMouseEnter={() => onSelectedIndexChange(idx)}
              onClick={() => onExecute(entry)}
            >
              <span style={{ display: "flex", alignItems: "center", gap: 9, minWidth: 0 }}>
                {entry.kind === "bot" ? (
                  <BotAvatar
                    role={resolveBotRole(entry.agent).role}
                    size={24}
                    active={entry.agent.status === "working"}
                    agentStatus={entry.agent.status}
                    seed={entry.agent.id}
                  />
                ) : entry.kind === "project" ? (
                  <Folder size={15} strokeWidth={1.6} color="var(--ink-muted)" />
                ) : entry.kind === "artifact" ? (
                  entry.artifact.kind === "image" ? (
                    <ImageTabIcon size={15} />
                  ) : entry.artifact.kind === "model_3d" ? (
                    <Cube3DTabIcon size={15} />
                  ) : (
                    <DocTabIcon size={15} />
                  )
                ) : (
                  <CodeTabIcon size={15} />
                )}
                <span style={{ fontWeight: 500, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                  {entry.title}
                </span>
              </span>
              <span className="mono-tag">{entry.subtitle}</span>
            </button>
          );
        })}
      </div>
    </ModalDialog>
  );
}
