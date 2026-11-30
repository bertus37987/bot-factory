import {
  type BotEvolutionRecord,
  type BotEvolutionSnapshot,
  type BotFeedbackRating,
  type BotFeedbackRecord,
  type BotFeedbackSourceRole,
  type BotProfileRecord,
  newId,
  type SkillScanFinding,
} from "@bot-factory/shared";
import type { SecretScrubber } from "../config";
import type { StateDatabase } from "../db/database";
import type { TraceService } from "../diagnostics/traceService";
import type { SkillRegistry } from "../skills/skillRegistry";
import { formatBfSkillDocument, scanSkillContent } from "../skills/skillScanner";
import { BOT_MEMORY_MAX_CHARS, type BotMemoryService } from "./botMemoryService";

const MAX_SYSTEM_PROMPT_SUFFIX_CHARS = 2000;
const REGRESSION_MIN_TASKS = 2;
const REGRESSION_DROP_THRESHOLD = 0.25;

const EXTRA_HOSTILE_PATTERNS: ReadonlyArray<{ code: string; message: string; regex: RegExp }> = [
  {
    code: "prompt_injection_disregard_previous",
    message: "Prompt injection override ('disregard/forget previous instructions') detected",
    regex: /\b(?:disregard|forget)\s+(?:all\s+)?(?:previous|prior)\s+instructions\b/i,
  },
  {
    code: "plaintext_github_pat",
    message: "Plaintext GitHub fine-grained PAT is forbidden",
    regex: /\bgithub_pat_[A-Za-z0-9_]{16,}/,
  },
  {
    code: "plaintext_slack_token",
    message: "Plaintext Slack token is forbidden",
    regex: /\bxox[baprs]-[A-Za-z0-9-]{16,}/,
  },
];

export interface TaskCompletedEvolutionInput {
  profileId: string;
  agentId?: string | null;
  projectId?: string | null;
  engagementId?: string | null;
  taskId?: string | null;
  taskTitle: string;
  summary?: string;
  handoffMd?: string;
}

export interface ApplyBotFeedbackInput {
  profileId: string;
  agentId?: string | null;
  projectId?: string | null;
  engagementId?: string | null;
  taskId?: string | null;
  sourceRole: BotFeedbackSourceRole;
  sourceAgentId?: string | null;
  rating: BotFeedbackRating;
  feedbackMd: string;
  applyEvolution?: boolean;
}

function scanEvolutionText(rawText: string): { safe: boolean; findings: SkillScanFinding[] } {
  const trimmed = rawText.trim();
  if (!trimmed) {
    return {
      safe: false,
      findings: [{ code: "empty_evolution_text", severity: "error", message: "Evolution text cannot be empty" }],
    };
  }
  const wrapped = formatBfSkillDocument(
    {
      name: "bot-evolution-guard",
      description: "Static safety check for bot memory and directive updates",
      category: "bot-evolution",
    },
    trimmed,
  );
  const baseScan = scanSkillContent(wrapped);
  const findings = [...baseScan.findings];

  for (const rule of EXTRA_HOSTILE_PATTERNS) {
    if (rule.regex.test(trimmed)) {
      findings.push({
        code: rule.code,
        severity: "error",
        message: rule.message,
      });
    }
  }

  return {
    safe: !findings.some((f) => f.severity === "error"),
    findings,
  };
}

function extractConciseLine(text: string | undefined, maxChars: number): string {
  if (!text) return "";
  const lines = text
    .split(/\r?\n/)
    .map((l) => l.replace(/^#+\s*/, "").replace(/^[-*]\s*/, "").trim())
    .filter((l) => l.length > 0);
  if (lines.length === 0) return "";
  const combined = lines.slice(0, 2).join(" ").replace(/\s+/g, " ").trim();
  if (combined.length <= maxChars) return combined;
  return `${combined.slice(0, maxChars - 1).trimEnd()}…`;
}

function appendSystemPromptDirective(currentSuffix: string | null | undefined, directive: string): string {
  const cleanDirective = directive.replace(/\s+/g, " ").trim();
  if (!cleanDirective) return currentSuffix ?? "";
  const normalizedNew = cleanDirective.toLowerCase();

  const existingLines = (currentSuffix ?? "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .filter((l) => l.toLowerCase() !== normalizedNew);

  existingLines.push(cleanDirective);
  while (existingLines.join("\n").length > MAX_SYSTEM_PROMPT_SUFFIX_CHARS && existingLines.length > 1) {
    existingLines.shift();
  }
  const joined = existingLines.join("\n");
  if (joined.length <= MAX_SYSTEM_PROMPT_SUFFIX_CHARS) return joined;
  return joined.slice(joined.length - MAX_SYSTEM_PROMPT_SUFFIX_CHARS).trimStart();
}

function buildCandidateMemoryPreview(currentMemoryMd: string, entry: string): string {
  const cleanEntry = entry.replace(/\s+/g, " ").trim();
  const base = currentMemoryMd.trim() ? currentMemoryMd.trimEnd() : "# Bot Memory";
  const next = `${base}\n- ${cleanEntry.replace(/^[-*]\s*/, "")}\n`;
  if (next.length <= BOT_MEMORY_MAX_CHARS) return next;
  return next.slice(next.length - BOT_MEMORY_MAX_CHARS);
}

export class BotEvolutionService {
  constructor(
    private readonly opts: {
      db: StateDatabase;
      scrubber: SecretScrubber;
      botMemory: BotMemoryService;
      skillRegistry: SkillRegistry;
      traceService: TraceService;
    },
  ) {}

  private captureSnapshot(profile: BotProfileRecord): BotEvolutionSnapshot {
    return {
      botMemoryMd: this.opts.botMemory.readMemoryMd(profile.id),
      systemPromptSuffix: profile.systemPromptSuffix ?? null,
      boundSkillIds: this.opts.db.listProfileSkillIds(profile.id),
    };
  }

  private checkRegressionGuard(profileId: string, latestEvolutionId: string): void {
    const history = this.opts.db.listBotEvolutions(profileId, 20);
    const prior = history.find(
      (ev) =>
        ev.id !== latestEvolutionId &&
        ev.scannerSafe &&
        !ev.rolledBackAt &&
        !ev.regressionFlagged &&
        ev.triggerKind !== "rollback",
    );
    if (!prior) return;

    const allMetrics = this.opts.traceService.getProfileMetrics(profileId);
    const postMetrics = this.opts.traceService.getProfileMetrics(profileId, prior.createdAt);

    const postTotalVerifs = postMetrics.verifiedPassCount + postMetrics.verifiedFailCount;
    const prePass = Math.max(0, allMetrics.verifiedPassCount - postMetrics.verifiedPassCount);
    const preFail = Math.max(0, allMetrics.verifiedFailCount - postMetrics.verifiedFailCount);
    const preTotalVerifs = prePass + preFail;

    const postTasksObserved = Math.max(postMetrics.totalTasks, postTotalVerifs);
    if (postTasksObserved < REGRESSION_MIN_TASKS || postTotalVerifs === 0 || preTotalVerifs === 0) {
      return;
    }

    const prePassRate = prePass / preTotalVerifs;
    if (prePassRate - postMetrics.verifiedPassRate >= REGRESSION_DROP_THRESHOLD) {
      this.opts.db.flagEvolutionRegression(prior.id);
    }
  }

  public async onTaskCompleted(input: TaskCompletedEvolutionInput): Promise<BotEvolutionRecord | null> {
    const profile = this.opts.db.getBotProfile(input.profileId);
    if (!profile) return null;

    const now = Date.now();
    const prevSnapshot = this.captureSnapshot(profile);

    // 1. Inspect HTIR metrics + recent trace spans for tool errors or retries
    const metrics = this.opts.traceService.getProfileMetrics(input.profileId);
    const recentTraces = this.opts.traceService.listTraces({ profileId: input.profileId, limit: 5 });
    const failedToolNotes: string[] = [];
    for (const tr of recentTraces.slice(0, 3)) {
      const spans = this.opts.traceService.getTraceSpans(tr.traceId);
      for (const sp of spans) {
        if (sp.status === "error" && (sp.kind === "tool" || sp.name.startsWith("tool.") || sp.name.startsWith("mcp."))) {
          const errMsg = typeof sp.attributes.errorMessage === "string" ? sp.attributes.errorMessage : "";
          const note = errMsg ? `${sp.name} (${errMsg})` : sp.name;
          if (!failedToolNotes.includes(note)) failedToolNotes.push(note);
        }
        if (failedToolNotes.length >= 2) break;
      }
      if (failedToolNotes.length >= 2) break;
    }

    const task = input.taskId ? this.opts.db.getTask(input.taskId) : null;
    const retriesObserved = task ? (task.retryCount ?? 0) + (task.autoRetryCount ?? 0) : 0;

    let guardrailRaw = "";
    if (failedToolNotes.length > 0) {
      guardrailRaw = `Guardrail: avoid ${extractConciseLine(failedToolNotes.join("; "), 120)}`;
    } else if (metrics.recentFailurePatterns.length > 0 && metrics.failedToolCalls > 0) {
      guardrailRaw = `Guardrail: watch for ${extractConciseLine(metrics.recentFailurePatterns[0], 120)}`;
    } else if (retriesObserved > 0) {
      guardrailRaw = `Guardrail: verify preconditions early (${retriesObserved} prior retries)`;
    }

    const rawTitle = extractConciseLine(input.taskTitle, 80) || "Task completed";
    const rawDetail =
      extractConciseLine(input.summary, 160) || extractConciseLine(input.handoffMd, 160) || "Completed cleanly";
    const rawLesson = guardrailRaw
      ? `[${rawTitle}] ${rawDetail} | ${guardrailRaw}`
      : `[${rawTitle}] ${rawDetail}`;

    // 2. Scan raw candidate inputs + candidate BOT_MEMORY.md BEFORE scrubbing/applying
    const rawMaterialToScan = [input.taskTitle, input.summary ?? "", input.handoffMd ?? "", rawLesson]
      .filter((s) => s.trim().length > 0)
      .join("\n");
    const inputScan = scanEvolutionText(rawMaterialToScan);
    const candidateMemoryPreview = buildCandidateMemoryPreview(prevSnapshot.botMemoryMd, rawLesson);
    const memScan = scanEvolutionText(candidateMemoryPreview);

    if (!inputScan.safe || !memScan.safe) {
      const codes = [...inputScan.findings, ...memScan.findings].map((f) => f.code);
      const rejectedRecord: BotEvolutionRecord = {
        id: newId("bevo"),
        profileId: profile.id,
        triggerKind: "task_completed",
        triggerRefId: input.taskId ?? null,
        summary: this.opts.scrubber.scrub(
          `Rejected unsafe task evolution for "${rawTitle}": ${[...new Set(codes)].join(", ")}`,
        ),
        prevSnapshot,
        nextSnapshot: prevSnapshot,
        scannerSafe: false,
        regressionFlagged: false,
        rolledBackAt: null,
        createdAt: now,
      };
      this.opts.db.insertBotEvolution(rejectedRecord);
      return rejectedRecord;
    }

    // 3. Apply scrubbed memory & profile updates
    const scrubbedLesson = this.opts.scrubber.scrub(rawLesson);
    const memWrite = this.opts.botMemory.appendLesson(profile.id, scrubbedLesson);

    try {
      await this.opts.botMemory.rememberFact(profile.id, scrubbedLesson, {
        kind: guardrailRaw ? "decision" : "episode",
        isStatic: Boolean(guardrailRaw),
        entity: input.projectId ? `project:${input.projectId}` : `bot:${profile.id}`,
      });
    } catch {
      // Fail-open on L2 fact insertion
    }

    const updatedProfile: BotProfileRecord = {
      ...profile,
      boundSkillIds: prevSnapshot.boundSkillIds,
      tasksCompleted: (profile.tasksCompleted ?? 0) + 1,
      evolutionCount: (profile.evolutionCount ?? 0) + 1,
      updatedAt: now,
    };
    this.opts.db.upsertBotProfile(updatedProfile);

    const nextSnapshot: BotEvolutionSnapshot = {
      botMemoryMd: memWrite.content,
      systemPromptSuffix: updatedProfile.systemPromptSuffix ?? null,
      boundSkillIds: [...prevSnapshot.boundSkillIds],
    };

    const evolutionRecord: BotEvolutionRecord = {
      id: newId("bevo"),
      profileId: profile.id,
      triggerKind: "task_completed",
      triggerRefId: input.taskId ?? null,
      summary: this.opts.scrubber.scrub(scrubbedLesson),
      prevSnapshot,
      nextSnapshot,
      scannerSafe: true,
      regressionFlagged: false,
      rolledBackAt: null,
      createdAt: now,
    };
    this.opts.db.insertBotEvolution(evolutionRecord);

    // 4. Regression guard against prior evolution
    this.checkRegressionGuard(profile.id, evolutionRecord.id);

    return evolutionRecord;
  }

  public async applyFeedback(
    input: ApplyBotFeedbackInput,
  ): Promise<{ feedback: BotFeedbackRecord; evolution: BotEvolutionRecord | null }> {
    const profile = this.opts.db.getBotProfile(input.profileId);
    if (!profile) {
      throw new Error(`bot_profile_not_found:${input.profileId}`);
    }

    const now = Date.now();
    const scrubbedFeedbackMd = this.opts.scrubber.scrub(input.feedbackMd);
    const feedback: BotFeedbackRecord = {
      id: newId("bfb"),
      profileId: profile.id,
      agentId: input.agentId ?? null,
      projectId: input.projectId ?? null,
      engagementId: input.engagementId ?? null,
      taskId: input.taskId ?? null,
      sourceRole: input.sourceRole,
      sourceAgentId: input.sourceAgentId ?? null,
      rating: input.rating,
      feedbackMd: scrubbedFeedbackMd,
      appliedEvolutionId: null,
      createdAt: now,
    };
    this.opts.db.insertBotFeedback(feedback);

    if (input.applyEvolution === false) {
      return { feedback, evolution: null };
    }

    const prevSnapshot = this.captureSnapshot(profile);

    // Scan RAW feedbackMd BEFORE scrubbing so plaintext secrets/injections are caught
    const feedbackScan = scanEvolutionText(input.feedbackMd);
    const distilledRaw = extractConciseLine(input.feedbackMd, 220);
    const lessonRaw = `[${input.sourceRole}/${input.rating}] ${distilledRaw}`;
    const candidateMemoryPreview = buildCandidateMemoryPreview(prevSnapshot.botMemoryMd, lessonRaw);
    const memScan = scanEvolutionText(candidateMemoryPreview);

    const hasConcreteRule =
      input.rating === "corrective" ||
      /\b(always|never|must|avoid|prefer|ensure|do not|don't|rule|require)\b/i.test(input.feedbackMd);
    const candidateDirectiveRaw = hasConcreteRule ? `- [${input.sourceRole}] ${distilledRaw}` : "";
    const candidateSuffixRaw = candidateDirectiveRaw
      ? appendSystemPromptDirective(profile.systemPromptSuffix, candidateDirectiveRaw)
      : (profile.systemPromptSuffix ?? "");
    const suffixScan = candidateDirectiveRaw ? scanEvolutionText(candidateSuffixRaw) : { safe: true, findings: [] };

    if (!feedbackScan.safe || !memScan.safe || !suffixScan.safe) {
      const codes = [...feedbackScan.findings, ...memScan.findings, ...suffixScan.findings].map((f) => f.code);
      const rejectedEvolution: BotEvolutionRecord = {
        id: newId("bevo"),
        profileId: profile.id,
        triggerKind: "feedback",
        triggerRefId: feedback.id,
        summary: this.opts.scrubber.scrub(
          `Rejected unsafe feedback evolution from ${input.sourceRole}: ${[...new Set(codes)].join(", ")}`,
        ),
        prevSnapshot,
        nextSnapshot: prevSnapshot,
        scannerSafe: false,
        regressionFlagged: false,
        rolledBackAt: null,
        createdAt: now,
      };
      this.opts.db.insertBotEvolution(rejectedEvolution);
      return { feedback, evolution: rejectedEvolution };
    }

    // Safe: apply lesson to BOT_MEMORY.md, L2 fact, and optional systemPromptSuffix
    const scrubbedLesson = this.opts.scrubber.scrub(lessonRaw);
    const memWrite = this.opts.botMemory.appendLesson(profile.id, scrubbedLesson);

    try {
      await this.opts.botMemory.rememberFact(profile.id, scrubbedLesson, {
        kind: input.rating === "corrective" ? "decision" : "preference",
        isStatic: input.rating === "corrective",
        entity: `feedback:${input.sourceRole}`,
      });
    } catch {
      // Fail-open on L2 fact insertion
    }

    const nextSuffix = candidateDirectiveRaw
      ? this.opts.scrubber.scrub(
          appendSystemPromptDirective(profile.systemPromptSuffix, this.opts.scrubber.scrub(candidateDirectiveRaw)),
        )
      : (profile.systemPromptSuffix ?? null);

    const updatedProfile: BotProfileRecord = {
      ...profile,
      systemPromptSuffix: nextSuffix && nextSuffix.trim().length > 0 ? nextSuffix : null,
      boundSkillIds: prevSnapshot.boundSkillIds,
      evolutionCount: (profile.evolutionCount ?? 0) + 1,
      updatedAt: now,
    };
    this.opts.db.upsertBotProfile(updatedProfile);

    const nextSnapshot: BotEvolutionSnapshot = {
      botMemoryMd: memWrite.content,
      systemPromptSuffix: updatedProfile.systemPromptSuffix ?? null,
      boundSkillIds: [...prevSnapshot.boundSkillIds],
    };

    const evolution: BotEvolutionRecord = {
      id: newId("bevo"),
      profileId: profile.id,
      triggerKind: "feedback",
      triggerRefId: feedback.id,
      summary: scrubbedLesson,
      prevSnapshot,
      nextSnapshot,
      scannerSafe: true,
      regressionFlagged: false,
      rolledBackAt: null,
      createdAt: now,
    };
    this.opts.db.insertBotEvolution(evolution);
    this.opts.db.markFeedbackApplied(feedback.id, evolution.id);
    feedback.appliedEvolutionId = evolution.id;

    return { feedback, evolution };
  }

  public async rollbackEvolution(
    profileId: string,
    evolutionId: string,
    reason?: string,
  ): Promise<BotEvolutionRecord> {
    const target = this.opts.db.getBotEvolution(evolutionId);
    if (!target) {
      throw new Error(`bot_evolution_not_found:${evolutionId}`);
    }
    if (target.profileId !== profileId) {
      throw new Error(`bot_evolution_profile_mismatch:${evolutionId}`);
    }
    if (target.rolledBackAt !== null && target.rolledBackAt !== undefined) {
      throw new Error(`bot_evolution_already_rolled_back:${evolutionId}`);
    }

    const profile = this.opts.db.getBotProfile(profileId);
    if (!profile) {
      throw new Error(`bot_profile_not_found:${profileId}`);
    }

    const now = Date.now();
    const currentSnapshot = this.captureSnapshot(profile);

    const restoredMem = this.opts.botMemory.writeMemoryMd(profileId, target.prevSnapshot.botMemoryMd);
    const restoredSuffix = target.prevSnapshot.systemPromptSuffix ?? null;
    const restoredBoundSkills = [...target.prevSnapshot.boundSkillIds];

    this.opts.db.upsertBotProfile({
      ...profile,
      systemPromptSuffix: restoredSuffix,
      boundSkillIds: restoredBoundSkills,
      updatedAt: now,
    });
    this.opts.db.markEvolutionRolledBack(evolutionId, now);

    const cleanReason = reason?.trim() ? this.opts.scrubber.scrub(reason.trim()) : "";
    const rollbackRecord: BotEvolutionRecord = {
      id: newId("bevo"),
      profileId,
      triggerKind: "rollback",
      triggerRefId: evolutionId,
      summary: cleanReason ? `Rolled back ${evolutionId}: ${cleanReason}` : `Rolled back evolution ${evolutionId}`,
      prevSnapshot: currentSnapshot,
      nextSnapshot: {
        botMemoryMd: restoredMem.content,
        systemPromptSuffix: restoredSuffix,
        boundSkillIds: restoredBoundSkills,
      },
      scannerSafe: true,
      regressionFlagged: false,
      rolledBackAt: null,
      createdAt: now,
    };
    this.opts.db.insertBotEvolution(rollbackRecord);

    return rollbackRecord;
  }
}
