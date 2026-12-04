/**
 * Lean stdio MCP Bridge server.
 *
 * Spawned by external ACP agents (`devin acp`, `opencode acp`) via
 * `session/new { mcpServers: [...] }`. Speaks line-delimited JSON-RPC 2.0
 * on stdin/stdout and forwards tool calls to the Bot Factory daemon's
 * `/api/mcp/*` HTTP endpoints.
 *
 * Contract: stdout carries ONLY JSON-RPC responses (one per line).
 * All diagnostics go to stderr.
 */

const PROTOCOL_VERSION = "2024-11-05";
const SERVER_NAME = "bot-factory-mcp-bridge";
const SERVER_VERSION = "0.1.0";

const DEFAULT_DAEMON_URL = "http://127.0.0.1:4310";
const DAEMON_FETCH_TIMEOUT_MS = 15_000;
export const DEFAULT_SUBAGENT_WAIT_MS = 60_000;

// --- Types ---

interface JsonRpcRequest {
  jsonrpc: "2.0";
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

interface JsonRpcError {
  code: number;
  message: string;
}

interface JsonRpcResponse {
  jsonrpc: "2.0";
  id: string | number | null;
  result?: unknown;
  error?: JsonRpcError;
}

export type BridgeScope = "global" | "project" | "peer" | "sidekick" | "verifier";

export interface BridgeConfig {
  daemonUrl: string;
  token: string;
  projectId: string;
  agentId: string;
  scope?: BridgeScope;
  engagementId?: string;
  allowedTools?: string[];
}

export interface McpToolPropertySchema {
  type: string | string[];
  description?: string;
  items?:
    | {
        type: string;
        properties?: Record<string, McpToolPropertySchema>;
        required?: string[];
      }
    | McpToolPropertySchema;
  properties?: Record<string, McpToolPropertySchema>;
  required?: string[];
  enum?: string[];
}

export interface McpToolDef {
  name: string;
  description: string;
  inputSchema: {
    type: "object";
    properties: Record<string, McpToolPropertySchema>;
    required?: string[];
  };
}

export type CallToolFn = (
  name: string,
  args: Record<string, unknown>,
) => Promise<unknown>;

// --- Tool catalog ---

export const MCP_TOOLS: McpToolDef[] = [
  {
    name: "bf_task_list",
    description:
      "List tasks for the project (optionally filtered by status).",
    inputSchema: {
      type: "object",
      properties: {
        status: {
          type: "string",
          enum: ["backlog", "ready", "claimed", "in_review", "verified", "merged", "blocked"],
          description: "Optional TaskStatus filter (backlog, ready, claimed, in_review, verified, merged, blocked).",
        },
      },
    },
  },
  {
    name: "bf_task_claim",
    description: "Atomically claim an available task for this agent.",
    inputSchema: {
      type: "object",
      properties: {
        taskId: {
          type: "string",
          description: "ID of the task to claim. If omitted, claims the highest-priority available task.",
        },
      },
    },
  },
  {
    name: "bf_task_update",
    description: "Update a task status.",
    inputSchema: {
      type: "object",
      properties: {
        taskId: { type: "string", description: "ID of the task to update." },
        status: {
          type: "string",
          enum: ["backlog", "ready", "claimed", "in_review", "verified", "merged", "blocked"],
          description: "New TaskStatus value.",
        },
      },
      required: ["taskId"],
    },
  },
  {
    name: "bf_handoff_write",
    description: "Write or replace the handoff document for a task.",
    inputSchema: {
      type: "object",
      properties: {
        taskId: { type: "string", description: "ID of the task." },
        title: { type: "string", description: "Short handoff title (defaults to taskId)." },
        summary: { type: "string", description: "Summary of completed work and findings (markdown)." },
        content: { type: "string", description: "Legacy alias for summary (markdown)." },
        changedFiles: {
          type: "array",
          items: { type: "string" },
          description: "List of modified file paths.",
        },
        testsRun: {
          type: "array",
          items: { type: "string" },
          description: "List of test/check commands executed and their outcomes.",
        },
        notes: { type: "string", description: "Optional additional notes or caveats." },
      },
      required: ["taskId"],
    },
  },
  {
    name: "bf_memory_search",
    description: "Search project or global memory for relevant facts or decisions.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Search query text." },
        scope: {
          type: "string",
          enum: ["project", "global"],
          description: "Memory scope to search ('project' default or 'global').",
        },
        limit: {
          type: "number",
          description: "Maximum number of results to return (default 8).",
        },
      },
      required: ["query"],
    },
  },
  {
    name: "bf_fix_tasks_list",
    description: "List open fix tasks derived from annotations for the project.",
    inputSchema: {
      type: "object",
      properties: {},
    },
  },
  {
    name: "bf_fix_task_resolve",
    description: "Resolve a fix task or annotation (marks annotation resolved_pending_review).",
    inputSchema: {
      type: "object",
      properties: {
        annotationId: { type: "string", description: "ID of the annotation to resolve." },
        taskId: { type: "string", description: "ID of the linked fix task (used if annotationId is omitted)." },
        resolution: { type: "string", description: "Resolution summary note." },
      },
    },
  },
  {
    name: "bf_debate_post",
    description: "Post a position message to an active debate.",
    inputSchema: {
      type: "object",
      properties: {
        debateId: { type: "string", description: "ID of the debate to post to." },
        position: { type: "string", description: "Position statement (max 4000 chars)." },
        evidence: { type: "string", description: "Optional supporting evidence for the position." },
      },
      required: ["debateId", "position"],
    },
  },
  {
    name: "bf_subagent_spawn",
    description: "Spawn a depth-1 sidekick subagent to assist the current peer bot (readonly analysis or isolated code worktree).",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Short human-readable name for the subagent." },
        role: { type: "string", description: "Optional specialty role description (e.g. researcher, tester, refactorer)." },
        mode: {
          type: "string",
          enum: ["readonly", "code"],
          description: "'readonly' shares parent worktree at spec autonomy; 'code' uses an isolated child worktree.",
        },
        prompt: { type: "string", description: "Initial assignment prompt for the subagent." },
        provider: { type: "string", description: "Optional provider override." },
        model: { type: "string", description: "Optional model override (requires provider)." },
      },
      required: ["name", "prompt"],
    },
  },
  {
    name: "bf_subagent_status",
    description: "Get status and latest summary/output for one subagent or all subagents spawned by this bot.",
    inputSchema: {
      type: "object",
      properties: {
        subagentId: { type: "string", description: "Optional subagent ID; omit to list all subagents owned by this bot." },
      },
    },
  },
  {
    name: "bf_subagent_wait",
    description: "Wait until a subagent finishes its active turn or timeoutMs elapses.",
    inputSchema: {
      type: "object",
      properties: {
        subagentId: { type: "string", description: "ID of the subagent to wait for." },
        timeoutMs: { type: "number", description: "Maximum milliseconds to wait (default 60000)." },
      },
      required: ["subagentId"],
    },
  },
  {
    name: "bf_subagent_message",
    description: "Send a follow-up instruction or question to an existing subagent.",
    inputSchema: {
      type: "object",
      properties: {
        subagentId: { type: "string", description: "ID of the subagent to message." },
        message: { type: "string", description: "Follow-up prompt/message for the subagent." },
      },
      required: ["subagentId", "message"],
    },
  },
  {
    name: "bf_subagent_kill",
    description: "Terminate a subagent and clean up its child worktree if any.",
    inputSchema: {
      type: "object",
      properties: {
        subagentId: { type: "string", description: "ID of the subagent to stop." },
      },
      required: ["subagentId"],
    },
  },
  {
    name: "bf_subagent_apply_patch",
    description: "Extract changes from a finished 'code' subagent's child worktree, apply them cleanly to the parent worktree, and clean up.",
    inputSchema: {
      type: "object",
      properties: {
        subagentId: { type: "string", description: "ID of the 'code' subagent whose patch should be applied." },
      },
      required: ["subagentId"],
    },
  },
  {
    name: "bf_annotations_list",
    description: "List annotations for the project (optionally filtered by status). Read-only.",
    inputSchema: {
      type: "object",
      properties: {
        status: { type: "string", description: "Optional annotation status filter (e.g. open, in_progress, resolved_pending_review)." },
      },
    },
  },
  {
    name: "bf_debate_list",
    description: "List debates for the project, or fetch one debate with its messages when debateId is given. Read-only.",
    inputSchema: {
      type: "object",
      properties: {
        debateId: { type: "string", description: "Optional debate ID; returns that debate and its messages." },
      },
    },
  },
  {
    name: "bf_skill_list",
    description: "List available skills (slug, name, description, category). Read-only.",
    inputSchema: {
      type: "object",
      properties: {
        category: { type: "string", description: "Optional category filter." },
        enabledOnly: { type: "boolean", description: "Only enabled skills (default true)." },
      },
    },
  },
  {
    name: "bf_skill_read",
    description: "Read the full SKILL.md content of an enabled skill by slug. Read-only.",
    inputSchema: {
      type: "object",
      properties: {
        slug: { type: "string", description: "Skill slug." },
      },
      required: ["slug"],
    },
  },
  {
    name: "bf_codemode_query",
    description:
      "Run a short confined JavaScript program that composes read-only bf_* tools (tools.bf_task_list, tools.bf_memory_search, tools.bf_annotations_list, tools.bf_debate_list, tools.bf_subagent_status, tools.bf_skill_list, tools.bf_skill_read) in one call. Hard limits: 5s, 32 tool calls, 64KB output. Read-only; cannot mutate state.",
    inputSchema: {
      type: "object",
      properties: {
        code: { type: "string", description: "Program source; `return` a JSON value. Example: return await tools.bf_task_list({ status: \"ready\" })" },
      },
      required: ["code"],
    },
  },
];

export const PEER_EXTRA_MCP_TOOLS: McpToolDef[] = [
  {
    name: "bf_task_request",
    description: "Request a new follow-up or prerequisite task on the team board (queued as pending_triage for Team Lead).",
    inputSchema: {
      type: "object",
      properties: {
        title: { type: "string", description: "Short title for the requested task." },
        specMd: { type: "string", description: "Detailed markdown specification and rationale." },
        priority: { type: "number", description: "Priority 1 (highest) to 5 (default 3)." },
        dependsOn: { type: "array", items: { type: "string" }, description: "Optional existing task IDs this request depends on." },
      },
      required: ["title"],
    },
  },
  {
    name: "bf_task_complete",
    description: "Mark an assigned task completed (recording handoff summary and triggering verification/evolution).",
    inputSchema: {
      type: "object",
      properties: {
        taskId: { type: "string", description: "ID of the task to mark completed." },
        summary: { type: "string", description: "Concise completion summary." },
        handoffPath: { type: "string", description: "Optional handoff markdown path." },
      },
      required: ["taskId"],
    },
  },
  {
    name: "bf_bot_memory_read",
    description: "Read this bot's own curated BOT_MEMORY.md (L1) and private bot:<profileId> memory facts (L2). Read-only.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Optional search query within bot:<profileId> memory." },
        limit: { type: "number", description: "Maximum number of facts to return (default 8)." },
      },
    },
  },
  {
    name: "bf_bot_memory_write",
    description: "Record a durable personal lesson into this bot's BOT_MEMORY.md and bot:<profileId> memory namespace (security-scanned).",
    inputSchema: {
      type: "object",
      properties: {
        content: { type: "string", description: "Concise lesson or fact to remember." },
        mode: { type: "string", enum: ["both", "l1", "fact"], description: "Where to store the entry (default 'both')." },
        kind: { type: "string", enum: ["fact", "preference", "decision", "episode"], description: "Memory fact kind (default 'fact')." },
        entity: { type: "string", description: "Optional entity tag (default 'self')." },
        isStatic: { type: "boolean", description: "Whether to include in Always-On static profile." },
      },
      required: ["content"],
    },
  },
];

export const MAIN_MANAGER_MCP_TOOLS: McpToolDef[] = [
  {
    name: "bf_projects_list",
    description: "List all managed Bot-Factory projects with status, paths, and verification checks.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "bf_project_create",
    description: "Provision a new Bot-Factory project workspace, git repository, and Engineering Team Lead.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string", description: "Project display name." },
        slug: { type: "string", description: "Optional short slug." },
        externalRepoPath: { type: "string", description: "Optional existing local Git repo path to manage." },
        seedDemoArtifacts: { type: "boolean", description: "Whether to seed starter preview artifacts (default true)." },
      },
      required: ["name"],
    },
  },
  {
    name: "bf_team_delegate",
    description: "Delegate a high-level engineering goal to a project's Engineering Team Lead with autonomous tracking.",
    inputSchema: {
      type: "object",
      properties: {
        projectId: { type: "string", description: "Project ID or slug." },
        goal: { type: "string", description: "Clear goal description and acceptance criteria." },
        autonomyLevel: { type: "string", enum: ["spec", "low", "medium", "high"] },
        reasoningEffort: { type: "string", enum: ["low", "medium", "high", "max"] },
      },
      required: ["projectId", "goal"],
    },
  },
  {
    name: "bf_team_status",
    description: "Get live status of Team Lead, peer bots, subagents, tasks/DAG, goals, verifications, debates, and inbox notices.",
    inputSchema: {
      type: "object",
      properties: {
        projectId: { type: "string", description: "Optional project ID or slug filter." },
      },
    },
  },
  {
    name: "bf_config_get",
    description: "Read scrubbed Bot-Factory runtime configuration (providers, models, routing defaults, hub host/port, memory and autonomy guardrails).",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "bf_config_update",
    description: "Hot-reload hub configuration (providers, routing defaults, memory, guardrails) and/or set a per-project routing override.",
    inputSchema: {
      type: "object",
      properties: {
        patch: { type: "object", description: "Optional partial HubConfig JSON patch object to merge and hot-reload." },
        projectRoutingOverride: {
          type: "object",
          description: "Optional per-project intent routing override.",
          properties: {
            projectId: { type: "string", description: "Project ID or slug." },
            intent: { type: "string", description: "Routing intent name." },
            provider: { type: "string", description: "Configured provider ID." },
            model: { type: "string", description: "Configured model key or ID." },
          },
          required: ["projectId", "intent", "provider", "model"],
        },
      },
    },
  },
  {
    name: "bf_bot_spawn",
    description: "Spawn a new project, peer, sidekick, or verifier bot inside a project.",
    inputSchema: {
      type: "object",
      properties: {
        projectId: { type: "string", description: "Project ID or slug." },
        name: { type: "string", description: "Bot display name." },
        scope: { type: "string", enum: ["project", "peer", "sidekick", "verifier"], description: "Agent scope (default 'peer')." },
        provider: { type: "string" },
        model: { type: "string" },
        autonomyLevel: { type: "string", enum: ["spec", "low", "medium", "high"] },
        reasoningEffort: { type: "string", enum: ["low", "medium", "high", "max"] },
        taskId: { type: "string" },
        parentAgentId: { type: "string" },
      },
      required: ["projectId", "name"],
    },
  },
  {
    name: "bf_bot_update_model",
    description: "Switch an existing bot (or the Meta-Orchestrator) to a configured provider and model.",
    inputSchema: {
      type: "object",
      properties: {
        agentId: { type: "string", description: "Target agent ID or name." },
        projectId: { type: "string", description: "Optional project ID or slug when identifying a bot by name." },
        provider: { type: "string", description: "Configured provider ID." },
        model: { type: "string", description: "Configured model key or ID." },
      },
      required: ["agentId", "provider", "model"],
    },
  },
  {
    name: "bf_bot_message",
    description: "Send a direct orchestrator message into a target project bot's timeline and trigger its turn.",
    inputSchema: {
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
    inputSchema: {
      type: "object",
      properties: {
        projectId: { type: "string", description: "Project ID or slug." },
        status: { type: "string", enum: ["backlog", "ready", "claimed", "in_review", "verified", "merged", "blocked"] },
      },
      required: ["projectId"],
    },
  },
  {
    name: "bf_task_create",
    description: "Create a task on a project's board with optional priority and DAG dependencies.",
    inputSchema: {
      type: "object",
      properties: {
        projectId: { type: "string", description: "Project ID or slug." },
        title: { type: "string", description: "Short task title." },
        specMd: { type: "string", description: "Detailed markdown specification." },
        priority: { type: "number", description: "Priority 1 (highest) to 5 (default 3)." },
        dependsOn: { type: "array", items: { type: "string" } },
      },
      required: ["projectId", "title"],
    },
  },
  {
    name: "bf_task_update",
    description: "Update a task's status, specification, priority, or assigned bot on the project board.",
    inputSchema: {
      type: "object",
      properties: {
        taskId: { type: "string" },
        projectId: { type: "string" },
        status: { type: "string", enum: ["backlog", "ready", "claimed", "in_review", "verified", "merged", "blocked"] },
        specMd: { type: "string" },
        priority: { type: "number" },
        assignedAgentId: { type: ["string", "null"] },
      },
      required: ["taskId"],
    },
  },
  {
    name: "bf_task_dispatch",
    description: "Dispatch a ready task (with met dependencies) to an idle or auto-spawned bot.",
    inputSchema: {
      type: "object",
      properties: {
        projectId: { type: "string" },
        taskId: { type: "string" },
        agentId: { type: "string" },
        autonomous: { type: "boolean" },
      },
      required: ["projectId", "taskId"],
    },
  },
  {
    name: "bf_memory_search",
    description: "Search global or project hybrid memory (vector + FTS5 + graph).",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string" },
        scope: { type: "string" },
        projectId: { type: "string" },
        limit: { type: "number" },
      },
      required: ["query"],
    },
  },
  {
    name: "bf_memory_remember",
    description: "Persist a durable fact, preference, decision, or episode into live memory.",
    inputSchema: {
      type: "object",
      properties: {
        factText: { type: "string" },
        kind: { type: "string", enum: ["fact", "preference", "decision", "episode"] },
        entity: { type: "string" },
        isStatic: { type: "boolean" },
        scope: { type: "string" },
        projectId: { type: "string" },
      },
      required: ["factText", "kind"],
    },
  },
  {
    name: "bf_memory_update_l1",
    description: "Update an L1 curated memory markdown file ('user', 'global', or 'project').",
    inputSchema: {
      type: "object",
      properties: {
        target: { type: "string", enum: ["user", "global", "project"] },
        projectId: { type: "string" },
        content: { type: "string" },
      },
      required: ["target", "content"],
    },
  },
  {
    name: "bf_memory_forget",
    description: "Mark a memory fact as forgotten with an audit reason.",
    inputSchema: {
      type: "object",
      properties: {
        factId: { type: "string" },
        reason: { type: "string" },
      },
      required: ["factId", "reason"],
    },
  },
  {
    name: "bf_repo_tree",
    description: "List a project repository file tree (strictly read-only, sensitive files redacted/excluded).",
    inputSchema: {
      type: "object",
      properties: {
        projectId: { type: "string" },
        maxDepth: { type: "number" },
      },
    },
  },
  {
    name: "bf_repo_read",
    description: "Read a file inside a project repository (strictly read-only with optional 1-based line range).",
    inputSchema: {
      type: "object",
      properties: {
        projectId: { type: "string" },
        path: { type: "string" },
        startLine: { type: "number" },
        endLine: { type: "number" },
      },
      required: ["path"],
    },
  },
  {
    name: "bf_repo_diff",
    description: "Inspect git diff for a project repository or a specific bot worktree (strictly read-only).",
    inputSchema: {
      type: "object",
      properties: {
        projectId: { type: "string" },
        agentId: { type: "string" },
      },
    },
  },
  {
    name: "bf_artifact_write",
    description: "Write a UTF-8 artifact (.md, .txt, .json, .svg) strictly inside plans/, artifacts/, or handoffs/ of a project.",
    inputSchema: {
      type: "object",
      properties: {
        projectId: { type: "string" },
        path: { type: "string" },
        content: { type: "string" },
      },
      required: ["path", "content"],
    },
  },
  {
    name: "bf_schedule_create",
    description: "Create a scheduled recurring cron or one-shot mission trigger for a project.",
    inputSchema: {
      type: "object",
      properties: {
        projectId: { type: "string" },
        name: { type: "string" },
        kind: { type: "string", enum: ["cron", "once"] },
        cronExpr: { type: "string" },
        runAt: { type: "number" },
        timezone: { type: "string" },
        misfirePolicy: { type: "string", enum: ["skip", "run_once_latest", "catch_up_bounded"] },
        overlapPolicy: { type: "string", enum: ["skip_if_running", "queue", "cancel_prev"] },
        maxCatchUpRuns: { type: "number" },
        crewId: { type: "string" },
        blueprintId: { type: "string" },
        promptTemplate: { type: "string" },
        budgetUsd: { type: "number" },
      },
      required: ["projectId", "name", "kind", "promptTemplate"],
    },
  },
  {
    name: "bf_schedule_list",
    description: "List scheduled missions (optionally filtered by projectId).",
    inputSchema: {
      type: "object",
      properties: {
        projectId: { type: "string" },
      },
    },
  },
  {
    name: "bf_schedule_pause",
    description: "Pause or resume a schedule.",
    inputSchema: {
      type: "object",
      properties: {
        scheduleId: { type: "string" },
        paused: { type: "boolean" },
      },
      required: ["scheduleId"],
    },
  },
  {
    name: "bf_schedule_delete",
    description: "Delete a schedule.",
    inputSchema: {
      type: "object",
      properties: {
        scheduleId: { type: "string" },
      },
      required: ["scheduleId"],
    },
  },
  {
    name: "bf_quick_run",
    description: "Dispatch a single-bot Quick Lane mission in an isolated worktree with budget cap, blast-radius guard, and blind verification.",
    inputSchema: {
      type: "object",
      properties: {
        projectId: { type: "string" },
        goal: { type: "string" },
        profileId: { type: "string" },
        provider: { type: "string" },
        model: { type: "string" },
        autonomyLevel: { type: "string", enum: ["spec", "low", "medium", "high"] },
        reasoningEffort: { type: "string", enum: ["low", "medium", "high", "max"] },
        budgetUsd: { type: "number" },
      },
      required: ["projectId", "goal"],
    },
  },
  {
    name: "bf_blueprint_spawn",
    description: "Spawn a 4-tier Crew/Blueprint mission with DAG validation, Team PM authority, worktree isolation, budget cap, and failure policy.",
    inputSchema: {
      type: "object",
      properties: {
        projectId: { type: "string" },
        goal: { type: "string" },
        blueprintId: { type: "string" },
        crewId: { type: "string" },
        budgetUsd: { type: "number" },
        failurePolicy: { type: "string", enum: ["fail_mission", "degrade_partial", "retry_then_escalate"] },
        autonomyLevel: { type: "string", enum: ["spec", "low", "medium", "high"] },
        reasoningEffort: { type: "string", enum: ["low", "medium", "high", "max"] },
        tasks: {
          type: "array",
          items: {
            type: "object",
            properties: {
              key: { type: "string" },
              title: { type: "string" },
              specMd: { type: "string" },
              priority: { type: "number" },
              dependsOnKeys: { type: "array", items: { type: "string" } },
              profileId: { type: "string" },
              ownedPaths: { type: "array", items: { type: "string" } },
              doneConditions: { type: "array", items: { type: "string" } },
              verificationPlan: { type: "string" },
              failurePolicy: { type: "string", enum: ["fail_mission", "degrade_partial", "retry_then_escalate"] },
            },
            required: ["key", "title", "specMd", "doneConditions"],
          },
        },
      },
      required: ["projectId", "goal"],
    },
  },
  {
    name: "bf_profile_create",
    description: "Create a persistent BotProfile with role, purpose, optional tool allowlist, and bound skills.",
    inputSchema: {
      type: "object",
      properties: {
        name: { type: "string" },
        role: { type: "string" },
        description: { type: "string" },
        purpose: { type: "string" },
        scope: { type: "string", enum: ["global", "project", "peer", "sidekick", "verifier"] },
        defaultProvider: { type: "string" },
        defaultModel: { type: "string" },
        autonomyLevel: { type: "string", enum: ["spec", "low", "medium", "high"] },
        reasoningEffort: { type: "string", enum: ["low", "medium", "high", "max"] },
        systemPromptSuffix: { type: "string" },
        allowedTools: { type: "array", items: { type: "string" } },
        boundSkillIds: { type: "array", items: { type: "string" } },
        sealOrder: { type: "string", enum: ["nous", "octal", "round", "draft"] },
        sealSvgPath: { type: "string" },
      },
      required: ["name", "role"],
    },
  },
  {
    name: "bf_profile_list",
    description: "List all reusable BotProfiles with performance stats and bound skills. Read-only.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "bf_profile_update",
    description: "Update an existing BotProfile's role, purpose, prompt suffix, model defaults, allowedTools, or bound skills.",
    inputSchema: {
      type: "object",
      properties: {
        profileId: { type: "string" },
        name: { type: "string" },
        role: { type: "string" },
        description: { type: "string" },
        purpose: { type: "string" },
        scope: { type: "string", enum: ["global", "project", "peer", "sidekick", "verifier"] },
        defaultProvider: { type: ["string", "null"] },
        defaultModel: { type: ["string", "null"] },
        autonomyLevel: { type: "string", enum: ["spec", "low", "medium", "high"] },
        reasoningEffort: { type: "string", enum: ["low", "medium", "high", "max"] },
        systemPromptSuffix: { type: ["string", "null"] },
        allowedTools: { type: ["array", "null"], items: { type: "string" } },
        boundSkillIds: { type: "array", items: { type: "string" } },
        sealOrder: { type: "string", enum: ["nous", "octal", "round", "draft"] },
        sealSvgPath: { type: ["string", "null"] },
      },
      required: ["profileId"],
    },
  },
  {
    name: "bf_crew_create",
    description: "Create a reusable Crew template composed of BotProfile members and an optional lead profile.",
    inputSchema: {
      type: "object",
      properties: {
        projectId: { type: "string" },
        name: { type: "string" },
        description: { type: "string" },
        leadProfileId: { type: "string" },
        members: {
          type: "array",
          items: {
            type: "object",
            properties: {
              profileId: { type: "string" },
              roleLabel: { type: "string" },
              count: { type: "number" },
            },
            required: ["profileId"],
          },
        },
        defaultFailurePolicy: { type: "string", enum: ["retry_then_escalate", "degrade_partial", "fail_mission"] },
        defaultBudgetUsd: { type: "number" },
      },
      required: ["name", "members"],
    },
  },
  {
    name: "bf_crew_list",
    description: "List reusable Crew templates (optionally filtered by projectId). Read-only.",
    inputSchema: {
      type: "object",
      properties: {
        projectId: { type: "string" },
      },
    },
  },
  {
    name: "bf_crew_update",
    description: "Update an existing Crew template's members, lead profile, or policies.",
    inputSchema: {
      type: "object",
      properties: {
        crewId: { type: "string" },
        projectId: { type: ["string", "null"] },
        name: { type: "string" },
        description: { type: "string" },
        leadProfileId: { type: ["string", "null"] },
        members: {
          type: "array",
          items: {
            type: "object",
            properties: {
              profileId: { type: "string" },
              roleLabel: { type: "string" },
              count: { type: "number" },
            },
            required: ["profileId"],
          },
        },
        defaultFailurePolicy: { type: "string", enum: ["retry_then_escalate", "degrade_partial", "fail_mission"] },
        defaultBudgetUsd: { type: ["number", "null"] },
      },
      required: ["crewId"],
    },
  },
  {
    name: "bf_team_assign",
    description: "Assign a Crew (or ad-hoc team) as a fresh-context Engagement on a project (primary, reviewer, or parallel).",
    inputSchema: {
      type: "object",
      properties: {
        projectId: { type: "string" },
        engagementId: { type: "string" },
        crewId: { type: ["string", "null"] },
        name: { type: "string" },
        role: { type: "string", enum: ["primary", "reviewer", "parallel"] },
        leadAgentId: { type: ["string", "null"] },
        worktreePrefix: { type: ["string", "null"] },
        allowPeerDirectComplete: { type: "boolean" },
      },
      required: ["projectId", "name"],
    },
  },
  {
    name: "bf_team_list",
    description: "List project team engagements (optionally filtered by projectId). Read-only.",
    inputSchema: {
      type: "object",
      properties: {
        projectId: { type: "string" },
      },
    },
  },
  {
    name: "bf_team_cross_check",
    description: "Trigger a blind cross-team audit comparing a builder engagement's artifacts/diff via an independent reviewer team.",
    inputSchema: {
      type: "object",
      properties: {
        projectId: { type: "string" },
        builderEngagementId: { type: "string" },
        reviewerEngagementId: { type: "string" },
        scopeSummary: { type: "string" },
      },
      required: ["projectId", "builderEngagementId"],
    },
  },
  {
    name: "bf_bot_feedback",
    description: "Record structured feedback on a BotProfile (and optionally trigger safe BotEvolution).",
    inputSchema: {
      type: "object",
      properties: {
        profileId: { type: "string" },
        agentId: { type: "string" },
        projectId: { type: "string" },
        engagementId: { type: "string" },
        taskId: { type: "string" },
        rating: { type: "string", enum: ["positive", "constructive", "corrective"] },
        feedbackMd: { type: "string" },
        applyEvolution: { type: "boolean" },
      },
      required: ["rating", "feedbackMd"],
    },
  },
  {
    name: "bf_bot_new_context",
    description: "Reset a bot's live context window (fresh session generation) while preserving its BOT_MEMORY.md and skills.",
    inputSchema: {
      type: "object",
      properties: {
        agentId: { type: "string" },
        preserveSummary: { type: "boolean" },
        reason: { type: "string" },
      },
      required: ["agentId"],
    },
  },
];

export const TEAM_LEAD_MCP_TOOLS: McpToolDef[] = [
  {
    name: "bf_repo_tree",
    description: "List the project repository file tree (strictly read-only, sensitive files redacted/excluded).",
    inputSchema: {
      type: "object",
      properties: {
        maxDepth: { type: "number" },
      },
    },
  },
  {
    name: "bf_repo_read",
    description: "Read a file inside the project repository (strictly read-only with optional 1-based line range).",
    inputSchema: {
      type: "object",
      properties: {
        path: { type: "string" },
        startLine: { type: "number" },
        endLine: { type: "number" },
      },
      required: ["path"],
    },
  },
  {
    name: "bf_repo_diff",
    description: "Inspect git diff for the project repository or a specific bot worktree.",
    inputSchema: {
      type: "object",
      properties: {
        agentId: { type: "string" },
      },
    },
  },
  {
    name: "bf_task_create_batch",
    description: "Create a DAG batch of tasks with mapped dependency keys in one atomic operation.",
    inputSchema: {
      type: "object",
      properties: {
        tasks: {
          type: "array",
          items: {
            type: "object",
            properties: {
              key: { type: "string" },
              title: { type: "string" },
              specMd: { type: "string" },
              priority: { type: "number" },
              dependsOnKeys: { type: "array", items: { type: "string" } },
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
    inputSchema: {
      type: "object",
      properties: {
        taskId: { type: "string" },
        status: { type: "string", enum: ["backlog", "ready", "claimed", "in_review", "verified", "merged", "blocked"] },
        specMd: { type: "string" },
        priority: { type: "number" },
      },
      required: ["taskId"],
    },
  },
  {
    name: "bf_bot_spawn",
    description: "Spawn a new peer coding bot with its own isolated Git worktree in this project.",
    inputSchema: {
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
    inputSchema: {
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
    inputSchema: {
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
    inputSchema: {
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
    inputSchema: {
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
    inputSchema: {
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
  {
    name: "bf_task_triage_request",
    description: "Approve or reject a peer-requested backlog task (optionally assigning it to a bot).",
    inputSchema: {
      type: "object",
      properties: {
        taskId: { type: "string" },
        decision: { type: "string", enum: ["approved", "rejected"] },
        triageNote: { type: "string" },
        assignAgentId: { type: "string" },
      },
      required: ["taskId", "decision"],
    },
  },
  {
    name: "bf_bot_spawn_from_profile",
    description: "Spawn a bot in this project bound to a reusable BotProfile (inheriting BOT_MEMORY.md, skills, and tool policy).",
    inputSchema: {
      type: "object",
      properties: {
        profileId: { type: "string" },
        name: { type: "string" },
        scope: { type: "string", enum: ["project", "peer", "sidekick", "verifier"] },
        engagementId: { type: "string" },
        taskId: { type: "string" },
        provider: { type: "string" },
        model: { type: "string" },
        autonomyLevel: { type: "string", enum: ["spec", "low", "medium", "high"] },
        reasoningEffort: { type: "string", enum: ["low", "medium", "high", "max"] },
      },
      required: ["profileId"],
    },
  },
  {
    name: "bf_bot_feedback",
    description: "Record Project Manager feedback on a BotProfile (and optionally trigger safe BotEvolution).",
    inputSchema: {
      type: "object",
      properties: {
        profileId: { type: "string" },
        agentId: { type: "string" },
        taskId: { type: "string" },
        rating: { type: "string", enum: ["positive", "constructive", "corrective"] },
        feedbackMd: { type: "string" },
        applyEvolution: { type: "boolean" },
      },
      required: ["rating", "feedbackMd"],
    },
  },
  {
    name: "bf_bot_new_context",
    description: "Reset a project bot's live context window (fresh session) while preserving its BOT_MEMORY.md and bound skills.",
    inputSchema: {
      type: "object",
      properties: {
        agentId: { type: "string" },
        preserveSummary: { type: "boolean" },
        reason: { type: "string" },
      },
      required: ["agentId"],
    },
  },
  {
    name: "bf_ask_main_agent",
    description: "Send a question or escalation from the Project Manager to the Main Managing Agent and trigger its live turn.",
    inputSchema: {
      type: "object",
      properties: {
        question: { type: "string" },
        context: { type: "string" },
        projectId: { type: "string" },
      },
      required: ["question"],
    },
  },
];

function dedupeTools(...lists: McpToolDef[][]): McpToolDef[] {
  const seen = new Set<string>();
  const out: McpToolDef[] = [];
  for (const list of lists) {
    for (const tool of list) {
      if (seen.has(tool.name)) continue;
      seen.add(tool.name);
      out.push(tool);
    }
  }
  return out;
}

export const CODING_MCP_TOOLS: McpToolDef[] = [
  {
    name: "bf_file_read",
    description: "Read a code/text file inside project/worktree.",
    inputSchema: {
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
    description: "Write or create a code/text file inside project/worktree.",
    inputSchema: {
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
    description: "Replace exact text in a code/text file.",
    inputSchema: {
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
    description: "Search text or regex across project/worktree files.",
    inputSchema: {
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
    description: "Show git branch and working tree status.",
    inputSchema: {
      type: "object",
      properties: { projectId: { type: "string" }, agentId: { type: "string" } },
    },
  },
  {
    name: "bf_git_diff",
    description: "Show git diff for project or worktree.",
    inputSchema: {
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
    description: "Stage safe paths and commit in project/worktree.",
    inputSchema: {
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
    description: "Run safe build/test shell command; risky ops escalate.",
    inputSchema: {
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
  {
    name: "bf_pm_message",
    description: "Send direct PM-to-PM handover to another team PM on this project.",
    inputSchema: {
      type: "object",
      properties: {
        targetEngagementId: { type: "string" },
        targetPmAgentId: { type: "string" },
        subject: { type: "string" },
        message: { type: "string" },
        triggerTurn: { type: "boolean" },
      },
      required: ["message"],
    },
  },
];

export const ALL_MCP_TOOLS: McpToolDef[] = dedupeTools(
  MCP_TOOLS,
  CODING_MCP_TOOLS,
  PEER_EXTRA_MCP_TOOLS,
  MAIN_MANAGER_MCP_TOOLS,
  TEAM_LEAD_MCP_TOOLS,
);

const VERIFIER_MCP_TOOL_NAMES = new Set([
  "bf_task_list",
  "bf_memory_search",
  "bf_fix_tasks_list",
  "bf_annotations_list",
  "bf_debate_list",
  "bf_subagent_status",
  "bf_skill_list",
  "bf_skill_read",
  "bf_codemode_query",
  "bf_bot_memory_read",
  "bf_bot_memory_write",
]);

const GLOBAL_SHARED_TOOL_NAMES = new Set([
  "bf_skill_list",
  "bf_skill_read",
  "bf_codemode_query",
  "bf_bot_memory_read",
  "bf_bot_memory_write",
]);

const READONLY_CODING_MCP_NAMES = new Set(["bf_file_read", "bf_file_search", "bf_git_status", "bf_git_diff"]);

export function getToolsForScope(scope: string, allowedTools?: string[]): McpToolDef[] {
  let scoped: McpToolDef[];
  switch (scope) {
    case "global":
      scoped = dedupeTools(
        MAIN_MANAGER_MCP_TOOLS,
        CODING_MCP_TOOLS.filter((t) => t.name !== "bf_pm_message"),
        MCP_TOOLS.filter((t) => GLOBAL_SHARED_TOOL_NAMES.has(t.name)),
        PEER_EXTRA_MCP_TOOLS.filter((t) => GLOBAL_SHARED_TOOL_NAMES.has(t.name)),
      );
      break;
    case "project":
      scoped = dedupeTools(TEAM_LEAD_MCP_TOOLS, CODING_MCP_TOOLS, MCP_TOOLS, PEER_EXTRA_MCP_TOOLS);
      break;
    case "peer":
    case "sidekick":
      scoped = dedupeTools(
        CODING_MCP_TOOLS.filter((t) => t.name !== "bf_pm_message"),
        MCP_TOOLS,
        PEER_EXTRA_MCP_TOOLS,
      );
      break;
    case "verifier":
      scoped = dedupeTools(CODING_MCP_TOOLS, MCP_TOOLS, PEER_EXTRA_MCP_TOOLS).filter(
        (t) => VERIFIER_MCP_TOOL_NAMES.has(t.name) || READONLY_CODING_MCP_NAMES.has(t.name),
      );
      break;
    default:
      scoped = dedupeTools(CODING_MCP_TOOLS.filter((t) => t.name !== "bf_pm_message"), MCP_TOOLS);
      break;
  }
  if (allowedTools && allowedTools.length > 0) {
    const allowSet = new Set(allowedTools);
    return scoped.filter((t) => allowSet.has(t.name));
  }
  return scoped;
}

const ALL_TOOL_NAMES = new Set(ALL_MCP_TOOLS.map((t) => t.name));

// --- Config parsing ---

function parseFlags(argv: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === undefined || !a.startsWith("--")) continue;
    const eq = a.indexOf("=");
    if (eq !== -1) {
      out[a.slice(2, eq)] = a.slice(eq + 1);
    } else {
      const value = argv[i + 1];
      if (value === undefined) break;
      out[a.slice(2)] = value;
      i++;
    }
  }
  return out;
}

const VALID_SCOPES = new Set<BridgeScope>(["global", "project", "peer", "sidekick", "verifier"]);

export function parseArgs(argv: string[]): Record<string, string> {
  return parseFlags(argv);
}

export function resolveConfig(argv: string[], env: Record<string, string | undefined>): BridgeConfig {
  const flags = parseFlags(argv);
  const rawScope = (flags.scope || env.BOT_FACTORY_SCOPE || "").trim();
  const scope = VALID_SCOPES.has(rawScope as BridgeScope) ? (rawScope as BridgeScope) : undefined;
  const engagementId = (flags.engagement || env.BOT_FACTORY_ENGAGEMENT_ID || "").trim() || undefined;
  const rawAllowed = (flags["allowed-tools"] || env.BOT_FACTORY_ALLOWED_TOOLS || "").trim();
  const allowedTools = rawAllowed
    ? rawAllowed.split(",").map((s) => s.trim()).filter(Boolean)
    : undefined;
  return {
    daemonUrl: flags["daemon-url"] || env.BOT_FACTORY_DAEMON_URL || DEFAULT_DAEMON_URL,
    token: flags.token || env.BOT_FACTORY_TOKEN || "",
    projectId: flags.project || env.BOT_FACTORY_PROJECT_ID || "",
    agentId: flags.agent || env.BOT_FACTORY_AGENT_ID || "",
    ...(scope ? { scope } : {}),
    ...(engagementId ? { engagementId } : {}),
    ...(allowedTools && allowedTools.length > 0 ? { allowedTools } : {}),
  };
}

// --- Pure JSON-RPC handling (unit-testable without a subprocess) ---

function textResult(text: string, isError: boolean): {
  content: Array<{ type: "text"; text: string }>;
  isError: boolean;
} {
  return { content: [{ type: "text", text }], isError };
}

export async function handleMcpJsonRpcRequest(
  req: unknown,
  callTool: CallToolFn,
  opts?: { scope?: string; allowedTools?: string[] },
): Promise<JsonRpcResponse | null> {
  if (req === null || typeof req !== "object" || Array.isArray(req)) {
    return {
      jsonrpc: "2.0",
      id: null,
      error: { code: -32600, message: "Invalid Request" },
    };
  }
  const r = req as JsonRpcRequest;
  const id = r.id ?? null;
  if (r.jsonrpc !== "2.0" || typeof r.method !== "string") {
    return id === null
      ? null
      : { jsonrpc: "2.0", id, error: { code: -32600, message: "Invalid Request" } };
  }

  // Notifications (no id) never produce a response.
  if (id === null) {
    return null;
  }

  const baseTools = opts?.scope ? getToolsForScope(opts.scope, opts.allowedTools) : MCP_TOOLS;
  const activeTools =
    !opts?.scope && opts?.allowedTools && opts.allowedTools.length > 0
      ? baseTools.filter((t) => opts.allowedTools?.includes(t.name))
      : baseTools;
  const allowedCallNames =
    opts?.scope || (opts?.allowedTools && opts.allowedTools.length > 0)
      ? new Set(activeTools.map((t) => t.name))
      : ALL_TOOL_NAMES;

  switch (r.method) {
    case "initialize":
      return {
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: { tools: {} },
          serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
        },
      };
    case "tools/list":
      return {
        jsonrpc: "2.0",
        id,
        result: {
          tools: activeTools.map((t) => ({
            name: t.name,
            description: t.description,
            inputSchema: t.inputSchema,
          })),
        },
      };
    case "tools/call": {
      const params = (r.params ?? {}) as { name?: unknown; arguments?: unknown };
      const name = params.name;
      if (typeof name !== "string" || !allowedCallNames.has(name)) {
        return {
          jsonrpc: "2.0",
          id,
          error: { code: -32602, message: `Unknown tool: ${String(name)}` },
        };
      }
      let args: Record<string, unknown> = {};
      if (params.arguments !== undefined && params.arguments !== null) {
        if (typeof params.arguments !== "object" || Array.isArray(params.arguments)) {
          return {
            jsonrpc: "2.0",
            id,
            error: { code: -32602, message: "Invalid tool arguments" },
          };
        }
        args = params.arguments as Record<string, unknown>;
      }
      try {
        const result = await callTool(name, args);
        const hasErrorField =
          Boolean(result) &&
          typeof result === "object" &&
          !Array.isArray(result) &&
          typeof (result as { error?: unknown }).error === "string" &&
          (result as { error: string }).error.trim().length > 0;
        return {
          jsonrpc: "2.0",
          id,
          result: textResult(typeof result === "string" ? result : JSON.stringify(result, null, 2), hasErrorField),
        };
      } catch (err) {
        return {
          jsonrpc: "2.0",
          id,
          result: textResult(
            err instanceof Error ? err.message : String(err),
            true,
          ),
        };
      }
    }
    default:
      return {
        jsonrpc: "2.0",
        id,
        error: { code: -32601, message: `Method not found: ${r.method}` },
      };
  }
}

export function createJsonRpcHandler(
  callTool: CallToolFn,
  opts?: { scope?: string; allowedTools?: string[] },
): (req: unknown) => Promise<JsonRpcResponse | null> {
  return (req: unknown) => handleMcpJsonRpcRequest(req, callTool, opts);
}

// --- Daemon HTTP client ---

export function computeMcpFetchTimeoutMs(name: string, args: Record<string, unknown>): number {
  const requestedWaitMs =
    name === "bf_subagent_wait"
      ? typeof args.timeoutMs === "number" && Number.isFinite(args.timeoutMs)
        ? Math.max(0, Math.min(300_000, args.timeoutMs))
        : DEFAULT_SUBAGENT_WAIT_MS
      : 0;
  return Math.max(DAEMON_FETCH_TIMEOUT_MS, requestedWaitMs + 5_000);
}

export function makeDaemonCallTool(config: BridgeConfig): CallToolFn {
  return async (name, args) => {
    const url = `${config.daemonUrl.replace(/\/+$/, "")}/api/mcp/${name}`;
    const fetchTimeoutMs = computeMcpFetchTimeoutMs(name, args);
    const projectId = config.scope === "global" ? (config.projectId || "") : config.projectId;
    let res: Response;
    try {
      res = await fetch(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-bf-token": config.token,
        },
        body: JSON.stringify({
          projectId,
          agentId: config.agentId,
          ...(config.engagementId ? { engagementId: config.engagementId } : {}),
          args,
        }),
        signal: AbortSignal.timeout(fetchTimeoutMs),
      });
    } catch (err) {
      throw new Error(
        `Daemon unreachable at ${url}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    const bodyText = await res.text();
    if (!res.ok) {
      throw new Error(`Daemon ${name} failed: HTTP ${res.status} ${bodyText}`);
    }
    try {
      return JSON.parse(bodyText);
    } catch {
      return bodyText;
    }
  };
}

// --- stdio loop ---

export function startStdioLoop(
  callTool: CallToolFn,
  opts?: { exitOnEnd?: boolean; scope?: string; allowedTools?: string[] },
): void {
  let buffer = "";
  const inFlight = new Set<Promise<void>>();
  const handleReq = createJsonRpcHandler(
    callTool,
    opts?.scope || opts?.allowedTools ? { scope: opts.scope, allowedTools: opts.allowedTools } : undefined,
  );

  const lineHandler = (line: string): void => {
    const trimmed = line.trim();
    if (!trimmed) return;
    let req: unknown;
    try {
      req = JSON.parse(trimmed);
    } catch {
      process.stderr.write(`mcpBridge: skipping non-JSON line: ${trimmed.slice(0, 200)}\n`);
      return;
    }
    const task = handleReq(req)
      .then((resp) => {
        if (resp !== null) {
          process.stdout.write(`${JSON.stringify(resp)}\n`);
        }
      })
      .catch((err: unknown) => {
        process.stderr.write(
          `mcpBridge: internal error handling request: ${err instanceof Error ? err.message : String(err)}\n`,
        );
      })
      .finally(() => {
        inFlight.delete(task);
      });
    inFlight.add(task);
  };

  const MAX_STDIN_BUFFER_BYTES = 8 * 1024 * 1024;
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk: string) => {
    buffer += chunk;
    if (buffer.length > MAX_STDIN_BUFFER_BYTES) {
      process.stderr.write("mcpBridge: stdin line exceeded 8MB limit; resetting buffer\n");
      buffer = "";
      return;
    }
    let nl: number;
    while ((nl = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, nl);
      buffer = buffer.slice(nl + 1);
      lineHandler(line);
    }
  });
  process.stdin.on("end", () => {
    void (async () => {
      if (buffer.trim()) {
        lineHandler(buffer);
        buffer = "";
      }
      const keepalive = inFlight.size > 0 ? setInterval(() => {}, 50) : null;
      try {
        while (inFlight.size > 0) {
          await Promise.allSettled([...inFlight]);
        }
        await new Promise<void>((resolveFlush) => {
          if (process.stdout.writableFinished) {
            resolveFlush();
            return;
          }
          process.stdout.write("", () => resolveFlush());
        });
      } finally {
        if (keepalive) clearInterval(keepalive);
      }
      process.stderr.write("mcpBridge: stdin closed, exiting\n");
      if (opts?.exitOnEnd) {
        process.exit(0);
      }
    })();
  });
  process.stdin.on("error", (err: Error) => {
    process.stderr.write(`mcpBridge: stdin error: ${err.message}\n`);
  });
}

// --- Entry point ---

if (import.meta.main) {
  const config = resolveConfig(process.argv.slice(2), process.env);
  if (!config.token) {
    process.stderr.write(
      "mcpBridge: warning — no token configured (--token / BOT_FACTORY_TOKEN)\n",
    );
  }
  if (!config.agentId || (config.scope !== "global" && !config.projectId)) {
    process.stderr.write(
      "mcpBridge: warning — projectId/agentId not configured (--project/--agent or BOT_FACTORY_PROJECT_ID/BOT_FACTORY_AGENT_ID)\n",
    );
  }
  process.stderr.write(
    `mcpBridge: starting — daemon=${config.daemonUrl} scope=${config.scope ?? "default"} project=${config.projectId || "(unset)"} agent=${config.agentId || "(unset)"}${config.engagementId ? ` engagement=${config.engagementId}` : ""}\n`,
  );
  startStdioLoop(makeDaemonCallTool(config), { exitOnEnd: true, scope: config.scope, allowedTools: config.allowedTools });
}
