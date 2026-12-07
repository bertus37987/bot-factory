import { DEFAULT_THEME_ID, THEME_ORDER } from "../themes/palettes";
import type {
  ActiveChannel,
  BotSummary,
  DecisionSummary,
  HandoffNote,
  InlineDiffFile,
  KeyEvent,
  ProjectSummary,
  QuotaSummary,
  SidebarItem,
  StreamChoiceCard,
  StreamChoiceOption,
  StreamEntry,
  TaskSummary,
  ThemeId,
  ToolCallItem,
  TuiState,
  TuiView,
  WorkspaceDiffFile,
} from "../types";

/**
 * Pure TUI state reducer. No I/O, no timers, no randomness: every function here
 * maps (state, input) to a new state so the runtime can replay, test and diff
 * transitions without owning a terminal.
 */

export const DEFAULT_DAEMON_URL = "http://127.0.0.1:4310";

/** Order used by `Ctrl+1..5`. */
export const VIEW_ORDER: readonly TuiView[] = ["chat", "bots", "tasks", "decisions", "status"];

/** Hard ceiling so a long daemon session cannot grow the stream without bound. */
export const MAX_STREAM_ENTRIES = 2000;

/** Highest numbered sidebar slot reachable through `Alt+1..Alt+9`. */
export const MAX_SIDEBAR_SLOTS = 9;

const WHEEL_STEP = 3;
const PAGE_STEP = 12;

/** Ids for the coalesced streaming buffers, so deltas fold into one entry. */
const PENDING_ASSISTANT_ID = "pending-assistant";
const PENDING_THOUGHT_ID = "pending-thought";

// --- Slash command catalog ---

export interface SlashCommand {
  /** Including the leading slash, e.g. `/idea`. */
  name: string;
  /** Argument hint shown in the palette, empty when the command takes none. */
  argsHint: string;
  description: string;
}

export const SLASH_COMMANDS: readonly SlashCommand[] = [
  { name: "/idea", argsHint: "<prompt>", description: "Send an idea to the Main Agent as a choice flow" },
  { name: "/theme", argsHint: "[name]", description: "Cycle or set the colour theme" },
  { name: "/bots", argsHint: "", description: "Switch to the bot roster view" },
  { name: "/tasks", argsHint: "", description: "Switch to the task board view" },
  { name: "/decisions", argsHint: "", description: "Switch to the decision ledger view" },
  { name: "/status", argsHint: "", description: "Switch to the system status view" },
  { name: "/chat", argsHint: "", description: "Switch to the chat stream view" },
  { name: "/diff", argsHint: "[path]", description: "Show the working-tree diff, optionally for one path" },
  { name: "/quotas", argsHint: "", description: "Show provider quota headroom" },
  { name: "/tools", argsHint: "", description: "Expand or collapse tool calls in the stream" },
  { name: "/clear", argsHint: "", description: "Clear the visible stream" },
  { name: "/help", argsHint: "", description: "Toggle the keybinding overlay" },
  { name: "/quit", argsHint: "", description: "Leave the TUI and restore the terminal" },
  { name: "/project", argsHint: "<name|new <name>>", description: "Switch to, or create, a project bot team" },
  { name: "/spawn", argsHint: "<name> [role]", description: "Spawn a specialist bot in the active project" },
  { name: "/stop", argsHint: "<bot>", description: "Stop a running bot" },
  { name: "/task", argsHint: "<title>", description: "Create a task on the active project board" },
  { name: "/dispatch", argsHint: "<taskId>", description: "Dispatch a task to the crew" },
  { name: "/approve", argsHint: "<taskId>", description: "PM-approve a verified task for merge" },
  { name: "/decision", argsHint: "<title> :: <summary>", description: "Lock a binding decision in the decision ledger" },
];

// --- Actions the runtime performs (state.ts stays side-effect free) ---

export type TuiAction =
  | { type: "quit" }
  | { type: "clear-screen" }
  | { type: "clear-stream" }
  | { type: "theme-changed"; theme: ThemeId }
  | { type: "view-changed"; view: TuiView }
  | { type: "slash-command"; name: string; args: string; raw: string }
  | { type: "choice-selected"; entryId: string; card: StreamChoiceCard; option: StreamChoiceOption }
  | { type: "send-chat"; text: string }
  | { type: "channel-changed"; channel: ActiveChannel }
  | { type: "project-switched"; projectId: string; projectName: string }
  | { type: "send-bot-dm"; botId: string; botName: string; text: string }
  | { type: "review-action"; action: "approve" | "request-changes" | "comment"; path: string; note?: string };

export interface ComposerKeyResult {
  state: TuiState;
  /** Present when `Enter` submitted plain chat text destined for `chat.send`. */
  submit?: string;
  action?: TuiAction;
}

export interface AutocompleteSuggestion {
  value: string;
  description: string;
}

// --- Initial state ---

export function createInitialTuiState(opts: { theme?: ThemeId; daemonUrl?: string } = {}): TuiState {
  return {
    theme: opts.theme ?? DEFAULT_THEME_ID,
    view: "chat",
    connected: false,
    daemonUrl: opts.daemonUrl ?? DEFAULT_DAEMON_URL,
    projectId: null,
    projectName: "Bot Factory",
    projects: [],
    activeChannel: { kind: "main" },
    focus: "composer",
    sidebarVisible: true,
    sidebarIndex: 0,
    stream: [],
    teamStream: [],
    botStreams: {},
    workspaceDiffs: [],
    unreadTeam: 0,
    unreadByBot: {},
    bots: [],
    tasks: [],
    decisions: [],
    quotas: [],
    scrollOffset: 0,
    selectedIndex: 0,
    composer: "",
    cursor: 0,
    history: [],
    historyIndex: 0,
    busy: false,
    statusLine: "not connected",
    showHelp: false,
    frameTick: 0,
  };
}

// --- Channels, sidebar slots and the active stream ---

/** The one stream the operator is looking at, keyed by the active channel. */
export function getActiveStream(state: TuiState): StreamEntry[] {
  const channel = state.activeChannel;
  if (channel.kind === "team") return state.teamStream;
  if (channel.kind === "bot") return state.botStreams[channel.botId] ?? [];
  return state.stream;
}

/** Writes back into the slot `getActiveStream` reads from. */
function setActiveStream(state: TuiState, stream: StreamEntry[]): TuiState {
  const channel = state.activeChannel;
  if (channel.kind === "team") return { ...state, teamStream: stream };
  if (channel.kind === "bot") return { ...state, botStreams: { ...state.botStreams, [channel.botId]: stream } };
  return { ...state, stream };
}

/** Where `Enter` sends plain text, shown as the composer prompt. */
export function getComposerTargetLabel(state: TuiState): string {
  const channel = state.activeChannel;
  switch (channel.kind) {
    case "main":
      return "to: #main";
    case "team":
      return "to: #team";
    case "bot":
      return `to: @${channel.botName}`;
    case "diff":
      return `comment: ${lastPathSegment(channel.path)}`;
    case "decisions":
      return "to: decisions";
    case "tasks":
      return "to: tasks";
    case "status":
      return "to: status";
    default:
      return "to: #main";
  }
}

function lastPathSegment(path: string): string {
  return path.split("/").pop() ?? path;
}

function viewForChannel(channel: ActiveChannel): TuiView {
  switch (channel.kind) {
    case "diff":
      return "review";
    case "decisions":
      return "decisions";
    case "tasks":
      return "tasks";
    case "status":
      return "status";
    default:
      return "chat";
  }
}

/**
 * Numbered navigation model for the left rail: `#main`, `#team`, the bot
 * roster, then the review section (working-tree diff files and the decision
 * ledger). Slot numbers stop at 9 so `Alt+1..Alt+9` stays the whole keyboard
 * surface; later items stay reachable with `j`/`k` in the sidebar.
 */
export function buildSidebarItems(state: TuiState): SidebarItem[] {
  const items: SidebarItem[] = [];
  let slot = 1;

  items.push({ slot: slot++, section: "channel", target: { kind: "main" }, label: "#main" });
  items.push({
    slot: slot++,
    section: "channel",
    target: { kind: "team" },
    label: "#team",
    ...(state.unreadTeam > 0 ? { badge: `[${state.unreadTeam}]` } : {}),
  });

  for (const bot of state.bots) {
    const unread = state.unreadByBot[bot.id] ?? 0;
    items.push({
      ...(slot <= MAX_SIDEBAR_SLOTS ? { slot: slot++ } : {}),
      section: "channel",
      target: { kind: "bot", botId: bot.id, botName: bot.name },
      label: bot.name,
      botRole: bot.role,
      status: bot.status,
      ...(unread > 0 ? { badge: `[${unread}]` } : {}),
    });
  }

  for (const diff of state.workspaceDiffs) {
    items.push({
      ...(slot <= MAX_SIDEBAR_SLOTS ? { slot: slot++ } : {}),
      section: "review",
      target: { kind: "diff", path: diff.path },
      label: lastPathSegment(diff.path),
      additions: diff.additions,
      deletions: diff.deletions,
    });
  }

  items.push({
    ...(slot <= MAX_SIDEBAR_SLOTS ? { slot: slot++ } : {}),
    section: "review",
    target: { kind: "decisions" },
    label: "DECISIONS",
    badge: `${state.decisions.length} locked`,
  });

  return items;
}

/** Switches channel, resets the scroll position and clears that channel's unread badge. */
export function selectChannel(state: TuiState, channel: ActiveChannel): ComposerKeyResult {
  let next: TuiState = { ...state, activeChannel: channel, scrollOffset: 0, view: viewForChannel(channel) };
  if (channel.kind === "team") next = { ...next, unreadTeam: 0 };
  if (channel.kind === "bot") {
    const unreadByBot = { ...state.unreadByBot };
    delete unreadByBot[channel.botId];
    next = { ...next, unreadByBot };
  }
  return { state: next, action: { type: "channel-changed", channel } };
}

export function selectSidebarSlot(state: TuiState, slot: number): ComposerKeyResult {
  const items = buildSidebarItems(state);
  const index = items.findIndex((item) => item.slot === slot);
  const item = index === -1 ? undefined : items[index];
  if (!item) return { state };
  const selected = selectChannel(state, item.target);
  return { state: { ...selected.state, sidebarIndex: index }, action: selected.action };
}

export function switchProjectByDelta(state: TuiState, delta: -1 | 1): ComposerKeyResult {
  if (state.projects.length === 0) return { state };
  const total = state.projects.length;
  const current = state.projects.findIndex((project) => project.id === state.projectId);
  const base = current === -1 ? (delta === 1 ? -1 : 0) : current;
  const project = state.projects[(base + delta + total) % total];
  if (!project) return { state };

  // Per-project state (team timeline, bot DMs, diffs, unread) belongs to the
  // project being left, so it resets instead of leaking into the next one.
  const next: TuiState = {
    ...state,
    projectId: project.id,
    projectName: project.name,
    activeChannel: { kind: "main" },
    view: "chat",
    scrollOffset: 0,
    sidebarIndex: 0,
    teamStream: [],
    botStreams: {},
    workspaceDiffs: [],
    unreadTeam: 0,
    unreadByBot: {},
  };
  return { state: next, action: { type: "project-switched", projectId: project.id, projectName: project.name } };
}

export function setWorkspaceDiffs(state: TuiState, diffs: WorkspaceDiffFile[]): TuiState {
  return { ...state, workspaceDiffs: diffs.map((diff) => ({ ...diff })) };
}

export function setBotTimeline(state: TuiState, botId: string, entries: StreamEntry[]): TuiState {
  const timeline = capStream(entries.map(normalizeEntry));
  return { ...state, botStreams: { ...state.botStreams, [botId]: timeline } };
}

export function appendTeamEntry(state: TuiState, entry: StreamEntry): TuiState {
  const teamStream = capStream([...state.teamStream, normalizeEntry(entry)]);
  const reading = state.activeChannel.kind === "team";
  return {
    ...state,
    teamStream,
    unreadTeam: reading ? 0 : state.unreadTeam + 1,
  };
}

export function appendBotEntry(state: TuiState, botId: string, entry: StreamEntry): TuiState {
  const existing = state.botStreams[botId] ?? [];
  const timeline = capStream([...existing, normalizeEntry(entry)]);
  const reading = state.activeChannel.kind === "bot" && state.activeChannel.botId === botId;
  const unread = reading ? 0 : (state.unreadByBot[botId] ?? 0) + 1;
  const unreadByBot = { ...state.unreadByBot };
  if (unread > 0) unreadByBot[botId] = unread;
  else delete unreadByBot[botId];
  return { ...state, botStreams: { ...state.botStreams, [botId]: timeline }, unreadByBot };
}

// --- Composer key handling ---

export function applyComposerKey(state: TuiState, key: KeyEvent): ComposerKeyResult {
  switch (key.name) {
    case "ctrl-c":
    case "ctrl-d":
      return { state, action: { type: "quit" } };

    case "ctrl-l":
      return { state, action: { type: "clear-screen" } };

    case "ctrl-o":
      return { state: toggleLatestCollapsibles(state) };

    case "ctrl-t":
    case "alt-t":
      return cycleTheme(state, 1);

    case "ctrl-b": {
      const sidebarVisible = !state.sidebarVisible;
      // Hiding the rail cannot leave the keyboard focus inside it.
      const focus = sidebarVisible ? state.focus : "composer";
      return { state: { ...state, sidebarVisible, focus } };
    }

    case "alt-1":
    case "alt-2":
    case "alt-3":
    case "alt-4":
    case "alt-5":
    case "alt-6":
    case "alt-7":
    case "alt-8":
    case "alt-9":
      return selectSidebarSlot(state, Number(key.name.slice(4)));

    case "ctrl-1":
    case "ctrl-2":
    case "ctrl-3":
    case "ctrl-4":
    case "ctrl-5": {
      const index = Number(key.name.slice(5)) - 1;
      const view = VIEW_ORDER[index];
      return view ? switchView(state, view) : { state };
    }

    case "escape":
      if (state.focus === "sidebar") return { state: { ...state, focus: "composer" } };
      if (state.showHelp) return { state: { ...state, showHelp: false } };
      if (state.composer.length > 0) return { state: { ...state, composer: "", cursor: 0, historyIndex: state.history.length } };
      return { state };

    case "enter":
      if (state.focus === "sidebar") return activateSidebarItem(state);
      return submitComposer(state);

    case "tab": {
      // A slash command or a trailing @mention still completes; otherwise Tab
      // moves the keyboard focus into the numbered sidebar rail.
      if (state.composer.startsWith("/") || /(?:^|\s)@\S*$/.test(state.composer)) {
        return { state: completeComposer(state, 1) };
      }
      if (!state.sidebarVisible) return { state };
      return { state: { ...state, focus: state.focus === "sidebar" ? "composer" : "sidebar" } };
    }

    case "shift-tab":
      return { state: completeComposer(state, -1) };

    case "up":
      if (state.focus === "sidebar") return { state: moveSidebarIndex(state, -1) };
      return { state: browseHistory(state, -1) };

    case "down":
      if (state.focus === "sidebar") return { state: moveSidebarIndex(state, 1) };
      return { state: browseHistory(state, 1) };

    case "left": {
      if (key.alt || state.focus === "sidebar") return switchProjectByDelta(state, -1);
      const cursor = moveCursor(state.composer, state.cursor, -1);
      return { state: { ...state, cursor } };
    }

    case "right": {
      if (key.alt || state.focus === "sidebar") return switchProjectByDelta(state, 1);
      const cursor = moveCursor(state.composer, state.cursor, 1);
      return { state: { ...state, cursor } };
    }

    case "home":
      return { state: { ...state, cursor: 0 } };

    case "end":
      return { state: { ...state, cursor: state.composer.length } };

    case "backspace":
      return { state: deleteBefore(state) };

    case "delete":
      return { state: deleteAfter(state) };

    case "ctrl-u":
      return { state: { ...state, composer: "", cursor: 0 } };

    case "ctrl-w":
      return { state: deleteWordBefore(state) };

    case "pageup":
      return { state: scroll(state, PAGE_STEP) };

    case "pagedown":
      return { state: scroll(state, -PAGE_STEP) };

    case "wheel-up":
      return { state: scroll(state, WHEEL_STEP) };

    case "wheel-down":
      return { state: scroll(state, -WHEEL_STEP) };

    case "paste": {
      const text = (key.char ?? "").replace(/\r\n?/g, " ").replace(/\n/g, " ");
      return { state: insertText(state, text) };
    }

    case "char": {
      const char = key.char ?? "";
      if (char.length === 0 || key.ctrl) return { state };

      if (state.focus === "sidebar") {
        if (char === "k") return { state: moveSidebarIndex(state, -1) };
        if (char === "j") return { state: moveSidebarIndex(state, 1) };
        // Any other printable key is meant for the composer: hand focus back
        // first so the operator sees where the text is going.
        return { state: insertText({ ...state, focus: "composer" }, char) };
      }

      // Review channel: an empty composer turns single keys into diff actions,
      // so a review never needs a mouse or a slash command. `t` is never eaten.
      if (state.composer.length === 0 && state.activeChannel.kind === "diff") {
        const path = state.activeChannel.path;
        if (char === "a") return { state, action: { type: "review-action", action: "approve", path } };
        if (char === "r") return { state, action: { type: "review-action", action: "request-changes", path } };
        if (char === "n") return stepDiffChannel(state, 1);
        if (char === "p") return stepDiffChannel(state, -1);
      }

      if (state.composer.length === 0 && char >= "1" && char <= "9") {
        const picked = selectChoiceOption(state, Number(char));
        if (picked) return picked;
      }
      return { state: insertText(state, char) };
    }

    default:
      return { state };
  }
}

function clampSidebarIndex(state: TuiState): number {
  const items = buildSidebarItems(state);
  const max = Math.max(0, items.length - 1);
  return Math.max(0, Math.min(state.sidebarIndex, max));
}

function moveSidebarIndex(state: TuiState, delta: -1 | 1): TuiState {
  const total = buildSidebarItems(state).length;
  if (total === 0) return state;
  const sidebarIndex = Math.max(0, Math.min(clampSidebarIndex(state) + delta, total - 1));
  return { ...state, sidebarIndex };
}

/** `Enter` in the sidebar focuses that channel and hands the keyboard back. */
function activateSidebarItem(state: TuiState): ComposerKeyResult {
  const items = buildSidebarItems(state);
  const index = clampSidebarIndex(state);
  const item = items[index];
  if (!item) return { state };
  const selected = selectChannel(state, item.target);
  return { state: { ...selected.state, sidebarIndex: index, focus: "composer" }, action: selected.action };
}

function stepDiffChannel(state: TuiState, delta: -1 | 1): ComposerKeyResult {
  const diffs = state.workspaceDiffs;
  if (diffs.length === 0) return { state };
  const active = state.activeChannel.kind === "diff" ? state.activeChannel.path : null;
  const current = diffs.findIndex((diff) => diff.path === active);
  const base = current === -1 ? (delta === 1 ? -1 : 0) : current;
  const diff = diffs[(base + delta + diffs.length) % diffs.length];
  if (!diff) return { state };
  const selected = selectChannel(state, { kind: "diff", path: diff.path });
  const index = buildSidebarItems(selected.state).findIndex(
    (item) => item.target.kind === "diff" && item.target.path === diff.path,
  );
  return {
    state: index === -1 ? selected.state : { ...selected.state, sidebarIndex: index },
    action: selected.action,
  };
}

// --- Theme & view ---

export function cycleTheme(state: TuiState, direction = 1): ComposerKeyResult {
  const current = THEME_ORDER.indexOf(state.theme);
  const base = current === -1 ? 0 : current;
  const next = THEME_ORDER[(base + direction + THEME_ORDER.length) % THEME_ORDER.length] ?? DEFAULT_THEME_ID;
  return { state: { ...state, theme: next }, action: { type: "theme-changed", theme: next } };
}

export function setTheme(state: TuiState, theme: ThemeId): ComposerKeyResult {
  return { state: { ...state, theme }, action: { type: "theme-changed", theme } };
}

export function switchView(state: TuiState, view: TuiView): ComposerKeyResult {
  return { state: { ...state, view, selectedIndex: 0 }, action: { type: "view-changed", view } };
}

/** `/theme` with no argument cycles; with an argument it sets a known theme id. */
export function resolveThemeArg(arg: string | undefined): ThemeId | null {
  if (!arg) return null;
  const needle = arg.trim().toLowerCase();
  const match = THEME_ORDER.find((id) => id === needle);
  if (match) return match;
  const byLabel = THEME_ORDER.find((id) => id.replace(/-/g, "").includes(needle.replace(/[\s_-]/g, "")));
  return byLabel ?? null;
}

// --- Composer editing primitives ---

function clampCursor(text: string, cursor: number): number {
  return Math.max(0, Math.min(cursor, text.length));
}

function insertText(state: TuiState, text: string): TuiState {
  if (text.length === 0) return state;
  const cursor = clampCursor(state.composer, state.cursor);
  const composer = state.composer.slice(0, cursor) + text + state.composer.slice(cursor);
  return { ...state, composer, cursor: cursor + text.length };
}

function moveCursor(text: string, cursor: number, direction: -1 | 1): number {
  if (direction === -1) {
    if (cursor <= 0) return 0;
    // Step over a surrogate pair as one unit so emoji never split.
    const prev = text.charCodeAt(cursor - 1);
    if (prev >= 0xdc00 && prev <= 0xdfff && cursor >= 2) return cursor - 2;
    return cursor - 1;
  }
  if (cursor >= text.length) return text.length;
  const next = text.charCodeAt(cursor);
  if (next >= 0xd800 && next <= 0xdbff) return Math.min(text.length, cursor + 2);
  return cursor + 1;
}

function deleteBefore(state: TuiState): TuiState {
  const cursor = clampCursor(state.composer, state.cursor);
  if (cursor === 0) return state;
  const from = moveCursor(state.composer, cursor, -1);
  return { ...state, composer: state.composer.slice(0, from) + state.composer.slice(cursor), cursor: from };
}

function deleteAfter(state: TuiState): TuiState {
  const cursor = clampCursor(state.composer, state.cursor);
  if (cursor >= state.composer.length) return state;
  const to = moveCursor(state.composer, cursor, 1);
  return { ...state, composer: state.composer.slice(0, cursor) + state.composer.slice(to) };
}

function deleteWordBefore(state: TuiState): TuiState {
  const cursor = clampCursor(state.composer, state.cursor);
  if (cursor === 0) return state;
  // Readline semantics: drop trailing whitespace, then everything back to the
  // previous whitespace, so `git commit -m` becomes `git commit `.
  let start = cursor;
  while (start > 0 && isWhitespace(state.composer[start - 1] ?? "")) start -= 1;
  while (start > 0 && !isWhitespace(state.composer[start - 1] ?? "")) start -= 1;
  return { ...state, composer: state.composer.slice(0, start) + state.composer.slice(cursor), cursor: start };
}

function isWhitespace(char: string): boolean {
  return char === " " || char === "\t" || char === "\n" || char === "\r";
}

// --- History ---

function browseHistory(state: TuiState, direction: -1 | 1): TuiState {
  if (state.history.length === 0) return state;
  const browsing = state.historyIndex !== state.history.length;
  if (state.composer.length > 0 && !browsing) return state;

  const index = Math.max(0, Math.min(state.history.length, state.historyIndex + direction));
  const text = state.history[index] ?? "";
  return { ...state, historyIndex: index, composer: text, cursor: text.length };
}

// --- Autocomplete ---

export function getAutocompleteSuggestions(state: TuiState): AutocompleteSuggestion[] {
  const composer = state.composer;
  const leading = composer.trimStart();

  if (leading.startsWith("/")) {
    // Only complete the command token itself, never its arguments.
    if (/\s/.test(leading)) return [];
    return SLASH_COMMANDS.filter((command) => command.name.startsWith(leading.toLowerCase())).map((command) => ({
      value: command.name,
      description: command.description,
    }));
  }

  const mention = /^@(\S*)$/.exec(leading);
  if (mention) {
    const typed = `@${(mention[1] ?? "").toLowerCase()}`;
    return state.bots
      .filter((bot) => `@${bot.name.toLowerCase()}`.startsWith(typed))
      .map((bot) => ({ value: `@${bot.name}`, description: `${bot.role} · ${bot.status}` }));
  }

  return [];
}

function completeComposer(state: TuiState, direction: -1 | 1): TuiState {
  const suggestions = getAutocompleteSuggestions(state);
  if (suggestions.length === 0) return state;
  const current = state.composer.trimStart();
  const found = suggestions.findIndex((suggestion) => suggestion.value === current);
  const index = found === -1 ? 0 : (found + direction + suggestions.length) % suggestions.length;
  const composer = suggestions[index]?.value ?? state.composer;
  return { ...state, composer, cursor: composer.length };
}

// --- Submit ---

function submitComposer(state: TuiState): ComposerKeyResult {
  const text = state.composer.trim();
  if (text.length === 0) return { state };

  const nextHistory = state.history[state.history.length - 1] === text ? state.history : [...state.history, text];
  const history = nextHistory.length > 500 ? nextHistory.slice(nextHistory.length - 500) : nextHistory;
  const cleared: TuiState = { ...state, composer: "", cursor: 0, history, historyIndex: history.length };
  if (text.startsWith("/")) return applySlashCommand(cleared, text);

  const channel = state.activeChannel;

  // A bot channel is a direct message: the text never reaches the Main Agent.
  if (channel.kind === "bot") {
    const dm = userEntry(state.botStreams[channel.botId] ?? [], `dm:${channel.botId}`, text, `you → @${channel.botName}`);
    return {
      state: appendBotEntry(cleared, channel.botId, dm),
      action: { type: "send-bot-dm", botId: channel.botId, botName: channel.botName, text },
    };
  }

  // A diff channel turns plain text into a review comment on that file.
  if (channel.kind === "diff") {
    return { state: cleared, action: { type: "review-action", action: "comment", path: channel.path, note: text } };
  }

  // `@BotName ...` anywhere in plain text addresses that bot directly.
  const mention = /^@(\S+)\s+([\s\S]+)$/.exec(text);
  const bot = mention ? findBotByName(state.bots, mention[1] ?? "") : null;
  if (bot) {
    const rest = (mention?.[2] ?? "").trim();
    if (rest.length > 0) {
      const dm = userEntry(state.botStreams[bot.id] ?? [], `dm:${bot.id}`, rest, `you → @${bot.name}`);
      return {
        state: appendBotEntry(cleared, bot.id, dm),
        action: { type: "send-bot-dm", botId: bot.id, botName: bot.name, text: rest },
      };
    }
  }

  return { state: cleared, submit: text, action: { type: "send-chat", text } };
}

/** Optimistic echo of a direct message the daemon has not confirmed yet. */
function userEntry(stream: StreamEntry[], idPrefix: string, text: string, author: string): StreamEntry {
  const last = stream[stream.length - 1];
  // The reducer reads no clock: the id and stamp derive from the target stream.
  return { id: `${idPrefix}:u${stream.length}`, ts: last ? last.ts : 0, role: "user", author, text };
}

function findBotByName(bots: BotSummary[], name: string): BotSummary | null {
  const needle = name.replace(/^@/, "").toLowerCase();
  return bots.find((bot) => bot.name.toLowerCase() === needle) ?? null;
}

function applySlashCommand(state: TuiState, raw: string): ComposerKeyResult {
  const spaceAt = raw.indexOf(" ");
  const name = (spaceAt === -1 ? raw : raw.slice(0, spaceAt)).toLowerCase();
  const args = spaceAt === -1 ? "" : raw.slice(spaceAt + 1).trim();
  const command: TuiAction = { type: "slash-command", name, args, raw };

  switch (name) {
    case "/quit":
      return { state, action: { type: "quit" } };
    case "/help":
      return { state: { ...state, showHelp: !state.showHelp }, action: command };
    case "/clear":
      return { state: { ...state, stream: [], scrollOffset: 0, selectedIndex: 0, statusLine: "stream cleared" }, action: { type: "clear-stream" } };
    case "/theme": {
      const theme = resolveThemeArg(args);
      return theme ? { ...setTheme(state, theme), action: command } : { ...cycleTheme(state, 1), action: command };
    }
    case "/chat":
    case "/bots":
    case "/tasks":
    case "/decisions":
    case "/status": {
      const view = name.slice(1) as TuiView;
      return { state: { ...switchView(state, view).state, statusLine: `${view} view` }, action: command };
    }
    case "/tools":
      return { state: toggleAllToolCalls(state), action: command };
    default:
      // Daemon-backed commands (`/idea`, `/diff`, `/quotas`, ...) are performed by the runtime.
      return { state, action: command };
  }
}

// --- Stream mutation ---

export function appendStreamEntry(state: TuiState, entry: StreamEntry): TuiState {
  const stream = capStream([...state.stream, normalizeEntry(entry)]);
  // Reading history must not be yanked away by a new frame: only a user parked at
  // the bottom (offset 0) keeps following the tail.
  return { ...state, stream, scrollOffset: state.scrollOffset };
}

function capStream(stream: StreamEntry[]): StreamEntry[] {
  return stream.length > MAX_STREAM_ENTRIES ? stream.slice(stream.length - MAX_STREAM_ENTRIES) : stream;
}

function normalizeEntry(entry: StreamEntry): StreamEntry {
  const next: StreamEntry = { ...entry };
  if (entry.tools) next.tools = entry.tools.map((tool) => ({ ...tool, collapsed: tool.collapsed ?? true }));
  if (entry.diffs) next.diffs = entry.diffs.map((file) => ({ ...file, collapsed: file.collapsed ?? true }));
  if (entry.choiceCard) next.choiceCard = normalizeChoiceCard(entry.choiceCard);
  return next;
}

function normalizeChoiceCard(card: StreamChoiceCard): StreamChoiceCard {
  return { ...card, options: card.options.map((option) => ({ ...option })), selectedOptionIds: [...card.selectedOptionIds] };
}

function withEntry(state: TuiState, entryId: string, update: (entry: StreamEntry) => StreamEntry): TuiState {
  let touched = false;
  const stream = state.stream.map((entry) => {
    if (entry.id !== entryId) return entry;
    touched = true;
    return update(entry);
  });
  return touched ? { ...state, stream } : state;
}

function upsertEntry(state: TuiState, entry: StreamEntry): TuiState {
  const normalized = normalizeEntry(entry);
  const index = state.stream.findIndex((candidate) => candidate.id === normalized.id);
  if (index === -1) return appendStreamEntry(state, normalized);
  const previous = state.stream[index];
  const stream = [...state.stream];
  // A re-delivered message body must not erase the tool calls, diffs or choice
  // card already collected for that entry.
  stream[index] = {
    ...previous,
    ...normalized,
    ...(normalized.tools || !previous?.tools ? {} : { tools: previous.tools }),
    ...(normalized.diffs || !previous?.diffs ? {} : { diffs: previous.diffs }),
    ...(normalized.choiceCard || !previous?.choiceCard ? {} : { choiceCard: previous.choiceCard }),
  };
  return { ...state, stream };
}

// --- Collapse toggles (tools and diffs always start collapsed) ---

export function toggleAllToolCalls(state: TuiState): TuiState {
  const hasAny = state.stream.some((entry) => (entry.tools?.length ?? 0) > 0 || (entry.diffs?.length ?? 0) > 0);
  if (!hasAny) return state;
  const expand = !everythingExpanded(state);
  const stream = state.stream.map((entry) => {
    if ((entry.tools?.length ?? 0) === 0 && (entry.diffs?.length ?? 0) === 0) return entry;
    return {
      ...entry,
      ...(entry.tools ? { tools: entry.tools.map((tool) => ({ ...tool, collapsed: !expand })) } : {}),
      ...(entry.diffs ? { diffs: entry.diffs.map((file) => ({ ...file, collapsed: !expand })) } : {}),
    };
  });
  return { ...state, stream };
}

function everythingExpanded(state: TuiState): boolean {
  for (const entry of state.stream) {
    for (const tool of entry.tools ?? []) if (tool.collapsed) return false;
    for (const file of entry.diffs ?? []) if (file.collapsed) return false;
  }
  return true;
}

/** `Ctrl+O`: flip tool calls, inline diffs, and handoff accordions on the newest collapsible entry. */
export function toggleLatestCollapsibles(state: TuiState): TuiState {
  // Works on whichever stream is on screen, so it also flips bot DMs and #team.
  const entries = getActiveStream(state);
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index];
    if (!entry) continue;
    const hasTools = (entry.tools?.length ?? 0) > 0;
    const hasDiffs = (entry.diffs?.length ?? 0) > 0;
    const hasHandoff = Boolean(entry.handoff);
    if (!hasTools && !hasDiffs && !hasHandoff) continue;
    const expand =
      (entry.tools ?? []).some((tool) => tool.collapsed) ||
      (entry.diffs ?? []).some((file) => file.collapsed) ||
      Boolean(entry.handoff?.collapsed);
    const stream = [...entries];
    stream[index] = {
      ...entry,
      ...(entry.tools ? { tools: entry.tools.map((tool) => ({ ...tool, collapsed: !expand })) } : {}),
      ...(entry.diffs ? { diffs: entry.diffs.map((file) => ({ ...file, collapsed: !expand })) } : {}),
      ...(entry.handoff ? { handoff: { ...entry.handoff, collapsed: !expand } } : {}),
    };
    return { ...setActiveStream(state, stream), selectedIndex: 0 };
  }
  return state;
}

export function toggleToolCall(state: TuiState, entryId: string, toolId: string): TuiState {
  return withEntry(state, entryId, (entry) => {
    if (!entry.tools) return entry;
    return {
      ...entry,
      tools: entry.tools.map((tool) => (tool.id === toolId ? { ...tool, collapsed: !tool.collapsed } : tool)),
    };
  });
}

export function toggleDiffFile(state: TuiState, entryId: string, path: string): TuiState {
  return withEntry(state, entryId, (entry) => {
    if (!entry.diffs) return entry;
    return {
      ...entry,
      diffs: entry.diffs.map((file) => (file.path === path ? { ...file, collapsed: !file.collapsed } : file)),
    };
  });
}

// --- Choice cards ---

export function selectChoiceOption(state: TuiState, optionNumber: number): ComposerKeyResult | null {
  const entry = findOpenChoiceCard(state);
  if (!entry?.choiceCard) return null;
  const option = entry.choiceCard.options[optionNumber - 1];
  if (!option) return null;

  const card: StreamChoiceCard = entry.choiceCard;
  const selectedOptionIds = card.multiSelect ? toggleId(card.selectedOptionIds, option.id) : [option.id];
  const nextCard: StreamChoiceCard = {
    ...card,
    selectedOptionIds,
    status: card.multiSelect ? card.status : "answered",
  };
  const nextState = withEntry(state, entry.id, (candidate) => ({ ...candidate, choiceCard: nextCard }));
  return { state: nextState, action: { type: "choice-selected", entryId: entry.id, card: nextCard, option } };
}

function toggleId(ids: string[], id: string): string[] {
  return ids.includes(id) ? ids.filter((existing) => existing !== id) : [...ids, id];
}

function findOpenChoiceCard(state: TuiState): StreamEntry | null {
  for (let index = state.stream.length - 1; index >= 0; index -= 1) {
    const entry = state.stream[index];
    if (entry?.choiceCard?.status === "open") return entry;
  }
  return null;
}

// --- Scrolling ---

function scroll(state: TuiState, delta: number): TuiState {
  // The ceiling follows the stream on screen, so the wheel works in bot DMs too.
  const limit = Math.max(0, getActiveStream(state).length * 4);
  const scrollOffset = Math.max(0, Math.min(state.scrollOffset + delta, limit));
  return { ...state, scrollOffset };
}

// --- WebSocket frame ingestion ---

export interface WsFrame {
  kind?: string;
  topic?: string;
  seq?: number;
  eventType?: string;
  data?: unknown;
}

export function applyWsFrame(state: TuiState, frame: WsFrame): TuiState {
  if (!frame || typeof frame !== "object") return state;
  const topic = typeof frame.topic === "string" ? frame.topic : "";
  if (topic.length === 0) {
    if (frame.kind === "pong") return { ...state, connected: true };
    return state;
  }

  if (frame.kind === "snapshot") return applySnapshot(state, topic, frame);
  if (frame.kind === "event") return applyEvent(state, topic, frame);
  if (frame.kind === "gap") return { ...state, statusLine: `resyncing ${topic}` };
  if (frame.kind === "pong") return { ...state, connected: true };
  return state;
}

/** `applyWsFrame` under the name the Proto-06 channel routing documents. */
export function applyWsEvent(state: TuiState, frame: WsFrame): TuiState {
  return applyWsFrame(state, frame);
}

/** One-line status summary for the footer: project, crew size, board depth. */
export function formatStatusLine(state: TuiState): string {
  const parts = [state.projectName];
  const running = state.bots.filter((bot) => bot.status === "running").length;
  if (state.bots.length > 0) parts.push(`${running}/${state.bots.length} bots`);
  if (state.tasks.length > 0) parts.push(`${state.tasks.length} tasks`);
  if (state.decisions.length > 0) parts.push(`${state.decisions.length} locked`);
  parts.push(state.connected ? "connected" : "offline");
  return parts.join("  ·  ");
}

function applySnapshot(state: TuiState, topic: string, frame: WsFrame): TuiState {
  const data = asRecord(frame.data);
  if (!data) return state;

  const botId = botIdFromTopic(topic, ":timeline");
  if (botId) return applyBotTimelineSnapshot(state, botId, data, frame);
  if (isTeamTopic(topic)) return applyTeamSnapshot(state, data, frame);
  if (topic === "global:status") return applyStatusSnapshot(state, data);
  if (topic === "chat:meta") return applyChatSnapshot(state, data, frame);
  if (topic.endsWith(":board")) return applyBoardSnapshot(state, data);
  if (topic.endsWith(":timeline")) return applyTimelineSnapshot(state, data, frame);
  return state;
}

function applyStatusSnapshot(state: TuiState, data: Record<string, unknown>): TuiState {
  const next: TuiState = { ...state, connected: true };
  const status = asRecord(data.status);
  if (status) next.statusLine = statusLineFromProjection(status);

  const agents = asArray(data.agents);
  if (agents) next.bots = agents.map(toBotSummary).filter(isPresent);

  const projects = asArray(data.projects);
  if (projects) {
    next.projects = projects.map(toProjectSummary).filter(isPresent);
    // Keep the operator on the project they picked; only fall back to the first
    // listed project when that project is gone from the snapshot.
    const selected = next.projects.find((project) => project.id === state.projectId) ?? next.projects[0];
    if (selected) {
      next.projectId = selected.id;
      next.projectName = selected.name;
    }
  }

  const quotas = asArray(data.quotas);
  if (quotas) next.quotas = quotas.map(toQuotaSummary).filter(isPresent);
  return next;
}

function applyChatSnapshot(state: TuiState, data: Record<string, unknown>, frame: WsFrame): TuiState {
  const messages = asArray(data.messages) ?? [];
  const entries: StreamEntry[] = [];
  messages.forEach((message, index) => {
    const entry = toStreamEntry(message, `${frameIdentity(frame)}:msg:${index}`);
    if (entry) entries.push(entry);
  });

  const cards = asArray(data.choiceCards) ?? [];
  for (const card of cards) {
    const mapped = toChoiceCard(card);
    if (mapped) entries.push(choiceCardEntry(mapped));
  }

  return { ...state, connected: true, stream: capStream(entries), scrollOffset: 0 };
}

function applyBoardSnapshot(state: TuiState, data: Record<string, unknown>): TuiState {
  const next: TuiState = { ...state, connected: true };
  const tasks = asArray(data.tasks);
  if (tasks) next.tasks = tasks.map(toTaskSummary).filter(isPresent);
  const decisions = asArray(data.decisions);
  if (decisions) next.decisions = decisions.map(toDecisionSummary).filter(isPresent);
  const agents = asArray(data.agents);
  if (agents) {
    const bots = agents.map(toBotSummary).filter(isPresent);
    const others = next.bots.filter((bot) => !bots.some((candidate) => candidate.id === bot.id));
    next.bots = [...others, ...bots];
  }
  return next;
}

function applyTimelineSnapshot(state: TuiState, data: Record<string, unknown>, frame: WsFrame): TuiState {
  const timeline = asArray(data.timeline) ?? [];
  const entries = timeline
    .map((item, index) => toStreamEntry(item, `${frameIdentity(frame)}:tl:${index}`))
    .filter(isPresent);
  const kept = state.stream.filter((entry) => !entries.some((candidate) => candidate.id === entry.id));
  return { ...state, connected: true, stream: capStream([...kept, ...entries]) };
}

/** `bot:<id>:timeline` — one bot's own conversation, kept out of the main stream. */
function applyBotTimelineSnapshot(state: TuiState, botId: string, data: Record<string, unknown>, frame: WsFrame): TuiState {
  const timeline = asArray(data.timeline) ?? asArray(data.messages) ?? [];
  const entries = timeline
    .map((item, index) => entryFromItem(item, `${frameIdentity(frame)}:${botId}:tl:${index}`))
    .filter(isPresent);
  return { ...setBotTimeline(state, botId, entries), connected: true };
}

/** Team channel snapshot: the debate / handoff record shared by the whole crew. */
function applyTeamSnapshot(state: TuiState, data: Record<string, unknown>, frame: WsFrame): TuiState {
  const timeline = asArray(data.timeline) ?? asArray(data.messages) ?? [];
  const entries = timeline
    .map((item, index) => entryFromItem(item, `${frameIdentity(frame)}:team:${index}`))
    .filter(isPresent);
  return { ...state, connected: true, teamStream: capStream(entries) };
}

function applyEvent(state: TuiState, topic: string, frame: WsFrame): TuiState {
  const eventType = typeof frame.eventType === "string" ? frame.eventType : "";
  const data = asRecord(frame.data);
  if (!data || eventType.length === 0) return state;

  const botId = botIdFromTopic(topic, ":timeline");
  if (botId) return applyBotTimelineEvent(state, botId, eventType, data, frame);
  if (isTeamTopic(topic) || isTeamEvent(eventType)) return applyTeamEvent(state, eventType, data, frame);
  if (topic === "global:status") return applyStatusEvent(state, eventType, data);
  if (topic === "chat:meta") return applyChatEvent(state, eventType, data, frame);
  if (topic.endsWith(":board")) return applyBoardEvent(state, eventType, data, frame);
  if (topic.endsWith(":timeline")) return applyTimelineEvent(state, eventType, data, frame);
  return state;
}

function applyBotTimelineEvent(
  state: TuiState,
  botId: string,
  eventType: string,
  data: Record<string, unknown>,
  frame: WsFrame,
): TuiState {
  const pendingId = `pending-bot:${botId}`;
  if (eventType === "timeline.delta") {
    const chunk = readString(data.text) ?? readString(data.delta) ?? "";
    if (!chunk) return { ...state, connected: true };
    const existingList = state.botStreams[botId] ?? [];
    const bot = state.bots.find((b) => b.id === botId);
    const prev = existingList.find((e) => e.id === pendingId);
    const updated: StreamEntry = prev
      ? { ...prev, text: prev.text + chunk }
      : {
          id: pendingId,
          ts: readNumber(data.ts) ?? 0,
          role: "bot",
          author: bot?.name ?? botId,
          botRole: bot?.role,
          text: chunk,
        };
    const nextList = prev
      ? existingList.map((e) => (e.id === pendingId ? updated : e))
      : capStream([...existingList, updated]);
    return {
      ...state,
      connected: true,
      botStreams: { ...state.botStreams, [botId]: nextList },
    };
  }
  if (eventType === "timeline.item" || eventType === "bot.message") {
    const entry = entryFromItem(data, `${frameIdentity(frame)}:${botId}:tl`, eventType);
    if (!entry) return { ...state, connected: true };
    const prunedList = (state.botStreams[botId] ?? []).filter((e) => e.id !== pendingId);
    const prunedState: TuiState = {
      ...state,
      botStreams: { ...state.botStreams, [botId]: prunedList },
    };
    return { ...upsertBotEntry(prunedState, botId, entry), connected: true };
  }
  if (eventType === "agent.status") {
    const status = readString(data.status);
    if (!status) return { ...state, connected: true };
    return { ...state, connected: true, bots: state.bots.map((bot) => (bot.id === botId ? { ...bot, status } : bot)) };
  }
  return { ...state, connected: true };
}

function applyTeamEvent(state: TuiState, eventType: string, data: Record<string, unknown>, frame: WsFrame): TuiState {
  const isTeamMessage =
    eventType.startsWith("debate.") ||
    eventType.startsWith("handoff.") ||
    eventType === "team.message" ||
    eventType === "timeline.item";
  if (!isTeamMessage) return { ...state, connected: true };

  const entry = entryFromItem(data, `${frameIdentity(frame)}:team`, eventType);
  if (!entry) return { ...state, connected: true };
  if (state.teamStream.some((candidate) => candidate.id === entry.id)) return { ...state, connected: true };

  // A debate turn is a milestone in the crew's collaboration, not chat noise.
  const teamEntry: StreamEntry = eventType.startsWith("debate.") ? { ...entry, role: "milestone" } : entry;
  return { ...appendTeamEntry(state, teamEntry), connected: true };
}

function applyStatusEvent(state: TuiState, eventType: string, data: Record<string, unknown>): TuiState {
  switch (eventType) {
    case "status.updated":
      return { ...state, connected: true, statusLine: statusLineFromProjection(data) };

    case "agent.spawned":
    case "agent.updated": {
      const bot = toBotSummary(data);
      return bot ? { ...state, connected: true, bots: upsertBot(state.bots, bot) } : state;
    }

    case "agent.status": {
      const agentId = readString(data.agentId);
      const status = readString(data.status);
      if (!agentId || !status) return state;
      return { ...state, connected: true, bots: state.bots.map((bot) => (bot.id === agentId ? { ...bot, status } : bot)) };
    }

    case "project.created": {
      const project = asRecord(data.project);
      if (!project) return state;
      const id = readString(project.id);
      const name = readString(project.name);
      return { ...state, connected: true, projectId: id ?? state.projectId, projectName: name ?? state.projectName };
    }

    case "project.updated": {
      const id = readString(data.id);
      const name = readString(data.name);
      return { ...state, connected: true, projectId: id ?? state.projectId, projectName: name ?? state.projectName };
    }

    case "permission.requested": {
      const entry: StreamEntry = {
        id: `permission:${readString(data.id) ?? "unknown"}`,
        ts: readNumber(data.createdAt) ?? 0,
        role: "system",
        author: "permissions",
        text: `Permission requested: ${readString(data.toolName) ?? readString(data.summary) ?? "see /status"}`,
      };
      return upsertEntry({ ...state, connected: true }, entry);
    }

    default:
      return { ...state, connected: true };
  }
}

function applyChatEvent(state: TuiState, eventType: string, data: Record<string, unknown>, frame: WsFrame): TuiState {
  switch (eventType) {
    case "chat.delta":
      return appendDelta(state, PENDING_ASSISTANT_ID, readString(data.text) ?? "", "assistant");
    case "chat.thought":
      return appendDelta(state, PENDING_THOUGHT_ID, readString(data.text) ?? "", "system");
    case "chat.message": {
      const entry = toStreamEntry(data, `${frameIdentity(frame)}:chat`);
      if (!entry) return state;
      // A finalized bot/assistant message supersedes the coalesced delta buffer.
      const isStreamCompletion = entry.role === "assistant" || entry.role === "bot";
      const pruned = isStreamCompletion ? state.stream.filter((candidate) => candidate.id !== PENDING_ASSISTANT_ID) : state.stream;
      return upsertEntry({ ...state, stream: pruned }, entry);
    }
    case "chat.artifact_card": {
      const title = readString(data.title) ?? "Artifact";
      const description = readString(data.description) ?? readString(data.kind) ?? "";
      const entry: StreamEntry = {
        id: `artifact:${readString(data.id) ?? `${frameIdentity(frame)}`}`,
        ts: readNumber(data.createdAt) ?? 0,
        role: "milestone",
        author: "artifact",
        text: description ? `${title} — ${description}` : title,
      };
      return upsertEntry(state, entry);
    }
    case "choice_card.created":
    case "choice_card.updated": {
      const card = toChoiceCard(data);
      return card ? upsertChoiceCard(state, card) : state;
    }
    default:
      return state;
  }
}

function applyBoardEvent(state: TuiState, eventType: string, data: Record<string, unknown>, frame: WsFrame): TuiState {
  switch (eventType) {
    case "task.created":
    case "task.updated": {
      const task = toTaskSummary(data);
      if (!task) return state;
      const others = state.tasks.filter((candidate) => candidate.id !== task.id);
      return { ...state, connected: true, tasks: [...others, task] };
    }
    case "board.updated": {
      const tasks = asArray(data.tasks);
      const decisions = asArray(data.decisions);
      const next: TuiState = { ...state, connected: true };
      if (tasks) next.tasks = tasks.map(toTaskSummary).filter(isPresent);
      if (decisions) next.decisions = decisions.map(toDecisionSummary).filter(isPresent);
      return next;
    }
    case "decision.locked": {
      const decision = toDecisionSummary(data);
      if (!decision) return state;
      const others = state.decisions.filter((candidate) => candidate.id !== decision.id);
      return { ...state, connected: true, decisions: [...others, decision] };
    }
    case "decision.superseded": {
      const pair = [asRecord(data.superseded), asRecord(data.replacement)].map((record) => (record ? toDecisionSummary(record) : null));
      let decisions = state.decisions;
      for (const decision of pair) {
        if (!decision) continue;
        decisions = [...decisions.filter((candidate) => candidate.id !== decision.id), decision];
      }
      return { ...state, connected: true, decisions };
    }
    case "goal.reported": {
      const entry: StreamEntry = {
        id: `goal:${readString(data.id) ?? `${frameIdentity(frame)}`}`,
        ts: readNumber(data.createdAt) ?? 0,
        role: "milestone",
        author: "goal",
        text: readString(data.summary) ?? readString(data.title) ?? "goal reported",
      };
      return upsertEntry(state, entry);
    }
    default:
      return state;
  }
}

function applyTimelineEvent(state: TuiState, eventType: string, data: Record<string, unknown>, frame: WsFrame): TuiState {
  if (eventType === "timeline.item") {
    const entry = toStreamEntry(data, `${frameIdentity(frame)}:tl`);
    return entry ? upsertEntry(state, entry) : state;
  }
  if (eventType === "agent.status") {
    const agentId = readString(data.agentId);
    const status = readString(data.status);
    if (!agentId || !status) return state;
    return { ...state, bots: state.bots.map((bot) => (bot.id === agentId ? { ...bot, status } : bot)) };
  }
  return state;
}

function appendDelta(state: TuiState, id: string, text: string, role: StreamEntry["role"]): TuiState {
  if (text.length === 0) return state;
  const index = state.stream.findIndex((entry) => entry.id === id);
  if (index === -1) {
    return appendStreamEntry(state, { id, ts: 0, role, author: role === "assistant" ? "assistant" : "thinking", text });
  }
  const stream = [...state.stream];
  const existing = stream[index];
  if (!existing) return state;
  stream[index] = { ...existing, text: existing.text + text };
  return { ...state, stream };
}

function upsertChoiceCard(state: TuiState, card: StreamChoiceCard): TuiState {
  const existing = state.stream.find((entry) => entry.choiceCard?.id === card.id);
  if (!existing) return appendStreamEntry(state, choiceCardEntry(card));
  return withEntry(state, existing.id, (entry) => ({ ...entry, choiceCard: card }));
}

function choiceCardEntry(card: StreamChoiceCard): StreamEntry {
  return {
    id: `choice:${card.id}`,
    ts: 0,
    role: "system",
    author: "choice",
    text: card.prompt,
    choiceCard: card,
  };
}

/** Same merge rules as `upsertEntry`, applied to one bot's own timeline. */
function upsertBotEntry(state: TuiState, botId: string, entry: StreamEntry): TuiState {
  const existing = state.botStreams[botId] ?? [];
  const index = existing.findIndex((candidate) => candidate.id === entry.id);
  if (index === -1) return appendBotEntry(state, botId, entry);

  const normalized = normalizeEntry(entry);
  const previous = existing[index];
  const timeline = [...existing];
  timeline[index] = {
    ...previous,
    ...normalized,
    ...(normalized.tools || !previous?.tools ? {} : { tools: previous.tools }),
    ...(normalized.diffs || !previous?.diffs ? {} : { diffs: previous.diffs }),
    ...(normalized.handoff || !previous?.handoff ? {} : { handoff: previous.handoff }),
    ...(normalized.choiceCard || !previous?.choiceCard ? {} : { choiceCard: previous.choiceCard }),
  };
  return { ...state, botStreams: { ...state.botStreams, [botId]: timeline } };
}

// --- Topic routing ---

/** `bot:<id>:timeline` -> `id`, any other topic -> `null`. */
function botIdFromTopic(topic: string, suffix: string): string | null {
  if (!topic.startsWith("bot:") || !topic.endsWith(suffix)) return null;
  const id = topic.slice("bot:".length, topic.length - suffix.length);
  return id.length > 0 ? id : null;
}

function isTeamTopic(topic: string): boolean {
  return topic === "global:team" || topic === "team:meta" || topic.endsWith(":team");
}

function isTeamEvent(eventType: string): boolean {
  return eventType.startsWith("debate.") || eventType.startsWith("handoff.");
}

/** Maps a timeline item and attaches the handoff accordion when it carries one. */
function entryFromItem(raw: unknown, fallbackId: string, eventType = ""): StreamEntry | null {
  const item = asRecord(raw);
  const entry = toStreamEntry(raw, fallbackId);
  if (!item || !entry) return null;
  const handoff = toHandoffNote(item, eventType);
  if (!handoff) return entry;
  return { ...entry, handoff, text: entry.text.length > 0 ? entry.text : `handoff ${handoff.from} → ${handoff.to}` };
}

function toHandoffNote(raw: Record<string, unknown>, eventType = ""): HandoffNote | null {
  const nested = asRecord(raw.handoff);
  const kind = readString(raw.kind) ?? "";
  const isHandoff = Boolean(nested) || kind === "handoff" || eventType === "handoff" || eventType.startsWith("handoff.");
  if (!isHandoff) return null;

  const source = nested ?? raw;
  const lines = (asArray(source.lines) ?? []).flatMap((line) => {
    const record = asRecord(line);
    const text = record ? readString(record.text) : null;
    if (!record || !text) return [];
    return [{ author: readString(record.author) ?? "agent", text }];
  });

  return {
    from: readString(source.from) ?? readString(raw.fromAgentId) ?? "agent",
    to: readString(source.to) ?? readString(raw.toAgentId) ?? "team",
    ts: readNumber(source.ts) ?? readNumber(source.createdAt) ?? readNumber(raw.createdAt) ?? 0,
    lines,
    // An accordion: collapsed until the operator opens it with `t`.
    collapsed: source.collapsed !== false,
  };
}

// --- Frame payload mapping ---

function frameIdentity(frame: WsFrame): string {
  const seq = typeof frame.seq === "number" ? frame.seq : 0;
  return `${frame.topic ?? "unknown"}#${seq}`;
}

function toStreamEntry(raw: unknown, fallbackId: string): StreamEntry | null {
  const item = asRecord(raw);
  if (!item) return null;

  const content = readString(item.content) ?? "";
  const kind = readString(item.kind) ?? "message";
  const senderRole = readString(item.senderRole);
  const role = roleFromItem(kind, readString(item.role), senderRole);
  const tools = kind === "tool_call" ? [toolCallFromItem(item, content)] : undefined;
  const diff = diffFromItem(item);
  const agentId = readString(item.agentId);

  return {
    id: readString(item.id) ?? fallbackId,
    ts: readNumber(item.createdAt) ?? 0,
    role,
    author: readString(item.title) ?? readString(item.senderAgentId) ?? (role === "user" ? "you" : "agent"),
    ...(agentId ? { botRole: agentId } : {}),
    text: content,
    ...(tools ? { tools } : {}),
    ...(diff ? { diffs: [diff] } : {}),
  };
}

function roleFromItem(kind: string, role: string | null, senderRole: string | null): StreamEntry["role"] {
  if (senderRole === "user" || role === "user") return "user";
  if (kind === "handoff") return "milestone";
  if (kind === "status") return "system";
  if (senderRole === "bot") return "bot";
  if (senderRole === "system") return "system";
  return "assistant";
}

function toolCallFromItem(item: Record<string, unknown>, content: string): ToolCallItem {
  const status = readString(item.toolStatus);
  const summaryLine = content.split("\n")[0] ?? "";
  return {
    id: readString(item.toolCallId) ?? readString(item.id) ?? "tool",
    name: readString(item.title) ?? "tool",
    ...(readString(item.filePath) ? { target: readString(item.filePath) as string } : {}),
    status: status === "completed" ? "done" : status === "failed" ? "error" : "running",
    summary: summaryLine.slice(0, 160),
    detail: content,
    collapsed: true,
  };
}

function diffFromItem(item: Record<string, unknown>): InlineDiffFile | null {
  const patch = readString(item.diffPreview);
  const path = readString(item.filePath);
  if (!patch || !path) return null;
  const { additions, deletions } = countDiffLines(patch);
  return { path, status: "modified", additions, deletions, patch, collapsed: true };
}

function countDiffLines(patch: string): { additions: number; deletions: number } {
  let additions = 0;
  let deletions = 0;
  for (const line of patch.split("\n")) {
    if (line.startsWith("+++") || line.startsWith("---")) continue;
    if (line.startsWith("+")) additions += 1;
    else if (line.startsWith("-")) deletions += 1;
  }
  return { additions, deletions };
}

function toChoiceCard(raw: unknown): StreamChoiceCard | null {
  const record = asRecord(raw);
  if (!record) return null;
  const id = readString(record.id);
  if (!id) return null;

  const options: StreamChoiceOption[] = (asArray(record.options) ?? []).flatMap((option) => {
    const optionRecord = asRecord(option);
    if (!optionRecord) return [];
    const optionId = readString(optionRecord.id);
    const label = readString(optionRecord.label);
    if (!optionId || !label) return [];
    return [
      {
        id: optionId,
        label,
        ...(readString(optionRecord.description) ? { description: readString(optionRecord.description) as string } : {}),
        ...(optionRecord.recommended === true ? { recommended: true } : {}),
      },
    ];
  });

  const response = asRecord(record.response);
  const selected = response ? (asArray(response.selectedOptionIds) ?? []).filter((id): id is string => typeof id === "string") : [];
  const status = readString(record.status);

  return {
    id,
    title: readString(record.title) ?? "Decision needed",
    prompt: readString(record.prompt) ?? "",
    status: status === "answered" || status === "dismissed" ? status : "open",
    multiSelect: record.multiSelect === true,
    options,
    selectedOptionIds: selected,
  };
}

function toProjectSummary(raw: unknown): ProjectSummary | null {
  const record = asRecord(raw);
  if (!record) return null;
  const id = readString(record.id);
  if (!id) return null;
  const name = readString(record.name) ?? id;
  return {
    id,
    slug: readString(record.slug) ?? slugify(name),
    name,
    status: readString(record.status) ?? "active",
    ...(readString(record.branch) ? { branch: readString(record.branch) as string } : {}),
  };
}

function slugify(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function toBotSummary(raw: unknown): BotSummary | null {
  const record = asRecord(raw);
  if (!record) return null;
  const id = readString(record.id);
  if (!id) return null;
  return {
    id,
    name: readString(record.name) ?? id,
    role: readString(record.scope) ?? "bot",
    status: readString(record.status) ?? "unknown",
    ...(readString(record.model) ? { model: readString(record.model) as string } : {}),
    ...(readString(record.worktreeBranch) ? { branch: readString(record.worktreeBranch) as string } : {}),
  };
}

function toTaskSummary(raw: unknown): TaskSummary | null {
  const record = asRecord(raw);
  if (!record) return null;
  const id = readString(record.id);
  if (!id) return null;
  return {
    id,
    title: readString(record.title) ?? id,
    status: readString(record.status) ?? "pending",
    priority: readNumber(record.priority) ?? 0,
    assignedAgentId: readString(record.assignedAgentId),
  };
}

function toDecisionSummary(raw: unknown): DecisionSummary | null {
  const record = asRecord(raw);
  if (!record) return null;
  const id = readString(record.id);
  if (!id) return null;
  return {
    id,
    title: readString(record.title) ?? id,
    summary: readString(record.summary) ?? "",
    category: readString(record.category) ?? "general",
    status: readString(record.status) ?? "locked",
  };
}

function toQuotaSummary(raw: unknown): QuotaSummary | null {
  const record = asRecord(raw);
  if (!record) return null;
  const provider = readString(record.provider);
  if (!provider) return null;
  const percent = readNumber(record.tokensPercentRemaining) ?? readNumber(record.requestsPercentRemaining);
  return {
    provider,
    exposed: record.exposed !== false,
    stale: record.stale === true,
    statusLabel: readString(record.statusLabel) ?? "unknown",
    remainingPercent: percent,
  };
}

function upsertBot(bots: BotSummary[], bot: BotSummary): BotSummary[] {
  const index = bots.findIndex((candidate) => candidate.id === bot.id);
  if (index === -1) return [...bots, bot];
  const next = [...bots];
  next[index] = { ...bots[index], ...bot };
  return next;
}

function statusLineFromProjection(projection: Record<string, unknown>): string {
  const parts: string[] = [];
  const running = readNumber(projection.runningBots);
  const reviews = readNumber(projection.waitingReviews);
  const projects = readNumber(projection.activeProjects);
  const permissions = readNumber(projection.pendingPermissionsCount);
  if (projects !== null) parts.push(`${projects} projects`);
  if (running !== null) parts.push(`${running} bots`);
  if (reviews !== null) parts.push(`${reviews} reviews`);
  if (permissions !== null && permissions > 0) parts.push(`${permissions} perms`);
  return parts.length > 0 ? parts.join(" · ") : "connected";
}

// --- Boundary readers ---

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function asArray(value: unknown): unknown[] | null {
  return Array.isArray(value) ? value : null;
}

function readString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function readNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function isPresent<T>(value: T | null): value is T {
  return value !== null;
}
