import {
  MemoryKindSchema,
  newId,
  RpcCommandSchema,
  TaskStatusSchema,
  type AgentRecord,
  type AnnotationRecord,
  type MemoryKind,
  type ProjectRecord,
  type SubagentMode,
  type TaskRecord,
} from "@bot-factory/shared";
import { writeTaskHandoff } from "../git/worktrees";
import { isSkillVisibleForProfile, loadProfileSkillVisibility } from "../skills/skillRegistry";
import { ensureBfSkillFrontmatter, scanSkillContent } from "../skills/skillScanner";
import { executeCodeModeQuery } from "../tools/codeModeGateway";
import {
  getMainManagerTools,
  getTeamLeadTools,
  MAIN_MANAGER_TOOL_DEFS,
  TEAM_LEAD_TOOL_DEFS,
} from "./agentTools";
import { executeCodingTool, MUTATING_CODING_TOOL_NAMES } from "./codingTools";
import type { EngineOperations } from "./engineContext";

/** Structural view of the skills DAOs (landed by the skills slice); keeps this file compiling regardless. */
interface SkillRowShape {
  slug: string;
  name: string;
  description: string;
  category?: string | null;
  contentMd: string;
  source?: string;
  enabled: boolean;
}
interface SkillDbShape {
  listSkills?: (opts?: { category?: string; enabledOnly?: boolean }) => SkillRowShape[];
  getSkillBySlug?: (slug: string) => SkillRowShape | null;
}
interface BotProfileDbShape {
  getBotProfile?: (id: string) => { id: string; allowedTools?: string[] } | null;
}
interface BotMemoryServiceShape {
  readMemoryMd?: (profileId: string) => string;
  appendLesson?: (profileId: string, entry: string) => { path: string; content: string };
  rememberFact?: (
    profileId: string,
    factText: string,
    opts?: { kind?: MemoryKind; isStatic?: boolean; entity?: string },
  ) => Promise<unknown>;
  recallForBot?: (profileId: string, query: string, limit?: number) => Promise<string>;
}
interface TraceServiceShape {
  startSpan?: (opts: {
    projectId?: string | null;
    agentId?: string | null;
    sessionId?: string | null;
    profileId?: string | null;
    engagementId?: string | null;
    name: string;
    kind?: string;
    attributes?: Record<string, unknown>;
  }) => {
    end: (status?: "ok" | "error", extraAttrs?: Record<string, unknown>) => void;
  };
  withSpan?: <T>(
    opts: {
      projectId?: string | null;
      agentId?: string | null;
      sessionId?: string | null;
      profileId?: string | null;
      engagementId?: string | null;
      name: string;
      kind?: string;
      attributes?: Record<string, unknown>;
    },
    fn: () => Promise<T> | T,
  ) => Promise<T>;
}

const MAIN_MANAGER_TOOL_NAMES = new Set(MAIN_MANAGER_TOOL_DEFS.map((t) => t.name));
const TEAM_LEAD_TOOL_NAMES = new Set(TEAM_LEAD_TOOL_DEFS.map((t) => t.name));
const MUTATING_PEER_TOOLS = new Set([
  "bf_task_claim",
  "bf_task_update",
  "bf_handoff_write",
  "bf_fix_task_resolve",
  "bf_debate_post",
  "bf_task_request",
  "bf_task_complete",
]);

function resolveBotMemoryService(ctx: EngineOperations): BotMemoryServiceShape | undefined {
  return (ctx as unknown as { botMemoryService?: BotMemoryServiceShape }).botMemoryService;
}

function resolveTraceService(ctx: EngineOperations): TraceServiceShape | undefined {
  return (ctx as unknown as { traceService?: TraceServiceShape }).traceService;
}

async function runRoleTool(
  ctx: EngineOperations,
  agent: AgentRecord,
  project: ProjectRecord | null,
  toolName: string,
  args: Record<string, unknown>,
): Promise<{ handled: boolean; result?: unknown }> {
  try {
    if (agent.scope === "global" && MAIN_MANAGER_TOOL_NAMES.has(toolName)) {
      const mainTools = getMainManagerTools({
        db: ctx.db,
        core: ctx.core,
        memory: ctx.memory,
        scrubber: ctx.scrubber,
        autonomyLoop: ctx.autonomyLoop,
        escalationService: ctx.escalationService,
        mcpServerRegistry: ctx.mcpServerRegistry,
        metaAgentId: ctx.metaAgentId,
        executeCommand: (cmd) => ctx.executeCommand(cmd),
        getQuietStatusProjection: () => ctx.getQuietStatusProjection(),
        getProjectBoardSnapshot: (pid) => ctx.getProjectBoardSnapshot(pid),
        getConfigSnapshot: () => ctx.getScrubbedConfigSnapshot(),
      });
      return {
        handled: true,
        result: await mainTools.onToolCall({ id: newId("mcp"), name: toolName, args }),
      };
    }
    if (agent.scope === "project" && project && TEAM_LEAD_TOOL_NAMES.has(toolName)) {
      const teamTools = getTeamLeadTools({
        db: ctx.db,
        core: ctx.core,
        memory: ctx.memory,
        scrubber: ctx.scrubber,
        autonomyLoop: ctx.autonomyLoop,
        escalationService: ctx.escalationService,
        pmAgent: agent,
        project,
        metaAgentId: ctx.metaAgentId,
        executeCommand: (cmd) => ctx.executeCommand(cmd),
        getQuietStatusProjection: () => ctx.getQuietStatusProjection(),
        getProjectBoardSnapshot: (pid) => ctx.getProjectBoardSnapshot(pid),
      });
      return {
        handled: true,
        result: await teamTools.onToolCall({ id: newId("mcp"), name: toolName, args }),
      };
    }
    return { handled: false };
  } catch (err) {
    return {
      handled: true,
      result: { error: ctx.scrubber.scrub(err instanceof Error ? err.message : String(err)) },
    };
  }
}

export async function handleMcpToolCall(
  ctx: EngineOperations,
  toolName: string,
  body: { projectId: string | null; agentId: string; args?: Record<string, unknown>; scoped?: boolean },
) {
  const args = body.args ?? {};
  const agent = ctx.db.getAgent(body.agentId);
  if (!agent) return { error: "agent_not_found" };
  if (agent.status === "paused" || agent.status === "stopped") {
    return { error: `agent_not_active:${agent.status}` };
  }

  let project: ProjectRecord | null = null;
  if (agent.scope !== "global") {
    const requestedProjectId =
      typeof body.projectId === "string" && body.projectId.trim()
        ? body.projectId.trim()
        : typeof args.projectId === "string" && args.projectId.trim()
          ? args.projectId.trim()
          : (agent.projectId ?? "");
    project = requestedProjectId ? ctx.db.getProject(requestedProjectId) : null;
    if (!project) return { error: "project_not_found" };
    if (agent.projectId !== project.id) return { error: "agent_project_mismatch" };
  } else {
    const requestedProjectId =
      typeof body.projectId === "string" && body.projectId.trim() ? body.projectId.trim() : "";
    if (requestedProjectId) {
      project = ctx.db.getProject(requestedProjectId);
      if (!project) return { error: "project_not_found" };
    }
  }

  const profileDb = ctx.db as unknown as BotProfileDbShape;
  const profile =
    agent.profileId && typeof profileDb.getBotProfile === "function"
      ? profileDb.getBotProfile(agent.profileId)
      : null;
  if (
    profile &&
    Array.isArray(profile.allowedTools) &&
    profile.allowedTools.length > 0 &&
    !profile.allowedTools.includes(toolName)
  ) {
    return { error: `tool_not_allowed_for_bot_profile:${toolName}` };
  }

  // Low #5: bf_mcp_bind modifies per-bot MCP bindings across profiles — restrict strictly to global Main Agent.
  if (toolName === "bf_mcp_bind" && agent.scope !== "global") {
    return { error: "mcp_bind_forbidden_global_only" };
  }

  const isReadonlySidekick = agent.scope === "sidekick" && agent.subagentMode === "readonly";
  const isReadonlyRole = isReadonlySidekick || agent.scope === "verifier";
  if (isReadonlyRole && (MUTATING_PEER_TOOLS.has(toolName) || MUTATING_CODING_TOOL_NAMES.has(toolName))) {
    return { error: "mcp_tool_forbidden_for_role" };
  }

  const executeBody = async () => {
    const roleDelegated = await runRoleTool(ctx, agent, project, toolName, args);
    if (roleDelegated.handled) {
      return roleDelegated.result;
    }
    const codingRes = await executeCodingTool(
      {
        db: ctx.db,
        scrubber: ctx.scrubber,
        escalationService: ctx.escalationService,
        actorAgent: agent,
        defaultProject: project,
        defaultRootPath: agent.worktreePath ?? project?.repoPath ?? null,
        readonlyOnly: isReadonlyRole,
      },
      toolName,
      args,
    );
    if (codingRes.handled) {
      return codingRes.result;
    }

    const ns = project ? `project:${project.slug}` : "global";

    switch (toolName) {
      case "bf_task_list": {
        if (!project) return { error: "project_not_found" };
        const tasks = ctx.db.listTasks(project.id);
        const status = args.status ? String(args.status) : null;
        return { tasks: status ? tasks.filter((t) => t.status === status) : tasks };
      }
      case "bf_task_claim": {
        if (!project) return { error: "project_not_found" };
        const activeProject = project;
        const requestedId = args.taskId ? String(args.taskId) : "";
        const claimResult = ctx.db.runAtomicWrite(() => {
          const allTasks = ctx.db.listTasks(activeProject.id);
          const byId = new Map(allTasks.map((t) => [t.id, t]));
          const depsMet = (t: TaskRecord) =>
            (t.dependsOn ?? []).every((depId) => {
              const dep = byId.get(depId);
              return dep && (dep.status === "verified" || dep.status === "merged");
            });
          const task = requestedId
            ? ctx.db.getTask(requestedId)
            : (allTasks.find((t) => t.status === "ready" && depsMet(t)) ?? null);
          if (!task) return { error: requestedId ? "task_not_found" : "no_ready_tasks" } as const;
          if (task.projectId !== activeProject.id) return { error: "task_project_mismatch" } as const;
          if (task.status !== "ready" && task.status !== "backlog") {
            return { error: `task_not_claimable:${task.status}` } as const;
          }
          if (!depsMet(task)) {
            return { error: "task_dependencies_unmet" } as const;
          }
          const updated: TaskRecord = {
            ...task,
            status: "claimed",
            assignedAgentId: agent.id,
            worktreeBranch: task.worktreeBranch ?? agent.worktreeBranch,
            updatedAt: Date.now(),
          };
          ctx.db.upsertTask(updated);
          return { task: updated } as const;
        });
        if ("error" in claimResult) return claimResult;
        ctx.core.emitDirectEvent(`project:${claimResult.task.projectId}:board`, "task.updated", claimResult.task);
        return { task: claimResult.task };
      }
      case "bf_task_update": {
        if (!project) return { error: "project_not_found" };
        const activeProject = project;
        const ALLOWED_MCP_TASK_STATUSES = new Set<TaskRecord["status"]>(["claimed", "in_review", "blocked"]);
        if (args.status !== undefined) {
          const parsedStatus = TaskStatusSchema.safeParse(args.status);
          if (!parsedStatus.success) {
            return { error: "invalid_task_status" };
          }
          if (!ALLOWED_MCP_TASK_STATUSES.has(parsedStatus.data)) {
            return { error: `mcp_task_status_forbidden:${parsedStatus.data}` };
          }
        }
        const updateResult = ctx.db.runAtomicWrite(() => {
          const task = ctx.db.getTask(String(args.taskId ?? ""));
          if (!task) return { error: "task_not_found" } as const;
          if (task.projectId !== activeProject.id) return { error: "task_project_mismatch" } as const;
          if (agent.scope !== "project" && task.assignedAgentId && task.assignedAgentId !== agent.id) {
            return { error: "task_not_assigned_to_agent" } as const;
          }
          const nextStatus = args.status !== undefined ? TaskStatusSchema.parse(args.status) : task.status;
          const updated: TaskRecord = {
            ...task,
            status: nextStatus,
            updatedAt: Date.now(),
          };
          ctx.db.upsertTask(updated);
          return { task: updated } as const;
        });
        if ("error" in updateResult) return updateResult;
        ctx.core.emitDirectEvent(`project:${updateResult.task.projectId}:board`, "task.updated", updateResult.task);
        return { task: updateResult.task };
      }
      case "bf_handoff_write": {
        if (!project) return { error: "project_not_found" };
        const activeProject = project;
        const rawTaskId = typeof args.taskId === "string" && args.taskId.trim() ? args.taskId.trim() : "";
        const existingTask = rawTaskId ? ctx.db.getTask(rawTaskId) : null;
        if (existingTask && existingTask.projectId !== activeProject.id) {
          return { error: "task_project_mismatch" };
        }
        if (
          existingTask &&
          agent.scope !== "project" &&
          existingTask.assignedAgentId &&
          existingTask.assignedAgentId !== agent.id
        ) {
          return { error: "task_not_assigned_to_agent" };
        }
        const taskId = rawTaskId || newId("tsk");
        const handoffPath = writeTaskHandoff(activeProject.rootPath, taskId, {
          title: ctx.scrubber.scrub(String(args.title ?? existingTask?.title ?? taskId)),
          summary: ctx.scrubber.scrub(String(args.summary ?? args.content ?? "")),
          changedFiles: Array.isArray(args.changedFiles)
            ? args.changedFiles.map((f) => ctx.scrubber.scrub(String(f)))
            : [],
          testsRun: Array.isArray(args.testsRun) ? args.testsRun.map((t) => ctx.scrubber.scrub(String(t))) : [],
          notes: args.notes ? ctx.scrubber.scrub(String(args.notes)) : undefined,
        });
        if (rawTaskId && existingTask) {
          const updatedTask = ctx.db.runAtomicWrite(() => {
            const fresh = ctx.db.getTask(rawTaskId);
            if (!fresh || fresh.projectId !== activeProject.id) return null;
            const next: TaskRecord = { ...fresh, handoffPath, updatedAt: Date.now() };
            ctx.db.upsertTask(next);
            return next;
          });
          if (updatedTask) {
            ctx.core.emitDirectEvent(`project:${activeProject.id}:board`, "task.updated", updatedTask);
          }
        }
        return { handoffPath };
      }
      case "bf_memory_search": {
        const rawScope = typeof args.scope === "string" ? args.scope.trim() : "";
        let scope = ns;
        if (rawScope === "global") scope = "global";
        else if (rawScope === "team" && agent.engagementId) scope = `team:${agent.engagementId}`;
        else if (rawScope.startsWith("team:") || rawScope.startsWith("bot:") || rawScope.startsWith("project:")) {
          scope = rawScope;
        }
        const rawLimit = Number(args.limit ?? 8);
        const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(Math.trunc(rawLimit), 1), 50) : 8;
        return ctx.memory.search(scope, String(args.query ?? ""), limit);
      }
      case "bf_fix_tasks_list": {
        if (!project) return { error: "project_not_found" };
        const annotations = ctx.db
          .listAnnotations(project.id)
          .filter((a) => a.status === "open" || a.status === "in_progress");
        return { annotations };
      }
      case "bf_fix_task_resolve": {
        if (!project) return { error: "project_not_found" };
        const activeProject = project;
        const annId = args.annotationId ? String(args.annotationId) : "";
        const linkedTaskId = args.taskId ? String(args.taskId) : "";
        const resolveResult = ctx.db.runAtomicWrite(() => {
          const ann =
            (annId ? ctx.db.getAnnotation(annId) : null) ??
            (linkedTaskId
              ? (ctx.db.listAnnotations(activeProject.id).find((a) => a.linkedTaskId === linkedTaskId) ?? null)
              : null);
          if (!ann) return { error: "annotation_not_found" } as const;
          if (ann.projectId !== activeProject.id) return { error: "annotation_project_mismatch" } as const;
          const updated: AnnotationRecord = { ...ann, status: "resolved_pending_review", updatedAt: Date.now() };
          ctx.db.upsertAnnotation(updated);
          return { annotation: updated } as const;
        });
        if ("error" in resolveResult) return resolveResult;
        ctx.core.emitDirectEvent(
          `project:${resolveResult.annotation.projectId}:previews`,
          "annotation.updated",
          resolveResult.annotation,
        );
        return { annotation: resolveResult.annotation };
      }
      case "bf_debate_post": {
        if (!project) return { error: "project_not_found" };
        if (typeof args.debateId !== "string" || typeof args.position !== "string") {
          return { error: "invalid_debate_post_args" };
        }
        const parsed = RpcCommandSchema.safeParse({
          commandId: newId("cmd"),
          type: "debate.post",
          debateId: args.debateId,
          agentId: agent.id,
          position: args.position.trim(),
          evidence: typeof args.evidence === "string" ? args.evidence : undefined,
        });
        if (!parsed.success || parsed.data.type !== "debate.post") {
          return { error: "invalid_debate_post_args" };
        }
        const debate = ctx.db.getDebate(parsed.data.debateId);
        if (!debate) return { error: "debate_not_found" };
        if (debate.projectId !== project.id) return { error: "debate_project_mismatch" };
        try {
          return ctx.handleDebatePost(parsed.data);
        } catch (err) {
          return { error: err instanceof Error ? err.message : String(err) };
        }
      }
      case "bf_subagent_spawn": {
        if (!project) return { error: "project_not_found" };
        const name = typeof args.name === "string" ? args.name.trim() : "";
        const prompt = typeof args.prompt === "string" ? args.prompt.trim() : "";
        if (!name || !prompt) return { error: "invalid_subagent_args" };
        const mode = args.mode !== undefined ? String(args.mode) : undefined;
        if (mode !== undefined && mode !== "readonly" && mode !== "code") {
          return { error: "invalid_subagent_mode" };
        }
        try {
          return await ctx.subagentManager.spawnSubagent({
            projectId: project.id,
            parentAgentId: agent.id,
            name,
            role: typeof args.role === "string" ? args.role : undefined,
            mode: mode as SubagentMode | undefined,
            prompt,
            provider: typeof args.provider === "string" && args.provider.trim() ? args.provider.trim() : undefined,
            model: typeof args.model === "string" && args.model.trim() ? args.model.trim() : undefined,
          });
        } catch (err) {
          return { error: ctx.scrubber.scrub(err instanceof Error ? err.message : String(err)) };
        }
      }
      case "bf_subagent_status": {
        const subagentId = typeof args.subagentId === "string" && args.subagentId.trim() ? args.subagentId.trim() : undefined;
        try {
          return ctx.subagentManager.getStatus(agent.id, subagentId);
        } catch (err) {
          return { error: ctx.scrubber.scrub(err instanceof Error ? err.message : String(err)) };
        }
      }
      case "bf_subagent_wait": {
        const subagentId = typeof args.subagentId === "string" ? args.subagentId.trim() : "";
        if (!subagentId) return { error: "subagent_id_required" };
        const timeoutMs = typeof args.timeoutMs === "number" ? args.timeoutMs : undefined;
        try {
          return await ctx.subagentManager.waitForSubagent(agent.id, subagentId, timeoutMs);
        } catch (err) {
          return { error: ctx.scrubber.scrub(err instanceof Error ? err.message : String(err)) };
        }
      }
      case "bf_subagent_message": {
        const subagentId = typeof args.subagentId === "string" ? args.subagentId.trim() : "";
        const message = typeof args.message === "string" ? args.message.trim() : "";
        if (!subagentId || !message) return { error: "invalid_subagent_message_args" };
        try {
          return ctx.subagentManager.messageSubagent(agent.id, subagentId, message);
        } catch (err) {
          return { error: ctx.scrubber.scrub(err instanceof Error ? err.message : String(err)) };
        }
      }
      case "bf_subagent_kill": {
        const subagentId = typeof args.subagentId === "string" ? args.subagentId.trim() : "";
        if (!subagentId) return { error: "subagent_id_required" };
        try {
          return await ctx.subagentManager.killSubagent(agent.id, subagentId);
        } catch (err) {
          return { error: ctx.scrubber.scrub(err instanceof Error ? err.message : String(err)) };
        }
      }
      case "bf_subagent_apply_patch": {
        const subagentId = typeof args.subagentId === "string" ? args.subagentId.trim() : "";
        if (!subagentId) return { error: "subagent_id_required" };
        try {
          return await ctx.subagentManager.applySubagentPatch(agent.id, subagentId);
        } catch (err) {
          return { error: ctx.scrubber.scrub(err instanceof Error ? err.message : String(err)) };
        }
      }
      case "bf_annotations_list": {
        if (!project) return { error: "project_not_found" };
        const status = typeof args.status === "string" && args.status.trim() ? args.status.trim() : null;
        const annotations = ctx.db.listAnnotations(project.id);
        return { annotations: status ? annotations.filter((a) => a.status === status) : annotations };
      }
      case "bf_debate_list": {
        if (!project) return { error: "project_not_found" };
        const debateId = typeof args.debateId === "string" && args.debateId.trim() ? args.debateId.trim() : "";
        if (debateId) {
          const debate = ctx.db.getDebate(debateId);
          if (!debate) return { error: "debate_not_found" };
          if (debate.projectId !== project.id) return { error: "debate_project_mismatch" };
          return { debate, messages: ctx.db.listDebateMessages(debate.id) };
        }
        return { debates: ctx.db.listDebates(project.id) };
      }
      case "bf_skill_list": {
        const skillDb = ctx.db as unknown as SkillDbShape;
        if (typeof skillDb.listSkills !== "function") return { error: "skills_unavailable" };
        const category = typeof args.category === "string" && args.category.trim() ? args.category.trim() : undefined;
        const enabledOnly = args.enabledOnly === undefined ? true : args.enabledOnly !== false;
        let skills = skillDb.listSkills({ category, enabledOnly });
        if (agent.profileId) {
          const profileVis = loadProfileSkillVisibility(ctx.db, agent.profileId);
          skills = skills.filter((s) => {
            const full = ctx.db.getSkillBySlug(s.slug);
            return full ? isSkillVisibleForProfile(full, profileVis) : false;
          });
        }
        return {
          skills: skills.map((s) => ({
            slug: s.slug,
            name: s.name,
            description: ctx.scrubber.scrub(s.description),
            category: s.category,
            enabled: s.enabled,
            source: s.source,
          })),
        };
      }
      case "bf_skill_read": {
        const skillDb = ctx.db as unknown as SkillDbShape;
        if (typeof skillDb.getSkillBySlug !== "function") return { error: "skills_unavailable" };
        const slug = typeof args.slug === "string" ? args.slug.trim() : "";
        if (!slug) return { error: "skill_slug_required" };
        const skill = skillDb.getSkillBySlug(slug);
        if (!skill) return { error: "skill_not_found" };
        if (!skill.enabled) return { error: "skill_disabled" };
        return {
          skill: {
            slug: skill.slug,
            name: skill.name,
            description: ctx.scrubber.scrub(skill.description),
            category: skill.category,
            source: skill.source,
            contentMd: ctx.scrubber.scrub(skill.contentMd),
          },
        };
      }
      case "bf_codemode_query": {
        const code = typeof args.code === "string" ? args.code : "";
        if (!code.trim()) return { error: "codemode_code_required" };
        return executeCodeModeQuery(ctx, body, String(args.code ?? ""));
      }
      case "bf_task_request": {
        if (!project) return { error: "project_not_found" };
        const title = typeof args.title === "string" ? ctx.scrubber.scrub(args.title.trim()) : "";
        if (!title) return { error: "task_title_required" };
        const specMd = typeof args.specMd === "string" ? ctx.scrubber.scrub(args.specMd) : undefined;
        const priority =
          typeof args.priority === "number" && Number.isFinite(args.priority)
            ? Math.max(1, Math.min(5, Math.trunc(args.priority)))
            : undefined;
        const dependsOn = Array.isArray(args.dependsOn)
          ? args.dependsOn.map((d) => String(d).trim()).filter(Boolean)
          : undefined;
        try {
          return ctx.executeCommand({
            commandId: newId("cmd"),
            type: "task.request",
            projectId: project.id,
            ...(agent.engagementId ? { engagementId: agent.engagementId } : {}),
            requestedByAgentId: agent.id,
            title,
            ...(specMd !== undefined ? { specMd } : {}),
            ...(priority !== undefined ? { priority } : {}),
            ...(dependsOn ? { dependsOn } : {}),
          });
        } catch (err) {
          return { error: ctx.scrubber.scrub(err instanceof Error ? err.message : String(err)) };
        }
      }
      case "bf_task_complete": {
        if (!project) return { error: "project_not_found" };
        const taskId = typeof args.taskId === "string" ? args.taskId.trim() : "";
        if (!taskId) return { error: "task_id_required" };
        const summary =
          typeof args.summary === "string" && args.summary.trim()
            ? ctx.scrubber.scrub(args.summary.trim())
            : undefined;
        const handoffPath =
          typeof args.handoffPath === "string" && args.handoffPath.trim()
            ? ctx.scrubber.scrub(args.handoffPath.trim())
            : undefined;
        try {
          return ctx.executeCommand({
            commandId: newId("cmd"),
            type: "task.complete",
            projectId: project.id,
            taskId,
            agentId: agent.id,
            ...(summary ? { summary } : {}),
            ...(handoffPath ? { handoffPath } : {}),
          });
        } catch (err) {
          return { error: ctx.scrubber.scrub(err instanceof Error ? err.message : String(err)) };
        }
      }
      case "bf_bot_memory_read": {
        const key = agent.profileId ?? agent.id;
        const namespace = `bot:${key}`;
        const rawLimit = Number(args.limit ?? 8);
        const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(Math.trunc(rawLimit), 1), 50) : 8;
        const query = typeof args.query === "string" ? args.query.trim() : "";
        const botMem = resolveBotMemoryService(ctx);
        const memoryMd =
          botMem && typeof botMem.readMemoryMd === "function"
            ? ctx.scrubber.scrub(botMem.readMemoryMd(key))
            : "";
        const recalled =
          query && botMem && typeof botMem.recallForBot === "function"
            ? ctx.scrubber.scrub(await botMem.recallForBot(key, query, limit))
            : undefined;
        const factsDb = ctx.db as unknown as {
          listLiveMemoryFacts?: (ns: string) => unknown[];
        };
        const facts = query
          ? ctx.memory.search(namespace, query, limit)
          : typeof factsDb.listLiveMemoryFacts === "function"
            ? factsDb.listLiveMemoryFacts(namespace).slice(0, limit)
            : [];
        return {
          profileId: agent.profileId ?? null,
          namespace,
          memoryMd,
          facts,
          ...(recalled ? { recalled } : {}),
        };
      }
      case "bf_bot_memory_write": {
        const rawContent =
          typeof args.content === "string"
            ? args.content.trim()
            : typeof args.lesson === "string"
              ? args.lesson.trim()
              : typeof args.factText === "string"
                ? args.factText.trim()
                : "";
        if (!rawContent) return { error: "bot_memory_content_required" };
        const scanTarget = ensureBfSkillFrontmatter(rawContent, {
          name: "bot-memory-lesson",
          description: "Bot memory lesson entry",
        });
        const scan = scanSkillContent(scanTarget);
        if (!scan.safe) {
          return {
            error: "bot_memory_write_rejected",
            findings: scan.findings,
          };
        }
        const cleanContent = ctx.scrubber.scrub(rawContent);
        const key = agent.profileId ?? agent.id;
        const namespace = `bot:${key}`;
        const mode = typeof args.mode === "string" ? args.mode.trim() : "both";
        const parsedKind = MemoryKindSchema.safeParse(args.kind);
        const kind: MemoryKind = parsedKind.success ? parsedKind.data : "fact";
        const entity = typeof args.entity === "string" && args.entity.trim() ? args.entity.trim() : "self";
        const isStatic = typeof args.isStatic === "boolean" ? args.isStatic : false;
        const botMem = resolveBotMemoryService(ctx);

        let l1Result: { path: string; content: string } | undefined;
        if (mode !== "fact" && botMem && typeof botMem.appendLesson === "function") {
          l1Result = botMem.appendLesson(key, cleanContent);
        }
        let factResult: unknown;
        if (mode !== "l1") {
          if (botMem && typeof botMem.rememberFact === "function") {
            factResult = await botMem.rememberFact(key, cleanContent, { kind, isStatic, entity });
          } else {
            factResult = ctx.memory.rememberFact({
              namespace,
              factText: cleanContent,
              kind,
              entity,
              isStatic,
            });
          }
        }
        return {
          ok: true,
          profileId: agent.profileId ?? null,
          namespace,
          ...(l1Result ? { memoryPath: l1Result.path, memoryMd: l1Result.content } : {}),
          ...(factResult !== undefined ? { fact: factResult } : {}),
        };
      }
      default:
        return { error: `unknown_mcp_tool:${toolName}` };
    }
  };

  const traceService = resolveTraceService(ctx);
  const spanOpts = {
    projectId: project?.id ?? agent.projectId ?? null,
    agentId: agent.id,
    sessionId: agent.activeSessionId ?? null,
    profileId: agent.profileId ?? null,
    engagementId: agent.engagementId ?? null,
    name: `mcp.${toolName}`,
    kind: "tool",
    attributes: {
      scope: agent.scope,
      scoped: body.scoped === true,
    },
  };
  if (traceService && typeof traceService.startSpan === "function") {
    const span = traceService.startSpan(spanOpts);
    try {
      const result = await executeBody();
      const errField =
        result && typeof result === "object" && !Array.isArray(result) && "error" in result
          ? (result as { error?: unknown }).error
          : undefined;
      if (typeof errField === "string" && errField.trim().length > 0) {
        span.end("error", { errorMessage: ctx.scrubber.scrub(errField) });
      } else {
        span.end("ok");
      }
      return result;
    } catch (err) {
      span.end("error", { errorMessage: ctx.scrubber.scrub(err instanceof Error ? err.message : String(err)) });
      throw err;
    }
  }
  if (traceService && typeof traceService.withSpan === "function") {
    return await traceService.withSpan(spanOpts, () => executeBody());
  }
  return await executeBody();
}
