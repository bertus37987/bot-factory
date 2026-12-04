import type { GitDiffResponse, ProjectRecord } from "@bot-factory/shared";
import {
  ArrowUp,
  Box,
  Clock,
  FileText,
  Globe,
  Image as ImageIcon,
  MoreHorizontal,
} from "lucide-react";
import { type JSX, useEffect, useId, useMemo, useRef, useState } from "react";
import type { ComposerAttachment } from "../browser/types";
import type { ProviderSummary } from "../client/useBotFactory";
import {
  AutonomyBarsIcon,
  BrowserPaneIcon,
  PixelCheckIcon as Check,
  DiffBranchIcon,
  PixelFolderIcon as FolderGit2,
  PixelPlusIcon as Plus,
  SlashKeyIcon,
  PixelCloseIcon as X,
} from "./BotFactoryIcons";
import type { ReasoningEffort } from "./ReasoningEffortSlider";
import "./PrecisionComposer.css";

export type { ComposerAttachment };

export type AutonomyLevel = "spec" | "low" | "medium" | "high";

export interface ModelTargetSelection {
  provider: string;
  model: string;
}

export interface ComposerScheduleInput {
  name: string;
  kind: "cron" | "once";
  cronExpr?: string;
  runAt?: number;
  goalText: string;
}

export interface PrecisionComposerProps {
  mode: "chat" | "steer";
  placeholder: string;
  busy?: boolean;
  disabled?: boolean;
  activeProject: ProjectRecord | null;
  projects: ProjectRecord[];
  onSelectProject?: (projectId: string) => void;
  activeModelLabel: string;
  providers?: ProviderSummary[];
  selectedTarget?: ModelTargetSelection | null;
  onSelectTarget?: (target: ModelTargetSelection) => void;
  contextPercent?: number;
  contextTooltip?: string;
  gitDiff: GitDiffResponse | null;
  showDiffTray?: boolean;
  onViewDiff?: () => void;
  onQuickReview?: () => void;
  onOpenBrowser?: () => void;
  effort: ReasoningEffort;
  onChangeEffort: (v: ReasoningEffort) => void;
  autonomy: AutonomyLevel;
  onChangeAutonomy: (v: AutonomyLevel) => void;
  attachments?: ComposerAttachment[];
  onRemoveAttachment?: (id: string) => void;
  onClearAttachments?: (sent: ComposerAttachment[]) => void;
  draft?: string;
  onDraftChange?: (text: string) => void;
  /** Truthful destination label for steer-mode composers (for example, an individual bot). */
  targetLabel?: string;
  onSubmit: (text: string) => Promise<void>;
  onSlashAction?: (command: string) => void;
  hasPendingEscalations?: boolean;
  pendingEscalationsCount?: number;
  onOpenNeedsYou?: () => void;
  onCreateSchedule?: (input: ComposerScheduleInput) => Promise<void>;
  costLabel?: string;
}

const SLASH_COMMANDS: { cmd: string; desc: string }[] = [
  { cmd: "/goal", desc: "Ziel setzen, dann das Ergebnis beschreiben" },
  { cmd: "/plan", desc: "Zuerst einen Umsetzungsplan entwerfen" },
  { cmd: "/verify", desc: "Frische Prüfung über Anbieter hinweg" },
  { cmd: "/preview", desc: "Projektvorschau im Browser öffnen" },
  { cmd: "/spawn-bot", desc: "Neuen Bot ins Team holen" },
  { cmd: "/diff", desc: "Aktuellen Git-Diff ansehen" },
];

const AUTONOMY_OPTIONS: { value: AutonomyLevel; label: string; desc: string }[] = [
  { value: "spec", label: "Plan", desc: "Nur planen und festlegen — keine Werkzeuge." },
  { value: "low", label: "Niedrig", desc: "Vor Werkzeugen mit Wirkung fragen." },
  { value: "medium", label: "Mittel", desc: "Begrenzte Änderungen; Löschungen bestätigen." },
  { value: "high", label: "Hoch", desc: "Volles Tempo; Diff danach prüfen." },
];

const EFFORT_STEPS: ReasoningEffort[] = ["low", "medium", "high", "max"];
const EFFORT_LABEL_DE: Record<ReasoningEffort, string> = {
  low: "niedrig",
  medium: "mittel",
  high: "hoch",
  max: "maximal",
};

/** One line, one control: a click walks the four effort steps and wraps. */
function cycleEffort(current: ReasoningEffort): ReasoningEffort {
  const index = EFFORT_STEPS.indexOf(current);
  return EFFORT_STEPS[(index + 1) % EFFORT_STEPS.length] ?? "medium";
}

const CRON_PRESETS: { label: string; expr: string }[] = [
  { label: "Stündlich", expr: "0 * * * *" },
  { label: "Täglich 9:00", expr: "0 9 * * *" },
  { label: "Werktags 9:00", expr: "0 9 * * 1-5" },
];

const COMPOSER_MIN_H = 56;
const COMPOSER_MAX_H = 300;

function getSendCapsuleLabel(): string {
  if (typeof navigator === "undefined") return "Ctrl ↵";
  const lang = (navigator.language || "").toLowerCase();
  if (lang.startsWith("de")) return "Strg ↵";
  const nav = navigator as Navigator & { userAgentData?: { platform?: string } };
  const platform = (
    nav.userAgentData?.platform ||
    navigator.platform ||
    navigator.userAgent ||
    ""
  ).toLowerCase();
  if (platform.includes("mac")) return "⌘ ↵";
  return "Ctrl ↵";
}

function defaultRunAtInputValue(): string {
  const d = new Date(Date.now() + 60 * 60_000);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function formatRuntimeLabel(runtime: string): string {
  if (runtime === "native_http") return "API";
  if (runtime === "acp_stdio") return "ACP";
  if (runtime === "cli_stream") return "CLI";
  return runtime.replaceAll("_", " ").toUpperCase();
}

function formatProviderLabel(provider: string): string {
  return provider
    .split(/[-_]/g)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(" ");
}

function ProviderLogo({ provider, size = 18 }: { provider: string; size?: number }): JSX.Element {
  const key = provider.toLowerCase();
  const label = formatProviderLabel(provider);
  let mark: JSX.Element;
  if (key.includes("mistral")) {
    mark = (
      <>
        <rect x="4" y="5" width="16" height="2.6" rx="1" fill="currentColor" />
        <rect x="6" y="10.7" width="12" height="2.6" rx="1" fill="currentColor" opacity="0.72" />
        <rect x="8" y="16.4" width="8" height="2.6" rx="1" fill="currentColor" opacity="0.48" />
      </>
    );
  } else if (key.includes("google") || key.includes("gemini")) {
    mark = (
      <path
        d="M12 4 L14 10 L20 12 L14 14 L12 20 L10 14 L4 12 L10 10 Z"
        fill="currentColor"
      />
    );
  } else if (key.includes("anthropic") || key.includes("claude")) {
    mark = (
      <path
        d="M5.5 17.5 L12 5.5 L18.5 17.5 H15.5 L12 10.8 L8.5 17.5 Z"
        fill="currentColor"
      />
    );
  } else if (key.includes("openai")) {
    mark = (
      <g fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round">
        <circle cx="12" cy="12" r="6.5" />
        <path d="M12 5.5 V18.5 M5.5 12 H18.5 M7.4 7.4 L16.6 16.6 M16.6 7.4 L7.4 16.6" opacity="0.6" />
      </g>
    );
  } else if (key.includes("devin") || key.includes("acp")) {
    mark = (
      <>
        <path
          d="M12 3.5 L18.5 7.2 V16.8 L12 20.5 L5.5 16.8 V7.2 Z"
          fill="currentColor"
          opacity="0.9"
        />
        <path d="M9.2 8.2 H12.2 A3.8 3.8 0 0 1 12.2 15.8 H9.2 Z" fill="var(--bg-canvas)" />
      </>
    );
  } else {
    const initials = label
      .split(" ")
      .map((part) => part.charAt(0))
      .join("")
      .slice(0, 2)
      .toUpperCase();
    mark = (
      <text
        x="12"
        y="15"
        textAnchor="middle"
        fontSize="8.5"
        fontWeight="700"
        fill="currentColor"
      >
        {initials}
      </text>
    );
  }
  return (
    <svg
      className="pc-provider-logo"
      width={size}
      height={size}
      viewBox="0 0 24 24"
      role="img"
      aria-label={`${label} Anbieter`}
    >
      <rect
        x="1.5"
        y="1.5"
        width="21"
        height="21"
        rx="4"
        fill="var(--bg-surface-subtle)"
        stroke="var(--border-hairline)"
      />
      {mark}
    </svg>
  );
}

type PopKind = "slash" | "autonomy" | "project" | "attach" | "model" | "schedule" | "more" | null;

function formatComposerSubmission(text: string, attachments?: ComposerAttachment[]): string {
  const trimmed = text.trim();
  if (!attachments || attachments.length === 0) return trimmed;

  const blocks = attachments.map((att) => {
    const heading =
      att.kind === "doc_comment"
        ? `**Doc Comment** (\`${att.filePath}\`)`
        : att.kind === "image_comment"
          ? `**Image Review** (\`${att.filePath}\`)`
          : att.kind === "web_comment"
            ? `**Web Preview Pin** (\`${att.sourceLocation || att.url || att.filePath}\`)`
            : `**3D Model Review** (\`${att.filePath}\`)`;
    const parts = [heading];
    if (att.url) {
      parts.push(`URL: ${att.url}`);
    }
    if (att.selector) {
      parts.push(`Selector: \`${att.selector}\``);
    }
    if (att.sourceLocation) {
      parts.push(`Source: \`${att.sourceLocation}\``);
    }
    if (att.whatIfOverrides && Object.keys(att.whatIfOverrides).length > 0) {
      parts.push(`What-If Overrides: \`${JSON.stringify(att.whatIfOverrides)}\``);
    }
    if (att.region) {
      parts.push(
        `Region: (${(att.region.x * 100).toFixed(0)}%, ${(att.region.y * 100).toFixed(0)}%, ${(att.region.w * 100).toFixed(0)}% x ${(att.region.h * 100).toFixed(0)}%)`,
      );
    }
    if (att.quote) {
      const quoted = att.quote
        .split(/\r?\n/)
        .map((line) => `> ${line}`)
        .join("\n");
      parts.push(quoted);
    }
    if (att.comment) {
      parts.push(att.comment);
    }
    return parts.join("\n");
  });

  const attachmentSection = blocks.join("\n\n");
  return trimmed ? `${attachmentSection}\n\n${trimmed}` : attachmentSection;
}

export function PrecisionComposer({
  mode,
  placeholder,
  busy,
  disabled,
  activeProject,
  projects,
  onSelectProject,
  activeModelLabel,
  providers,
  selectedTarget,
  onSelectTarget,
  contextPercent,
  contextTooltip,
  gitDiff,
  showDiffTray,
  onViewDiff,
  onOpenBrowser,
  effort,
  onChangeEffort,
  autonomy,
  onChangeAutonomy,
  attachments,
  onRemoveAttachment,
  onClearAttachments,
  draft,
  onDraftChange,
  targetLabel,
  onSubmit,
  onSlashAction,
  onCreateSchedule,
  costLabel,
}: PrecisionComposerProps): JSX.Element {
  const [localText, setLocalText] = useState("");
  const text = draft ?? localText;
  const setText = onDraftChange ?? setLocalText;
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  const [openPop, setOpenPop] = useState<PopKind>(null);
  const [focusedSlashIdx, setFocusedSlashIdx] = useState(0);
  const [trayDismissed, setTrayDismissed] = useState(false);
  const [manualHeight, setManualHeight] = useState<number | null>(null);
  const [resizingHeight, setResizingHeight] = useState(false);
  const [modelQuery, setModelQuery] = useState("");
  const [focusedModelIdx, setFocusedModelIdx] = useState(0);

  // Schedule Routine popover state
  const [scheduleName, setScheduleName] = useState("");
  const [scheduleKind, setScheduleKind] = useState<"cron" | "once">("cron");
  const [scheduleCron, setScheduleCron] = useState("0 9 * * *");
  const [scheduleRunAt, setScheduleRunAt] = useState(() => defaultRunAtInputValue());
  const [scheduleGoal, setScheduleGoal] = useState("");
  const [scheduleBusy, setScheduleBusy] = useState(false);
  const [scheduleError, setScheduleError] = useState<string | null>(null);

  const modelPickerId = useId().replace(/:/g, "");
  const inputId = useId();
  const modelListId = `${modelPickerId}-list`;
  const schedulePopId = `${modelPickerId}-schedule`;

  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const highlightRef = useRef<HTMLPreElement | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const moreButtonRef = useRef<HTMLButtonElement | null>(null);
  const resizeCleanupRef = useRef<(() => void) | null>(null);

  const isBusy = Boolean(busy) || sending;
  const isDisabled = Boolean(disabled);
  const hasAttachments = Boolean(attachments && attachments.length > 0);
  const canSend = !isDisabled && !isBusy && (text.trim().length > 0 || hasAttachments);
  const sendCapsuleLabel = useMemo(() => getSendCapsuleLabel(), []);

  const diffHash = `${activeProject?.id ?? "none"}:${gitDiff?.branch ?? ""}:${gitDiff?.filesChanged ?? 0}:${gitDiff?.insertions ?? 0}:${gitDiff?.deletions ?? 0}`;
  useEffect(() => {
    void diffHash;
    setTrayDismissed(false);
  }, [diffHash]);

  useEffect(() => {
    void text;
    const el = textareaRef.current;
    if (!el) return;
    if (manualHeight !== null) {
      el.style.height = `${manualHeight}px`;
      return;
    }
    if (text.length === 0) {
      el.style.height = "";
      return;
    }
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 180)}px`;
  }, [text, manualHeight]);

  useEffect(() => {
    return () => {
      resizeCleanupRef.current?.();
      resizeCleanupRef.current = null;
    };
  }, []);

  useEffect(() => {
    if (!openPop) return;
    const onDocClick = (e: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) setOpenPop(null);
    };
    const onDocKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setOpenPop(null);
    };
    document.addEventListener("mousedown", onDocClick);
    document.addEventListener("keydown", onDocKey);
    return () => {
      document.removeEventListener("mousedown", onDocClick);
      document.removeEventListener("keydown", onDocKey);
    };
  }, [openPop]);

  const modelChoices = useMemo(() => {
    const list: { provider: string; model: string; runtime: string }[] = [];
    for (const p of providers ?? []) {
      for (const m of p.models ?? []) {
        list.push({ provider: p.name, model: m, runtime: p.runtime });
      }
    }
    return list;
  }, [providers]);

  const displayModelLabel = selectedTarget
    ? `${selectedTarget.provider}/${selectedTarget.model}`
    : activeModelLabel;
  const activeProviderName = selectedTarget?.provider ?? displayModelLabel.split("/")[0] ?? "";
  const activeModelName =
    selectedTarget?.model ??
    (displayModelLabel.includes("/")
      ? displayModelLabel.split("/").slice(1).join("/")
      : displayModelLabel);

  const filteredModelChoices = useMemo(() => {
    const q = modelQuery.trim().toLowerCase();
    if (!q) return modelChoices;
    return modelChoices.filter((choice) =>
      `${choice.provider}/${choice.model} ${choice.runtime}`.toLowerCase().includes(q),
    );
  }, [modelChoices, modelQuery]);

  const modelSections = useMemo(() => {
    const sections: {
      provider: string;
      items: ({ provider: string; model: string; runtime: string } & { flatIndex: number })[];
    }[] = [];
    filteredModelChoices.forEach((choice, flatIndex) => {
      let section = sections[sections.length - 1];
      if (!section || section.provider !== choice.provider) {
        section = { provider: choice.provider, items: [] };
        sections.push(section);
      }
      section.items.push({ ...choice, flatIndex });
    });
    return sections;
  }, [filteredModelChoices]);

  useEffect(() => {
    if (openPop !== "model") {
      setModelQuery("");
      setFocusedModelIdx(0);
    }
  }, [openPop]);

  useEffect(() => {
    setFocusedModelIdx((idx) => Math.max(0, Math.min(idx, filteredModelChoices.length - 1)));
  }, [filteredModelChoices.length]);

  useEffect(() => {
    if (openPop !== "model" || filteredModelChoices.length === 0) return;
    document
      .getElementById(`${modelListId}-option-${focusedModelIdx}`)
      ?.scrollIntoView({ block: "nearest" });
  }, [focusedModelIdx, filteredModelChoices.length, modelListId, openPop]);

  const closeModelPicker = (restoreFocus = false) => {
    setOpenPop(null);
    // The trigger lives in the "…" popover now, so focus returns there.
    if (restoreFocus) requestAnimationFrame(() => moreButtonRef.current?.focus());
  };

  const selectModelChoice = (choice: { provider: string; model: string }) => {
    onSelectTarget?.({ provider: choice.provider, model: choice.model });
    closeModelPicker(true);
  };

  const highlightedText = useMemo(() => {
    const re = /(^|\s)(\/(?:goal|plan|verify|preview|spawn-bot|diff))(?=\s|$)/g;
    const parts: (string | JSX.Element)[] = [];
    let last = 0;
    let match: RegExpExecArray | null = re.exec(text);
    let key = 0;
    while (match !== null) {
      const leading = match[1];
      const token = match[2];
      if (leading !== undefined && token !== undefined) {
        const tokenStart = match.index + leading.length;
        parts.push(text.slice(last, tokenStart));
        parts.push(
          <span key={`cmd-${key++}`} className="pc-command-token">
            {token}
          </span>,
        );
        last = tokenStart + token.length;
      }
      match = re.exec(text);
    }
    parts.push(text.slice(last));
    return parts;
  }, [text]);

  const slashFilter =
    text.startsWith("/") && !text.includes(" ") && !text.includes("\n")
      ? text.slice(1).toLowerCase()
      : null;
  const slashItems = useMemo(
    () =>
      slashFilter === null
        ? SLASH_COMMANDS
        : SLASH_COMMANDS.filter((c) => c.cmd.slice(1).startsWith(slashFilter)),
    [slashFilter],
  );
  const slashOpen = openPop === "slash" || slashFilter !== null;

  useEffect(() => {
    void slashFilter;
    void slashOpen;
    setFocusedSlashIdx(0);
  }, [slashFilter, slashOpen]);

  const pickSlash = (cmd: string) => {
    setOpenPop(null);
    const draftIsSlashCommand = text.trimStart().startsWith("/");
    const runsImmediateAction = cmd !== "/goal" && Boolean(onSlashAction);
    if (runsImmediateAction) {
      // /plan, /verify, /preview, /spawn-bot and /diff are immediate workspace actions;
      // they must never erase an unrelated message the user was already typing.
      onSlashAction?.(cmd);
      if (draftIsSlashCommand) setText("");
    } else if (draftIsSlashCommand || text.trim().length === 0) {
      setText(`${cmd} `);
    } else {
      setText(`${cmd} ${text.trimStart()}`);
    }
    textareaRef.current?.focus();
  };

  const submit = async () => {
    if (!canSend) return;
    const payload = formatComposerSubmission(text, attachments);
    if (!payload) return;
    setSending(true);
    setError(null);
    setOpenPop(null);
    try {
      await onSubmit(payload);
      setText("");
      onClearAttachments?.(attachments ?? []);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSending(false);
    }
  };

  const togglePop = (pop: Exclude<PopKind, null>) => {
    if (pop === "schedule" && openPop !== "schedule") {
      setScheduleError(null);
      setScheduleRunAt((cur) => cur || defaultRunAtInputValue());
      if (!scheduleGoal.trim() && text.trim()) {
        setScheduleGoal(text.trim());
      }
    }
    setOpenPop((cur) => (cur === pop ? null : pop));
  };

  const submitSchedule = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!onCreateSchedule || scheduleBusy) return;
    const trimmedName = scheduleName.trim() || "Geplante Routine";
    const trimmedGoal = scheduleGoal.trim();
    if (!trimmedGoal) {
      setScheduleError("Gib ein Ziel oder einen Auftrag für die Routine an.");
      return;
    }
    let parsedRunAt: number | undefined;
    if (scheduleKind === "cron") {
      if (!scheduleCron.trim()) {
        setScheduleError("Gib einen Cron-Ausdruck mit fünf Feldern an.");
        return;
      }
    } else {
      const ts = Date.parse(scheduleRunAt);
      if (!Number.isFinite(ts) || ts <= Date.now()) {
        setScheduleError("Wähle ein Datum und eine Uhrzeit in der Zukunft.");
        return;
      }
      parsedRunAt = ts;
    }

    setScheduleBusy(true);
    setScheduleError(null);
    try {
      await onCreateSchedule({
        name: trimmedName,
        kind: scheduleKind,
        ...(scheduleKind === "cron" ? { cronExpr: scheduleCron.trim() } : { runAt: parsedRunAt }),
        goalText: trimmedGoal,
      });
      setOpenPop(null);
      setScheduleName("");
      setScheduleGoal("");
    } catch (err) {
      setScheduleError(err instanceof Error ? err.message : String(err));
    } finally {
      setScheduleBusy(false);
    }
  };

  const startResizeGrip = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || isDisabled) return;
    e.preventDefault();
    resizeCleanupRef.current?.();

    const startY = e.clientY;
    const currentH = textareaRef.current ? textareaRef.current.getBoundingClientRect().height : 56;
    const startHeight = Math.max(COMPOSER_MIN_H, Math.min(COMPOSER_MAX_H, Math.round(currentH)));
    const prevCursor = document.body.style.cursor;
    const prevSelect = document.body.style.userSelect;
    document.body.style.cursor = "ns-resize";
    document.body.style.userSelect = "none";
    setResizingHeight(true);

    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Ignore capture fallback.
    }

    const onMove = (ev: PointerEvent) => {
      const deltaY = ev.clientY - startY;
      const next = Math.max(
        COMPOSER_MIN_H,
        Math.min(COMPOSER_MAX_H, Math.round(startHeight - deltaY)),
      );
      setManualHeight(next);
    };

    const cleanup = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", cleanup);
      window.removeEventListener("pointercancel", cleanup);
      document.body.style.cursor = prevCursor;
      document.body.style.userSelect = prevSelect;
      setResizingHeight(false);
      resizeCleanupRef.current = null;
    };

    resizeCleanupRef.current = cleanup;
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", cleanup);
    window.addEventListener("pointercancel", cleanup);
  };

  const showTray =
    Boolean(showDiffTray) && !trayDismissed && gitDiff !== null && gitDiff.filesChanged > 0;

  return (
    <div className="pc-root" ref={rootRef}>
      {showTray && (
        <div className="pc-diff-tray">
          <div className="pc-diff-left">
            <DiffBranchIcon size={14} />
            <span className="pc-diff-count">
              {gitDiff.filesChanged} {gitDiff.filesChanged === 1 ? "Datei" : "Dateien"} geändert
            </span>
            <span className="pc-diff-add">+{gitDiff.insertions}</span>
            <span className="pc-diff-del">−{gitDiff.deletions}</span>
          </div>
          <div className="pc-diff-actions">
            {onViewDiff && (
              <button type="button" className="pc-diff-btn" onClick={onViewDiff}>
                Diff ansehen
              </button>
            )}
            <button
              type="button"
              className="pc-diff-close"
              onClick={() => setTrayDismissed(true)}
              aria-label="Änderungsleiste schließen"
            >
              <X size={12} strokeWidth={1.6} />
            </button>
          </div>
        </div>
      )}

      <div className="pc-card glass-3">

        {/* biome-ignore lint/a11y/useSemanticElements: this is an interactive separator widget with value/keyboard behavior; a void hr cannot host the grip affordance. */}
        <div
          className="pc-resize-grip"
          data-testid="pc-resize-grip"
          data-dragging={resizingHeight ? "true" : "false"}
          role="separator"
          aria-orientation="horizontal"
          aria-valuenow={manualHeight ?? COMPOSER_MIN_H}
          aria-valuemin={COMPOSER_MIN_H}
          aria-valuemax={COMPOSER_MAX_H}
          aria-label="Höhe der Eingabe ändern"
          title="Ziehen ändert die Höhe (Doppelklick setzt zurück)"
          onPointerDown={startResizeGrip}
          onDoubleClick={() => setManualHeight(null)}
        >
          <span className="pc-resize-grip-bar" />
        </div>

        {hasAttachments && attachments && (
          <div className="pc-attachments" data-testid="pc-attachments">
            {attachments.map((att) => (
              <div key={att.id} className="pc-att-chip" data-attachment-id={att.id}>
                {att.thumbnailDataUrl ? (
                  <img src={att.thumbnailDataUrl} alt={att.label} className="pc-att-thumb" />
                ) : (
                  <span className="pc-att-icon" aria-hidden="true">
                    {att.kind === "doc_comment" ? (
                      <FileText size={13} strokeWidth={1.7} />
                    ) : att.kind === "image_comment" ? (
                      <ImageIcon size={13} strokeWidth={1.7} />
                    ) : att.kind === "web_comment" ? (
                      <Globe size={13} strokeWidth={1.7} />
                    ) : (
                      <Box size={13} strokeWidth={1.7} />
                    )}
                  </span>
                )}
                <div className="pc-att-copy">
                  <span
                    className="pc-att-title"
                    title={att.sourceLocation || att.url || att.filePath}
                  >
                    {att.label}
                  </span>
                  <span
                    className="pc-att-sub"
                    title={att.comment || att.selector || att.quote || att.url || ""}
                  >
                    {att.comment || att.selector || att.quote || att.sourceLocation || att.filePath}
                  </span>
                </div>
                <button
                  type="button"
                  className="pc-att-remove"
                  aria-label={`Anhang entfernen: ${att.label}`}
                  title="Anhang entfernen"
                  onClick={() => onRemoveAttachment?.(att.id)}
                >
                  <X size={12} strokeWidth={1.8} />
                </button>
              </div>
            ))}
          </div>
        )}

        <div className="pc-input-layer">
          <label htmlFor={inputId} className="pc-sr-only">
            {placeholder}
          </label>
          <pre ref={highlightRef} className="pc-input-highlight" aria-hidden="true">
            {highlightedText}
            {"\n"}
          </pre>
          <textarea
            id={inputId}
            ref={textareaRef}
            className="pc-input pc-input-resizable"
            rows={1}
            placeholder={placeholder}
            value={text}
            readOnly={draft !== undefined && isBusy}
            disabled={isDisabled}
            onChange={(e) => {
              setText(e.target.value);
              if (openPop === "slash" && !e.target.value.startsWith("/")) setOpenPop(null);
            }}
            onScroll={(e) => {
              if (highlightRef.current) {
                highlightRef.current.scrollTop = e.currentTarget.scrollTop;
                highlightRef.current.scrollLeft = e.currentTarget.scrollLeft;
              }
            }}
            onKeyDown={(e) => {
              if (slashOpen) {
                if (e.key === "Escape") {
                  e.preventDefault();
                  setOpenPop(null);
                  if (text.startsWith("/")) setText("");
                  return;
                }
                if (slashItems.length > 0) {
                  if (e.key === "ArrowDown") {
                    e.preventDefault();
                    setFocusedSlashIdx((i) => (i + 1) % slashItems.length);
                    return;
                  }
                  if (e.key === "ArrowUp") {
                    e.preventDefault();
                    setFocusedSlashIdx((i) => (i - 1 + slashItems.length) % slashItems.length);
                    return;
                  }
                  if (
                    e.key === "Enter" &&
                    !e.ctrlKey &&
                    !e.metaKey &&
                    !e.shiftKey &&
                    !e.nativeEvent.isComposing
                  ) {
                    e.preventDefault();
                    const picked = slashItems[focusedSlashIdx] ?? slashItems[0];
                    if (picked) pickSlash(picked.cmd);
                    return;
                  }
                }
              }
              if ((e.ctrlKey || e.metaKey) && e.key === "Enter" && !e.nativeEvent.isComposing) {
                e.preventDefault();
                void submit();
              }
            }}
          />
        </div>

        <div className="pc-bar">
          <span className="pc-anchor">
            <button
              type="button"
              className={`pc-btn ${openPop === "attach" ? "on" : ""}`}
              title="Schnellaktionen"
              aria-label="Schnellaktionen"
              disabled={isDisabled}
              onClick={() => togglePop("attach")}
            >
              <Plus size={15} strokeWidth={1.6} />
            </button>
            {openPop === "attach" && (
              <div className="pc-pop" role="menu">
                <div className="pc-pop-sec">Schnellaktionen</div>
                <button
                  role="menuitem"
                  type="button"
                  className="pc-pop-item"
                  disabled={!onViewDiff}
                  onClick={() => {
                    setOpenPop(null);
                    onViewDiff?.();
                  }}
                >
                  <DiffBranchIcon size={14} />
                  <span>Diff ansehen</span>
                  <span className="pc-pi-sub">git</span>
                </button>
                <button
                  role="menuitem"
                  type="button"
                  className="pc-pop-item"
                  disabled={!onOpenBrowser}
                  onClick={() => {
                    setOpenPop(null);
                    onOpenBrowser?.();
                  }}
                >
                  <BrowserPaneIcon size={14} />
                  <span>Browser öffnen</span>
                  <span className="pc-pi-sub">preview</span>
                </button>
                {onSlashAction && (
                  <>
                    <div className="pc-pop-sec">Abläufe</div>
                    <button
                      role="menuitem"
                      type="button"
                      className="pc-pop-item"
                      onClick={() => pickSlash("/plan")}
                    >
                      <span className="pc-pi-cmd">/plan</span>
                      <span className="pc-pi-sub">roadmap</span>
                    </button>
                    <button
                      role="menuitem"
                      type="button"
                      className="pc-pop-item"
                      onClick={() => pickSlash("/verify")}
                    >
                      <span className="pc-pi-cmd">/verify</span>
                      <span className="pc-pi-sub">fresh audit</span>
                    </button>
                    <button
                      role="menuitem"
                      type="button"
                      className="pc-pop-item"
                      onClick={() => pickSlash("/spawn-bot")}
                    >
                      <span className="pc-pi-cmd">/spawn-bot</span>
                      <span className="pc-pi-sub">team</span>
                    </button>
                  </>
                )}
              </div>
            )}
          </span>


          <span className="pc-spacer" />

          {/* The bar carries two controls and one primary. Model, effort and
              context are read and changed in the "…" popover; the picker keeps
              a zero-size anchor on the card so its list still opens here. */}
          {modelChoices.length > 0 && onSelectTarget && (
            <span className="pc-model-anchor">
              {openPop === "model" && (
                <div
                  className="pc-pop right pc-model-pop"
                  role="dialog"
                  id={modelPickerId}
                  aria-label="Modell"
                >
                  <div className="pc-model-head">
                    <span className="pc-pop-sec">Zielmodell</span>
                    <span className="pc-model-count">{filteredModelChoices.length} Wege</span>
                  </div>
                  <input
                    className="pc-model-search"
                    type="search"
                    role="combobox"
                    aria-expanded="true"
                    aria-controls={modelListId}
                    aria-activedescendant={
                      filteredModelChoices.length > 0
                        ? `${modelListId}-option-${focusedModelIdx}`
                        : undefined
                    }
                    aria-label="Modelle suchen"
                    placeholder="Modelle, Anbieter, Laufzeiten suchen"
                    value={modelQuery}
                    onChange={(e) => {
                      setModelQuery(e.target.value);
                      setFocusedModelIdx(0);
                    }}
                    onKeyDown={(e) => {
                      if (e.key === "ArrowDown" && filteredModelChoices.length > 0) {
                        e.preventDefault();
                        setFocusedModelIdx((idx) => (idx + 1) % filteredModelChoices.length);
                      } else if (e.key === "ArrowUp" && filteredModelChoices.length > 0) {
                        e.preventDefault();
                        setFocusedModelIdx(
                          (idx) =>
                            (idx - 1 + filteredModelChoices.length) % filteredModelChoices.length,
                        );
                      } else if (e.key === "Home" && filteredModelChoices.length > 0) {
                        e.preventDefault();
                        setFocusedModelIdx(0);
                      } else if (e.key === "End" && filteredModelChoices.length > 0) {
                        e.preventDefault();
                        setFocusedModelIdx(filteredModelChoices.length - 1);
                      } else if (e.key === "Enter" && filteredModelChoices.length > 0) {
                        e.preventDefault();
                        const choice =
                          filteredModelChoices[focusedModelIdx] ?? filteredModelChoices[0];
                        if (choice !== undefined) selectModelChoice(choice);
                      } else if (e.key === "Escape") {
                        e.preventDefault();
                        e.stopPropagation();
                        closeModelPicker(true);
                      }
                    }}
                    autoFocus
                  />
                  <div
                    className="pc-model-options"
                    id={modelListId}
                    role="listbox"
                    aria-label="Verfügbare Modelle"
                  >
                    {filteredModelChoices.length === 0 && (
                      <div className="pc-model-empty">Kein Modell passt zu „{modelQuery}“.</div>
                    )}
                    {modelSections.map((section) => (
                      <div className="pc-model-section" key={section.provider}>
                        <div className="pc-model-provider-head">
                          <ProviderLogo provider={section.provider} size={16} />
                          <span>{formatProviderLabel(section.provider)}</span>
                        </div>
                        {section.items.map((choice) => {
                          const isCurrent =
                            selectedTarget?.provider === choice.provider &&
                            selectedTarget?.model === choice.model;
                          const isFocused = choice.flatIndex === focusedModelIdx;
                          return (
                            <button
                              type="button"
                              key={`${choice.provider}/${choice.model}`}
                              id={`${modelListId}-option-${choice.flatIndex}`}
                              className={`pc-model-option ${isCurrent ? "on" : ""} ${isFocused ? "focused" : ""}`.trim()}
                              role="option"
                              aria-selected={isCurrent}
                              onMouseEnter={() => setFocusedModelIdx(choice.flatIndex)}
                              onClick={() => selectModelChoice(choice)}
                            >
                              <ProviderLogo provider={choice.provider} size={20} />
                              <span className="pc-model-copy">
                                <span className="pc-model-name">{choice.model}</span>
                                <span className="pc-model-provider">
                                  {formatProviderLabel(choice.provider)}
                                </span>
                              </span>
                              <span className="pc-model-trail">
                                <span className="pc-model-runtime">
                                  {formatRuntimeLabel(choice.runtime)}
                                </span>
                                {isCurrent && (
                                  <Check
                                    className="pc-model-check"
                                    size={13}
                                    strokeWidth={2}
                                    aria-hidden="true"
                                  />
                                )}
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    ))}
                  </div>
                  <div className="pc-model-foot">
                    <span>Enter wählt</span>
                    <span className="pc-model-footnote">Ab nächstem Zug</span>
                    <span>Esc schließt</span>
                  </div>
                </div>
              )}
            </span>
          )}

          <span className="pc-anchor">
            <button
              ref={moreButtonRef}
              type="button"
              className={`pc-btn pc-more-btn ${openPop === "more" ? "on" : ""}`}
              title="Einstellungen zu Modell, Aufwand und Kontext"
              aria-label="Einstellungen zu Modell, Aufwand und Kontext"
              aria-haspopup="menu"
              aria-expanded={openPop === "more"}
              disabled={isDisabled}
              onClick={() => togglePop("more")}
            >
              <MoreHorizontal size={17} strokeWidth={1.7} />
            </button>
            {openPop === "more" && (
              <div className="pc-pop pc-more" role="menu" aria-label="Einstellungen">
                <div className="pc-settings-line" data-testid="pc-settings-line">
                  {modelChoices.length > 0 && onSelectTarget ? (
                    <button
                      type="button"
                      className="pc-settings-item"
                      title={`Modell wählen: ${displayModelLabel}`}
                      onClick={() => togglePop("model")}
                    >
                      <ProviderLogo provider={activeProviderName} size={13} />
                      <span>{activeModelName}</span>
                    </button>
                  ) : (
                    <span className="pc-settings-item">{displayModelLabel}</span>
                  )}
                  <span className="pc-settings-sep" aria-hidden="true">
                    ·
                  </span>
                  <button
                    type="button"
                    className="pc-settings-item"
                    title="Aufwand erhöhen"
                    onClick={() => onChangeEffort(cycleEffort(effort))}
                  >
                    Aufwand {EFFORT_LABEL_DE[effort]}
                  </button>
                  {typeof contextPercent === "number" && Number.isFinite(contextPercent) && (
                    <>
                      <span className="pc-settings-sep" aria-hidden="true">
                        ·
                      </span>
                      <span className="pc-settings-item" title={contextTooltip}>
                        Kontext {Math.round(contextPercent)} %
                      </span>
                    </>
                  )}
                </div>
                <fieldset className="pc-more-seg">
                  <legend className="pc-pop-sec">Autonomie</legend>
                  {AUTONOMY_OPTIONS.map((o) => (
                    <button
                      type="button"
                      key={o.value}
                      className={`pc-more-seg-btn ${o.value === autonomy ? "on" : ""}`}
                      aria-pressed={o.value === autonomy}
                      onClick={() => {
                        onChangeAutonomy(o.value);
                        setOpenPop(null);
                      }}
                    >
                      <AutonomyBarsIcon level={o.value} size={13} />
                      <span>{o.label}</span>
                    </button>
                  ))}
                </fieldset>

                {onSelectProject && projects.length > 0 && (
                  <>
                    <div className="pc-pop-sec">Projekt</div>
                    <div className="pc-more-list">
                      {projects.map((p) => (
                        <button
                          type="button"
                          key={p.id}
                          className={`pc-pop-item ${p.id === activeProject?.id ? "on" : ""}`}
                          onClick={() => {
                            onSelectProject(p.id);
                            setOpenPop(null);
                          }}
                        >
                          <FolderGit2 size={13} strokeWidth={1.6} />
                          <span>{p.name}</span>
                          <span className="pc-pi-sub">{p.slug}</span>
                        </button>
                      ))}
                    </div>
                  </>
                )}

                <div className="pc-pop-sec">Befehle</div>
                {onSlashAction && (
                  <button
                    type="button"
                    role="menuitem"
                    className="pc-pop-item"
                    onClick={() => setOpenPop("slash")}
                  >
                    <SlashKeyIcon size={13} />
                    <span>Slash-Befehle</span>
                    <span className="pc-pi-sub">/plan · /verify</span>
                  </button>
                )}
                {onCreateSchedule && (
                  <button
                    type="button"
                    role="menuitem"
                    className="pc-pop-item"
                    data-testid="pc-schedule-btn"
                    onClick={() => setOpenPop("schedule")}
                  >
                    <Clock size={13} strokeWidth={1.7} />
                    <span>Routine planen</span>
                    <span className="pc-pi-sub">cron</span>
                  </button>
                )}

                <div className="pc-more-meta">
                  <span className="pc-more-meta-item">
                    <DiffBranchIcon size={12} />
                    <span className="bf-tabular">{gitDiff?.branch ?? "main"}</span>
                  </span>
                  <span className="pc-more-meta-item">
                    <span className={`pc-mode-dot ${mode === "steer" ? "steer" : ""}`} />
                    {mode === "steer" ? (targetLabel ?? "Steuern → Team-Lead") : "Lokal · 127.0.0.1"}
                  </span>
                  {costLabel && (
                    <span
                      className="pc-more-meta-item"
                      data-testid="pc-cost-pill"
                      title="Ausgaben dieser Sitzung und des Projekts"
                    >
                      {costLabel}
                    </span>
                  )}
                </div>
              </div>
            )}
          </span>

          <div className="pc-send-slot">
            <button
              type="button"
              className="pc-send pc-send-round"
              data-testid="pc-send-btn"
              title={
                mode === "steer"
                  ? `Senden: ${targetLabel ?? "Steuern → Team-Lead"} (${sendCapsuleLabel})`
                  : sendCapsuleLabel
              }
              aria-label={
                mode === "steer" ? `Senden: ${targetLabel ?? "Steuern → Team-Lead"}` : "Nachricht senden"
              }
              aria-busy={sending}
              disabled={!canSend}
              onClick={() => void submit()}
            >
              {sending ? (
                <span className="pc-send-spin" aria-hidden="true" />
              ) : (
                <ArrowUp size={17} strokeWidth={2} aria-hidden="true" />
              )}
            </button>
          </div>
        </div>

            {slashOpen && (
              <div className="pc-pop pc-pop-slash" role="menu">
                <div className="pc-pop-sec">Befehle</div>
                {slashItems.length === 0 && (
                  <div className="pc-pop-desc">
                    Kein passender Befehl
                  </div>
                )}
                {slashItems.map((c, idx) => (
                  <button
                    role="menuitem"
                    type="button"
                    key={c.cmd}
                    className={`pc-pop-item ${idx === focusedSlashIdx ? "focused" : ""}`.trim()}
                    onMouseEnter={() => setFocusedSlashIdx(idx)}
                    onClick={() => pickSlash(c.cmd)}
                  >
                    <span className="pc-pi-cmd">{c.cmd}</span>
                    <span className="pc-pi-sub">{c.desc}</span>
                  </button>
                ))}
              </div>
            )}

              {openPop === "schedule" && (
                <form
                  id={schedulePopId}
                  className="pc-pop pc-schedule-pop"
                  role="dialog"
                  aria-label="Routine planen"
                  onSubmit={(e) => void submitSchedule(e)}
                >
                  <div className="pc-pop-sec">Routine planen</div>
                  <label className="pc-sched-field">
                    <span className="pc-sched-label">Name</span>
                    <input
                      type="text"
                      className="pc-sched-input"
                      placeholder="Nächtliche Prüfung"
                      value={scheduleName}
                      onChange={(e) => setScheduleName(e.target.value)}
                    />
                  </label>
                  <fieldset className="pc-sched-kind-row" aria-label="Wiederholung">
                    <button
                      type="button"
                      className={`pc-sched-kind-btn ${scheduleKind === "cron" ? "on" : ""}`}
                      onClick={() => setScheduleKind("cron")}
                    >
                      Wiederholung (Cron)
                    </button>
                    <button
                      type="button"
                      className={`pc-sched-kind-btn ${scheduleKind === "once" ? "on" : ""}`}
                      onClick={() => setScheduleKind("once")}
                    >
                      Einmallauf
                    </button>
                  </fieldset>
                  {scheduleKind === "cron" ? (
                    <div className="pc-sched-field">
                      <span className="pc-sched-label">Cron-Ausdruck</span>
                      <input
                        type="text"
                        className="pc-sched-input mono"
                        value={scheduleCron}
                        onChange={(e) => setScheduleCron(e.target.value)}
                        placeholder="0 9 * * *"
                        aria-label="Cron-Ausdruck"
                      />
                      <div className="pc-sched-presets">
                        {CRON_PRESETS.map((p) => (
                          <button
                            key={p.expr}
                            type="button"
                            className={`pc-sched-preset ${scheduleCron.trim() === p.expr ? "on" : ""}`}
                            onClick={() => setScheduleCron(p.expr)}
                          >
                            {p.label}
                          </button>
                        ))}
                      </div>
                    </div>
                  ) : (
                    <label className="pc-sched-field">
                      <span className="pc-sched-label">Startet am</span>
                      <input
                        type="datetime-local"
                        className="pc-sched-input mono"
                        value={scheduleRunAt}
                        onChange={(e) => setScheduleRunAt(e.target.value)}
                      />
                    </label>
                  )}
                  <label className="pc-sched-field">
                    <span className="pc-sched-label">Ziel / Auftrag</span>
                    <textarea
                      className="pc-sched-textarea"
                      rows={3}
                      placeholder="Beschreibe, was die Routine tun soll …"
                      value={scheduleGoal}
                      onChange={(e) => setScheduleGoal(e.target.value)}
                    />
                  </label>
                  {scheduleError && (
                    <div className="pc-sched-err" role="alert">
                      {scheduleError}
                    </div>
                  )}
                  <div className="pc-sched-actions">
                    <button
                      type="button"
                      className="pc-sched-cancel"
                      onClick={() => setOpenPop(null)}
                    >
                      Abbrechen
                    </button>
                    <button type="submit" className="pc-sched-submit" disabled={scheduleBusy}>
                      {scheduleBusy ? "Wird geplant…" : "Planen"}
                    </button>
                  </div>
                </form>
              )}
      </div>
      {error && (
        <div className="pc-error">
          <div className="inline-error" role="alert">
            <span>{error}</span>
            <button
              type="button"
              className="btn ghost xs"
              onClick={() => setError(null)}
              aria-label="Fehler schließen"
            >
              <X size={12} strokeWidth={1.6} />
            </button>
          </div>
        </div>
      )}

    </div>
  );
}
