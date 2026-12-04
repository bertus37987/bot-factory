import { existsSync, lstatSync, mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { dirname, extname, join, relative, resolve, sep } from "node:path";
import {
  AgentScopeSchema,
  AutonomyLevelSchema,
  BotFeedbackRatingSchema,
  CrewMemberSpecSchema,
  EngagementRoleSchema,
  FailurePolicySchema,
  MemoryKindSchema,
  MemoryL1TargetSchema,
  newId,
  ReasoningEffortSchema,
  ScheduleKindSchema,
  ScheduleMisfirePolicySchema,
  ScheduleOverlapPolicySchema,
  SealOrderSchema,
  TaskSpecNodeSchema,
  TaskStatusSchema,
  type AgentRecord,
  type MemoryKind,
  type ProjectRecord,
  type QuietStatusProjection,
  type RpcCommand,
  type SubscriptionTopic,
  type TaskRecord,
  type TimelineItem,
} from "@bot-factory/shared";
import type { SecretScrubber } from "../config";
import type { CommandCore } from "../core/commandCore";
import type { StateDatabase } from "../db/database";
import type { EscalationService } from "../escalations/escalationService";
import { computeWorkspaceGitDiff, readSafeRepoFile } from "../git/worktrees";
import type { LocalSuperHermesMemory } from "../memory/memoryEngine";
import { resolveSafeProjectFile } from "../rpc/server";
import { isPathStrictlyWithinRoot } from "../runtimes/nativeHttpRuntime";
import type { ToolCallExecutor, ToolDefinition } from "../runtimes/types";
import type { AutonomyLoop } from "./autonomyLoop";
import { ensureBfSkillFrontmatter, scanSkillContent } from "../skills/skillScanner";
import type { McpServerRegistry } from "../mcp/mcpServerRegistry";
import { CODING_TOOL_DEFS, executeCodingTool } from "./codingTools";
import { expectDefined } from "../utils/assertions";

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
  const stripped = name.split(":")[0] ?? name;
  const lower = stripped.toLowerCase().trim().replace(/[. ]+$/g, "");
  if (name.includes(":")) return true;
  if (process.platform === "win32" && /~\d+(?:\.|$)/.test(stripped)) return true;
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

/**
 * Resolves the Project Manager (Team Lead) for a project, honoring an explicit
 * engagementId when supplied. Never falls back to another team's PM when an
 * explicit engagementId was requested.
 */
export function resolveProjectPm(
  db: StateDatabase,
  projectId: string,
  engagementId?: string | null,
): AgentRecord | null {
  const cleanEngId = typeof engagementId === "string" && engagementId.trim() ? engagementId.trim() : null;
  const projectAgents = db.listAgents(projectId);
  if (cleanEngId) {
    const engagement = db.getProjectEngagement(cleanEngId);
    if (!engagement) {
      throw new Error(`engagement_not_found:${cleanEngId}`);
    }
    if (engagement.projectId !== projectId) {
      throw new Error("engagement_project_mismatch");
    }
    if (engagement.leadAgentId) {
      const lead = db.getAgent(engagement.leadAgentId);
      if (lead && lead.projectId === projectId && lead.status !== "stopped") {
        return lead;
      }
    }
    const exactActive = projectAgents.find(
      (a) => a.scope === "project" && a.engagementId === cleanEngId && a.status !== "stopped",
    );
    if (exactActive) return exactActive;
    const exactAny = projectAgents.find((a) => a.scope === "project" && a.engagementId === cleanEngId);
    return exactAny ?? null;
  }

  const primaryEng = db.listProjectEngagements(projectId).find((e) => e.role === "primary" && e.status === "active");
  if (primaryEng?.leadAgentId) {
    const lead = db.getAgent(primaryEng.leadAgentId);
    if (lead && lead.projectId === projectId && lead.status !== "stopped") {
      return lead;
    }
  }
  return (
    projectAgents.find((a) => a.scope === "project" && a.status !== "stopped") ??
    projectAgents.find((a) => a.scope === "project") ??
    null
  );
}

export interface MainManagerToolContext {
  db: StateDatabase;
  core: CommandCore;
  memory: LocalSuperHermesMemory;
  scrubber: SecretScrubber;
  autonomyLoop: AutonomyLoop;
  escalationService?: EscalationService;
  mcpServerRegistry?: McpServerRegistry;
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
  escalationService?: EscalationService;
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
    description: "List managed projects.",
    parametersJsonSchema: { type: "object", properties: {} },
  },
  {
    name: "bf_project_create",
    description: "Create project.",
    parametersJsonSchema: {
      type: "object",
      properties: {
        name: { type: "string" },
        slug: { type: "string" },
        externalRepoPath: { type: "string" },
        seedDemoArtifacts: { type: "boolean" },
      },
      required: ["name"],
    },
  },
  {
    name: "bf_team_delegate",
    description: "Delegate goal to team PM.",
    parametersJsonSchema: {
      type: "object",
      properties: {
        projectId: { type: "string" },
        engagementId: { type: "string" },
        goal: { type: "string" },
        autonomyLevel: { type: "string", enum: ["spec", "low", "medium", "high"] },
        reasoningEffort: { type: "string", enum: ["low", "medium", "high", "max"] },
        explicitOverride: { type: "object" },
      },
      required: ["projectId", "goal"],
    },
  },
  {
    name: "bf_team_status",
    description: "Get live teams/tasks status.",
    parametersJsonSchema: {
      type: "object",
      properties: {
        projectId: { type: "string" },
        engagementId: { type: "string" },
      },
    },
  },
  {
    name: "bf_config_get",
    description: "Read hub config.",
    parametersJsonSchema: { type: "object", properties: {} },
  },
  {
    name: "bf_config_update",
    description: "Update hub config or routing.",
    parametersJsonSchema: {
      type: "object",
      properties: {
        patch: { type: "object" },
        projectRoutingOverride: {
          type: "object",
          properties: {
            projectId: { type: "string" },
            intent: { type: "string" },
            provider: { type: "string" },
            model: { type: "string" },
          },
          required: ["projectId", "intent", "provider", "model"],
        },
      },
    },
  },
  {
    name: "bf_bot_spawn",
    description: "Spawn project bot.",
    parametersJsonSchema: {
      type: "object",
      properties: {
        projectId: { type: "string" },
        name: { type: "string" },
        scope: { type: "string", enum: ["project", "peer", "sidekick", "verifier"] },
        provider: { type: "string" },
        model: { type: "string" },
        autonomyLevel: { type: "string", enum: ["spec", "low", "medium", "high"] },
        reasoningEffort: { type: "string", enum: ["low", "medium", "high", "max"] },
        taskId: { type: "string" },
        parentAgentId: { type: "string" },
        engagementId: { type: "string" },
      },
      required: ["projectId", "name"],
    },
  },
  {
    name: "bf_bot_update_model",
    description: "Switch bot provider/model.",
    parametersJsonSchema: {
      type: "object",
      properties: {
        agentId: { type: "string" },
        projectId: { type: "string" },
        provider: { type: "string" },
        model: { type: "string" },
      },
      required: ["agentId", "provider", "model"],
    },
  },
  {
    name: "bf_bot_message",
    description: "Message a bot.",
    parametersJsonSchema: {
      type: "object",
      properties: {
        projectId: { type: "string" },
        agentId: { type: "string" },
        message: { type: "string" },
      },
      required: ["projectId", "agentId", "message"],
    },
  },
  {
    name: "bf_task_list",
    description: "List tasks.",
    parametersJsonSchema: {
      type: "object",
      properties: {
        projectId: { type: "string" },
        status: {
          type: "string",
          enum: ["backlog", "ready", "claimed", "in_review", "verified", "merged", "blocked"],
        },
      },
      required: ["projectId"],
    },
  },
  {
    name: "bf_task_create",
    description: "Create task.",
    parametersJsonSchema: {
      type: "object",
      properties: {
        projectId: { type: "string" },
        title: { type: "string" },
        specMd: { type: "string" },
        priority: { type: "number" },
        dependsOn: { type: "array", items: { type: "string" } },
        engagementId: { type: "string" },
      },
      required: ["projectId", "title"],
    },
  },
  {
    name: "bf_task_update",
    description: "Update task.",
    parametersJsonSchema: {
      type: "object",
      properties: {
        taskId: { type: "string" },
        projectId: { type: "string" },
        status: {
          type: "string",
          enum: ["backlog", "ready", "claimed", "in_review", "verified", "merged", "blocked"],
        },
        specMd: { type: "string" },
        priority: { type: "number" },
        assignedAgentId: { type: ["string", "null"] },
      },
      required: ["taskId"],
    },
  },
  {
    name: "bf_task_dispatch",
    description: "Dispatch ready task.",
    parametersJsonSchema: {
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
    description: "Search memory.",
    parametersJsonSchema: {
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
    description: "Store memory fact.",
    parametersJsonSchema: {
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
    description: "Update L1 memory file.",
    parametersJsonSchema: {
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
    description: "Forget memory fact.",
    parametersJsonSchema: {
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
    description: "List repo tree.",
    parametersJsonSchema: {
      type: "object",
      properties: {
        projectId: { type: "string" },
        maxDepth: { type: "number" },
      },
    },
  },
  {
    name: "bf_repo_read",
    description: "Read repo file.",
    parametersJsonSchema: {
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
    description: "Inspect git diff.",
    parametersJsonSchema: {
      type: "object",
      properties: {
        projectId: { type: "string" },
        agentId: { type: "string" },
      },
    },
  },
  {
    name: "bf_artifact_write",
    description: "Write project artifact.",
    parametersJsonSchema: {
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
    description: "Create schedule.",
    parametersJsonSchema: {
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
    description: "List schedules.",
    parametersJsonSchema: {
      type: "object",
      properties: {
        projectId: { type: "string" },
      },
    },
  },
  {
    name: "bf_schedule_pause",
    description: "Pause/resume schedule.",
    parametersJsonSchema: {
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
    parametersJsonSchema: {
      type: "object",
      properties: {
        scheduleId: { type: "string" },
      },
      required: ["scheduleId"],
    },
  },
  {
    name: "bf_quick_run",
    description: "Run Quick Lane mission.",
    parametersJsonSchema: {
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
    description: "Spawn Crew DAG mission.",
    parametersJsonSchema: {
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
    description: "Create BotProfile.",
    parametersJsonSchema: {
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
    description: "List reusable BotProfiles.",
    parametersJsonSchema: { type: "object", properties: {} },
  },
  {
    name: "bf_profile_update",
    description: "Update BotProfile.",
    parametersJsonSchema: {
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
    description: "Create Crew template.",
    parametersJsonSchema: {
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
    description: "List Crew templates.",
    parametersJsonSchema: {
      type: "object",
      properties: {
        projectId: { type: "string" },
      },
    },
  },
  {
    name: "bf_crew_update",
    description: "Update a Crew template.",
    parametersJsonSchema: {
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
    description: "Assign team engagement.",
    parametersJsonSchema: {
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
    description: "List project team engagements.",
    parametersJsonSchema: {
      type: "object",
      properties: {
        projectId: { type: "string" },
      },
    },
  },
  {
    name: "bf_team_cross_check",
    description: "Run blind cross-team audit.",
    parametersJsonSchema: {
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
    description: "Record bot feedback.",
    parametersJsonSchema: {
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
    description: "Reset bot context.",
    parametersJsonSchema: {
      type: "object",
      properties: {
        agentId: { type: "string" },
        preserveSummary: { type: "boolean" },
        reason: { type: "string" },
      },
      required: ["agentId"],
    },
  },
  ...CODING_TOOL_DEFS,
  {
    name: "bf_skill_draft",
    description: "Stage skill draft.",
    parametersJsonSchema: {
      type: "object",
      properties: {
        slug: { type: "string" },
        name: { type: "string" },
        description: { type: "string" },
        contentMd: { type: "string" },
        profileId: { type: "string" },
      },
      required: ["slug", "contentMd"],
    },
  },
  {
    name: "bf_skill_scan",
    description: "Scan skill safety.",
    parametersJsonSchema: {
      type: "object",
      properties: { contentMd: { type: "string" }, slug: { type: "string" } },
      required: ["contentMd"],
    },
  },
  {
    name: "bf_selfmod_propose",
    description: "Stage self-mod proposal.",
    parametersJsonSchema: {
      type: "object",
      properties: {
        kind: { type: "string", enum: ["config", "prompt", "plugin", "skill"] },
        targetId: { type: "string" },
        title: { type: "string" },
        rationale: { type: "string" },
        content: { type: "string" },
      },
      required: ["kind", "targetId", "title", "content"],
    },
  },
  {
    name: "bf_mcp_list",
    description: "List MCP servers.",
    parametersJsonSchema: { type: "object", properties: {} },
  },
  {
    name: "bf_mcp_bind",
    description: "Bind MCP server to bot.",
    parametersJsonSchema: {
      type: "object",
      properties: {
        profileId: { type: "string" },
        serverId: { type: "string" },
        bound: { type: "boolean" },
      },
      required: ["profileId", "serverId", "bound"],
    },
  },
];

export const TEAM_LEAD_TOOL_DEFS: ToolDefinition[] = [
  {
    name: "bf_repo_tree",
    description: "List project repo file tree (read-only).",
    parametersJsonSchema: {
      type: "object",
      properties: {
        maxDepth: { type: "number" },
      },
    },
  },
  {
    name: "bf_repo_read",
    description: "Read a repo file with optional 1-based startLine/endLine (read-only).",
    parametersJsonSchema: {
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
    description: "Inspect git diff for project or bot worktree.",
    parametersJsonSchema: {
      type: "object",
      properties: {
        agentId: { type: "string" },
      },
    },
  },
  {
    name: "bf_task_create_batch",
    description: "Create a DAG batch of tasks atomically.",
    parametersJsonSchema: {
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
    description: "Update a task's status, spec, or priority.",
    parametersJsonSchema: {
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
    description: "Spawn a peer bot with an isolated Git worktree.",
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
    description: "Dispatch a ready task to an idle peer bot.",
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
    description: "Send guidance to a peer bot in this project.",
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
    description: "Trigger cross-family verification for a task.",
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
    description: "Resolve an open peer debate with a binding decision.",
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
    description: "Report milestone, completion, or blocker to Main Agent.",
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
  {
    name: "bf_task_triage_request",
    description: "Approve or reject a peer-requested backlog task.",
    parametersJsonSchema: {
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
    description: "Spawn a bot bound to a BotProfile.",
    parametersJsonSchema: {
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
    description: "Record PM feedback on a BotProfile.",
    parametersJsonSchema: {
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
    description: "Reset a project bot's context window while keeping BOT_MEMORY.md and skills.",
    parametersJsonSchema: {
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
    description: "Ask or escalate to the Main Managing Agent.",
    parametersJsonSchema: {
      type: "object",
      properties: {
        question: { type: "string" },
        context: { type: "string" },
        projectId: { type: "string" },
      },
      required: ["question"],
    },
  },
  {
    name: "bf_pm_message",
    description: "Send direct PM-to-PM handover to another team PM on this project.",
    parametersJsonSchema: {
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

function resolveMemoryNamespace(
  db: StateDatabase,
  scopeArg: unknown,
  projectIdArg: unknown,
  defaultNs: string,
  engagementIdArg?: unknown,
): string {
  const scope = typeof scopeArg === "string" ? scopeArg.trim() : "";
  if (!scope) return defaultNs;
  if (scope === "global") return "global";
  if (scope.startsWith("project:") || scope.startsWith("team:") || scope.startsWith("bot:")) return scope;
  if (scope === "team") {
    const engId = typeof engagementIdArg === "string" ? engagementIdArg.trim() : "";
    if (!engId) throw new Error("engagementId_required_for_team_memory");
    return `team:${engId}`;
  }
  if (scope === "project") {
    const pid = typeof projectIdArg === "string" ? projectIdArg.trim() : "";
    if (!pid) return defaultNs.startsWith("project:") ? defaultNs : "global";
    const project = db.getProject(pid);
    if (!project) throw new Error(`project_not_found:${pid}`);
    return `project:${project.slug}`;
  }
  return defaultNs;
}

const UTF8_ARTIFACT_EXTS = new Set([".md", ".txt", ".json", ".svg"]);
const MAX_UTF8_ARTIFACT_BYTES = 2 * 1024 * 1024;

function resolveProjectOrThrow(db: StateDatabase, rawProjectId: unknown): ProjectRecord {
  const pid = typeof rawProjectId === "string" ? rawProjectId.trim() : "";
  if (!pid) throw new Error("projectId_required");
  const project = db.getProject(pid);
  if (!project) throw new Error(`Project not found: ${pid}`);
  return project;
}

function resolveProjectOrSingleOrThrow(db: StateDatabase, rawProjectId: unknown): ProjectRecord {
  const pid = typeof rawProjectId === "string" ? rawProjectId.trim() : "";
  if (pid) return resolveProjectOrThrow(db, pid);
  const all = db.listProjects();
  if (all.length === 1 && all[0]) return all[0];
  throw new Error("projectId_required");
}

function executeRepoTreeTool(repoRoot: string, scrubber: SecretScrubber, args: Record<string, unknown>) {
  const rawDepth = typeof args.maxDepth === "number" ? args.maxDepth : 4;
  const tree = listRepoTreeSafe(repoRoot, rawDepth, 400);
  return {
    root: scrubber.scrub(tree.root),
    entries: tree.entries.map((e) => ({
      ...e,
      path: scrubber.scrub(e.path),
    })),
    truncated: tree.truncated,
  };
}

function executeRepoReadTool(repoRoot: string, scrubber: SecretScrubber, args: Record<string, unknown>) {
  const relPath = typeof args.path === "string" ? args.path.trim() : "";
  if (!relPath) throw new Error("path_required");
  const read = readSafeRepoFile(repoRoot, relPath, (s) => scrubber.scrub(s));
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
  const sliced = scrubber.scrub(lines.slice(startLine - 1, endLine).join("\n")).slice(0, 24_000);
  return {
    path: read.relativePath,
    startLine,
    endLine,
    totalLines,
    sizeBytes: read.sizeBytes,
    content: sliced,
  };
}

async function executeRepoDiffTool(
  db: StateDatabase,
  projectId: string,
  repoRoot: string,
  scrubber: SecretScrubber,
  args: Record<string, unknown>,
) {
  const agentId = typeof args.agentId === "string" && args.agentId.trim() ? args.agentId.trim() : undefined;
  let diffRoot = repoRoot;
  if (agentId) {
    const bot = db.getAgent(agentId);
    if (!bot) throw new Error(`Agent not found: ${agentId}`);
    if (bot.projectId !== projectId) throw new Error("agent_project_mismatch");
    diffRoot = bot.worktreePath && existsSync(bot.worktreePath) ? bot.worktreePath : repoRoot;
  }
  return await computeWorkspaceGitDiff(diffRoot, (t) => scrubber.scrub(t));
}

function executeArtifactWriteTool(
  ctx: Pick<MainManagerToolContext, "db" | "core" | "metaAgentId">,
  args: Record<string, unknown>,
) {
  const project = resolveProjectOrSingleOrThrow(ctx.db, args.projectId);
  const relPath = typeof args.path === "string" ? args.path.trim() : "";
  if (!relPath) throw new Error("path_required");
  if (typeof args.content !== "string") throw new Error("content_required");
  const absTarget = resolveSafeProjectFile(project.rootPath, relPath);
  const ext = extname(absTarget).toLowerCase();
  if (!UTF8_ARTIFACT_EXTS.has(ext)) {
    throw new Error(`artifact_extension_unsupported:${ext || "none"}`);
  }
  const sizeBytes = Buffer.byteLength(args.content, "utf8");
  if (sizeBytes > MAX_UTF8_ARTIFACT_BYTES) {
    throw new Error("artifact_too_large");
  }
  mkdirSync(dirname(absTarget), { recursive: true });
  writeFileSync(absTarget, args.content, "utf8");
  const normalizedPath = relPath.replace(/\\/g, "/");
  ctx.core.emitDirectEvent(`project:${project.id}:previews`, "artifact.updated", {
    projectId: project.id,
    path: normalizedPath,
    sizeBytes,
    updatedBy: ctx.metaAgentId,
    updatedAt: Date.now(),
  });
  return { ok: true, projectId: project.id, path: normalizedPath, sizeBytes };
}

function resolveFeedbackProfileId(
  db: StateDatabase,
  rawProfileId: unknown,
  rawAgentId: unknown,
  projectId?: string,
): { profileId: string; agentId?: string } {
  const resolvedAgent =
    typeof rawAgentId === "string" && rawAgentId.trim()
      ? resolveAgentRef(db, rawAgentId.trim(), projectId)
      : undefined;
  const explicitProfileId = typeof rawProfileId === "string" ? rawProfileId.trim() : "";
  const profileId = explicitProfileId || resolvedAgent?.profileId?.trim() || "";
  if (!profileId) throw new Error("profileId_required");
  return { profileId, ...(resolvedAgent ? { agentId: resolvedAgent.id } : {}) };
}

function buildBotFeedbackCommand(
  ctx: Pick<MainManagerToolContext, "db" | "scrubber">,
  args: Record<string, unknown>,
  defaults: {
    sourceRole: "main_agent" | "project_manager";
    sourceAgentId: string;
    projectId?: string;
    engagementId?: string;
  },
): Extract<RpcCommand, { type: "profile.feedback" }> {
  const targetProjectId =
    defaults.projectId ??
    (typeof args.projectId === "string" && args.projectId.trim()
      ? resolveProjectOrThrow(ctx.db, args.projectId).id
      : undefined);
  const { profileId, agentId } = resolveFeedbackProfileId(ctx.db, args.profileId, args.agentId, targetProjectId);
  const rating = BotFeedbackRatingSchema.parse(args.rating);
  const rawFeedback = typeof args.feedbackMd === "string" ? args.feedbackMd.trim() : "";
  if (!rawFeedback) throw new Error("feedbackMd_required");
  const engagementId =
    typeof args.engagementId === "string" && args.engagementId.trim()
      ? args.engagementId.trim()
      : defaults.engagementId;
  return {
    commandId: newId("cmd"),
    type: "profile.feedback",
    profileId,
    ...(agentId ? { agentId } : {}),
    ...(targetProjectId ? { projectId: targetProjectId } : {}),
    ...(engagementId ? { engagementId } : {}),
    ...(typeof args.taskId === "string" && args.taskId.trim() ? { taskId: args.taskId.trim() } : {}),
    sourceRole: defaults.sourceRole,
    sourceAgentId: defaults.sourceAgentId,
    rating,
    feedbackMd: ctx.scrubber.scrub(rawFeedback),
    ...(typeof args.applyEvolution === "boolean" ? { applyEvolution: args.applyEvolution } : {}),
  };
}

function buildBotNewContextCommand(
  ctx: Pick<MainManagerToolContext, "db" | "scrubber">,
  args: Record<string, unknown>,
  projectId?: string,
): Extract<RpcCommand, { type: "bot.new_context" }> {
  const agent = resolveAgentRef(ctx.db, args.agentId, projectId);
  const reason = typeof args.reason === "string" && args.reason.trim() ? ctx.scrubber.scrub(args.reason.trim()) : undefined;
  return {
    commandId: newId("cmd"),
    type: "bot.new_context",
    agentId: agent.id,
    ...(typeof args.preserveSummary === "boolean" ? { preserveSummary: args.preserveSummary } : {}),
    ...(reason ? { reason } : {}),
  };
}

function parseCleanStringArray(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  return [...new Set(raw.map((item) => String(item).trim()).filter(Boolean))];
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
        if (args.verifyChecks !== undefined) {
          throw new Error("verify_checks_operator_only");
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
        if (args.verifyChecks !== undefined) {
          throw new Error("verify_checks_operator_only");
        }

        const project = ctx.db.getProject(rawProjectId);
        if (!project) throw new Error(`Project not found: ${rawProjectId}`);
        const requestedEngagementId =
          typeof args.engagementId === "string" && args.engagementId.trim() ? args.engagementId.trim() : undefined;
        const pm = resolveProjectPm(ctx.db, project.id, requestedEngagementId);
        if (!pm) {
          throw new Error(
            requestedEngagementId
              ? `Project Manager missing for engagement: ${requestedEngagementId}`
              : `Project Manager missing for project: ${project.id}`,
          );
        }
        const effectiveEngagementId = requestedEngagementId ?? pm.engagementId ?? undefined;

        const autonomyLevel =
          args.autonomyLevel !== undefined ? AutonomyLevelSchema.parse(args.autonomyLevel) : undefined;
        const reasoningEffort =
          args.reasoningEffort !== undefined ? ReasoningEffortSchema.parse(args.reasoningEffort) : undefined;
        const explicitOverride =
          args.explicitOverride && typeof args.explicitOverride === "object" && !Array.isArray(args.explicitOverride)
            ? (args.explicitOverride as Record<string, unknown>)
            : undefined;
        const cleanGoal = ctx.scrubber.scrub(rawGoal);

        const goalCtx = ctx.autonomyLoop.startGoal({
          projectId: project.id,
          goal: cleanGoal,
          engagementId: effectiveEngagementId,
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
                ...(effectiveEngagementId ? { engagementId: effectiveEngagementId } : {}),
                goalId: goalCtx.goalId,
                goal: cleanGoal,
                ...(autonomyLevel ? { autonomyLevel } : {}),
                ...(reasoningEffort ? { reasoningEffort } : {}),
                ...(explicitOverride ? { explicitOverride } : {}),
              },
            },
          ],
        }));

        return {
          ok: true,
          goalId: goalCtx.goalId,
          projectId: project.id,
          engagementId: effectiveEngagementId ?? null,
          pmAgentId: pm.id,
          status: goalCtx.status,
        };
      }
      case "bf_team_status": {
        const filterPid = typeof args.projectId === "string" && args.projectId.trim() ? args.projectId.trim() : null;
        const filterEngId =
          typeof args.engagementId === "string" && args.engagementId.trim() ? args.engagementId.trim() : null;
        const projects = filterPid
          ? (() => {
              const p = ctx.db.getProject(filterPid);
              return p ? [p] : [];
            })()
          : ctx.db.listProjects();

        const teams = projects.map((project) => {
          const allAgents = ctx.db.listAgents(project.id);
          const allTasks = ctx.db.listTasks(project.id);
          const debates = ctx.db.listDebates(project.id).filter((d) => d.status !== "resolved");
          const verifications = ctx.db.listVerifications({ projectId: project.id, limit: 10 });
          const allGoals = ctx.autonomyLoop.listGoals(project.id);
          const allEngagements = ctx.db.listProjectEngagements(project.id);
          const scopedEngagements = filterEngId
            ? allEngagements.filter((e) => e.id === filterEngId)
            : allEngagements;

          const agents = filterEngId ? allAgents.filter((a) => a.engagementId === filterEngId) : allAgents;
          const tasks = filterEngId ? allTasks.filter((t) => t.engagementId === filterEngId) : allTasks;
          const goals = filterEngId ? allGoals.filter((g) => g.engagementId === filterEngId) : allGoals;
          const resolvedPm = filterEngId
            ? resolveProjectPm(ctx.db, project.id, filterEngId)
            : (resolveProjectPm(ctx.db, project.id) ?? agents.find((a) => a.scope === "project") ?? null);

          return {
            project: { id: project.id, slug: project.slug, name: project.name, status: project.status },
            engagementId: filterEngId,
            pm: resolvedPm,
            peers: agents.filter((a) => a.scope === "peer"),
            subagents: agents.filter((a) => a.scope === "sidekick"),
            verifiers: agents.filter((a) => a.scope === "verifier"),
            engagements: scopedEngagements.map((eng) => {
              const engAgents = allAgents.filter((a) => a.engagementId === eng.id);
              return {
                engagement: eng,
                pm:
                  (eng.leadAgentId ? allAgents.find((a) => a.id === eng.leadAgentId) : undefined) ??
                  engAgents.find((a) => a.scope === "project") ??
                  null,
                peers: engAgents.filter((a) => a.scope === "peer"),
                subagents: engAgents.filter((a) => a.scope === "sidekick"),
                verifiers: engAgents.filter((a) => a.scope === "verifier"),
                tasks: allTasks.filter((t) => t.engagementId === eng.id),
                goals: allGoals.filter((g) => g.engagementId === eng.id),
              };
            }),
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
          const patchObj = args.patch as Record<string, unknown>;
          if ("hub" in patchObj) {
            throw new Error("llm_config_patch_forbidden: hub changes require operator action");
          }
          if (patchObj.memory && typeof patchObj.memory === "object" && "l1Files" in (patchObj.memory as Record<string, unknown>)) {
            throw new Error("llm_config_patch_forbidden: memory.l1Files changes require operator action");
          }
          if (
            patchObj.routing &&
            typeof patchObj.routing === "object" &&
            (patchObj.routing as Record<string, unknown>).crossFamilyVerification === false
          ) {
            throw new Error("llm_config_patch_forbidden: crossFamilyVerification cannot be disabled");
          }
          if (patchObj.providers && typeof patchObj.providers === "object" && !Array.isArray(patchObj.providers)) {
            const currentSnap = ctx.getConfigSnapshot() as { providers?: Record<string, { baseUrl?: string }> };
            const existingProviders = currentSnap?.providers ?? {};
            for (const [provId, rawProv] of Object.entries(patchObj.providers as Record<string, unknown>)) {
              if (!rawProv || typeof rawProv !== "object" || Array.isArray(rawProv)) continue;
              const p = rawProv as Record<string, unknown>;
              if (p.runtime === "acp_stdio" || p.runtime === "cli_stream" || "command" in p || "args" in p || "env" in p) {
                throw new Error(
                  `llm_config_patch_forbidden: executable provider changes for '${provId}' must use staged selfmod.propose`,
                );
              }
              if ("apiKeyEnv" in p) {
                throw new Error(
                  `llm_config_patch_forbidden: setting apiKeyEnv on '${provId}' must use operator settings or staged selfmod.propose`,
                );
              }
              if ("baseUrl" in p && existingProviders[provId]?.baseUrl && p.baseUrl !== existingProviders[provId]?.baseUrl) {
                throw new Error(
                  `llm_config_patch_forbidden: changing baseUrl of existing provider '${provId}' requires operator approval`,
                );
              }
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
          engagementId:
            typeof args.engagementId === "string" && args.engagementId.trim() ? args.engagementId.trim() : undefined,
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
          ...(typeof args.engagementId === "string" && args.engagementId.trim()
            ? { engagementId: args.engagementId.trim() }
            : {}),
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
        const ns = resolveMemoryNamespace(ctx.db, args.scope, args.projectId, "global", args.engagementId);
        return await ctx.memory.hybridSearch(ns, query, limit);
      }
      case "bf_memory_remember": {
        const factText = typeof args.factText === "string" ? args.factText : "";
        const kind = MemoryKindSchema.parse(args.kind ?? "fact") as MemoryKind;
        const entity = typeof args.entity === "string" ? args.entity : undefined;
        const isStatic = typeof args.isStatic === "boolean" ? args.isStatic : undefined;
        const ns = resolveMemoryNamespace(ctx.db, args.scope, args.projectId, "global", args.engagementId);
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
      case "bf_repo_tree": {
        const project = resolveProjectOrSingleOrThrow(ctx.db, args.projectId);
        return executeRepoTreeTool(project.repoPath, ctx.scrubber, args);
      }
      case "bf_repo_read": {
        const project = resolveProjectOrSingleOrThrow(ctx.db, args.projectId);
        return executeRepoReadTool(project.repoPath, ctx.scrubber, args);
      }
      case "bf_repo_diff": {
        const project = resolveProjectOrSingleOrThrow(ctx.db, args.projectId);
        return await executeRepoDiffTool(ctx.db, project.id, project.repoPath, ctx.scrubber, args);
      }
      case "bf_artifact_write": {
        return executeArtifactWriteTool(ctx, args);
      }
      case "bf_schedule_create": {
        const project = resolveProjectOrThrow(ctx.db, args.projectId);
        const name = typeof args.name === "string" ? args.name.trim() : "";
        const promptTemplate = typeof args.promptTemplate === "string" ? ctx.scrubber.scrub(args.promptTemplate) : "";
        if (!name) throw new Error("schedule_name_required");
        if (!promptTemplate.trim()) throw new Error("promptTemplate_required");
        const kind = ScheduleKindSchema.parse(args.kind);
        return ctx.executeCommand({
          commandId: newId("cmd"),
          type: "schedule.create",
          projectId: project.id,
          name,
          kind,
          ...(typeof args.cronExpr === "string" && args.cronExpr.trim() ? { cronExpr: args.cronExpr.trim() } : {}),
          ...(typeof args.runAt === "number" && Number.isFinite(args.runAt) ? { runAt: args.runAt } : {}),
          ...(typeof args.timezone === "string" && args.timezone.trim() ? { timezone: args.timezone.trim() } : {}),
          ...(args.misfirePolicy !== undefined
            ? { misfirePolicy: ScheduleMisfirePolicySchema.parse(args.misfirePolicy) }
            : {}),
          ...(args.overlapPolicy !== undefined
            ? { overlapPolicy: ScheduleOverlapPolicySchema.parse(args.overlapPolicy) }
            : {}),
          ...(typeof args.maxCatchUpRuns === "number" && Number.isFinite(args.maxCatchUpRuns)
            ? { maxCatchUpRuns: Math.max(1, Math.trunc(args.maxCatchUpRuns)) }
            : {}),
          ...(typeof args.crewId === "string" && args.crewId.trim() ? { crewId: args.crewId.trim() } : {}),
          ...(typeof args.blueprintId === "string" && args.blueprintId.trim()
            ? { blueprintId: args.blueprintId.trim() }
            : {}),
          promptTemplate,
          ...(typeof args.budgetUsd === "number" && Number.isFinite(args.budgetUsd)
            ? { budgetUsd: args.budgetUsd }
            : {}),
        });
      }
      case "bf_schedule_list": {
        const projectId = typeof args.projectId === "string" && args.projectId.trim() ? args.projectId.trim() : undefined;
        return { schedules: ctx.db.listSchedules(projectId) };
      }
      case "bf_schedule_pause": {
        const scheduleId = typeof args.scheduleId === "string" ? args.scheduleId.trim() : "";
        if (!scheduleId) throw new Error("scheduleId_required");
        return ctx.executeCommand({
          commandId: newId("cmd"),
          type: "schedule.pause",
          scheduleId,
          paused: typeof args.paused === "boolean" ? args.paused : true,
        });
      }
      case "bf_schedule_delete": {
        const scheduleId = typeof args.scheduleId === "string" ? args.scheduleId.trim() : "";
        if (!scheduleId) throw new Error("scheduleId_required");
        return ctx.executeCommand({
          commandId: newId("cmd"),
          type: "schedule.delete",
          scheduleId,
        });
      }
      case "bf_quick_run": {
        const project = resolveProjectOrThrow(ctx.db, args.projectId);
        const goal = typeof args.goal === "string" ? ctx.scrubber.scrub(args.goal.trim()) : "";
        if (!goal) throw new Error("goal_required");
        return ctx.executeCommand({
          commandId: newId("cmd"),
          type: "mission.quick_run",
          projectId: project.id,
          goal,
          ...(typeof args.profileId === "string" && args.profileId.trim()
            ? { profileId: args.profileId.trim() }
            : {}),
          ...(typeof args.provider === "string" && args.provider.trim() ? { provider: args.provider.trim() } : {}),
          ...(typeof args.model === "string" && args.model.trim() ? { model: args.model.trim() } : {}),
          ...(args.autonomyLevel !== undefined
            ? { autonomyLevel: AutonomyLevelSchema.parse(args.autonomyLevel) }
            : {}),
          ...(args.reasoningEffort !== undefined
            ? { reasoningEffort: ReasoningEffortSchema.parse(args.reasoningEffort) }
            : {}),
          ...(typeof args.budgetUsd === "number" && Number.isFinite(args.budgetUsd)
            ? { budgetUsd: args.budgetUsd }
            : {}),
        });
      }
      case "bf_blueprint_spawn": {
        const project = resolveProjectOrThrow(ctx.db, args.projectId);
        const goal = typeof args.goal === "string" ? ctx.scrubber.scrub(args.goal.trim()) : "";
        if (!goal) throw new Error("goal_required");
        const tasks = Array.isArray(args.tasks) ? args.tasks.map((t) => TaskSpecNodeSchema.parse(t)) : undefined;
        return ctx.executeCommand({
          commandId: newId("cmd"),
          type: "mission.blueprint_spawn",
          projectId: project.id,
          goal,
          ...(typeof args.blueprintId === "string" && args.blueprintId.trim()
            ? { blueprintId: args.blueprintId.trim() }
            : {}),
          ...(typeof args.crewId === "string" && args.crewId.trim() ? { crewId: args.crewId.trim() } : {}),
          ...(typeof args.budgetUsd === "number" && Number.isFinite(args.budgetUsd)
            ? { budgetUsd: args.budgetUsd }
            : {}),
          ...(args.failurePolicy !== undefined
            ? { failurePolicy: FailurePolicySchema.parse(args.failurePolicy) }
            : {}),
          ...(args.autonomyLevel !== undefined
            ? { autonomyLevel: AutonomyLevelSchema.parse(args.autonomyLevel) }
            : {}),
          ...(args.reasoningEffort !== undefined
            ? { reasoningEffort: ReasoningEffortSchema.parse(args.reasoningEffort) }
            : {}),
          ...(tasks ? { tasks } : {}),
        });
      }
      case "bf_profile_create": {
        const name = typeof args.name === "string" ? ctx.scrubber.scrub(args.name.trim()) : "";
        const role = typeof args.role === "string" ? ctx.scrubber.scrub(args.role.trim()) : "";
        if (!name || !role) throw new Error("profile_name_and_role_required");
        const allowedTools = parseCleanStringArray(args.allowedTools);
        const boundSkillIds = parseCleanStringArray(args.boundSkillIds);
        return ctx.executeCommand({
          commandId: newId("cmd"),
          type: "profile.create",
          name,
          role,
          ...(typeof args.description === "string" ? { description: ctx.scrubber.scrub(args.description) } : {}),
          ...(typeof args.purpose === "string" ? { purpose: ctx.scrubber.scrub(args.purpose) } : {}),
          ...(args.scope !== undefined ? { scope: AgentScopeSchema.parse(args.scope) } : {}),
          ...(typeof args.defaultProvider === "string" && args.defaultProvider.trim()
            ? { defaultProvider: args.defaultProvider.trim() }
            : {}),
          ...(typeof args.defaultModel === "string" && args.defaultModel.trim()
            ? { defaultModel: args.defaultModel.trim() }
            : {}),
          ...(args.autonomyLevel !== undefined ? { autonomyLevel: AutonomyLevelSchema.parse(args.autonomyLevel) } : {}),
          ...(args.reasoningEffort !== undefined
            ? { reasoningEffort: ReasoningEffortSchema.parse(args.reasoningEffort) }
            : {}),
          ...(typeof args.systemPromptSuffix === "string"
            ? { systemPromptSuffix: ctx.scrubber.scrub(args.systemPromptSuffix) }
            : {}),
          ...(allowedTools !== undefined ? { allowedTools } : {}),
          ...(boundSkillIds !== undefined ? { boundSkillIds } : {}),
          ...(args.sealOrder !== undefined ? { sealOrder: SealOrderSchema.parse(args.sealOrder) } : {}),
          ...(typeof args.sealSvgPath === "string" && args.sealSvgPath.trim()
            ? { sealSvgPath: args.sealSvgPath.trim() }
            : {}),
        });
      }
      case "bf_profile_list": {
        return ctx.executeCommand({
          commandId: newId("cmd"),
          type: "profile.list",
        });
      }
      case "bf_profile_update": {
        const profileId = typeof args.profileId === "string" ? args.profileId.trim() : "";
        if (!profileId) throw new Error("profileId_required");
        const allowedTools =
          args.allowedTools === null ? null : parseCleanStringArray(args.allowedTools);
        const boundSkillIds = parseCleanStringArray(args.boundSkillIds);
        return ctx.executeCommand({
          commandId: newId("cmd"),
          type: "profile.update",
          profileId,
          ...(typeof args.name === "string" && args.name.trim() ? { name: ctx.scrubber.scrub(args.name.trim()) } : {}),
          ...(typeof args.role === "string" && args.role.trim() ? { role: ctx.scrubber.scrub(args.role.trim()) } : {}),
          ...(typeof args.description === "string" ? { description: ctx.scrubber.scrub(args.description) } : {}),
          ...(typeof args.purpose === "string" ? { purpose: ctx.scrubber.scrub(args.purpose) } : {}),
          ...(args.scope !== undefined ? { scope: AgentScopeSchema.parse(args.scope) } : {}),
          ...(args.defaultProvider === null
            ? { defaultProvider: null }
            : typeof args.defaultProvider === "string" && args.defaultProvider.trim()
              ? { defaultProvider: args.defaultProvider.trim() }
              : {}),
          ...(args.defaultModel === null
            ? { defaultModel: null }
            : typeof args.defaultModel === "string" && args.defaultModel.trim()
              ? { defaultModel: args.defaultModel.trim() }
              : {}),
          ...(args.autonomyLevel !== undefined ? { autonomyLevel: AutonomyLevelSchema.parse(args.autonomyLevel) } : {}),
          ...(args.reasoningEffort !== undefined
            ? { reasoningEffort: ReasoningEffortSchema.parse(args.reasoningEffort) }
            : {}),
          ...(args.systemPromptSuffix === null
            ? { systemPromptSuffix: null }
            : typeof args.systemPromptSuffix === "string"
              ? { systemPromptSuffix: ctx.scrubber.scrub(args.systemPromptSuffix) }
              : {}),
          ...(allowedTools !== undefined ? { allowedTools } : {}),
          ...(boundSkillIds !== undefined ? { boundSkillIds } : {}),
          ...(args.sealOrder !== undefined ? { sealOrder: SealOrderSchema.parse(args.sealOrder) } : {}),
          ...(args.sealSvgPath === null
            ? { sealSvgPath: null }
            : typeof args.sealSvgPath === "string" && args.sealSvgPath.trim()
              ? { sealSvgPath: args.sealSvgPath.trim() }
              : {}),
        });
      }
      case "bf_crew_create": {
        const name = typeof args.name === "string" ? ctx.scrubber.scrub(args.name.trim()) : "";
        if (!name) throw new Error("crew_name_required");
        if (!Array.isArray(args.members) || args.members.length === 0) {
          throw new Error("crew_members_required");
        }
        const members = args.members.map((m) => CrewMemberSpecSchema.parse(m));
        const projectId =
          typeof args.projectId === "string" && args.projectId.trim()
            ? resolveProjectOrThrow(ctx.db, args.projectId).id
            : undefined;
        return ctx.executeCommand({
          commandId: newId("cmd"),
          type: "crew.create",
          ...(projectId ? { projectId } : {}),
          name,
          ...(typeof args.description === "string" ? { description: ctx.scrubber.scrub(args.description) } : {}),
          ...(typeof args.leadProfileId === "string" && args.leadProfileId.trim()
            ? { leadProfileId: args.leadProfileId.trim() }
            : {}),
          members,
          ...(args.defaultFailurePolicy !== undefined
            ? { defaultFailurePolicy: FailurePolicySchema.parse(args.defaultFailurePolicy) }
            : {}),
          ...(typeof args.defaultBudgetUsd === "number" && Number.isFinite(args.defaultBudgetUsd)
            ? { defaultBudgetUsd: args.defaultBudgetUsd }
            : {}),
        });
      }
      case "bf_crew_list": {
        const projectId =
          typeof args.projectId === "string" && args.projectId.trim()
            ? resolveProjectOrThrow(ctx.db, args.projectId).id
            : undefined;
        return ctx.executeCommand({
          commandId: newId("cmd"),
          type: "crew.list",
          ...(projectId ? { projectId } : {}),
        });
      }
      case "bf_crew_update": {
        const crewId = typeof args.crewId === "string" ? args.crewId.trim() : "";
        if (!crewId) throw new Error("crewId_required");
        const projectId =
          args.projectId === null
            ? null
            : typeof args.projectId === "string" && args.projectId.trim()
              ? resolveProjectOrThrow(ctx.db, args.projectId).id
              : undefined;
        const members = Array.isArray(args.members) ? args.members.map((m) => CrewMemberSpecSchema.parse(m)) : undefined;
        return ctx.executeCommand({
          commandId: newId("cmd"),
          type: "crew.update",
          crewId,
          ...(projectId !== undefined ? { projectId } : {}),
          ...(typeof args.name === "string" && args.name.trim() ? { name: ctx.scrubber.scrub(args.name.trim()) } : {}),
          ...(typeof args.description === "string" ? { description: ctx.scrubber.scrub(args.description) } : {}),
          ...(args.leadProfileId === null
            ? { leadProfileId: null }
            : typeof args.leadProfileId === "string" && args.leadProfileId.trim()
              ? { leadProfileId: args.leadProfileId.trim() }
              : {}),
          ...(members ? { members } : {}),
          ...(args.defaultFailurePolicy !== undefined
            ? { defaultFailurePolicy: FailurePolicySchema.parse(args.defaultFailurePolicy) }
            : {}),
          ...(args.defaultBudgetUsd === null
            ? { defaultBudgetUsd: null }
            : typeof args.defaultBudgetUsd === "number" && Number.isFinite(args.defaultBudgetUsd)
              ? { defaultBudgetUsd: args.defaultBudgetUsd }
              : {}),
        });
      }
      case "bf_team_assign": {
        const project = resolveProjectOrThrow(ctx.db, args.projectId);
        const name = typeof args.name === "string" ? ctx.scrubber.scrub(args.name.trim()) : "";
        if (!name) throw new Error("engagement_name_required");
        return ctx.executeCommand({
          commandId: newId("cmd"),
          type: "engagement.assign",
          projectId: project.id,
          ...(typeof args.engagementId === "string" && args.engagementId.trim()
            ? { engagementId: args.engagementId.trim() }
            : {}),
          ...(args.crewId === null
            ? { crewId: null }
            : typeof args.crewId === "string" && args.crewId.trim()
              ? { crewId: args.crewId.trim() }
              : {}),
          name,
          ...(args.role !== undefined ? { role: EngagementRoleSchema.parse(args.role) } : {}),
          ...(args.leadAgentId === null
            ? { leadAgentId: null }
            : typeof args.leadAgentId === "string" && args.leadAgentId.trim()
              ? { leadAgentId: resolveAgentRef(ctx.db, args.leadAgentId.trim(), project.id).id }
              : {}),
          ...(args.worktreePrefix === null
            ? { worktreePrefix: null }
            : typeof args.worktreePrefix === "string" && args.worktreePrefix.trim()
              ? { worktreePrefix: args.worktreePrefix.trim() }
              : {}),
          ...(typeof args.allowPeerDirectComplete === "boolean"
            ? { allowPeerDirectComplete: args.allowPeerDirectComplete }
            : {}),
        });
      }
      case "bf_team_list": {
        const projectId =
          typeof args.projectId === "string" && args.projectId.trim()
            ? resolveProjectOrThrow(ctx.db, args.projectId).id
            : undefined;
        return ctx.executeCommand({
          commandId: newId("cmd"),
          type: "engagement.list",
          ...(projectId ? { projectId } : {}),
        });
      }
      case "bf_team_cross_check": {
        const project = resolveProjectOrThrow(ctx.db, args.projectId);
        const builderEngagementId =
          typeof args.builderEngagementId === "string" ? args.builderEngagementId.trim() : "";
        if (!builderEngagementId) throw new Error("builderEngagementId_required");
        return ctx.executeCommand({
          commandId: newId("cmd"),
          type: "engagement.cross_check",
          projectId: project.id,
          builderEngagementId,
          ...(typeof args.reviewerEngagementId === "string" && args.reviewerEngagementId.trim()
            ? { reviewerEngagementId: args.reviewerEngagementId.trim() }
            : {}),
          ...(typeof args.scopeSummary === "string" && args.scopeSummary.trim()
            ? { scopeSummary: ctx.scrubber.scrub(args.scopeSummary.trim()) }
            : {}),
        });
      }
      case "bf_bot_feedback": {
        return ctx.executeCommand(
          buildBotFeedbackCommand(ctx, args, {
            sourceRole: "main_agent",
            sourceAgentId: ctx.metaAgentId,
          }),
        );
      }
      case "bf_bot_new_context": {
        return ctx.executeCommand(buildBotNewContextCommand(ctx, args));
      }
      case "bf_skill_scan": {
        const contentMd = typeof args.contentMd === "string" ? args.contentMd : "";
        if (!contentMd.trim()) throw new Error("skill_content_required");
        const slug = typeof args.slug === "string" && args.slug.trim() ? args.slug.trim() : undefined;
        const hydrated = ensureBfSkillFrontmatter(contentMd, {
          name: slug ?? "draft-skill",
          description: "Scanned skill draft",
        });
        return scanSkillContent(hydrated, slug ? { slug } : undefined);
      }
      case "bf_skill_draft": {
        const rawSlug = typeof args.slug === "string" ? args.slug.trim().toLowerCase() : "";
        const rawContent = typeof args.contentMd === "string" ? args.contentMd : "";
        if (!rawSlug || !rawContent.trim()) throw new Error("slug_and_contentMd_required");
        const name = typeof args.name === "string" && args.name.trim() ? args.name.trim() : rawSlug;
        const description = typeof args.description === "string" ? args.description.trim() : "";
        const hydratedMd = ensureBfSkillFrontmatter(rawContent, { name, description, category: "general" });
        const scan = scanSkillContent(hydratedMd, { slug: rawSlug });
        const targetId = rawSlug.startsWith("skill-") ? rawSlug : `skill-${rawSlug}`;
        const stagedRes = ctx.executeCommand({
          commandId: newId("cmd"),
          type: "selfmod.propose",
          kind: "plugin",
          targetId,
          title: ctx.scrubber.scrub(`Skill Draft: ${name}`),
          rationale: ctx.scrubber.scrub(
            `Staged skill draft '${rawSlug}' (scan safe=${scan.safe}, findings=${scan.findings.length})${typeof args.profileId === "string" && args.profileId.trim() ? ` for profile ${args.profileId.trim()}` : ""}.`,
          ),
          content: hydratedMd,
          authorAgentId: ctx.metaAgentId,
          autoVerify: false,
        }) as { proposal?: { id: string; stagingPath: string; status: string } };

        const escalation = ctx.escalationService
          ? ctx.escalationService.createEscalation({
              agentId: ctx.metaAgentId,
              kind: "permission",
              riskTier: scan.safe ? "medium" : "high",
              title: `Approve staged skill draft '${rawSlug}'`,
              summary: ctx.scrubber.scrub(
                `Skill draft '${name}' (proposal ${stagedRes?.proposal?.id ?? "n/a"}) staged for operator review (safe=${scan.safe}, findings=${scan.findings.length}). Never auto-promoted.`,
              ),
              recommendedOption: scan.safe ? "approve" : "deny",
              options: [
                { id: "approve", label: "Approve & promote skill", description: "Operator approves staged skill draft" },
                { id: "deny", label: "Reject draft", description: "Keep skill disabled/unstaged" },
              ],
              report: ctx.escalationService.buildDecisionReport({
                evidence: [
                  `skill_scanner: slug=${rawSlug}, safe=${scan.safe}, findings=${scan.findings.length}, proposalId=${stagedRes?.proposal?.id ?? "n/a"}`,
                ],
                options: [
                  {
                    id: "approve",
                    label: "Approve & promote skill",
                    summary: "Promote staged skill draft after operator review",
                    riskTier: scan.safe ? "medium" : "high",
                    pros: ["Adds drafted capability"],
                    cons: ["Modifies active bot skill instructions"],
                    reversibility: "reversible",
                  },
                  {
                    id: "deny",
                    label: "Reject draft",
                    summary: "Keep staged skill draft inactive",
                    riskTier: "low",
                    pros: ["Zero runtime risk"],
                    cons: ["Skill remains unavailable"],
                    reversibility: "reversible",
                  },
                ],
                steelman: {
                  approve: "Drafted skill was statically scanned and staged cleanly.",
                  deny: "Rejecting avoids activating unreviewed prompt instructions.",
                },
                assumptions: [
                  {
                    id: "a_skill_review",
                    statement: "Operator verifies skill markdown before promoting",
                    confidence: "high",
                    verified: false,
                  },
                ],
                recommendation: {
                  optionId: scan.safe ? "approve" : "deny",
                  rationale: scan.safe
                    ? "Static security scan passed; ready for operator approval."
                    : "Static security scan reported findings; deny recommended.",
                  confidence: scan.safe ? 0.75 : 0.9,
                },
              }),
            })
          : null;

        return {
          staged: true,
          requiresApproval: true,
          proposal: stagedRes?.proposal ?? null,
          scan,
          escalation,
        };
      }
      case "bf_selfmod_propose": {
        const rawKind = typeof args.kind === "string" ? args.kind.trim() : "";
        const targetId = typeof args.targetId === "string" ? args.targetId.trim() : "";
        const title = typeof args.title === "string" ? ctx.scrubber.scrub(args.title.trim()) : "";
        const rationale =
          typeof args.rationale === "string" && args.rationale.trim()
            ? ctx.scrubber.scrub(args.rationale.trim())
            : "Proposed by Main Managing Agent; requires explicit operator promotion.";
        const content = typeof args.content === "string" ? args.content : "";
        if (!targetId || !title || !content.trim()) {
          throw new Error("selfmod_targetId_title_content_required");
        }
        const mappedKind: "plugin" | "config_patch" = rawKind === "config" ? "config_patch" : "plugin";
        const stagedRes = ctx.executeCommand({
          commandId: newId("cmd"),
          type: "selfmod.propose",
          kind: mappedKind,
          targetId,
          title,
          rationale,
          content,
          authorAgentId: ctx.metaAgentId,
          autoVerify: false,
        }) as { proposal?: { id: string; stagingPath: string; status: string } };

        const escalation = ctx.escalationService
          ? ctx.escalationService.createEscalation({
              agentId: ctx.metaAgentId,
              kind: "permission",
              riskTier: "high",
              title: `Approve self-modification: ${title}`,
              summary: ctx.scrubber.scrub(
                `Staged ${rawKind || mappedKind} change for '${targetId}' (proposal ${stagedRes?.proposal?.id ?? "n/a"}). ${rationale}`,
              ),
              recommendedOption: "approve",
              options: [
                { id: "approve", label: "Approve staged proposal", description: "Allow operator verification & promotion" },
                { id: "deny", label: "Reject proposal", description: "Discard staged change" },
              ],
              report: ctx.escalationService.buildDecisionReport({
                evidence: [
                  `selfmod_staging: proposal=${stagedRes?.proposal?.id ?? "n/a"}, kind=${rawKind || mappedKind}, target=${targetId}`,
                ],
                options: [
                  {
                    id: "approve",
                    label: "Approve staged proposal",
                    summary: "Proceed to operator verification and promotion",
                    riskTier: "high",
                    pros: ["Applies requested system improvement"],
                    cons: ["Changes live daemon config/prompt/plugin behavior"],
                    reversibility: "reversible",
                  },
                  {
                    id: "deny",
                    label: "Reject proposal",
                    summary: "Discard staged self-modification",
                    riskTier: "low",
                    pros: ["Preserves current known-good state"],
                    cons: ["Requested change is not applied"],
                    reversibility: "reversible",
                  },
                ],
                steelman: {
                  approve: "Change is isolated in staging with backup and rollback support.",
                  deny: "Self-modifications require explicit human review before taking effect.",
                },
                assumptions: [
                  {
                    id: "a_selfmod_review",
                    statement: "Operator inspects staged diff before promotion",
                    confidence: "high",
                    verified: false,
                  },
                ],
                recommendation: {
                  optionId: "approve",
                  rationale: "Proposal is staged cleanly; operator approval gates promotion.",
                  confidence: 0.7,
                },
              }),
            })
          : null;

        return {
          staged: true,
          requiresApproval: true,
          proposal: stagedRes?.proposal ?? null,
          escalation,
        };
      }
      case "bf_mcp_list": {
        return ctx.executeCommand({
          commandId: newId("cmd"),
          type: "mcp.list",
        });
      }
      case "bf_mcp_bind": {
        const metaAgent = ctx.db.getAgent(ctx.metaAgentId);
        if (metaAgent?.scope !== "global") {
          throw new Error("mcp_bind_forbidden_global_only");
        }
        const profileId = typeof args.profileId === "string" ? args.profileId.trim() : "";
        const serverId = typeof args.serverId === "string" ? args.serverId.trim() : "";
        if (!profileId || !serverId || typeof args.bound !== "boolean") {
          throw new Error("profileId_serverId_and_bound_required");
        }
        return ctx.executeCommand({
          commandId: newId("cmd"),
          type: "mcp.bind_bot",
          profileId,
          serverId,
          bound: args.bound,
        });
      }
      default: {
        const metaAgent = ctx.db.getAgent(ctx.metaAgentId);
        const codingRes = await executeCodingTool(
          {
            db: ctx.db,
            scrubber: ctx.scrubber,
            escalationService: ctx.escalationService,
            actorAgent: metaAgent,
          },
          name,
          args,
        );
        if (codingRes.handled) {
          return codingRes.result;
        }
        throw new Error(`unknown_main_manager_tool:${name}`);
      }
    }
  };
}

export function createTeamLeadToolExecutor(ctx: TeamLeadToolContext): ToolCallExecutor {
  const { project, pmAgent } = ctx;
  const repoRoot = pmAgent.worktreePath && existsSync(pmAgent.worktreePath) ? pmAgent.worktreePath : project.repoPath;

  return async ({ name, args }) => {
    switch (name) {
      case "bf_repo_tree": {
        return executeRepoTreeTool(repoRoot, ctx.scrubber, args);
      }
      case "bf_repo_read": {
        return executeRepoReadTool(repoRoot, ctx.scrubber, args);
      }
      case "bf_repo_diff": {
        return await executeRepoDiffTool(ctx.db, project.id, repoRoot, ctx.scrubber, args);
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
          id: expectDefined(keyToId.get(spec.key)),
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
          ...(pmAgent.engagementId ? { engagementId: pmAgent.engagementId } : {}),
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
        const targetEngagementId =
          typeof args.targetEngagementId === "string" && args.targetEngagementId.trim()
            ? args.targetEngagementId.trim()
            : "";
        const agentId = typeof args.agentId === "string" ? args.agentId.trim() : "";
        const rawMsg = typeof args.message === "string" ? args.message.trim() : "";
        if ((!agentId && !targetEngagementId) || !rawMsg) throw new Error("agentId_and_message_required");
        const bot = agentId ? ctx.db.getAgent(agentId) : resolveProjectPm(ctx.db, project.id, targetEngagementId);
        if (!bot) throw new Error(`Agent not found: ${agentId || targetEngagementId}`);
        if (bot.projectId !== project.id) throw new Error("agent_project_mismatch");
        if (bot.scope === "project" && bot.id !== pmAgent.id && bot.engagementId !== pmAgent.engagementId) {
          return ctx.executeCommand({
            commandId: newId("cmd"),
            type: "team.pm_message",
            projectId: project.id,
            fromAgentId: pmAgent.id,
            toAgentId: bot.id,
            ...(targetEngagementId ? { toEngagementId: targetEngagementId } : {}),
            ...(typeof args.subject === "string" && args.subject.trim() ? { subject: args.subject.trim() } : {}),
            message: rawMsg,
          });
        }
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
              payload: { projectId: project.id, agentId: bot.id, message: cleanMessage },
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
      case "bf_task_triage_request": {
        const taskId = typeof args.taskId === "string" ? args.taskId.trim() : "";
        if (!taskId) throw new Error("taskId_required");
        const decision = args.decision === "approved" || args.decision === "rejected" ? args.decision : null;
        if (!decision) throw new Error("invalid_triage_decision");
        const assignAgentId =
          typeof args.assignAgentId === "string" && args.assignAgentId.trim()
            ? resolveAgentRef(ctx.db, args.assignAgentId.trim(), project.id).id
            : undefined;
        return ctx.executeCommand({
          commandId: newId("cmd"),
          type: "task.triage_request",
          projectId: project.id,
          taskId,
          decision,
          ...(typeof args.triageNote === "string" && args.triageNote.trim()
            ? { triageNote: ctx.scrubber.scrub(args.triageNote.trim()) }
            : {}),
          ...(assignAgentId ? { assignAgentId } : {}),
        });
      }
      case "bf_bot_spawn_from_profile": {
        const profileId = typeof args.profileId === "string" ? args.profileId.trim() : "";
        if (!profileId) throw new Error("profileId_required");
        const profileDb = ctx.db as unknown as {
          getBotProfile?: (id: string) => { name?: string; scope?: AgentRecord["scope"] } | null;
        };
        const profile = typeof profileDb.getBotProfile === "function" ? profileDb.getBotProfile(profileId) : null;
        const rawName = typeof args.name === "string" && args.name.trim() ? args.name.trim() : profile?.name?.trim() || "";
        if (!rawName) throw new Error("bot_name_required");
        const scope =
          args.scope !== undefined
            ? AgentScopeSchema.parse(args.scope)
            : profile?.scope && profile.scope !== "global"
              ? profile.scope
              : "peer";
        const engagementId =
          typeof args.engagementId === "string" && args.engagementId.trim()
            ? args.engagementId.trim()
            : pmAgent.engagementId ?? undefined;
        return ctx.executeCommand({
          commandId: newId("cmd"),
          type: "bot.spawn",
          projectId: project.id,
          name: ctx.scrubber.scrub(rawName),
          scope,
          profileId,
          ...(engagementId ? { engagementId } : {}),
          ...(typeof args.taskId === "string" && args.taskId.trim() ? { taskId: args.taskId.trim() } : {}),
          ...(typeof args.provider === "string" && args.provider.trim() ? { provider: args.provider.trim() } : {}),
          ...(typeof args.model === "string" && args.model.trim() ? { model: args.model.trim() } : {}),
          ...(args.autonomyLevel !== undefined ? { autonomyLevel: AutonomyLevelSchema.parse(args.autonomyLevel) } : {}),
          ...(args.reasoningEffort !== undefined
            ? { reasoningEffort: ReasoningEffortSchema.parse(args.reasoningEffort) }
            : {}),
        });
      }
      case "bf_bot_feedback": {
        return ctx.executeCommand(
          buildBotFeedbackCommand(ctx, args, {
            sourceRole: "project_manager",
            sourceAgentId: pmAgent.id,
            projectId: project.id,
            ...(pmAgent.engagementId ? { engagementId: pmAgent.engagementId } : {}),
          }),
        );
      }
      case "bf_bot_new_context": {
        return ctx.executeCommand(buildBotNewContextCommand(ctx, args, project.id));
      }
      case "bf_ask_main_agent": {
        const rawQuestion = typeof args.question === "string" ? args.question.trim() : "";
        if (!rawQuestion) throw new Error("question_required");
        const targetProject =
          typeof args.projectId === "string" && args.projectId.trim()
            ? resolveProjectOrThrow(ctx.db, args.projectId)
            : project;
        const cleanQuestion = ctx.scrubber.scrub(rawQuestion);
        const cleanContext =
          typeof args.context === "string" && args.context.trim() ? ctx.scrubber.scrub(args.context.trim()) : "";
        const text = [
          `[Question from Project Manager ${pmAgent.name} (${targetProject.name})]: ${cleanQuestion}`,
          cleanContext ? `Context:\n${cleanContext}` : "",
        ]
          .filter(Boolean)
          .join("\n\n");
        const res = ctx.executeCommand({
          commandId: newId("cmd"),
          type: "chat.send",
          text,
          projectId: targetProject.id,
        });
        return {
          ok: true,
          projectId: targetProject.id,
          pmAgentId: pmAgent.id,
          metaAgentId: ctx.metaAgentId,
          chatSend: res,
        };
      }
      case "bf_pm_message": {
        const rawMsg = typeof args.message === "string" ? args.message.trim() : "";
        if (!rawMsg) throw new Error("message_required");
        const targetEngagementId =
          typeof args.targetEngagementId === "string" && args.targetEngagementId.trim()
            ? args.targetEngagementId.trim()
            : undefined;
        const targetPmAgentId =
          typeof args.targetPmAgentId === "string" && args.targetPmAgentId.trim()
            ? args.targetPmAgentId.trim()
            : undefined;
        const subject = typeof args.subject === "string" && args.subject.trim() ? args.subject.trim() : undefined;
        return ctx.executeCommand({
          commandId: newId("cmd"),
          type: "team.pm_message",
          projectId: project.id,
          fromAgentId: pmAgent.id,
          ...(targetEngagementId ? { toEngagementId: targetEngagementId } : {}),
          ...(targetPmAgentId ? { toAgentId: targetPmAgentId } : {}),
          ...(subject ? { subject } : {}),
          message: rawMsg,
          ...(typeof args.triggerTurn === "boolean" ? { triggerTurn: args.triggerTurn } : {}),
        });
      }
      default: {
        const codingRes = await executeCodingTool(
          {
            db: ctx.db,
            scrubber: ctx.scrubber,
            escalationService: ctx.escalationService,
            actorAgent: pmAgent,
            defaultProject: project,
            defaultRootPath: repoRoot,
          },
          name,
          args,
        );
        if (codingRes.handled) {
          return codingRes.result;
        }
        throw new Error(`unknown_team_lead_tool:${name}`);
      }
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
