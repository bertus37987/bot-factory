import { useCallback, useEffect, useMemo, useRef, useState, type JSX } from "react";
import { filterEntries, flattenTree, buildTree, type PreviewEntry } from "../lib/manifest";
import { manifestEntries } from "../lib/manifestModule";
import type { ThemeName } from "../lib/protocol";
import { stepZoom, viewportById } from "../lib/viewports";
import type { FrameStatus, GalleryMode } from "./contracts";
import { Grid } from "./Grid";
import { Sidebar } from "./Sidebar";
import { Stage } from "./Stage";
import { Toolbar } from "./Toolbar";

const HASH_PREFIX = "#/p/";

/** The manifest is generated once per build, so it is a module constant, not component state. */
const ENTRIES = manifestEntries;
const STORAGE_KEY = "gallery:prefs";

interface Prefs {
  theme: ThemeName;
  viewportId: string;
  zoom: number;
  mode: GalleryMode;
}

const DEFAULT_PREFS: Prefs = { theme: "dark", viewportId: "fluid", zoom: 1, mode: "single" };

function readHashId(): string | null {
  const hash = window.location.hash;
  if (!hash.startsWith(HASH_PREFIX)) return null;
  const id = hash.slice(HASH_PREFIX.length);
  return id.length > 0 ? id.split("/").map(decodeURIComponent).join("/") : null;
}

function encodeId(id: string): string {
  // Keep the folder separators readable: "#/p/atoms/Buttons", not "#/p/atoms%2FButtons".
  return id.split("/").map(encodeURIComponent).join("/");
}

function writeHashId(id: string): void {
  const next = `${HASH_PREFIX}${encodeId(id)}`;
  if (window.location.hash !== next) window.location.hash = next;
}

function readPrefs(): Prefs {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return DEFAULT_PREFS;
    const parsed = JSON.parse(raw) as Partial<Prefs>;
    return {
      theme: parsed.theme === "light" ? "light" : "dark",
      viewportId: typeof parsed.viewportId === "string" ? parsed.viewportId : DEFAULT_PREFS.viewportId,
      zoom: typeof parsed.zoom === "number" && parsed.zoom > 0 ? parsed.zoom : 1,
      mode: parsed.mode === "grid" ? "grid" : "single",
    };
  } catch {
    return DEFAULT_PREFS;
  }
}

function isTypingTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable;
}

export function App(): JSX.Element {
  const entries = ENTRIES;
  const [prefs, setPrefs] = useState<Prefs>(readPrefs);
  const [query, setQuery] = useState("");
  const [selectedId, setSelectedId] = useState<string | null>(() => readHashId());
  const [collapsedFolders, setCollapsedFolders] = useState<ReadonlySet<string>>(() => new Set<string>());
  const [status, setStatus] = useState<FrameStatus>("idle");
  const [reloadToken, setReloadToken] = useState(0);
  const [liveCount, setLiveCount] = useState(0);
  const [frameTitle, setFrameTitle] = useState<string | null>(null);
  const searchInputRef = useRef<HTMLInputElement | null>(null);

  const filtered = useMemo(() => filterEntries(ENTRIES, query), [query]);
  const tree = useMemo(() => buildTree(filtered), [filtered]);
  const ordered = useMemo(() => flattenTree(tree), [tree]);

  const selected = useMemo(
    () => ordered.find((entry) => entry.id === selectedId) ?? ENTRIES.find((entry) => entry.id === selectedId) ?? null,
    [ordered, selectedId],
  );

  const select = useCallback((id: string) => {
    setSelectedId(id);
    setStatus("idle");
    setFrameTitle(null);
    writeHashId(id);
  }, []);

  const moveSelection = useCallback(
    (delta: number) => {
      if (ordered.length === 0) return;
      const current = ordered.findIndex((entry) => entry.id === selectedId);
      const base = current === -1 ? (delta > 0 ? -1 : 0) : current;
      const nextIndex = Math.min(Math.max(base + delta, 0), ordered.length - 1);
      const target = ordered[nextIndex];
      if (target) select(target.id);
    },
    [ordered, selectedId, select],
  );

  // First visit and deep links: keep the URL and the selection in agreement.
  useEffect(() => {
    if (ordered.length === 0) return;
    const fromHash = readHashId();
    if (fromHash && ordered.some((entry) => entry.id === fromHash)) {
      if (fromHash !== selectedId) setSelectedId(fromHash);
      return;
    }
    if (!selectedId) select(ordered[0].id);
  }, [ordered, selectedId, select]);

  useEffect(() => {
    const onHashChange = (): void => {
      const id = readHashId();
      if (id) {
        setSelectedId(id);
        setStatus("idle");
        setFrameTitle(null);
      }
    };
    window.addEventListener("hashchange", onHashChange);
    return () => window.removeEventListener("hashchange", onHashChange);
  }, []);

  useEffect(() => {
    document.documentElement.dataset.theme = prefs.theme;
  }, [prefs.theme]);

  useEffect(() => {
    try {
      window.localStorage.setItem(STORAGE_KEY, JSON.stringify(prefs));
    } catch {
      // Private-mode storage refusal is not worth breaking the shell over.
    }
  }, [prefs]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent): void => {
      if (event.defaultPrevented) return;
      if (event.key === "Escape" && isTypingTarget(event.target)) {
        (event.target as HTMLElement).blur();
        return;
      }
      if (isTypingTarget(event.target)) return;
      if (event.metaKey || event.ctrlKey || event.altKey) return;

      switch (event.key) {
        case "j":
        case "ArrowDown":
          event.preventDefault();
          moveSelection(1);
          return;
        case "k":
        case "ArrowUp":
          event.preventDefault();
          moveSelection(-1);
          return;
        case "/":
          event.preventDefault();
          searchInputRef.current?.focus();
          return;
        case "g":
          event.preventDefault();
          setPrefs((prev) => ({ ...prev, mode: prev.mode === "grid" ? "single" : "grid" }));
          return;
        case "d":
          event.preventDefault();
          setPrefs((prev) => ({ ...prev, theme: prev.theme === "dark" ? "light" : "dark" }));
          return;
        case "r":
          event.preventDefault();
          setReloadToken((value) => value + 1);
          return;
        case "0":
          event.preventDefault();
          setPrefs((prev) => ({ ...prev, zoom: 1 }));
          return;
        default:
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [moveSelection]);

  const toggleFolder = useCallback((path: string) => {
    setCollapsedFolders((prev) => {
      const next = new Set(prev);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });
  }, []);

  const onFrameReady = useCallback((id: string, info: { kind: "element" | "page"; title: string }) => {
    setStatus("ready");
    setFrameTitle(info.title);
    void id;
  }, []);

  const onFrameError = useCallback((_id: string, _message: string) => {
    setStatus("error");
  }, []);

  const selectedEntry: PreviewEntry | null = selected;
  const viewport = viewportById(prefs.viewportId);

  return (
    <div className="gallery-shell" data-mode={prefs.mode}>
      <Sidebar
        entries={filtered}
        totalCount={entries.length}
        query={query}
        onQueryChange={setQuery}
        selectedId={selectedEntry?.id ?? null}
        onSelect={select}
        mode={prefs.mode}
        onModeChange={(mode) => setPrefs((prev) => ({ ...prev, mode }))}
        collapsedFolders={collapsedFolders}
        onToggleFolder={toggleFolder}
        searchInputRef={searchInputRef}
      />
      <main className="gallery-main">
        <Toolbar
          selected={selectedEntry}
          theme={prefs.theme}
          onThemeChange={(theme) => setPrefs((prev) => ({ ...prev, theme }))}
          viewport={viewport}
          onViewportChange={(viewportId) => setPrefs((prev) => ({ ...prev, viewportId }))}
          zoom={prefs.zoom}
          onStepZoom={(delta) => setPrefs((prev) => ({ ...prev, zoom: stepZoom(prev.zoom, delta) }))}
          onResetZoom={() => setPrefs((prev) => ({ ...prev, zoom: 1 }))}
          mode={prefs.mode}
          onModeChange={(mode) => setPrefs((prev) => ({ ...prev, mode }))}
          status={status}
          reloadToken={reloadToken}
          onReload={() => {
            setStatus("idle");
            setReloadToken((value) => value + 1);
          }}
          visibleCount={prefs.mode === "grid" ? filtered.length : 0}
        />
        {prefs.mode === "single" ? (
          <Stage
            entry={selectedEntry}
            theme={prefs.theme}
            viewport={viewport}
            zoom={prefs.zoom}
            reloadToken={reloadToken}
            onFrameReady={onFrameReady}
            onFrameError={onFrameError}
          />
        ) : (
          <Grid
            entries={filtered}
            selectedId={selectedEntry?.id ?? null}
            theme={prefs.theme}
            onSelect={select}
            onLiveCountChange={setLiveCount}
          />
        )}
        <footer className="gallery-statusbar" aria-live="polite">
          <span data-testid="status-count">
            {filtered.length}/{entries.length} previews
          </span>
          <span data-testid="status-selection">{frameTitle ?? selectedEntry?.file ?? "none"}</span>
          <span data-testid="status-frame">{status}</span>
          <span data-testid="status-live">{prefs.mode === "grid" ? `${liveCount} live frames` : `viewport ${viewport.id}`}</span>
          <span className="gallery-statusbar-hint">j/k move · / search · g grid · d theme · r reload · 0 zoom</span>
        </footer>
      </main>
    </div>
  );
}
