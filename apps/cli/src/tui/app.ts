import type { BotFactoryWsConnection, RpcCommandInput, SubscriptionTopic } from "@bot-factory/shared";
import { resolveDaemonConnection, type DaemonConnection } from "../daemon/connection";
import {
  ALT_SCREEN_ENTER,
  ALT_SCREEN_EXIT,
  CLEAR_SCREEN,
  CURSOR_HIDE,
  CURSOR_SHOW,
  MOUSE_OFF,
  MOUSE_ON,
  PASTE_OFF,
  PASTE_ON,
  RESET,
  moveTo,
  padEndAnsi,
  truncateAnsi,
} from "../themes/ansi";
import type { CliGlobalOptions, ExitCode, InlineDiffFile, StreamEntry, TuiState, TuiView } from "../types";
import { parseTerminalInput } from "./input";
import { renderFrame } from "./renderer";
import {
  SLASH_COMMANDS,
  appendStreamEntry,
  applyComposerKey,
  applyWsFrame,
  createInitialTuiState,
  type TuiAction,
} from "./state";

/** Animation cadence for the connected/busy Saturn states only. */
const TICK_MS = 150;
/** Deadline before a stalled shutdown force-exits so the terminal is never left raw. */
const HARD_EXIT_MS = 2000;
const ERASE_LINE = "\x1b[K";

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function newEntryId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
}

function toInlineDiff(files: Array<{ path: string; status: string; added: number; removed: number; patch: string }>): InlineDiffFile[] {
  return files.map((file) => ({
    path: file.path,
    status: file.status,
    additions: file.added,
    deletions: file.removed,
    patch: file.patch,
    collapsed: false,
  }));
}

/**
 * Runs the live alternate-screen TUI until the operator quits.
 *
 * Refuses with exit code `2` before touching the terminal when stdin or stdout is
 * not a TTY, so a piped invocation can fall back to the agent-facing `bf --json`
 * surface instead of corrupting the pipe with escape sequences.
 */
export async function runInteractiveTui(opts: CliGlobalOptions): Promise<ExitCode> {
  const stdin = process.stdin;
  const stdout = process.stdout;

  if (!stdout.isTTY || !stdin.isTTY) {
    process.stderr.write(
      [
        "bf: the interactive TUI needs a terminal on stdin and stdout.",
        "  Agent-usable output: bf --json <command>      (also --ndjson)",
        "  Examples:            bf tasks list --json, bf chat send --json <text>",
        "",
      ].join("\n"),
    );
    return 2;
  }

  let connection: DaemonConnection;
  try {
    connection = await resolveDaemonConnection({
      daemonUrl: opts.daemonUrl,
      token: opts.token,
      autoStart: opts.autoStart,
    });
  } catch (err) {
    process.stderr.write(
      [
        `bf: cannot reach the daemon (${errorText(err)}).`,
        "  Start it with `bun run dev:daemon`, or pass --daemon-url <url> --token <token>.",
        "  Non-interactive: bf --json <command>",
        "",
      ].join("\n"),
    );
    return 1;
  }

  const { client } = connection;
  let state: TuiState = createInitialTuiState({ theme: opts.theme, daemonUrl: connection.url });

  let lastRows: string[] = [];
  let tickTimer: ReturnType<typeof setInterval> | null = null;
  let refreshTimer: ReturnType<typeof setTimeout> | null = null;
  let hardExitTimer: ReturnType<typeof setTimeout> | null = null;
  let socket: BotFactoryWsConnection | null = null;
  let socketProjectId: string | null = null;
  let restored = false;
  let shuttingDown = false;
  let resolveQuit: (code: ExitCode) => void = () => {};
  const quit = new Promise<ExitCode>((resolve) => {
    resolveQuit = resolve;
  });

  function terminalSize(): { cols: number; rows: number } {
    return { cols: Math.max(20, stdout.columns || 80), rows: Math.max(8, stdout.rows || 24) };
  }

  function write(chunk: string): void {
    try {
      stdout.write(chunk);
    } catch {
      // A broken pipe must not stop the restore path.
    }
  }

  function render(): void {
    if (restored) return;
    const { cols, rows } = terminalSize();
    const frame = renderFrame(state, cols, rows, { noColor: opts.noColor });
    let out = CURSOR_HIDE;
    let changed = 0;
    const rowsOut: string[] = [];
    for (let row = 0; row < frame.lines.length; row += 1) {
      const line = padEndAnsi(truncateAnsi(frame.lines[row] ?? "", cols), cols);
      rowsOut.push(line);
      if (line === lastRows[row]) continue;
      out += `${moveTo(row + 1, 1)}${line}${ERASE_LINE}`;
      changed += 1;
    }
    lastRows = rowsOut;
    if (changed === 0) return;
    write(`${out}${CURSOR_SHOW}${moveTo(frame.cursorRow, frame.cursorCol)}`);
  }

  /**
   * The 150ms tick only runs while a turn is in flight or the welcome screen is
   * empty, so an idle chat session burns no CPU.
   */
  function syncTick(): void {
    const animate = state.busy || state.stream.length === 0;
    if (animate && tickTimer === null) {
      tickTimer = setInterval(() => {
        state = { ...state, frameTick: state.frameTick + 1 };
        render();
      }, TICK_MS);
    } else if (!animate && tickTimer !== null) {
      clearInterval(tickTimer);
      tickTimer = null;
    }
  }

  function refreshUi(): void {
    render();
    syncTick();
  }

  function setStatus(statusLine: string): void {
    state = { ...state, statusLine };
    refreshUi();
  }

  function requestQuit(code: ExitCode = 0): void {
    resolveQuit(code);
  }

  function restoreTerminal(): void {
    if (restored) return;
    restored = true;
    if (tickTimer !== null) {
      clearInterval(tickTimer);
      tickTimer = null;
    }
    if (refreshTimer !== null) {
      clearTimeout(refreshTimer);
      refreshTimer = null;
    }
    if (hardExitTimer !== null) {
      clearTimeout(hardExitTimer);
      hardExitTimer = null;
    }
    write(`${PASTE_OFF}${MOUSE_OFF}${CURSOR_SHOW}${ALT_SCREEN_EXIT}${RESET}`);
    try {
      if (typeof stdin.setRawMode === "function") stdin.setRawMode(false);
    } catch {
      // The terminal may already be gone; nothing left to restore.
    }
    try {
      stdin.pause();
    } catch {
      // Ignore a paused or closed stream.
    }
  }

  /**
   * Unwinds through the `finally` block so the socket closes and an auto-started
   * daemon stops. A second signal, or a stalled cleanup, restores and exits hard.
   */
  function beginShutdown(code: ExitCode, hardCode: number): void {
    if (shuttingDown) {
      restoreTerminal();
      process.exit(hardCode);
    }
    shuttingDown = true;
    resolveQuit(code);
    hardExitTimer = setTimeout(() => {
      restoreTerminal();
      process.exit(hardCode);
    }, HARD_EXIT_MS);
    hardExitTimer.unref?.();
  }

  function onSignal(): void {
    beginShutdown(0, 130);
  }

  function onTerminate(): void {
    beginShutdown(1, 143);
  }

  // --- Daemon hydration ---------------------------------------------------------

  /** Feeds an HTTP response through the same reducer the socket uses. */
  function applySnapshotFrame(topic: string, data: unknown): void {
    state = applyWsFrame(state, { kind: "snapshot", topic, data });
  }

  function applyEventFrame(topic: string, eventType: string, data: unknown): void {
    state = applyWsFrame(state, { kind: "event", topic, eventType, data });
  }

  async function loadSnapshot(): Promise<void> {
    try {
      applySnapshotFrame("global:status", await client.getSnapshot());
    } catch (err) {
      setStatus(`snapshot failed: ${errorText(err)}`);
    }
  }

  async function loadQuotas(): Promise<void> {
    try {
      const quotas = await client.getQuotas();
      applySnapshotFrame("global:status", { quotas: quotas.quotas });
    } catch (err) {
      setStatus(`quotas failed: ${errorText(err)}`);
    }
  }

  async function loadDecisions(): Promise<void> {
    if (!state.projectId) return;
    const projectId = state.projectId;
    try {
      const decisions = await client.listDecisions(projectId, "all");
      applySnapshotFrame(`project:${projectId}:board`, { decisions: decisions.decisions });
    } catch (err) {
      setStatus(`decisions failed: ${errorText(err)}`);
    }
  }

  async function loadChoiceCards(): Promise<void> {
    if (!state.projectId) return;
    try {
      const cards = await client.listChoiceCards(state.projectId);
      for (const card of cards.cards) {
        applyEventFrame("chat:meta", "choice_card.updated", card);
      }
    } catch (err) {
      setStatus(`choice cards failed: ${errorText(err)}`);
    }
  }

  async function refreshAll(): Promise<void> {
    await loadSnapshot();
    await Promise.all([loadQuotas(), loadDecisions(), loadChoiceCards()]);
    syncProjectSubscription();
    refreshUi();
  }

  function scheduleRefresh(): void {
    if (refreshTimer !== null) return;
    refreshTimer = setTimeout(() => {
      refreshTimer = null;
      void refreshAll();
    }, 120);
  }

  function syncProjectSubscription(): void {
    if (!socket?.subscribe || !state.projectId || state.projectId === socketProjectId) return;
    if (socketProjectId) socket.unsubscribe(boardTopic(socketProjectId));
    socket.subscribe(boardTopic(state.projectId));
    socketProjectId = state.projectId;
    void loadDecisions();
    void loadChoiceCards();
  }

  function boardTopic(projectId: string): SubscriptionTopic {
    return `project:${projectId}:board` as SubscriptionTopic;
  }

  function subscribeTopics(): SubscriptionTopic[] {
    const topics: SubscriptionTopic[] = ["global:status", "chat:meta"];
    if (state.projectId) topics.push(boardTopic(state.projectId));
    return topics;
  }

  // --- Commands -----------------------------------------------------------------

  async function dispatch(command: RpcCommandInput, label: string): Promise<boolean> {
    state = { ...state, busy: true, statusLine: label };
    refreshUi();
    try {
      const response = await client.executeCommand(command);
      if (response.ok === false) {
        appendSystem("error: command failed");
        setStatus("command failed");
        return false;
      }
      return true;
    } catch (err) {
      appendSystem(`error: ${errorText(err)}`);
      setStatus("command failed");
      return false;
    } finally {
      state = { ...state, busy: false };
      refreshUi();
    }
  }

  function appendSystem(text: string): void {
    const entry: StreamEntry = {
      id: newEntryId("sys"),
      ts: Date.now(),
      role: "system",
      author: "system",
      text,
    };
    state = appendStreamEntry(state, entry);
  }

  function appendUser(text: string): void {
    const entry: StreamEntry = { id: newEntryId("msg"), ts: Date.now(), role: "user", author: "you", text };
    state = appendStreamEntry(state, entry);
  }

  async function sendChat(text: string): Promise<void> {
    if (text.startsWith("@")) {
      const [handle = "", ...rest] = text.slice(1).split(/\s+/);
      await sendBotMessage(rest.join(" "), handle);
      return;
    }
    appendUser(text);
    const command: RpcCommandInput = state.projectId
      ? { type: "chat.send", text, projectId: state.projectId }
      : { type: "chat.send", text };
    if (await dispatch(command, "sending")) setStatus("sent");
  }

  async function sendBotMessage(text: string, handle: string): Promise<void> {
    const bot = state.bots.find((candidate) => candidate.name.toLowerCase() === handle.toLowerCase());
    if (!bot || !state.projectId) {
      appendSystem(`no bot named ${handle} in ${state.projectName || "this project"}`);
      refreshUi();
      return;
    }
    appendUser(text);
    const command: RpcCommandInput = {
      type: "bot.message",
      projectId: state.projectId,
      agentId: bot.id,
      message: text,
    };
    if (await dispatch(command, `messaging ${bot.name}`)) setStatus(`sent to ${bot.name}`);
  }

  async function appendDiff(pathPrefix: string): Promise<void> {
    if (!state.projectId) {
      appendSystem("no active project to diff");
      refreshUi();
      return;
    }
    const projectId = state.projectId;
    state = { ...state, busy: true, statusLine: "diffing" };
    refreshUi();
    try {
      const diff = await client.getDiff(projectId);
      let files = toInlineDiff(diff.files);
      if (pathPrefix) files = files.filter((file) => file.path.startsWith(pathPrefix));
      if (files.length === 0) {
        appendSystem(pathPrefix ? `no changes under ${pathPrefix}` : "working tree clean");
        return;
      }
      const entry: StreamEntry = {
        id: newEntryId("diff"),
        ts: Date.now(),
        role: "milestone",
        author: "git",
        text: `${files.length} changed file${files.length === 1 ? "" : "s"} on ${diff.branch}`,
        diffs: files,
      };
      state = appendStreamEntry(state, entry);
      state = { ...state, statusLine: `${files.length} changed` };
    } catch (err) {
      appendSystem(`diff failed: ${errorText(err)}`);
    } finally {
      state = { ...state, busy: false };
      refreshUi();
    }
  }

  async function respondToCard(cardId: string, selectedOptionIds: string[]): Promise<void> {
    if (selectedOptionIds.length === 0) return;
    const command: RpcCommandInput = { type: "choice_card.respond", cardId, selectedOptionIds };
    if (await dispatch(command, "answering")) {
      setStatus("answered");
      void loadChoiceCards();
    }
  }

  function refreshForView(view: TuiView): void {
    switch (view) {
      case "bots":
      case "chat":
        void loadSnapshot();
        return;
      case "tasks":
      case "decisions":
        void loadDecisions();
        return;
      case "status":
        void loadQuotas();
        return;
      default:
        return;
    }
  }

  const VIEW_COMMANDS: Record<string, TuiView> = {
    "/chat": "chat",
    "/bots": "bots",
    "/tasks": "tasks",
    "/decisions": "decisions",
    "/status": "status",
  };

  /** Slash commands whose work happens in the runtime; the rest are handled by `state`. */
  const DAEMON_COMMANDS = new Set(["/idea", "/diff", "/quotas"]);

  async function runDaemonCommand(name: string, args: string): Promise<void> {
    switch (name) {
      case "/idea": {
        if (!args) {
          appendSystem("usage: /idea <prompt>");
          refreshUi();
          return;
        }
        const command: RpcCommandInput = state.projectId
          ? { type: "idea.brainstorm", prompt: args, projectId: state.projectId }
          : { type: "idea.brainstorm", prompt: args };
        if (await dispatch(command, "brainstorming")) setStatus("idea sent");
        return;
      }
      case "/diff":
        await appendDiff(args);
        return;
      case "/quotas":
        await loadQuotas();
        return;
      default:
        return;
    }
  }

  async function handleAction(action: TuiAction): Promise<void> {
    switch (action.type) {
      case "quit":
        requestQuit(0);
        return;
      case "clear-screen":
        write(CLEAR_SCREEN);
        lastRows = [];
        render();
        syncTick();
        return;
      case "clear-stream":
        lastRows = [];
        render();
        syncTick();
        return;
      case "theme-changed":
      case "view-changed":
        refreshForView(action.type === "view-changed" ? action.view : state.view);
        refreshUi();
        return;
      case "send-chat":
        await sendChat(action.text);
        return;
      case "slash-command": {
        // `state` also emits this action for commands it already applied, so route
        // only what the runtime owns and report genuinely unknown commands.
        if (action.name === "/exit") {
          requestQuit(0);
          return;
        }
        if (DAEMON_COMMANDS.has(action.name)) {
          await runDaemonCommand(action.name, action.args);
          return;
        }
        const view = VIEW_COMMANDS[action.name];
        if (view) {
          refreshForView(view);
          refreshUi();
          return;
        }
        if (!SLASH_COMMANDS.some((command) => command.name === action.name)) {
          appendSystem(`unknown command ${action.name} — try /help`);
          refreshUi();
        }
        return;
      }
      case "choice-selected":
        await respondToCard(action.card.id, action.card.selectedOptionIds);
        return;
      default:
        return;
    }
  }

  // --- Input --------------------------------------------------------------------

  function onData(chunk: Buffer | string): void {
    for (const key of parseTerminalInput(chunk)) {
      const result = applyComposerKey(state, key);
      state = result.state;
      if (result.action) {
        void handleAction(result.action);
      } else {
        refreshUi();
      }
    }
  }

  function onResize(): void {
    write(CLEAR_SCREEN);
    lastRows = [];
    render();
    syncTick();
  }

  // --- Boot ---------------------------------------------------------------------

  try {
    if (typeof stdin.setRawMode === "function") stdin.setRawMode(true);
  } catch (err) {
    process.stderr.write(
      [
        `bf: cannot put the terminal into raw mode (${errorText(err)}).`,
        "  Non-interactive: bf --json <command>",
        "",
      ].join("\n"),
    );
    return 2;
  }

  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onTerminate);
  process.on("exit", restoreTerminal);

  try {
    write(`${ALT_SCREEN_ENTER}${CURSOR_HIDE}${MOUSE_ON}${PASTE_ON}${CLEAR_SCREEN}`);
    stdin.setEncoding("utf8");
    stdin.resume();
    stdin.on("data", onData);
    stdout.on("resize", onResize);
    state = { ...state, statusLine: "connecting" };
    render();
    syncTick();

    await refreshAll();

    try {
      socket = await client.connectWs({
        topics: subscribeTopics(),
        onMessage: (message) => {
          state = applyWsFrame(state, message);
          refreshUi();
        },
        onGap: () => scheduleRefresh(),
        onStatus: (status) => {
          state = { ...state, connected: status.state === "open" };
          if (status.error) state = { ...state, statusLine: status.error };
          refreshUi();
        },
      });
      socketProjectId = state.projectId;
    } catch (err) {
      setStatus(`offline: ${errorText(err)}`);
    }

    refreshUi();
    return await quit;
  } finally {
    stdin.off("data", onData);
    stdout.off("resize", onResize);
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onTerminate);
    process.off("exit", restoreTerminal);
    restoreTerminal();
    try {
      socket?.close();
    } catch {
      // A closed socket needs no further cleanup.
    }
    if (connection.startedLocalDaemon && connection.stopLocalDaemon) {
      try {
        connection.stopLocalDaemon();
      } catch {
        // The daemon may already be gone.
      }
    }
  }
}
