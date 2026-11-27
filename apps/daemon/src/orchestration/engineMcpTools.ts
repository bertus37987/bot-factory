import {
  newId,
  RpcCommandSchema,
  TaskStatusSchema,
  type AnnotationRecord,
  type SubagentMode,
  type TaskRecord,
} from "@bot-factory/shared";
import { writeTaskHandoff } from "../git/worktrees";
import { executeCodeModeQuery } from "../tools/codeModeGateway";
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

export async function handleMcpToolCall(
    ctx: EngineOperations,
    toolName: string,
    body: { projectId: string; agentId: string; args?: Record<string, unknown>; scoped?: boolean },
  ) {
    const args = body.args ?? {};
    const project = ctx.db.getProject(body.projectId);
    if (!project) return { error: "project_not_found" };
    const agent = ctx.db.getAgent(body.agentId);
    if (!agent) return { error: "agent_not_found" };
    if (agent.projectId !== project.id) return { error: "agent_project_mismatch" };
    if (agent.status === "paused" || agent.status === "stopped") {
      return { error: `agent_not_active:${agent.status}` };
    }
    const isReadonlySidekick = agent.scope === "sidekick" && agent.subagentMode === "readonly";
    const mutatingTools = new Set([
      "bf_task_claim",
      "bf_task_update",
      "bf_handoff_write",
      "bf_fix_task_resolve",
      "bf_debate_post",
    ]);
    if ((isReadonlySidekick || agent.scope === "verifier") && mutatingTools.has(toolName)) {
      return { error: "mcp_tool_forbidden_for_role" };
    }
    const ns = `project:${project.slug}`;

    switch (toolName) {
      case "bf_task_list": {
        const tasks = ctx.db.listTasks(project.id);
        const status = args.status ? String(args.status) : null;
        return { tasks: status ? tasks.filter((t) => t.status === status) : tasks };
      }
      case "bf_task_claim": {
        const requestedId = args.taskId ? String(args.taskId) : "";
        const claimResult = ctx.db.runAtomicWrite(() => {
          const allTasks = ctx.db.listTasks(project.id);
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
          if (task.projectId !== project.id) return { error: "task_project_mismatch" } as const;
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
          if (task.projectId !== project.id) return { error: "task_project_mismatch" } as const;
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
        const rawTaskId = typeof args.taskId === "string" && args.taskId.trim() ? args.taskId.trim() : "";
        const existingTask = rawTaskId ? ctx.db.getTask(rawTaskId) : null;
        if (existingTask && existingTask.projectId !== project.id) {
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
        const handoffPath = writeTaskHandoff(project.rootPath, taskId, {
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
            if (!fresh || fresh.projectId !== project.id) return null;
            const next: TaskRecord = { ...fresh, handoffPath, updatedAt: Date.now() };
            ctx.db.upsertTask(next);
            return next;
          });
          if (updatedTask) {
            ctx.core.emitDirectEvent(`project:${project.id}:board`, "task.updated", updatedTask);
          }
        }
        return { handoffPath };
      }
      case "bf_memory_search": {
        const scope = args.scope === "global" ? "global" : ns;
        const rawLimit = Number(args.limit ?? 8);
        const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(Math.trunc(rawLimit), 1), 50) : 8;
        return ctx.memory.search(scope, String(args.query ?? ""), limit);
      }
      case "bf_fix_tasks_list": {
        const annotations = ctx.db
          .listAnnotations(project.id)
          .filter((a) => a.status === "open" || a.status === "in_progress");
        return { annotations };
      }
      case "bf_fix_task_resolve": {
        const annId = args.annotationId ? String(args.annotationId) : "";
        const linkedTaskId = args.taskId ? String(args.taskId) : "";
        const resolveResult = ctx.db.runAtomicWrite(() => {
          const ann =
            (annId ? ctx.db.getAnnotation(annId) : null) ??
            (linkedTaskId
              ? (ctx.db.listAnnotations(project.id).find((a) => a.linkedTaskId === linkedTaskId) ?? null)
              : null);
          if (!ann) return { error: "annotation_not_found" } as const;
          if (ann.projectId !== project.id) return { error: "annotation_project_mismatch" } as const;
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
        const status = typeof args.status === "string" && args.status.trim() ? args.status.trim() : null;
        const annotations = ctx.db.listAnnotations(project.id);
        return { annotations: status ? annotations.filter((a) => a.status === status) : annotations };
      }
      case "bf_debate_list": {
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
        const skills = skillDb.listSkills({ category, enabledOnly });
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
      default:
        return { error: `unknown_mcp_tool:${toolName}` };
    }
  }
