import {
  newId,
  type AutonomyLevel,
  type ElementGroundedEdit,
  type ExplicitRouteOverride,
  type ReasoningEffort,
} from "@bot-factory/shared";
import type { EngineOperations } from "./engineContext";

export function registerOutboxHandlers(ctx: EngineOperations): void {
  ctx.core.registerEffectHandler(
    "meta.chat.turn",
    async (eff) => {
      const text = String(eff.payload.text ?? "");
      const projectId =
        typeof eff.payload.projectId === "string" && eff.payload.projectId ? eff.payload.projectId : undefined;
      const reasoningEffort = eff.payload.reasoningEffort as ReasoningEffort | undefined;
      const autonomyLevel = eff.payload.autonomyLevel as AutonomyLevel | undefined;
      const turn = await ctx.runAgentTurn(ctx.metaAgentId, text, {
        emitTopic: "chat:meta",
        namespace: "global",
        projectId,
        reasoningEffort,
        autonomyLevel,
      });
      if (!turn.ok) {
        ctx.recordTurnFailure({
          agentId: ctx.metaAgentId,
          emitTopic: "chat:meta",
          eventType: "chat.message",
          itemKind: "message",
          title: "Meta-Orchestrator turn failed",
          error: turn.error ?? "Meta-Orchestrator turn failed",
          noticeLevel: "warn",
          noticePrefix: "Meta-Orchestrator error",
        });
      }
    },
    { lane: "interactive", concurrencyKey: () => `agent:${ctx.metaAgentId}` },
  );

  ctx.core.registerEffectHandler(
    "pm.steer.turn",
    async (eff) => {
      const projectId = String(eff.payload.projectId ?? "");
      const pmAgentId = String(eff.payload.pmAgentId ?? "");
      const message = String(eff.payload.message ?? "");
      const reasoningEffort = eff.payload.reasoningEffort as ReasoningEffort | undefined;
      const autonomyLevel = eff.payload.autonomyLevel as AutonomyLevel | undefined;
      const project = ctx.db.getProject(projectId);
      if (!project) return;

      await ctx.memory.ingestDocument({
        docId: `steer:${projectId}:${Date.now()}`,
        namespace: `project:${project.slug}`,
        content: `Decision / Steer from operator: ${message}`,
        instant: true,
      });

      const turn = await ctx.runAgentTurn(
        pmAgentId,
        `Operator Steer (highest priority): ${message}\nUpdate plan/tasks and report concise next steps.`,
        {
          emitTopic: `bot:${pmAgentId}:timeline`,
          namespace: `project:${project.slug}`,
          reasoningEffort,
          autonomyLevel,
        },
      );
      if (!turn.ok) {
        ctx.recordTurnFailure({
          agentId: pmAgentId,
          projectId,
          emitTopic: `bot:${pmAgentId}:timeline`,
          eventType: "timeline.item",
          itemKind: "status",
          title: "PM steer failed",
          error: turn.error ?? "PM steer turn failed",
          noticeLevel: "action",
          noticePrefix: `PM steer failed (${project.name})`,
        });
      }

      ctx.core.emitDirectEvent(`project:${projectId}:board`, "board.updated", ctx.getProjectBoardSnapshot(projectId));
      ctx.core.emitDirectEvent("global:status", "status.updated", ctx.getQuietStatusProjection());
    },
    { lane: "interactive", concurrencyKey: (eff) => `agent:${String(eff.payload.pmAgentId ?? "")}` },
  );

  ctx.core.registerEffectHandler(
    "task.run",
    async (eff) => {
      const projectId = String(eff.payload.projectId ?? "");
      const taskId = String(eff.payload.taskId ?? "");
      const agentId = String(eff.payload.agentId ?? "");
      const resumedFromPark = Boolean(eff.payload.resumedFromPark);
      if (resumedFromPark && agentId) {
        const ag = ctx.db.getAgent(agentId);
        if (ag && (ag.status === "requires_action" || ag.status === "idle")) {
          ctx.db.runAtomicWrite(() => {
            ctx.db.updateAgentStatus(agentId, "working", { lastSummary: "Resumed from Checkpoint-Park" });
          });
        }
      }
      if (agentId) {
        ctx.activeAgentEffectIds.set(agentId, eff.id);
      }
      const explicitOverride =
        eff.payload.explicitOverride &&
        typeof eff.payload.explicitOverride === "object" &&
        !Array.isArray(eff.payload.explicitOverride)
          ? (eff.payload.explicitOverride as ExplicitRouteOverride)
          : undefined;
      try {
        await ctx.executePeerTask(projectId, taskId, agentId, explicitOverride ? { explicitOverride } : undefined);
      } finally {
        if (agentId && ctx.activeAgentEffectIds.get(agentId) === eff.id) {
          ctx.activeAgentEffectIds.delete(agentId);
        }
      }
    },
    { lane: "work", concurrencyKey: (eff) => `agent:${String(eff.payload.agentId ?? "")}` },
  );

  ctx.core.registerEffectHandler(
    "mission.quick.turn",
    async (eff) => {
      const projectId = String(eff.payload.projectId ?? "");
      const goalId = String(eff.payload.goalId ?? "");
      const taskId = String(eff.payload.taskId ?? "");
      const agentId = String(eff.payload.agentId ?? "");
      if (agentId) {
        ctx.activeAgentEffectIds.set(agentId, eff.id);
      }
      try {
        await ctx.executeQuickRun({ projectId, goalId, taskId, agentId });
      } finally {
        if (agentId && ctx.activeAgentEffectIds.get(agentId) === eff.id) {
          ctx.activeAgentEffectIds.delete(agentId);
        }
      }
    },
    { lane: "work", concurrencyKey: (eff) => `agent:${String(eff.payload.agentId ?? "")}` },
  );

  ctx.core.registerEffectHandler(
    "schedule.dispatch",
    async (eff) => {
      await ctx.executeScheduleDispatch({
        scheduleId: String(eff.payload.scheduleId ?? ""),
        runId: String(eff.payload.runId ?? ""),
        projectId: String(eff.payload.projectId ?? ""),
        crewId: typeof eff.payload.crewId === "string" ? eff.payload.crewId : null,
        blueprintId: typeof eff.payload.blueprintId === "string" ? eff.payload.blueprintId : null,
        promptTemplate: String(eff.payload.promptTemplate ?? ""),
        budgetUsd: typeof eff.payload.budgetUsd === "number" ? eff.payload.budgetUsd : null,
      });
    },
    { lane: "work", concurrencyKey: (eff) => `schedule:${String(eff.payload.scheduleId ?? eff.id)}` },
  );

  ctx.core.registerEffectHandler(
    "schedule.trigger_now.run",
    async (eff) => {
      const scheduleId = String(eff.payload.scheduleId ?? "");
      const commandId = String(eff.payload.commandId ?? newId("cmd"));
      await ctx.schedulerService.handleScheduleTriggerNow({
        commandId,
        type: "schedule.trigger_now",
        scheduleId,
      });
    },
    { lane: "work", concurrencyKey: (eff) => `schedule_trig:${String(eff.payload.scheduleId ?? eff.id)}` },
  );

  ctx.core.registerEffectHandler(
    "escalation.second_opinion.run",
    async (eff) => {
      await ctx.executeEscalationSecondOpinion({
        escalationId: String(eff.payload.escalationId ?? ""),
        provider: typeof eff.payload.provider === "string" ? eff.payload.provider : undefined,
        model: typeof eff.payload.model === "string" ? eff.payload.model : undefined,
      });
    },
    { lane: "work", concurrencyKey: (eff) => `esc_opinion:${String(eff.payload.escalationId ?? eff.id)}` },
  );

  ctx.core.registerEffectHandler(
    "bot.abort",
    async (eff) => {
      const agentId = String(eff.payload.agentId ?? "");
      const mode = eff.payload.mode === "pause" ? "pause" : "hard_stop";
      const agent = ctx.db.getAgent(agentId);
      if (!agent) return;
      await ctx.abortAndCloseAgentSession(agent, mode);
      if (mode === "hard_stop") {
        await ctx.subagentManager.cleanupSubagentsForParent(agentId);
        await ctx.cleanupUnusedWorktreeOnHardStop(agentId);
      }
    },
    { lane: "control", concurrencyKey: (eff) => `ctrl:${String(eff.payload.agentId ?? "")}` },
  );

  ctx.core.registerEffectHandler(
    "pm.goal.turn",
    async (eff) => {
      const projectId = String(eff.payload.projectId ?? "");
      const pmAgentId = String(eff.payload.pmAgentId ?? "");
      const goalId = String(eff.payload.goalId ?? "");
      const goal = String(eff.payload.goal ?? "");
      const reasoningEffort = eff.payload.reasoningEffort as ReasoningEffort | undefined;
      const autonomyLevel = eff.payload.autonomyLevel as AutonomyLevel | undefined;
      const project = ctx.db.getProject(projectId);
      if (!project) return;

      await ctx.memory
        .ingestDocument({
          docId: `goal:${projectId}:${goalId}`,
          namespace: `project:${project.slug}`,
          content: `Delegated Goal (${goalId}): ${goal}`,
          instant: true,
        })
        .catch(() => {});

      const goalPrompt = [
        `Delegated Goal (${goalId}) for project '${project.name}':`,
        goal,
        "",
        "Use your Team Lead tools (`bf_repo_tree`, `bf_repo_read`, `bf_task_create_batch`, `bf_bot_spawn`, `bf_task_dispatch`) to inspect the codebase, create a crisp task DAG, and dispatch ready root tasks with autonomous=true. The autonomous loop will verify completed tasks and wake you when all tasks pass verification or if any task blocks so you can report via `bf_report_to_manager`.",
      ].join("\n");

      const explicitOverride =
        eff.payload.explicitOverride &&
        typeof eff.payload.explicitOverride === "object" &&
        !Array.isArray(eff.payload.explicitOverride)
          ? (eff.payload.explicitOverride as ExplicitRouteOverride)
          : undefined;
      const turn = await ctx.runAgentTurn(pmAgentId, goalPrompt, {
        emitTopic: `bot:${pmAgentId}:timeline`,
        namespace: `project:${project.slug}`,
        reasoningEffort,
        autonomyLevel,
        ...(explicitOverride ? { explicitOverride } : {}),
      });
      if (!turn.ok) {
        ctx.recordTurnFailure({
          agentId: pmAgentId,
          projectId,
          emitTopic: `bot:${pmAgentId}:timeline`,
          eventType: "timeline.item",
          itemKind: "status",
          title: "PM goal turn failed",
          error: turn.error ?? "PM goal turn failed",
          noticeLevel: "action",
          noticePrefix: `PM goal turn failed (${project.name})`,
        });
      } else {
        ctx.autonomyLoop.dispatchUnblockedTasks(projectId, goalId);
      }

      ctx.core.emitDirectEvent(`project:${projectId}:board`, "board.updated", ctx.getProjectBoardSnapshot(projectId));
      ctx.core.emitDirectEvent("global:status", "status.updated", ctx.getQuietStatusProjection());
    },
    { lane: "interactive", concurrencyKey: (eff) => `agent:${String(eff.payload.pmAgentId ?? "")}` },
  );

  ctx.core.registerEffectHandler(
    "pm.goal.check",
    async (eff) => {
      await ctx.autonomyLoop.executePmGoalCheck({
        projectId: String(eff.payload.projectId ?? ""),
        pmAgentId: String(eff.payload.pmAgentId ?? ""),
        goalId: String(eff.payload.goalId ?? ""),
        outcome: (eff.payload.outcome as "all_verified" | "task_blocked" | "needs_human") ?? "all_verified",
        taskId: typeof eff.payload.taskId === "string" ? eff.payload.taskId : undefined,
        findings: Array.isArray(eff.payload.findings) ? eff.payload.findings.map(String) : undefined,
        checkKey: typeof eff.payload.checkKey === "string" ? eff.payload.checkKey : undefined,
      });
    },
    { lane: "interactive", concurrencyKey: (eff) => `agent:${String(eff.payload.pmAgentId ?? "")}` },
  );

  ctx.core.registerEffectHandler(
    "meta.team_report",
    async (eff) => {
      const projectId = String(eff.payload.projectId ?? "");
      const projectName = String(eff.payload.projectName ?? projectId);
      const goalId = typeof eff.payload.goalId === "string" ? eff.payload.goalId : null;
      const status = String(eff.payload.status ?? "milestone");
      const summary = ctx.scrubber.scrub(String(eff.payload.summary ?? ""));
      const verifiedTaskIds = Array.isArray(eff.payload.verifiedTaskIds)
        ? eff.payload.verifiedTaskIds.map(String)
        : [];
      const blockedReasons = Array.isArray(eff.payload.blockedReasons)
        ? eff.payload.blockedReasons.map((r) => ctx.scrubber.scrub(String(r)))
        : [];

      const card = {
        id: newId("card"),
        projectId,
        goalId,
        kind: status === "completed" ? "review_merge" : status === "blocked" ? "blocked" : "milestone",
        status,
        title:
          status === "completed"
            ? `Ready to Review & Merge: ${projectName}`
            : status === "blocked"
              ? `Attention Needed: ${projectName}`
              : `Milestone Update: ${projectName}`,
        subtitle: summary.slice(0, 180),
        verifiedTaskIds,
        blockedReasons,
        createdAt: Date.now(),
      };
      ctx.core.emitDirectEvent("chat:meta", "chat.artifact_card", card);

      const prompt = [
        `Team Lead Report received for '${projectName}' (${projectId}):`,
        `- Status: ${status}`,
        goalId ? `- Goal ID: ${goalId}` : "",
        verifiedTaskIds.length > 0 ? `- Verified Tasks: ${verifiedTaskIds.join(", ")}` : "",
        blockedReasons.length > 0 ? `- Blocked Reasons: ${blockedReasons.join("; ")}` : "",
        `- Summary: ${summary}`,
        "",
        "Present a calm, concise executive briefing for the operator summarizing the verified outcome and clear Review/Merge next steps.",
      ]
        .filter(Boolean)
        .join("\n");

      const turn = await ctx.runAgentTurn(ctx.metaAgentId, prompt, {
        emitTopic: "chat:meta",
        namespace: "global",
        projectId: projectId || undefined,
      });
      if (!turn.ok) {
        ctx.recordTurnFailure({
          agentId: ctx.metaAgentId,
          projectId: projectId || undefined,
          emitTopic: "chat:meta",
          eventType: "chat.message",
          itemKind: "message",
          title: "Meta-Orchestrator report briefing failed",
          error: turn.error ?? "Meta-Orchestrator team report failed",
          noticeLevel: "warn",
          noticePrefix: "Meta-Orchestrator report error",
        });
      }
    },
    { lane: "interactive", concurrencyKey: () => `agent:${ctx.metaAgentId}` },
  );

  ctx.core.registerEffectHandler(
    "subagent.run",
    async (eff) => {
      const subagentId = String(eff.payload.subagentId ?? "");
      if (subagentId) {
        ctx.activeAgentEffectIds.set(subagentId, eff.id);
      }
      try {
        await ctx.subagentManager.executeSubagentTurn({
          projectId: String(eff.payload.projectId ?? ""),
          parentAgentId: String(eff.payload.parentAgentId ?? ""),
          subagentId,
          prompt: String(eff.payload.prompt ?? ""),
        });
      } finally {
        if (subagentId && ctx.activeAgentEffectIds.get(subagentId) === eff.id) {
          ctx.activeAgentEffectIds.delete(subagentId);
        }
      }
    },
    { lane: "work", concurrencyKey: (eff) => `agent:${String(eff.payload.subagentId ?? "")}` },
  );

  ctx.core.registerEffectHandler(
    "bot.message.turn",
    async (eff) => {
      const projectId = String(eff.payload.projectId ?? "");
      const agentId = String(eff.payload.agentId ?? "");
      const message = String(eff.payload.message ?? "");
      const project = ctx.db.getProject(projectId);
      const agent = ctx.db.getAgent(agentId);
      if (!project || !agent || agent.status === "stopped" || agent.status === "paused") return;

      const handoverHopCount =
        typeof eff.payload.handoverHopCount === "number" && Number.isFinite(eff.payload.handoverHopCount)
          ? Math.max(0, Math.trunc(eff.payload.handoverHopCount))
          : null;
      ctx.activeAgentEffectIds.set(agent.id, eff.id);
      const handoverHopEntry = handoverHopCount !== null ? { hop: handoverHopCount, setAt: Date.now() } : null;
      if (handoverHopEntry !== null) {
        ctx.activePmHandoverHops.set(agent.id, handoverHopEntry);
      }
      try {
        const turn = await ctx.runAgentTurn(agent.id, message, {
          emitTopic: `bot:${agent.id}:timeline`,
          namespace: `project:${project.slug}`,
        });
        if (!turn.ok) {
          ctx.recordTurnFailure({
            agentId: agent.id,
            projectId,
            emitTopic: `bot:${agent.id}:timeline`,
            eventType: "timeline.item",
            itemKind: "status",
            title: "Bot guidance turn failed",
            error: turn.error ?? "Bot guidance turn failed",
            noticeLevel: "warn",
            noticePrefix: `${agent.name} turn error`,
          });
        }
      } finally {
        if (ctx.activeAgentEffectIds.get(agent.id) === eff.id) {
          ctx.activeAgentEffectIds.delete(agent.id);
        }
        if (handoverHopEntry !== null && ctx.activePmHandoverHops.get(agent.id) === handoverHopEntry) {
          ctx.activePmHandoverHops.delete(agent.id);
        }
      }

      ctx.core.emitDirectEvent(`project:${projectId}:board`, "board.updated", ctx.getProjectBoardSnapshot(projectId));
      ctx.core.emitDirectEvent("global:status", "status.updated", ctx.getQuietStatusProjection());
    },
    { lane: "work", concurrencyKey: (eff) => `agent:${String(eff.payload.agentId ?? "")}` },
  );

  ctx.core.registerEffectHandler(
    "task.merge.run",
    async (eff) => {
      await ctx.executeTaskMerge({
        projectId: String(eff.payload.projectId ?? ""),
        taskId: String(eff.payload.taskId ?? ""),
        agentId: typeof eff.payload.agentId === "string" ? eff.payload.agentId : null,
        worktreePath: String(eff.payload.worktreePath ?? ""),
        branch: String(eff.payload.branch ?? ""),
        strategy: eff.payload.strategy === "merge_commit" ? "merge_commit" : "squash",
        commitMessage: String(eff.payload.commitMessage ?? ""),
      });
    },
    { lane: "control", concurrencyKey: (eff) => `merge:${String(eff.payload.projectId ?? eff.id)}` },
  );

  ctx.core.registerEffectHandler(
    "task.verify.run",
    async (eff) => {
      const projectId = String(eff.payload.projectId ?? "");
      const taskId = String(eff.payload.taskId ?? "");
      const checks = Array.isArray(eff.payload.checks) ? eff.payload.checks.map(String) : undefined;
      await ctx.executeTaskVerification(projectId, taskId, checks);
    },
    {
      lane: "work",
      concurrencyKey: (eff) => String(eff.payload.taskId ?? eff.payload.proposalId ?? eff.payload.debateId ?? eff.id),
    },
  );

  ctx.core.registerEffectHandler(
    "selfmod.verify.run",
    async (eff) => {
      const proposalId = String(eff.payload.proposalId ?? "");
      await ctx.executeSelfModVerification(proposalId);
    },
    {
      lane: "work",
      concurrencyKey: (eff) => String(eff.payload.taskId ?? eff.payload.proposalId ?? eff.payload.debateId ?? eff.id),
    },
  );

  ctx.core.registerEffectHandler(
    "debate.escalate.pm",
    async (eff) => {
      const projectId = String(eff.payload.projectId ?? "");
      const debateId = String(eff.payload.debateId ?? "");
      await ctx.executeDebatePmEscalation(projectId, debateId);
    },
    {
      lane: "work",
      concurrencyKey: (eff) => {
        const projectId = String(eff.payload.projectId ?? "");
        const pm = projectId
          ? ctx.db.listAgents(projectId).find((a) => a.scope === "project" && a.status !== "stopped")
          : null;
        return pm ? `agent:${pm.id}` : `debate:${String(eff.payload.debateId ?? eff.id)}`;
      },
    },
  );

  ctx.core.registerEffectHandler(
    "checkpoint.rollback.run",
    async (eff) => {
      const projectId = String(eff.payload.projectId ?? "");
      const agentId = String(eff.payload.agentId ?? "");
      const currentCwd = String(eff.payload.currentCwd ?? "");
      const checkpointId = String(eff.payload.checkpointId ?? "");
      await ctx.executeCheckpointRollback(projectId, agentId, currentCwd, checkpointId);
    },
    {
      lane: "control",
      concurrencyKey: (eff) => `ckpt:${String(eff.payload.agentId ?? eff.id)}`,
    },
  );

  ctx.core.registerEffectHandler(
    "preview.start.run",
    async (eff) => {
      const projectId = String(eff.payload.projectId ?? "");
      try {
        const status = await ctx.previewService.startPreview(projectId, {
          command: typeof eff.payload.command === "string" ? eff.payload.command : undefined,
          url: typeof eff.payload.url === "string" ? eff.payload.url : undefined,
          port: typeof eff.payload.port === "number" ? eff.payload.port : undefined,
          cwd: typeof eff.payload.cwd === "string" ? eff.payload.cwd : undefined,
          mode: eff.payload.mode === "embed" ? "embed" : "stream",
        });
        ctx.core.emitDirectEvent(`project:${projectId}:previews`, "preview.status", status);
      } catch (err) {
        ctx.core.emitDirectEvent(`project:${projectId}:previews`, "preview.error", {
          projectId,
          command: "preview.start",
          error: ctx.scrubber.scrub(err instanceof Error ? err.message : String(err)),
        });
      }
    },
    { lane: "work", concurrencyKey: (eff) => `preview:${String(eff.payload.projectId ?? eff.id)}` },
  );

  ctx.core.registerEffectHandler(
    "preview.stop.run",
    async (eff) => {
      const projectId = String(eff.payload.projectId ?? "");
      const sessionId = typeof eff.payload.sessionId === "string" ? eff.payload.sessionId : undefined;
      const status = await ctx.previewService.stopPreview(projectId, sessionId);
      if (status) {
        ctx.core.emitDirectEvent(`project:${projectId}:previews`, "preview.status", status);
      }
    },
    { lane: "control", concurrencyKey: (eff) => `preview:${String(eff.payload.projectId ?? eff.id)}` },
  );

  ctx.core.registerEffectHandler(
    "preview.visual_qa.run",
    async (eff) => {
      const projectId = String(eff.payload.projectId ?? "");
      try {
        const evidence = await ctx.previewService.runVisualQa(projectId, {
          taskId: typeof eff.payload.taskId === "string" ? eff.payload.taskId : undefined,
          url: typeof eff.payload.url === "string" ? eff.payload.url : undefined,
          route: typeof eff.payload.route === "string" ? eff.payload.route : undefined,
          viewports: Array.isArray(eff.payload.viewports)
            ? (eff.payload.viewports.filter((v): v is "desktop" | "mobile" => v === "desktop" || v === "mobile"))
            : undefined,
          label: typeof eff.payload.label === "string" ? eff.payload.label : undefined,
        });
        ctx.core.emitDirectEvent(`project:${projectId}:previews`, "preview.visual_qa.completed", {
          projectId,
          report: evidence.report,
          images: evidence.images,
        });
      } catch (err) {
        ctx.core.emitDirectEvent(`project:${projectId}:previews`, "preview.error", {
          projectId,
          command: "preview.visual_qa",
          error: ctx.scrubber.scrub(err instanceof Error ? err.message : String(err)),
        });
      }
    },
    { lane: "work", concurrencyKey: (eff) => `preview_qa:${String(eff.payload.projectId ?? eff.id)}` },
  );

  ctx.core.registerEffectHandler(
    "preview.inspect_at.run",
    async (eff) => {
      const projectId = String(eff.payload.projectId ?? "");
      try {
        const vp =
          eff.payload.viewport && typeof eff.payload.viewport === "object"
            ? (eff.payload.viewport as { width: number; height: number })
            : undefined;
        const edit = await ctx.previewService.inspectAt(projectId, {
          url: typeof eff.payload.url === "string" ? eff.payload.url : undefined,
          x: Number(eff.payload.x ?? 0),
          y: Number(eff.payload.y ?? 0),
          viewport: vp,
          selector: typeof eff.payload.selector === "string" ? eff.payload.selector : undefined,
        });
        ctx.core.emitDirectEvent(`project:${projectId}:previews`, "preview.inspected", { projectId, edit });
      } catch (err) {
        ctx.core.emitDirectEvent(`project:${projectId}:previews`, "preview.error", {
          projectId,
          command: "preview.inspect_at",
          error: ctx.scrubber.scrub(err instanceof Error ? err.message : String(err)),
        });
      }
    },
    { lane: "interactive", concurrencyKey: (eff) => `preview:${String(eff.payload.projectId ?? eff.id)}` },
  );

  ctx.core.registerEffectHandler(
    "preview.whatif_apply.run",
    async (eff) => {
      const projectId = String(eff.payload.projectId ?? "");
      try {
        const res = await ctx.previewService.applyWhatIfEdit({
          projectId,
          edit: eff.payload.edit as ElementGroundedEdit,
          instruction: typeof eff.payload.instruction === "string" ? eff.payload.instruction : undefined,
          agentId: typeof eff.payload.agentId === "string" ? eff.payload.agentId : undefined,
        });
        ctx.core.emitDirectEvent(`project:${projectId}:previews`, "preview.whatif_applied", {
          projectId,
          ...res,
        });
      } catch (err) {
        ctx.core.emitDirectEvent(`project:${projectId}:previews`, "preview.error", {
          projectId,
          command: "preview.whatif_apply",
          error: ctx.scrubber.scrub(err instanceof Error ? err.message : String(err)),
        });
      }
    },
    { lane: "work", concurrencyKey: (eff) => `preview:${String(eff.payload.projectId ?? eff.id)}` },
  );

  ctx.core.registerEffectHandler(
    "engagement.cross_check.run",
    async (eff) => {
      await ctx.executeEngagementCrossCheck({
        auditId: String(eff.payload.auditId ?? ""),
        projectId: String(eff.payload.projectId ?? ""),
        builderEngagementId: String(eff.payload.builderEngagementId ?? ""),
        reviewerEngagementId: String(eff.payload.reviewerEngagementId ?? ""),
      });
    },
    { lane: "work", concurrencyKey: (eff) => `audit:${String(eff.payload.auditId ?? eff.id)}` },
  );

  ctx.core.registerEffectHandler(
    "bot.evolution.run",
    async (eff) => {
      await ctx.executeBotEvolution(eff.payload);
    },
    { lane: "work", concurrencyKey: (eff) => `evo:${String(eff.payload.profileId ?? eff.id)}` },
  );

  ctx.core.registerEffectHandler(
    "team_chat.turn",
    async (eff) => {
      await ctx.executeTeamChatTurn({
        projectId: String(eff.payload.projectId ?? ""),
        engagementId: String(eff.payload.engagementId ?? ""),
        agentId: String(eff.payload.agentId ?? ""),
        pmAgentId: typeof eff.payload.pmAgentId === "string" ? eff.payload.pmAgentId : null,
        message: String(eff.payload.message ?? ""),
        isDirectMention: Boolean(eff.payload.isDirectMention),
        reasoningEffort: eff.payload.reasoningEffort as ReasoningEffort | undefined,
        autonomyLevel: eff.payload.autonomyLevel as AutonomyLevel | undefined,
      });
    },
    { lane: "interactive", concurrencyKey: (eff) => `agent:${String(eff.payload.agentId ?? eff.id)}` },
  );
}
