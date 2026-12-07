import { existsSync, lstatSync, readdirSync, statSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import {
  AgentScopeSchema,
  AutonomyLevelSchema,
  isAgentWritableTaskStatus,
  MemoryKindSchema,
  MemoryL1TargetSchema,
  newId,
  ReasoningEffortSchema,
  RpcCommandSchema,
  TaskStatusSchema,
  VerifyCheckSchema,
  type AgentRecord,
  type MemoryKind,
  type ProjectRecord,
  type QuietStatusProjection,
  type RpcCommand,
  type SubscriptionTopic,
  type TaskRecord,
  type TimelineItem,
  type VerifyCheck,
} from "@bot-factory/shared";
import type { SecretScrubber } from "../config";
import type { CommandCore } from "../core/commandCore";
import type { StateDatabase } from "../db/database";
import { computeWorkspaceGitDiff, readSafeRepoFile } from "../git/worktrees";
import type { LocalSuperHermesMemory } from "../memory/memoryEngine";
import { isPathStrictlyWithinRoot } from "../runtimes/nativeHttpRuntime";
import type { ToolCallExecutor, ToolDefinition } from "../runtimes/types";
import type { AutonomyLoop } from "./autonomyLoop";

const SAFE_TREE_SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  ".next",
  "worktrees",
  ".bun",
  ".ssh",
  ".aws",
]);

function isSensitiveRepoBasename(name: string): boolean {
  const lower = name.toLowerCase().trim();
  return (
    lower === ".daemon-token" ||
    lower === ".ssh" ||
    lower === ".aws" ||
    lower === ".npmrc" ||
    lower === "config.json" ||
    lower === "secrets.env" ||
    lower === ".env" ||
    lower.startsWith(".env.") ||
    lower.endsWith(".pem") ||
    lower.startsWith(".pem") ||
    lower.endsWith(".key") ||
    lower.startsWith(".key") ||
    lower.endsWith(".db") ||
    lower.endsWith(".db-wal") ||
    lower.endsWith(".db-shm") ||
    lower.endsWith(".sqlite") ||
    lower === "id_rsa" ||
    lower.startsWith("id_rsa.") ||
    lower === "id_ed25519" ||
    lower.startsWith("id_ed25519.")
  );
}

export function isSensitiveRepoRelPath(relPath: string): boolean {
  return relPath
    .split(/[\\/]+/)
    .filter(Boolean)
    .some((segment) => {
      const lower = segment.toLowerCase().trim();
      return (
        lower === ".git" ||
        lower === "node_modules" ||
        lower === ".ssh" ||
        lower === ".aws" ||
        isSensitiveRepoBasename(segment)
      );
    });
}

export interface RepoTreeEntry {
  path: string;
  type: "dir" | "file";
  sizeBytes?: number;
}

export function listRepoTreeSafe(
  repoRoot: string,
  maxDepth = 4,
  maxEntries = 400,
): { root: string; entries: RepoTreeEntry[]; truncated: boolean } {
  const boundedDepth = Number.isFinite(maxDepth) ? Math.max(1, Math.min(10, Math.trunc(maxDepth))) : 4;
  const boundedLimit = Number.isFinite(maxEntries) ? Math.max(1, Math.min(1000, Math.trunc(maxEntries))) : 400;
  const entries: RepoTreeEntry[] = [];
  let truncated = false;

  if (!repoRoot || !existsSync(repoRoot)) {
    return { root: repoRoot, entries, truncated };
  }
  const absRoot = resolve(repoRoot);

  const walk = (dir: string, depth: number): void => {
    if (truncated || depth > boundedDepth) return;
    let dirents;
    try {
      dirents = readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    } catch {
      return;
    }

    for (const d of dirents) {
      if (entries.length >= boundedLimit) {
        truncated = true;
        return;
      }
      if (d.isDirectory()) {
        if (SAFE_TREE_SKIP_DIRS.has(d.name.toLowerCase()) || isSensitiveRepoBasename(d.name)) continue;
      } else if (d.name.toLowerCase() === ".git" || isSensitiveRepoBasename(d.name)) {
        continue;
      }

      const full = join(dir, d.name);
      const relPosix = relative(absRoot, full).split(sep).join("/");
      if (!relPosix || isSensitiveRepoRelPath(relPosix)) continue;
      if (!isPathStrictlyWithinRoot(absRoot, relPosix).ok) continue;

      try {
        const lst = lstatSync(full);
        if (lst.isSymbolicLink()) continue;
        if (lst.isDirectory()) {
          entries.push({ path: relPosix, type: "dir" });
          if (depth < boundedDepth) {
            walk(full, depth + 1);
          }
        } else if (lst.isFile()) {
          entries.push({ path: relPosix, type: "file", sizeBytes: statSync(full).size });
        }
      } catch {
        // Skip unreadable entry
      }
    }
  };

  walk(absRoot, 1);
  return { root: absRoot, entries, truncated };
}

export interface MainManagerToolContext {
  db: StateDatabase;
  core: CommandCore;
  memory: LocalSuperHermesMemory;
  scrubber: SecretScrubber;
  autonomyLoop: AutonomyLoop;
  metaAgentId: string;
  executeCommand: (cmd: RpcCommand) => unknown;
  getQuietStatusProjection: () => QuietStatusProjection;
  getProjectBoardSnapshot: (projectId: string) => unknown;
  getConfigSnapshot: () => unknown;
}

export interface TeamLeadToolContext {
  db: StateDatabase;
  core: CommandCore;
  memory: LocalSuperHermesMemory;
  scrubber: SecretScrubber;
  autonomyLoop: AutonomyLoop;
  pmAgent: AgentRecord;
  project: ProjectRecord;
  metaAgentId: string;
  executeCommand: (cmd: RpcCommand) => unknown;
  getQuietStatusProjection: () => QuietStatusProjection;
  getProjectBoardSnapshot: (projectId: string) => unknown;
}

export const MAIN_MANAGER_TOOL_DEFS: ToolDefinition[] = [
  {
    name: "bf_projects_list",
    description: "List all managed Bot-Factory projects with status, paths, and verification checks.",
    parametersJsonSchema: { type: "object", properties: {} },
  },
  {
    name: "bf_project_create",
    description: "Provision a new Bot-Factory project workspace, git repository, and Engineering Team Lead.",
    parametersJsonSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Project display name." },
        slug: { type: "string", description: "Optional short slug." },
        externalRepoPath: { type: "string", description: "Optional existing local Git repo path to manage." },
        seedDemoArtifacts: { type: "boolean", description: "Whether to seed starter preview artifacts (default true)." },
        verifyChecks: {
          type: "array",
          description: "Optional project verification shell commands.",
          items: {
            type: "object",
            properties: {
              name: { type: "string" },
              cmd: { type: "string" },
              timeoutMs: { type: "number" },
            },
            required: ["name", "cmd"],
          },
        },
      },
      required: ["name"],
    },
  },
  {
    name: "bf_team_delegate",
    description: "Delegate a high-level engineering goal to a project's Engineering Team Lead with autonomous tracking.",
    parametersJsonSchema: {
      type: "object",
      properties: {
        projectId: { type: "string", description: "Project ID or slug." },
        goal: { type: "string", description: "Clear goal description and acceptance criteria." },
        autonomyLevel: { type: "string", enum: ["spec", "low", "medium", "high"] },
        reasoningEffort: { type: "string", enum: ["low", "medium", "high", "max"] },
        verifyChecks: {
          type: "array",
          description: "Optional updated verify commands for this project.",
          items: {
            type: "object",
            properties: {
              name: { type: "string" },
              cmd: { type: "string" },
              timeoutMs: { type: "number" },
            },
            required: ["name", "cmd"],
          },
        },
      },
      required: ["projectId", "goal"],
    },
  },
  {
    name: "bf_team_status",
    description: "Get live status of Team Lead, peer bots, subagents, tasks/DAG, goals, verifications, debates, and inbox notices.",
    parametersJsonSchema: {
      type: "object",
      properties: {
        projectId: { type: "string", description: "Optional project ID or slug filter." },
      },
    },
  },
  {
    name: "bf_idea_brainstorm",
    description:
      "Convene 3 prompt-adapted specialist bots to brainstorm an idea, synthesize 3 trade-off options, and save a structured Plan.md draft.",
    parametersJsonSchema: {
      type: "object",
      properties: {
        prompt: { type: "string", description: "Product or technical idea to brainstorm." },
        projectId: { type: "string", description: "Optional project ID or slug to save plans/idea-<slug>.md." },
      },
      required: ["prompt"],
    },
  },
  {
    name: "bf_config_get",
    description:
      "Read scrubbed Bot-Factory runtime configuration (providers, models, routing defaults, hub host/port, memory and autonomy guardrails).",
    parametersJsonSchema: { type: "object", properties: {} },
  },
  {
    name: "bf_config_update",
    description:
      "Hot-reload hub configuration (memory, guardrails, routing defaults) and/or set a per-project routing override. Operator-only keys (providers, hub, routing.defaultsByIntent) are rejected.",
    parametersJsonSchema: {
      type: "object",
      properties: {
        patch: {
          type: "object",
          description: "Optional partial HubConfig JSON patch object to merge and hot-reload.",
        },
        projectRoutingOverride: {
          type: "object",
          description: "Optional per-project intent routing override.",
          properties: {
            projectId: { type: "string", description: "Project ID or slug." },
            intent: { type: "string", description: "Routing intent name (e.g. coding_parallel, project_manager)." },
            provider: { type: "string", description: "Configured provider ID." },
            model: { type: "string", description: "Configured model key or ID." },
          },
          required: ["projectId", "intent", "provider", "model"],
        },
      },
    },
  },
  {
    name: "bf_choice_card_present",
    description:
      "Present a visual & interactive multiple-choice decision card in Main Chat (text, image, or sandboxed HTML/CSS/JS widgets). User selection locks a DEC-NNN entry into .botfactory/decisions.json and Plan.md.",
    parametersJsonSchema: {
      type: "object",
      properties: {
        projectId: { type: "string", description: "Optional project ID or slug to bind the decision ledger." },
        title: { type: "string", description: "Card title." },
        prompt: { type: "string", description: "Question or guidance shown to the user." },
        category: { type: "string", description: "Category such as design, architecture, ux, or security." },
        multiSelect: { type: "boolean", description: "Allow selecting multiple options." },
        options: {
          type: "array",
          description: "2 to 6 selectable options.",
          items: {
            type: "object",
            properties: {
              id: { type: "string" },
              label: { type: "string" },
              description: { type: "string" },
              kind: { type: "string", enum: ["text", "image", "widget"] },
              imageDataUrl: { type: "string" },
              widgetHtml: { type: "string" },
              tokens: { type: "object" },
              codeSnippet: { type: "string" },
            },
            required: ["id", "label"],
          },
        },
      },
      required: ["title", "prompt", "options"],
    },
  },
  {
    name: "bf_design_sprint_start",
    description:
      "Start a 5-round Guided Design System Sprint (Layout, Typography, Surfaces/Borders, Buttons/Inputs, Data/Cards) that compiles winning tokens into .botfactory/design-tokens.css, design-tokens.json, decisions.json, and Plan.md.",
    parametersJsonSchema: {
      type: "object",
      properties: {
        projectId: { type: "string", description: "Optional project ID or slug." },
        title: { type: "string", description: "Optional sprint prefix title." },
      },
    },
  },
  {
    name: "bf_bot_spawn",
    description: "Spawn a new project, peer, sidekick, or verifier bot inside a project.",
    parametersJsonSchema: {
      type: "object",
      properties: {
        projectId: { type: "string", description: "Project ID or slug." },
        name: { type: "string", description: "Bot display name." },
        scope: {
          type: "string",
          enum: ["project", "peer", "sidekick", "verifier"],
          description: "Agent scope (default 'peer').",
        },
        provider: { type: "string", description: "Optional provider ID." },
        model: { type: "string", description: "Optional model key or ID." },
        autonomyLevel: { type: "string", enum: ["spec", "low", "medium", "high"] },
        reasoningEffort: { type: "string", enum: ["low", "medium", "high", "max"] },
        taskId: { type: "string", description: "Optional initial task ID hint for worktree naming." },
        parentAgentId: { type: "string", description: "Optional parent bot ID or name (for sidekicks)." },
      },
      required: ["projectId", "name"],
    },
  },
  {
    name: "bf_bot_update_model",
    description:
      "Switch an existing bot (or the Meta-Orchestrator) to a configured provider and model. Subject to cost-safety user approval when guardrails.requireApprovalForModelSwap is enabled.",
    parametersJsonSchema: {
      type: "object",
      properties: {
        agentId: { type: "string", description: "Target agent ID or name." },
        projectId: { type: "string", description: "Optional project ID or slug when identifying a bot by name." },
        provider: { type: "string", description: "Configured provider ID." },
        model: { type: "string", description: "Configured model key or ID." },
        reason: { type: "string", description: "Justification for swapping the model/tier." },
      },
      required: ["agentId", "provider", "model"],
    },
  },
  {
    name: "bf_bot_fire",
    description:
      "Request firing/stopping an existing bot. Subject to cost-safety user approval when guardrails.requireApprovalForBotFire is enabled.",
    parametersJsonSchema: {
      type: "object",
      properties: {
        agentId: { type: "string", description: "Target agent ID or name." },
        projectId: { type: "string", description: "Optional project ID or slug when identifying a bot by name." },
        reason: { type: "string", description: "Justification for retiring/stopping this bot." },
      },
      required: ["agentId"],
    },
  },
  {
    name: "bf_bot_message",
    description: "Send a direct orchestrator message into a target project bot's timeline and trigger its turn.",
    parametersJsonSchema: {
      type: "object",
      properties: {
        projectId: { type: "string", description: "Project ID or slug." },
        agentId: { type: "string", description: "Target bot ID or name." },
        message: { type: "string", description: "Message content to deliver to the bot." },
      },
      required: ["projectId", "agentId", "message"],
    },
  },
  {
    name: "bf_task_list",
    description: "List all tasks in a project (by ID or slug) with assigned bot names and DAG dependencies.",
    parametersJsonSchema: {
      type: "object",
      properties: {
        projectId: { type: "string", description: "Project ID or slug." },
        status: {
          type: "string",
          enum: ["backlog", "ready", "claimed", "in_review", "verified", "merged", "blocked"],
          description: "Optional status filter.",
        },
      },
      required: ["projectId"],
    },
  },
  {
    name: "bf_task_create",
    description: "Create a task on a project's board with optional priority and DAG dependencies.",
    parametersJsonSchema: {
      type: "object",
      properties: {
        projectId: { type: "string", description: "Project ID or slug." },
        title: { type: "string", description: "Short task title." },
        specMd: { type: "string", description: "Detailed markdown specification." },
        priority: { type: "number", description: "Priority 1 (highest) to 5 (default 3)." },
        dependsOn: {
          type: "array",
          items: { type: "string" },
          description: "Optional existing task IDs that must verify/merge before dispatch.",
        },
      },
      required: ["projectId", "title"],
    },
  },
  {
    name: "bf_task_update",
    description: "Update a task's status, specification, priority, or assigned bot on the project board.",
    parametersJsonSchema: {
      type: "object",
      properties: {
        taskId: { type: "string", description: "Target task ID." },
        projectId: { type: "string", description: "Optional project ID or slug guard." },
        status: {
          type: "string",
          enum: ["backlog", "ready", "claimed", "in_review", "blocked"],
          description:
            "Agent-writable status. `verified`/`merged` are gate outcomes set by the independent verifier and the merge handler, and are rejected here.",
        },
        specMd: { type: "string" },
        priority: { type: "number" },
        assignedAgentId: {
          type: ["string", "null"],
          description: "Optional bot ID/name to assign, or null/empty to unassign.",
        },
      },
      required: ["taskId"],
    },
  },
  {
    name: "bf_task_dispatch",
    description: "Dispatch a ready task (with met dependencies) to an idle or auto-spawned bot.",
    parametersJsonSchema: {
      type: "object",
      properties: {
        projectId: { type: "string", description: "Project ID or slug." },
        taskId: { type: "string", description: "Task ID to dispatch." },
        agentId: { type: "string", description: "Optional target bot ID or name." },
        autonomous: { type: "boolean", description: "Whether to enroll task in autonomous verification/retry." },
      },
      required: ["projectId", "taskId"],
    },
  },
  {
    name: "bf_memory_search",
    description: "Search global or project hybrid memory (vector + FTS5 + graph).",
    parametersJsonSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search query text." },
        scope: { type: "string", description: "'global' (default), 'project', or 'project:<slug>'." },
        projectId: { type: "string", description: "Project ID/slug when scope is 'project'." },
        limit: { type: "number", description: "Max facts to return (default 8)." },
      },
      required: ["query"],
    },
  },
  {
    name: "bf_memory_remember",
    description: "Persist a durable fact, preference, decision, or episode into live memory.",
    parametersJsonSchema: {
      type: "object",
      properties: {
        factText: { type: "string", description: "Fact text to store." },
        kind: { type: "string", enum: ["fact", "preference", "decision", "episode"] },
        entity: { type: "string", description: "Optional entity tag (default 'general')." },
        isStatic: { type: "boolean", description: "Whether to include in Always-On static profile." },
        scope: { type: "string", description: "'global' (default), 'project', or 'project:<slug>'." },
        projectId: { type: "string", description: "Project ID/slug when scope is 'project'." },
      },
      required: ["factText", "kind"],
    },
  },
  {
    name: "bf_memory_update_l1",
    description: "Update an L1 curated memory markdown file ('user', 'global', or 'project').",
    parametersJsonSchema: {
      type: "object",
      properties: {
        target: { type: "string", enum: ["user", "global", "project"] },
        projectId: { type: "string", description: "Required when target is 'project'." },
        content: { type: "string", description: "Full replacement markdown within L1 char budget." },
      },
      required: ["target", "content"],
    },
  },
  {
    name: "bf_memory_forget",
    description: "Mark a memory fact as forgotten with an audit reason.",
    parametersJsonSchema: {
      type: "object",
      properties: {
        factId: { type: "string", description: "Memory fact ID." },
        reason: { type: "string", description: "Reason for forgetting." },
      },
      required: ["factId", "reason"],
    },
  },
  {
    name: "bf_decision_lock",
    description:
      "Lock a canonical user decision in the project Decision Ledger (.botfactory/decisions.json + Plan.md) with a stable DEC-NNN ID and provenance.",
    parametersJsonSchema: {
      type: "object",
      properties: {
        projectId: { type: "string", description: "Target project ID." },
        title: { type: "string", description: "Concise decision title." },
        summary: { type: "string", description: "Binding decision statement." },
        category: { type: "string", description: "Category (architecture, design, ux, api, data, security, general)." },
        tags: { type: "array", items: { type: "string" }, description: "Optional tags." },
        sourceKind: {
          type: "string",
          enum: ["chat", "idea", "choice_card", "variant_picker", "annotation", "manual"],
        },
        sourceMessageId: { type: "string" },
        sourceWidgetId: { type: "string" },
        sourceAnnotationId: { type: "string" },
        artifactSnippet: { type: "string", description: "Exact chosen tokens/code/spec snippet." },
        userComments: { type: "string", description: "User comments attached to the decision." },
      },
      required: ["projectId", "title", "summary"],
    },
  },
  {
    name: "bf_decision_supersede",
    description:
      "Supersede an existing locked DEC-NNN decision with a new locked DEC-MMM decision (updates .botfactory/decisions.json and Plan.md).",
    parametersJsonSchema: {
      type: "object",
      properties: {
        projectId: { type: "string", description: "Target project ID." },
        decisionId: { type: "string", description: "Existing decision ID (e.g. DEC-001)." },
        newTitle: { type: "string" },
        newSummary: { type: "string", description: "Replacement binding decision statement." },
        category: { type: "string" },
        tags: { type: "array", items: { type: "string" } },
        artifactSnippet: { type: "string" },
        userComments: { type: "string" },
      },
      required: ["projectId", "decisionId", "newSummary"],
    },
  },
  {
    name: "bf_approve_merge",
    description:
      "Record explicit PM merge approval for a verified task. Required when project merge authority mode is 'pm'.",
    parametersJsonSchema: {
      type: "object",
      properties: {
        projectId: { type: "string", description: "Project ID containing the task." },
        taskId: { type: "string", description: "ID of the task to approve for merge." },
        note: { type: "string", description: "Short rationale for approval." },
      },
      required: ["projectId", "taskId"],
    },
  },
  {
    name: "bf_decision_list",
    description: "List locked (and optionally superseded) canonical user decisions for a project.",
    parametersJsonSchema: {
      type: "object",
      properties: {
        projectId: { type: "string", description: "Target project ID." },
        includeSuperseded: { type: "boolean", description: "Include superseded decisions (default true)." },
      },
      required: ["projectId"],
    },
  },
];

export const TEAM_LEAD_TOOL_DEFS: ToolDefinition[] = [
  {
    name: "bf_approve_merge",
    description:
      "Record explicit PM merge approval for a verified task. Required when project merge authority mode is 'pm'.",
    parametersJsonSchema: {
      type: "object",
      properties: {
        taskId: { type: "string", description: "ID of the task to approve for merge." },
        note: { type: "string", description: "Short rationale for approval." },
      },
      required: ["taskId"],
    },
  },
  {
    name: "bf_decision_list",
    description: "Inspect all locked user decisions (binding canon from .botfactory/decisions.json & Plan.md) for this project.",
    parametersJsonSchema: {
      type: "object",
      properties: {
        includeSuperseded: { type: "boolean", description: "Include superseded decisions (default false)." },
      },
    },
  },
  {
    name: "bf_decision_conflict",
    description:
      "Raise a structured Conflict Card to the user when a task cannot cleanly satisfy a locked user decision (DEC-NNN) without an explicit trade-off or adjustment.",
    parametersJsonSchema: {
      type: "object",
      properties: {
        decisionId: { type: "string", description: "Locked decision ID (e.g. DEC-001)." },
        decisionTitle: { type: "string" },
        taskId: { type: "string" },
        reason: { type: "string" },
        proposedAlternative: { type: "string" },
        tradeOffSummary: { type: "string" },
      },
      required: ["decisionId", "reason", "proposedAlternative", "tradeOffSummary"],
    },
  },
  {
    name: "bf_repo_tree",
    description: "List the project repository file tree (strictly read-only, sensitive files redacted/excluded).",
    parametersJsonSchema: {
      type: "object",
      properties: {
        maxDepth: { type: "number", description: "Maximum directory depth (1-10, default 4)." },
      },
    },
  },
  {
    name: "bf_repo_read",
    description: "Read a file inside the project repository (strictly read-only with optional 1-based line range).",
    parametersJsonSchema: {
      type: "object",
      properties: {
        path: { type: "string", description: "Relative POSIX path inside the repository." },
        startLine: { type: "number", description: "Optional 1-indexed start line." },
        endLine: { type: "number", description: "Optional 1-indexed end line (inclusive)." },
      },
      required: ["path"],
    },
  },
  {
    name: "bf_repo_diff",
    description: "Inspect git diff for the project repository or a specific bot worktree.",
    parametersJsonSchema: {
      type: "object",
      properties: {
        agentId: { type: "string", description: "Optional peer bot ID to inspect its isolated worktree diff." },
      },
    },
  },
  {
    name: "bf_task_create_batch",
    description: "Create a DAG batch of tasks with mapped dependency keys in one atomic operation.",
    parametersJsonSchema: {
      type: "object",
      properties: {
        tasks: {
          type: "array",
          items: {
            type: "object",
            properties: {
              key: { type: "string", description: "Batch-local unique task key for dependency mapping." },
              title: { type: "string", description: "Short task title." },
              specMd: { type: "string", description: "Detailed markdown specification." },
              priority: { type: "number", description: "Priority 1 (highest) to 5 (default 3)." },
              dependsOnKeys: {
                type: "array",
                items: { type: "string" },
                description: "Keys from this batch (or existing task IDs) that must verify before dispatch.",
              },
            },
            required: ["key", "title", "specMd"],
          },
        },
      },
      required: ["tasks"],
    },
  },
  {
    name: "bf_task_update",
    description: "Update a task's status, specification, or priority in this project.",
    parametersJsonSchema: {
      type: "object",
      properties: {
        taskId: { type: "string" },
        status: {
          type: "string",
          enum: ["backlog", "ready", "claimed", "in_review", "blocked"],
          description:
            "Agent-writable status. `verified`/`merged` are gate outcomes and are rejected here.",
        },
        specMd: { type: "string" },
        priority: { type: "number" },
      },
      required: ["taskId"],
    },
  },
  {
    name: "bf_choice_card_present",
    description:
      "Present a visual & interactive multiple-choice decision card in Main Chat (text, image, or sandboxed HTML/CSS/JS widgets). User selection locks a DEC-NNN entry into .botfactory/decisions.json and Plan.md.",
    parametersJsonSchema: {
      type: "object",
      properties: {
        projectId: { type: "string", description: "Optional project ID or slug to bind the decision ledger." },
        title: { type: "string", description: "Card title." },
        prompt: { type: "string", description: "Question or guidance shown to the user." },
        category: { type: "string", description: "Category such as design, architecture, ux, or security." },
        multiSelect: { type: "boolean", description: "Allow selecting multiple options." },
        options: {
          type: "array",
          description: "2 to 6 selectable options.",
          items: {
            type: "object",
            properties: {
              id: { type: "string" },
              label: { type: "string" },
              description: { type: "string" },
              kind: { type: "string", enum: ["text", "image", "widget"] },
              imageDataUrl: { type: "string" },
              widgetHtml: { type: "string" },
              tokens: { type: "object" },
              codeSnippet: { type: "string" },
            },
            required: ["id", "label"],
          },
        },
      },
      required: ["title", "prompt", "options"],
    },
  },
  {
    name: "bf_design_sprint_start",
    description:
      "Start a 5-round Guided Design System Sprint (Layout, Typography, Surfaces/Borders, Buttons/Inputs, Data/Cards) that compiles winning tokens into .botfactory/design-tokens.css, design-tokens.json, decisions.json, and Plan.md.",
    parametersJsonSchema: {
      type: "object",
      properties: {
        projectId: { type: "string", description: "Optional project ID or slug." },
        title: { type: "string", description: "Optional sprint prefix title." },
      },
    },
  },
  {
    name: "bf_bot_spawn",
    description: "Spawn a new peer coding bot with its own isolated Git worktree in this project.",
    parametersJsonSchema: {
      type: "object",
      properties: {
        name: { type: "string" },
        role: { type: "string" },
        provider: { type: "string" },
        model: { type: "string" },
        autonomyLevel: { type: "string", enum: ["spec", "low", "medium", "high"] },
      },
      required: ["name"],
    },
  },
  {
    name: "bf_task_dispatch",
    description: "Dispatch a ready task (with all dependencies verified/merged) to an idle peer bot.",
    parametersJsonSchema: {
      type: "object",
      properties: {
        taskId: { type: "string" },
        agentId: { type: "string" },
        autonomous: { type: "boolean" },
      },
      required: ["taskId"],
    },
  },
  {
    name: "bf_bot_message",
    description: "Send guidance or follow-up instructions to a peer bot in this project.",
    parametersJsonSchema: {
      type: "object",
      properties: {
        agentId: { type: "string" },
        message: { type: "string" },
      },
      required: ["agentId", "message"],
    },
  },
  {
    name: "bf_task_verify_trigger",
    description: "Trigger independent cross-family verification for a task.",
    parametersJsonSchema: {
      type: "object",
      properties: {
        taskId: { type: "string" },
        checks: { type: "array", items: { type: "string" } },
      },
      required: ["taskId"],
    },
  },
  {
    name: "bf_debate_resolve",
    description: "Resolve an open or escalated peer debate with a binding decision.",
    parametersJsonSchema: {
      type: "object",
      properties: {
        debateId: { type: "string" },
        decision: { type: "string" },
      },
      required: ["debateId", "decision"],
    },
  },
  {
    name: "bf_report_to_manager",
    description: "Report milestone, completion, or blocker status back to the Main Managing Agent.",
    parametersJsonSchema: {
      type: "object",
      properties: {
        status: { type: "string", enum: ["milestone", "completed", "blocked"] },
        summary: { type: "string" },
        verifiedTaskIds: { type: "array", items: { type: "string" } },
        blockedReasons: { type: "array", items: { type: "string" } },
      },
      required: ["status", "summary"],
    },
  },
];

function resolveMemoryNamespace(
  db: StateDatabase,
  scopeArg: unknown,
  projectIdArg: unknown,
  defaultNs: string,
): string {
  const scope = typeof scopeArg === "string" ? scopeArg.trim() : "";
  if (!scope) return defaultNs;
  if (scope === "global") return "global";
  if (scope.startsWith("project:")) return scope;
  if (scope === "project") {
    const pid = typeof projectIdArg === "string" ? projectIdArg.trim() : "";
    if (!pid) return defaultNs.startsWith("project:") ? defaultNs : "global";
    const project = db.getProject(pid);
    if (!project) throw new Error(`project_not_found:${pid}`);
    return `project:${project.slug}`;
  }
  return defaultNs;
}

function validateVerifyChecks(raw: unknown): VerifyCheck[] | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw)) throw new Error("invalid_verify_checks");
  return raw.map((item) => VerifyCheckSchema.parse(item));
}

function resolveProjectOrThrow(db: StateDatabase, rawProjectId: unknown): ProjectRecord {
  const pid = typeof rawProjectId === "string" ? rawProjectId.trim() : "";
  if (!pid) throw new Error("projectId_required");
  const project = db.getProject(pid);
  if (!project) throw new Error(`Project not found: ${pid}`);
  return project;
}

function resolveAgentRef(db: StateDatabase, rawAgentRef: unknown, projectId?: string): AgentRecord {
  const ref = typeof rawAgentRef === "string" ? rawAgentRef.trim() : "";
  if (!ref) throw new Error("agentId_required");
  const byId = db.getAgent(ref);
  if (byId) {
    if (projectId && byId.projectId !== projectId) {
      throw new Error("agent_project_mismatch");
    }
    return byId;
  }
  const candidates = projectId ? db.listAgents(projectId) : db.listAgents();
  const lower = ref.toLowerCase();
  const matches = candidates.filter((a) => a.name.toLowerCase() === lower);
  const activeMatch = matches.find((a) => a.status !== "stopped") ?? matches[0];
  if (activeMatch) return activeMatch;
  throw new Error(`Agent not found: ${ref}`);
}

function commitTaskUpdate(
  ctx: Pick<
    MainManagerToolContext,
    "db" | "core" | "scrubber" | "getQuietStatusProjection" | "getProjectBoardSnapshot"
  >,
  existing: TaskRecord,
  args: Record<string, unknown>,
  allowAssign: boolean,
) {
  const nextStatus = args.status !== undefined ? TaskStatusSchema.parse(args.status) : existing.status;
  // `verified`/`merged` are gate outcomes (independent verifier, merge handler). A worker
  // writing them would certify its own work, so reject an explicit attempt here and leave
  // non-status updates on an already-gated task untouched.
  if (args.status !== undefined && !isAgentWritableTaskStatus(nextStatus)) {
    throw new Error(`task_status_gate_outcome_not_agent_writable:${nextStatus}`);
  }
  const nextSpecMd = typeof args.specMd === "string" ? ctx.scrubber.scrub(args.specMd) : existing.specMd;
  const nextPriority =
    typeof args.priority === "number" && Number.isFinite(args.priority)
      ? Math.max(1, Math.min(5, Math.trunc(args.priority)))
      : existing.priority;

  let nextAssignedAgentId = existing.assignedAgentId;
  if (allowAssign && args.assignedAgentId !== undefined) {
    if (
      args.assignedAgentId === null ||
      (typeof args.assignedAgentId === "string" && args.assignedAgentId.trim() === "")
    ) {
      nextAssignedAgentId = null;
    } else if (typeof args.assignedAgentId === "string") {
      const assignee = resolveAgentRef(ctx.db, args.assignedAgentId, existing.projectId);
      if (assignee.scope === "global") throw new Error("agent_invalid_scope:global");
      if (assignee.status === "stopped") throw new Error(`agent_unavailable:${assignee.status}`);
      nextAssignedAgentId = assignee.id;
    } else {
      throw new Error("invalid_assignedAgentId");
    }
  }

  const updated: TaskRecord = {
    ...existing,
    status: nextStatus,
    specMd: nextSpecMd,
    priority: nextPriority,
    assignedAgentId: nextAssignedAgentId,
    updatedAt: Date.now(),
  };

  const boardEvt = {
    topic: `project:${existing.projectId}:board` as SubscriptionTopic,
    eventType: "board.updated",
    payload: null as unknown,
  };
  const statusEvt = {
    topic: "global:status" as SubscriptionTopic,
    eventType: "status.updated",
    payload: null as unknown,
  };

  return ctx.core.commitCommand(newId("cmd"), "task.update", () => ({
    result: { task: updated },
    applyProjections: () => {
      ctx.db.upsertTask(updated);
      boardEvt.payload = ctx.getProjectBoardSnapshot(existing.projectId);
      statusEvt.payload = ctx.getQuietStatusProjection();
    },
    events: [
      { topic: `project:${existing.projectId}:board`, eventType: "task.updated", payload: updated },
      boardEvt,
      statusEvt,
    ],
    effects: [],
  }));
}

export function createMainManagerToolExecutor(ctx: MainManagerToolContext): ToolCallExecutor {
  return async ({ name, args }) => {
    switch (name) {
      case "bf_projects_list": {
        const projects = ctx.db.listProjects().map((p) => ({
          id: p.id,
          slug: p.slug,
          name: p.name,
          status: p.status,
          repoPath: ctx.scrubber.scrub(p.repoPath),
          rootPath: ctx.scrubber.scrub(p.rootPath),
          verifyChecks: p.verifyChecks ?? [],
          createdAt: p.createdAt,
        }));
        return { projects };
      }
      case "bf_project_create": {
        const projName = typeof args.name === "string" ? args.name.trim() : "";
        if (!projName) throw new Error("project_name_required");
        if (Array.isArray(args.verifyChecks) && args.verifyChecks.length > 0) {
          throw new Error(
            "agent_verify_checks_operator_only: verifyChecks execute host shell commands and must be configured by the operator",
          );
        }
        return ctx.executeCommand({
          commandId: newId("cmd"),
          type: "project.create",
          name: projName,
          slug: typeof args.slug === "string" && args.slug.trim() ? args.slug.trim() : undefined,
          externalRepoPath:
            typeof args.externalRepoPath === "string" && args.externalRepoPath.trim()
              ? args.externalRepoPath.trim()
              : undefined,
          seedDemoArtifacts: typeof args.seedDemoArtifacts === "boolean" ? args.seedDemoArtifacts : undefined,
        });
      }
      case "bf_team_delegate": {
        const rawProjectId = typeof args.projectId === "string" ? args.projectId.trim() : "";
        const rawGoal = typeof args.goal === "string" ? args.goal.trim() : "";
        if (!rawProjectId || !rawGoal) throw new Error("projectId_and_goal_required");

        const project = ctx.db.getProject(rawProjectId);
        if (!project) throw new Error(`Project not found: ${rawProjectId}`);
        const pm = ctx.db.listAgents(project.id).find((a) => a.scope === "project" && a.status !== "stopped");
        if (!pm) throw new Error(`Project Manager missing for project: ${project.id}`);

        const autonomyLevel =
          args.autonomyLevel !== undefined ? AutonomyLevelSchema.parse(args.autonomyLevel) : undefined;
        const reasoningEffort =
          args.reasoningEffort !== undefined ? ReasoningEffortSchema.parse(args.reasoningEffort) : undefined;
        if (Array.isArray(args.verifyChecks) && args.verifyChecks.length > 0) {
          throw new Error(
            "agent_verify_checks_operator_only: verifyChecks execute host shell commands and must be configured by the operator",
          );
        }
        const cleanGoal = ctx.scrubber.scrub(rawGoal);

        const goalCtx = ctx.autonomyLoop.startGoal({
          projectId: project.id,
          goal: cleanGoal,
          autonomyLevel,
          reasoningEffort,
        });

        const now = Date.now();
        const cardPayload = {
          id: newId("card"),
          projectId: project.id,
          goalId: goalCtx.goalId,
          kind: "delegation",
          title: `Delegated goal to ${project.name} Team Lead`,
          subtitle: cleanGoal.slice(0, 160),
          autonomyLevel: autonomyLevel ?? "high",
          reasoningEffort: reasoningEffort ?? "medium",
          createdAt: now,
        };

        const pmTimelineItem: TimelineItem | null = pm.activeSessionId
          ? {
              id: newId("msg"),
              agentId: pm.id,
              sessionId: pm.activeSessionId,
              seq: 0,
              kind: "message",
              role: "user",
              senderAgentId: ctx.metaAgentId,
              senderRole: "orchestrator",
              title: `Main Manager Delegation (${goalCtx.goalId})`,
              content: cleanGoal,
              createdAt: now,
            }
          : null;

        const boardEvt = {
          topic: `project:${project.id}:board` as SubscriptionTopic,
          eventType: "board.updated",
          payload: null as unknown,
        };
        const statusEvt = {
          topic: "global:status" as SubscriptionTopic,
          eventType: "status.updated",
          payload: null as unknown,
        };

        ctx.core.commitCommand(newId("cmd"), "team.delegate", () => ({
          result: { ok: true, goalId: goalCtx.goalId, projectId: project.id, pmAgentId: pm.id, status: goalCtx.status },
          applyProjections: () => {
            if (pmTimelineItem) ctx.db.appendMessage(pmTimelineItem);
            ctx.db.updateAgentStatus(pm.id, "working", {
              lastSummary: `Planning goal: ${cleanGoal.slice(0, 60)}`,
            });
            ctx.db.addInboxNotice("info", `Delegated goal to ${project.name} Team Lead`, {
              projectId: project.id,
              agentId: pm.id,
            });
            boardEvt.payload = ctx.getProjectBoardSnapshot(project.id);
            statusEvt.payload = ctx.getQuietStatusProjection();
          },
          events: [
            { topic: "chat:meta", eventType: "chat.artifact_card", payload: cardPayload },
            ...(pmTimelineItem
              ? [{ topic: `bot:${pm.id}:timeline` as SubscriptionTopic, eventType: "timeline.item", payload: pmTimelineItem }]
              : []),
            boardEvt,
            statusEvt,
          ],
          effects: [
            {
              effectType: "pm.goal.turn",
              payload: {
                projectId: project.id,
                pmAgentId: pm.id,
                goalId: goalCtx.goalId,
                goal: cleanGoal,
                ...(autonomyLevel ? { autonomyLevel } : {}),
                ...(reasoningEffort ? { reasoningEffort } : {}),
              },
            },
          ],
        }));

        return {
          ok: true,
          goalId: goalCtx.goalId,
          projectId: project.id,
          pmAgentId: pm.id,
          status: goalCtx.status,
        };
      }
      case "bf_team_status": {
        const filterPid = typeof args.projectId === "string" && args.projectId.trim() ? args.projectId.trim() : null;
        const projects = filterPid
          ? (() => {
              const p = ctx.db.getProject(filterPid);
              return p ? [p] : [];
            })()
          : ctx.db.listProjects();

        const teams = projects.map((project) => {
          const agents = ctx.db.listAgents(project.id);
          const tasks = ctx.db.listTasks(project.id);
          const debates = ctx.db.listDebates(project.id).filter((d) => d.status !== "resolved");
          const verifications = ctx.db.listVerifications({ projectId: project.id, limit: 10 });
          const goals = ctx.autonomyLoop.listGoals(project.id);
          return {
            project: { id: project.id, slug: project.slug, name: project.name, status: project.status },
            pm: agents.find((a) => a.scope === "project") ?? null,
            peers: agents.filter((a) => a.scope === "peer"),
            subagents: agents.filter((a) => a.scope === "sidekick"),
            verifiers: agents.filter((a) => a.scope === "verifier"),
            tasks,
            goals,
            verifications,
            openDebates: debates,
          };
        });

        return {
          quietStatus: ctx.getQuietStatusProjection(),
          teams,
        };
      }
      case "bf_idea_brainstorm": {
        const prompt = typeof args.prompt === "string" ? args.prompt.trim() : "";
        if (!prompt) throw new Error("idea_prompt_required");
        const projectId =
          typeof args.projectId === "string" && args.projectId.trim()
            ? resolveProjectOrThrow(ctx.db, args.projectId.trim()).id
            : undefined;
        return ctx.executeCommand({
          commandId: newId("cmd"),
          type: "idea.brainstorm",
          prompt,
          projectId,
        });
      }
      case "bf_config_get": {
        return ctx.getConfigSnapshot();
      }
      case "bf_config_update": {
        const hasPatch = args.patch !== undefined;
        const hasOverride = args.projectRoutingOverride !== undefined;
        if (!hasPatch && !hasOverride) {
          throw new Error("config_update_patch_or_override_required");
        }

        let configUpdate: unknown;
        if (hasPatch) {
          if (!args.patch || typeof args.patch !== "object" || Array.isArray(args.patch)) {
            throw new Error("invalid_config_patch_object");
          }
          // Operator-only surface: a config patch must never register executable provider
          // commands (`providers`), relocate the hub (`hub`), or rewrite intent routing
          // defaults (`routing.defaultsByIntent`). Rejecting here keeps prompt-injected
          // agents from converting config hot-reload into arbitrary command execution.
          const patchObj = args.patch as Record<string, unknown>;
          const hasOwn = (target: object, key: string) => Object.prototype.hasOwnProperty.call(target, key);
          if (hasOwn(patchObj, "providers") || hasOwn(patchObj, "hub")) {
            return { ok: false, error: "agent_config_patch_operator_only_key" };
          }
          const patchRouting = patchObj.routing;
          if (
            patchRouting &&
            typeof patchRouting === "object" &&
            !Array.isArray(patchRouting) &&
            hasOwn(patchRouting as object, "defaultsByIntent")
          ) {
            return { ok: false, error: "agent_config_patch_operator_only_key" };
          }
          const rawGuardrails = patchObj.guardrails;
          if (rawGuardrails && typeof rawGuardrails === "object" && !Array.isArray(rawGuardrails)) {
            const gr = rawGuardrails as Record<string, unknown>;
            if ("requireApprovalForModelSwap" in gr || "requireApprovalForBotFire" in gr) {
              throw new Error("cost_safety_guardrail_operator_only");
            }
          }
          configUpdate = ctx.executeCommand({
            commandId: newId("cmd"),
            type: "config.update",
            patchJson: JSON.stringify(args.patch),
          });
        }

        let routingOverride: unknown;
        if (hasOverride) {
          const rawOv = args.projectRoutingOverride;
          if (!rawOv || typeof rawOv !== "object" || Array.isArray(rawOv)) {
            throw new Error("invalid_project_routing_override");
          }
          const ov = rawOv as Record<string, unknown>;
          const project = resolveProjectOrThrow(ctx.db, ov.projectId);
          const intent = typeof ov.intent === "string" ? ov.intent.trim() : "";
          const provider = typeof ov.provider === "string" ? ov.provider.trim() : "";
          const model = typeof ov.model === "string" ? ov.model.trim() : "";
          if (!intent || !provider || !model) {
            throw new Error("routing_override_fields_required");
          }
          routingOverride = ctx.executeCommand({
            commandId: newId("cmd"),
            type: "routing.set_override",
            projectId: project.id,
            intent,
            target: { provider, model },
          });
        }

        return {
          ok: true,
          ...(configUpdate !== undefined ? { configUpdate } : {}),
          ...(routingOverride !== undefined ? { routingOverride } : {}),
        };
      }
      case "bf_choice_card_present": {
        const title = typeof args.title === "string" ? args.title.trim() : "";
        const prompt = typeof args.prompt === "string" ? args.prompt.trim() : "";
        const rawOptions = Array.isArray(args.options) ? args.options : [];
        if (!title || !prompt || rawOptions.length < 2) {
          throw new Error("invalid_choice_card_args");
        }
        const projectId =
          typeof args.projectId === "string" && args.projectId.trim()
            ? resolveProjectOrThrow(ctx.db, args.projectId.trim()).id
            : undefined;
        const parsed = RpcCommandSchema.parse({
          commandId: newId("cmd"),
          type: "choice_card.create",
          projectId,
          agentId: ctx.metaAgentId,
          title,
          prompt,
          category: typeof args.category === "string" && args.category.trim() ? args.category.trim() : "design",
          multiSelect: Boolean(args.multiSelect),
          options: rawOptions,
        });
        return ctx.executeCommand(parsed);
      }
      case "bf_design_sprint_start": {
        const projectId =
          typeof args.projectId === "string" && args.projectId.trim()
            ? resolveProjectOrThrow(ctx.db, args.projectId.trim()).id
            : undefined;
        return ctx.executeCommand({
          commandId: newId("cmd"),
          type: "design_sprint.start",
          projectId,
          title: typeof args.title === "string" && args.title.trim() ? args.title.trim() : undefined,
        });
      }
      case "bf_bot_spawn": {
        const project = resolveProjectOrThrow(ctx.db, args.projectId);
        const botName = typeof args.name === "string" ? args.name.trim() : "";
        if (!botName) throw new Error("bot_name_required");
        const scope = args.scope !== undefined ? AgentScopeSchema.parse(args.scope) : "peer";
        const autonomyLevel =
          args.autonomyLevel !== undefined ? AutonomyLevelSchema.parse(args.autonomyLevel) : undefined;
        const reasoningEffort =
          args.reasoningEffort !== undefined ? ReasoningEffortSchema.parse(args.reasoningEffort) : undefined;
        const parentAgentId =
          typeof args.parentAgentId === "string" && args.parentAgentId.trim()
            ? resolveAgentRef(ctx.db, args.parentAgentId.trim(), project.id).id
            : undefined;
        return ctx.executeCommand({
          commandId: newId("cmd"),
          type: "bot.spawn",
          projectId: project.id,
          name: botName,
          scope,
          provider: typeof args.provider === "string" && args.provider.trim() ? args.provider.trim() : undefined,
          model: typeof args.model === "string" && args.model.trim() ? args.model.trim() : undefined,
          taskId: typeof args.taskId === "string" && args.taskId.trim() ? args.taskId.trim() : undefined,
          parentAgentId,
          autonomyLevel,
          reasoningEffort,
        });
      }
      case "bf_bot_update_model": {
        const projectId =
          typeof args.projectId === "string" && args.projectId.trim()
            ? resolveProjectOrThrow(ctx.db, args.projectId).id
            : undefined;
        const agent = resolveAgentRef(ctx.db, args.agentId, projectId);
        const provider = typeof args.provider === "string" ? args.provider.trim() : "";
        const model = typeof args.model === "string" ? args.model.trim() : "";
        if (!provider || !model) throw new Error("provider_and_model_required");
        return ctx.executeCommand({
          commandId: newId("cmd"),
          type: "bot.update_model",
          agentId: agent.id,
          provider,
          model,
          initiatedBy: "agent",
          requestedByAgentId: ctx.metaAgentId,
          reason: typeof args.reason === "string" ? args.reason : undefined,
        });
      }
      case "bf_bot_fire": {
        const projectId =
          typeof args.projectId === "string" && args.projectId.trim()
            ? resolveProjectOrThrow(ctx.db, args.projectId).id
            : undefined;
        const agent = resolveAgentRef(ctx.db, args.agentId, projectId);
        return ctx.executeCommand({
          commandId: newId("cmd"),
          type: "bot.stop",
          agentId: agent.id,
          initiatedBy: "agent",
          requestedByAgentId: ctx.metaAgentId,
          reason: typeof args.reason === "string" ? args.reason : "Manager requested firing/stopping this bot.",
        });
      }
      case "bf_bot_message": {
        const project = resolveProjectOrThrow(ctx.db, args.projectId);
        const agent = resolveAgentRef(ctx.db, args.agentId, project.id);
        const message = typeof args.message === "string" ? args.message.trim() : "";
        if (!message) throw new Error("message_required");
        return ctx.executeCommand({
          commandId: newId("cmd"),
          type: "bot.message",
          projectId: project.id,
          agentId: agent.id,
          message,
          senderAgentId: ctx.metaAgentId,
          senderRole: "orchestrator",
        });
      }
      case "bf_task_list": {
        const project = resolveProjectOrThrow(ctx.db, args.projectId);
        const statusFilter = args.status !== undefined ? TaskStatusSchema.parse(args.status) : null;
        const agentNames = new Map(ctx.db.listAgents(project.id).map((a) => [a.id, a.name]));
        const tasks = ctx.db
          .listTasks(project.id)
          .filter((t) => (statusFilter ? t.status === statusFilter : true))
          .map((t) => ({
            ...t,
            assignedAgentName: t.assignedAgentId ? (agentNames.get(t.assignedAgentId) ?? null) : null,
            dependsOn: t.dependsOn ?? [],
          }));
        return {
          project: { id: project.id, slug: project.slug, name: project.name },
          tasks,
        };
      }
      case "bf_task_create": {
        const project = resolveProjectOrThrow(ctx.db, args.projectId);
        const title = typeof args.title === "string" ? ctx.scrubber.scrub(args.title.trim()) : "";
        if (!title) throw new Error("task_title_required");
        const specMd = typeof args.specMd === "string" ? ctx.scrubber.scrub(args.specMd) : "";
        const priority =
          typeof args.priority === "number" && Number.isFinite(args.priority)
            ? Math.max(1, Math.min(5, Math.trunc(args.priority)))
            : 3;
        const dependsOn = Array.isArray(args.dependsOn)
          ? args.dependsOn.map((d) => String(d).trim()).filter(Boolean)
          : undefined;
        return ctx.executeCommand({
          commandId: newId("cmd"),
          type: "task.create",
          projectId: project.id,
          title,
          specMd,
          priority,
          dependsOn,
        });
      }
      case "bf_task_update": {
        const taskId = typeof args.taskId === "string" ? args.taskId.trim() : "";
        if (!taskId) throw new Error("taskId_required");
        const existing = ctx.db.getTask(taskId);
        if (!existing) throw new Error(`Task not found: ${taskId}`);
        if (typeof args.projectId === "string" && args.projectId.trim()) {
          const project = resolveProjectOrThrow(ctx.db, args.projectId);
          if (existing.projectId !== project.id) throw new Error("task_project_mismatch");
        }
        return commitTaskUpdate(ctx, existing, args, true);
      }
      case "bf_task_dispatch": {
        const taskId = typeof args.taskId === "string" ? args.taskId.trim() : "";
        if (!taskId) throw new Error("taskId_required");
        const task = ctx.db.getTask(taskId);
        if (!task) throw new Error(`Task not found: ${taskId}`);
        const project =
          typeof args.projectId === "string" && args.projectId.trim()
            ? resolveProjectOrThrow(ctx.db, args.projectId)
            : resolveProjectOrThrow(ctx.db, task.projectId);
        if (task.projectId !== project.id) throw new Error("task_project_mismatch");
        const agentId =
          typeof args.agentId === "string" && args.agentId.trim()
            ? resolveAgentRef(ctx.db, args.agentId.trim(), project.id).id
            : undefined;
        const autonomous = typeof args.autonomous === "boolean" ? args.autonomous : undefined;
        return ctx.executeCommand({
          commandId: newId("cmd"),
          type: "task.dispatch",
          projectId: project.id,
          taskId: task.id,
          agentId,
          autonomous,
        });
      }
      case "bf_memory_search": {
        const query = typeof args.query === "string" ? args.query : "";
        const rawLimit = Number(args.limit ?? 8);
        const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(Math.trunc(rawLimit), 1), 50) : 8;
        const ns = resolveMemoryNamespace(ctx.db, args.scope, args.projectId, "global");
        return await ctx.memory.hybridSearch(ns, query, limit);
      }
      case "bf_memory_remember": {
        const factText = typeof args.factText === "string" ? args.factText : "";
        const kind = MemoryKindSchema.parse(args.kind ?? "fact") as MemoryKind;
        const entity = typeof args.entity === "string" ? args.entity : undefined;
        const isStatic = typeof args.isStatic === "boolean" ? args.isStatic : undefined;
        const ns = resolveMemoryNamespace(ctx.db, args.scope, args.projectId, "global");
        return ctx.memory.rememberFact({ namespace: ns, factText, kind, entity, isStatic });
      }
      case "bf_memory_update_l1": {
        const target = MemoryL1TargetSchema.parse(args.target);
        const content = typeof args.content === "string" ? args.content : "";
        const projectId = typeof args.projectId === "string" ? args.projectId.trim() : undefined;
        return ctx.executeCommand({
          commandId: newId("cmd"),
          type: "memory.l1.update",
          target,
          projectId,
          content,
        });
      }
      case "bf_memory_forget": {
        const factId = typeof args.factId === "string" ? args.factId.trim() : "";
        const reason = typeof args.reason === "string" ? args.reason : "forgotten_by_manager";
        if (!factId) throw new Error("factId_required");
        const forgotten = ctx.memory.forgetFact(factId, reason);
        return { factId, forgotten };
      }
      case "bf_decision_lock": {
        const projectId = typeof args.projectId === "string" ? args.projectId.trim() : "";
        const title = typeof args.title === "string" ? args.title.trim() : "";
        const summary = typeof args.summary === "string" ? args.summary.trim() : "";
        if (!projectId || !title || !summary) throw new Error("projectId_title_summary_required");
        return ctx.executeCommand({
          commandId: newId("cmd"),
          type: "decision.lock",
          projectId,
          title,
          summary,
          category: typeof args.category === "string" ? args.category : undefined,
          tags: Array.isArray(args.tags) ? args.tags.map((t) => String(t)) : undefined,
          sourceKind:
            args.sourceKind === "chat" ||
            args.sourceKind === "idea" ||
            args.sourceKind === "choice_card" ||
            args.sourceKind === "variant_picker" ||
            args.sourceKind === "annotation"
              ? args.sourceKind
              : "chat",
          sourceMessageId: typeof args.sourceMessageId === "string" ? args.sourceMessageId : undefined,
          sourceWidgetId: typeof args.sourceWidgetId === "string" ? args.sourceWidgetId : undefined,
          sourceAnnotationId: typeof args.sourceAnnotationId === "string" ? args.sourceAnnotationId : undefined,
          artifactSnippet: typeof args.artifactSnippet === "string" ? args.artifactSnippet : undefined,
          userComments: typeof args.userComments === "string" ? args.userComments : undefined,
          createdBy: ctx.metaAgentId,
        });
      }
      case "bf_decision_supersede": {
        const projectId = typeof args.projectId === "string" ? args.projectId.trim() : "";
        const decisionId = typeof args.decisionId === "string" ? args.decisionId.trim() : "";
        const newSummary = typeof args.newSummary === "string" ? args.newSummary.trim() : "";
        if (!projectId || !decisionId || !newSummary) throw new Error("projectId_decisionId_newSummary_required");
        const existingDecision = ctx.db.getDecision(projectId, decisionId);
        if (existingDecision && existingDecision.createdBy === "user") {
          throw new Error(
            "agent_cannot_supersede_user_decision: only the operator may supersede a user-locked decision",
          );
        }
        return ctx.executeCommand({
          commandId: newId("cmd"),
          type: "decision.supersede",
          projectId,
          decisionId,
          newTitle: typeof args.newTitle === "string" ? args.newTitle : undefined,
          newSummary,
          category: typeof args.category === "string" ? args.category : undefined,
          tags: Array.isArray(args.tags) ? args.tags.map((t) => String(t)) : undefined,
          artifactSnippet: typeof args.artifactSnippet === "string" ? args.artifactSnippet : undefined,
          userComments: typeof args.userComments === "string" ? args.userComments : undefined,
          createdBy: ctx.metaAgentId,
        });
      }
      case "bf_approve_merge": {
        const projectId = typeof args.projectId === "string" ? args.projectId.trim() : "";
        const taskId = typeof args.taskId === "string" ? args.taskId.trim() : "";
        if (!projectId || !taskId) throw new Error("invalid_approve_merge_args");
        return ctx.executeCommand({
          commandId: newId("cmd"),
          type: "task.pm_approve_merge",
          projectId,
          taskId,
          approvedBy: ctx.metaAgentId,
          note: typeof args.note === "string" ? args.note.trim().slice(0, 400) : undefined,
        });
      }
      case "bf_decision_list": {
        const projectId = typeof args.projectId === "string" ? args.projectId.trim() : "";
        if (!projectId) throw new Error("projectId_required");
        return ctx.executeCommand({
          commandId: newId("cmd"),
          type: "decision.list",
          projectId,
          includeSuperseded: typeof args.includeSuperseded === "boolean" ? args.includeSuperseded : true,
        });
      }
      default:
        throw new Error(`unknown_main_manager_tool:${name}`);
    }
  };
}

export function createTeamLeadToolExecutor(ctx: TeamLeadToolContext): ToolCallExecutor {
  const { project, pmAgent } = ctx;
  const repoRoot = pmAgent.worktreePath && existsSync(pmAgent.worktreePath) ? pmAgent.worktreePath : project.repoPath;

  return async ({ name, args }) => {
    switch (name) {
      case "bf_approve_merge": {
        const taskId = typeof args.taskId === "string" ? args.taskId.trim() : "";
        if (!taskId) throw new Error("invalid_approve_merge_task_id");
        return ctx.executeCommand({
          commandId: newId("cmd"),
          type: "task.pm_approve_merge",
          projectId: project.id,
          taskId,
          approvedBy: pmAgent.name || pmAgent.id,
          note: typeof args.note === "string" ? args.note.trim().slice(0, 400) : undefined,
        });
      }
      case "bf_decision_list": {
        return ctx.executeCommand({
          commandId: newId("cmd"),
          type: "decision.list",
          projectId: project.id,
          includeSuperseded: typeof args.includeSuperseded === "boolean" ? args.includeSuperseded : false,
        });
      }
      case "bf_decision_conflict": {
        const decisionId = typeof args.decisionId === "string" ? args.decisionId.trim() : "";
        const reason = typeof args.reason === "string" ? args.reason.trim() : "";
        const proposedAlternative = typeof args.proposedAlternative === "string" ? args.proposedAlternative.trim() : "";
        const tradeOffSummary = typeof args.tradeOffSummary === "string" ? args.tradeOffSummary.trim() : "";
        if (!decisionId || !reason || !proposedAlternative || !tradeOffSummary) {
          throw new Error("invalid_decision_conflict_args");
        }
        return ctx.executeCommand({
          commandId: newId("cmd"),
          type: "decision.conflict.open",
          projectId: project.id,
          decisionId,
          decisionTitle: typeof args.decisionTitle === "string" ? args.decisionTitle.trim() || undefined : undefined,
          agentId: pmAgent.id,
          taskId: typeof args.taskId === "string" ? args.taskId.trim() || undefined : undefined,
          reason,
          proposedAlternative,
          tradeOffSummary,
        });
      }
      case "bf_repo_tree": {
        const rawDepth = typeof args.maxDepth === "number" ? args.maxDepth : 4;
        const tree = listRepoTreeSafe(repoRoot, rawDepth, 400);
        return {
          root: ctx.scrubber.scrub(tree.root),
          entries: tree.entries.map((e) => ({
            ...e,
            path: ctx.scrubber.scrub(e.path),
          })),
          truncated: tree.truncated,
        };
      }
      case "bf_repo_read": {
        const relPath = typeof args.path === "string" ? args.path.trim() : "";
        if (!relPath) throw new Error("path_required");
        const read = readSafeRepoFile(repoRoot, relPath, (s) => ctx.scrubber.scrub(s));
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
        const sliced = ctx.scrubber.scrub(lines.slice(startLine - 1, endLine).join("\n")).slice(0, 24_000);
        return {
          path: read.relativePath,
          startLine,
          endLine,
          totalLines,
          sizeBytes: read.sizeBytes,
          content: sliced,
        };
      }
      case "bf_repo_diff": {
        const agentId = typeof args.agentId === "string" && args.agentId.trim() ? args.agentId.trim() : undefined;
        let diffRoot = repoRoot;
        if (agentId) {
          const bot = ctx.db.getAgent(agentId);
          if (!bot) throw new Error(`Agent not found: ${agentId}`);
          if (bot.projectId !== project.id) throw new Error("agent_project_mismatch");
          diffRoot = bot.worktreePath && existsSync(bot.worktreePath) ? bot.worktreePath : repoRoot;
        }
        return await computeWorkspaceGitDiff(diffRoot, (t) => ctx.scrubber.scrub(t));
      }
      case "bf_task_create_batch": {
        const rawTasks = Array.isArray(args.tasks) ? args.tasks : [];
        if (rawTasks.length === 0) throw new Error("tasks_array_required");

        interface BatchSpec {
          key: string;
          title: string;
          specMd: string;
          priority: number;
          dependsOnKeys: string[];
        }
        const parsedSpecs: BatchSpec[] = [];
        const keyToId = new Map<string, string>();
        for (const item of rawTasks) {
          if (!item || typeof item !== "object") throw new Error("invalid_task_item");
          const obj = item as Record<string, unknown>;
          const key = typeof obj.key === "string" ? obj.key.trim() : "";
          const title = typeof obj.title === "string" ? obj.title.trim() : "";
          const specMd = typeof obj.specMd === "string" ? obj.specMd : "";
          const rawPrio = typeof obj.priority === "number" && Number.isFinite(obj.priority) ? Math.trunc(obj.priority) : 3;
          const priority = Math.max(1, Math.min(5, rawPrio));
          const dependsOnKeys = Array.isArray(obj.dependsOnKeys)
            ? obj.dependsOnKeys.map((k) => String(k).trim()).filter(Boolean)
            : [];
          if (!key || !title) throw new Error("task_key_and_title_required");
          if (keyToId.has(key)) throw new Error(`duplicate_batch_task_key:${key}`);
          keyToId.set(key, newId("tsk"));
          parsedSpecs.push({ key, title, specMd, priority, dependsOnKeys });
        }

        // Validate dependencies & detect cycles
        const depsByKey = new Map<string, string[]>();
        for (const spec of parsedSpecs) {
          depsByKey.set(spec.key, spec.dependsOnKeys);
          for (const dep of spec.dependsOnKeys) {
            if (keyToId.has(dep)) continue;
            const existingTask = ctx.db.getTask(dep);
            if (!existingTask || existingTask.projectId !== project.id) {
              throw new Error(`unknown_dependency_key:${dep}`);
            }
          }
        }
        const visitState = new Map<string, 1 | 2>();
        const checkCycle = (key: string): void => {
          const state = visitState.get(key);
          if (state === 1) throw new Error(`task_dependency_cycle_detected:${key}`);
          if (state === 2) return;
          visitState.set(key, 1);
          for (const dep of depsByKey.get(key) ?? []) {
            if (keyToId.has(dep)) checkCycle(dep);
          }
          visitState.set(key, 2);
        };
        for (const spec of parsedSpecs) {
          checkCycle(spec.key);
        }

        const now = Date.now();
        const createdTasks: TaskRecord[] = parsedSpecs.map((spec) => ({
          id: keyToId.get(spec.key)!,
          projectId: project.id,
          parentTaskId: null,
          title: ctx.scrubber.scrub(spec.title),
          specMd: ctx.scrubber.scrub(spec.specMd),
          status: "ready",
          priority: spec.priority,
          assignedAgentId: null,
          sourceAnnotationId: null,
          worktreeBranch: null,
          handoffPath: null,
          retryCount: 0,
          dependsOn: spec.dependsOnKeys.map((k) => keyToId.get(k) ?? k),
          autoRetryCount: 0,
          createdAt: now,
          updatedAt: now,
        }));

        ctx.core.commitCommand(newId("cmd"), "task.create_batch", () => ({
          result: { tasks: createdTasks, keyToTaskId: Object.fromEntries(keyToId.entries()) },
          applyProjections: () => {
            for (const task of createdTasks) {
              ctx.db.upsertTask(task);
            }
          },
          events: [
            ...createdTasks.map((task) => ({
              topic: `project:${project.id}:board` as SubscriptionTopic,
              eventType: "task.created",
              payload: task,
            })),
            {
              topic: `project:${project.id}:board`,
              eventType: "board.updated",
              payload: ctx.getProjectBoardSnapshot(project.id),
            },
          ],
          effects: [],
        }));

        ctx.autonomyLoop.attachTasks(
          project.id,
          createdTasks.map((t) => t.id),
        );

        return {
          tasks: createdTasks,
          keyToTaskId: Object.fromEntries(keyToId.entries()),
        };
      }
      case "bf_task_update": {
        const taskId = typeof args.taskId === "string" ? args.taskId.trim() : "";
        if (!taskId) throw new Error("taskId_required");
        const existing = ctx.db.getTask(taskId);
        if (!existing) throw new Error(`Task not found: ${taskId}`);
        if (existing.projectId !== project.id) throw new Error("task_project_mismatch");
        return commitTaskUpdate(ctx, existing, args, false);
      }
      case "bf_choice_card_present": {
        const title = typeof args.title === "string" ? args.title.trim() : "";
        const prompt = typeof args.prompt === "string" ? args.prompt.trim() : "";
        const rawOptions = Array.isArray(args.options) ? args.options : [];
        if (!title || !prompt || rawOptions.length < 2) {
          throw new Error("invalid_choice_card_args");
        }
        const parsed = RpcCommandSchema.parse({
          commandId: newId("cmd"),
          type: "choice_card.create",
          projectId: project.id,
          agentId: pmAgent.id,
          title,
          prompt,
          category: typeof args.category === "string" && args.category.trim() ? args.category.trim() : "design",
          multiSelect: Boolean(args.multiSelect),
          options: rawOptions,
        });
        return ctx.executeCommand(parsed);
      }
      case "bf_design_sprint_start": {
        return ctx.executeCommand({
          commandId: newId("cmd"),
          type: "design_sprint.start",
          projectId: project.id,
          title: typeof args.title === "string" && args.title.trim() ? args.title.trim() : undefined,
        });
      }
      case "bf_bot_spawn": {
        const botName = typeof args.name === "string" ? args.name.trim() : "";
        if (!botName) throw new Error("bot_name_required");
        const autonomyLevel =
          args.autonomyLevel !== undefined ? AutonomyLevelSchema.parse(args.autonomyLevel) : undefined;
        const res = ctx.executeCommand({
          commandId: newId("cmd"),
          type: "bot.spawn",
          projectId: project.id,
          name: botName,
          scope: "peer",
          provider: typeof args.provider === "string" && args.provider.trim() ? args.provider.trim() : undefined,
          model: typeof args.model === "string" && args.model.trim() ? args.model.trim() : undefined,
          autonomyLevel,
        }) as { agent: AgentRecord };

        if (typeof args.role === "string" && args.role.trim()) {
          const cleanRole = ctx.scrubber.scrub(args.role.trim());
          ctx.db.runAtomicWrite(() => {
            ctx.db.updateAgentStatus(res.agent.id, res.agent.status, {
              lastSummary: `Role: ${cleanRole.slice(0, 70)}`,
            });
          });
          res.agent = ctx.db.getAgent(res.agent.id) ?? res.agent;
        }
        return res;
      }
      case "bf_task_dispatch": {
        const taskId = typeof args.taskId === "string" ? args.taskId.trim() : "";
        if (!taskId) throw new Error("taskId_required");
        const task = ctx.db.getTask(taskId);
        if (!task) throw new Error(`Task not found: ${taskId}`);
        if (task.projectId !== project.id) throw new Error("task_project_mismatch");

        const unmetDeps = (task.dependsOn ?? []).filter((depId) => {
          const dep = ctx.db.getTask(depId);
          return !dep || (dep.status !== "verified" && dep.status !== "merged");
        });
        if (unmetDeps.length > 0) {
          throw new Error(`task_dependencies_unmet:${unmetDeps.join(",")}`);
        }

        const autonomous =
          typeof args.autonomous === "boolean" ? args.autonomous : ctx.autonomyLoop.hasActiveGoal(project.id);
        return ctx.executeCommand({
          commandId: newId("cmd"),
          type: "task.dispatch",
          projectId: project.id,
          taskId: task.id,
          agentId: typeof args.agentId === "string" && args.agentId.trim() ? args.agentId.trim() : undefined,
          autonomous,
        });
      }
      case "bf_bot_message": {
        const agentId = typeof args.agentId === "string" ? args.agentId.trim() : "";
        const rawMsg = typeof args.message === "string" ? args.message.trim() : "";
        if (!agentId || !rawMsg) throw new Error("agentId_and_message_required");
        const bot = ctx.db.getAgent(agentId);
        if (!bot) throw new Error(`Agent not found: ${agentId}`);
        if (bot.projectId !== project.id) throw new Error("agent_project_mismatch");
        if (bot.scope !== "peer" && bot.scope !== "sidekick") {
          throw new Error(`agent_invalid_scope:${bot.scope}`);
        }
        if (bot.status === "stopped" || bot.status === "paused") {
          throw new Error(`agent_unavailable:${bot.status}`);
        }
        if (!bot.activeSessionId) throw new Error("agent_session_missing");

        const cleanMessage = ctx.scrubber.scrub(rawMsg);
        const item: TimelineItem = {
          id: newId("msg"),
          agentId: bot.id,
          sessionId: bot.activeSessionId,
          seq: 0,
          kind: "steer",
          role: "user",
          title: "Team Lead Message",
          content: cleanMessage,
          createdAt: Date.now(),
        };

        return ctx.core.commitCommand(newId("cmd"), "bot.message", () => ({
          result: { queued: true, agentId: bot.id, messageId: item.id },
          applyProjections: () => {
            ctx.db.appendMessage(item);
            ctx.db.updateAgentStatus(bot.id, "working", {
              lastSummary: `PM guidance: ${cleanMessage.slice(0, 60)}`,
            });
          },
          events: [
            { topic: `bot:${bot.id}:timeline`, eventType: "timeline.item", payload: item },
            { topic: "global:status", eventType: "status.updated", payload: ctx.getQuietStatusProjection() },
          ],
          effects: [
            {
              effectType: "bot.message.turn",
              payload: { projectId: project.id, agentId: bot.id, message: cleanMessage, senderRole: "bot" },
            },
          ],
        }));
      }
      case "bf_task_verify_trigger": {
        const taskId = typeof args.taskId === "string" ? args.taskId.trim() : "";
        if (!taskId) throw new Error("taskId_required");
        const checks = Array.isArray(args.checks) ? args.checks.map((c) => String(c)) : undefined;
        return ctx.executeCommand({
          commandId: newId("cmd"),
          type: "task.verify",
          projectId: project.id,
          taskId,
          checks,
        });
      }
      case "bf_debate_resolve": {
        const debateId = typeof args.debateId === "string" ? args.debateId.trim() : "";
        const decision = typeof args.decision === "string" ? args.decision.trim() : "";
        if (!debateId || !decision) throw new Error("debateId_and_decision_required");
        const debate = ctx.db.getDebate(debateId);
        if (!debate) throw new Error(`Debate not found: ${debateId}`);
        if (debate.projectId !== project.id) throw new Error("debate_project_mismatch");
        return ctx.executeCommand({
          commandId: newId("cmd"),
          type: "debate.resolve",
          debateId,
          decision,
          resolvedByAgentId: pmAgent.id,
        });
      }
      case "bf_report_to_manager": {
        const rawStatus = typeof args.status === "string" ? args.status : "";
        if (rawStatus !== "milestone" && rawStatus !== "completed" && rawStatus !== "blocked") {
          throw new Error("invalid_report_status");
        }
        const status = rawStatus as "milestone" | "completed" | "blocked";
        const rawSummary = typeof args.summary === "string" ? args.summary.trim() : "";
        if (!rawSummary) throw new Error("summary_required");

        const cleanSummary = ctx.scrubber.scrub(rawSummary);
        const verifiedTaskIds = Array.isArray(args.verifiedTaskIds)
          ? args.verifiedTaskIds.map((id) => String(id).trim()).filter(Boolean)
          : [];
        const blockedReasons = Array.isArray(args.blockedReasons)
          ? args.blockedReasons.map((r) => ctx.scrubber.scrub(String(r).trim())).filter(Boolean)
          : [];

        const goalCtx = ctx.autonomyLoop.markGoalReported(project.id, status);
        const reportContent = [
          `Team Lead Report (${project.name} / ${status.toUpperCase()})`,
          `Summary: ${cleanSummary}`,
          verifiedTaskIds.length > 0 ? `Verified Tasks: ${verifiedTaskIds.join(", ")}` : "",
          blockedReasons.length > 0 ? `Blocked Reasons: ${blockedReasons.join("; ")}` : "",
        ]
          .filter(Boolean)
          .join("\n");

        try {
          await ctx.memory.ingestDocument({
            docId: `report:${project.id}:${Date.now()}`,
            namespace: "global",
            content: reportContent,
            instant: true,
          });
          await ctx.memory.ingestDocument({
            docId: `report:${project.id}:proj:${Date.now()}`,
            namespace: `project:${project.slug}`,
            content: reportContent,
            instant: true,
          });
        } catch {
          // Fail-open memory ingestion
        }

        const reportPayload = {
          projectId: project.id,
          projectName: project.name,
          pmAgentId: pmAgent.id,
          goalId: goalCtx?.goalId ?? null,
          status,
          summary: cleanSummary,
          verifiedTaskIds,
          blockedReasons,
          reportedAt: Date.now(),
        };

        return ctx.core.commitCommand(newId("cmd"), "pm.report_to_manager", () => ({
          result: { ok: true, ...reportPayload },
          applyProjections: () => {
            ctx.db.addInboxNotice(
              status === "blocked" ? "action" : "info",
              `${project.name} Team Lead reported '${status}': ${cleanSummary.slice(0, 120)}`,
              { projectId: project.id, agentId: pmAgent.id },
            );
          },
          events: [
            { topic: `project:${project.id}:board`, eventType: "goal.reported", payload: reportPayload },
            { topic: `project:${project.id}:board`, eventType: "board.updated", payload: ctx.getProjectBoardSnapshot(project.id) },
            { topic: "global:status", eventType: "status.updated", payload: ctx.getQuietStatusProjection() },
          ],
          effects: [
            {
              effectType: "meta.team_report",
              payload: reportPayload,
            },
          ],
        }));
      }
      default:
        throw new Error(`unknown_team_lead_tool:${name}`);
    }
  };
}

export function getMainManagerTools(ctx: MainManagerToolContext): {
  tools: ToolDefinition[];
  onToolCall: ToolCallExecutor;
} {
  return {
    tools: MAIN_MANAGER_TOOL_DEFS,
    onToolCall: createMainManagerToolExecutor(ctx),
  };
}

export function getTeamLeadTools(ctx: TeamLeadToolContext): {
  tools: ToolDefinition[];
  onToolCall: ToolCallExecutor;
} {
  return {
    tools: TEAM_LEAD_TOOL_DEFS,
    onToolCall: createTeamLeadToolExecutor(ctx),
  };
}
