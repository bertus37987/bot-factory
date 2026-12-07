export type ThemeId =
  | "classic-blue"
  | "catppuccin"
  | "tokyo-night"
  | "monochrome"
  | "terminal";

export interface ThemePalette {
  id: ThemeId;
  label: string;
  description: string;
  useAnsi16: boolean;
  /** Truecolor hex or ANSI-16 code names when useAnsi16 is true */
  bg: string;
  bgSubtle: string;
  bgActive: string;
  fg: string;
  fgMuted: string;
  fgDim: string;
  accent: string;
  accentBright: string;
  accentFg: string;
  border: string;
  borderStrong: string;
  success: string;
  warning: string;
  danger: string;
  diffAdd: string;
  diffDel: string;
  diffHunk: string;
  starDim: string;
  starBright: string;
  saturnBody: string;
  saturnRing: string;
}

export type TuiView = "chat" | "bots" | "tasks" | "decisions" | "status" | "review";

export type FocusRegion = "composer" | "sidebar";

export interface ProjectSummary {
  id: string;
  slug: string;
  name: string;
  status: string;
  branch?: string;
}

export interface WorkspaceDiffFile {
  path: string;
  status: string;
  additions: number;
  deletions: number;
  patch: string;
}

export interface HandoffNote {
  from: string;
  to: string;
  ts: number;
  lines: Array<{ author: string; text: string }>;
  collapsed: boolean;
}

export type ActiveChannel =
  | { kind: "main" }
  | { kind: "team" }
  | { kind: "bot"; botId: string; botName: string }
  | { kind: "diff"; path: string }
  | { kind: "decisions" }
  | { kind: "tasks" }
  | { kind: "status" };

export interface SidebarItem {
  slot?: number;
  section: "channel" | "review";
  target: ActiveChannel;
  label: string;
  badge?: string;
  status?: string;
  botRole?: string;
  additions?: number;
  deletions?: number;
}

export type ExitCode = 0 | 1 | 2 | 3;

export interface ToolCallItem {
  id: string;
  name: string;
  target?: string;
  status: "running" | "done" | "error";
  durationMs?: number;
  summary: string;
  detail: string;
  collapsed: boolean;
}

export interface InlineDiffFile {
  path: string;
  status: string;
  additions: number;
  deletions: number;
  patch: string;
  collapsed: boolean;
}

export interface StreamChoiceOption {
  id: string;
  label: string;
  description?: string;
  recommended?: boolean;
}

export interface StreamChoiceCard {
  id: string;
  title: string;
  prompt: string;
  status: "open" | "answered" | "dismissed";
  multiSelect: boolean;
  options: StreamChoiceOption[];
  selectedOptionIds: string[];
}

export interface StreamEntry {
  id: string;
  ts: number;
  role: "user" | "assistant" | "system" | "bot" | "milestone";
  author: string;
  botRole?: string;
  text: string;
  tools?: ToolCallItem[];
  diffs?: InlineDiffFile[];
  handoff?: HandoffNote;
  choiceCard?: StreamChoiceCard;
}

export interface BotSummary {
  id: string;
  name: string;
  role: string;
  status: string;
  model?: string;
  branch?: string;
}

export interface TaskSummary {
  id: string;
  title: string;
  status: string;
  priority: number;
  assignedAgentId?: string | null;
}

export interface DecisionSummary {
  id: string;
  title: string;
  summary: string;
  category: string;
  status: string;
}

export interface QuotaSummary {
  provider: string;
  exposed: boolean;
  stale?: boolean;
  statusLabel: string;
  remainingPercent?: number | null;
}

export interface TuiState {
  theme: ThemeId;
  view: TuiView;
  connected: boolean;
  daemonUrl: string;
  projectId: string | null;
  projectName: string;
  projects: ProjectSummary[];
  activeChannel: ActiveChannel;
  focus: FocusRegion;
  sidebarVisible: boolean;
  sidebarIndex: number;
  stream: StreamEntry[];
  teamStream: StreamEntry[];
  botStreams: Record<string, StreamEntry[]>;
  workspaceDiffs: WorkspaceDiffFile[];
  unreadTeam: number;
  unreadByBot: Record<string, number>;
  bots: BotSummary[];
  tasks: TaskSummary[];
  decisions: DecisionSummary[];
  quotas: QuotaSummary[];
  scrollOffset: number;
  selectedIndex: number;
  composer: string;
  cursor: number;
  history: string[];
  historyIndex: number;
  busy: boolean;
  statusLine: string;
  showHelp: boolean;
  frameTick: number;
}

export interface KeyEvent {
  raw: string;
  name:
    | "char"
    | "enter"
    | "backspace"
    | "delete"
    | "tab"
    | "shift-tab"
    | "escape"
    | "up"
    | "down"
    | "left"
    | "right"
    | "home"
    | "end"
    | "pageup"
    | "pagedown"
    | "wheel-up"
    | "wheel-down"
    | "ctrl-b"
    | "ctrl-c"
    | "ctrl-d"
    | "ctrl-l"
    | "ctrl-o"
    | "ctrl-t"
    | "ctrl-u"
    | "ctrl-w"
    | "ctrl-1"
    | "ctrl-2"
    | "ctrl-3"
    | "ctrl-4"
    | "ctrl-5"
    | "alt-1"
    | "alt-2"
    | "alt-3"
    | "alt-4"
    | "alt-5"
    | "alt-6"
    | "alt-7"
    | "alt-8"
    | "alt-9"
    | "alt-t"
    | "paste"
    | "unknown";
  char?: string;
  ctrl?: boolean;
  alt?: boolean;
  shift?: boolean;
}

export interface CliGlobalOptions {
  daemonUrl?: string;
  token?: string;
  json: boolean;
  ndjson: boolean;
  quiet: boolean;
  noColor: boolean;
  theme?: ThemeId;
  autoStart: boolean;
}
