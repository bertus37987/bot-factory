import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { AgentRecord, ProjectRecord } from "@bot-factory/shared";
import type { SecretScrubber } from "../config";
import type { StateDatabase } from "../db/database";
import type { EscalationService } from "../escalations/escalationService";
import {
  computeWorkspaceGitDiff,
  gitCommitEnv,
  readSafeRepoFile,
  runGit,
  runGitRaw,
  unstageSensitivePaths,
} from "../git/worktrees";
import { isPathStrictlyWithinRoot } from "../runtimes/nativeHttpRuntime";
import type { ToolCallExecutor, ToolDefinition } from "../runtimes/types";
import { isSensitiveRepoRelPath, listRepoTreeSafe } from "./agentTools";

const MAX_CODE_FILE_BYTES = 2 * 1024 * 1024;
const MAX_SEARCH_FILE_BYTES = 512 * 1024;
const MAX_SHELL_OUTPUT_CHARS = 24_000;
const DEFAULT_SHELL_TIMEOUT_MS = 15_000;
const MAX_SHELL_TIMEOUT_MS = 60_000;
const SKIP_SEARCH_DIRS = new Set([".git", "node_modules", "dist", ".next", "worktrees", ".bun", ".ssh", ".aws"]);

const SAFE_SHELL_ENV_KEYS = [
  "PATH",
  "Path",
  "PATHEXT",
  "HOME",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "TEMP",
  "TMP",
  "SystemRoot",
  "SYSTEMROOT",
  "ComSpec",
  "COMSPEC",
  "LANG",
  "LC_ALL",
  "TERM",
  "NO_COLOR",
  "FORCE_COLOR",
  "BUN_INSTALL",
];

export const CODING_TOOL_DEFS: ToolDefinition[] = [
  {
    name: "bf_file_read",
    description: "Read file.",
    parametersJsonSchema: {
      type: "object",
      properties: {
        projectId: { type: "string" },
        agentId: { type: "string" },
        path: { type: "string" },
        startLine: { type: "number" },
        endLine: { type: "number" },
      },
      required: ["path"],
    },
  },
  {
    name: "bf_file_write",
    description: "Write file.",
    parametersJsonSchema: {
      type: "object",
      properties: {
        projectId: { type: "string" },
        agentId: { type: "string" },
        path: { type: "string" },
        content: { type: "string" },
      },
      required: ["path", "content"],
    },
  },
  {
    name: "bf_file_edit",
    description: "Edit file text.",
    parametersJsonSchema: {
      type: "object",
      properties: {
        projectId: { type: "string" },
        agentId: { type: "string" },
        path: { type: "string" },
        oldText: { type: "string" },
        newText: { type: "string" },
        replaceAll: { type: "boolean" },
      },
      required: ["path", "oldText", "newText"],
    },
  },
  {
    name: "bf_file_search",
    description: "Search files.",
    parametersJsonSchema: {
      type: "object",
      properties: {
        projectId: { type: "string" },
        agentId: { type: "string" },
        query: { type: "string" },
        isRegex: { type: "boolean" },
        pathPrefix: { type: "string" },
        maxResults: { type: "number" },
      },
      required: ["query"],
    },
  },
  {
    name: "bf_git_status",
    description: "Git status.",
    parametersJsonSchema: {
      type: "object",
      properties: {
        projectId: { type: "string" },
        agentId: { type: "string" },
      },
    },
  },
  {
    name: "bf_git_diff",
    description: "Git diff.",
    parametersJsonSchema: {
      type: "object",
      properties: {
        projectId: { type: "string" },
        agentId: { type: "string" },
        staged: { type: "boolean" },
        path: { type: "string" },
      },
    },
  },
  {
    name: "bf_git_commit",
    description: "Git commit.",
    parametersJsonSchema: {
      type: "object",
      properties: {
        projectId: { type: "string" },
        agentId: { type: "string" },
        message: { type: "string" },
        paths: { type: "array", items: { type: "string" } },
      },
      required: ["message"],
    },
  },
  {
    name: "bf_shell_exec",
    description: "Run safe command; risky escalates.",
    parametersJsonSchema: {
      type: "object",
      properties: {
        projectId: { type: "string" },
        agentId: { type: "string" },
        command: { type: "string" },
        timeoutMs: { type: "number" },
      },
      required: ["command"],
    },
  },
];

export const PEER_COLLAB_TOOL_DEFS: ToolDefinition[] = [
  {
    name: "bf_repo_tree",
    description: "List safe project/worktree directory tree.",
    parametersJsonSchema: {
      type: "object",
      properties: { maxDepth: { type: "number" } },
    },
  },
  {
    name: "bf_task_list",
    description: "List project tasks.",
    parametersJsonSchema: {
      type: "object",
      properties: {
        status: {
          type: "string",
          enum: ["backlog", "ready", "claimed", "in_review", "verified", "merged", "blocked"],
        },
      },
    },
  },
  {
    name: "bf_task_claim",
    description: "Claim an available project task.",
    parametersJsonSchema: {
      type: "object",
      properties: { taskId: { type: "string" } },
    },
  },
  {
    name: "bf_task_update",
    description: "Update assigned task status.",
    parametersJsonSchema: {
      type: "object",
      properties: {
        taskId: { type: "string" },
        status: { type: "string", enum: ["claimed", "in_review", "blocked"] },
      },
      required: ["taskId"],
    },
  },
  {
    name: "bf_task_complete",
    description: "Mark assigned task completed with summary.",
    parametersJsonSchema: {
      type: "object",
      properties: {
        taskId: { type: "string" },
        summary: { type: "string" },
      },
      required: ["taskId"],
    },
  },
  {
    name: "bf_handoff_write",
    description: "Write task handoff markdown.",
    parametersJsonSchema: {
      type: "object",
      properties: {
        taskId: { type: "string" },
        title: { type: "string" },
        summary: { type: "string" },
        changedFiles: { type: "array", items: { type: "string" } },
      },
      required: ["taskId", "summary"],
    },
  },
  {
    name: "bf_debate_post",
    description: "Post a position to an active debate.",
    parametersJsonSchema: {
      type: "object",
      properties: {
        debateId: { type: "string" },
        position: { type: "string" },
        evidence: { type: "string" },
      },
      required: ["debateId", "position"],
    },
  },
  {
    name: "bf_memory_search",
    description: "Search project/global memory.",
    parametersJsonSchema: {
      type: "object",
      properties: { query: { type: "string" }, limit: { type: "number" } },
      required: ["query"],
    },
  },
  {
    name: "bf_memory_remember",
    description: "Persist a fact in project memory.",
    parametersJsonSchema: {
      type: "object",
      properties: { fact: { type: "string" }, entity: { type: "string" } },
      required: ["fact"],
    },
  },
];

export const CODING_TOOL_NAMES = new Set(CODING_TOOL_DEFS.map((t) => t.name));

export const MUTATING_CODING_TOOL_NAMES = new Set([
  "bf_file_write",
  "bf_file_edit",
  "bf_git_commit",
  "bf_shell_exec",
]);

export const READONLY_PEER_TOOL_NAMES = new Set([
  "bf_file_read",
  "bf_file_search",
  "bf_repo_tree",
  "bf_git_status",
  "bf_git_diff",
  "bf_task_list",
  "bf_memory_search",
]);

export function filterToolsByAllowlist(tools: ToolDefinition[], allowedTools?: string[] | null): ToolDefinition[] {
  if (!allowedTools || allowedTools.length === 0) return tools;
  const allowSet = new Set(allowedTools);
  return tools.filter((t) => allowSet.has(t.name));
}

export function wrapExecutorWithAllowlist(
  executor: ToolCallExecutor,
  allowedTools?: string[] | null,
): ToolCallExecutor {
  if (!allowedTools || allowedTools.length === 0) return executor;
  const allowSet = new Set(allowedTools);
  return async (call) => {
    if (!allowSet.has(call.name)) {
      return {
        ok: false,
        error: `tool_not_allowed_for_bot_profile:${call.name}`,
      };
    }
    return await executor(call);
  };
}

export interface ShellRiskClassification {
  allowed: boolean;
  risk: "safe" | "destructive" | "network" | "privileged" | "unlisted";
  reason: string;
}

const DESTRUCTIVE_SHELL_PATTERNS: Array<{ rx: RegExp; reason: string }> = [
  { rx: /\brm\s+-[a-z]*[rf][a-z]*\b/i, reason: "destructive_rm_force_recursive" },
  { rx: /\brm\s+-rf\b|\brm\s+-fr\b/i, reason: "destructive_rm_rf" },
  { rx: /\brmdir\s+\/[sq]/i, reason: "destructive_rmdir" },
  { rx: /\bdel\s+\/[sfq]/i, reason: "destructive_del" },
  { rx: /\bremove-item\b.*(-recurse|-force)/i, reason: "destructive_remove_item" },
  { rx: /\bformat\s+[a-z]:/i, reason: "destructive_format_drive" },
  { rx: /\bmkfs\b|\bdd\s+if=/i, reason: "destructive_disk_op" },
  { rx: /\bshutdown\b|\breboot\b/i, reason: "destructive_power_op" },
  { rx: /\bgit\s+push\b/i, reason: "risky_git_push" },
  { rx: /\bgit\s+reset\s+--hard\b/i, reason: "destructive_git_reset_hard" },
  { rx: /\bgit\s+clean\s+-[a-z]*f/i, reason: "destructive_git_clean" },
  { rx: /\bgit\s+branch\s+-D\b/, reason: "destructive_git_branch_delete" },
  { rx: /\bgit\s+checkout\s+--\s+\./i, reason: "destructive_git_checkout_discard" },
];

const NETWORK_SHELL_PATTERNS: Array<{ rx: RegExp; reason: string }> = [
  { rx: /\b(curl|wget|ssh|scp|sftp|nc|netcat|telnet|ftp)\b/i, reason: "network_command_requires_approval" },
  { rx: /\b(invoke-webrequest|invoke-restmethod|iwr|irm)\b/i, reason: "network_command_requires_approval" },
  { rx: /\b(npm|bun|yarn|pnpm)\s+publish\b/i, reason: "package_publish_requires_approval" },
];

const PRIVILEGED_OR_SENSITIVE_PATTERNS: Array<{ rx: RegExp; reason: string }> = [
  {
    rx: /\b(sudo|su|runas|chmod\s+777|chown|icacls|reg\s+(add|delete|import))\b/i,
    reason: "privileged_command_requires_approval",
  },
  {
    rx: /secrets\.env|\.daemon-token|state\.db|\.ssh|\.aws/i,
    reason: "sensitive_file_access_requires_approval",
  },
  { rx: /(?:^|\s)\.\.[\\/]/, reason: "parent_traversal_requires_approval" },
  { rx: /\bpowershell\s+-[a-z]*enc/i, reason: "encoded_powershell_requires_approval" },
];

/**
 * Flags that can execute arbitrary code, override git/runtime configuration, or
 * write output files — always require human permission approval even when paired
 * with an otherwise read-only command prefix.
 */
const EXECUTION_OR_MUTATION_FLAG_PATTERNS: Array<{ rx: RegExp; reason: string }> = [
  {
    rx: /(?:^|\s)(?:-e|--eval|-c|-p|--print|-exec|-execdir|-ok|-okdir|--exec|--require|-r|--import|--loader|--preload|--upload-pack|--receive-pack|--ext-diff|--textconv|--output)(?:\s|=|$)/i,
    reason: "execution_flag_requires_approval",
  },
  {
    rx: /^git\s+branch\s+(?:.*(?:-[dDmMcCf]\b|--delete|--move|--copy|--force|--set-upstream|--unset-upstream|--edit-description|--track)|[^-])/i,
    reason: "mutating_git_branch_requires_approval",
  },
  {
    rx: /^git\s+-/i,
    reason: "git_global_option_requires_approval",
  },
  {
    rx: /(?:^|\s)(?:--no-index|--git-dir|--work-tree)(?:\s|=|$)/i,
    reason: "git_outside_worktree_flag_requires_approval",
  },
  {
    rx: /(?:^|\s)-C(?:\s|$)/,
    reason: "git_directory_override_requires_approval",
  },
];

/**
 * Strictly limited to pure read-only workspace inspection commands and standalone
 * `--version` probes. All interpreters, script/package runners, test runners,
 * linters, and arbitrary command launchers MUST require human permission approval
 * (D6: agents can never self-approve commands).
 */
const SAFE_COMMAND_PREFIXES: RegExp[] = [
  /^git\s+(?:status|diff|log|branch|rev-parse|show|ls-files|merge-base)(?:\s|$)/i,
  /^(?:pwd|ls|dir|which|where)(?:\s|$)/i,
  /^(?:bun|node|npm|pnpm|yarn|python3?|git|tsc|biome|rustc|cargo|go)\s+(?:--version|-v|-V)\s*$/i,
];

/**
 * Classifies a shell command before execution.
 * Destructive, network-mutating, privileged, chained-unsafe, or non-allowlisted
 * commands are NEVER self-approved and must trigger a human-approval escalation.
 */
export function classifyShellCommandRisk(command: string): ShellRiskClassification {
  const trimmed = command.trim();
  if (!trimmed) {
    return { allowed: false, risk: "unlisted", reason: "empty_command" };
  }

  for (const rule of DESTRUCTIVE_SHELL_PATTERNS) {
    if (rule.rx.test(trimmed)) {
      return { allowed: false, risk: "destructive", reason: rule.reason };
    }
  }
  for (const rule of PRIVILEGED_OR_SENSITIVE_PATTERNS) {
    if (rule.rx.test(trimmed)) {
      return { allowed: false, risk: "privileged", reason: rule.reason };
    }
  }
  for (const rule of NETWORK_SHELL_PATTERNS) {
    if (rule.rx.test(trimmed)) {
      return { allowed: false, risk: "network", reason: rule.reason };
    }
  }

  // Disallow command substitution, subshells, redirections, or pipes/chaining to arbitrary shells
  if (/[\r\n`]|\$\(|>>?|\||&&|\|\||;/.test(trimmed)) {
    return { allowed: false, risk: "unlisted", reason: "shell_metacharacters_require_approval" };
  }

  for (const rule of EXECUTION_OR_MUTATION_FLAG_PATTERNS) {
    if (rule.rx.test(trimmed)) {
      return { allowed: false, risk: "unlisted", reason: rule.reason };
    }
  }

  if (SAFE_COMMAND_PREFIXES.some((rx) => rx.test(trimmed))) {
    return { allowed: true, risk: "safe", reason: "safe_allowlisted_command" };
  }

  return { allowed: false, risk: "unlisted", reason: `command_outside_safe_allowlist:${trimmed.slice(0, 60)}` };
}

function resolveAuthorizedRoot(
  db: StateDatabase,
  opts: {
    actorAgent?: AgentRecord | null;
    defaultProject?: ProjectRecord | null;
    defaultRootPath?: string | null;
    args: Record<string, unknown>;
  },
): { rootDir: string; project: ProjectRecord | null } {
  const requestedProjectId = typeof opts.args.projectId === "string" ? opts.args.projectId.trim() : "";
  const requestedAgentId = typeof opts.args.agentId === "string" ? opts.args.agentId.trim() : "";

  let project: ProjectRecord | null = opts.defaultProject ?? null;
  if (requestedProjectId) {
    const found = db.getProject(requestedProjectId);
    if (!found) throw new Error(`Project not found: ${requestedProjectId}`);
    if (opts.actorAgent && opts.actorAgent.scope !== "global" && opts.actorAgent.projectId !== found.id) {
      throw new Error("agent_project_mismatch");
    }
    project = found;
  } else if (!project && opts.actorAgent?.projectId) {
    project = db.getProject(opts.actorAgent.projectId);
  } else if (!project && opts.actorAgent?.scope === "global") {
    const all = db.listProjects();
    if (all.length === 1 && all[0]) {
      project = all[0];
    }
  }

  if (requestedAgentId) {
    const targetAgent = db.getAgent(requestedAgentId);
    if (!targetAgent) throw new Error(`Agent not found: ${requestedAgentId}`);
    if (project && targetAgent.projectId && targetAgent.projectId !== project.id) {
      throw new Error("agent_project_mismatch");
    }
    if (targetAgent.worktreePath && existsSync(targetAgent.worktreePath)) {
      return {
        rootDir: resolve(targetAgent.worktreePath),
        project: project ?? (targetAgent.projectId ? db.getProject(targetAgent.projectId) : null),
      };
    }
  }

  if (opts.defaultRootPath && existsSync(opts.defaultRootPath)) {
    return { rootDir: resolve(opts.defaultRootPath), project };
  }
  if (
    opts.actorAgent &&
    opts.actorAgent.scope !== "global" &&
    opts.actorAgent.worktreePath &&
    existsSync(opts.actorAgent.worktreePath)
  ) {
    return { rootDir: resolve(opts.actorAgent.worktreePath), project };
  }
  if (project && existsSync(project.repoPath)) {
    return { rootDir: resolve(project.repoPath), project };
  }

  throw new Error("projectId_required");
}

function assertSafeEditablePath(rootDir: string, relPath: string): { absPath: string; posixRel: string } {
  const cleanRel = relPath.trim();
  if (
    !cleanRel ||
    isAbsolute(cleanRel) ||
    cleanRel.startsWith("\\\\") ||
    cleanRel.startsWith("//") ||
    cleanRel.includes("\0")
  ) {
    throw new Error("path_traversal_blocked");
  }
  if (isSensitiveRepoRelPath(cleanRel)) {
    throw new Error("sensitive_path_blocked");
  }
  const check = isPathStrictlyWithinRoot(rootDir, cleanRel);
  if (!check.ok) {
    throw new Error("path_traversal_blocked");
  }
  const canonicalRoot = existsSync(rootDir) ? realpathSync(rootDir) : resolve(rootDir);
  const absPath = check.absTarget;
  // Walk existing ancestor to prevent writing through a symlink pointing outside rootDir
  let cursor = absPath;
  while (!existsSync(cursor)) {
    const parent = dirname(cursor);
    if (parent === cursor) break;
    cursor = parent;
  }
  if (existsSync(cursor)) {
    const realCursor = realpathSync(cursor);
    const relFromRoot = relative(canonicalRoot, realCursor);
    if (relFromRoot.startsWith("..") || isAbsolute(relFromRoot)) {
      throw new Error("path_traversal_blocked");
    }
  }
  const posixRel = relative(resolve(rootDir), absPath).replace(/\\/g, "/");
  if (!posixRel || posixRel.startsWith("..") || isSensitiveRepoRelPath(posixRel)) {
    throw new Error("sensitive_path_blocked");
  }
  return { absPath, posixRel };
}

function buildMinimalShellEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const key of SAFE_SHELL_ENV_KEYS) {
    const val = process.env[key];
    if (val !== undefined) env[key] = val;
  }
  return env;
}

export interface CodingToolExecutionContext {
  db: StateDatabase;
  scrubber: SecretScrubber;
  escalationService?: EscalationService;
  actorAgent?: AgentRecord | null;
  defaultProject?: ProjectRecord | null;
  defaultRootPath?: string | null;
  readonlyOnly?: boolean;
}

export async function executeCodingTool(
  ctx: CodingToolExecutionContext,
  toolName: string,
  args: Record<string, unknown>,
): Promise<{ handled: boolean; result?: unknown }> {
  if (!CODING_TOOL_NAMES.has(toolName) && toolName !== "bf_repo_tree") {
    return { handled: false };
  }
  if (ctx.readonlyOnly && MUTATING_CODING_TOOL_NAMES.has(toolName)) {
    return { handled: true, result: { ok: false, error: `tool_forbidden_readonly:${toolName}` } };
  }

  const { rootDir, project } = resolveAuthorizedRoot(ctx.db, {
    actorAgent: ctx.actorAgent,
    defaultProject: ctx.defaultProject,
    defaultRootPath: ctx.defaultRootPath,
    args,
  });

  switch (toolName) {
    case "bf_repo_tree": {
      const rawDepth = typeof args.maxDepth === "number" ? args.maxDepth : 4;
      const tree = listRepoTreeSafe(rootDir, rawDepth, 400);
      return {
        handled: true,
        result: {
          root: ctx.scrubber.scrub(tree.root),
          entries: tree.entries.map((e) => ({ ...e, path: ctx.scrubber.scrub(e.path) })),
          truncated: tree.truncated,
        },
      };
    }

    case "bf_file_read": {
      const relPath = typeof args.path === "string" ? args.path.trim() : "";
      if (!relPath) throw new Error("path_required");
      const read = readSafeRepoFile(rootDir, relPath, (s) => ctx.scrubber.scrub(s));
      const lines = read.content.split(/\r?\n/);
      const totalLines = lines.length;
      const startLine =
        typeof args.startLine === "number" && Number.isFinite(args.startLine)
          ? Math.max(1, Math.trunc(args.startLine))
          : 1;
      const endLine =
        typeof args.endLine === "number" && Number.isFinite(args.endLine)
          ? Math.min(totalLines, Math.max(startLine, Math.trunc(args.endLine)))
          : totalLines;
      const content = ctx.scrubber.scrub(lines.slice(startLine - 1, endLine).join("\n")).slice(0, 24_000);
      return {
        handled: true,
        result: {
          ok: true,
          path: read.relativePath,
          startLine,
          endLine,
          totalLines,
          sizeBytes: read.sizeBytes,
          content,
        },
      };
    }

    case "bf_file_write": {
      const relPath = typeof args.path === "string" ? args.path.trim() : "";
      if (!relPath) throw new Error("path_required");
      if (typeof args.content !== "string") throw new Error("content_required");
      const { absPath, posixRel } = assertSafeEditablePath(rootDir, relPath);
      const sizeBytes = Buffer.byteLength(args.content, "utf8");
      if (sizeBytes > MAX_CODE_FILE_BYTES) {
        throw new Error("file_too_large");
      }
      mkdirSync(dirname(absPath), { recursive: true });
      writeFileSync(absPath, args.content, "utf8");
      return {
        handled: true,
        result: { ok: true, path: posixRel, sizeBytes, root: ctx.scrubber.scrub(rootDir) },
      };
    }

    case "bf_file_edit": {
      const relPath = typeof args.path === "string" ? args.path.trim() : "";
      if (!relPath) throw new Error("path_required");
      if (typeof args.oldText !== "string" || args.oldText.length === 0) throw new Error("oldText_required");
      if (typeof args.newText !== "string") throw new Error("newText_required");
      const replaceAll = Boolean(args.replaceAll);
      const { absPath, posixRel } = assertSafeEditablePath(rootDir, relPath);
      if (!existsSync(absPath) || !statSync(absPath).isFile()) {
        throw new Error("file_not_found");
      }
      const existing = readFileSync(absPath, "utf8");
      const occurrences = existing.split(args.oldText).length - 1;
      if (occurrences === 0) {
        return { handled: true, result: { ok: false, error: "target_not_found", path: posixRel } };
      }
      if (occurrences > 1 && !replaceAll) {
        return {
          handled: true,
          result: { ok: false, error: "target_ambiguous", occurrences, path: posixRel },
        };
      }
      const next = replaceAll
        ? existing.split(args.oldText).join(args.newText)
        : existing.replace(args.oldText, args.newText);
      const sizeBytes = Buffer.byteLength(next, "utf8");
      if (sizeBytes > MAX_CODE_FILE_BYTES) {
        throw new Error("file_too_large");
      }
      writeFileSync(absPath, next, "utf8");
      return {
        handled: true,
        result: {
          ok: true,
          path: posixRel,
          replacements: replaceAll ? occurrences : 1,
          sizeBytes,
        },
      };
    }

    case "bf_file_search": {
      const query = typeof args.query === "string" ? args.query : "";
      if (!query) throw new Error("query_required");
      const isRegex = Boolean(args.isRegex);
      const maxResults =
        typeof args.maxResults === "number" && Number.isFinite(args.maxResults)
          ? Math.max(1, Math.min(200, Math.trunc(args.maxResults)))
          : 50;
      const pathPrefix =
        typeof args.pathPrefix === "string" && args.pathPrefix.trim()
          ? args.pathPrefix.trim().replace(/\\/g, "/").replace(/^\/+/, "")
          : "";

      let matcher: RegExp | null = null;
      if (isRegex) {
        matcher = new RegExp(query, "i");
      }
      const needleLower = query.toLowerCase();
      const matches: Array<{ path: string; line: number; text: string }> = [];
      let truncated = false;

      const walk = (dir: string): void => {
        if (truncated) return;
        let dirents;
        try {
          dirents = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
        } catch {
          return;
        }
        for (const d of dirents) {
          if (truncated) return;
          if (d.isDirectory() && SKIP_SEARCH_DIRS.has(d.name)) continue;
          const abs = join(dir, d.name);
          const rel = relative(rootDir, abs).replace(/\\/g, "/");
          if (!rel || isSensitiveRepoRelPath(rel)) continue;
          try {
            if (lstatSync(abs).isSymbolicLink()) continue;
          } catch {
            continue;
          }
          if (d.isDirectory()) {
            walk(abs);
            continue;
          }
          if (!d.isFile()) continue;
          if (pathPrefix && !rel.startsWith(pathPrefix)) continue;
          let st;
          try {
            st = statSync(abs);
          } catch {
            continue;
          }
          if (st.size > MAX_SEARCH_FILE_BYTES) continue;
          let buf: Buffer;
          try {
            buf = readFileSync(abs);
          } catch {
            continue;
          }
          if (buf.subarray(0, 4096).includes(0)) continue;
          const lines = buf.toString("utf8").split(/\r?\n/);
          for (let idx = 0; idx < lines.length; idx += 1) {
            const lineText = lines[idx] ?? "";
            const hit = matcher ? matcher.test(lineText) : lineText.toLowerCase().includes(needleLower);
            if (hit) {
              matches.push({
                path: rel,
                line: idx + 1,
                text: ctx.scrubber.scrub(lineText.trim().slice(0, 240)),
              });
              if (matches.length >= maxResults) {
                truncated = true;
                return;
              }
            }
          }
        }
      };

      walk(rootDir);
      return {
        handled: true,
        result: { ok: true, query, matches, truncated },
      };
    }

    case "bf_git_status": {
      const statusRes = await runGitRaw(["--no-optional-locks", "status", "--porcelain", "-b"], rootDir, {
        allowFail: true,
      });
      if (statusRes.code !== 0) {
        return {
          handled: true,
          result: { ok: false, error: ctx.scrubber.scrub(statusRes.stderr || "git_status_failed") },
        };
      }
      const lines = statusRes.stdout.split(/\r?\n/).filter(Boolean);
      const branchLine = lines[0]?.startsWith("## ") ? lines[0].slice(3).trim() : "";
      const entries = lines
        .slice(branchLine ? 1 : 0)
        .filter((l) => l.length >= 4)
        .map((l) => ({ status: l.slice(0, 2).trim(), path: l.slice(3).trim().replace(/\\/g, "/") }))
        .filter((e) => !isSensitiveRepoRelPath(e.path));
      return {
        handled: true,
        result: {
          ok: true,
          branch: branchLine,
          clean: entries.length === 0,
          entries,
        },
      };
    }

    case "bf_git_diff": {
      const staged = Boolean(args.staged);
      const targetPath = typeof args.path === "string" && args.path.trim() ? args.path.trim() : undefined;
      if (targetPath && isSensitiveRepoRelPath(targetPath)) {
        throw new Error("sensitive_path_blocked");
      }
      if (staged || targetPath) {
        const gitArgs = [
          "--no-optional-locks",
          "diff",
          ...(staged ? ["--cached"] : []),
          ...(targetPath ? ["--", targetPath] : []),
        ];
        const res = await runGitRaw(gitArgs, rootDir, { allowFail: true });
        return {
          handled: true,
          result: {
            ok: res.code === 0,
            staged,
            path: targetPath ?? null,
            diff: ctx.scrubber.scrub(res.stdout).slice(0, MAX_SHELL_OUTPUT_CHARS),
          },
        };
      }
      const diff = await computeWorkspaceGitDiff(rootDir, (t) => ctx.scrubber.scrub(t));
      return { handled: true, result: { ok: true, ...diff } };
    }

    case "bf_git_commit": {
      const message = typeof args.message === "string" ? ctx.scrubber.scrub(args.message.trim()) : "";
      if (!message) throw new Error("commit_message_required");
      const env = gitCommitEnv();
      const rawPaths = Array.isArray(args.paths) ? args.paths.map((p) => String(p).trim()).filter(Boolean) : [];
      if (rawPaths.length > 0) {
        for (const p of rawPaths) {
          assertSafeEditablePath(rootDir, p);
        }
        await runGit(["add", "--", ...rawPaths], rootDir, { env });
      } else {
        await runGit(["add", "-A"], rootDir, { env });
      }
      await unstageSensitivePaths(rootDir, env);
      const hasStaged = await runGit(["diff", "--cached", "--quiet"], rootDir, { env, allowFail: true });
      if (hasStaged.code === 0) {
        return { handled: true, result: { ok: false, error: "nothing_to_commit" } };
      }
      await runGit(["-c", "commit.gpgsign=false", "commit", "-m", message], rootDir, { env });
      const sha = (await runGit(["rev-parse", "HEAD"], rootDir)).stdout.trim();
      return { handled: true, result: { ok: true, commitSha: sha, message } };
    }

    case "bf_shell_exec": {
      const command = typeof args.command === "string" ? args.command.trim() : "";
      if (!command) throw new Error("command_required");
      const classification = classifyShellCommandRisk(command);
      if (!classification.allowed) {
        const cleanCmd = ctx.scrubber.scrub(command);
        let escalationId: string | null = null;
        if (ctx.escalationService) {
          const esc = ctx.escalationService.createEscalation({
            kind: "permission",
            projectId: project?.id ?? ctx.actorAgent?.projectId ?? null,
            agentId: ctx.actorAgent?.id ?? null,
            sessionId: ctx.actorAgent?.activeSessionId ?? null,
            engagementId: ctx.actorAgent?.engagementId ?? null,
            recommendedOption: "deny",
            riskTier: classification.risk === "destructive" || classification.risk === "privileged" ? "high" : "medium",
            title: `Shell command approval required: ${cleanCmd.slice(0, 72)}`,
            summary: `Blocked ${classification.risk} command (${classification.reason}): ${cleanCmd.slice(0, 180)}`,
            report: ctx.escalationService.buildDecisionReport({
              evidence: [
                `Agent '${ctx.actorAgent?.name ?? "Main Agent"}' requested shell command: ${cleanCmd}`,
                `Working directory: ${ctx.scrubber.scrub(rootDir)}`,
                `Policy classification: ${classification.risk} (${classification.reason})`,
              ],
              options: [
                {
                  id: "deny",
                  label: "Deny command",
                  summary: "Keep command blocked and instruct agent to use a safe alternative.",
                  riskTier: "low",
                  pros: ["Prevents unintended destructive or out-of-policy changes"],
                  cons: ["Agent must propose a safer alternative"],
                  reversibility: "reversible",
                },
                {
                  id: "allow_once",
                  label: "Approve once",
                  summary: "Human operator explicitly approves running this risky command once.",
                  riskTier: "high",
                  pros: ["Unblocks the requested command immediately"],
                  cons: ["May mutate or delete files or external state"],
                  reversibility: "irreversible",
                },
              ],
              steelman: {
                deny: "Enforces human-in-the-loop approval for destructive or unlisted commands.",
                allow_once: "Permits the command once if the operator explicitly intends the side effect.",
              },
              assumptions: [
                {
                  id: "no_self_approval",
                  statement: "Agents cannot self-approve destructive, privileged, or unlisted shell commands.",
                  confidence: "high",
                  verified: true,
                },
              ],
              recommendation: {
                optionId: "deny",
                rationale: `Blocked by shell safety policy (${classification.reason}); agents cannot self-approve risky commands.`,
                confidence: 0.95,
              },
            }),
          });
          escalationId = esc.id;
        }
        return {
          handled: true,
          result: {
            ok: false,
            blocked: true,
            requiresApproval: true,
            escalationId,
            risk: classification.risk,
            reason: classification.reason,
          },
        };
      }

      const timeoutMs =
        typeof args.timeoutMs === "number" && Number.isFinite(args.timeoutMs)
          ? Math.max(1_000, Math.min(MAX_SHELL_TIMEOUT_MS, Math.trunc(args.timeoutMs)))
          : DEFAULT_SHELL_TIMEOUT_MS;

      const shellCmd = process.platform === "win32" ? ["cmd.exe", "/d", "/s", "/c", command] : ["sh", "-c", command];

      const proc = Bun.spawn(shellCmd, {
        cwd: rootDir,
        env: buildMinimalShellEnv(),
        stdout: "pipe",
        stderr: "pipe",
      });

      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        try {
          proc.kill();
        } catch {
          // ignore
        }
      }, timeoutMs);

      try {
        const [stdoutRaw, stderrRaw, exitCode] = await Promise.all([
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
          proc.exited,
        ]);
        const stdout = ctx.scrubber.scrub(stdoutRaw).slice(0, MAX_SHELL_OUTPUT_CHARS);
        const stderr = ctx.scrubber.scrub(stderrRaw).slice(0, MAX_SHELL_OUTPUT_CHARS);
        return {
          handled: true,
          result: {
            ok: !timedOut && exitCode === 0,
            exitCode,
            timedOut,
            cwd: ctx.scrubber.scrub(rootDir),
            stdout,
            stderr,
          },
        };
      } finally {
        clearTimeout(timer);
      }
    }

    default:
      return { handled: false };
  }
}

export interface PeerBotToolContext {
  db: StateDatabase;
  scrubber: SecretScrubber;
  escalationService?: EscalationService;
  agent: AgentRecord;
  project: ProjectRecord;
  worktreeRoot: string;
  readonlyOnly?: boolean;
  allowedTools?: string[] | null;
  executeMcpFallback: (toolName: string, args: Record<string, unknown>) => Promise<unknown>;
}

/**
 * Provides full coding & team-collaboration tools to peer, sidekick, and verifier
 * bots running on `native_http`, with universal `allowed_tools_json` enforcement.
 */
export function getPeerBotTools(ctx: PeerBotToolContext): {
  tools: ToolDefinition[];
  onToolCall: ToolCallExecutor;
} {
  const baseTools: ToolDefinition[] = [...CODING_TOOL_DEFS, ...PEER_COLLAB_TOOL_DEFS];
  const roleScoped = ctx.readonlyOnly ? baseTools.filter((t) => READONLY_PEER_TOOL_NAMES.has(t.name)) : baseTools;
  const tools = filterToolsByAllowlist(roleScoped, ctx.allowedTools);

  const baseExecutor: ToolCallExecutor = async ({ name, args }) => {
    const codingRes = await executeCodingTool(
      {
        db: ctx.db,
        scrubber: ctx.scrubber,
        escalationService: ctx.escalationService,
        actorAgent: ctx.agent,
        defaultProject: ctx.project,
        defaultRootPath: ctx.worktreeRoot,
        readonlyOnly: ctx.readonlyOnly,
      },
      name,
      args,
    );
    if (codingRes.handled) {
      return codingRes.result;
    }
    return await ctx.executeMcpFallback(name, args);
  };

  return {
    tools,
    onToolCall: wrapExecutorWithAllowlist(baseExecutor, ctx.allowedTools),
  };
}
