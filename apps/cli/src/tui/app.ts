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
import type {
  ActiveChannel,
  BotSummary,
  CliGlobalOptions,
  ExitCode,
  ProjectSummary,
  StreamEntry,
  TaskSummary,
  TuiState,
  TuiView,
  WorkspaceDiffFile,
} from "../types";
import { parseTerminalInput } from "./input";
import { renderFrame } from "./renderer";
import {
  SLASH_COMMANDS,
  appendBotEntry,
  appendStreamEntry,
  appendTeamEntry,
  applyComposerKey,
  applyWsFrame,
  createInitialTuiState,
  selectChannel,
  setWorkspaceDiffs,
  switchProjectByDelta,
  type TuiAction,
} from "./state";

/** Animation cadence for the connected/busy Saturn states only. */
const TICK_MS = 150;
/** Deadline before a stalled shutdown force-exits so the terminal is never left raw. */
const HARD_EXIT_MS = 2000;
/** `task.pm_approve_merge.note` is capped at 400 characters by the command schema. */
const MAX_REVIEW_NOTE = 400;
/**
 * Bot timelines opened at once. The daemon caps a socket at 32 topics, so the
 * board, debates and chat topics must keep headroom: losing them would freeze
 * the Task Board the operator is steering from.
 */
const MAX_BOT_TOPICS = 24;
/** Scopes `/spawn <name> [role]` accepts; the daemon defaults to `peer`. */
const BOT_SCOPES = ["peer", "sidekick", "verifier", "project", "global"] as const;
/** Task states where a merge is the operator's call. */
const REVIEWABLE_STATUS = /review|verified|verif|awaiting|pending.?merge/i;
const ERASE_LINE = "\x1b[K";

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function newEntryId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, "").slice(0, 12)}`;
}

function toWorkspaceDiff(
  files: Array<{ path: string; status: string; added: number; removed: number; patch: string }>,
): WorkspaceDiffFile[] {
  return files.map((file) => ({
    path: file.path,
    status: file.status,
    additions: file.added,
    deletions: file.removed,
    patch: file.patch,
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
        "  Start it with `bun run dev:daemon`, or pass --daemon <url> --token <token>.",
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
  let projectTimer: ReturnType<typeof setTimeout> | null = null;
  let hardExitTimer: ReturnType<typeof setTimeout> | null = null;
  let socket: BotFactoryWsConnection | null = null;
  /** Topics this session asked the socket for, so joins/leaves stay idempotent. */
  const subscribed = new Set<SubscriptionTopic>();
  /** Monotonic guard: a slow `git diff` must not overwrite a newer one. */
  let diffSeq = 0;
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
    if (projectTimer !== null) {
      clearTimeout(projectTimer);
      projectTimer = null;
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

  /**
   * SSH disconnect or a closed console window: the terminal may vanish mid-frame, so
   * this unwinds through the same `finally` instead of dying inside the alt screen.
   */
  function onHangup(): void {
    beginShutdown(1, 129);
  }

  /**
   * Last-resort restore. An uncaught error or a rejected promise must never leave the
   * operator in the alternate screen with mouse reporting on and a hidden cursor.
   */
  function onFatal(reason: unknown): void {
    restoreTerminal();
    try {
      process.stderr.write(`bf: fatal: ${errorText(reason)}\n`);
    } catch {
      // A closed stderr is not worth a second failure.
    }
    process.exit(1);
  }

  // --- Stream helpers -----------------------------------------------------------

  function systemEntry(text: string): StreamEntry {
    return { id: newEntryId("sys"), ts: Date.now(), role: "system", author: "system", text };
  }

  function milestoneEntry(author: string, text: string): StreamEntry {
    return { id: newEntryId("ms"), ts: Date.now(), role: "milestone", author, text };
  }

  function appendSystem(text: string): void {
    state = appendStreamEntry(state, systemEntry(text));
  }

  function appendUser(text: string): void {
    const entry: StreamEntry = { id: newEntryId("msg"), ts: Date.now(), role: "user", author: "you", text };
    state = appendStreamEntry(state, entry);
  }

  /** Operator-visible confirmations for review work land in the #team channel. */
  function appendTeam(text: string): void {
    state = appendTeamEntry(state, milestoneEntry("team", text));
  }

  // --- Subscriptions ------------------------------------------------------------

  function boardTopic(projectId: string): SubscriptionTopic {
    return `project:${projectId}:board` as SubscriptionTopic;
  }

  function debatesTopic(projectId: string): SubscriptionTopic {
    return `project:${projectId}:debates` as SubscriptionTopic;
  }

  function botTopic(botId: string): SubscriptionTopic {
    return `bot:${botId}:timeline` as SubscriptionTopic;
  }

  /**
   * Every topic this session wants open: global status, meta chat, the active
   * project's board and debates, and the project's bot timelines so DM replies and
   * tool calls arrive even while the operator is looking somewhere else.
   */
  function desiredTopics(): Set<SubscriptionTopic> {
    const topics = new Set<SubscriptionTopic>(["global:status", "chat:meta"]);
    if (state.projectId) {
      topics.add(boardTopic(state.projectId));
      topics.add(debatesTopic(state.projectId));
    }
    for (const bot of state.bots.slice(0, MAX_BOT_TOPICS)) topics.add(botTopic(bot.id));
    const channel = state.activeChannel;
    if (channel.kind === "bot") topics.add(botTopic(channel.botId));
    return topics;
  }

  /** Reconciles the live socket with `desiredTopics()`, joining and leaving the delta. */
  function syncSubscriptions(): void {
    if (!socket) return;
    const wanted = desiredTopics();
    for (const topic of [...subscribed]) {
      if (wanted.has(topic)) continue;
      socket.unsubscribe(topic);
      subscribed.delete(topic);
    }
    for (const topic of wanted) {
      if (subscribed.has(topic)) continue;
      socket.subscribe(topic);
      subscribed.add(topic);
    }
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

  async function loadDecisions(projectId: string): Promise<void> {
    try {
      const decisions = await client.listDecisions(projectId, "all");
      applySnapshotFrame(boardTopic(projectId), { decisions: decisions.decisions });
    } catch (err) {
      setStatus(`decisions failed: ${errorText(err)}`);
    }
  }

  /**
   * Open choice cards are replayed into `chat:meta` so the operator can answer a
   * card from the stream. Only `open` cards are fetched: re-emitting answered ones
   * on every board tick would drown the live conversation.
   */
  async function loadChoiceCards(projectId: string): Promise<void> {
    try {
      const cards = await client.listChoiceCards(projectId, "open");
      for (const card of cards.cards) applyEventFrame("chat:meta", "choice_card.updated", card);
    } catch (err) {
      setStatus(`choice cards failed: ${errorText(err)}`);
    }
  }

  /** The working-tree diff the Code Review pane and `/diff` render. */
  async function loadWorkspaceDiff(projectId: string): Promise<void> {
    const seq = diffSeq + 1;
    diffSeq = seq;
    try {
      const diff = await client.getDiff(projectId);
      // A slower response for a project (or an older call) must not win the race.
      if (seq !== diffSeq || state.projectId !== projectId) return;
      state = setWorkspaceDiffs(state, toWorkspaceDiff(diff.files));
    } catch (err) {
      if (seq === diffSeq) setStatus(`diff failed: ${errorText(err)}`);
    }
  }

  async function refreshWorkspaceDiff(): Promise<WorkspaceDiffFile[]> {
    const projectId = state.projectId;
    if (!projectId) return [];
    await loadWorkspaceDiff(projectId);
    refreshUi();
    return state.workspaceDiffs;
  }

  /**
   * Everything the live project workspace needs: board + debates subscriptions, the
   * decision ledger, open choice cards, and the workspace diff. Runs on connect, on
   * a project switch, and whenever the board reports a change.
   */
  async function refreshProjectContext(projectId: string): Promise<void> {
    syncSubscriptions();
    await Promise.all([loadDecisions(projectId), loadChoiceCards(projectId), loadWorkspaceDiff(projectId)]);
    refreshUi();
  }

  async function refreshAll(): Promise<void> {
    await loadSnapshot();
    syncSubscriptions();
    const projectId = state.projectId;
    await Promise.all([loadQuotas(), projectId ? refreshProjectContext(projectId) : Promise.resolve()]);
    refreshUi();
  }

  /** Full resync after the server reports an evicted window. */
  function scheduleRefresh(): void {
    if (refreshTimer !== null) return;
    refreshTimer = setTimeout(() => {
      refreshTimer = null;
      void refreshAll();
    }, 120);
  }

  /** Board-tick resync: the diff and the choice cards changed, the snapshot did not. */
  function scheduleProjectRefresh(): void {
    if (projectTimer !== null) return;
    projectTimer = setTimeout(() => {
      projectTimer = null;
      const projectId = state.projectId;
      if (!projectId) return;
      void refreshProjectContext(projectId);
    }, 150);
  }

  // --- Command plumbing ---------------------------------------------------------

  interface CommandOutcome {
    ok: boolean;
    error?: string;
  }

  /** Runs one command without touching the stream, so callers pick where the error lands. */
  async function runCommand(command: RpcCommandInput, label: string): Promise<CommandOutcome> {
    state = { ...state, busy: true, statusLine: label };
    refreshUi();
    try {
      const response = await client.executeCommand(command);
      if (response.ok === false) return { ok: false, error: `${command.type} was rejected by the daemon` };
      return { ok: true };
    } catch (err) {
      return { ok: false, error: errorText(err) };
    } finally {
      state = { ...state, busy: false };
    }
  }

  async function dispatch(command: RpcCommandInput, label: string): Promise<boolean> {
    const outcome = await runCommand(command, label);
    if (!outcome.ok) {
      appendSystem(`error: ${outcome.error ?? "command failed"}`);
      setStatus("command failed");
    }
    refreshUi();
    return outcome.ok;
  }

  function requireProject(command: string): string | null {
    if (state.projectId) return state.projectId;
    appendSystem(`${command} needs an active project — /project new <name> or /project <name>`);
    refreshUi();
    return null;
  }

  // --- Lookups ------------------------------------------------------------------

  function findBot(needle: string): BotSummary | null {
    const raw = needle.trim();
    const key = raw.toLowerCase();
    if (!key) return null;
    return (
      state.bots.find((bot) => bot.id === raw) ??
      state.bots.find((bot) => bot.name.toLowerCase() === key) ??
      state.bots.find((bot) => bot.name.toLowerCase().startsWith(key)) ??
      null
    );
  }

  function findProject(needle: string): ProjectSummary | null {
    const raw = needle.trim();
    const key = raw.toLowerCase();
    if (!key) return null;
    return (
      state.projects.find((project) => project.id === raw) ??
      state.projects.find((project) => project.slug.toLowerCase() === key) ??
      state.projects.find((project) => project.name.toLowerCase() === key) ??
      state.projects.find(
        (project) => project.slug.toLowerCase().startsWith(key) || project.name.toLowerCase().startsWith(key),
      ) ??
      null
    );
  }

  function findTask(needle: string): TaskSummary | null {
    const raw = needle.trim();
    const key = raw.toLowerCase();
    if (!key) return null;
    return (
      state.tasks.find((task) => task.id === raw) ??
      state.tasks.find((task) => task.title.toLowerCase() === key) ??
      state.tasks.find((task) => task.id.startsWith(raw) || task.title.toLowerCase().startsWith(key)) ??
      null
    );
  }

  /** Newest task the operator may still approve, matching how the board orders them. */
  function latestReviewableTask(): TaskSummary | null {
    for (let index = state.tasks.length - 1; index >= 0; index -= 1) {
      const task = state.tasks[index];
      if (task && REVIEWABLE_STATUS.test(task.status)) return task;
    }
    return null;
  }

  function projectFromResult(result: unknown): ProjectSummary | null {
    if (typeof result !== "object" || result === null) return null;
    const project = (result as { project?: unknown }).project;
    if (typeof project !== "object" || project === null) return null;
    const record = project as { id?: unknown; slug?: unknown; name?: unknown; status?: unknown };
    if (typeof record.id !== "string" || typeof record.name !== "string") return null;
    return {
      id: record.id,
      slug: typeof record.slug === "string" ? record.slug : record.name,
      name: record.name,
      status: typeof record.status === "string" ? record.status : "active",
    };
  }

  // --- Projects & channels ------------------------------------------------------

  async function switchProject(projectId: string, projectName: string): Promise<void> {
    state = {
      ...state,
      projectId,
      projectName,
      tasks: [],
      decisions: [],
      workspaceDiffs: [],
      activeChannel: { kind: "main" },
      ...(state.view === "review" ? { view: "chat" as TuiView } : {}),
      scrollOffset: 0,
      selectedIndex: 0,
      statusLine: `project: ${projectName}`,
    };
    refreshUi();
    await refreshProjectContext(projectId);
  }

  async function selectProject(needle: string): Promise<void> {
    let project = findProject(needle);
    if (!project) {
      await loadSnapshot();
      syncSubscriptions();
      project = findProject(needle);
    }
    if (!project) {
      appendSystem(`no project matching "${needle}" — /project new ${needle} creates it`);
      setStatus("no such project");
      return;
    }
    await switchProject(project.id, project.name);
  }

  async function createProject(name: string): Promise<void> {
    state = { ...state, busy: true, statusLine: `creating ${name}` };
    refreshUi();
    try {
      const response = await client.executeCommand({ type: "project.create", name });
      if (response.ok === false) {
        appendSystem(`error: project.create was rejected for ${name}`);
        setStatus("create failed");
        return;
      }
      const created = projectFromResult(response.result);
      await refreshAll();
      const project = created ?? findProject(name);
      if (!project) {
        appendSystem(`created ${name}, but it is not in the snapshot yet — run /project ${name}`);
        setStatus("created");
        return;
      }
      await switchProject(project.id, project.name);
      appendSystem(`project ${project.name} created (${project.slug}) — board and bots are live`);
      setStatus(`project: ${project.name}`);
    } catch (err) {
      appendSystem(`project.create failed: ${errorText(err)}`);
      setStatus("create failed");
    } finally {
      state = { ...state, busy: false };
      refreshUi();
    }
  }

  /** Applies a channel switch in `state` and lets the runtime react to it. */
  async function openChannel(channel: ActiveChannel): Promise<void> {
    const result = selectChannel(state, channel);
    state = result.state;
    if (result.action) {
      await handleAction(result.action);
      return;
    }
    refreshUi();
  }

  /**
   * Channel switches are where the live wiring earns its keep: a bot DM subscribes
   * that bot's timeline, and a review channel makes sure the workspace diff the pane
   * renders is present.
   */
  async function onChannelChanged(channel: ActiveChannel): Promise<void> {
    switch (channel.kind) {
      case "bot": {
        syncSubscriptions();
        if ((state.botStreams[channel.botId] ?? []).length === 0) {
          // Leaving and rejoining forces the daemon to resend the full timeline
          // snapshot instead of a delta the operator cannot see the start of.
          const topic = botTopic(channel.botId);
          socket?.unsubscribe(topic);
          subscribed.delete(topic);
          syncSubscriptions();
        }
        setStatus(`dm: ${channel.botName}`);
        return;
      }
      case "diff": {
        const files = state.workspaceDiffs.length > 0 ? state.workspaceDiffs : await refreshWorkspaceDiff();
        const match =
          files.find((file) => file.path === channel.path) ?? files.find((file) => file.path.startsWith(channel.path));
        if (!match) {
          setStatus(files.length === 0 ? "working tree clean" : `${channel.path} is not in the diff`);
          return;
        }
        if (match.path !== channel.path) {
          await openChannel({ kind: "diff", path: match.path });
          return;
        }
        setStatus(`review: ${channel.path}`);
        return;
      }
      default:
        syncSubscriptions();
        return;
    }
  }

  // --- Chat & direct messages ---------------------------------------------------

  async function sendChat(text: string): Promise<void> {
    const channel = state.activeChannel;
    if (channel.kind === "bot") {
      await sendBotDm(channel.botId, channel.botName, text);
      return;
    }
    appendUser(text);
    const command: RpcCommandInput = state.projectId
      ? { type: "chat.send", text, projectId: state.projectId }
      : { type: "chat.send", text };
    if (await dispatch(command, "sending")) setStatus("sent");
  }

  /**
   * Dual delivery: `state` already echoed the message into that bot's DM trail, so
   * this only sends `bot.message` and records the PM sync (or the failure) where the
   * operator is already looking instead of in the main channel.
   */
  async function sendBotDm(botId: string, botName: string, text: string): Promise<void> {
    const projectId = state.projectId;
    if (!projectId) {
      state = appendBotEntry(state, botId, systemEntry(`no active project to deliver ${botName} a message`));
      setStatus("no active project");
      return;
    }

    const outcome = await runCommand(
      { type: "bot.message", projectId, agentId: botId, message: text },
      `messaging ${botName}`,
    );
    state = appendBotEntry(state, botId, {
      id: newEntryId("pm"),
      ts: Date.now(),
      role: "milestone",
      author: "pm",
      text: outcome.ok ? `PM-synced · delivered to ${botName}` : `delivery failed · ${outcome.error ?? "unknown error"}`,
    });
    setStatus(outcome.ok ? `sent to ${botName}` : "message failed");
  }

  async function respondToCard(cardId: string, selectedOptionIds: string[]): Promise<void> {
    if (selectedOptionIds.length === 0) return;
    const command: RpcCommandInput = { type: "choice_card.respond", cardId, selectedOptionIds };
    if (await dispatch(command, "answering")) {
      setStatus("answered");
      if (state.projectId) await loadChoiceCards(state.projectId);
    }
  }

  // --- Code review --------------------------------------------------------------

  async function approveLatestTask(note: string | undefined): Promise<void> {
    const projectId = requireProject("/approve");
    if (!projectId) return;
    const task = latestReviewableTask();
    if (!task) {
      appendSystem("nothing to approve — no task on this project is verified or in review");
      setStatus("no reviewable task");
      return;
    }
    const trimmed = (note ?? "").trim().slice(0, MAX_REVIEW_NOTE);
    const command: RpcCommandInput = {
      type: "task.pm_approve_merge",
      projectId,
      taskId: task.id,
      approvedBy: "operator",
      ...(trimmed ? { note: trimmed } : {}),
    };
    if (!(await dispatch(command, `approving ${task.id}`))) return;
    appendTeam(`approved ${task.id} — ${task.title}`);
    appendSystem(`merge approved for ${task.id}`);
    setStatus(`approved ${task.id}`);
    await loadSnapshot();
  }

  async function requestChanges(path: string, note: string | undefined): Promise<void> {
    const projectId = requireProject("request-changes");
    if (!projectId) return;
    const trimmed = (note ?? "").trim();
    const text = trimmed
      ? `Change requested on ${path}: ${trimmed}`
      : `Change requested on ${path}: please revise the changes and re-run the checks.`;
    if (!(await dispatch({ type: "chat.send", text, projectId }, `requesting changes on ${path}`))) return;
    appendTeam(`change request sent for ${path}`);
    setStatus("change requested");
    await refreshWorkspaceDiff();
  }

  async function postReviewComment(path: string, note: string | undefined): Promise<void> {
    const projectId = requireProject("comment");
    if (!projectId) return;
    const trimmed = (note ?? "").trim();
    if (!trimmed) {
      appendSystem(`a review comment on ${path} needs a note`);
      setStatus("comment needs a note");
      return;
    }
    const text = `Review comment on ${path}: ${trimmed}`;
    if (!(await dispatch({ type: "chat.send", text, projectId }, `commenting on ${path}`))) return;
    appendTeam(`comment posted on ${path}`);
    setStatus("comment sent");
  }

  async function handleReviewAction(action: Extract<TuiAction, { type: "review-action" }>): Promise<void> {
    switch (action.action) {
      case "approve":
        await approveLatestTask(action.note);
        return;
      case "request-changes":
        await requestChanges(action.path, action.note);
        return;
      case "comment":
        await postReviewComment(action.path, action.note);
        return;
      default:
        return;
    }
  }

  // --- Slash commands -----------------------------------------------------------

  async function brainstorm(args: string): Promise<void> {
    const prompt = args.trim();
    if (!prompt) {
      appendSystem("usage: /idea <prompt>");
      refreshUi();
      return;
    }
    const projectId = state.projectId;
    const command: RpcCommandInput = projectId
      ? { type: "idea.brainstorm", prompt, projectId }
      : { type: "idea.brainstorm", prompt };
    if (!(await dispatch(command, "brainstorming"))) return;
    setStatus("idea sent");
    if (projectId) await loadChoiceCards(projectId);
  }

  async function projectCommand(args: string): Promise<void> {
    const argument = args.trim();
    if (!argument) {
      appendSystem("usage: /project new <name> | /project <nameOrSlug> | /project next|prev");
      refreshUi();
      return;
    }
    if (/^new\b/i.test(argument)) {
      const name = argument.replace(/^new\b/i, "").trim();
      if (!name) {
        appendSystem("usage: /project new <name>");
        refreshUi();
        return;
      }
      await createProject(name);
      return;
    }
    if (argument === "next" || argument === "prev") {
      const result = switchProjectByDelta(state, argument === "next" ? 1 : -1);
      state = result.state;
      if (result.action) {
        await handleAction(result.action);
        return;
      }
      refreshUi();
      return;
    }
    await selectProject(argument);
  }

  async function spawnBot(args: string): Promise<void> {
    const projectId = requireProject("/spawn");
    if (!projectId) return;
    const [name = "", role] = args.trim().split(/\s+/);
    if (!name) {
      appendSystem("usage: /spawn <name> [peer|sidekick|verifier|project|global]");
      refreshUi();
      return;
    }
    const scope = BOT_SCOPES.find((candidate) => candidate === role?.toLowerCase());
    const command: RpcCommandInput = { type: "bot.spawn", projectId, name, scope: scope ?? "peer" };
    if (!(await dispatch(command, `spawning ${name}`))) return;
    setStatus(`spawned ${name}`);
    await loadSnapshot();
    syncSubscriptions();
  }

  async function stopBot(args: string): Promise<void> {
    const needle = args.trim();
    if (!needle) {
      appendSystem("usage: /stop <botNameOrId>");
      refreshUi();
      return;
    }
    const bot = findBot(needle);
    if (!bot) {
      appendSystem(`no bot matching "${needle}" in ${state.projectName}`);
      setStatus("no such bot");
      return;
    }
    const command: RpcCommandInput = { type: "bot.stop", agentId: bot.id, initiatedBy: "user" };
    if (!(await dispatch(command, `stopping ${bot.name}`))) return;
    setStatus(`stopped ${bot.name}`);
    await loadSnapshot();
  }

  async function createTask(args: string): Promise<void> {
    const projectId = requireProject("/task");
    if (!projectId) return;
    const title = args.trim();
    if (!title) {
      appendSystem("usage: /task <title>");
      refreshUi();
      return;
    }
    const command: RpcCommandInput = { type: "task.create", projectId, title, specMd: "", priority: 3 };
    if (!(await dispatch(command, "creating task"))) return;
    setStatus("task created");
    await loadSnapshot();
  }

  async function dispatchTask(args: string): Promise<void> {
    const projectId = requireProject("/dispatch");
    if (!projectId) return;
    const needle = args.trim();
    if (!needle) {
      appendSystem("usage: /dispatch <taskId>");
      refreshUi();
      return;
    }
    const taskId = findTask(needle)?.id ?? needle;
    const command: RpcCommandInput = { type: "task.dispatch", projectId, taskId };
    if (!(await dispatch(command, `dispatching ${taskId}`))) return;
    setStatus(`dispatched ${taskId}`);
    await loadSnapshot();
  }

  async function approveTask(args: string): Promise<void> {
    const needle = args.trim();
    if (!needle) {
      await approveLatestTask(undefined);
      return;
    }
    const projectId = requireProject("/approve");
    if (!projectId) return;
    const taskId = findTask(needle)?.id ?? needle;
    const command: RpcCommandInput = {
      type: "task.pm_approve_merge",
      projectId,
      taskId,
      approvedBy: "operator",
    };
    if (!(await dispatch(command, `approving ${taskId}`))) return;
    appendTeam(`approved ${taskId}`);
    setStatus(`approved ${taskId}`);
    await loadSnapshot();
  }

  async function lockDecision(args: string): Promise<void> {
    const projectId = requireProject("/decision");
    if (!projectId) return;
    const body = args.trim().replace(/^lock\b/i, "").trim();
    const at = body.indexOf("::");
    if (at === -1) {
      appendSystem("usage: /decision <title> :: <summary>");
      refreshUi();
      return;
    }
    const title = body.slice(0, at).trim().slice(0, 200);
    const summary = body.slice(at + 2).trim().slice(0, 4000);
    if (!title || !summary) {
      appendSystem("usage: /decision <title> :: <summary>");
      refreshUi();
      return;
    }
    const command: RpcCommandInput = { type: "decision.lock", projectId, title, summary };
    if (!(await dispatch(command, `locking "${title}"`))) return;
    appendSystem(`decision locked: ${title}`);
    setStatus("decision locked");
    await loadDecisions(projectId);
  }

  async function diffCommand(args: string): Promise<void> {
    const projectId = requireProject("/diff");
    if (!projectId) return;
    const wanted = args.trim();
    const files = await refreshWorkspaceDiff();
    if (files.length === 0) {
      appendSystem(wanted ? `no changes under ${wanted}` : "working tree clean");
      refreshUi();
      return;
    }
    const match = (wanted ? files.find((file) => file.path.startsWith(wanted)) : undefined) ?? files[0];
    if (!match) {
      appendSystem(`no changed file under ${wanted}`);
      refreshUi();
      return;
    }
    await openChannel({ kind: "diff", path: match.path });
  }

  async function handleSlashCommand(name: string, args: string): Promise<boolean> {
    switch (name) {
      case "/idea":
        await brainstorm(args);
        return true;
      case "/project":
        await projectCommand(args);
        return true;
      case "/spawn":
        await spawnBot(args);
        return true;
      case "/stop":
        await stopBot(args);
        return true;
      case "/task":
        await createTask(args);
        return true;
      case "/dispatch":
        await dispatchTask(args);
        return true;
      case "/approve":
        await approveTask(args);
        return true;
      case "/decision":
        await lockDecision(args);
        return true;
      case "/diff":
        await diffCommand(args);
        return true;
      case "/quotas":
        await loadQuotas();
        refreshUi();
        return true;
      default:
        return false;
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
        if (state.projectId) void loadDecisions(state.projectId);
        return;
      case "status":
        void loadQuotas();
        return;
      case "review":
        void refreshWorkspaceDiff();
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

  // --- Action routing -----------------------------------------------------------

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
      case "send-bot-dm":
        await sendBotDm(action.botId, action.botName, action.text);
        return;
      case "channel-changed":
        await onChannelChanged(action.channel);
        return;
      case "project-switched":
        state = { ...state, projectId: action.projectId, projectName: action.projectName };
        await refreshProjectContext(action.projectId);
        return;
      case "review-action":
        await handleReviewAction(action);
        return;
      case "slash-command": {
        // `state` also emits this action for commands it already applied, so route
        // only what the runtime owns and report genuinely unknown commands.
        if (action.name === "/exit") {
          requestQuit(0);
          return;
        }
        if (await handleSlashCommand(action.name, action.args)) return;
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
  // Windows has no SIGHUP delivery for this process, and registering it there is noise.
  const hangupRegistered = process.platform !== "win32";
  if (hangupRegistered) process.on("SIGHUP", onHangup);
  process.on("uncaughtException", onFatal);
  process.on("unhandledRejection", onFatal);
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
        topics: [...desiredTopics()],
        onMessage: (message) => {
          state = applyWsFrame(state, message);
          // A board change is a merge, a dispatch or an approval: the working tree
          // moved, so the Code Review pane and the open cards must be refetched.
          if (message.kind === "event" && message.eventType === "board.updated") scheduleProjectRefresh();
          refreshUi();
        },
        onGap: () => scheduleRefresh(),
        onStatus: (status) => {
          state = { ...state, connected: status.state === "open" };
          if (status.error) state = { ...state, statusLine: status.error };
          refreshUi();
        },
      });
      for (const topic of desiredTopics()) subscribed.add(topic);
      syncSubscriptions();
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
    if (hangupRegistered) process.off("SIGHUP", onHangup);
    process.off("uncaughtException", onFatal);
    process.off("unhandledRejection", onFatal);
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
