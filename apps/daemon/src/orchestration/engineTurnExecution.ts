import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  newId,
  type AnnotationRecord,
  type AutonomyLevel,
  type ChatToolCallEvent,
  type ChatTurnCompletionEvent,
  type ExplicitRouteOverride,
  type ReasoningEffort,
  type SubscriptionTopic,
  type TaskRecord,
  type TimelineItem,
} from "@bot-factory/shared";
import { scrubToolCallTitle } from "../config";
import { captureCheckpoint, listWorktreeChangedFiles, runGit, writeTaskHandoff } from "../git/worktrees";
import { isExternalMcpToolName } from "../mcp/mcpServerRegistry";
import { DEFAULT_TURN_RECALL_BUDGET_MS } from "../memory/memoryEngine";
import { resolveTurnExecutionTarget } from "../runtimes/providerInstances";
import { resolveSafeProjectFile } from "../rpc/server";
import type { RuntimeSessionHandle, ToolCallExecutor, ToolDefinition } from "../runtimes/types";
import { expectDefined } from "../utils/assertions";
import { getMainManagerTools, getTeamLeadTools } from "./agentTools";
import { filterToolsByAllowlist, getPeerBotTools, wrapExecutorWithAllowlist } from "./codingTools";
import { handleMcpToolCall } from "./engineMcpTools";
import type { EngineOperations } from "./engineContext";
import type { AcquireLeaseResult } from "./taskLeaseManager";

export interface ObservationHistoryItem {
  role: "user" | "assistant" | "system";
  content: string;
  kind?: string;
  isObservation?: boolean;
}

const DEFAULT_OBSERVATION_KEEP_RECENT = 10;
const DEFAULT_OBSERVATION_MAX_CHARS = 500;

function looksLikeToolObservation(item: ObservationHistoryItem): boolean {
  if (item.isObservation || item.kind === "tool_call") return true;
  const content = item.content;
  if (content.startsWith("Compaction Gen #") || content.startsWith("Prior summary")) {
    return false;
  }
  return (
    content.includes("<tool_output>") ||
    content.includes("[tool_result]") ||
    content.includes("```") ||
    content.length > DEFAULT_OBSERVATION_MAX_CHARS
  );
}

/**
 * Observation Masking: keeps the most recent `keepRecent` (default 10) tool
 * observations intact and replaces older oversized observations with concise
 * artifact pointer summaries before sending turns.
 */
export function applyObservationMasking(
  history: ObservationHistoryItem[],
  opts?: { keepRecent?: number; maxChars?: number; spillDir?: string },
): Array<{ role: "user" | "assistant" | "system"; content: string }> {
  const keepRecent = Math.max(0, Math.trunc(opts?.keepRecent ?? DEFAULT_OBSERVATION_KEEP_RECENT));
  const maxChars = Math.max(80, Math.trunc(opts?.maxChars ?? DEFAULT_OBSERVATION_MAX_CHARS));

  const obsIndices: number[] = [];
  for (let i = 0; i < history.length; i += 1) {
    const entry = history[i];
    if (entry && looksLikeToolObservation(entry)) {
      obsIndices.push(i);
    }
  }

  const protectedStart = Math.max(0, obsIndices.length - keepRecent);
  const protectedSet = new Set(obsIndices.slice(protectedStart));

  return history.map((entry, idx) => {
    if (protectedSet.has(idx) || !looksLikeToolObservation(entry) || entry.content.length <= maxChars) {
      return { role: entry.role, content: entry.content };
    }

    const digest = createHash("sha256").update(entry.content).digest("hex").slice(0, 12);
    const firstLine = entry.content.replace(/\s+/g, " ").trim().slice(0, 140);
    let pointer = `obs:${digest}`;

    if (opts?.spillDir) {
      try {
        mkdirSync(opts.spillDir, { recursive: true });
        const spillName = `obs-${digest}.txt`;
        const spillPath = join(opts.spillDir, spillName);
        if (!existsSync(spillPath)) {
          writeFileSync(spillPath, entry.content, "utf8");
        }
        pointer = `artifacts/observations/${spillName}`;
      } catch {
        // Non-fatal spill failure falls back to digest pointer
      }
    }

    return {
      role: entry.role,
      content: `[Observation masked (${entry.content.length} chars) -> ${pointer} | summary: ${firstLine}]`,
    };
  });
}

export async function executePeerTask(
  ctx: EngineOperations,
  projectId: string,
  taskId: string,
  agentId: string,
  opts?: { explicitOverride?: ExplicitRouteOverride },
): Promise<void> {
  const project = ctx.db.getProject(projectId);
  const task = ctx.db.getTask(taskId);
  const agent = ctx.db.getAgent(agentId);
  if (!project || !task || !agent) return;
  if (agent.status === "stopped" || agent.status === "paused") return;

  const cwd =
    (task.worktreePath && existsSync(task.worktreePath) ? task.worktreePath : null) ??
    agent.worktreePath ??
    project.repoPath;
  let lease: AcquireLeaseResult | null = null;
  try {
    lease = ctx.taskLeaseManager.acquireLease(projectId, taskId, agentId, task.ownedPaths ?? []);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.startsWith("artifact_lock_conflict:")) {
      ctx.db.runAtomicWrite(() => {
        const freshTask = ctx.db.getTask(task.id);
        if (freshTask && freshTask.status === "claimed") {
          ctx.db.upsertTask({ ...freshTask, status: "ready", assignedAgentId: null, updatedAt: Date.now() });
        }
        const freshAgent = ctx.db.getAgent(agent.id);
        if (freshAgent && freshAgent.status === "working") {
          ctx.db.updateAgentStatus(agent.id, "idle", { lastSummary: `Deferred: ${msg}` });
        }
        ctx.db.addInboxNotice("warn", `Task '${task.title}' deferred due to ${msg}`, {
          projectId,
          agentId,
        });
      });
      ctx.core.emitDirectEvent(`project:${project.id}:board`, "board.updated", ctx.getProjectBoardSnapshot(project.id));
      ctx.core.emitDirectEvent("global:status", "status.updated", ctx.getQuietStatusProjection());
      return;
    }
    throw err;
  }

  let latestCheckpointSha: string | undefined = lease.task.checkpointSha ?? task.checkpointSha ?? undefined;
  const stopHeartbeat = ctx.taskLeaseManager.startHeartbeat(taskId, lease.leaseToken, {
    agentId,
    intervalMs: 30_000,
    getCheckpointSha: () => latestCheckpointSha,
  });

  try {
    if (!lease.task.baseCommitSha) {
      const headRes = await runGit(["rev-parse", "HEAD"], cwd, { allowFail: true });
      if (headRes.code === 0 && headRes.stdout) {
        const fresh = ctx.db.getTask(taskId);
        if (fresh && !fresh.baseCommitSha) {
          ctx.db.runAtomicWrite(() => {
            ctx.db.upsertTask({ ...fresh, baseCommitSha: headRes.stdout, updatedAt: Date.now() });
          });
        }
      }
    }

    await ctx.taskLeaseManager
      .restoreFromCheckpointIfPresent({
        taskId,
        agentId,
        currentCwd: cwd,
      })
      .catch(() => {});

    const annotation = task.sourceAnnotationId ? ctx.db.getAnnotation(task.sourceAnnotationId) : null;
    const turn = await ctx.runAgentTurn(
      agent.id,
      `Execute task ${task.id}: ${task.title}\n\nSpecification:\n${task.specMd}`,
      {
        emitTopic: `bot:${agent.id}:timeline`,
        namespace: `project:${project.slug}`,
        imageDataUrl: annotation?.snapshotDataUrl ?? null,
        taskId: task.id,
        missionId: task.missionId ?? undefined,
        ...(opts?.explicitOverride ? { explicitOverride: opts.explicitOverride } : {}),
      },
    );

    // If agent was paused/stopped/parked mid-turn, capture best-effort checkpoint SHA and skip completion mutations
    if (turn.aborted) {
      try {
        const nextTurn = ctx.db.incrementAgentTurnCounter(agent.id);
        const cp = await captureCheckpoint(ctx.db, { agentId: agent.id, cwd, turnNum: nextTurn });
        latestCheckpointSha = cp.commitSha;
        const fresh = ctx.db.getTask(task.id);
        if (fresh) {
          ctx.db.runAtomicWrite(() => {
            ctx.db.upsertTask({ ...fresh, checkpointSha: cp.commitSha, updatedAt: Date.now() });
          });
        }
      } catch {
        // Non-git fallback
      }
      return;
    }

    const agentAfterTurn = ctx.db.getAgent(agent.id);
    if (!agentAfterTurn || agentAfterTurn.status === "stopped" || agentAfterTurn.status === "paused") return;

    // Clean up any depth-1 child subagents spawned during this task turn so slots/worktrees never leak across tasks or retries
    await ctx.subagentManager.cleanupSubagentsForParent(agent.id).catch(() => {});

    if (!turn.ok) {
      try {
        const nextTurn = ctx.db.incrementAgentTurnCounter(agent.id);
        const cp = await captureCheckpoint(ctx.db, { agentId: agent.id, cwd, turnNum: nextTurn });
        latestCheckpointSha = cp.commitSha;
      } catch {
        // Non-git fallback
      }

      const errMsg = ctx.scrubber.scrub(turn.error ?? "Task turn failed");
      const failure = ctx.db.runAtomicWrite(() => {
        const freshAgent = ctx.db.getAgent(agent.id);
        if (!freshAgent || freshAgent.status === "stopped" || freshAgent.status === "paused") return null;
        const freshTask = ctx.db.getTask(task.id);
        const now = Date.now();
        const blockedTask: TaskRecord | null = freshTask
          ? {
              ...freshTask,
              status: freshTask.status === "merged" ? "merged" : freshTask.status === "awaiting_human" ? "awaiting_human" : "blocked",
              checkpointSha: latestCheckpointSha ?? freshTask.checkpointSha ?? null,
              updatedAt: now,
            }
          : null;
        if (blockedTask) {
          ctx.db.upsertTask(blockedTask);
        }
        const errItem: TimelineItem = {
          id: newId("msg"),
          agentId: freshAgent.id,
          sessionId: freshAgent.activeSessionId ?? expectDefined(agent.activeSessionId),
          seq: 0,
          kind: "status",
          role: "system",
          title: "Task turn failed",
          content: `Task '${freshTask?.title ?? task.title}' blocked: ${errMsg}`,
          createdAt: now,
        };
        if (freshAgent.activeSessionId) {
          ctx.db.appendMessage(errItem);
        }
        ctx.db.updateAgentStatus(freshAgent.id, "error", { lastSummary: errMsg.slice(0, 90) });
        ctx.db.addInboxNotice("action", `${freshAgent.name} failed on '${freshTask?.title ?? task.title}': ${errMsg.slice(0, 120)}`, {
          projectId: project.id,
          agentId: freshAgent.id,
        });
        return { blockedTask, errItem };
      });
      if (failure) {
        ctx.core.emitDirectEvent(`bot:${agent.id}:timeline`, "timeline.item", failure.errItem);
        if (failure.blockedTask) {
          ctx.core.emitDirectEvent(`project:${project.id}:board`, "task.updated", failure.blockedTask);
        }
        ctx.core.emitDirectEvent("global:status", "status.updated", ctx.getQuietStatusProjection());
        ctx.autonomyLoop.onPeerTaskFailed(project.id, task.id, errMsg);
      }
      return;
    }

    const summaryText = turn.text;

    // If this was a doc annotation fix, record a traceable revision note cleanly ONLY within allowed project artifact dirs
    const changedFiles: string[] = [];
    if (annotation && annotation.targetType === "doc") {
      let docAbs: string | null = null;
      try {
        docAbs = resolveSafeProjectFile(project.rootPath, annotation.filePath);
      } catch {
        docAbs = null;
      }
      if (docAbs && existsSync(docAbs)) {
        const current = readFileSync(docAbs, "utf8");
        const marker = `\n> _Bot-Factory Fix (${task.id}): ${annotation.comment} — addressed by ${agent.name}._\n`;
        if (!current.includes(task.id)) {
          writeFileSync(docAbs, `${current.trimEnd()}\n${marker}`, "utf8");
          changedFiles.push(annotation.filePath);
        }
      }
    }

    const isRealCliOrAcp = agent.runtimeType !== "native_http" && process.env.BOT_FACTORY_OFFLINE_MOCK !== "1";
    if (!isRealCliOrAcp) {
      // Offline / native simulation fallback: record a task marker file inside the isolated worktree so Git checkpoint captures a concrete diff
      const wtNote = join(cwd, `.bf-task-${task.id}.md`);
      writeFileSync(wtNote, `# ${task.title}\n\nCompleted by ${agent.name} (${agent.provider}/${agent.model})\n\n${summaryText}\n`, "utf8");
      changedFiles.push(`.bf-task-${task.id}.md`);
    }

    const gitChangedFiles = await listWorktreeChangedFiles(cwd).catch(() => []);
    const allChangedFiles = [...new Set([...changedFiles, ...gitChangedFiles])];

    // Separate milestone (T3 invariant): turn finished -> now capture workspace-scoped hidden Git checkpoint!
    const nextTurn = ctx.db.incrementAgentTurnCounter(agent.id);
    let checkpointRef: string | null = null;
    try {
      const cp = await captureCheckpoint(ctx.db, { agentId: agent.id, cwd, turnNum: nextTurn });
      checkpointRef = cp.refName;
      latestCheckpointSha = cp.commitSha;
    } catch {
      // Non-git fallback stays safe
    }

    const existingTask = ctx.db.getTask(task.id);
    const botWroteHandoff =
      isRealCliOrAcp &&
      Boolean(existingTask?.handoffPath) &&
      existsSync(join(project.rootPath, expectDefined(expectDefined(existingTask).handoffPath)));
    const handoffPath = botWroteHandoff
      ? expectDefined(expectDefined(existingTask).handoffPath)
      : writeTaskHandoff(project.rootPath, task.id, {
          title: task.title,
          summary: summaryText,
          changedFiles: allChangedFiles,
          testsRun: isRealCliOrAcp ? [] : ["worktree-checkpoint-verified"],
          notes: checkpointRef ? `Checkpoint ref: ${checkpointRef}` : undefined,
        });

    const persisted = ctx.db.runAtomicWrite(() => {
      const freshAgent = ctx.db.getAgent(agent.id);
      if (!freshAgent || freshAgent.status === "stopped" || freshAgent.status === "paused") return null;
      const freshTask = ctx.db.getTask(task.id);
      if (!freshTask) return null;
      const annId = freshTask.sourceAnnotationId ?? annotation?.id ?? null;
      const freshAnn = annId ? ctx.db.getAnnotation(annId) : null;

      const now = Date.now();
      const completedTask: TaskRecord = {
        ...freshTask,
        status: freshTask.status === "merged" ? "merged" : "in_review",
        handoffPath,
        checkpointSha: latestCheckpointSha ?? freshTask.checkpointSha ?? null,
        updatedAt: now,
      };

      const handoffItem: TimelineItem = {
        id: newId("msg"),
        agentId: freshAgent.id,
        sessionId: freshAgent.activeSessionId ?? expectDefined(agent.activeSessionId),
        seq: 0,
        kind: "handoff",
        role: "assistant",
        title: `Handoff written: ${handoffPath}`,
        content: summaryText,
        filePath: handoffPath,
        checkpointRef,
        createdAt: now,
      };

      ctx.db.upsertTask(completedTask);
      ctx.db.appendMessage(handoffItem);
      ctx.db.updateAgentStatus(freshAgent.id, "waiting_review", { lastSummary: `Handoff ready (${handoffPath})` });

      let updatedAnn: AnnotationRecord | null = null;
      if (freshAnn) {
        updatedAnn = {
          ...freshAnn,
          status: freshAnn.status === "approved" ? "approved" : "resolved_pending_review",
          updatedAt: now,
        };
        ctx.db.upsertAnnotation(updatedAnn);
      }

      ctx.db.addInboxNotice("info", `${freshAgent.name} finished '${freshTask.title}' → ready for review`, {
        projectId: project.id,
        agentId: freshAgent.id,
      });

      return { completedTask, handoffItem, updatedAnn };
    });

    if (!persisted) return;

    ctx.core.emitDirectEvent(`bot:${agent.id}:timeline`, "timeline.item", persisted.handoffItem);
    ctx.core.emitDirectEvent(`project:${project.id}:board`, "task.updated", persisted.completedTask);
    if (persisted.updatedAnn) {
      ctx.core.emitDirectEvent(`project:${project.id}:previews`, "annotation.updated", persisted.updatedAnn);
    }
    ctx.core.emitEphemeralEvent("global:status", "status.updated", ctx.db.getQuietStatusCounts());
    ctx.autonomyLoop.onPeerTaskCompleted(project.id, task.id);
  } finally {
    stopHeartbeat();
    ctx.taskLeaseManager.releaseLease(taskId, lease.leaseToken);
  }
}

export async function runAgentTurn(
  ctx: EngineOperations,
  agentId: string,
  userText: string,
  opts: {
    emitTopic: SubscriptionTopic;
    namespace: string;
    imageDataUrl?: string | null;
    projectId?: string;
    taskId?: string;
    missionId?: string;
    reasoningEffort?: ReasoningEffort;
    autonomyLevel?: AutonomyLevel;
    recallBudgetMs?: number;
    explicitOverride?: ExplicitRouteOverride;
  },
): Promise<{ ok: boolean; text: string; error?: string; aborted?: boolean }> {
  const agent = ctx.db.getAgent(agentId);
  if (!agent?.activeSessionId) throw new Error(`Agent/session missing: ${agentId}`);
  const session = ctx.db.getSession(agent.activeSessionId);
  if (!session) throw new Error(`Session missing: ${agent.activeSessionId}`);

  const turnControlGen = ctx.agentControlGen.get(agent.id) ?? 0;
  const isAbortedByControl = () => (ctx.agentControlGen.get(agent.id) ?? 0) !== turnControlGen;

  const prefs = ctx.agentTurnPrefs.get(agent.id);
  const reasoningEffort = opts.reasoningEffort ?? prefs?.reasoningEffort ?? agent.reasoningEffort;
  const autonomyLevel = opts.autonomyLevel ?? prefs?.autonomyLevel ?? agent.autonomyLevel;
  const botTimelineTopic: SubscriptionTopic = `bot:${agent.id}:timeline`;
  const effectiveProjectId = opts.projectId ?? agent.projectId ?? undefined;
  const projectForRoute = effectiveProjectId ? ctx.db.getProject(effectiveProjectId) : null;
  const turnTarget = resolveTurnExecutionTarget({
    db: ctx.db,
    router: ctx.router,
    config: ctx.runtimeCfg.config,
    secrets: ctx.runtimeCfg.secrets,
    baseProvider: agent.provider,
    baseModel: agent.model,
    baseRuntimeKind: agent.runtimeType,
    agentProviderInstanceId: agent.providerInstanceId ?? null,
    agentHarness: agent.harness ?? null,
    explicitOverride: opts.explicitOverride ?? null,
    projectOverrides: projectForRoute?.routingOverrides,
  });
  const effectiveRuntimeKind = turnTarget.route.runtimeKind;
  const effectiveProvider = turnTarget.route.provider;
  const effectiveModel = turnTarget.route.model;
  const effectiveInstanceId = turnTarget.instance?.id ?? null;
  const runtime = ctx.getRuntime(effectiveRuntimeKind);
  const activeTask =
    opts.taskId
      ? ctx.db.getTask(opts.taskId)
      : effectiveProjectId
        ? (ctx.db.listTasks(effectiveProjectId).find((t) => t.assignedAgentId === agent.id && t.status === "claimed") ?? null)
        : null;
  const effectiveTaskId = opts.taskId ?? activeTask?.id ?? undefined;
  const effectiveMissionId = opts.missionId ?? agent.missionId ?? activeTask?.missionId ?? undefined;

  let admission: { id: string } | null = null;
  let handle: RuntimeSessionHandle | undefined;
  let finalText = "";
  let thoughtText = "";
  let runtimeError: string | null = null;
  let receivedDone = false;
  let receivedUsage = false;
  let abortedByBudget = false;

  const turnStartedAt = Date.now();
  const turnSpan = ctx.traceService.startSpan({
    projectId: effectiveProjectId ?? null,
    missionId: effectiveMissionId ?? null,
    taskId: effectiveTaskId ?? null,
    agentId: agent.id,
    sessionId: session.id,
    profileId: agent.profileId ?? null,
    engagementId: agent.engagementId ?? null,
    name: "agent.turn",
    kind: "turn",
    attributes: {
      runtime: effectiveRuntimeKind,
      driver: turnTarget.driver,
      provider: effectiveProvider,
      model: effectiveModel,
      ...(effectiveInstanceId ? { providerInstanceId: effectiveInstanceId } : {}),
      ...(turnTarget.configDir ? { configDir: turnTarget.configDir } : {}),
      explicitOverride: turnTarget.usedExplicitOverride,
      scope: agent.scope,
    },
  });
  let spanEnded = false;
  let turnTokensIn = 0;
  let turnTokensOut = 0;
  let turnCostUsd = 0;
  const toolCallStates = new Map<
    string,
    {
      startedAt: number;
      finishedAt: number | null;
      durationMs: number | null;
      emittedChatStatus: TimelineItem["toolStatus"] | null;
    }
  >();
  const finishTurnSpan = (status: "ok" | "error", extra?: Record<string, unknown>) => {
    if (spanEnded) return;
    spanEnded = true;
    turnSpan.end(status, {
      durationMs: Math.max(0, Date.now() - turnStartedAt),
      runtime: effectiveRuntimeKind,
      driver: turnTarget.driver,
      provider: effectiveProvider,
      model: effectiveModel,
      ...(effectiveInstanceId ? { providerInstanceId: effectiveInstanceId } : {}),
      ...(turnTarget.configDir ? { configDir: turnTarget.configDir } : {}),
      explicitOverride: turnTarget.usedExplicitOverride,
      ...(agent.profileId ? { profileId: agent.profileId } : {}),
      ...(agent.engagementId ? { engagementId: agent.engagementId } : {}),
      tokenIn: turnTokensIn,
      tokenOut: turnTokensOut,
      costUsd: turnCostUsd,
      ...extra,
    });
  };

  ctx.bumpActiveAgentTurns(agent.id, 1);
  try {
    admission = ctx.db.runAtomicWrite(() => ctx.db.enqueueAdmission(session.id, userText, "started"));

    handle = ctx.sessionHandles.get(session.id);
    if (
      handle &&
      ((handle.runtimeKind === "acp_stdio" && !ctx.acpRuntime.isSessionAlive(handle.sessionId)) ||
        (handle.runtimeKind === "cli_stream" && !ctx.cliRuntime?.isSessionAlive(handle.sessionId)))
    ) {
      ctx.sessionHandles.delete(session.id);
      ctx.revokeMcpTokensForAgent(agent.id);
      handle = undefined;
    }

    // A runtime session owns its provider/model at startup. If the operator
    // changed the agent model while a turn was active, retire the stale cached
    // session before the next idle turn rather than silently continuing on the
    // old model.
    if (
      handle &&
      ((handle.provider !== undefined && handle.provider !== effectiveProvider) ||
        (handle.model !== undefined && handle.model !== effectiveModel) ||
        handle.runtimeKind !== effectiveRuntimeKind ||
        (handle.providerInstanceId ?? null) !== effectiveInstanceId ||
        (handle.driver !== undefined && handle.driver !== turnTarget.driver))
    ) {
      const staleHandle = handle;
      ctx.sessionHandles.delete(session.id);
      ctx.revokeMcpTokensForAgent(agent.id);
      handle = undefined;
      await ctx.getRuntime(staleHandle.runtimeKind).closeSession(staleHandle).catch(() => {});
      const latestAfterClose = ctx.db.getAgent(agent.id);
      if (isAbortedByControl() || !latestAfterClose || latestAfterClose.status === "stopped" || latestAfterClose.status === "paused") {
        ctx.db.runAtomicWrite(() => {
          if (admission) ctx.db.updateAdmissionStatus(admission.id, "terminal");
        });
        const errCode = `agent_${latestAfterClose?.status ?? "missing"}`;
        finishTurnSpan("error", { errorMessage: errCode, aborted: true });
        return { ok: false, text: "", error: errCode, aborted: true };
      }
    }
    if (!handle) {
      ctx.revokeMcpTokensForAgent(agent.id);
      const supportsMcp = effectiveRuntimeKind === "acp_stdio" || effectiveRuntimeKind === "cli_stream";
      const mcpToken = supportsMcp
        ? ctx.mintMcpToken(agent.projectId ?? null, agent.id, session.id, agent.scope, agent.engagementId ?? null)
        : "";
      const mcpBridgeScript = resolve(import.meta.dir, "../mcp/mcpBridge.ts");
      const startProfile = agent.profileId ? ctx.db.getBotProfile(agent.profileId) : null;
      const startAllowedTools =
        startProfile?.allowedTools && startProfile.allowedTools.length > 0 ? startProfile.allowedTools : undefined;
      const startCwd =
        (activeTask?.worktreePath && existsSync(activeTask.worktreePath) ? activeTask.worktreePath : null) ??
        agent.worktreePath ??
        ctx.runtimeCfg.rootDir;

      const boundExternalMcpServers =
        supportsMcp && agent.profileId
          ? ctx.mcpServerRegistry.getBoundMcpServersForProfile(agent.profileId)
          : [];
      const mcpServers = supportsMcp
        ? [
            {
              name: "bot-factory",
              command: "bun",
              args: [
                "run",
                mcpBridgeScript,
                "--daemon-url",
                ctx.getDaemonUrl(),
                "--agent",
                agent.id,
                "--scope",
                agent.scope,
                ...(agent.projectId ? ["--project", agent.projectId] : []),
                ...(agent.engagementId ? ["--engagement", agent.engagementId] : []),
              ],
              env: {
                BOT_FACTORY_TOKEN: mcpToken,
                ...(startAllowedTools ? { BOT_FACTORY_ALLOWED_TOOLS: startAllowedTools.join(",") } : {}),
              },
            },
            ...boundExternalMcpServers,
          ]
        : undefined;

      handle = await runtime.startSession({
        agentId: agent.id,
        sessionId: session.id,
        provider: effectiveProvider,
        model: effectiveModel,
        cwd: startCwd,
        systemPrompt: session.systemPrompt,
        mcpServers,
        reasoningEffort,
        autonomyLevel,
        ...(startAllowedTools ? { allowedTools: startAllowedTools } : {}),
        ...(effectiveInstanceId ? { providerInstanceId: effectiveInstanceId } : {}),
        driver: turnTarget.driver,
        ...(turnTarget.configDir ? { configDir: turnTarget.configDir } : {}),
        ...(turnTarget.isolatedEnv ? { isolatedEnv: turnTarget.isolatedEnv } : {}),
        ...(turnTarget.instance?.command ? { commandOverride: turnTarget.instance.command } : {}),
        ...(turnTarget.instance?.args && turnTarget.instance.args.length > 0
          ? { argsOverride: turnTarget.instance.args }
          : {}),
      });
      handle.providerInstanceId = effectiveInstanceId;
      handle.driver = turnTarget.driver;
      const latestAfterStart = ctx.db.getAgent(agent.id);
      if (isAbortedByControl() || !latestAfterStart || latestAfterStart.status === "stopped" || latestAfterStart.status === "paused") {
        const abortMode = latestAfterStart?.status === "paused" ? "pause" : "hard_stop";
        try {
          await runtime.abort(handle, abortMode);
        } catch {
          // ignore cleanup errors
        }
        if (abortMode === "hard_stop") {
          ctx.revokeMcpTokensForAgent(agent.id);
        } else {
          ctx.sessionHandles.set(session.id, handle);
        }
        ctx.db.runAtomicWrite(() => {
          if (admission) ctx.db.updateAdmissionStatus(admission.id, "terminal");
        });
        ctx.core.emitDirectEvent("global:status", "status.updated", ctx.getQuietStatusProjection());
        const errMsg = `Agent ${latestAfterStart?.status ?? "missing"} during session startup`;
        finishTurnSpan("error", { errorMessage: errMsg, aborted: true });
        return {
          ok: false,
          text: "",
          error: errMsg,
          aborted: true,
        };
      }
      ctx.sessionHandles.set(session.id, handle);
      if (handle.pid) {
        ctx.db.runAtomicWrite(() => ctx.db.updateAgentStatus(agent.id, "working", { pid: expectDefined(handle).pid }));
      }
    }

    const filteredHistory = ctx.db
      .listActiveSessionMessages(session.id, 48, { kinds: ["message", "status", "tool_call"] })
      .filter(
        (m) =>
          (m.kind === "message" && (m.role === "user" || m.role === "assistant")) ||
          m.kind === "tool_call" ||
          (m.kind === "status" && Boolean(m.title?.startsWith("Compaction Gen #"))),
      );
    let rawHistory: ObservationHistoryItem[] = filteredHistory
      .slice(-24)
      .map((m) => ({
        role: (m.kind === "status" ? "system" : m.kind === "tool_call" ? "assistant" : m.role) as
          | "user"
          | "assistant"
          | "system",
        content: m.content,
        kind: m.kind,
        isObservation: m.kind === "tool_call",
      }));
    const latestCompaction = [...filteredHistory]
      .reverse()
      .find((m) => m.kind === "status" && Boolean(m.title?.startsWith("Compaction Gen #")));
    if (latestCompaction && !rawHistory.some((h) => h.role === "system" && h.content === latestCompaction.content)) {
      rawHistory = [{ role: "system", content: latestCompaction.content }, ...rawHistory.slice(-23)];
    }
    if (rawHistory.length > 0 && rawHistory[rawHistory.length - 1]?.role === "user" && rawHistory[rawHistory.length - 1]?.content === userText) {
      rawHistory.pop();
    }

    const projectForSpill = effectiveProjectId ? ctx.db.getProject(effectiveProjectId) : null;
    const spillDir = projectForSpill ? join(projectForSpill.rootPath, "artifacts", "observations") : undefined;
    const history = applyObservationMasking(rawHistory, { keepRecent: 10, spillDir });

    const recallBudgetMs = opts.recallBudgetMs ?? DEFAULT_TURN_RECALL_BUDGET_MS;
    const teamNamespace = agent.engagementId ? `team:${agent.engagementId}` : null;
    const [recallResult, teamRecallResult, botRecalled] = await Promise.all([
      ctx.memory
        .recallForTurnWithBudget(opts.namespace, userText, 6, undefined, { budgetMs: recallBudgetMs })
        .catch(() => ({ block: "", timedOut: false, elapsedMs: 0, usedEmbeddings: false, fallbackUsed: false })),
      teamNamespace && teamNamespace !== opts.namespace
        ? ctx.memory
            .recallForTurnWithBudget(teamNamespace, userText, 6, undefined, { budgetMs: recallBudgetMs })
            .catch(() => ({ block: "", timedOut: false, elapsedMs: 0, usedEmbeddings: false, fallbackUsed: false }))
        : Promise.resolve({ block: "", timedOut: false, elapsedMs: 0, usedEmbeddings: false, fallbackUsed: false }),
      agent.profileId
        ? ctx.botMemoryService.recallForBot(agent.profileId, userText, 6, { budgetMs: recallBudgetMs }).catch(() => "")
        : Promise.resolve(""),
    ]);
    if (recallResult.timedOut) {
      const recallSpan = ctx.traceService.startSpan({
        traceId: turnSpan.traceId,
        parentSpanId: turnSpan.spanId,
        projectId: effectiveProjectId ?? null,
        missionId: effectiveMissionId ?? null,
        taskId: effectiveTaskId ?? null,
        agentId: agent.id,
        sessionId: session.id,
        profileId: agent.profileId ?? null,
        engagementId: agent.engagementId ?? null,
        name: "memory.recall",
        kind: "memory",
        attributes: {
          namespace: opts.namespace,
          skippedByBudget: true,
          budgetMs: recallBudgetMs,
          elapsedMs: recallResult.elapsedMs,
          fallbackUsed: recallResult.fallbackUsed,
        },
      });
      recallSpan.end("ok", { skippedByBudget: true, elapsedMs: recallResult.elapsedMs });
      process.stderr.write(
        `[bot-factory] memory recall embedding exceeded ${recallBudgetMs}ms budget (${recallResult.elapsedMs}ms); continuing with fast FTS/cache fallback\n`,
      );
    }
    const memoryContext = recallResult.block || ctx.memory.prefetch(opts.namespace);
    const projectSummary = opts.projectId ? ctx.buildConciseProjectSummary(opts.projectId) : "";
    const skillMatch = ctx.skillMatcher.matchForTurn({
      userText,
      taskSpec: activeTask ? `${activeTask.title}\n${activeTask.specMd}` : undefined,
      profileId: agent.profileId ?? undefined,
    });
    const teamMemoryContext = teamRecallResult.block || (teamNamespace ? ctx.memory.prefetch(teamNamespace) : "");
    const ephemeralContext = [projectSummary, memoryContext, teamMemoryContext, botRecalled, skillMatch.contextBlock]
      .filter(Boolean)
      .join("\n\n");

    const turnProfile = agent.profileId ? ctx.db.getBotProfile(agent.profileId) : null;
    const turnAllowedTools =
      turnProfile?.allowedTools && turnProfile.allowedTools.length > 0 ? turnProfile.allowedTools : undefined;

    let turnTools: ToolDefinition[] | undefined;
    let turnToolExecutor: ToolCallExecutor | undefined;
    if (agent.scope === "global") {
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
      turnTools = mainTools.tools;
      turnToolExecutor = mainTools.onToolCall;
    } else if (agent.scope === "project" && agent.projectId) {
      const pmProject = ctx.db.getProject(agent.projectId);
      if (pmProject) {
        const teamTools = getTeamLeadTools({
          db: ctx.db,
          core: ctx.core,
          memory: ctx.memory,
          scrubber: ctx.scrubber,
          autonomyLoop: ctx.autonomyLoop,
          escalationService: ctx.escalationService,
          pmAgent: agent,
          project: pmProject,
          metaAgentId: ctx.metaAgentId,
          executeCommand: (cmd) => ctx.executeCommand(cmd),
          getQuietStatusProjection: () => ctx.getQuietStatusProjection(),
          getProjectBoardSnapshot: (pid) => ctx.getProjectBoardSnapshot(pid),
        });
        turnTools = teamTools.tools;
        turnToolExecutor = teamTools.onToolCall;
      }
    } else if (
      (agent.scope === "peer" || agent.scope === "sidekick" || agent.scope === "verifier") &&
      agent.projectId
    ) {
      const peerProject = ctx.db.getProject(agent.projectId);
      if (peerProject) {
        const worktreeRoot =
          (activeTask?.worktreePath && existsSync(activeTask.worktreePath) ? activeTask.worktreePath : null) ??
          (agent.worktreePath && existsSync(agent.worktreePath) ? agent.worktreePath : null) ??
          peerProject.repoPath;
        const readonlyOnly =
          agent.scope === "verifier" || (agent.scope === "sidekick" && agent.subagentMode === "readonly");
        const peerTools = getPeerBotTools({
          db: ctx.db,
          scrubber: ctx.scrubber,
          escalationService: ctx.escalationService,
          agent,
          project: peerProject,
          worktreeRoot,
          readonlyOnly,
          allowedTools: turnAllowedTools,
          executeMcpFallback: (toolName, args) =>
            handleMcpToolCall(ctx, toolName, { projectId: peerProject.id, agentId: agent.id, args }),
        });
        turnTools = peerTools.tools;
        turnToolExecutor = peerTools.onToolCall;
      }
    }

    if (agent.profileId && effectiveRuntimeKind === "native_http") {
      const extMcpTools = ctx.mcpServerRegistry.getBoundToolDefinitionsForProfile(agent.profileId);
      if (extMcpTools.length > 0) {
        const boundProfileId = agent.profileId;
        const baseExecutor = turnToolExecutor;
        turnTools = [...(turnTools ?? []), ...extMcpTools];
        turnToolExecutor = async (call) => {
          if (isExternalMcpToolName(call.name)) {
            return await ctx.mcpServerRegistry.invokeBoundToolForProfile(boundProfileId, call.name, call.args);
          }
          if (!baseExecutor) {
            throw new Error(`unknown_tool:${call.name}`);
          }
          return await baseExecutor(call);
        };
      }
    }

    if (turnAllowedTools && turnTools && turnToolExecutor) {
      turnTools = filterToolsByAllowlist(turnTools, turnAllowedTools);
      turnToolExecutor = wrapExecutorWithAllowlist(turnToolExecutor, turnAllowedTools);
    }

    for await (const evt of runtime.sendTurn(handle, {
      userText,
      ephemeralContext: ephemeralContext || undefined,
      history,
      imageDataUrl: opts.imageDataUrl,
      reasoningEffort,
      autonomyLevel,
      tools: turnTools,
      onToolCall: turnToolExecutor,
    })) {
      if (evt.type === "plan") {
        const item: TimelineItem = {
          id: newId("msg"),
          agentId: agent.id,
          sessionId: session.id,
          seq: 0,
          kind: "plan",
          role: "assistant",
          title: "Execution Plan",
          content: evt.items.map((i) => `- [${i.status}] ${i.title}`).join("\n"),
          createdAt: Date.now(),
        };
        if (opts.emitTopic !== "chat:meta") {
          ctx.db.runAtomicWrite(() => ctx.db.appendMessage(item));
          ctx.core.emitDirectEvent(opts.emitTopic, "timeline.item", item);
        }
      } else if (evt.type === "thought") {
        thoughtText += evt.text;
        ctx.core.emitEphemeralEvent(
          opts.emitTopic,
          opts.emitTopic === "chat:meta" ? "chat.thought" : "timeline.delta",
          { agentId: agent.id, sessionId: session.id, kind: "thought", text: evt.text },
        );
      } else if (evt.type === "tool_call") {
        const now = Date.now();
        let state = toolCallStates.get(evt.toolCallId);
        if (!state) {
          state = { startedAt: now, finishedAt: null, durationMs: null, emittedChatStatus: null };
          toolCallStates.set(evt.toolCallId, state);
        }
        const terminal = evt.status === "completed" || evt.status === "failed";
        if (terminal && state.finishedAt === null) {
          state.finishedAt = now;
          state.durationMs = Math.max(0, now - state.startedAt);
        }
        const safeTitle = scrubToolCallTitle(evt.title, ctx.scrubber);
        const safeFilePath = evt.filePath ? ctx.scrubber.scrub(evt.filePath) : undefined;
        const item: TimelineItem = {
          id: newId("msg"),
          agentId: agent.id,
          sessionId: session.id,
          seq: 0,
          kind: "tool_call",
          role: "tool",
          title: safeTitle,
          content: ctx.scrubber.scrub(evt.output ?? evt.diffPreview ?? safeTitle),
          toolCallId: evt.toolCallId,
          toolStatus: evt.status,
          exitCode: evt.exitCode ?? null,
          filePath: safeFilePath,
          diffPreview: evt.diffPreview ? ctx.scrubber.scrub(evt.diffPreview) : undefined,
          startedAt: state.startedAt,
          finishedAt: state.finishedAt,
          durationMs: state.durationMs,
          createdAt: now,
        };
        ctx.db.runAtomicWrite(() => ctx.db.upsertToolCallMessage(item));
        ctx.core.emitDirectEvent(botTimelineTopic, "timeline.item", item);
        if (opts.emitTopic === "chat:meta") {
          // Main-chat clients get one filtered update per tool state transition. Raw
          // output and diff bodies stay in the persisted bot timeline only.
          if (state.emittedChatStatus !== evt.status) {
            state.emittedChatStatus = evt.status;
            const payload = {
              id: item.id,
              agentId: agent.id,
              sessionId: session.id,
              kind: "tool_call",
              role: "tool",
              title: safeTitle,
              toolCallId: evt.toolCallId,
              toolStatus: evt.status,
              exitCode: evt.exitCode ?? null,
              filePath: safeFilePath,
              startedAt: state.startedAt,
              finishedAt: state.finishedAt,
              durationMs: state.durationMs,
              createdAt: now,
            } satisfies ChatToolCallEvent;
            ctx.core.emitDirectEvent("chat:meta", "chat.tool_call", payload);
          }
        }
      } else if (evt.type === "tool_result") {
        // Strict Anti-Log-Spam invariant: tool_results stay on bot timeline, NEVER pushed to chat:meta!
        ctx.core.emitDirectEvent(botTimelineTopic, "tool.result", {
          agentId: agent.id,
          sessionId: session.id,
          toolCallId: evt.toolCallId,
          name: evt.name,
          output: evt.output,
          isError: Boolean(evt.isError),
        });
      } else if (evt.type === "permission_requested") {
        // Handled synchronously via acpRuntime.setOnPermissionRequest
      } else if (evt.type === "permission_escalated") {
        ctx.db.runAtomicWrite(() => {
          const isTimedOutOrClosed =
            evt.reason.startsWith("permission_timeout:") ||
            !ctx.acpRuntime.listPendingPermissions().some((p) => p.agentId === agent.id);
          ctx.db.updateAgentStatus(agent.id, isTimedOutOrClosed ? "error" : "requires_action", {
            lastSummary: evt.reason,
          });
          ctx.db.addInboxNotice("action", `Permission escalated for ${agent.name}: ${evt.reason}`, {
            projectId: agent.projectId ?? undefined,
            agentId: agent.id,
          });
        });
        ctx.core.emitDirectEvent("global:status", "status.updated", ctx.getQuietStatusProjection());
      } else if (evt.type === "usage") {
        receivedUsage = true;
        turnTokensIn += evt.tokenIn;
        turnTokensOut += evt.tokenOut;
        ctx.db.runAtomicWrite(() => ctx.db.addSessionTokenUsage(session.id, evt.tokenIn, evt.tokenOut));
        const usageRes = ctx.costLedgerService.recordTurnUsage({
          provider: effectiveProvider,
          model: effectiveModel,
          runtimeKind: effectiveRuntimeKind,
          projectId: effectiveProjectId ?? null,
          missionId: effectiveMissionId ?? null,
          taskId: effectiveTaskId ?? null,
          agentId: agent.id,
          sessionId: session.id,
          tokenIn: evt.tokenIn,
          tokenOut: evt.tokenOut,
          cacheReadTokens: evt.cacheReadTokens,
          cacheWriteTokens: evt.cacheWriteTokens,
          reportedCostUsd: evt.reportedCostUsd,
        });
        turnCostUsd += usageRes.entry.costUsd;
        if (usageRes.breached) {
          abortedByBudget = true;
          ctx.agentControlGen.set(agent.id, (ctx.agentControlGen.get(agent.id) ?? 0) + 1);
          const scopeLabel = usageRes.scope ? `${usageRes.scope.scopeType}:${usageRes.scope.scopeId}` : "budget";
          ctx.core.commitCommand(newId("cmd"), "budget.breach_abort", () => ({
            result: { agentId: agent.id, aborted: true, scope: usageRes.scope ?? null },
            applyProjections: () => {
              const ag = ctx.db.getAgent(agent.id);
              if (ag && ag.status !== "stopped" && ag.status !== "paused") {
                ctx.db.updateAgentStatus(ag.id, "paused", {
                  lastSummary: `Paused: budget cap breached (${scopeLabel})`,
                });
              }
              ctx.db.addInboxNotice("action", `${agent.name} paused: budget cap breached (${scopeLabel})`, {
                projectId: effectiveProjectId,
                agentId: agent.id,
              });
            },
            events: [
              { topic: `bot:${agent.id}:timeline`, eventType: "agent.status", payload: { agentId: agent.id, status: "paused" } },
              { topic: "global:status", eventType: "status.updated", payload: ctx.getQuietStatusProjection() },
            ],
            effects: [{ effectType: "bot.abort", payload: { agentId: agent.id, mode: "pause" } }],
          }));
          break;
        }
      } else if (evt.type === "rate_limited") {
        const rl = ctx.costLedgerService.recordRateLimit(agent.provider, evt.retryAfterMs);
        ctx.db.runAtomicWrite(() => {
          ctx.db.addInboxNotice(
            "warn",
            `Provider '${agent.provider}' rate-limited${rl.coolingDown ? " (cooldown active)" : ""}`,
            { projectId: effectiveProjectId, agentId: agent.id },
          );
        });
        ctx.core.emitDirectEvent("global:status", "status.updated", ctx.getQuietStatusProjection());
      } else if (evt.type === "text_delta") {
        finalText += evt.text;
        ctx.core.emitEphemeralEvent(
          opts.emitTopic,
          opts.emitTopic === "chat:meta" ? "chat.delta" : "timeline.delta",
          { agentId: agent.id, sessionId: session.id, kind: "text_delta", text: evt.text },
        );
      } else if (evt.type === "done") {
        receivedDone = true;
        finalText = evt.finalText;
      } else if (evt.type === "error") {
        runtimeError = ctx.scrubber.scrub(evt.message || "Runtime error");
      }
    }

    if (abortedByBudget) {
      finalText = ctx.scrubber.scrub(finalText || "[Turn paused: budget cap reached]");
      ctx.db.runAtomicWrite(() => {
        if (admission) ctx.db.updateAdmissionStatus(admission.id, "terminal");
      });
      finishTurnSpan("error", { errorMessage: "budget_cap_breached", aborted: true });
      return { ok: false, text: finalText, error: "budget_cap_breached", aborted: true };
    }

    // If an operator paused/stopped this agent during the turn (even if resumed before unwinding),
    // settle admission cleanly without committing partial handoffs or clobbering the resumed status.
    if (isAbortedByControl()) {
      finalText = ctx.scrubber.scrub(finalText || "[Turn paused/stopped by operator]");
      ctx.db.runAtomicWrite(() => {
        if (admission) ctx.db.updateAdmissionStatus(admission.id, "terminal");
      });
      finishTurnSpan("error", { errorMessage: "turn_aborted_by_control", aborted: true });
      return { ok: false, text: finalText, error: "turn_aborted_by_control", aborted: true };
    }

    if (runtimeError === null && !receivedDone) {
      const latest = ctx.db.getAgent(agent.id);
      if (latest && (latest.status === "paused" || latest.status === "stopped")) {
        finalText = finalText || "[Turn paused/stopped by operator]";
      } else {
        runtimeError = "Runtime stream ended without completion";
      }
    }

    if (runtimeError !== null) {
      if (
        (handle.runtimeKind === "acp_stdio" && !ctx.acpRuntime.isSessionAlive(handle.sessionId)) ||
        (handle.runtimeKind === "cli_stream" && !ctx.cliRuntime?.isSessionAlive(handle.sessionId))
      ) {
        ctx.sessionHandles.delete(session.id);
        ctx.revokeMcpTokensForAgent(agent.id);
      }
      ctx.db.runAtomicWrite(() => {
        if (admission) ctx.db.updateAdmissionStatus(admission.id, "terminal");
        const latest = ctx.db.getAgent(agent.id);
        if (!latest || (latest.status !== "paused" && latest.status !== "stopped")) {
          const keepPid =
            (handle?.runtimeKind === "acp_stdio" && ctx.acpRuntime.isSessionAlive(session.id)) ||
            (handle?.runtimeKind === "cli_stream" && ctx.cliRuntime?.isSessionAlive(session.id))
              ? handle.pid
              : null;
          ctx.db.updateAgentStatus(agent.id, "error", {
            pid: keepPid,
            lastSummary: expectDefined(runtimeError).slice(0, 90),
          });
        }
      });
      ctx.core.emitDirectEvent("global:status", "status.updated", ctx.getQuietStatusProjection());
      finishTurnSpan("error", { errorMessage: runtimeError });
      return { ok: false, text: finalText, error: runtimeError };
    }

    // Re-scrub fully reassembled turn output so secrets split across streamed chunks cannot slip through.
    finalText = ctx.scrubber.scrub(finalText);
    thoughtText = ctx.scrubber.scrub(thoughtText);

    if (!receivedUsage) {
      const estIn = Math.ceil(userText.length / 4);
      const estOut = Math.ceil((finalText.length + thoughtText.length) / 4);
      turnTokensIn += estIn;
      turnTokensOut += estOut;
      ctx.db.runAtomicWrite(() => ctx.db.addSessionTokenUsage(session.id, estIn, estOut));
      if (estIn > 0 || estOut > 0) {
        const estUsage = ctx.costLedgerService.recordTurnUsage({
          provider: effectiveProvider,
          model: effectiveModel,
          runtimeKind: effectiveRuntimeKind,
          projectId: effectiveProjectId ?? null,
          missionId: effectiveMissionId ?? null,
          taskId: effectiveTaskId ?? null,
          agentId: agent.id,
          sessionId: session.id,
          tokenIn: estIn,
          tokenOut: estOut,
          tokensEstimated: true,
        });
        turnCostUsd += estUsage.entry.costUsd;
      }
    }

    const now = Date.now();
    const thoughtItem: TimelineItem | null =
      opts.emitTopic !== "chat:meta" && thoughtText.trim().length > 0
        ? {
            id: newId("msg"),
            agentId: agent.id,
            sessionId: session.id,
            seq: 0,
            kind: "thought",
            role: "assistant",
            title: "Reasoning",
            content: thoughtText.trim(),
            createdAt: now,
          }
        : null;

    const turnFinishedAt = now;
    const turnDurationMs = Math.max(0, turnFinishedAt - turnStartedAt);
    const assistantItem: TimelineItem = {
      id: newId("msg"),
      agentId: agent.id,
      sessionId: session.id,
      seq: 0,
      kind: "message",
      role: "assistant",
      content: finalText || "(no output)",
      startedAt: turnStartedAt,
      finishedAt: turnFinishedAt,
      durationMs: turnDurationMs,
      createdAt: now,
    };

    ctx.db.runAtomicWrite(() => {
      if (thoughtItem) {
        ctx.db.appendMessage(thoughtItem);
      }
      ctx.db.appendMessage(assistantItem);
      if (admission) ctx.db.updateAdmissionStatus(admission.id, "terminal");
      const latest = ctx.db.getAgent(agent.id);
      if (!latest || latest.status === "working" || latest.status === "idle") {
        ctx.db.updateAgentStatus(agent.id, "idle", { lastSummary: (finalText || "Idle").slice(0, 90) });
      }
    });

    if (thoughtItem) {
      ctx.core.emitDirectEvent(opts.emitTopic, "timeline.item", thoughtItem);
    }
    ctx.core.emitDirectEvent(
      opts.emitTopic,
      opts.emitTopic === "chat:meta" ? "chat.message" : "timeline.item",
      assistantItem,
    );
    if (opts.emitTopic === "chat:meta") {
      const turnCompletion = {
        agentId: agent.id,
        sessionId: session.id,
        messageId: assistantItem.id,
        startedAt: turnStartedAt,
        finishedAt: turnFinishedAt,
        durationMs: turnDurationMs,
      } satisfies ChatTurnCompletionEvent;
      ctx.core.emitDirectEvent("chat:meta", "chat.turn_completed", turnCompletion);
    }
    ctx.core.emitEphemeralEvent("global:status", "status.updated", ctx.db.getQuietStatusCounts());

    if (opts.emitTopic === "chat:meta") {
      try {
        await ctx.memory.ingestDocument({
          docId: `chat:${session.id}:${assistantItem.id}`,
          namespace: opts.namespace,
          content: `User: ${userText}\n\nAssistant: ${finalText || "(no output)"}`,
          metadata: {
            agentId: agent.id,
            sessionId: session.id,
            projectId: effectiveProjectId ?? null,
            createdAt: assistantItem.createdAt,
          },
        });
      } catch {
        // Fail-open invariant: memory ingestion must not break completed turns
      }
    }

    const totalTokens = ctx.db.getSessionTokenTotal(session.id);
    if (totalTokens >= ctx.runtimeCfg.config.guardrails.autoCompactThresholdTokens) {
      const activeMsgs = ctx.db.listActiveSessionMessages(session.id, 40);
      const priorSummary = activeMsgs.find((m) => m.kind === "status" && m.title?.startsWith("Compaction Gen #"));
      const summaryLines = activeMsgs
        .filter((m) => m.kind === "message" && (m.role === "user" || m.role === "assistant"))
        .slice(-8)
        .map((m) => `- ${m.role}: ${m.content.replace(/\s+/g, " ").slice(0, 180)}`);
      const priorBlock = priorSummary
        ? `Prior summary (${priorSummary.title}): ${priorSummary.content.replace(/\s+/g, " ").slice(0, 600)}\n`
        : "";
      const summaryText = ctx.scrubber.scrub(
        `Compacted ${activeMsgs.length} active messages (${totalTokens} tokens).\n${priorBlock}${summaryLines.join("\n")}`,
      );
      const freshAgent = ctx.db.getAgent(agent.id) ?? agent;
      const rebuilt = ctx.buildAgentSystemPrompt(freshAgent);
      const nextGen = ctx.db.compactSessionInPlace(session.id, summaryText, rebuilt.systemPrompt, rebuilt.hash);
      if (handle) {
        ctx.sessionHandles.delete(session.id);
        await runtime.closeSession(handle).catch(() => {});
      }
      const compactPayload = {
        agentId: agent.id,
        sessionId: session.id,
        generation: nextGen,
        previousTokens: totalTokens,
      };
      ctx.core.emitDirectEvent(botTimelineTopic, "session.compacted", compactPayload);
      if (opts.emitTopic === "chat:meta") {
        ctx.core.emitDirectEvent("chat:meta", "session.compacted", compactPayload);
      }
    }

    // Non-blocking memory pre-warm for next turn
    ctx.memory.queuePrefetch(opts.namespace, `${userText}\n${finalText}`);
    finishTurnSpan("ok");
    return { ok: true, text: finalText };
  } catch (err) {
    const msg = ctx.scrubber.scrub(err instanceof Error ? err.message : String(err));
    if (!ctx.sessionHandles.has(session.id)) {
      ctx.revokeMcpTokensForAgent(agent.id);
    } else if (
      handle &&
      ((handle.runtimeKind === "acp_stdio" && !ctx.acpRuntime.isSessionAlive(session.id)) ||
        (handle.runtimeKind === "cli_stream" && !ctx.cliRuntime?.isSessionAlive(session.id)))
    ) {
      ctx.sessionHandles.delete(session.id);
      ctx.revokeMcpTokensForAgent(agent.id);
    }
    ctx.db.runAtomicWrite(() => {
      if (admission) ctx.db.updateAdmissionStatus(admission.id, "terminal");
      const latest = ctx.db.getAgent(agent.id);
      if (!isAbortedByControl() && (!latest || (latest.status !== "paused" && latest.status !== "stopped"))) {
        const keepPid =
          (handle?.runtimeKind === "acp_stdio" && ctx.acpRuntime.isSessionAlive(session.id)) ||
          (handle?.runtimeKind === "cli_stream" && ctx.cliRuntime?.isSessionAlive(session.id))
            ? handle.pid
            : null;
        ctx.db.updateAgentStatus(agent.id, "error", { pid: keepPid, lastSummary: msg.slice(0, 90) });
      }
    });
    ctx.core.emitDirectEvent("global:status", "status.updated", ctx.getQuietStatusProjection());
    finishTurnSpan("error", { errorMessage: msg, ...(isAbortedByControl() ? { aborted: true } : {}) });
    return { ok: false, text: finalText, error: msg, ...(isAbortedByControl() ? { aborted: true } : {}) };
  } finally {
    if (!spanEnded) {
      finishTurnSpan("error", { errorMessage: "turn_aborted_or_incomplete" });
    }
    ctx.bumpActiveAgentTurns(agent.id, -1);
    ctx.evictAgentControlStateIfInactive(agent.id);
  }
}
