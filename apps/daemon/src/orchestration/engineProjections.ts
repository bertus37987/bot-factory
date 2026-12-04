import type {
  AgentRecord,
  AnnotationRecord,
  ArtifactEntry,
  BotFeedbackRecord,
  ChatTurnCompletionEvent,
  CrossTeamAuditRecord,
  DebateMessageRecord,
  DebateRecord,
  MetaChatSnapshot,
  MetaChatToolCall,
  ProjectEngagementRecord,
  ProjectRecord,
  QuietStatusProjection,
  SelfModProposalRecord,
  TaskRecord,
  TeamGoalRecord,
  VerificationReportRecord,
} from "@bot-factory/shared";
import { scrubToolCallTitle } from "../config";
import { sanitizeProviderInstanceForExposure } from "../runtimes/secretGuard";
import { listProjectArtifacts } from "../git/worktrees";
import type { EngineOperations } from "./engineContext";


export function buildConciseProjectSummary(ctx: EngineOperations, projectId: string): string {
    const project = ctx.db.getProject(projectId);
    if (!project) return "";
    const tasks = ctx.db.listTasks(project.id);
    const agents = ctx.db.listAgents(project.id);
    const openDebates = ctx.db.listDebates(project.id).filter((d) => d.status !== "resolved");

    const counts: Record<string, number> = {};
    for (const t of tasks) {
      counts[t.status] = (counts[t.status] ?? 0) + 1;
    }
    const countsLine = Object.entries(counts)
      .map(([status, count]) => `${status}=${count}`)
      .join(", ");
    const activeTaskLines = tasks
      .filter((t) => t.status !== "merged")
      .slice(0, 5)
      .map((t) => `- [${t.status}] ${t.title} (${t.id})`);
    const agentLines = agents.slice(0, 6).map((a) => `- ${a.name} (${a.scope}, ${a.status}, ${a.provider}/${a.model})`);

    return ctx.scrubber.scrub(
      [
        `<active_project_context id="${project.id}" slug="${project.slug}" status="${project.status}">`,
        `Name: ${project.name}`,
        `Repo: ${project.repoPath}`,
        `Tasks (${tasks.length}): ${countsLine || "none"}`,
        activeTaskLines.length > 0 ? `Recent Tasks:\n${activeTaskLines.join("\n")}` : "",
        agentLines.length > 0 ? `Agents:\n${agentLines.join("\n")}` : "",
        `Open Debates: ${openDebates.length}`,
        `</active_project_context>`,
      ]
        .filter(Boolean)
        .join("\n"),
    );
  }

export function getScrubbedConfigSnapshot(ctx: EngineOperations) {
    const cfg = ctx.runtimeCfg.config;
    const providers = Object.fromEntries(
      Object.entries(cfg.providers).map(([providerId, p]) => [
        providerId,
        {
          runtime: p.runtime,
          ...(p.protocol ? { protocol: p.protocol } : {}),
          ...(p.adapter ? { adapter: p.adapter } : {}),
          ...(p.baseUrl ? { baseUrl: ctx.scrubber.scrub(p.baseUrl) } : {}),
          ...(p.apiKeyEnv
            ? {
                apiKeyEnv: p.apiKeyEnv,
                apiKeyConfigured: Boolean(ctx.runtimeCfg.secrets[p.apiKeyEnv]),
              }
            : {}),
          ...(p.command ? { command: p.command } : {}),
          ...(p.args ? { args: [...p.args] } : {}),
          ...(p.embeddingModel ? { embeddingModel: p.embeddingModel } : {}),
          models: Object.fromEntries(
            Object.entries(p.models).map(([modelKey, m]) => [
              modelKey,
              { id: m.id, capabilities: [...m.capabilities], tier: m.tier },
            ]),
          ),
        },
      ]),
    );
    const rawSnapshot = {
      version: cfg.version,
      hub: {
        host: cfg.hub.host,
        port: ctx.getBoundPort() ?? cfg.hub.port,
        rootDir: ctx.scrubber.scrub(ctx.runtimeCfg.rootDir),
        defaultProjectsDir: ctx.scrubber.scrub(ctx.runtimeCfg.projectsDir),
      },
      providers,
      routing: structuredClone(cfg.routing),
      memory: structuredClone(cfg.memory),
      guardrails: structuredClone(cfg.guardrails),
    };
    return JSON.parse(ctx.scrubber.scrub(JSON.stringify(rawSnapshot))) as typeof rawSnapshot;
  }

export function getQuietStatusProjection(ctx: EngineOperations): QuietStatusProjection {
    const counts = ctx.db.getQuietStatusCounts();
    const rawPending = ctx.acpRuntime.listPendingPermissions?.() ?? [];
    const pendingPermissions = rawPending.map((p) => ctx.toPermissionRequestRecord(p));
    const pendingEscalations = ctx.escalationService.listPendingEscalationsView();
    const costSummary = ctx.costLedgerService.getBudgetSummary();
    const activeSchedulesCount = ctx.db.listSchedules().filter((s) => s.status === "active").length;
    const activeGoals = ctx.autonomyLoop.listGoals().filter((g) => g.status === "active");
    return {
      ...counts,
      inboxNotices: ctx.db.listInboxNotices(15),
      unknownAdmissions: ctx.db.listUnknownAdmissions(),
      pendingPermissionsCount: pendingPermissions.length,
      pendingPermissions,
      pendingEscalations,
      costSummary,
      activeSchedulesCount,
      ...(activeGoals.length > 0 ? { activeGoals } : {}),
    };
  }

export function getGlobalSnapshot(ctx: EngineOperations) {
    return {
      status: ctx.getQuietStatusProjection(),
      projects: ctx.db.listProjects(),
      agents: ctx.db.listAgents(),
      goals: ctx.autonomyLoop.listGoals(),
      profiles: ctx.db.listBotProfiles(),
      crews: ctx.db.listCrews(),
      engagements: ctx.db.listProjectEngagements(),
      traces: ctx.traceService.listTraces({ limit: 50 }),
      providerInstances: ctx.db
        .listProviderInstances()
        .map((inst) => sanitizeProviderInstanceForExposure(inst, ctx.scrubber)),
      mcpServers: ctx.mcpServerRegistry.listServers(),
      providers: Object.entries(ctx.runtimeCfg.config.providers).map(([name, cfg]) => ({
        name,
        runtime: cfg.runtime,
        models: Object.keys(cfg.models),
      })),
    };
  }

export function getMetaChatSnapshot(ctx: EngineOperations): MetaChatSnapshot {
    const messages = ctx.db.listAgentTimelineByKind(ctx.metaAgentId, "message", 80);
    const toolCalls: MetaChatToolCall[] = ctx.db
      .listAgentTimelineByKind(ctx.metaAgentId, "tool_call", 80)
      .flatMap((m) =>
        m.toolCallId && m.toolStatus
          ? [
              {
                id: m.id,
                toolCallId: m.toolCallId,
                toolStatus: m.toolStatus,
                ...(m.title ? { title: scrubToolCallTitle(m.title, ctx.scrubber) } : {}),
                ...(m.filePath ? { filePath: ctx.scrubber.scrub(m.filePath) } : {}),
                startedAt: m.startedAt ?? null,
                finishedAt: m.finishedAt ?? null,
                durationMs: m.durationMs ?? null,
              },
            ]
          : [],
      );
    return {
      agent: ctx.db.getAgent(ctx.metaAgentId),
      messages,
      toolCalls,
      turnCompletions: ctx.db.listRecentEvents("chat:meta", "chat.turn_completed", 80) as ChatTurnCompletionEvent[],
      cards: ctx.db.listRecentEvents("chat:meta", "chat.artifact_card", 20),
    };
  }

export function getProjectBoardSnapshot(ctx: EngineOperations, projectId: string): {
    project: ProjectRecord | null;
    agents: AgentRecord[];
    tasks: TaskRecord[];
    goals: TeamGoalRecord[];
    engagements: ProjectEngagementRecord[];
    crossTeamAudits: CrossTeamAuditRecord[];
    botFeedback: BotFeedbackRecord[];
  } {
    const agents = ctx.db.listAgents(projectId);
    const profileIds = [...new Set(agents.map((a) => a.profileId).filter((id): id is string => Boolean(id)))];
    const botFeedback = profileIds
      .flatMap((pid) => ctx.db.listBotFeedback(pid, 30))
      .filter((fb) => !fb.projectId || fb.projectId === projectId)
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, 60);

    return {
      project: ctx.db.getProject(projectId),
      agents,
      tasks: ctx.db.listTasks(projectId),
      goals: ctx.autonomyLoop.listGoals(projectId),
      engagements: ctx.db.listProjectEngagements(projectId),
      crossTeamAudits: ctx.db.listCrossTeamAudits(projectId),
      botFeedback,
    };
  }

export function getProjectPreviewsSnapshot(ctx: EngineOperations, projectId: string): {
    project: ProjectRecord | null;
    artifacts: ArtifactEntry[];
    annotations: AnnotationRecord[];
  } {
    const project = ctx.db.getProject(projectId);
    if (!project) return { project: null, artifacts: [], annotations: [] };
    return {
      project,
      artifacts: listProjectArtifacts(project.id, project.rootPath),
      annotations: ctx.db.listAnnotations(project.id),
    };
  }

export function getProjectDebatesSnapshot(ctx: EngineOperations, projectId: string): {
    project: ProjectRecord | null;
    debates: DebateRecord[];
    messagesByDebate: Record<string, DebateMessageRecord[]>;
    verifications: VerificationReportRecord[];
  } {
    const project = ctx.db.getProject(projectId);
    if (!project) return { project: null, debates: [], messagesByDebate: {}, verifications: [] };
    const debates = ctx.db.listDebates(project.id);
    const messagesByDebate: Record<string, DebateMessageRecord[]> = {};
    for (const d of debates) {
      messagesByDebate[d.id] = ctx.db.listDebateMessages(d.id);
    }
    return {
      project,
      debates,
      messagesByDebate,
      verifications: ctx.db.listVerifications({ projectId: project.id }),
    };
  }

export function getSelfModSnapshot(ctx: EngineOperations): { proposals: SelfModProposalRecord[]; verifications: VerificationReportRecord[] } {
    return {
      proposals: ctx.db.listSelfModProposals(),
      verifications: ctx.db.listVerificationsByTarget("selfmod", 40),
    };
  }

export function getBotTimelineSnapshot(ctx: EngineOperations, agentId: string) {
    return {
      agent: ctx.db.getAgent(agentId),
      timeline: ctx.db.listAgentTimeline(agentId, 150),
    };
  }
