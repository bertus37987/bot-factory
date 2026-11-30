import {
  Activity,
  Bell,
  ChevronDown,
  ChevronRight,
  FolderPlus,
  GitBranch,
  Kanban,
  Layers,
  PanelLeftOpen,
  Plus,
  Sparkles,
  Users,
  WifiOff,
  X,
} from "lucide-react";
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type ComponentProps } from "react";
import type { AgentRecord, ArtifactEntry } from "@bot-factory/shared";
import { BotsTab, type BotsSubView } from "./bots/BotsTab";
import { TeamSwitcher } from "./bots/TeamSwitcher";
import { BrowserWorkspaceShell } from "./browser/BrowserWorkspaceShell";
import { InAppBrowser, type BrowserTab, type BrowserTabKind } from "./browser/InAppBrowser";
import type { AttachmentDestination, BrowserDockMode, ComposerAttachment } from "./browser/types";
import { ChatTab } from "./chat/ChatTab";
import {
  useBotFactory,
  useChatStreaming,
  useIsChatStreaming,
  type StreamingStore,
} from "./client/useBotFactory";
import { AuthUnlockGate, HydrationShell } from "./AuthGate";
import { DestinationRail } from "./DestinationRail";
import { AgentProfile } from "./components/AgentProfile";
import { BotAvatar, GroupAvatarCluster, JobTitlePill, resolveBotRole } from "./components/BotAvatars";
import {
  Cube3DTabIcon,
  DiffBranchIcon,
  DocTabIcon,
  ImageTabIcon,
} from "./components/BotFactoryIcons";
import { CommandPalette, type PaletteEntry } from "./components/CommandPalette";
import type { AutonomyLevel, ModelTargetSelection } from "./components/PrecisionComposer";
import type { ReasoningEffort } from "./components/ReasoningEffortSlider";
import { ResizeSplitter } from "./components/ResizeSplitter";
import { BotProfileDrawer } from "./components/seals/BotProfileDrawer";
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
import { BotSpawnModal } from "./studio/BotSpawnModal";
import { EscalationInbox } from "./studio/EscalationInbox";
import { NeedsYouRangefinder } from "./studio/NeedsYouRangefinder";
import { ProjectModal } from "./studio/ProjectModal";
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

function isEditableEventTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
  if (target.isContentEditable) return true;
  return Boolean(target.closest("[contenteditable='true']"));
}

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

function MainAgentHeaderProfile({
  streamingStore,
  metaAgentStatus,
  model,
  monogramMode,
  onOpenDrawer,
}: {
  streamingStore: StreamingStore;
  metaAgentStatus?: AgentRecord["status"];
  model?: string;
  monogramMode?: boolean;
  onOpenDrawer?: () => void;
}) {
  const streaming = useIsChatStreaming(streamingStore);
  const status = streaming ? "working" : metaAgentStatus;
  return (
    <AgentProfile
      name="Main Agent"
      role="orchestrator"
      job="Orchestrator"
      status={status}
      model={model}
      seed="main-agent"
      order="nous"
      monogramMode={monogramMode}
      onOpenDrawer={onOpenDrawer}
    />
  );
}

function ChatWorldPane({
  streamingStore,
  ...chatProps
}: Omit<ComponentProps<typeof ChatTab>, "streamingText" | "streamingThought"> & {
  streamingStore: StreamingStore;
}) {
  const { text, thought } = useChatStreaming(streamingStore);
  return <ChatTab {...chatProps} streamingText={text} streamingThought={thought} />;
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
  const [wallpaperPreset, setWallpaperPreset] = useState<WallpaperPreset>(() => readStoredWallpaper());
  const [monogramMode, setMonogramMode] = useState<boolean>(() => readStoredMonogramMode());
  const [world, setWorld] = useState<"chat" | "bots">("chat");
  const [drawerOpen, setDrawerOpen] = useState(() =>
    typeof window !== "undefined" ? window.innerWidth >= 1000 : true,
  );
  const [drawerWidth, setDrawerWidth] = useState<number>(() =>
    clampDrawerWidth(readStoredNumber(LS_DRAWER_W, 256)),
  );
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

  const [expandedSubagentParents, setExpandedSubagentParents] = useState<Record<string, boolean>>({});
  const [expandedProjectIds, setExpandedProjectIds] = useState<Record<string, boolean>>({});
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
    return () => {
      bf.unsubscribe(previewsTopic);
      bf.unsubscribe(boardTopic);
    };
  }, [activeProjectId, activeCodeAgentId, bf.subscribe, bf.unsubscribe, bf.refreshProjectCodeContext]);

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

  // Responsive <1000px drawer auto-collapse
  useEffect(() => {
    const mq = window.matchMedia("(max-width: 999px)");
    const onChange = (e: MediaQueryListEvent) => {
      setDrawerOpen(!e.matches);
    };
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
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

  const selectRosterBot = (agentId: string) => {
    exitBrowserFullscreen();
    handleSelectSubView("chat_single", agentId);
    if (window.matchMedia("(max-width: 999px)").matches) setDrawerOpen(false);
  };

  const selectBotsWorkspace = (view: BotsSubView) => {
    exitBrowserFullscreen();
    handleSelectSubView(view);
    if (window.matchMedia("(max-width: 999px)").matches) setDrawerOpen(false);
  };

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

  const activeBotMeta = activeAgent ? resolveBotRole(activeAgent) : null;
  const mainProfile = (
    <MainAgentHeaderProfile
      streamingStore={bf.streamingStore}
      metaAgentStatus={metaAgent?.status}
      model={effectiveChatTarget ? `${effectiveChatTarget.provider}/${effectiveChatTarget.model}` : undefined}
      monogramMode={monogramMode}
      onOpenDrawer={metaAgent ? () => setInspectedAgentId(metaAgent.id) : undefined}
    />
  );

  if (bf.authRequired) {
    return (
      <AuthUnlockGate
        unlockToken={unlockToken}
        unlockBusy={unlockBusy}
        unlockError={unlockError}
        onTokenChange={setUnlockToken}
        onBusyChange={setUnlockBusy}
        onErrorChange={setUnlockError}
        onUnlock={bf.unlockWithToken}
      />
    );
  }

  if (!bf.hydrated) {
    return <HydrationShell />;
  }

  return (
    <div className={`app-shell-v3${world === "bots" ? " bots-inbox-active" : ""}${browserOpen ? " workspace-browser-open" : ""}`}>
      <WallpaperBackdrop preset={wallpaperPreset} />

      {/* Destination Rail */}
      <DestinationRail
        world={world}
        botsSubView={botsSubView}
        browserOpen={browserOpen}
        inboxOpen={inboxOpen}
        memoryStudioOpen={memoryStudioOpen}
        skillStudioOpen={skillStudioOpen}
        settingsOpen={settingsOpen}
        theme={theme}
        runningBots={bf.quietStatus.runningBots}
        inboxAlertCount={inboxAlertCount}
        pendingEscalationsCount={pendingEscalationsCount}
        needsYouOpen={needsYouOpen}
        permissionsPending={bf.pendingPermissions.length > 0}
        onOpenMain={() => {
          setWorld("chat");
          exitBrowserFullscreen();
          setDrawerOpen(true);
        }}
        onOpenTeams={() => {
          // Only default to the group chat when entering Teams from elsewhere; re-clicking the rail
          // while already in Teams must not discard Board / Checkpoints / Self-Mod / bot views.
          if (world !== "bots") handleSelectSubView("chat_group");
          setWorld("bots");
          exitBrowserFullscreen();
          setDrawerOpen(true);
        }}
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
        rosterOpen={world === "bots" && botsSubView === "roster"}
        onOpenTraces={() => {
          setWorld("bots");
          exitBrowserFullscreen();
          setBotsSubView("traces");
        }}
        tracesOpen={world === "bots" && botsSubView === "traces"}
        onOpenSettings={() => {
          setSettingsOpen(true);
          void bf.fetchConfigAndSecrets().catch((err) => {
            pushToast(err instanceof Error ? err.message : String(err), "error");
          });
        }}
        onToggleTheme={() => setTheme((t) => (t === "vanta" ? "light" : "vanta"))}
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
          {/* Secondary Resizable & Collapsible Contextual Drawer */}
          {drawerOpen && (
            <>
              <aside className={`side-drawer ${world === "bots" ? "bots-inbox-drawer" : ""}`} style={{ width: drawerWidth }}>
                <button
                  type="button"
                  className="drawer-close-btn"
                  onClick={() => setDrawerOpen(false)}
                  aria-label="Close navigation panel"
                  title="Close panel (Ctrl+B)"
                >
                  <X size={13} strokeWidth={1.8} />
                </button>
              {world === "chat" ? (
                <>
                  <div className="drawer-header">
                    <span className="drawer-title">Conversations</span>
                  </div>

                  <div className="drawer-scroll">
                    <button
                      type="button"
                      className="drawer-new-btn"
                      onClick={() => setProjectModalOpen(true)}
                    >
                      <FolderPlus size={14} strokeWidth={1.6} />
                      <span>New Project</span>
                    </button>

                    <div className="drawer-section">
                      <div className="section-eyebrow">
                        <span>Projects</span>
                      </div>
                      {bf.projects.length === 0 && (
                        <div className="drawer-empty-hint">No projects yet. Create one to start.</div>
                      )}
                      {bf.projects.map((p) => {
                        const isActive = activeProject?.id === p.id;
                        const expanded = expandedProjectIds[p.id] ?? isActive;
                        const members = bf.agents.filter((a) => a.projectId === p.id && a.scope !== "sidekick");
                        const roles = members.map((a) => resolveBotRole(a).role);
                        return (
                          <div key={p.id} className="drawer-project-accordion">
                            <button
                              type="button"
                              className={`drawer-item drawer-project-row ${isActive ? "active" : ""}`}
                              aria-expanded={expanded}
                              onClick={() => {
                                setSelectedProjectId(p.id);
                                setExpandedProjectIds((prev) => ({ ...prev, [p.id]: isActive ? !expanded : true }));
                              }}
                            >
                              {expanded ? <ChevronDown size={12} strokeWidth={1.7} /> : <ChevronRight size={12} strokeWidth={1.7} />}
                              <span className="drawer-item-label">{p.name}</span>
                              <span className="drawer-item-meta">{members.length} {members.length === 1 ? "bot" : "bots"}</span>
                            </button>
                            {expanded && (
                              <div className="drawer-thread-list">
                                <button
                                  type="button"
                                  className={`drawer-thread-item ${isActive && world === "chat" ? "active" : ""}`}
                                  onClick={() => {
                                    setSelectedProjectId(p.id);
                                    setWorld("chat");
                                    exitBrowserFullscreen();
                                    if (window.matchMedia("(max-width: 999px)").matches) setDrawerOpen(false);
                                  }}
                                >
                                  <BotAvatar role="orchestrator" size={22} seed={`${p.id}-main`} />
                                  <span className="drawer-thread-copy">
                                    <span>Main Agent</span>
                                    <small>Decisions and delivery</small>
                                  </span>
                                </button>
                                <button
                                  type="button"
                                  className="drawer-thread-item"
                                  onClick={() => {
                                    setSelectedProjectId(p.id);
                                    setSelectedAgentId(null);
                                    setBotsSubView("chat_group");
                                    setWorld("bots");
                                    exitBrowserFullscreen();
                                    if (window.matchMedia("(max-width: 999px)").matches) setDrawerOpen(false);
                                  }}
                                >
                                  <GroupAvatarCluster roles={roles.length > 0 ? roles : ["team_lead"]} totalCount={members.length} size={22} />
                                  <span className="drawer-thread-copy">
                                    <span>Team Chat</span>
                                    <small>{members.length} {members.length === 1 ? "bot" : "bots"} in channel</small>
                                  </span>
                                </button>
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>

                    {activeProject && activeArtifacts.length > 0 && (
                      <div className="drawer-section drawer-files-section">
                        <div className="section-eyebrow">
                          <span>Files</span>
                        </div>
                        {activeArtifacts.map((art) => (
                          <button
                            key={art.relativePath}
                            type="button"
                            className="drawer-item"
                            onClick={() => openArtifactInBrowser(art)}
                          >
                            {art.kind === "image" ? (
                              <ImageTabIcon size={14} />
                            ) : art.kind === "model_3d" ? (
                              <Cube3DTabIcon size={14} />
                            ) : (
                              <DocTabIcon size={14} />
                            )}
                            <span className="drawer-item-label">{art.name}</span>
                          </button>
                        ))}
                        <button
                          type="button"
                          className="drawer-item"
                          onClick={() => openDiffInBrowser(activeProject.id)}
                        >
                          <DiffBranchIcon size={14} />
                          <span className="drawer-item-label">
                            Git Diff ({activeGitDiff?.filesChanged ?? 0})
                          </span>
                        </button>
                      </div>
                    )}
                  </div>
                </>
              ) : (
                <>
                  <div className="drawer-header">
                    <span className="drawer-title">Team Workspace</span>
                    <button
                      type="button"
                      className="btn xs"
                      onClick={() => setProjectModalOpen(true)}
                    >
                      <Plus size={12} strokeWidth={1.6} />
                      <span>Project</span>
                    </button>
                  </div>

                  <div className="drawer-scroll">
                    {bf.projects.length === 0 && (
                      <div className="drawer-empty-hint">
                        No projects yet. Use <b>+ Project</b> to start.
                      </div>
                    )}

                    {(activeProject ? [activeProject] : []).map((p) => {
                      const allProjectBots = projectAgents;
                      const topLevelBots = allProjectBots.filter((a) => a.scope !== "sidekick");
                      const clusterRoles = topLevelBots.map((b) => resolveBotRole(b).role);

                      return (
                        <div key={p.id} className="drawer-section">
                          <div className="drawer-proj-row">
                            <div className="drawer-proj-title">
                              <span>{p.name}</span>
                            </div>
                            <button
                              type="button"
                              className="btn xs ghost"
                              title="Spawn a new peer bot in an isolated worktree"
                              onClick={() => {
                                setSelectedProjectId(p.id);
                                setBotSpawnModalOpen(true);
                              }}
                            >
                              <Plus size={12} strokeWidth={1.6} />
                              <span>Bot</span>
                            </button>
                          </div>

                          <button
                            type="button"
                            className={`bot-roster-row ${botsSubView === "chat_group" ? "active" : ""}`}
                            aria-current={botsSubView === "chat_group" ? "true" : undefined}
                            onClick={() => selectBotsTeam(p.id)}
                          >
                            <GroupAvatarCluster
                              roles={clusterRoles.length > 0 ? clusterRoles : ["team_lead", "builder"]}
                              totalCount={topLevelBots.length}
                              size={32}
                            />
                            <div className="bot-roster-copy">
                              <div className="bot-roster-top">
                                <span className="bot-roster-name">Group Chat</span>
                              </div>
                              <div className="bot-roster-sub">
                                {topLevelBots.length} {topLevelBots.length === 1 ? "bot" : "bots"} in channel
                              </div>
                            </div>
                          </button>

                          {topLevelBots.map((bot) => {
                            const meta = resolveBotRole(bot);
                            const isSel = activeAgent?.id === bot.id && botsSubView === "chat_single";
                            const subagents = allProjectBots.filter(
                              (s) => s.scope === "sidekick" && s.parentAgentId === bot.id,
                            );
                            const subExpanded = expandedSubagentParents[bot.id] ?? true;

                            return (
                              <div key={bot.id} style={{ display: "flex", flexDirection: "column", gap: 2 }}>
                                <button
                                  type="button"
                                  className={`bot-roster-row ${isSel ? "active" : ""}`}
                                  aria-current={isSel ? "true" : undefined}
                                  onClick={() => selectRosterBot(bot.id)}
                                >
                                  <BotAvatar
                                    role={meta.role}
                                    size={30}
                                    live
                                    decorative
                                    agentStatus={bot.status}
                                    seed={bot.id}
                                  />
                                  <div className="bot-roster-copy">
                                    <div className="bot-roster-top">
                                      <span className="bot-roster-name">{bot.name}</span>
                                      <JobTitlePill label={meta.jobTitle} role={meta.role} />
                                    </div>
                                    <div className="bot-roster-sub">
                                      {bot.status.replaceAll("_", " ")}
                                      {bot.lastSummary ? ` · ${bot.lastSummary}` : ""}
                                    </div>
                                  </div>
                                </button>

                                {subagents.length > 0 && (
                                  <div className="subagent-tree">
                                    <button
                                      type="button"
                                      className="subagent-tree-toggle"
                                      aria-expanded={subExpanded}
                                      onClick={() =>
                                        setExpandedSubagentParents((prev) => ({
                                          ...prev,
                                          [bot.id]: !subExpanded,
                                        }))
                                      }
                                    >
                                      {subExpanded ? <ChevronDown size={11} /> : <ChevronRight size={11} />}
                                      <span>Subagents ({subagents.length})</span>
                                    </button>
                                    {subExpanded &&
                                      subagents.map((sub) => {
                                        const subSel =
                                          activeAgent?.id === sub.id && botsSubView === "chat_single";
                                        return (
                                          <button
                                            key={sub.id}
                                            type="button"
                                            className={`subagent-node ${subSel ? "active" : ""}`}
                                            aria-current={subSel ? "true" : undefined}
                                            onClick={() => selectRosterBot(sub.id)}
                                          >
                                            <BotAvatar
                                              live
                                              decorative
                                              role="cub"
                                              size={22}
                                              active={sub.status === "working"}
                                              agentStatus={sub.status}
                                              seed={sub.id}
                                            />
                                            <span className="drawer-item-label">{sub.name}</span>
                                            <span className="mono-tag">{sub.subagentMode ?? "readonly"}</span>
                                          </button>
                                        );
                                      })}
                                  </div>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      );
                    })}

                    <div className="drawer-section drawer-tools-section">
                      <div className="section-eyebrow">
                        <span>Workspace</span>
                      </div>
                      <button
                        type="button"
                        className={`drawer-item ${botsSubView === "board" ? "active" : ""}`}
                        onClick={() => selectBotsWorkspace("board")}
                      >
                        <Kanban size={14} strokeWidth={1.6} />
                        <span className="drawer-item-label">Task Board</span>
                        <span className="mono-tag">{activeTasks.length}</span>
                      </button>
                      <button
                        type="button"
                        className={`drawer-item ${botsSubView === "roster" ? "active" : ""}`}
                        onClick={() => selectBotsWorkspace("roster")}
                      >
                        <Users size={14} strokeWidth={1.6} />
                        <span className="drawer-item-label">Roster &amp; Crews</span>
                        <span className="mono-tag">{bf.profiles.length}</span>
                      </button>
                      <button
                        type="button"
                        className={`drawer-item ${botsSubView === "traces" ? "active" : ""}`}
                        onClick={() => selectBotsWorkspace("traces")}
                      >
                        <Activity size={14} strokeWidth={1.6} />
                        <span className="drawer-item-label">Trace Inspector</span>
                        <span className="mono-tag">{bf.traces.length}</span>
                      </button>
                      <button
                        type="button"
                        className={`drawer-item ${botsSubView === "checkpoints" ? "active" : ""}`}
                        onClick={() => selectBotsWorkspace("checkpoints")}
                      >
                        <GitBranch size={14} strokeWidth={1.6} />
                        <span className="drawer-item-label">Checkpoints &amp; Merge</span>
                        <span className="mono-tag">{activeCheckpoints.length}</span>
                      </button>
                      <button
                        type="button"
                        className={`drawer-item ${botsSubView === "selfmod" ? "active" : ""}`}
                        onClick={() => selectBotsWorkspace("selfmod")}
                      >
                        <Layers size={14} strokeWidth={1.6} />
                        <span className="drawer-item-label">Self-Mod Sandbox</span>
                        <span className="mono-tag">{bf.selfModProposals.length}</span>
                      </button>
                    </div>
                  </div>
                </>
              )}
            </aside>
            <ResizeSplitter
              orientation="vertical"
              edge="right"
              className="side-drawer-splitter"
              ariaLabel="Resize sidebar width"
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
              {!bf.connected && (
                <div className="ws-banner" role="status">
                  <div className="ws-banner-left">
                    <WifiOff size={14} strokeWidth={1.7} />
                    <span>
                      Daemon WebSocket disconnected — reconnecting to 127.0.0.1
                      {bf.reconnectingAttempt > 0 ? ` (attempt ${bf.reconnectingAttempt})` : ""}…
                    </span>
                  </div>
                  <span className="mono-tag">Read-only until restored</span>
                </div>
              )}

              <header className={`center-header${world === "bots" ? " bots-topbar" : ""}`}>
                <div className="center-header-left">
                  {!drawerOpen && (
                    <button
                      type="button"
                      className="btn xs ghost drawer-reopen-btn"
                      onClick={() => setDrawerOpen(true)}
                      aria-label="Open navigation panel"
                      title="Open panel (Ctrl+B)"
                    >
                      <PanelLeftOpen size={15} strokeWidth={1.7} />
                    </button>
                  )}
                  {world === "bots" && (
                    <TeamSwitcher projects={bf.projects} agents={bf.agents} project={activeProject} onSelect={selectBotsTeam} />
                  )}
                  {world === "chat" ? (
                    <>
                      {mainProfile}
                      <span className="center-header-title">Main Agent</span>
                      {activeProject && <span className="mono-tag main-header-project">{activeProject.name}</span>}
                    </>
                  ) : botsSubView === "chat_group" && activeProject ? null : botsSubView === "chat_single" && activeAgent && activeBotMeta ? (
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
                      <span className="bots-inspected-model" title={`${activeAgent.provider}/${activeAgent.model}`}>
                        {activeAgent.model}
                      </span>
                      {activeAgent.worktreeBranch && (
                        <span className="mono-tag">{activeAgent.worktreeBranch}</span>
                      )}
                      <button
                        type="button"
                        className="btn xs ghost"
                        onClick={() => setInspectedAgentId(activeAgent.id)}
                        title={`Inspect ${activeAgent.name} seal & telemetry`}
                      >
                        Inspect
                      </button>
                    </>
                  ) : (
                    <span className="center-header-title">
                      {botsSubView === "board"
                        ? "Task Board"
                        : botsSubView === "roster"
                          ? "Roster & Crews"
                          : botsSubView === "traces"
                            ? "HTIR Trace Waterfall"
                            : botsSubView === "checkpoints"
                              ? "Checkpoints & Merge"
                              : "Self-Mod Sandbox"}
                    </span>
                  )}
                </div>

                <div className="center-header-right">
                  {world === "bots" && <div className="bots-header-controls" ref={setBotsControlsSlot} />}
                  {bf.pendingPermissions.length > 0 && (
                    <button
                      type="button"
                      data-inbox-trigger="true"
                      className="btn xs accent"
                      onClick={() => setInboxOpen(true)}
                    >
                      <Bell size={12} strokeWidth={1.7} />
                      <span>{bf.pendingPermissions.length} Permission</span>
                    </button>
                  )}
                </div>
              </header>

              <main className="world-container">
                {world === "chat" ? (
                  <div className="world-pane">
                    <ChatWorldPane
                      streamingStore={bf.streamingStore}
                      messages={bf.chatMessages}
                      cards={bf.chatCards}
                      projects={bf.projects}
                      activeProject={activeProject}
                      tasksByProject={bf.tasksByProject}
                      quietStatus={bf.quietStatus}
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
                        await bf.sendCommand({
                          type: "chat.send",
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
                      onSwitchToBots={(projectId) => {
                        if (projectId) setSelectedProjectId(projectId);
                        setBotsSubView("chat_group");
                        setWorld("bots");
                        exitBrowserFullscreen();
                      }}
                      onOpenMemoryStudio={() => {
                        setMemoryStudioOpen(true);
                        void bf.fetchMemoryStudio(activeProject?.id).catch(() => {});
                      }}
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
                ) : (
                  <div className="world-pane">
                    <BotsTab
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
                    />
                  </div>
                )}
              </main>
            </section>

            {browserOpen && (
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
            )}
          </div>
        </div>

        {/* Quiet 28px Keyboard Footer + Wallpaper Toggle */}
        <footer className="keyboard-footer">
          <div className="keyboard-footer-keys">
            <button
              type="button"
              className="keyboard-footer-item"
              onClick={() => {
                setPaletteOpen(true);
                setPaletteQuery("");
                setPaletteIndex(0);
              }}
              style={{ border: "none", background: "transparent", font: "inherit", cursor: "pointer", padding: 0 }}
            >
              <span className="keyboard-footer-kbd">⌘ K</span>
              <span>Command</span>
            </button>
            <span aria-hidden="true">·</span>
            <button
              type="button"
              className="keyboard-footer-item"
              onClick={toggleBrowserSidebar}
              style={{ border: "none", background: "transparent", font: "inherit", cursor: "pointer", padding: 0 }}
            >
              <span className="keyboard-footer-kbd">V</span>
              <span>Preview</span>
            </button>
            <span aria-hidden="true">·</span>
            <button
              type="button"
              className="keyboard-footer-item"
              onClick={() => openDiffInBrowser(activeProject?.id)}
              style={{ border: "none", background: "transparent", font: "inherit", cursor: "pointer", padding: 0 }}
            >
              <span className="keyboard-footer-kbd">D</span>
              <span>Diff</span>
            </button>
            <span aria-hidden="true">·</span>
            <button
              type="button"
              className="keyboard-footer-item"
              onClick={handlePauseOrResumeShortcut}
              style={{ border: "none", background: "transparent", font: "inherit", cursor: "pointer", padding: 0 }}
            >
              <span className="keyboard-footer-kbd">P</span>
              <span>Pause</span>
            </button>
            <span aria-hidden="true">·</span>
            <button
              type="button"
              className="keyboard-footer-item"
              onClick={() => setNeedsYouOpen((o) => !o)}
              style={{
                border: "none",
                background: "transparent",
                color: pendingEscalationsCount > 0 ? "var(--nous-vermilion, #ff8442)" : undefined,
                font: "inherit",
                cursor: "pointer",
                padding: 0,
              }}
            >
              <span className="keyboard-footer-kbd">Alt+N</span>
              <span>Needs You{pendingEscalationsCount > 0 ? ` (${pendingEscalationsCount})` : ""}</span>
            </button>
          </div>

          <div className="keyboard-footer-meta">
            <button
              type="button"
              data-testid="wallpaper-toggle-btn"
              onClick={() =>
                setWallpaperPreset((preset) =>
                  preset === "vanta-field" ? "mist-slate" : "vanta-field",
                )
              }
              title={`Switch wallpaper preset (current: ${wallpaperPreset})`}
              style={{
                display: "inline-flex",
                alignItems: "center",
                gap: 5,
                border: "none",
                background: "transparent",
                color: "var(--ink-muted)",
                font: "inherit",
                cursor: "pointer",
                padding: "2px 4px",
              }}
            >
              <Sparkles size={10} strokeWidth={1.6} />
              <span>{wallpaperPreset === "vanta-field" ? "Field: Vanta" : "Field: Mist"}</span>
            </button>
          </div>
        </footer>
      </div>

      {/* Single-Instance Bot Profile Seal Drawer */}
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
      />

      {/* Needs You Decision Rangefinder */}
      <NeedsYouRangefinder
        open={needsYouOpen}
        escalations={pendingEscalations}
        agents={bf.agents}
        projects={bf.projects}
        onClose={() => setNeedsYouOpen(false)}
        onRespond={async (escalationId, decision) => {
          await bf.sendCommand({ type: "escalation.respond", escalationId, decision });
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

      {/* Floating Escalation Inbox Popover */}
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

      {/* Wave 4 Studio Modals */}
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

      {settingsOpen && (
        <Suspense fallback={null}>
          <SettingsView
            open={settingsOpen}
            onClose={() => setSettingsOpen(false)}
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

      {/* Unified Toast Stack */}
      <ToastStack toasts={toasts} onDismiss={dismissToast} />
    </div>
  );
}
