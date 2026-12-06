import {
  Activity,
  AppWindow,
  ArrowLeft,
  ArrowRight,
  Box,
  ChevronRight,
  FileCode2,
  FileText,
  GitCompareArrows,
  Globe,
  Image as ImageIcon,
  Layers,
  Lock,
  Maximize2,
  Minimize2,
  PanelBottom,
  PanelRight,
  Plus,
  RefreshCw,
  Search,
  Terminal,
  X,
} from "lucide-react";
import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type JSX,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import type { ArtifactEntry, GitDiffResponse, ProjectRecord, RepoFileEntry } from "@bot-factory/shared";
import {
  breadcrumbSegments,
  formatBytes,
  validateLoopbackWebUrl,
  type BrowserDockMode,
  type BrowserTab,
  type BrowserTabKind,
  type ImageZoomMode,
  type Model3DPreset,
} from "./types";

export interface BrowserChromeProps {
  project: ProjectRecord | null;
  tabs: BrowserTab[];
  activeTab: BrowserTab | null;
  activeTabId: string | null;
  artifacts: ArtifactEntry[];
  repoFiles: RepoFileEntry[];
  gitDiff: GitDiffResponse | null;
  dockMode: BrowserDockMode;
  canBack: boolean;
  canForward: boolean;
  imageZoom: ImageZoomMode;
  model3dPreset: Model3DPreset | "";
  model3dWireframe: boolean;
  omniboxFeedback: string | null;
  onSelectTab: (tabId: string) => void;
  onCloseTab: (tabId: string) => void;
  onOpenTab: (tab: Omit<BrowserTab, "id">) => void;
  onBack: () => void;
  onForward: () => void;
  onReload: () => void;
  onChangeDockMode: (mode: BrowserDockMode) => void;
  onStartFloatDrag?: (e: ReactPointerEvent<HTMLElement>) => void;
  onCloseSidebar: () => void;
  onChangeImageZoom: (zoom: ImageZoomMode) => void;
  onSelectModel3DPreset: (preset: Model3DPreset) => void;
  onToggleModel3DWireframe: () => void;
  onClearOmniboxFeedback: () => void;
  onSetOmniboxFeedback: (msg: string | null) => void;
}

function TabKindIcon({ kind, size = 13 }: { kind: BrowserTabKind; size?: number }) {
  const sw = 1.6;
  // Icons inherit ink from the owning class so the active tab changes one colour, not two.
  switch (kind) {
    case "doc":
      return <FileText size={size} strokeWidth={sw} />;
    case "image":
      return <ImageIcon size={size} strokeWidth={sw} />;
    case "model_3d":
      return <Box size={size} strokeWidth={sw} />;
    case "code":
      return <FileCode2 size={size} strokeWidth={sw} />;
    case "diff":
      return <GitCompareArrows size={size} strokeWidth={sw} />;
    case "web":
      return <Globe size={size} strokeWidth={sw} />;
    case "variants":
      return <Layers size={size} strokeWidth={sw} />;
    case "surveillance":
      return <Activity size={size} strokeWidth={sw} />;
    case "terminal":
      return <Terminal size={size} strokeWidth={sw} />;
  }
}

function QuickGroup({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="iab-quickgroup" role="group" aria-label={label}>
      <div className="iab-quickgroup-label">{label}</div>
      {children}
    </div>
  );
}

function QuickItem({
  icon,
  primary,
  secondary,
  onClick,
}: {
  icon: ReactNode;
  primary: string;
  secondary?: string;
  onClick: () => void;
}) {
  return (
    <button type="button" className="iab-quickitem drawer-item" onClick={onClick}>
      <span className="iab-quickitem-icon" aria-hidden="true">
        {icon}
      </span>
      <span className="iab-quickitem-body">
        <span className="iab-quickitem-title">{primary}</span>
        {secondary && <span className="iab-quickitem-sub">{secondary}</span>}
      </span>
    </button>
  );
}

function QuickEmpty({ text }: { text: string }) {
  return <div className="iab-quickempty">{text}</div>;
}

function artifactToTabKind(kind: ArtifactEntry["kind"]): BrowserTabKind {
  if (kind === "image") return "image";
  if (kind === "model_3d") return "model_3d";
  return "doc";
}

export function BrowserChrome({
  project,
  tabs,
  activeTab,
  activeTabId,
  artifacts,
  repoFiles,
  gitDiff,
  dockMode,
  canBack,
  canForward,
  imageZoom,
  model3dPreset,
  model3dWireframe,
  omniboxFeedback,
  onSelectTab,
  onCloseTab,
  onOpenTab,
  onBack,
  onForward,
  onReload,
  onChangeDockMode,
  onStartFloatDrag,
  onCloseSidebar,
  onChangeImageZoom,
  onSelectModel3DPreset,
  onToggleModel3DWireframe,
  onClearOmniboxFeedback,
  onSetOmniboxFeedback,
}: BrowserChromeProps): JSX.Element {
  const [quickOpenVisible, setQuickOpenVisible] = useState(false);
  const [fileQuery, setFileQuery] = useState("");
  const [webUrlDraft, setWebUrlDraft] = useState("");
  const [webUrlError, setWebUrlError] = useState<string | null>(null);
  const [omniboxEditing, setOmniboxEditing] = useState(false);
  const [omniboxDraft, setOmniboxDraft] = useState("");

  const addBtnRef = useRef<HTMLButtonElement | null>(null);
  const quickSearchRef = useRef<HTMLInputElement | null>(null);
  const omniboxInputRef = useRef<HTMLInputElement | null>(null);
  const tabButtonRefs = useRef<Map<string, HTMLButtonElement>>(new Map());

  const projectId = project?.id ?? "";

  const closeQuickOpen = () => {
    setQuickOpenVisible(false);
    setWebUrlError(null);
    addBtnRef.current?.focus();
  };

  useEffect(() => {
    if (!quickOpenVisible) return;
    const focusTimer = setTimeout(() => quickSearchRef.current?.focus(), 0);
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        setQuickOpenVisible(false);
        setWebUrlError(null);
        addBtnRef.current?.focus();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      clearTimeout(focusTimer);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [quickOpenVisible]);

  useEffect(() => {
    setOmniboxEditing(false);
  }, [activeTabId]);

  useEffect(() => {
    if (omniboxEditing) {
      omniboxInputRef.current?.focus();
      omniboxInputRef.current?.select();
    }
  }, [omniboxEditing]);

  const docArtifacts = useMemo(
    () => artifacts.filter((a) => a.kind === "doc" || a.kind === "handoff"),
    [artifacts],
  );
  const visualArtifacts = useMemo(
    () => artifacts.filter((a) => a.kind === "image" || a.kind === "model_3d"),
    [artifacts],
  );
  const filteredFiles = useMemo(() => {
    const q = fileQuery.trim().toLowerCase();
    if (!q) return repoFiles.slice(0, 60);
    return repoFiles.filter((f) => f.relativePath.toLowerCase().includes(q)).slice(0, 60);
  }, [repoFiles, fileQuery]);

  const openQuickItem = (tab: Omit<BrowserTab, "id">) => {
    onOpenTab(tab);
    closeQuickOpen();
    onClearOmniboxFeedback();
  };

  const openWebDraft = (raw: string) => {
    const res = validateLoopbackWebUrl(raw);
    if (!res.allowed) {
      setWebUrlError(res.message);
      return;
    }
    setWebUrlError(null);
    setWebUrlDraft("");
    openQuickItem({
      kind: "web",
      target: res.normalizedUrl,
      label: res.normalizedUrl.replace(/^https?:\/\//i, ""),
      projectId,
    });
  };

  const enterOmniboxEdit = (initial?: string) => {
    onClearOmniboxFeedback();
    setOmniboxDraft(initial ?? activeTab?.target ?? "");
    setOmniboxEditing(true);
  };

  const commitOmnibox = () => {
    const raw = omniboxDraft.trim();
    setOmniboxEditing(false);
    if (!raw) return;

    // 1. Diff shorthand
    if (raw === "diff" || raw.toLowerCase() === "diff://head") {
      onClearOmniboxFeedback();
      onOpenTab({ kind: "diff", target: "diff://HEAD", label: "Git Diff", projectId });
      return;
    }

    // 2. Explicit or loopback URL
    const looksLikeUrl =
      /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(raw) ||
      /^(127\.0\.0\.1|localhost|\[::1\])(:\d+)?(\/.*)?$/i.test(raw);
    if (looksLikeUrl) {
      const res = validateLoopbackWebUrl(raw);
      if (!res.allowed) {
        onSetOmniboxFeedback(res.message);
        return;
      }
      onClearOmniboxFeedback();
      onOpenTab({
        kind: "web",
        target: res.normalizedUrl,
        label: res.normalizedUrl.replace(/^https?:\/\//i, ""),
        projectId,
      });
      return;
    }

    // 3. Repo or artifact path matching
    if (!project) {
      onSetOmniboxFeedback("Select or create a project before opening workspace files.");
      return;
    }

    const cleanPath = raw.replace(/^\.\//, "").replace(/\\/g, "/");
    const lower = cleanPath.toLowerCase();

    const exactArt = artifacts.find(
      (a) => a.relativePath.toLowerCase() === lower || a.name.toLowerCase() === lower,
    );
    if (exactArt) {
      onClearOmniboxFeedback();
      onOpenTab({
        kind: artifactToTabKind(exactArt.kind),
        target: exactArt.relativePath,
        label: exactArt.name,
        projectId: project.id,
      });
      return;
    }

    const exactRepo = repoFiles.find((f) => f.relativePath.toLowerCase() === lower);
    if (exactRepo) {
      onClearOmniboxFeedback();
      onOpenTab({
        kind: "code",
        target: exactRepo.relativePath,
        label: exactRepo.name,
        projectId: project.id,
      });
      return;
    }

    const matchingArtifacts = artifacts.filter(
      (a) => a.relativePath.toLowerCase().endsWith(`/${lower}`) || a.relativePath.toLowerCase().includes(lower),
    );
    const matchingRepo = repoFiles.filter(
      (f) => f.relativePath.toLowerCase().endsWith(`/${lower}`) || f.relativePath.toLowerCase().includes(lower),
    );
    const totalMatches = matchingArtifacts.length + matchingRepo.length;

    if (totalMatches === 1) {
      onClearOmniboxFeedback();
      if (matchingArtifacts[0]) {
        const a = matchingArtifacts[0];
        onOpenTab({
          kind: artifactToTabKind(a.kind),
          target: a.relativePath,
          label: a.name,
          projectId: project.id,
        });
      } else if (matchingRepo[0]) {
        const f = matchingRepo[0];
        onOpenTab({
          kind: "code",
          target: f.relativePath,
          label: f.name,
          projectId: project.id,
        });
      }
      return;
    }

    if (totalMatches > 1) {
      setFileQuery(cleanPath);
      setQuickOpenVisible(true);
      onSetOmniboxFeedback(`Multiple matches for "${cleanPath}". Pick one from Quick Open.`);
      return;
    }

    onSetOmniboxFeedback(`No matching artifact or repository file found for "${cleanPath}".`);
  };

  const handleTabKeyDown = (e: React.KeyboardEvent, idx: number, tabId: string) => {
    if (tabs.length === 0) return;
    let nextIdx: number | null = null;
    if (e.key === "ArrowRight") nextIdx = (idx + 1) % tabs.length;
    else if (e.key === "ArrowLeft") nextIdx = (idx - 1 + tabs.length) % tabs.length;
    else if (e.key === "Home") nextIdx = 0;
    else if (e.key === "End") nextIdx = tabs.length - 1;
    else if (e.key === "Delete" || e.key === "Backspace") {
      e.preventDefault();
      onCloseTab(tabId);
      return;
    }

    if (nextIdx !== null) {
      e.preventDefault();
      const targetTab = tabs[nextIdx];
      if (targetTab) {
        onSelectTab(targetTab.id);
        tabButtonRefs.current.get(targetTab.id)?.focus();
      }
    }
  };

  const segments = activeTab ? breadcrumbSegments(activeTab) : [];
  const activePanelId = activeTabId ? `iab-panel-${activeTabId}` : undefined;
  const quickOpenId = "iab-quickopen";

  const handleTabbarPointerDown = (e: ReactPointerEvent<HTMLDivElement>) => {
    if (dockMode !== "float" || !onStartFloatDrag) return;
    const target = e.target as HTMLElement | null;
    if (target?.closest('button, input, textarea, select, a, [role="tab"], [data-no-drag="true"]')) {
      return;
    }
    onStartFloatDrag(e);
  };

  return (
    <>
      {/* ============================ ROW 1: TAB BAR ============================ */}
      <div
        className={`iab-tabbar browser-chrome-tabs ${dockMode === "float" ? "is-float" : ""}`.trim()}
        onPointerDown={handleTabbarPointerDown}
      >
        <div className="iab-tabstrip browser-tablist" role="tablist" aria-label="Browser tabs">
          {tabs.map((tab, idx) => {
            const active = tab.id === activeTabId;
            return (
              <div
                key={tab.id}
                className={`iab-tab browser-tab ${active ? "active" : ""}`.trim()}
                onAuxClick={(e) => {
                  if (e.button === 1) {
                    e.preventDefault();
                    onCloseTab(tab.id);
                  }
                }}
              >
                <button
                  ref={(el) => {
                    if (el) tabButtonRefs.current.set(tab.id, el);
                    else tabButtonRefs.current.delete(tab.id);
                  }}
                  type="button"
                  role="tab"
                  id={`iab-tab-${tab.id}`}
                  aria-selected={active}
                  aria-controls={active ? activePanelId : undefined}
                  tabIndex={active ? 0 : -1}
                  title={tab.target}
                  className="iab-tab-trigger browser-tab-btn"
                  onClick={() => onSelectTab(tab.id)}
                  onKeyDown={(e) => handleTabKeyDown(e, idx, tab.id)}
                >
                  <TabKindIcon kind={tab.kind} />
                  <span className="iab-tab-label">{tab.label}</span>
                </button>
                <button
                  type="button"
                  className="iab-tab-close browser-tab-close"
                  aria-label={`Close ${tab.label}`}
                  title={`Close ${tab.label}`}
                  onClick={() => onCloseTab(tab.id)}
                >
                  <X size={11} strokeWidth={1.8} />
                </button>
              </div>
            );
          })}

          <button
            ref={addBtnRef}
            type="button"
            className={`iab-add-tab ${quickOpenVisible ? "active" : ""}`.trim()}
            aria-label="Open new browser tab"
            aria-expanded={quickOpenVisible}
            aria-controls={quickOpenId}
            aria-haspopup="dialog"
            title="Open doc, image, 3D model, code, diff, or local URL"
            onClick={() => {
              setQuickOpenVisible((v) => !v);
              setFileQuery("");
              setWebUrlError(null);
            }}
          >
            <Plus size={14} strokeWidth={1.6} />
          </button>
        </div>

        {/* Right Chrome Actions: 4-Mode Dock Switcher + Close */}
        <div className="iab-dock-switcher" role="group" aria-label="Browser layout mode">
          <button
            type="button"
            className="iab-chrome-btn iab-dock-btn iab-dock-right"
            aria-label="Dock Right"
            aria-pressed={dockMode === "right"}
            title="Dock Right"
            data-dock-btn="right"
            onClick={() => onChangeDockMode("right")}
          >
            <PanelRight size={13} strokeWidth={1.6} />
          </button>

          <button
            type="button"
            className="iab-chrome-btn iab-dock-btn iab-dock-bottom"
            aria-label="Dock Bottom"
            aria-pressed={dockMode === "bottom"}
            title="Dock Bottom"
            data-dock-btn="bottom"
            onClick={() => onChangeDockMode("bottom")}
          >
            <PanelBottom size={13} strokeWidth={1.6} />
          </button>

          <button
            type="button"
            className="iab-chrome-btn iab-dock-btn iab-dock-float"
            aria-label="Float"
            aria-pressed={dockMode === "float"}
            title="Float Window"
            data-dock-btn="float"
            onClick={() => onChangeDockMode("float")}
          >
            <AppWindow size={13} strokeWidth={1.6} />
          </button>

          <button
            type="button"
            className="iab-chrome-btn iab-dock-btn iab-expand"
            aria-label={dockMode === "fullscreen" ? "Restore browser size" : "Fullscreen"}
            aria-pressed={dockMode === "fullscreen"}
            title={dockMode === "fullscreen" ? "Restore" : "Fullscreen"}
            data-dock-btn="fullscreen"
            onClick={() => onChangeDockMode(dockMode === "fullscreen" ? "right" : "fullscreen")}
          >
            {dockMode === "fullscreen" ? (
              <Minimize2 size={13} strokeWidth={1.6} />
            ) : (
              <Maximize2 size={13} strokeWidth={1.6} />
            )}
          </button>

          <button
            type="button"
            className="iab-chrome-btn iab-icon-btn iab-close"
            aria-label="Close browser"
            title="Close browser"
            onClick={onCloseSidebar}
          >
            <X size={14} strokeWidth={1.6} />
          </button>
        </div>
      </div>

      {/* ========================= ROW 2: ADDRESS BAR =========================== */}
      <div className="iab-addressbar browser-chrome-nav">
        <button
          type="button"
          className="iab-nav-btn iab-icon-btn"
          aria-label="Back"
          title="Back"
          disabled={!canBack}
          onClick={onBack}
        >
          <ArrowLeft size={14} strokeWidth={1.6} />
        </button>

        <button
          type="button"
          className="iab-nav-btn iab-icon-btn"
          aria-label="Forward"
          title="Forward"
          disabled={!canForward}
          onClick={onForward}
        >
          <ArrowRight size={14} strokeWidth={1.6} />
        </button>

        <button type="button" className="iab-nav-btn iab-icon-btn" aria-label="Reload" title="Reload current view" onClick={onReload}>
          <RefreshCw size={13} strokeWidth={1.6} />
        </button>

        {/* Interactive breadcrumb / URL omnibox */}
        <div
          className={`iab-omnibox browser-omnibox ${omniboxEditing ? "is-editing" : ""} ${
            omniboxFeedback ? "is-warning" : ""
          }`.trim()}
          role={omniboxEditing ? undefined : "button"}
          tabIndex={omniboxEditing ? undefined : 0}
          aria-label={omniboxEditing ? undefined : "Edit path or local loopback URL"}
          onClick={() => {
            if (!omniboxEditing) enterOmniboxEdit();
          }}
          onKeyDown={(e) => {
            if (omniboxEditing) return;
            if (e.key === "Enter" || e.key === " ") {
              e.preventDefault();
              enterOmniboxEdit();
            }
          }}
        >
          {activeTab?.kind === "web" ? (
            <Lock size={11} strokeWidth={1.6} className="iab-omnibox-kind" aria-hidden="true" />
          ) : activeTab ? (
            <span className="iab-omnibox-kind" aria-hidden="true">
              <TabKindIcon kind={activeTab.kind} size={11} />
            </span>
          ) : null}

          {omniboxEditing || !activeTab ? (
            <input
              ref={omniboxInputRef}
              className="iab-omnibox-input"
              aria-label="Path or local loopback URL"
              value={omniboxEditing ? omniboxDraft : ""}
              placeholder="Type a file path (e.g. plans/roadmap.md) or http://127.0.0.1:3000..."
              spellCheck={false}
              onFocus={() => {
                if (!omniboxEditing) enterOmniboxEdit();
              }}
              onBlur={() => setOmniboxEditing(false)}
              onChange={(e) => {
                setOmniboxDraft(e.target.value);
                if (omniboxFeedback) onClearOmniboxFeedback();
              }}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  commitOmnibox();
                } else if (e.key === "Escape") {
                  e.preventDefault();
                  setOmniboxEditing(false);
                  onClearOmniboxFeedback();
                }
              }}
            />
          ) : (
            <div className="iab-omnibox-breadcrumbs" title="Click to type a path or local URL">
              {segments.map((seg, idx) => {
                const isLast = idx === segments.length - 1;
                const isFolderPrefix =
                  !isLast &&
                  (activeTab.kind === "code" || activeTab.kind === "doc") &&
                  !(activeTab.kind === "code" && idx === 0);
                return (
                  <span key={`${seg}-${idx}`} className={`iab-crumb ${isLast ? "is-current" : ""}`.trim()}>
                    {idx > 0 && <ChevronRight size={11} strokeWidth={1.6} className="iab-crumb-sep" aria-hidden="true" />}
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        if (isFolderPrefix) {
                          const start = activeTab.kind === "code" ? 1 : 0;
                          const prefix = segments.slice(start, idx + 1).join("/");
                          setFileQuery(prefix ? `${prefix}/` : "");
                          setQuickOpenVisible(true);
                        } else {
                          enterOmniboxEdit(activeTab.target);
                        }
                      }}
                    >
                      {seg}
                    </button>
                  </span>
                );
              })}
            </div>
          )}
        </div>

        {/* Viewer-specific Row 2 Action Slot */}
        {activeTab?.kind === "image" && (
          <div className="iab-seg-toolbar image-zoom-toolbar" role="group" aria-label="Image zoom">
            {(["75%", "100%", "fit"] as ImageZoomMode[]).map((z) => {
              const selected = imageZoom === z;
              return (
                <button
                  key={z}
                  type="button"
                  className="iab-seg"
                  aria-pressed={selected}
                  onClick={() => onChangeImageZoom(z)}
                >
                  {z === "fit" ? "Fit" : z}
                </button>
              );
            })}
          </div>
        )}

        {activeTab?.kind === "model_3d" && (
          <div className="iab-seg-toolbar model3d-preset-toolbar" role="group" aria-label="3D viewport presets">
            {(["Iso", "Front", "Top"] as Model3DPreset[]).map((preset) => {
              const selected = model3dPreset === preset;
              return (
                <button
                  key={preset}
                  type="button"
                  className="iab-seg"
                  aria-pressed={selected}
                  onClick={() => onSelectModel3DPreset(preset)}
                >
                  {preset}
                </button>
              );
            })}
            <button
              type="button"
              className="iab-seg"
              aria-pressed={model3dWireframe}
              onClick={onToggleModel3DWireframe}
            >
              Wire
            </button>
          </div>
        )}
      </div>

      {/* Omnibox validation / lookup feedback bar */}
      {omniboxFeedback && (
        <div className="iab-warnbar" role="status">
          <span>{omniboxFeedback}</span>
          <button type="button" className="iab-warnbar-dismiss" aria-label="Dismiss notice" onClick={onClearOmniboxFeedback}>
            <X size={11} strokeWidth={1.8} />
          </button>
        </div>
      )}

      {/* ======================== QUICK-OPEN POPOVER ============================ */}
      {quickOpenVisible && (
        <>
          <div className="iab-popover-backdrop" aria-hidden="true" onClick={closeQuickOpen} />
          <div className="iab-quickopen" id={quickOpenId} role="dialog" aria-label="Quick Open">
            <QuickGroup label="Docs & Plans">
              {docArtifacts.length === 0 && <QuickEmpty text="No documents in this project" />}
              {docArtifacts.map((a) => (
                <QuickItem
                  key={a.relativePath}
                  icon={<FileText size={13} strokeWidth={1.6} />}
                  primary={a.name}
                  secondary={a.relativePath}
                  onClick={() => openQuickItem({ kind: "doc", target: a.relativePath, label: a.name, projectId })}
                />
              ))}
            </QuickGroup>

            <QuickGroup label="Images & 3D Models">
              {visualArtifacts.length === 0 && <QuickEmpty text="No images or 3D assets" />}
              {visualArtifacts.map((a) => (
                <QuickItem
                  key={a.relativePath}
                  icon={
                    a.kind === "image" ? (
                      <ImageIcon size={13} strokeWidth={1.6} />
                    ) : (
                      <Box size={13} strokeWidth={1.6} />
                    )
                  }
                  primary={a.name}
                  secondary={a.relativePath}
                  onClick={() =>
                    openQuickItem({
                      kind: a.kind === "image" ? "image" : "model_3d",
                      target: a.relativePath,
                      label: a.name,
                      projectId,
                    })
                  }
                />
              ))}
            </QuickGroup>

            <QuickGroup label="Code Search">
              <div className="iab-quickfield">
                <Search size={12} strokeWidth={1.6} aria-hidden="true" />
                <input
                  ref={quickSearchRef}
                  className="iab-quickopen-search"
                  placeholder="Filter workspace files..."
                  value={fileQuery}
                  onChange={(e) => setFileQuery(e.target.value)}
                />
                <kbd className="pc-kbd">Filter</kbd>
              </div>
              {filteredFiles.length === 0 && <QuickEmpty text="No matching repository files" />}
              {filteredFiles.map((f) => (
                <QuickItem
                  key={f.relativePath}
                  icon={<FileCode2 size={13} strokeWidth={1.6} />}
                  primary={f.name}
                  secondary={`${f.relativePath} (${formatBytes(f.sizeBytes)})`}
                  onClick={() => openQuickItem({ kind: "code", target: f.relativePath, label: f.name, projectId })}
                />
              ))}
            </QuickGroup>

            <QuickGroup label="Git Diff">
              <QuickItem
                icon={<GitCompareArrows size={13} strokeWidth={1.6} />}
                primary="diff://HEAD"
                secondary={
                  gitDiff
                    ? `${gitDiff.filesChanged} ${gitDiff.filesChanged === 1 ? "file" : "files"}, +${gitDiff.insertions} / -${gitDiff.deletions}`
                    : "Open workspace diff"
                }
                onClick={() => openQuickItem({ kind: "diff", target: "diff://HEAD", label: "Git Diff", projectId })}
              />
              <QuickItem
                icon={<Layers size={13} strokeWidth={1.6} />}
                primary="UI Variant Picker (/__bf-variant/1..4)"
                secondary="Cross-Tab Mix & Lock + Unified Feedback"
                onClick={() =>
                  openQuickItem({
                    kind: "variants",
                    target: "variants://mix",
                    label: "UI Variant Picker",
                    projectId,
                  })
                }
              />
              <QuickItem
                icon={<Activity size={13} strokeWidth={1.6} />}
                primary="Surveillance Grid (Low-FPS)"
                secondary="Live tiles + DevTools console/network"
                onClick={() =>
                  openQuickItem({
                    kind: "surveillance",
                    target: "surveillance://grid",
                    label: "Surveillance Grid",
                    projectId,
                  })
                }
              />
              <QuickItem
                icon={<Terminal size={13} strokeWidth={1.6} />}
                primary="Scoped Project Terminal"
                secondary="Project-scoped CLI with secret redaction"
                onClick={() =>
                  openQuickItem({
                    kind: "terminal",
                    target: "terminal://repo",
                    label: "Terminal",
                    projectId,
                  })
                }
              />
            </QuickGroup>

            <QuickGroup label="Loopback Web URL">
              <div className="iab-quickfield">
                <Globe size={12} strokeWidth={1.6} aria-hidden="true" />
                <input
                  className="iab-quickopen-url"
                  placeholder="http://127.0.0.1:3000"
                  value={webUrlDraft}
                  spellCheck={false}
                  onChange={(e) => {
                    setWebUrlDraft(e.target.value);
                    if (webUrlError) setWebUrlError(null);
                  }}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      openWebDraft(webUrlDraft);
                    }
                  }}
                />
                <button type="button" className="btn xs primary" onClick={() => openWebDraft(webUrlDraft)}>
                  Open
                </button>
              </div>
              {webUrlError && (
                <div className="iab-quickopen-error" role="alert">
                  {webUrlError}
                </div>
              )}
            </QuickGroup>
          </div>
        </>
      )}
    </>
  );
}
