import {
  Activity,
  AlertTriangle,
  BookOpen,
  PanelLeftClose,
  PanelLeftOpen,
  Users,
} from "lucide-react";
import { type JSX, useEffect, useState } from "react";
import type { ThemeMode } from "./appUtils";
import type { BotsSubView } from "./bots/BotsTab";
import {
  AgentChatApertureIcon,
  BotsLatticeIcon,
  BrowserPaneIcon,
  InboxSignalIcon,
  MemoryCoreIcon,
  SearchApertureIcon,
  SettingsFactoryIcon,
  ThemeEclipseIcon,
} from "./components/BotFactoryIcons";

const LS_SIDEBAR_COLLAPSED = "bf_sidebar_collapsed";

function readInitialCollapsed(): boolean {
  try {
    return localStorage.getItem(LS_SIDEBAR_COLLAPSED) === "true";
  } catch {
    return false;
  }
}

interface DestinationRailProps {
  world: "chat" | "bots";
  botsSubView: BotsSubView;
  browserOpen: boolean;
  inboxOpen: boolean;
  memoryStudioOpen: boolean;
  skillStudioOpen?: boolean;
  settingsOpen: boolean;
  theme: ThemeMode;
  runningBots: number;
  inboxAlertCount: number;
  pendingEscalationsCount?: number;
  needsYouOpen?: boolean;
  permissionsPending: boolean;
  onOpenMain: () => void;
  onOpenTeams: () => void;
  onToggleBrowser: () => void;
  onOpenPalette: () => void;
  onToggleInbox: () => void;
  onOpenNeedsYou?: () => void;
  onOpenMemoryStudio: () => void;
  onOpenSkillStudio?: () => void;
  onOpenSettings: () => void;
  onToggleTheme: () => void;
  onOpenRoster?: () => void;
  rosterOpen?: boolean;
  onOpenTraces?: () => void;
  tracesOpen?: boolean;
}

export function DestinationRail({
  world,
  botsSubView,
  browserOpen,
  inboxOpen,
  memoryStudioOpen,
  skillStudioOpen = false,
  settingsOpen,
  theme,
  runningBots,
  inboxAlertCount,
  pendingEscalationsCount = 0,
  needsYouOpen = false,
  permissionsPending,
  onOpenMain,
  onOpenTeams,
  onToggleBrowser,
  onOpenPalette,
  onToggleInbox,
  onOpenNeedsYou,
  onOpenMemoryStudio,
  onOpenSkillStudio,
  onOpenSettings,
  onToggleTheme,
  onOpenRoster,
  rosterOpen = false,
  onOpenTraces,
  tracesOpen = false,
}: DestinationRailProps): JSX.Element {
  const [collapsed, setCollapsed] = useState<boolean>(readInitialCollapsed);

  useEffect(() => {
    try {
      localStorage.setItem(LS_SIDEBAR_COLLAPSED, collapsed ? "true" : "false");
    } catch {
      // Ignore storage errors in restricted contexts.
    }
  }, [collapsed]);

  const needsYouCount = pendingEscalationsCount > 0 ? pendingEscalationsCount : inboxAlertCount;
  const showNeedsYou = pendingEscalationsCount > 0 || inboxAlertCount > 0;

  return (
    <nav
      className={`icon-rail${collapsed ? " is-collapsed" : ""}`}
      data-collapsed={collapsed ? "true" : "false"}
      aria-label="Primary navigation"
    >
      <div className="icon-rail-top">
        <div className="rail-brand-row">
          {!collapsed && (
            <span className="rail-brand-title">
              <span className="rail-brand-mark" aria-hidden="true" />
              <span>Bot-Factory</span>
            </span>
          )}
          <button
            type="button"
            data-testid="rail-collapse-btn"
            className="rail-collapse-btn"
            onClick={() => setCollapsed((c) => !c)}
            title={collapsed ? "Expand sidebar" : "Collapse sidebar"}
            aria-label={collapsed ? "Expand sidebar" : "Collapse sidebar"}
            aria-expanded={!collapsed}
          >
            {collapsed ? (
              <PanelLeftOpen size={15} strokeWidth={1.75} />
            ) : (
              <PanelLeftClose size={15} strokeWidth={1.75} />
            )}
          </button>
        </div>

        {showNeedsYou && (
          <>
            <button
              type="button"
              data-testid="rail-needs-you-btn"
              className={`rail-needs-you-pin ${needsYouOpen ? "active" : ""}`}
              onClick={onOpenNeedsYou ?? onToggleInbox}
              title={`Needs You (${needsYouCount}) — Alt+N`}
              aria-label={`Needs You (${needsYouCount} pending)`}
              aria-pressed={needsYouOpen}
            >
              <AlertTriangle size={15} strokeWidth={1.75} />
              <span className="rail-label">Needs You</span>
              <span className="rail-badge danger">{needsYouCount}</span>
            </button>
            <div className="rail-divider" aria-hidden="true" />
          </>
        )}

        <button
          type="button"
          className={`rail-mode-btn ${world === "chat" ? "active" : ""}`}
          onClick={onOpenMain}
          title="Main Agent (Ctrl+E)"
          aria-label="Main Agent"
          aria-current={world === "chat" ? "page" : undefined}
        >
          <AgentChatApertureIcon size={16} />
          <span className="rail-label">Main</span>
        </button>

        <button
          type="button"
          className={`rail-mode-btn ${world === "bots" && botsSubView !== "board" && !rosterOpen && !tracesOpen ? "active" : ""}`}
          onClick={onOpenTeams}
          title="Engineering Teams (Ctrl+E)"
          aria-label={
            runningBots > 0 ? `Engineering Teams (${runningBots} active)` : "Engineering Teams"
          }
          aria-current={world === "bots" && botsSubView !== "board" ? "page" : undefined}
        >
          <BotsLatticeIcon size={16} />
          <span className="rail-label">Teams</span>
          {runningBots > 0 && <span className="rail-badge">{runningBots}</span>}
        </button>

        {onOpenRoster && (
          <button
            type="button"
            data-testid="rail-roster-btn"
            className={`rail-util-btn ${rosterOpen ? "active" : ""}`}
            onClick={onOpenRoster}
            title="Roster & Crews"
            aria-label="Roster & Crews"
            aria-pressed={rosterOpen}
          >
            <Users size={16} strokeWidth={1.7} />
            <span className="rail-label">Roster &amp; Crews</span>
          </button>
        )}

        {onOpenTraces && (
          <button
            type="button"
            data-testid="rail-traces-btn"
            className={`rail-util-btn ${tracesOpen ? "active" : ""}`}
            onClick={onOpenTraces}
            title="Traces"
            aria-label="Traces"
            aria-pressed={tracesOpen}
          >
            <Activity size={16} strokeWidth={1.7} />
            <span className="rail-label">Traces</span>
          </button>
        )}

        <button
          type="button"
          className={`rail-util-btn ${browserOpen ? "active" : ""}`}
          onClick={onToggleBrowser}
          title="In-App Browser (V)"
          aria-label="Browser"
          aria-pressed={browserOpen}
        >
          <BrowserPaneIcon size={16} />
          <span className="rail-label">Browser</span>
        </button>

        <div className="rail-divider" aria-hidden="true" />

        <button
          type="button"
          className="rail-util-btn"
          onClick={onOpenPalette}
          title="Quick Jump (Ctrl+K)"
          aria-label="Quick Jump"
        >
          <SearchApertureIcon size={16} />
          <span className="rail-label">Search</span>
        </button>

        <button
          type="button"
          data-inbox-trigger="true"
          className={`rail-util-btn ${inboxOpen ? "active" : ""}`}
          onClick={onToggleInbox}
          title="Escalation Inbox"
          aria-label={
            inboxAlertCount > 0 ? `Escalation Inbox (${inboxAlertCount} alerts)` : "Escalation Inbox"
          }
          aria-pressed={inboxOpen}
        >
          <InboxSignalIcon size={16} />
          <span className="rail-label">Inbox</span>
          {inboxAlertCount > 0 && (
            <span className={`rail-badge ${permissionsPending ? "danger" : ""}`}>
              {inboxAlertCount}
            </span>
          )}
        </button>

        <button
          type="button"
          className={`rail-util-btn ${memoryStudioOpen ? "active" : ""}`}
          onClick={onOpenMemoryStudio}
          title="Memory Studio"
          aria-label="Memory Studio"
        >
          <MemoryCoreIcon size={16} />
          <span className="rail-label">Memory</span>
        </button>

        {onOpenSkillStudio && (
          <button
            type="button"
            data-testid="rail-skills-btn"
            className={`rail-util-btn ${skillStudioOpen ? "active" : ""}`}
            onClick={onOpenSkillStudio}
            title="Skill Studio"
            aria-label="Skill Studio"
            aria-pressed={skillStudioOpen}
          >
            <BookOpen size={16} strokeWidth={1.7} />
            <span className="rail-label">Skills</span>
          </button>
        )}
      </div>

      <div className="icon-rail-bottom">
        <div className="rail-divider" aria-hidden="true" />
        <button
          type="button"
          className={`rail-util-btn ${settingsOpen ? "active" : ""}`}
          onClick={onOpenSettings}
          title="Settings & BYOS Keys"
          aria-label="Settings"
        >
          <SettingsFactoryIcon size={16} />
          <span className="rail-label">Settings</span>
        </button>
        <button
          type="button"
          data-testid="theme-toggle-btn"
          className="rail-util-btn"
          onClick={onToggleTheme}
          title={theme === "vanta" ? "Switch to Light Mode" : "Switch to Dark Mode"}
          aria-label={theme === "vanta" ? "Switch to Light theme" : "Switch to Dark theme"}
        >
          <ThemeEclipseIcon size={16} />
          <span className="rail-label">Theme</span>
        </button>
      </div>
    </nav>
  );
}
