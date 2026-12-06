import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { DecisionRecord, ProjectRecord } from "@bot-factory/shared";

export const DECISIONS_LEDGER_REL_PATH = ".botfactory/decisions.json";
export const PLAN_MD_REL_PATH = "Plan.md";

const PLAN_START_MARKER = "<!-- BOT_FACTORY_DECISIONS_START -->";
const PLAN_END_MARKER = "<!-- BOT_FACTORY_DECISIONS_END -->";

const ALWAYS_INCLUDE_CATEGORIES = new Set(["architecture", "security", "design", "ux", "core"]);
const STOPWORDS = new Set([
  "the",
  "and",
  "for",
  "with",
  "that",
  "this",
  "from",
  "into",
  "your",
  "have",
  "must",
  "will",
  "should",
  "use",
  "all",
  "not",
  "are",
  "was",
  "can",
  "our",
  "any",
  "only",
]);

function renameSyncWithRetry(tmpPath: string, targetPath: string): void {
  const retryCodes = new Set(["EPERM", "EBUSY", "EACCES"]);
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      renameSync(tmpPath, targetPath);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (!code || !retryCodes.has(code) || attempt === 5) {
        throw err;
      }
      // Short synchronous spin backoff for transient Windows AV/editor file locks.
      const until = Date.now() + 25 * (attempt + 1);
      while (Date.now() < until) {
        // busy wait
      }
    }
  }
}

function writeFileAtomically(targetPath: string, content: string): void {
  mkdirSync(dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    writeFileSync(tmpPath, content, "utf8");
    renameSyncWithRetry(tmpPath, targetPath);
  } catch (err) {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // Best-effort temp cleanup
    }
    throw err;
  }
}

function neutralizePlanMarkers(value: string): string {
  return value
    .replaceAll(PLAN_START_MARKER, "[BOT_FACTORY_DECISIONS_START]")
    .replaceAll(PLAN_END_MARKER, "[BOT_FACTORY_DECISIONS_END]");
}

function escapeSingleLine(value: string): string {
  return neutralizePlanMarkers(value).replace(/\r?\n/g, " ").replace(/\s+/g, " ").trim();
}

function escapeInlineToken(value: string): string {
  return escapeSingleLine(value).replace(/`/g, "'");
}

function computeSafeBacktickFence(snippet: string): string {
  const runs = snippet.match(/`+/g) ?? [];
  let maxLen = 2;
  for (const run of runs) {
    if (run.length > maxLen) maxLen = run.length;
  }
  return "`".repeat(maxLen + 1);
}

export function renderPlanDecisionsSection(decisions: DecisionRecord[]): string {
  const locked = decisions.filter((d) => d.status === "locked").sort((a, b) => a.seqNum - b.seqNum);
  const superseded = decisions.filter((d) => d.status === "superseded").sort((a, b) => a.seqNum - b.seqNum);

  const lines: string[] = [
    PLAN_START_MARKER,
    "## Locked Decisions",
    "",
    "_Managed automatically from `.botfactory/decisions.json`. These user decisions are binding canon; workers and reviewers must not deviate silently._",
    "",
  ];

  if (locked.length === 0) {
    lines.push("- _No locked decisions yet._", "");
  } else {
    for (const d of locked) {
      const cleanTags = d.tags.map((t) => escapeInlineToken(t)).filter(Boolean);
      const tagsSuffix = cleanTags.length > 0 ? ` \`[${cleanTags.join(", ")}]\`` : "";
      const provParts: string[] = [`by=${escapeInlineToken(d.createdBy)}`, `source=${escapeInlineToken(d.sourceKind)}`];
      if (d.sourceMessageId) provParts.push(`msg=${escapeInlineToken(d.sourceMessageId)}`);
      if (d.sourceWidgetId) provParts.push(`widget=${escapeInlineToken(d.sourceWidgetId)}`);
      if (d.sourceAnnotationId) provParts.push(`ann=${escapeInlineToken(d.sourceAnnotationId)}`);

      lines.push(`### ${d.id}: ${escapeSingleLine(d.title)}`);
      lines.push(
        `- **Category:** \`${escapeInlineToken(d.category)}\`${tagsSuffix} | **Status:** \`locked\` | **Provenance:** ${provParts.join(", ")}`,
      );
      lines.push(`- **Decision:** ${escapeSingleLine(d.summary)}`);
      if (d.userComments?.trim()) {
        lines.push(`- **User Comments:** ${escapeSingleLine(d.userComments)}`);
      }
      if (d.artifactSnippet?.trim()) {
        const snippet = neutralizePlanMarkers(d.artifactSnippet.trim()).slice(0, 4000);
        const fence = computeSafeBacktickFence(snippet);
        lines.push("- **Locked Artifact / Tokens:**");
        lines.push(fence);
        lines.push(snippet);
        lines.push(fence);
      }
      lines.push("");
    }
  }

  if (superseded.length > 0) {
    lines.push("### Superseded Decisions", "");
    for (const d of superseded) {
      const ptr = d.supersededBy ? ` -> superseded by **${d.supersededBy}**` : "";
      lines.push(`- ~~**${d.id}**: ${escapeSingleLine(d.title)}~~${ptr}`);
    }
    lines.push("");
  }

  lines.push(PLAN_END_MARKER);
  return lines.join("\n");
}

export function mergePlanMarkdown(
  existingContent: string | null,
  projectName: string,
  decisions: DecisionRecord[],
): string {
  const renderedBlock = renderPlanDecisionsSection(decisions);
  if (!existingContent?.trim()) {
    return `# Plan — ${escapeSingleLine(projectName)}\n\n${renderedBlock}\n`;
  }

  let normalized = existingContent.replace(/\r\n/g, "\n");
  const firstStart = normalized.indexOf(PLAN_START_MARKER);
  if (firstStart !== -1) {
    const firstEnd = normalized.indexOf(PLAN_END_MARKER, firstStart + PLAN_START_MARKER.length);
    if (firstEnd !== -1) {
      const before = normalized.slice(0, firstStart).trimEnd();
      let after = normalized.slice(firstEnd + PLAN_END_MARKER.length);
      // Clean up any accidental duplicate managed blocks in the tail.
      while (true) {
        const dupStart = after.indexOf(PLAN_START_MARKER);
        if (dupStart === -1) break;
        const dupEnd = after.indexOf(PLAN_END_MARKER, dupStart + PLAN_START_MARKER.length);
        if (dupEnd === -1) break;
        after = `${after.slice(0, dupStart).trimEnd()}\n\n${after.slice(dupEnd + PLAN_END_MARKER.length).trimStart()}`;
      }
      const parts = [before, renderedBlock, after.trimStart()].filter((part) => part.length > 0);
      return `${parts.join("\n\n")}\n`;
    }
  }

  normalized = normalized.trimEnd();
  return `${normalized}\n\n${renderedBlock}\n`;
}

export function syncDecisionLedgerToRepo(
  repoPath: string,
  project: Pick<ProjectRecord, "id" | "name" | "slug">,
  decisions: DecisionRecord[],
): { ledgerPath: string; planPath: string } {
  const absRepo = resolve(repoPath);
  if (!existsSync(absRepo)) {
    throw new Error(`decision_ledger_repo_missing:${absRepo}`);
  }

  const ledgerPath = join(absRepo, ".botfactory", "decisions.json");
  const planPath = join(absRepo, PLAN_MD_REL_PATH);

  const sorted = [...decisions].sort((a, b) => a.seqNum - b.seqNum);
  const serializedDecisions = sorted.map((d) => ({
    ...d,
    sourceRef: d.sourceWidgetId ?? d.sourceAnnotationId ?? d.sourceMessageId ?? null,
  }));
  const ledgerPayload = {
    schemaVersion: 1,
    projectId: project.id,
    projectSlug: project.slug,
    projectName: project.name,
    updatedAt: new Date().toISOString(),
    decisions: serializedDecisions,
  };

  writeFileAtomically(ledgerPath, `${JSON.stringify(ledgerPayload, null, 2)}\n`);

  const existingPlan = existsSync(planPath) ? readFileSync(planPath, "utf8") : null;
  const mergedPlan = mergePlanMarkdown(existingPlan, project.name, sorted);
  writeFileAtomically(planPath, mergedPlan);

  return { ledgerPath, planPath };
}

function tokenizeKeywords(text: string): Set<string> {
  const tokens = new Set<string>();
  const matches = text.toLowerCase().match(/[a-z0-9][a-z0-9_-]{2,}/g) ?? [];
  for (const m of matches) {
    if (!STOPWORDS.has(m)) {
      tokens.add(m);
    }
  }
  return tokens;
}

function extractCitedDecisionIds(text: string): Set<string> {
  const cited = new Set<string>();
  const re = /\b(DEC-\d{3,})\b/gi;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    if (m[1]) cited.add(m[1].toUpperCase());
  }
  return cited;
}

/**
 * Select active locked decisions most relevant to a worker's task brief while ALWAYS
 * preserving explicitly cited DEC-NNN entries and core architecture/design/security canon
 * before filling remaining slots by keyword relevance.
 */
export function selectRelevantDecisions(
  decisions: DecisionRecord[],
  taskTitle: string,
  taskSpecMd: string,
  maxItems = 12,
): DecisionRecord[] {
  const active = decisions.filter((d) => d.status === "locked");
  if (active.length <= maxItems) {
    return [...active].sort((a, b) => a.seqNum - b.seqNum);
  }

  const combinedTaskText = `${taskTitle}\n${taskSpecMd}`;
  const citedIds = extractCitedDecisionIds(combinedTaskText);
  const taskTokens = tokenizeKeywords(combinedTaskText);

  const selected: DecisionRecord[] = [];
  const selectedIds = new Set<string>();

  const pushUnique = (d: DecisionRecord) => {
    if (selected.length >= maxItems || selectedIds.has(d.id)) return;
    selected.push(d);
    selectedIds.add(d.id);
  };

  // Tier 1: Explicitly cited DEC-NNN IDs in title or spec always come first.
  for (const d of active) {
    if (citedIds.has(d.id.toUpperCase())) {
      pushUnique(d);
    }
  }

  // Tier 2: Core canon categories (architecture, security, design, ux, core) are always preserved next.
  const coreCanon = active
    .filter((d) => !selectedIds.has(d.id) && ALWAYS_INCLUDE_CATEGORIES.has(d.category.toLowerCase()))
    .sort((a, b) => a.seqNum - b.seqNum);
  for (const d of coreCanon) {
    pushUnique(d);
  }

  // Tier 3: Rank remaining decisions by non-stopword keyword overlap.
  const remaining = active
    .filter((d) => !selectedIds.has(d.id))
    .map((d) => {
      let score = 0;
      const decTokens = tokenizeKeywords(`${d.title} ${d.summary} ${d.category} ${d.tags.join(" ")}`);
      for (const tok of decTokens) {
        if (taskTokens.has(tok)) score += 3;
      }
      return { decision: d, score };
    })
    .sort((a, b) => b.score - a.score || b.decision.seqNum - a.decision.seqNum);

  for (const entry of remaining) {
    pushUnique(entry.decision);
  }

  return selected.sort((a, b) => a.seqNum - b.seqNum);
}

export function formatDecisionsForPrompt(decisions: DecisionRecord[], maxTotalChars = 4800): string {
  const active = decisions.filter((d) => d.status === "locked").sort((a, b) => a.seqNum - b.seqNum);
  if (active.length === 0) return "";

  const lines: string[] = [
    "## Locked User Decisions (Binding Canon — Do Not Deviate)",
    "These decisions come from `.botfactory/decisions.json` and `Plan.md`. They are binding.",
    "Do NOT silently override them. If this task conflicts with a locked decision, stop and escalate via a blocker/debate rather than deviating.",
    "",
  ];

  let total = lines.join("\n").length;
  for (const d of active) {
    const provenanceTag = d.createdBy === "user" ? "user-locked" : `agent-recorded:${escapeInlineToken(d.createdBy)}`;
    const snippetLine = d.artifactSnippet?.trim()
      ? `\n  Artifact: ${escapeSingleLine(d.artifactSnippet).slice(0, 260)}`
      : "";
    const commentLine = d.userComments?.trim()
      ? `\n  User note: ${escapeSingleLine(d.userComments).slice(0, 220)}`
      : "";
    const entry = `- **${d.id}** [${escapeInlineToken(d.category)} | ${provenanceTag}] ${escapeSingleLine(d.title)}: ${escapeSingleLine(d.summary).slice(0, 400)}${commentLine}${snippetLine}`;
    if (total + entry.length + 2 > maxTotalChars) {
      lines.push(`- _(${active.length - (lines.length - 4)} more locked decisions in .botfactory/decisions.json)_`);
      break;
    }
    lines.push(entry);
    total += entry.length + 1;
  }

  return lines.join("\n");
}

/**
 * Returns true ONLY when a `git status --porcelain -uall` line represents a daemon-managed
 * untracked (`??`) or unstaged working-tree modification (` M`) of `.botfactory/decisions.json`
 * or `Plan.md`. Staged changes (`M `, `A `, `D `, `MM`, `AM`), working-tree deletions (` D`),
 * unmerged conflicts (`UU`), renames (` -> `), or any other path MUST fail closed (`false`).
 */
export function isManagedLedgerPorcelainLine(line: string): boolean {
  if (!line || line.length < 4) return false;
  if (line[2] !== " ") return false;
  const xy = line.slice(0, 2);
  if (xy !== "??" && xy !== " M") return false;
  const rawPath = line.slice(3).replace(/\r$/, "");
  if (!rawPath || rawPath.includes(" -> ") || rawPath.includes("\\")) return false;
  const unquoted = rawPath.startsWith('"') && rawPath.endsWith('"') ? rawPath.slice(1, -1) : rawPath;
  return unquoted === DECISIONS_LEDGER_REL_PATH || unquoted === PLAN_MD_REL_PATH;
}
