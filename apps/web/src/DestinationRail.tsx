import {
  Activity,
  AlertTriangle,
  Bell,
  BookOpen,
  Brain,
  Check,
  GitBranch,
  Globe,
  Kanban,
  Layers,
  LayoutGrid,
  MessageSquare,
  Plus,
  Search,
  Settings,
  Users,
} from "lucide-react";
import { type JSX, useEffect, useRef, useState } from "react";
import type { BotsSubView } from "./bots/BotsTab";
import { BotAvatar } from "./components/BotAvatars";

interface DestinationRailProps {
  world: "chat" | "bots";
  botsSubView: BotsSubView;
  browserOpen: boolean;
  inboxOpen: boolean;
  memoryStudioOpen: boolean;
  skillStudioOpen?: boolean;
  settingsOpen: boolean;
  runningBots: number;
  inboxAlertCount: number;
  pendingEscalationsCount?: number;
  needsYouOpen?: boolean;
  permissionsPending: boolean;
  onOpenMain: () => void;
  onOpenTeams: () => void;
  onOpenBoard: () => void;
  onOpenGroupChat: () => void;
  onNewProject: () => void;
  onPrefetchTeams?: () => void;
  onToggleBrowser: () => void;
  onOpenPalette: () => void;
  onToggleInbox: () => void;
  onOpenNeedsYou?: () => void;
  onOpenMemoryStudio: () => void;
  onOpenSkillStudio?: () => void;
  onOpenSettings: () => void;
  onOpenProfile?: () => void;
  onOpenRoster?: () => void;
  onOpenTraces?: () => void;
  onOpenCheckpoints?: () => void;
  onOpenSelfMod?: () => void;
}

export function DestinationRail({
  world,
  botsSubView,
  browserOpen,
  inboxOpen,
  memoryStudioOpen,
  skillStudioOpen = false,
  settingsOpen,
  runningBots,
  inboxAlertCount,
  pendingEscalationsCount = 0,
  needsYouOpen = false,
  permissionsPending,
  onOpenMain,
  onOpenTeams,
  onOpenBoard,
  onOpenGroupChat,
  onNewProject,
  onPrefetchTeams,
  onToggleBrowser,
  onOpenPalette,
  onToggleInbox,
  onOpenNeedsYou,
  onOpenMemoryStudio,
  onOpenSkillStudio,
  onOpenSettings,
  onOpenProfile,
  onOpenRoster,
  onOpenTraces,
  onOpenCheckpoints,
  onOpenSelfMod,
}: DestinationRailProps): JSX.Element {
  const [toolsOpen, setToolsOpen] = useState(false);
  const toolsRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!toolsOpen) return;
    const onPointerDown = (e: PointerEvent) => {
      if (toolsRef.current && !toolsRef.current.contains(e.target as Node)) {
        setToolsOpen(false);
      }
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setToolsOpen(false);
    };
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [toolsOpen]);

  const needsYouCount = pendingEscalationsCount > 0 ? pendingEscalationsCount : inboxAlertCount;
  const hasSecondaryActive =
    browserOpen ||
    inboxOpen ||
    needsYouOpen ||
    memoryStudioOpen ||
    skillStudioOpen ||
    (world === "bots" &&
      (botsSubView === "roster" ||
        botsSubView === "traces" ||
        botsSubView === "checkpoints" ||
        botsSubView === "selfmod"));

  const teamsActive =
    world === "bots" &&
    (botsSubView === "teams" || botsSubView === "chat_group" || botsSubView === "chat_single");
  const boardActive = world === "bots" && botsSubView === "board";

  return (
    <nav className="icon-rail" aria-label="Hauptnavigation">
      <div className="icon-rail-top">
        <button
          type="button"
          className="rail-bf-badge"
          onClick={onOpenMain}
          title="Bot-Factory · Hauptchat"
          aria-label="Bot-Factory Hauptchat"
        >
          BF
        </button>

        <button
          type="button"
          data-testid="rail-chat-btn"
          className={`rail-icon-btn ${world === "chat" ? "active" : ""}`.trim()}
          onClick={onOpenMain}
          title="Hauptchat"
          aria-label="Hauptchat"
          aria-current={world === "chat" ? "page" : undefined}
        >
          <MessageSquare size={17} strokeWidth={1.75} aria-hidden="true" />
        </button>

        <button
          type="button"
          data-testid="rail-teams-btn"
          className={`rail-icon-btn ${teamsActive ? "active" : ""}`.trim()}
          onClick={onOpenTeams}
          onPointerEnter={onPrefetchTeams}
          onFocus={onPrefetchTeams}
          title="Engineering Teams"
          aria-label={
            runningBots > 0 ? `Engineering Teams (${runningBots} aktiv)` : "Engineering Teams"
          }
          aria-current={teamsActive ? "page" : undefined}
        >
          <Users size={17} strokeWidth={1.75} aria-hidden="true" />
          {(runningBots > 0 || needsYouCount > 0) && (
            <span
              className={`rail-dot ${needsYouCount > 0 ? "is-attention" : "is-working"}`}
              aria-hidden="true"
            />
          )}
        </button>

        <button
          type="button"
          data-testid="rail-boards-btn"
          className={`rail-icon-btn ${boardActive ? "active" : ""}`.trim()}
          onClick={onOpenBoard}
          onPointerEnter={onPrefetchTeams}
          onFocus={onPrefetchTeams}
          title="Aufgaben"
          aria-label="Aufgaben"
          aria-current={boardActive ? "page" : undefined}
        >
          <Kanban size={17} strokeWidth={1.75} aria-hidden="true" />
        </button>

        <div className="rail-tools-wrap" ref={toolsRef}>
          <button
            type="button"
            data-testid="rail-tools-btn"
            className={`rail-icon-btn ${toolsOpen || hasSecondaryActive ? "active" : ""}`.trim()}
            onClick={() => setToolsOpen((o) => !o)}
            onPointerEnter={onPrefetchTeams}
            title="Werkzeuge & Ansichten"
            aria-label="Werkzeuge & Ansichten"
            aria-haspopup="menu"
            aria-expanded={toolsOpen}
          >
            <LayoutGrid size={17} strokeWidth={1.75} aria-hidden="true" />
            {needsYouCount > 0 && (
              <span
                className={`rail-dot ${permissionsPending ? "is-danger" : "is-attention"}`}
                aria-hidden="true"
              />
            )}
          </button>

          {toolsOpen && (
            <div className="rail-tools-menu" role="menu" aria-label="Werkzeuge & Ansichten">
              <div className="rail-tools-head">Werkzeuge &amp; Ansichten</div>
              <button
                type="button"
                role="menuitem"
                className={`rail-tools-item ${browserOpen ? "active" : ""}`.trim()}
                onClick={() => {
                  setToolsOpen(false);
                  onToggleBrowser();
                }}
              >
                <Globe size={14} strokeWidth={1.7} aria-hidden="true" />
                <span>In-App-Browser</span>
                {browserOpen && <Check size={13} strokeWidth={2} className="rail-tools-check" aria-hidden="true" />}
              </button>
              <button
                type="button"
                role="menuitem"
                className="rail-tools-item"
                onClick={() => {
                  setToolsOpen(false);
                  onOpenPalette();
                }}
              >
                <Search size={14} strokeWidth={1.7} aria-hidden="true" />
                <span>Schnellsuche</span>
                <span className="rail-tools-meta">⌘K</span>
              </button>
              {onOpenNeedsYou && (
                <button
                  type="button"
                  role="menuitem"
                  className={`rail-tools-item ${needsYouOpen ? "active" : ""}`.trim()}
                  onClick={() => {
                    setToolsOpen(false);
                    onOpenNeedsYou();
                  }}
                >
                  <AlertTriangle size={14} strokeWidth={1.7} aria-hidden="true" />
                  <span>Braucht dich</span>
                  {pendingEscalationsCount > 0 && (
                    <span className="rail-tools-meta">{pendingEscalationsCount}</span>
                  )}
                </button>
              )}
              <button
                type="button"
                role="menuitem"
                data-inbox-trigger="true"
                className={`rail-tools-item ${inboxOpen ? "active" : ""}`.trim()}
                onClick={() => {
                  setToolsOpen(false);
                  onToggleInbox();
                }}
              >
                <Bell size={14} strokeWidth={1.7} aria-hidden="true" />
                <span>Posteingang &amp; Eskalationen</span>
                {inboxAlertCount > 0 && <span className="rail-tools-meta">{inboxAlertCount}</span>}
              </button>

              <hr className="rail-tools-sep" />

              <button
                type="button"
                role="menuitem"
                className={`rail-tools-item ${world === "bots" && botsSubView === "chat_group" ? "active" : ""}`.trim()}
                onClick={() => {
                  setToolsOpen(false);
                  onOpenGroupChat();
                }}
              >
                <MessageSquare size={14} strokeWidth={1.7} aria-hidden="true" />
                <span>Team-Chat</span>
              </button>
              {onOpenRoster && (
                <button
                  type="button"
                  role="menuitem"
                  data-testid="rail-roster-btn"
                  className={`rail-tools-item ${world === "bots" && botsSubView === "roster" ? "active" : ""}`.trim()}
                  onClick={() => {
                    setToolsOpen(false);
                    onOpenRoster();
                  }}
                >
                  <Users size={14} strokeWidth={1.7} aria-hidden="true" />
                  <span>Roster &amp; Crews</span>
                </button>
              )}
              {onOpenTraces && (
                <button
                  type="button"
                  role="menuitem"
                  data-testid="rail-traces-btn"
                  className={`rail-tools-item ${world === "bots" && botsSubView === "traces" ? "active" : ""}`.trim()}
                  onClick={() => {
                    setToolsOpen(false);
                    onOpenTraces();
                  }}
                >
                  <Activity size={14} strokeWidth={1.7} aria-hidden="true" />
                  <span>Trace-Inspektor</span>
                </button>
              )}
              {onOpenCheckpoints && (
                <button
                  type="button"
                  role="menuitem"
                  className={`rail-tools-item ${world === "bots" && botsSubView === "checkpoints" ? "active" : ""}`.trim()}
                  onClick={() => {
                    setToolsOpen(false);
                    onOpenCheckpoints();
                  }}
                >
                  <GitBranch size={14} strokeWidth={1.7} aria-hidden="true" />
                  <span>Checkpoints &amp; Merge</span>
                </button>
              )}
              {onOpenSelfMod && (
                <button
                  type="button"
                  role="menuitem"
                  className={`rail-tools-item ${world === "bots" && botsSubView === "selfmod" ? "active" : ""}`.trim()}
                  onClick={() => {
                    setToolsOpen(false);
                    onOpenSelfMod();
                  }}
                >
                  <Layers size={14} strokeWidth={1.7} aria-hidden="true" />
                  <span>Self-Mod Sandbox</span>
                </button>
              )}

              <hr className="rail-tools-sep" />

              <button
                type="button"
                role="menuitem"
                className={`rail-tools-item ${memoryStudioOpen ? "active" : ""}`.trim()}
                onClick={() => {
                  setToolsOpen(false);
                  onOpenMemoryStudio();
                }}
              >
                <Brain size={14} strokeWidth={1.7} aria-hidden="true" />
                <span>Speicher-Studio</span>
              </button>
              {onOpenSkillStudio && (
                <button
                  type="button"
                  role="menuitem"
                  data-testid="rail-skills-btn"
                  className={`rail-tools-item ${skillStudioOpen ? "active" : ""}`.trim()}
                  onClick={() => {
                    setToolsOpen(false);
                    onOpenSkillStudio();
                  }}
                >
                  <BookOpen size={14} strokeWidth={1.7} aria-hidden="true" />
                  <span>Skill-Studio</span>
                </button>
              )}
            </div>
          )}
        </div>

        <button
          type="button"
          data-testid="rail-new-project-btn"
          className="rail-icon-btn"
          onClick={onNewProject}
          title="Neues Projekt"
          aria-label="Neues Projekt"
        >
          <Plus size={17} strokeWidth={1.75} aria-hidden="true" />
        </button>
      </div>

      <div className="icon-rail-bottom">
        <button
          type="button"
          data-testid="rail-settings-btn"
          className={`rail-icon-btn ${settingsOpen ? "active" : ""}`.trim()}
          onClick={onOpenSettings}
          title="Einstellungen"
          aria-label="Einstellungen"
        >
          <Settings size={16} strokeWidth={1.75} aria-hidden="true" />
        </button>
        <button
          type="button"
          data-testid="rail-profile-btn"
          className="rail-avatar-btn"
          onClick={onOpenProfile ?? onOpenSettings}
          title="Profil & Einstellungen"
          aria-label="Profil & Einstellungen"
        >
          <BotAvatar role="orchestrator" size={26} decorative seed="main-agent" />
        </button>
      </div>
    </nav>
  );
}
