import {
  Bell,
  Menu,
  PanelRight,
  Search,
  WifiOff,
} from "lucide-react";
import { Component, lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { ArtifactEntry } from "@bot-factory/shared";
import type { BotsSubView } from "./bots/BotsTab";
import type { BrowserTab, BrowserTabKind } from "./browser/InAppBrowser";
import type { AttachmentDestination, BrowserDockMode, ComposerAttachment } from "./browser/types";
import { ChatTab } from "./chat/ChatTab";
import {
  useBotFactory,
  useIsChatStreaming,
  type StreamingStore,
} from "./client/useBotFactory";
import { DestinationRail } from "./DestinationRail";
import { AgentProfile } from "./components/AgentProfile";
import { BotAvatar, GroupAvatarCluster, JobTitlePill, resolveBotRole } from "./components/BotAvatars";
import { assignDistinctPlanets } from "./components/PlanetAvatar";
import type { PaletteEntry } from "./components/CommandPalette";
import type { AutonomyLevel, ModelTargetSelection } from "./components/PrecisionComposer";
import type { ReasoningEffort } from "./components/ReasoningEffortSlider";
import { ResizeSplitter } from "./components/ResizeSplitter";
import { ToastStack, type ToastItem } from "./components/ToastStack";
import {
  artifactKindToTabKind,
  clampDrawerWidth,
  LS_BROWSER_DOCK,
  LS_DRAWER_W,
  LS_THEME,
  makeTabId,
  readStoredDockMode,
  readStoredNumber,
  readStoredTheme,
  writeStoredNumber,
  type ThemeMode,
} from "./appUtils";
import { WallpaperBackdrop } from "./styles/WallpaperBackdrop";
import "./styles/nous-glass-tokens.css";
import "./components/seals/seals.css";

const LS_WALLPAPER = "bf_wallpaper";
const LS_MONOGRAM_MODE = "bf_monogram_mode";

type WallpaperPreset = "mist-slate" | "vanta-field";

function readStoredWallpaper(): WallpaperPreset {
  try {
    const raw = localStorage.getItem(LS_WALLPAPER);
    return raw === "mist-slate" ? "mist-slate" : "vanta-field";
  } catch {
    return "vanta-field";
  }
}

function readStoredMonogramMode(): boolean {
  try {
    return localStorage.getItem(LS_MONOGRAM_MODE) === "1";
  } catch {
    return false;
  }
}

function formatConversationTime(epochMs: number): string {
  if (!epochMs || epochMs <= 0) return "";
  try {
    return new Intl.DateTimeFormat("de-DE", {
      hour: "2-digit",
      minute: "2-digit",
      hour12: false,
    }).format(new Date(epochMs));
  } catch {
    return "";
  }
}

function isEditableEventTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  if (target.isContentEditable) return true;
  return Boolean(target.closest("[contenteditable='true']"));
}

const AuthUnlockGate = lazy(() =>
  import("./AuthGate").then((module) => ({ default: module.AuthUnlockGate })),
);
type BotsTabModule = { default: typeof import("./bots/BotsTab").BotsTab };
let botsTabImportPromise: Promise<BotsTabModule> | null = null;
let botsTabPrefetchPromise: Promise<unknown> | null = null;

function loadBotsTab(): Promise<BotsTabModule> {
  if (!botsTabImportPromise) {
    botsTabImportPromise = import("./bots/BotsTab")
      .then((module) => ({ default: module.BotsTab }))
      .catch((err) => {
        botsTabImportPromise = null;
        botsTabPrefetchPromise = null;
        throw err;
      });
  }
  return botsTabImportPromise;
}

const loadTeamSwitcher = () =>
  import("./bots/TeamSwitcher").then((module) => ({ default: module.TeamSwitcher }));

function createBotsTabLazy(_retryNonce?: number) {
  return lazy(loadBotsTab);
}

function resetBotsTabLoader(): void {
  botsTabImportPromise = null;
  botsTabPrefetchPromise = null;
}

function prefetchBotsTab(): void {
  if (botsTabPrefetchPromise) return;
  botsTabPrefetchPromise = Promise.all([loadBotsTab(), loadTeamSwitcher()]).catch(() => {
    botsTabImportPromise = null;
    botsTabPrefetchPromise = null;
  });
}

interface LazyPaneErrorBoundaryProps {
  onRetry: () => void;
  children: ReactNode;
}

interface LazyPaneErrorBoundaryState {
  hasError: boolean;
}

class LazyPaneErrorBoundary extends Component<LazyPaneErrorBoundaryProps, LazyPaneErrorBoundaryState> {
  override state: LazyPaneErrorBoundaryState = { hasError: false };

  static getDerivedStateFromError(): LazyPaneErrorBoundaryState {
    return { hasError: true };
  }

  private readonly handleRetry = () => {
    resetBotsTabLoader();
    this.props.onRetry();
    this.setState({ hasError: false });
  };

  override render() {
    if (this.state.hasError) {
      return (
        <div className="chat-empty" role="alert">
          <div className="chat-empty-copy">
            <p>Team-Ansicht konnte nicht geladen werden.</p>
            <button
              type="button"
              className="btn xs"
              data-retry-bots-pane="true"
              onClick={this.handleRetry}
            >
              Erneut versuchen
            </button>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}

const TeamSwitcher = lazy(loadTeamSwitcher);
const BrowserWorkspaceShell = lazy(() =>
  import("./browser/BrowserWorkspaceShell").then((module) => ({ default: module.BrowserWorkspaceShell })),
);
const InAppBrowser = lazy(() =>
  import("./browser/InAppBrowser").then((module) => ({ default: module.InAppBrowser })),
);
const BotProfileDrawer = lazy(() =>
  import("./components/seals/BotProfileDrawer").then((module) => ({ default: module.BotProfileDrawer })),
);
const CommandPalette = lazy(() =>
  import("./components/CommandPalette").then((module) => ({ default: module.CommandPalette })),
);
const BotSpawnModal = lazy(() =>
  import("./studio/BotSpawnModal").then((module) => ({ default: module.BotSpawnModal })),
);
const EscalationInbox = lazy(() =>
  import("./studio/EscalationInbox").then((module) => ({ default: module.EscalationInbox })),
);
const NeedsYouRangefinder = lazy(() =>
  import("./studio/NeedsYouRangefinder").then((module) => ({ default: module.NeedsYouRangefinder })),
);
const ProjectModal = lazy(() =>
  import("./studio/ProjectModal").then((module) => ({ default: module.ProjectModal })),
);
const SettingsView = lazy(() =>
  import("./studio/SettingsView").then((module) => ({ default: module.SettingsView })),
);
const MemoryL1Studio = lazy(() =>
  import("./studio/MemoryL1Studio").then((module) => ({ default: module.MemoryL1Studio })),
);
const SkillStudio = lazy(() =>
  import("./components/SkillStudio").then((module) => ({ default: module.SkillStudio })),
);

if (typeof document !== "undefined") {
  document.documentElement.dataset.theme = readStoredTheme();
}

function HeaderWorkingPill({
  streamingStore,
  working,
  label,
}: {
  streamingStore: StreamingStore;
  working: boolean;
  label: string;
}) {
  const streaming = useIsChatStreaming(streamingStore);
  if (!streaming && !working) return null;
  return (
    <span className="header-working-pill" role="status">
      <span className="header-working-dot" aria-hidden="true" />
      <span>{label}</span>
    </span>
  );
}

export function App() {
  const bf = useBotFactory();
  const [theme, setTheme] = useState<ThemeMode>(() => {
    const initial = readStoredTheme();
    if (typeof document !== "undefined") {
      document.documentElement.dataset.theme = initial;
    }
    return initial;
  });
  const [wallpaperPreset] = useState<WallpaperPreset>(() => readStoredWallpaper());
  const [monogramMode, setMonogramMode] = useState<boolean>(() => readStoredMonogramMode());
  const [world, setWorld] = useState<"chat" | "bots">("chat");
  const [hasVisitedBots, setHasVisitedBots] = useState(false);
  useEffect(() => {
    if (world === "bots") setHasVisitedBots(true);
  }, [world]);
  useEffect(() => {
    if (typeof window === "undefined") return;
    let cancelled = false;
    let timerId: number | undefined;
    let idleId: number | undefined;
    const w = window as Window & {
      requestIdleCallback?: (cb: () => void, opts?: { timeout: number }) => number;
      cancelIdleCallback?: (id: number) => void;
    };
    const scheduleIdle = () => {
      if (cancelled) return;
      if (typeof w.requestIdleCallback === "function") {
        idleId = w.requestIdleCallback(() => {
          if (!cancelled) prefetchBotsTab();
        }, { timeout: 1200 });
      } else {
        timerId = window.setTimeout(() => {
          if (!cancelled) prefetchBotsTab();
        }, 180);
      }
    };
    const rafId = window.requestAnimationFrame(scheduleIdle);
    return () => {
      cancelled = true;
      window.cancelAnimationFrame(rafId);
      if (idleId !== undefined) w.cancelIdleCallback?.(idleId);
      if (timerId !== undefined) window.clearTimeout(timerId);
    };
  }, []);
  const [drawerOpen, setDrawerOpen] = useState(() =>
    typeof window !== "undefined" ? window.innerWidth >= 1000 : true,
  );
  const [drawerWidth, setDrawerWidth] = useState<number>(() =>
    clampDrawerWidth(readStoredNumber(LS_DRAWER_W, 240)),
  );
  const [convSearch, setConvSearch] = useState("");
  const [convFilter, setConvFilter] = useState<"all" | "unread">("all");
  const [activeConversationId, setActiveConversationId] = useState<string>("main");
  const [chatDraftsByKey, setChatDraftsByKey] = useState<Record<string, string>>({});
  const [botsControlsSlot, setBotsControlsSlot] = useState<HTMLElement | null>(null);
  const [composerAttachmentsByTarget, setComposerAttachmentsByTarget] = useState<
    Record<string, ComposerAttachment[]>
  >({});

  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(null);
  const [selectedAgentId, setSelectedAgentId] = useState<string | null>(null);
  const [inspectedAgentId, setInspectedAgentId] = useState<string | null>(null);
  const [inspectedProfileId, setInspectedProfileId] = useState<string | null>(null);
  const [activeEngagementIdByProject, setActiveEngagementIdByProject] = useState<Record<string, string | null>>({});
  const [botsSubView, setBotsSubView] = useState<BotsSubView>("chat_group");
  const [botsTabRetryNonce, setBotsTabRetryNonce] = useState(0);
  const LazyBotsTab = useMemo(() => createBotsTabLazy(botsTabRetryNonce), [botsTabRetryNonce]);
  const handleRetryBotsTab = useCallback(() => {
    resetBotsTabLoader();
    setBotsTabRetryNonce((n) => n + 1);
  }, []);

  useEffect(() => {
    if (world === "chat") {
      bf.markConversationRead("main");
    } else if (selectedProjectId) {
      bf.markConversationRead(selectedProjectId);
    }
  }, [world, selectedProjectId, bf.markConversationRead]);

  const [effort, setEffort] = useState<ReasoningEffort>("high");
  const [autonomy, setAutonomy] = useState<AutonomyLevel>("medium");
  const [selectedChatTarget, setSelectedChatTarget] = useState<ModelTargetSelection | null>(null);

  const [browserOpen, setBrowserOpen] = useState(false);
  const [browserDockMode, setBrowserDockMode] = useState<BrowserDockMode>(() => readStoredDockMode());
  const [browserTabs, setBrowserTabs] = useState<BrowserTab[]>([]);
  const [activeTabIdByProject, setActiveTabIdByProject] = useState<Record<string, string>>({});

  const [paletteOpen, setPaletteOpen] = useState(false);
  const [paletteQuery, setPaletteQuery] = useState("");
  const [paletteIndex, setPaletteIndex] = useState(0);

  const [inboxOpen, setInboxOpen] = useState(false);
  const [needsYouOpen, setNeedsYouOpen] = useState(false);
  const [projectModalOpen, setProjectModalOpen] = useState(false);
  const [botSpawnModalOpen, setBotSpawnModalOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [memoryStudioOpen, setMemoryStudioOpen] = useState(false);
  const [skillStudioOpen, setSkillStudioOpen] = useState(false);

  const [toasts, setToasts] = useState<ToastItem[]>([]);

  const [unlockToken, setUnlockToken] = useState("");
  const [unlockBusy, setUnlockBusy] = useState(false);
  const [unlockError, setUnlockError] = useState<string | null>(null);

  const drawerWidthRef = useRef(drawerWidth);
  drawerWidthRef.current = drawerWidth;
  const browserTabsRef = useRef<BrowserTab[]>([]);
  browserTabsRef.current = browserTabs;
  const prevBrowserOpenRef = useRef(browserOpen);
  const toastTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());

  // A fullscreen browser hides the center column; any navigation to Main/Teams/chat must leave it
  // so the destination is actually visible (UX-04).
  const exitBrowserFullscreen = useCallback(() => {
    setBrowserDockMode((mode) => (mode === "fullscreen" ? "right" : mode));
  }, []);

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    try {
      localStorage.setItem(LS_THEME, theme);
    } catch {
      // Ignore storage write errors.
    }
  }, [theme]);

  useEffect(() => {
    try {
      localStorage.setItem(LS_WALLPAPER, wallpaperPreset);
    } catch {
      // Ignore storage write errors.
    }
  }, [wallpaperPreset]);

  useEffect(() => {
    try {
      localStorage.setItem(LS_MONOGRAM_MODE, monogramMode ? "1" : "0");
    } catch {
      // Ignore storage write errors.
    }
  }, [monogramMode]);

  // Topology B: auto-collapse left .side-drawer when browserOpen transitions false -> true at <1600px,
  // while respecting explicit manual toggle afterward.
  useEffect(() => {
    const wasOpen = prevBrowserOpenRef.current;
    prevBrowserOpenRef.current = browserOpen;
    if (!wasOpen && browserOpen && typeof window !== "undefined" && window.innerWidth < 1600) {
      setDrawerOpen(false);
    }
  }, [browserOpen]);

  const pushToast = useCallback((message: string, tone: ToastItem["tone"] = "info") => {
    const id = `toast_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`;
    setToasts((prev) => [...prev.slice(-3), { id, tone, message }]);
    const timer = setTimeout(() => {
      toastTimersRef.current.delete(id);
      setToasts((prev) => prev.filter((t) => t.id !== id));
    }, 5000);
    toastTimersRef.current.set(id, timer);
  }, []);

  const dismissToast = useCallback((id: string) => {
    const timer = toastTimersRef.current.get(id);
    if (timer) {
      clearTimeout(timer);
      toastTimersRef.current.delete(id);
    }
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);

  useEffect(() => {
    return () => {
      for (const t of toastTimersRef.current.values()) clearTimeout(t);
      toastTimersRef.current.clear();
    };
  }, []);

  const activeProject = useMemo(
    () => bf.projects.find((p) => p.id === selectedProjectId) ?? bf.projects[0] ?? null,
    [bf.projects, selectedProjectId],
  );

  const projectAgents = useMemo(
    () => (activeProject ? bf.agents.filter((a) => a.projectId === activeProject.id) : []),
    [bf.agents, activeProject],
  );

  const activeAgent = useMemo(
    () => projectAgents.find((a) => a.id === selectedAgentId) ?? projectAgents[0] ?? null,
    [projectAgents, selectedAgentId],
  );

  const inspectedAgent = useMemo(
    () => (inspectedAgentId ? bf.agents.find((a) => a.id === inspectedAgentId) ?? null : null),
    [bf.agents, inspectedAgentId],
  );

  const inspectedProfile = useMemo(() => {
    if (inspectedProfileId) {
      return bf.profiles.find((p) => p.id === inspectedProfileId) ?? null;
    }
    if (inspectedAgent?.profileId) {
      return bf.profiles.find((p) => p.id === inspectedAgent.profileId) ?? null;
    }
    return null;
  }, [bf.profiles, inspectedProfileId, inspectedAgent?.profileId]);

  const inspectedProfileKey = inspectedProfile?.id ?? inspectedAgent?.profileId ?? null;

  // Diff/file context follows the visible composer target: an individual bot only in
  // single-bot chat; project/Team Lead context in group chat and Main Chat.
  const activeCodeAgentId = world === "bots" && botsSubView === "chat_single" ? activeAgent?.id ?? null : null;

  const metaAgent = useMemo(() => bf.agents.find((a) => a.scope === "global") ?? null, [bf.agents]);

  const effectiveChatTarget = useMemo<ModelTargetSelection | null>(() => {
    if (selectedChatTarget) return selectedChatTarget;
    const routed = bf.configData?.routing?.defaultsByIntent?.meta_orchestrator;
    if (routed) return routed;
    if (metaAgent) return { provider: metaAgent.provider, model: metaAgent.model };
    return null;
  }, [selectedChatTarget, bf.configData, metaAgent]);

  const activeArtifacts = activeProject ? bf.artifactsByProject[activeProject.id] ?? [] : [];
  const activeAnnotations = activeProject ? bf.annotationsByProject[activeProject.id] ?? [] : [];
  const activeRepoFiles = activeProject ? bf.repoFilesByProject[activeProject.id] ?? [] : [];
  const activeGitDiff = activeProject ? bf.gitDiffByProject[activeProject.id] ?? null : null;
  const activeTasks = activeProject ? bf.tasksByProject[activeProject.id] ?? [] : [];
  const activeGoals = activeProject ? bf.goalsByProject[activeProject.id] ?? [] : [];
  const activeDebates = activeProject ? bf.debatesByProject[activeProject.id] ?? [] : [];
  const activeVerifications = activeProject ? bf.verificationsByProject[activeProject.id] ?? [] : [];
  const activeCheckpoints = activeProject ? bf.checkpointsByProject[activeProject.id] ?? [] : [];
  const activeProjectEngagements = useMemo(
    () => (activeProject ? bf.engagementsByProject[activeProject.id] ?? [] : []),
    [activeProject, bf.engagementsByProject],
  );
  const activeEngagementId = useMemo(() => {
    if (!activeProject) return null;
    if (Object.hasOwn(activeEngagementIdByProject, activeProject.id)) {
      const stored = activeEngagementIdByProject[activeProject.id] ?? null;
      if (stored === null || activeProjectEngagements.some((e) => e.id === stored)) {
        return stored;
      }
    }
    return (
      activeProjectEngagements.find((e) => e.status === "active" && e.role === "primary")?.id ??
      activeProjectEngagements[0]?.id ??
      null
    );
  }, [activeProject, activeEngagementIdByProject, activeProjectEngagements]);
  const activeCrossTeamAudits = activeProject ? bf.crossTeamAuditsByProject[activeProject.id] ?? [] : [];
  const activeMergeQueue = activeProject ? bf.mergeQueueByProject[activeProject.id] ?? [] : [];
  const activeTeamChatMessages = activeEngagementId
    ? bf.teamChatMessagesByEngagement[activeEngagementId] ?? []
    : [];

  const pendingEscalations = bf.quietStatus.pendingEscalations ?? [];
  const pendingEscalationsCount = pendingEscalations.length;
  const costLabel = useMemo(() => {
    const summary = bf.quietStatus.costSummary;
    if (!summary) return undefined;
    const usd = activeProject
      ? (summary.byProjectUsd?.[activeProject.id] ?? summary.globalDailyUsd)
      : summary.globalDailyUsd;
    const formatted = usd > 0 && usd < 0.01 ? `$${usd.toFixed(4)}` : `$${usd.toFixed(2)}`;
    const cap = summary.globalDailyHardUsd ?? summary.globalDailySoftUsd ?? null;
    return cap !== null ? `${formatted} / $${cap.toFixed(2)}` : formatted;
  }, [bf.quietStatus.costSummary, activeProject]);

  const projectBrowserTabs = useMemo(() => {
    if (!activeProject) return [];
    return browserTabs.filter((t) => t.projectId === activeProject.id);
  }, [browserTabs, activeProject]);

  const activeBrowserTabId = useMemo(() => {
    if (!activeProject) return null;
    const saved = activeTabIdByProject[activeProject.id];
    if (saved && projectBrowserTabs.some((t) => t.id === saved)) return saved;
    return projectBrowserTabs[projectBrowserTabs.length - 1]?.id ?? null;
  }, [activeProject, activeTabIdByProject, projectBrowserTabs]);

  // Keep active project/agent context synced in useBotFactory for auto-refresh
  useEffect(() => {
    bf.setActiveCodeContext(activeProject?.id ?? null, activeCodeAgentId);
  }, [activeProject?.id, activeCodeAgentId, bf.setActiveCodeContext]);

  // Always hydrate lightweight config, skills, roster & L1 memory once connected
  useEffect(() => {
    if (!bf.connected || bf.authRequired) return;
    void bf.fetchConfigAndSecrets().catch(() => {});
    void bf.fetchMemoryStudio(activeProject?.id).catch(() => {});
    void bf.fetchSkillsCatalog().catch(() => {});
    void bf.fetchProfiles().catch(() => {});
    void bf.fetchCrews().catch(() => {});
  }, [
    bf.connected,
    bf.authRequired,
    activeProject?.id,
    bf.fetchConfigAndSecrets,
    bf.fetchMemoryStudio,
    bf.fetchSkillsCatalog,
    bf.fetchProfiles,
    bf.fetchCrews,
  ]);

  // Surface merge failures via unified toast stack
  useEffect(() => {
    if (!bf.lastMergeFailure) return;
    const f = bf.lastMergeFailure;
    const conflictText = f.conflicts.length > 0 ? ` (${f.conflicts.join(", ")})` : "";
    pushToast(`Merge failed: ${f.error}${conflictText}`, "error");
  }, [bf.lastMergeFailure, pushToast]);

  // Keep active project previews, board (for Main Agent verified merge CTA), and code context hydrated
  const activeProjectId = activeProject?.id ?? null;
  useEffect(() => {
    if (!activeProjectId) return;
    const previewsTopic = `project:${activeProjectId}:previews` as const;
    const boardTopic = `project:${activeProjectId}:board` as const;
    bf.subscribe(previewsTopic);
    bf.subscribe(boardTopic);
    void bf.refreshProjectCodeContext(activeProjectId, activeCodeAgentId);
    if (bf.connected && !bf.authRequired) {
      void bf.fetchMergeQueue(activeProjectId).catch(() => {});
    }
    return () => {
      bf.unsubscribe(previewsTopic);
      bf.unsubscribe(boardTopic);
    };
  }, [
    activeProjectId,
    activeCodeAgentId,
    bf.connected,
    bf.authRequired,
    bf.subscribe,
    bf.unsubscribe,
    bf.refreshProjectCodeContext,
    bf.fetchMergeQueue,
  ]);

  // Subscribe to team:<engagementId>:chat and hydrate history whenever an engagement is active
  useEffect(() => {
    if (world !== "bots" || !activeProjectId || !activeEngagementId) return;
    const teamChatTopic = `team:${activeEngagementId}:chat` as const;
    bf.subscribe(teamChatTopic);
    if (bf.connected && !bf.authRequired) {
      void bf.loadTeamChatHistory(activeProjectId, activeEngagementId).catch(() => {});
    }
    return () => {
      bf.unsubscribe(teamChatTopic);
    };
  }, [
    world,
    activeProjectId,
    activeEngagementId,
    bf.connected,
    bf.authRequired,
    bf.subscribe,
    bf.unsubscribe,
    bf.loadTeamChatHistory,
  ]);

  // Keep BotsTab subscriptions active while the Bots world is mounted.
  const botsVisible = world === "bots";
  const projectAgentIdsKey = projectAgents.map((a) => a.id).join(",");
  useEffect(() => {
    if (!botsVisible || !activeProjectId) return;
    const debatesTopic = `project:${activeProjectId}:debates` as const;
    const selfModTopic = "global:selfmod" as const;
    const timelineTopics = projectAgentIdsKey
      ? projectAgentIdsKey.split(",").map((agentId) => `bot:${agentId}:timeline` as const)
      : [];
    bf.subscribe(debatesTopic);
    bf.subscribe(selfModTopic);
    for (const topic of timelineTopics) {
      bf.subscribe(topic);
    }
    return () => {
      bf.unsubscribe(debatesTopic);
      bf.unsubscribe(selfModTopic);
      for (const topic of timelineTopics) {
        bf.unsubscribe(topic);
      }
    };
  }, [botsVisible, activeProjectId, projectAgentIdsKey, bf.subscribe, bf.unsubscribe]);

  // Responsive <1000px drawer auto-collapse (works on matchMedia change AND programmatic viewport resizes)
  useEffect(() => {
    const mq = window.matchMedia("(max-width: 999px)");
    let prevMatches = mq.matches;
    const sync = (matches: boolean) => {
      if (matches !== prevMatches) {
        prevMatches = matches;
        setDrawerOpen(!matches);
      }
    };
    const onChange = (e: MediaQueryListEvent) => sync(e.matches);
    const onResize = () => sync(window.innerWidth < 1000);
    mq.addEventListener("change", onChange);
    window.addEventListener("resize", onResize);
    return () => {
      mq.removeEventListener("change", onChange);
      window.removeEventListener("resize", onResize);
    };
  }, []);

  const openBrowserTab = useCallback((tab: Omit<BrowserTab, "id">) => {
    setBrowserOpen(true);
    const current = browserTabsRef.current;
    const existing = current.find(
      (t) => t.projectId === tab.projectId && t.kind === tab.kind && t.target === tab.target,
    );
    if (existing) {
      setActiveTabIdByProject((prev) => ({ ...prev, [tab.projectId]: existing.id }));
      return;
    }
    const id = makeTabId();
    const created: BrowserTab = { ...tab, id };
    setBrowserTabs((prev) => [...prev, created]);
    setActiveTabIdByProject((prev) => ({ ...prev, [tab.projectId]: id }));
  }, []);

  const closeBrowserTab = useCallback(
    (tabId: string) => {
      const current = browserTabsRef.current;
      const targetTab = current.find((t) => t.id === tabId);
      const next = current.filter((t) => t.id !== tabId);
      setBrowserTabs(next);
      if (targetTab) {
        const remainingForProject = next.filter((t) => t.projectId === targetTab.projectId);
        setActiveTabIdByProject((prev) => {
          const updated = { ...prev };
          if (updated[targetTab.projectId] === tabId) {
            const nextActiveTab = remainingForProject[remainingForProject.length - 1];
            if (nextActiveTab !== undefined) {
              updated[targetTab.projectId] = nextActiveTab.id;
            } else {
              delete updated[targetTab.projectId];
            }
          }
          return updated;
        });
        if (activeProject?.id === targetTab.projectId && remainingForProject.length === 0) {
          setBrowserOpen(false);
          if (browserDockMode === "fullscreen") setBrowserDockMode("right");
        }
      }
    },
    [activeProject?.id, browserDockMode],
  );

  const openBrowserItem = useCallback(
    (
      projectId: string,
      kind: "doc" | "image" | "model_3d" | "code" | "diff",
      target: string,
      label?: string,
      agentId?: string | null,
    ) => {
      if (kind === "diff") {
        // undefined -> fall back to the visible composer target; null -> project-level (Team Lead) diff.
        void bf.refreshProjectCodeContext(projectId, agentId === undefined ? activeCodeAgentId : agentId);
      }
      openBrowserTab({
        projectId,
        kind,
        target,
        label: label ?? (kind === "diff" ? "Git Diff" : target.split("/").pop() ?? target),
      });
    },
    [activeCodeAgentId, bf.refreshProjectCodeContext, openBrowserTab],
  );

  const openArtifactInBrowser = useCallback(
    (artifact: ArtifactEntry) => {
      openBrowserTab({
        projectId: artifact.projectId,
        kind: artifactKindToTabKind(artifact.kind),
        target: artifact.relativePath,
        label: artifact.name,
      });
    },
    [openBrowserTab],
  );

  const openDiffInBrowser = useCallback(
    (overrideProjectId?: string) => {
      const pid = overrideProjectId ?? activeProject?.id;
      if (!pid) return;
      void bf.refreshProjectCodeContext(pid, activeCodeAgentId);
      openBrowserTab({
        projectId: pid,
        kind: "diff",
        target: "diff://HEAD",
        label: "Changes (Diff)",
      });
    },
    [activeProject?.id, activeCodeAgentId, bf.refreshProjectCodeContext, openBrowserTab],
  );

  const toggleBrowserSidebar = useCallback(() => {
    if (browserOpen) {
      setBrowserOpen(false);
      if (browserDockMode === "fullscreen") setBrowserDockMode("right");
      return;
    }
    if (projectBrowserTabs.length === 0 && activeProject) {
      const defaultArt = activeArtifacts.find((a) => a.kind === "doc") ?? activeArtifacts[0];
      if (defaultArt) {
        openArtifactInBrowser(defaultArt);
        return;
      }
      if (activeRepoFiles[0]) {
        openBrowserTab({
          projectId: activeProject.id,
          kind: "code",
          target: activeRepoFiles[0].relativePath,
          label: activeRepoFiles[0].name,
        });
        return;
      }
      openDiffInBrowser(activeProject.id);
      return;
    }
    setBrowserOpen(true);
  }, [
    browserOpen,
    browserDockMode,
    projectBrowserTabs.length,
    activeProject,
    activeArtifacts,
    activeRepoFiles,
    openArtifactInBrowser,
    openBrowserTab,
    openDiffInBrowser,
  ]);

  const handlePauseOrResumeShortcut = useCallback(() => {
    const candidate =
      (world === "bots" && botsSubView === "chat_single" ? activeAgent : null) ??
      projectAgents.find((a) => a.status === "working" || a.status === "debating") ??
      projectAgents.find((a) => a.status === "paused") ??
      projectAgents[0] ??
      null;
    if (!candidate) return;
    const action = candidate.status === "paused" ? "bot.resume" : "bot.pause";
    void bf
      .sendCommand({ type: action, agentId: candidate.id })
      .then(() => {
        pushToast(
          `${action === "bot.pause" ? "Paused" : "Resumed"} ${candidate.name}`,
          "info",
        );
      })
      .catch((err) => {
        pushToast(err instanceof Error ? err.message : String(err), "error");
      });
  }, [world, botsSubView, activeAgent, projectAgents, bf.sendCommand, pushToast]);

  // Global keyboard shortcuts (Ctrl+E, Ctrl+K, Ctrl+B, Alt+N, plus V/D/P outside inputs)
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "e") {
        e.preventDefault();
        setWorld((w) => (w === "chat" ? "bots" : "chat"));
        setBrowserDockMode((mode) => (mode === "fullscreen" ? "right" : mode));
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPaletteOpen((o) => !o);
        setPaletteQuery("");
        setPaletteIndex(0);
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "b") {
        e.preventDefault();
        setDrawerOpen((o) => !o);
      } else if (e.altKey && !e.ctrlKey && !e.metaKey && e.key.toLowerCase() === "n") {
        e.preventDefault();
        setNeedsYouOpen((o) => !o);
      } else if (e.key === "Escape") {
        setPaletteOpen(false);
        setNeedsYouOpen(false);
        setInspectedAgentId(null);
        setInspectedProfileId(null);
      } else if (!e.ctrlKey && !e.metaKey && !e.altKey && !isEditableEventTarget(e.target)) {
        const key = e.key.toLowerCase();
        if (key === "v") {
          e.preventDefault();
          toggleBrowserSidebar();
        } else if (key === "d") {
          e.preventDefault();
          openDiffInBrowser(activeProject?.id);
        } else if (key === "p") {
          e.preventDefault();
          handlePauseOrResumeShortcut();
        }
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [activeProject?.id, toggleBrowserSidebar, openDiffInBrowser, handlePauseOrResumeShortcut]);

  const chatTargetKey = `chat:${activeProject?.id ?? "none"}`;
  const botsTargetKey =
    botsSubView === "chat_single" && activeAgent
      ? `bots:${activeAgent.id}`
      : `bots:group:${activeProject?.id ?? "none"}`;
  const attachmentDestinations: AttachmentDestination[] = [];
  if (world === "chat") {
    attachmentDestinations.push({ key: chatTargetKey, label: "Main Agent" });
  }
  if (botsVisible && activeProject && (botsSubView === "chat_group" || botsSubView === "chat_single")) {
    attachmentDestinations.push({
      key: botsTargetKey,
      label: botsSubView === "chat_single" && activeAgent
        ? `${activeProject.name} / ${activeAgent.name} (direct bot draft)`
        : `${activeProject.name} team`,
    });
  }
  const attachmentDestinationsRef = useRef(attachmentDestinations);
  attachmentDestinationsRef.current = attachmentDestinations;

  const handleImportAttachment = useCallback(
    (att: ComposerAttachment, destinationKey?: string): boolean => {
      const destination =
        destinationKey !== undefined
          ? attachmentDestinationsRef.current.find((item) => item.key === destinationKey)
          : attachmentDestinationsRef.current[0];
      if (!destination) {
        pushToast("That conversation is no longer open. Choose a destination again.", "error");
        return false;
      }
      setComposerAttachmentsByTarget((prev) => {
        const current = prev[destination.key] ?? [];
        const deduped = current.filter((item) => item.id !== att.id);
        return {
          ...prev,
          [destination.key]: [...deduped, att],
        };
      });
      pushToast(`Added "${att.label}" to ${destination.label} draft`, "info");
      return true;
    },
    [pushToast],
  );

  const removeComposerAttachment = useCallback((targetKey: string, id: string) => {
    setComposerAttachmentsByTarget((prev) => ({
      ...prev,
      [targetKey]: (prev[targetKey] ?? []).filter((item) => item.id !== id),
    }));
  }, []);

  const clearSentAttachments = useCallback((targetKey: string, sent: ComposerAttachment[]) => {
    if (!sent.length) return;
    // Remove only the attachments that were part of the submitted message (by id) so anything
    // added while the request was in flight stays in the draft.
    const sentIds = new Set(sent.map((item) => item.id));
    setComposerAttachmentsByTarget((prev) => ({
      ...prev,
      [targetKey]: (prev[targetKey] ?? []).filter((item) => !sentIds.has(item.id)),
    }));
  }, []);

  const handleSelectSubView = useCallback(
    (view: BotsSubView, agentId?: string | null) => {
      setBotsSubView(view);
      if (agentId !== undefined) {
        setSelectedAgentId(agentId);
      }
    },
    [],
  );

  const handleSelectTarget = useCallback(
    (target: ModelTargetSelection) => {
      setSelectedChatTarget(target);
      const commands: Array<Promise<unknown>> = [
        bf.sendCommand({
          type: "config.update",
          patchJson: JSON.stringify({
            routing: {
              defaultsByIntent: {
                meta_orchestrator: target,
              },
            },
          }),
        }),
      ];
      if (metaAgent) {
        commands.push(
          bf.sendCommand({
            type: "bot.update_model",
            agentId: metaAgent.id,
            provider: target.provider,
            model: target.model,
          }),
        );
      }
      void Promise.all(commands).catch((err) => {
        pushToast(err instanceof Error ? err.message : String(err), "error");
      });
    },
    [bf.sendCommand, metaAgent, pushToast],
  );

  const handleCreateSchedule = useCallback(
    async (input: {
      name: string;
      kind: "cron" | "once";
      cronExpr?: string;
      runAt?: number;
      goalText: string;
    }) => {
      if (!activeProject) {
        pushToast("Create or select a project before creating a scheduled routine.", "error");
        return;
      }
      await bf.sendCommand({
        type: "schedule.create",
        projectId: activeProject.id,
        name: input.name,
        kind: input.kind,
        ...(input.cronExpr ? { cronExpr: input.cronExpr } : {}),
        ...(input.runAt !== undefined ? { runAt: input.runAt } : {}),
        promptTemplate: input.goalText,
      });
      pushToast(`Scheduled routine "${input.name}" armed`, "success");
    },
    [activeProject, bf.sendCommand, pushToast],
  );

  // Compute Context/Memory Ring % from loaded L1 memory budgets
  const contextBudget = useMemo(() => {
    const entries = Object.values(bf.l1Memory);
    if (entries.length === 0) return null;
    let used = 0;
    let max = 0;
    for (const entry of entries) {
      used += entry.usedChars;
      max += entry.maxChars;
    }
    if (max <= 0) return null;
    const percent = Math.min(100, Math.round((used / max) * 100));
    return {
      percent,
      tooltip: `L1 Memory & Context: ${used.toLocaleString()} / ${max.toLocaleString()} chars (${percent}%)`,
    };
  }, [bf.l1Memory]);

  const selectBotsTeam = useCallback((projectId: string) => {
    setSelectedProjectId(projectId);
    setSelectedAgentId(null);
    setBotsSubView("chat_group");
    setBrowserDockMode((mode) => (mode === "fullscreen" ? "right" : mode));
    if (window.matchMedia("(max-width: 999px)").matches) setDrawerOpen(false);
  }, []);

  const inboxAlertCount = useMemo(() => {
    const permCount = bf.pendingPermissions.length;
    const unknownCount = bf.quietStatus.unknownAdmissions?.length ?? 0;
    const actionNotices = bf.quietStatus.inboxNotices.filter((n) => n.level === "action").length;
    return permCount + unknownCount + actionNotices;
  }, [bf.pendingPermissions.length, bf.quietStatus]);

  // Unified Ctrl+K Palette entries (Bots + Subagents + Projects + Artifacts + Repo Files)
  const paletteEntries = useMemo<PaletteEntry[]>(() => {
    const q = paletteQuery.trim().toLowerCase();
    const out: PaletteEntry[] = [];

    for (const p of bf.projects) {
      if (!q || p.name.toLowerCase().includes(q) || p.slug.toLowerCase().includes(q)) {
        out.push({
          kind: "project",
          id: `prj:${p.id}`,
          title: p.name,
          subtitle: `Project · ${p.slug}`,
          projectId: p.id,
        });
      }
    }

    for (const a of bf.agents) {
      if (a.scope === "global") continue;
      const proj = bf.projects.find((p) => p.id === a.projectId);
      const hay = `${a.name} ${a.model} ${a.scope} ${proj?.name ?? ""}`.toLowerCase();
      if (!q || hay.includes(q)) {
        out.push({
          kind: "bot",
          id: `bot:${a.id}`,
          title: a.name,
          subtitle: `${resolveBotRole(a).jobTitle} · ${proj?.name ?? "Project"} · ${a.model}`,
          agent: a,
        });
      }
    }

    for (const [pid, list] of Object.entries(bf.artifactsByProject)) {
      const proj = bf.projects.find((p) => p.id === pid);
      for (const art of list) {
        const hay = `${art.name} ${art.relativePath} ${proj?.name ?? ""}`.toLowerCase();
        if (!q || hay.includes(q)) {
          out.push({
            kind: "artifact",
            id: `art:${pid}:${art.relativePath}`,
            title: art.name,
            subtitle: `Artifact · ${proj?.name ?? ""} · ${art.relativePath}`,
            projectId: pid,
            artifact: art,
          });
        }
      }
    }

    for (const [pid, files] of Object.entries(bf.repoFilesByProject)) {
      const proj = bf.projects.find((p) => p.id === pid);
      for (const rf of files.slice(0, 60)) {
        const hay = `${rf.name} ${rf.relativePath} ${proj?.name ?? ""}`.toLowerCase();
        if (!q || hay.includes(q)) {
          out.push({
            kind: "file",
            id: `file:${pid}:${rf.relativePath}`,
            title: rf.name,
            subtitle: `Repo · ${proj?.name ?? ""} · ${rf.relativePath}`,
            projectId: pid,
            file: rf,
          });
        }
      }
    }

    return out.slice(0, 30);
  }, [paletteQuery, bf.projects, bf.agents, bf.artifactsByProject, bf.repoFilesByProject]);

  const executePaletteEntry = useCallback(
    (entry: PaletteEntry) => {
      if (entry.kind === "project") {
        if (world === "bots") selectBotsTeam(entry.projectId);
        else setSelectedProjectId(entry.projectId);
        exitBrowserFullscreen();
      } else if (entry.kind === "bot") {
        if (entry.agent.projectId) setSelectedProjectId(entry.agent.projectId);
        setSelectedAgentId(entry.agent.id);
        setBotsSubView("chat_single");
        setWorld("bots");
        exitBrowserFullscreen();
      } else if (entry.kind === "artifact") {
        setSelectedProjectId(entry.projectId);
        openArtifactInBrowser(entry.artifact);
      } else if (entry.kind === "file") {
        setSelectedProjectId(entry.projectId);
        openBrowserTab({
          projectId: entry.projectId,
          kind: "code",
          target: entry.file.relativePath,
          label: entry.file.name,
        });
      }
      setPaletteOpen(false);
    },
    [world, selectBotsTeam, exitBrowserFullscreen, openArtifactInBrowser, openBrowserTab],
  );

  const handleOpenMemoryStudio = useCallback(() => {
    setMemoryStudioOpen(true);
    void bf.fetchMemoryStudio(activeProject?.id).catch(() => {});
  }, [bf.fetchMemoryStudio, activeProject?.id]);

  const activeBotMeta = activeAgent ? resolveBotRole(activeAgent) : null;
  const projectPlanetById = useMemo(() => {
    const ordered = [...bf.projects].sort(
      (a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0) || a.id.localeCompare(b.id),
    );
    return assignDistinctPlanets(
      ordered,
      (p) => p.id,
      (p) => `${p.id}:${p.name}`,
      ["saturn"],
    );
  }, [bf.projects]);

  const filteredConversations = useMemo(() => {
    const q = convSearch.trim().toLowerCase();
    return bf.conversations.filter((conv) => {
      if (convFilter === "unread" && !conv.hasUnread) return false;
      if (!q) return true;
      return (
        conv.title.toLowerCase().includes(q) ||
        conv.lastMessageSnippet.toLowerCase().includes(q)
      );
    });
  }, [bf.conversations, convFilter, convSearch]);

  const chatMembers = useMemo(
    () => projectAgents.filter((a) => a.scope !== "sidekick"),
    [projectAgents],
  );
  const chatMemberRoles = useMemo(
    () => chatMembers.map((a) => resolveBotRole(a).role),
    [chatMembers],
  );
  const metaWorking =
    metaAgent?.status === "working" ||
    metaAgent?.status === "debating" ||
    chatMembers.some((a) => a.status === "working" || a.status === "debating");
  const chatHeaderTitle =
    activeConversationId !== "main" && activeProject
      ? activeProject.name
      : activeProject
        ? activeProject.name
        : "Hauptstudio";
  const chatHeaderSub =
    chatMembers.length > 0
      ? `${chatMembers.length} ${chatMembers.length === 1 ? "Mitglied" : "Mitglieder"}${activeProject?.slug ? ` · ${activeProject.slug}` : ""}`
      : metaAgent
        ? "Team-Koordinator · Bereit"
        : "Lokales Studio";

  if (bf.authRequired) {
    return (
      <Suspense fallback={null}>
        <AuthUnlockGate
          unlockToken={unlockToken}
          unlockBusy={unlockBusy}
          unlockError={unlockError}
          onTokenChange={setUnlockToken}
          onBusyChange={setUnlockBusy}
          onErrorChange={setUnlockError}
          onUnlock={bf.unlockWithToken}
        />
      </Suspense>
    );
  }

  return (
    <div className={`app-shell-v3${world === "bots" ? " bots-inbox-active" : ""}${browserOpen ? " workspace-browser-open" : ""}`}>
      <WallpaperBackdrop preset={wallpaperPreset} />

      {/* Slim 48px Icon-Only Sunken Rail */}
      <DestinationRail
        world={world}
        botsSubView={botsSubView}
        browserOpen={browserOpen}
        inboxOpen={inboxOpen}
        memoryStudioOpen={memoryStudioOpen}
        skillStudioOpen={skillStudioOpen}
        settingsOpen={settingsOpen}
        runningBots={bf.quietStatus.runningBots}
        inboxAlertCount={inboxAlertCount}
        pendingEscalationsCount={pendingEscalationsCount}
        needsYouOpen={needsYouOpen}
        permissionsPending={bf.pendingPermissions.length > 0}
        onOpenMain={() => {
          setWorld("chat");
          exitBrowserFullscreen();
        }}
        onOpenTeams={() => {
          handleSelectSubView("teams");
          setWorld("bots");
          exitBrowserFullscreen();
        }}
        onOpenBoard={() => {
          setWorld("bots");
          handleSelectSubView("board");
          exitBrowserFullscreen();
        }}
        onOpenGroupChat={() => {
          setWorld("bots");
          handleSelectSubView("chat_group");
          exitBrowserFullscreen();
        }}
        onNewProject={() => setProjectModalOpen(true)}
        onPrefetchTeams={prefetchBotsTab}
        onToggleBrowser={toggleBrowserSidebar}
        onOpenPalette={() => {
          setPaletteOpen(true);
          setPaletteQuery("");
          setPaletteIndex(0);
        }}
        onToggleInbox={() => setInboxOpen((o) => !o)}
        onOpenNeedsYou={() => setNeedsYouOpen((o) => !o)}
        onOpenMemoryStudio={() => {
          setMemoryStudioOpen(true);
          void bf.fetchMemoryStudio(activeProject?.id).catch((err) => {
            pushToast(err instanceof Error ? err.message : String(err), "error");
          });
        }}
        onOpenSkillStudio={() => setSkillStudioOpen(true)}
        onOpenRoster={() => {
          setWorld("bots");
          exitBrowserFullscreen();
          setBotsSubView("roster");
        }}
        onOpenTraces={() => {
          setWorld("bots");
          exitBrowserFullscreen();
          setBotsSubView("traces");
        }}
        onOpenCheckpoints={() => {
          setWorld("bots");
          exitBrowserFullscreen();
          setBotsSubView("checkpoints");
        }}
        onOpenSelfMod={() => {
          setWorld("bots");
          exitBrowserFullscreen();
          setBotsSubView("selfmod");
        }}
        onOpenProfile={() => {
          if (metaAgent) setInspectedAgentId(metaAgent.id);
          else {
            setSettingsOpen(true);
            void bf.fetchConfigAndSecrets().catch(() => {});
          }
        }}
        onOpenSettings={() => {
          setSettingsOpen(true);
          void Promise.all([
            bf.fetchConfigAndSecrets(),
            bf.fetchProviderInstances(),
            bf.fetchMcpServers(),
          ]).catch((err) => {
            pushToast(err instanceof Error ? err.message : String(err), "error");
          });
        }}
      />

      <div
        className="app-shell-main-stack"
        style={{
          flex: 1,
          minWidth: 0,
          minHeight: 0,
          display: "flex",
          flexDirection: "column",
          position: "relative",
          zIndex: 1,
        }}
      >
        <div
          className="app-shell-workspace-row"
          style={{
            flex: 1,
            minWidth: 0,
            minHeight: 0,
            display: "flex",
          }}
        >
          {/* Second Column: 240px Conversation Panel */}
          {drawerOpen && (
            <>
              <aside
                className={`side-drawer ${world === "bots" ? "bots-inbox-drawer" : ""}`}
                style={{ width: drawerWidth }}
                aria-label="Unterhaltungen"
              >
                <div className="conv-top">
                  <label className="conv-search-box" aria-label="Unterhaltungen durchsuchen">
                    <Search size={14} strokeWidth={1.8} aria-hidden="true" />
                    <input
                      type="search"
                      className="conv-search-input"
                      placeholder="Suchen"
                      value={convSearch}
                      onChange={(e) => setConvSearch(e.target.value)}
                    />
                  </label>

                  <div className="conv-filters" role="tablist" aria-label="Unterhaltungen filtern">
                    <button
                      type="button"
                      role="tab"
                      aria-selected={convFilter === "all"}
                      className={`conv-filter-btn ${convFilter === "all" ? "active" : ""}`.trim()}
                      onClick={() => setConvFilter("all")}
                    >
                      Alle
                    </button>
                    <button
                      type="button"
                      role="tab"
                      aria-selected={convFilter === "unread"}
                      className={`conv-filter-btn ${convFilter === "unread" ? "active" : ""}`.trim()}
                      onClick={() => setConvFilter("unread")}
                    >
                      Ungelesen
                      {bf.conversationStats.unread > 0 && (
                        <span className="conv-filter-count">{bf.conversationStats.unread}</span>
                      )}
                    </button>
                  </div>
                </div>

                <nav className="drawer-scroll" aria-label="Unterhaltungsliste">
                  {!bf.hydrated && bf.conversations.length <= 1 ? (
                    <div className="skeleton-stack" aria-hidden="true" style={{ padding: "8px 6px" }}>
                      <div className="skeleton-bar" style={{ width: "84%" }} />
                      <div className="skeleton-bar" style={{ width: "68%" }} />
                    </div>
                  ) : filteredConversations.length === 0 ? (
                    <div className="drawer-empty-hint">
                      {convFilter === "unread"
                        ? "Keine ungelesenen Unterhaltungen."
                        : "Keine passenden Unterhaltungen."}
                    </div>
                  ) : (
                    filteredConversations.map((conv) => {
                      const isMain = conv.kind === "main";
                      const isSelected = isMain
                        ? world === "chat" && activeConversationId === "main"
                        : (conv.projectId !== null && activeProject?.id === conv.projectId && (world === "bots" || activeConversationId === conv.id));
                      const previewText =
                        conv.needsYouCount > 0
                          ? "Wartet auf Freigabe"
                          : conv.isActive
                            ? conv.lastMessageSnippet ||
                              (conv.activeBotCount > 0
                                ? `Arbeitet · ${conv.activeBotCount} aktiv`
                                : "Arbeitet…")
                            : conv.lastMessageSnippet ||
                              (conv.stepCount > 0
                                ? `${conv.stepCount} Schritte geprüft`
                                : `${conv.totalBotCount} ${conv.totalBotCount === 1 ? "Bot" : "Bots"}`);
                      const timeLabel = formatConversationTime(conv.lastActivityAt);
                      const rowRole = isMain ? "orchestrator" : "team_lead";
                      const rowStatus =
                        conv.needsYouCount > 0
                          ? "requires_action"
                          : conv.isActive
                            ? "working"
                            : "idle";

                      return (
                        <button
                          key={conv.id}
                          type="button"
                          data-testid={`conv-row-${conv.id}`}
                          className={`conv-row ${isSelected ? "active" : ""}`.trim()}
                          aria-current={isSelected ? "true" : undefined}
                          onClick={() => {
                            setActiveConversationId(conv.id);
                            bf.markConversationRead(conv.id);
                            if (conv.projectId) {
                              setSelectedProjectId(conv.projectId);
                              setSelectedAgentId(null);
                            } else {
                              setWorld("chat");
                            }
                            exitBrowserFullscreen();
                            if (window.matchMedia("(max-width: 999px)").matches) {
                              setDrawerOpen(false);
                            }
                          }}
                        >
                          <span className="conv-avatar-wrap">
                            <BotAvatar
                              planet={isMain ? "saturn" : (conv.projectId ? projectPlanetById[conv.projectId] : undefined)}
                              role={rowRole}
                              size={34}
                              live={conv.isActive || conv.needsYouCount > 0}
                              agentStatus={rowStatus}
                              seed={conv.id}
                              decorative
                            />
                            {(conv.isActive || conv.needsYouCount > 0) && (
                              <span
                                className={`conv-status-dot ${conv.needsYouCount > 0 ? "is-needs" : ""}`.trim()}
                                aria-hidden="true"
                              />
                            )}
                          </span>
                          <span className="conv-copy">
                            <span className="conv-row-top">
                              <span className="conv-title">{conv.title}</span>
                              {timeLabel && <span className="conv-time">{timeLabel}</span>}
                            </span>
                            <span className="conv-preview">{previewText}</span>
                          </span>
                          {conv.hasUnread && !isSelected && (
                            <>
                              <span className="conv-unread-dot" aria-hidden="true" />
                              <span className="pc-sr-only">Ungelesen</span>
                            </>
                          )}
                        </button>
                      );
                    })
                  )}
                </nav>

                <div className="conv-footer">
                  {bf.conversationStats.total}{" "}
                  {bf.conversationStats.total === 1 ? "Unterhaltung" : "Unterhaltungen"} ·{" "}
                  {bf.conversationStats.active} aktiv
                </div>
              </aside>
              <ResizeSplitter
                orientation="vertical"
                edge="right"
                className="side-drawer-splitter"
                ariaLabel="Breite der Unterhaltungsliste anpassen"
                onDelta={(dx) => setDrawerWidth((prev) => clampDrawerWidth(prev + dx))}
                onResizeEnd={() => writeStoredNumber(LS_DRAWER_W, drawerWidthRef.current)}
              />
            </>
          )}

          {/* Center Primary Column + Resizable 4-Mode In-App Browser Shell */}
          <div
            className="workspace-split"
            style={{
              flexDirection: browserOpen && browserDockMode === "bottom" ? "column" : "row",
            }}
          >
            <section className={`center-column ${browserOpen && browserDockMode === "fullscreen" ? "hidden" : ""}`}>
              {!bf.connected && (bf.hydrated || bf.reconnectingAttempt > 0) && (
                <div className="ws-banner" role="status">
                  <div className="ws-banner-left">
                    <WifiOff size={14} strokeWidth={1.7} />
                    <span>
                      Daemon-Verbindung getrennt — Neuverbindung zu 127.0.0.1
                      {bf.reconnectingAttempt > 0 ? ` (Versuch ${bf.reconnectingAttempt})` : ""}…
                    </span>
                  </div>
                  <span className="mono-tag">Schreibgeschützt</span>
                </div>
              )}

              {world === "chat" ? (
                <header className="center-header">
                  <div className="center-header-left">
                    <button
                      type="button"
                      className="header-icon-btn drawer-toggle-btn"
                      onClick={() => setDrawerOpen((o) => !o)}
                      aria-expanded={drawerOpen}
                      aria-label={drawerOpen ? "Unterhaltungen schließen" : "Unterhaltungen öffnen"}
                      title="Unterhaltungen umschalten"
                    >
                      <Menu size={16} strokeWidth={1.8} />
                    </button>
                    {chatMemberRoles.length > 1 ? (
                      <GroupAvatarCluster
                        roles={chatMemberRoles}
                        totalCount={chatMembers.length}
                        size={30}
                      />
                    ) : (
                      <BotAvatar
                        planet={activeProject ? projectPlanetById[activeProject.id] : "saturn"}
                        role="orchestrator"
                        size={30}
                        live={metaWorking}
                        agentStatus={metaWorking ? "working" : metaAgent?.status}
                        seed={activeProject?.id ?? "main-agent"}
                        onClick={metaAgent ? () => setInspectedAgentId(metaAgent.id) : undefined}
                      />
                    )}
                    <div className="center-header-copy">
                      <span className="center-header-title">{chatHeaderTitle}</span>
                      <span className="center-header-sub">{chatHeaderSub}</span>
                    </div>
                  </div>

                  <div className="center-header-center">
                    <HeaderWorkingPill
                      streamingStore={bf.streamingStore}
                      working={metaWorking}
                      label="Team Lead arbeitet"
                    />
                  </div>

                  <div className="center-header-right">
                    <button
                      type="button"
                      className="header-icon-btn"
                      onClick={() => {
                        setPaletteOpen(true);
                        setPaletteQuery("");
                        setPaletteIndex(0);
                      }}
                      aria-label="Schnellsuche"
                      title="Schnellsuche (⌘K)"
                    >
                      <Search size={16} strokeWidth={1.8} />
                    </button>
                    <button
                      type="button"
                      className={`header-icon-btn ${browserOpen ? "active" : ""}`.trim()}
                      onClick={toggleBrowserSidebar}
                      aria-label="Dateien und Vorschau"
                      aria-pressed={browserOpen}
                      title="Dateien & Vorschau (V)"
                    >
                      <PanelRight size={16} strokeWidth={1.8} />
                    </button>
                    {bf.pendingPermissions.length > 0 && (
                      <button
                        type="button"
                        data-inbox-trigger="true"
                        className="btn xs accent"
                        onClick={() => setInboxOpen(true)}
                      >
                        <Bell size={12} strokeWidth={1.7} />
                        <span>{bf.pendingPermissions.length} Freigabe</span>
                      </button>
                    )}
                  </div>
                </header>
              ) : botsSubView !== "teams" ? (
                <header className="center-header bots-topbar bots-subview-header">
                  <div className="center-header-left">
                    <button
                      type="button"
                      className="header-icon-btn drawer-toggle-btn"
                      onClick={() => setDrawerOpen((o) => !o)}
                      aria-expanded={drawerOpen}
                      aria-label={drawerOpen ? "Unterhaltungen schließen" : "Unterhaltungen öffnen"}
                      title="Unterhaltungen umschalten"
                    >
                      <Menu size={16} strokeWidth={1.8} />
                    </button>
                    <Suspense fallback={null}>
                      <TeamSwitcher
                        projects={bf.projects}
                        agents={bf.agents}
                        project={activeProject}
                        onSelect={selectBotsTeam}
                      />
                    </Suspense>
                    {botsSubView === "chat_single" && activeAgent && activeBotMeta ? (
                      <>
                        <AgentProfile
                          key={activeAgent.id}
                          name={activeAgent.name}
                          role={activeBotMeta.role}
                          job={activeBotMeta.jobTitle}
                          status={activeAgent.status}
                          model={`${activeAgent.provider}/${activeAgent.model}`}
                          seed={activeAgent.id}
                          monogramMode={monogramMode}
                          onOpenDrawer={() => setInspectedAgentId(activeAgent.id)}
                        />
                        <span className="center-header-title">{activeAgent.name}</span>
                        <JobTitlePill label={activeBotMeta.jobTitle} role={activeBotMeta.role} />
                      </>
                    ) : (
                      <span className="center-header-title">
                        {botsSubView === "board"
                          ? "Aufgaben"
                          : botsSubView === "chat_group"
                            ? "Team-Chat"
                            : botsSubView === "roster"
                              ? "Roster & Crews"
                              : botsSubView === "traces"
                                ? "Trace-Inspektor"
                                : botsSubView === "checkpoints"
                                  ? "Checkpoints & Merge"
                                  : "Self-Mod Sandbox"}
                      </span>
                    )}
                  </div>

                  <div className="center-header-right">
                    <nav className="bots-subview-tabs" aria-label="Team-Bereiche">
                      <button
                        type="button"
                        className="bots-subview-tab"
                        onClick={() => handleSelectSubView("teams")}
                      >
                        Teams
                      </button>
                      <button
                        type="button"
                        className={`bots-subview-tab ${botsSubView === "chat_group" ? "active" : ""}`.trim()}
                        onClick={() => handleSelectSubView("chat_group")}
                      >
                        Team-Chat
                      </button>
                      <button
                        type="button"
                        className={`bots-subview-tab ${botsSubView === "board" ? "active" : ""}`.trim()}
                        onClick={() => handleSelectSubView("board")}
                      >
                        Aufgaben
                      </button>
                    </nav>
                    <div className="bots-header-controls" ref={setBotsControlsSlot} />
                    {bf.pendingPermissions.length > 0 && (
                      <button
                        type="button"
                        data-inbox-trigger="true"
                        className="btn xs accent"
                        onClick={() => setInboxOpen(true)}
                      >
                        <Bell size={12} strokeWidth={1.7} />
                        <span>{bf.pendingPermissions.length} Freigabe</span>
                      </button>
                    )}
                  </div>
                </header>
              ) : null}

              <main className="world-container">
                <div className={`world-pane${world === "chat" ? "" : " hidden"}`}>
                  <ChatTab
                    streamingStore={bf.streamingStore}
                    hydrated={bf.hydrated}
                    messages={bf.chatMessages}
                    cards={bf.chatCards}
                    toolCalls={bf.chatToolCalls}
                    turnCompletions={bf.chatTurnCompletions}
                    projects={bf.projects}
                    activeProject={activeProject}
                    tasksByProject={bf.tasksByProject}
                    quietStatus={bf.quietStatus}
                    agents={bf.agents}
                    activeModelLabel={
                      effectiveChatTarget
                        ? `${effectiveChatTarget.provider}/${effectiveChatTarget.model}`
                        : "mistral-hosted/mistral-large-latest"
                    }
                    providers={bf.providers}
                    selectedTarget={effectiveChatTarget}
                    onSelectTarget={handleSelectTarget}
                    contextPercent={contextBudget?.percent}
                    contextTooltip={contextBudget?.tooltip}
                    gitDiff={activeGitDiff}
                    turnDurationMs={bf.lastTurnDurationMs}
                    effort={effort}
                    autonomy={autonomy}
                    onChangeEffort={setEffort}
                    onChangeAutonomy={setAutonomy}
                    attachments={composerAttachmentsByTarget[chatTargetKey] ?? []}
                    onRemoveAttachment={(id) => removeComposerAttachment(chatTargetKey, id)}
                    onClearAttachments={(sent) => clearSentAttachments(chatTargetKey, sent)}
                    draft={chatDraftsByKey[chatTargetKey] ?? ""}
                    onDraftChange={(text) => setChatDraftsByKey((prev) => ({ ...prev, [chatTargetKey]: text }))}
                    hasPendingEscalations={pendingEscalationsCount > 0}
                    pendingEscalationsCount={pendingEscalationsCount}
                    onOpenNeedsYou={() => setNeedsYouOpen(true)}
                    onCreateSchedule={handleCreateSchedule}
                    costLabel={costLabel}
                    onSelectProject={setSelectedProjectId}
                    onSendChat={async (text) => {
                      await bf.sendChatOptimistic({
                        text,
                        projectId: activeProject?.id,
                        reasoningEffort: effort,
                        autonomyLevel: autonomy,
                      });
                    }}
                    onOpenNewProjectModal={() => setProjectModalOpen(true)}
                    onOpenProjectPreview={(projectId, artifactPath) => {
                      setSelectedProjectId(projectId);
                      const path = artifactPath ?? "plans/roadmap.md";
                      const kind: BrowserTabKind =
                        path.endsWith(".glb") || path.endsWith(".gltf")
                          ? "model_3d"
                          : /\.(png|jpg|jpeg|svg|webp)$/i.test(path)
                            ? "image"
                            : "doc";
                      openBrowserTab({
                        projectId,
                        kind,
                        target: path,
                        label: path.split("/").pop() ?? path,
                      });
                    }}
                    onOpenDiffInBrowser={openDiffInBrowser}
                    onOpenBrowser={toggleBrowserSidebar}
                    onPrefetchBots={prefetchBotsTab}
                    onSwitchToBots={(projectId) => {
                      if (projectId) setSelectedProjectId(projectId);
                      setBotsSubView("chat_group");
                      setWorld("bots");
                      exitBrowserFullscreen();
                    }}
                    onOpenMemoryStudio={handleOpenMemoryStudio}
                    onMergeTask={async (projectId, taskId) => {
                      await bf.sendCommand({
                        type: "task.merge",
                        projectId,
                        taskId,
                        strategy: "squash",
                      });
                      pushToast("Task squash-merge queued for main", "success");
                    }}
                  />
                </div>
                {(hasVisitedBots || world === "bots") && (
                  <div className={`world-pane${world === "bots" ? "" : " hidden"}`}>
                    <LazyPaneErrorBoundary onRetry={handleRetryBotsTab}>
                      <Suspense
                        fallback={
                          <div className="chat-empty" aria-busy="true">
                            <div className="skeleton-stack" aria-hidden="true">
                              <div className="skeleton-bar" style={{ width: "68%" }} />
                              <div className="skeleton-bar" style={{ width: "82%" }} />
                            </div>
                          </div>
                        }
                      >
                        <LazyBotsTab
                          key={botsTabRetryNonce}
                        isVisible={botsVisible}
                        projects={bf.projects}
                        activeProject={activeProject}
                        agents={bf.agents}
                        metaAgentId={metaAgent?.id ?? null}
                        providers={bf.providers}
                        tasks={activeTasks}
                        goals={activeGoals}
                        profiles={bf.profiles}
                        crews={bf.crews}
                        engagements={activeProjectEngagements}
                        activeEngagementId={activeEngagementId}
                        onSelectEngagement={(engId) => {
                          if (!activeProject) return;
                          setActiveEngagementIdByProject((prev) => ({
                            ...prev,
                            [activeProject.id]: engId,
                          }));
                        }}
                        crossTeamAudits={activeCrossTeamAudits}
                        traces={bf.traces}
                        skillsCatalog={bf.skillsCatalog}
                        timelinesByAgent={bf.timelinesByAgent}
                        escalations={pendingEscalations}
                        streamingStore={bf.streamingStore}
                        artifacts={activeArtifacts}
                        debates={activeDebates}
                        debateMessagesByDebate={bf.debateMessagesByDebate}
                        verifications={activeVerifications}
                        checkpoints={activeCheckpoints}
                        lastMergeFailure={bf.lastMergeFailure}
                        onClearMergeFailure={bf.clearMergeFailure}
                        gitDiff={activeGitDiff}
                        activeSubView={botsSubView}
                        conversationKey={botsTargetKey}
                        activeAgentId={activeAgent?.id ?? null}
                        selfModProposals={bf.selfModProposals}
                        draft={chatDraftsByKey[botsTargetKey] ?? ""}
                        onDraftChange={(text) => setChatDraftsByKey((prev) => ({ ...prev, [botsTargetKey]: text }))}
                        attachments={composerAttachmentsByTarget[botsTargetKey] ?? []}
                        onRemoveAttachment={(id) => removeComposerAttachment(botsTargetKey, id)}
                        onClearAttachments={(sent) => clearSentAttachments(botsTargetKey, sent)}
                        headerControlsSlot={botsControlsSlot}
                        costSummary={bf.quietStatus.costSummary ?? null}
                        monogramMode={monogramMode}
                        hasPendingEscalations={pendingEscalationsCount > 0}
                        pendingEscalationsCount={pendingEscalationsCount}
                        onOpenNeedsYou={() => setNeedsYouOpen(true)}
                        onCreateSchedule={handleCreateSchedule}
                        costLabel={costLabel}
                        onInspectBot={(agent) => {
                          setInspectedProfileId(agent.profileId ?? null);
                          setInspectedAgentId(agent.id);
                        }}
                        onInspectProfile={(profile, linkedAgent) => {
                          setInspectedProfileId(profile.id);
                          setInspectedAgentId(linkedAgent?.id ?? null);
                        }}
                        onSelectSubView={handleSelectSubView}
                        drawerOpen={drawerOpen}
                        onToggleDrawer={() => setDrawerOpen((o) => !o)}
                        onOpenProjectModal={() => setProjectModalOpen(true)}
                        onOpenBotSpawnModal={() => setBotSpawnModalOpen(true)}
                        onOpenBrowserItem={openBrowserItem}
                        onSendCommand={bf.sendCommand}
                        onFetchCheckpoints={bf.fetchCheckpoints}
                        onRefreshRoster={async () => {
                          await Promise.all([bf.fetchProfiles(), bf.fetchCrews(), bf.fetchSkillsCatalog()]);
                        }}
                        onFetchTraces={bf.fetchTraces}
                        onFetchTraceSpans={bf.fetchTraceSpans}
                        onNotifyError={(msg) => pushToast(msg, "error")}
                        teamChatMessages={activeTeamChatMessages}
                        teamChatMessagesByEngagement={bf.teamChatMessagesByEngagement}
                        mergeQueue={activeMergeQueue}
                        providerInstances={bf.providerInstances}
                        mcpServers={bf.mcpServers}
                        onLoadTeamChatHistory={bf.loadTeamChatHistory}
                        onSendTeamChatMessage={bf.sendTeamChatMessage}
                        onSendPmMessage={bf.sendPmMessage}
                        onOpenDebate={bf.openDebate}
                        onEnqueueMerge={bf.enqueueMerge}
                        onCancelTask={bf.cancelTask}
                        onDispatchTask={bf.dispatchTask}
                        onDecideEscalation={bf.decideEscalation}
                        onSnoozeEscalation={bf.snoozeEscalation}
                        onCreateBotProfile={bf.createBotProfile}
                        onUpdateBotProfile={bf.updateBotProfile}
                        onBindMcpServerToBot={bf.bindMcpServerToBot}
                      />
                    </Suspense>
                    </LazyPaneErrorBoundary>
                  </div>
                )}
              </main>
            </section>

            {browserOpen && (
              <Suspense fallback={null}>
                <BrowserWorkspaceShell dockMode={browserDockMode}>
                  <InAppBrowser
                  project={activeProject}
                  artifacts={activeArtifacts}
                  annotations={activeAnnotations}
                  repoFiles={activeRepoFiles}
                  gitDiff={activeGitDiff}
                  activeAgentId={activeCodeAgentId}
                  tabs={projectBrowserTabs}
                  activeTabId={activeBrowserTabId}
                  expanded={browserDockMode === "fullscreen"}
                  dockMode={browserDockMode}
                  onChangeDockMode={(next) => {
                    setBrowserDockMode(next);
                    try {
                      localStorage.setItem(LS_BROWSER_DOCK, next);
                    } catch {
                      // Ignore storage write errors.
                    }
                  }}
                  attachmentDestinations={attachmentDestinations}
                  onImportToChat={handleImportAttachment}
                  onArtifactSaved={(filePath) => {
                    if (activeProject) {
                      void bf.refreshProjectCodeContext(activeProject.id, activeCodeAgentId);
                      pushToast(`Saved ${filePath}`, "success");
                    }
                  }}
                  onSelectTab={(tabId) => {
                    if (activeProject) {
                      setActiveTabIdByProject((prev) => ({ ...prev, [activeProject.id]: tabId }));
                    }
                  }}
                  onCloseTab={closeBrowserTab}
                  onOpenTab={openBrowserTab}
                  onToggleExpand={() =>
                    setBrowserDockMode((m) => (m === "fullscreen" ? "right" : "fullscreen"))
                  }
                  onCloseSidebar={() => {
                    setBrowserOpen(false);
                    if (browserDockMode === "fullscreen") setBrowserDockMode("right");
                  }}
                  onRefreshContext={() => {
                    if (activeProject) {
                      void bf.refreshProjectCodeContext(activeProject.id, activeCodeAgentId);
                    }
                  }}
                  onCreateAnnotation={async (params) => {
                    if (!activeProject) return;
                    await bf.sendCommand({
                      type: "annotation.create",
                      projectId: activeProject.id,
                      anchor: params.anchor,
                      comment: params.comment,
                      snapshotDataUrl: params.snapshotDataUrl,
                      requestFixNow: params.requestFixNow,
                    });
                    pushToast(
                      params.requestFixNow
                        ? "Fix Now annotation dispatched to team"
                        : "Annotation saved",
                      "success",
                    );
                  }}
                  onResolveAnnotation={async (annotationId, status) => {
                    await bf.sendCommand({ type: "annotation.resolve", annotationId, status });
                  }}
                  onSendCommand={bf.sendCommand}
                  onApproveAndMerge={(projectId) => {
                    setSelectedProjectId(projectId);
                    setWorld("bots");
                    exitBrowserFullscreen();
                    setBotsSubView("checkpoints");
                  }}
                />
              </BrowserWorkspaceShell>
              </Suspense>
            )}
          </div>
        </div>

      </div>

      {/* Single-Instance Bot Profile Seal Drawer */}
      {(inspectedAgent !== null || inspectedProfile !== null) && (
        <Suspense fallback={null}>
          <BotProfileDrawer
            agent={inspectedAgent}
            agents={bf.agents}
            open={inspectedAgent !== null || inspectedProfile !== null}
            onClose={() => {
              setInspectedAgentId(null);
              setInspectedProfileId(null);
            }}
            onPause={async (id) => {
              await bf.sendCommand({ type: "bot.pause", agentId: id });
            }}
            onResume={async (id) => {
              await bf.sendCommand({ type: "bot.resume", agentId: id });
            }}
            onStop={async (id) => {
              await bf.sendCommand({ type: "bot.stop", agentId: id });
            }}
            onSteer={async (id, note) => {
              const targetAgent = bf.agents.find((a) => a.id === id);
              if (!targetAgent?.projectId) return;
              await bf.sendCommand({
                type: "bot.message",
                projectId: targetAgent.projectId,
                agentId: id,
                message: note,
                senderRole: "user",
              });
            }}
            costUsd={
              inspectedAgent?.projectId
                ? bf.quietStatus.costSummary?.byProjectUsd?.[inspectedAgent.projectId]
                : bf.quietStatus.costSummary?.globalDailyUsd
            }
            memoryFactsCount={bf.l2Facts.length}
            monogramMode={monogramMode}
            onToggleMonogram={() => setMonogramMode((m) => !m)}
            profile={inspectedProfile}
            profiles={bf.profiles}
            skillsCatalog={bf.skillsCatalog}
            profileMemory={inspectedProfileKey ? bf.botMemoryByProfile[inspectedProfileKey] ?? null : null}
            profileMetrics={inspectedProfileKey ? bf.botMetricsByProfile[inspectedProfileKey] ?? null : null}
            profileEvolutions={inspectedProfileKey ? bf.botEvolutionsByProfile[inspectedProfileKey] ?? [] : []}
            profileFeedback={inspectedProfileKey ? bf.botFeedbackByProfile[inspectedProfileKey] ?? [] : []}
            onFetchProfileDetails={bf.fetchProfileDetails}
            onSendCommand={bf.sendCommand}
            onNotifyError={(msg) => pushToast(msg, "error")}
            onToast={pushToast}
            providerInstances={bf.providerInstances}
            mcpServers={bf.mcpServers}
            onUpdateBotProfile={bf.updateBotProfile}
            onBindMcpServerToBot={bf.bindMcpServerToBot}
          />
        </Suspense>
      )}

      {/* Needs You Decision Rangefinder */}
      {needsYouOpen && (
        <Suspense fallback={null}>
          <NeedsYouRangefinder
            open={needsYouOpen}
            escalations={pendingEscalations}
            agents={bf.agents}
            projects={bf.projects}
            onClose={() => setNeedsYouOpen(false)}
            onRespond={async (escalationId, decision) => {
              await bf.sendCommand({ type: "escalation.respond", escalationId, decision });
            }}
            onDecide={async (escalationId, decision, customReply) => {
              await bf.decideEscalation(escalationId, decision, customReply);
            }}
            onSnooze={async (escalationId, snoozeUntil) => {
              await bf.snoozeEscalation(escalationId, snoozeUntil);
            }}
            onRequestSecondOpinion={async (escalationId) => {
              await bf.sendCommand({ type: "escalation.second_opinion", escalationId });
            }}
            onOpenMerge={(projectId) => {
              setSelectedProjectId(projectId);
              setWorld("bots");
              exitBrowserFullscreen();
              setBotsSubView("checkpoints");
              setNeedsYouOpen(false);
            }}
          />
        </Suspense>
      )}

      {/* Floating Escalation Inbox Popover */}
      {inboxOpen && (
        <Suspense fallback={null}>
          <EscalationInbox
            open={inboxOpen}
            onClose={() => setInboxOpen(false)}
            quietStatus={bf.quietStatus}
            pendingPermissions={bf.pendingPermissions}
            agents={bf.agents}
            projects={bf.projects}
            onPermissionRespond={async (permissionId, decision) => {
              await bf.sendCommand({ type: "permission.respond", permissionId, decision });
            }}
            onResolveUnknown={async (admissionId, expectedGeneration) => {
              await bf.sendCommand({ type: "session.resolve_unknown", admissionId, expectedGeneration });
            }}
            onDismissNotice={async (noticeId) => {
              await bf.sendCommand({ type: "inbox.dismiss", noticeId });
            }}
            onJumpToProjectMerge={(projectId) => {
              setSelectedProjectId(projectId);
              setWorld("bots");
              exitBrowserFullscreen();
              setBotsSubView("checkpoints");
            }}
          />
        </Suspense>
      )}

      {/* Wave 4 Studio Modals */}
      {projectModalOpen && (
        <Suspense fallback={null}>
          <ProjectModal
            open={projectModalOpen}
            onClose={() => setProjectModalOpen(false)}
            onSubmit={async (input) => {
              const res = await bf.sendCommand<{ project: { id: string }; projectManager: { id: string } }>({
                type: "project.create",
                name: input.name,
                ...(input.slug ? { slug: input.slug } : {}),
                ...(input.externalRepoPath ? { externalRepoPath: input.externalRepoPath } : {}),
                seedDemoArtifacts: input.seedDemoArtifacts,
                ...(input.verifyChecks.length > 0 ? { verifyChecks: input.verifyChecks } : {}),
              });
              if (world === "bots") selectBotsTeam(res.project.id);
              else {
                setSelectedProjectId(res.project.id);
                setSelectedAgentId(res.projectManager?.id ?? null);
              }
              pushToast(`Project "${input.name}" provisioned`, "success");
            }}
          />
        </Suspense>
      )}

      {botSpawnModalOpen && (
        <Suspense fallback={null}>
          <BotSpawnModal
            open={botSpawnModalOpen}
            project={activeProject}
            providers={bf.providers}
            onClose={() => setBotSpawnModalOpen(false)}
            onSubmit={async (input) => {
              const res = await bf.sendCommand<{ agent: { id: string; name: string } }>({
                type: "bot.spawn",
                projectId: input.projectId,
                name: input.name,
                scope: input.scope,
                ...(input.provider ? { provider: input.provider } : {}),
                ...(input.model ? { model: input.model } : {}),
                autonomyLevel: input.autonomyLevel,
                reasoningEffort: input.reasoningEffort,
              });
              setSelectedProjectId(input.projectId);
              setSelectedAgentId(res.agent.id);
              setBotsSubView("chat_single");
              setWorld("bots");
              exitBrowserFullscreen();
              pushToast(`Spawned ${res.agent.name}`, "success");
            }}
          />
        </Suspense>
      )}

      {settingsOpen && (
        <Suspense fallback={null}>
          <SettingsView
            open={settingsOpen}
            onClose={() => setSettingsOpen(false)}
            theme={theme}
            onChangeTheme={setTheme}
            config={bf.configData}
            projects={bf.projects}
            activeProject={activeProject}
            providers={bf.providers}
            secretsPresence={bf.secretsPresence}
            onRefresh={bf.fetchConfigAndSecrets}
            onSaveSecret={bf.saveSecret}
            onDeleteSecret={bf.deleteSecret}
            onTestProvider={bf.testProviderConnection}
            onSendCommand={bf.sendCommand}
            providerInstances={bf.providerInstances}
            mcpServers={bf.mcpServers}
            onRefreshProviderInstances={bf.fetchProviderInstances}
            onUpsertProviderInstance={bf.upsertProviderInstance}
            onDeleteProviderInstance={bf.deleteProviderInstance}
            onTestProviderInstance={bf.testProviderInstance}
            onRefreshMcpServers={bf.fetchMcpServers}
            onUpsertMcpServer={bf.upsertMcpServer}
            onDeleteMcpServer={bf.deleteMcpServer}
            onTestMcpServer={bf.testMcpServer}
          />
        </Suspense>
      )}

      {memoryStudioOpen && (
        <Suspense fallback={null}>
          <MemoryL1Studio
            open={memoryStudioOpen}
            onClose={() => setMemoryStudioOpen(false)}
            projects={bf.projects}
            activeProject={activeProject}
            l1Memory={bf.l1Memory}
            l2Facts={bf.l2Facts}
            onRefreshMemory={bf.fetchMemoryStudio}
            onSendCommand={bf.sendCommand}
          />
        </Suspense>
      )}

      {skillStudioOpen && (
        <Suspense fallback={null}>
          <SkillStudio
            open={skillStudioOpen}
            onClose={() => setSkillStudioOpen(false)}
            tasks={Object.values(bf.tasksByProject).flat()}
            onSendCommand={bf.sendCommand}
            onToast={pushToast}
          />
        </Suspense>
      )}

      {/* Ctrl+K Quick-Jump Command Palette */}
      {paletteOpen && (
        <Suspense fallback={null}>
          <CommandPalette
            open={paletteOpen}
            query={paletteQuery}
            selectedIndex={paletteIndex}
            entries={paletteEntries}
            onClose={() => setPaletteOpen(false)}
            onQueryChange={(nextQuery) => {
              setPaletteQuery(nextQuery);
              setPaletteIndex(0);
            }}
            onSelectedIndexChange={setPaletteIndex}
            onExecute={executePaletteEntry}
          />
        </Suspense>
      )}

      {/* Unified Toast Stack */}
      <ToastStack toasts={toasts} onDismiss={dismissToast} />
    </div>
  );
}
