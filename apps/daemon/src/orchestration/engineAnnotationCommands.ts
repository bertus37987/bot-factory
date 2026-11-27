import { isAbsolute, join } from "node:path";
import {
  newId,
  type AgentRecord,
  type AnnotationRecord,
  type RpcCommand,
  type SubscriptionTopic,
  type TaskRecord,
} from "@bot-factory/shared";
import { validateLoopbackUrl } from "../preview/devServerManager";
import { resolveSafeProjectFile } from "../rpc/server";
import { isPathStrictlyWithinRoot } from "../runtimes/nativeHttpRuntime";
import type { EngineOperations } from "./engineContext";

function stripLineColSuffix(rawPath: string): string {
  return rawPath.trim().replace(/:\d+(?::\d+)?$/, "");
}

function assertSafeWebSourcePath(projectRoot: string, repoPath: string, rawPath: string): void {
  const cleaned = stripLineColSuffix(rawPath);
  if (!cleaned || isAbsolute(cleaned) || cleaned.startsWith("\\\\") || cleaned.startsWith("//") || cleaned.includes("\0")) {
    throw new Error("path_traversal_blocked");
  }
  const inRoot = isPathStrictlyWithinRoot(projectRoot, cleaned);
  if (inRoot.ok) return;
  if (repoPath && repoPath !== join(projectRoot, "repo")) {
    const inRepo = isPathStrictlyWithinRoot(repoPath, cleaned);
    if (inRepo.ok) return;
  }
  throw new Error("path_traversal_blocked");
}


export function handleAnnotationCreate(ctx: EngineOperations, cmd: Extract<RpcCommand, { type: "annotation.create" }>) {
    const project = ctx.db.getProject(cmd.projectId);
    if (!project) throw new Error(`Project not found: ${cmd.projectId}`);
    // Strictly validate annotation target path against project artifact boundary before persisting or spawning fix bots
    if (cmd.anchor.kind === "web") {
      validateLoopbackUrl(cmd.anchor.url);
      if (cmd.anchor.filePath && !cmd.anchor.filePath.startsWith("web://")) {
        assertSafeWebSourcePath(project.rootPath, project.repoPath, cmd.anchor.filePath);
      }
      if (cmd.anchor.sourceLocation) {
        assertSafeWebSourcePath(project.rootPath, project.repoPath, cmd.anchor.sourceLocation);
      }
    } else {
      resolveSafeProjectFile(project.rootPath, cmd.anchor.filePath);
    }

    const now = Date.now();
    const annotationId = newId("ann");
    const taskId = cmd.requestFixNow ? newId("tsk") : null;

    const annotation: AnnotationRecord = {
      id: annotationId,
      projectId: project.id,
      targetType: cmd.anchor.kind,
      filePath: cmd.anchor.filePath,
      anchor: cmd.anchor,
      comment: ctx.scrubber.scrub(cmd.comment),
      snapshotDataUrl: cmd.snapshotDataUrl ?? null,
      status: cmd.requestFixNow ? "in_progress" : "open",
      linkedTaskId: taskId,
      createdAt: now,
      updatedAt: now,
    };

    let fixTask: TaskRecord | null = null;
    let targetBot: AgentRecord | null = null;

    if (cmd.requestFixNow && taskId) {
      const intent = cmd.anchor.kind === "doc" ? "coding_parallel" : "vision_fix";
      const route = ctx.router.resolveIntent(intent, { projectOverrides: project.routingOverrides });
      targetBot =
        ctx.findIdlePeerForRoute(project.id, intent, route) ??
        (ctx.handleBotSpawn({
          commandId: newId("cmd"),
          type: "bot.spawn",
          projectId: project.id,
          name:
            cmd.anchor.kind === "web"
              ? "Web-Visual-Fix-Bot"
              : cmd.anchor.kind === "model_3d"
                ? "3D-Fix-Bot"
                : cmd.anchor.kind === "image"
                  ? "Visual-Fix-Bot"
                  : "Plan-Fix-Bot",
          scope: "peer",
          provider: route.provider,
          model: route.model,
          taskId,
        }) as { agent: AgentRecord }).agent;

      fixTask = {
        id: taskId,
        projectId: project.id,
        parentTaskId: null,
        title: `Fix [${cmd.anchor.kind}] ${cmd.anchor.filePath}: ${annotation.comment.slice(0, 64)}`,
        specMd: [
          `# Annotation Fix-Task (${annotationId})`,
          `- **Target Type:** ${cmd.anchor.kind}`,
          `- **File:** \`${cmd.anchor.filePath}\``,
          `- **Anchor:** \`${JSON.stringify(cmd.anchor)}\``,
          `- **Operator Comment:** ${annotation.comment}`,
          cmd.snapshotDataUrl ? "- **Viewport Snapshot:** attached (multimodal context available)" : "",
        ]
          .filter(Boolean)
          .join("\n"),
        status: "claimed",
        priority: 1,
        assignedAgentId: targetBot.id,
        sourceAnnotationId: annotationId,
        worktreeBranch: targetBot.worktreeBranch,
        handoffPath: null,
        retryCount: 0,
        createdAt: now,
        updatedAt: now,
      };
    }

    return ctx.core.commitCommand(cmd.commandId, cmd.type, () => ({
      result: { annotation, fixTask },
      applyProjections: () => {
        if (fixTask) {
          ctx.db.upsertTask(fixTask);
          if (targetBot) {
            ctx.db.updateAgentStatus(targetBot.id, "working", { lastSummary: `Claimed fix-task: ${fixTask.title}` });
          }
        }
        ctx.db.upsertAnnotation(annotation);
        ctx.db.addInboxNotice(
          "info",
          `Annotation on ${annotation.filePath} (${annotation.targetType})${fixTask ? " → Fix-Task dispatched" : ""}`,
          { projectId: project.id, agentId: targetBot?.id },
        );
      },
      events: [
        { topic: `project:${project.id}:previews`, eventType: "annotation.created", payload: annotation },
        ...(fixTask ? [{ topic: `project:${project.id}:board` as SubscriptionTopic, eventType: "task.created", payload: fixTask }] : []),
        { topic: "global:status", eventType: "status.updated", payload: ctx.getQuietStatusProjection() },
      ],
      effects:
        fixTask && targetBot
          ? [{ effectType: "task.run", payload: { projectId: project.id, taskId: fixTask.id, agentId: targetBot.id } }]
          : [],
    }));
  }

export function handleAnnotationResolve(ctx: EngineOperations, cmd: Extract<RpcCommand, { type: "annotation.resolve" }>) {
    const existing = ctx.db.getAnnotation(cmd.annotationId);
    if (!existing) throw new Error(`Annotation not found: ${cmd.annotationId}`);

    const now = Date.now();
    const updated: AnnotationRecord = {
      ...existing,
      status: cmd.status,
      updatedAt: now,
    };

    const reopenEffects: Array<{ effectType: string; payload: Record<string, unknown> }> = [];
    let nextTaskToSave: TaskRecord | null = null;
    let botToMarkWorking: string | null = null;
    let reopenNotice: { level: "info" | "warn" | "action"; message: string; agentId?: string } | null = null;

    const isReopen = cmd.status === "open" || (cmd.status === "in_progress" && existing.status !== "in_progress");
    if (isReopen && existing.linkedTaskId) {
      const task = ctx.db.getTask(existing.linkedTaskId);
      if (task && task.retryCount < ctx.runtimeCfg.config.guardrails.maxAnnotationFixRetries) {
        const assignedBot = task.assignedAgentId ? ctx.db.getAgent(task.assignedAgentId) : null;
        const assignedUsable =
          assignedBot &&
          assignedBot.projectId === existing.projectId &&
          (assignedBot.status === "idle" || assignedBot.status === "waiting_review");

        let targetBot: AgentRecord | undefined = assignedUsable ? assignedBot : undefined;
        if (!targetBot) {
          const project = ctx.db.getProject(existing.projectId);
          const intent = existing.targetType === "doc" ? "coding_parallel" : "vision_fix";
          const route = project ? ctx.router.resolveIntent(intent, { projectOverrides: project.routingOverrides }) : null;
          targetBot = route
            ? ctx.findIdlePeerForRoute(existing.projectId, intent, route)
            : ctx.db.listAgents(existing.projectId).find((a) => a.scope === "peer" && a.status === "idle");
        }

        if (targetBot) {
          nextTaskToSave = {
            ...task,
            status: "claimed",
            assignedAgentId: targetBot.id,
            worktreeBranch: targetBot.worktreeBranch,
            retryCount: task.retryCount + 1,
            updatedAt: now,
          };
          updated.status = "in_progress";
          botToMarkWorking = targetBot.id;
          reopenEffects.push({
            effectType: "task.run",
            payload: { projectId: existing.projectId, taskId: task.id, agentId: targetBot.id },
          });
        } else {
          nextTaskToSave = {
            ...task,
            status: "ready",
            assignedAgentId: null,
            worktreeBranch: null,
            updatedAt: now,
          };
          updated.status = "open";
          reopenNotice = {
            level: "action",
            message: `Annotation ${existing.id} reopened, but no active/idle bot is available; task '${task.title}' left ready for dispatch.`,
          };
        }
      } else if (task) {
        reopenNotice = {
          level: "action",
          message: `Annotation ${existing.id} hit max auto-fix retries (${ctx.runtimeCfg.config.guardrails.maxAnnotationFixRetries}); human review required.`,
        };
      }
    }

    return ctx.core.commitCommand(cmd.commandId, cmd.type, () => ({
      result: { annotation: updated },
      applyProjections: () => {
        if (nextTaskToSave) ctx.db.upsertTask(nextTaskToSave);
        if (botToMarkWorking && nextTaskToSave) {
          ctx.db.updateAgentStatus(botToMarkWorking, "working", {
            lastSummary: `Retrying annotation fix: ${nextTaskToSave.title}`,
          });
        }
        if (reopenNotice) {
          ctx.db.addInboxNotice(reopenNotice.level, reopenNotice.message, {
            projectId: existing.projectId,
            agentId: reopenNotice.agentId,
          });
        }
        ctx.db.upsertAnnotation(updated);
      },
      events: [
        { topic: `project:${existing.projectId}:previews`, eventType: "annotation.updated", payload: updated },
        ...(nextTaskToSave
          ? [{ topic: `project:${existing.projectId}:board` as SubscriptionTopic, eventType: "task.updated", payload: nextTaskToSave }]
          : []),
        { topic: "global:status", eventType: "status.updated", payload: ctx.getQuietStatusProjection() },
      ],
      effects: reopenEffects,
    }));
  }
