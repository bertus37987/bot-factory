import { existsSync } from "node:fs";
import { writeFileAtomicVerified } from "../fs/atomicRename";
import { dirname, join, resolve } from "node:path";
import type { DecisionRecord, ProjectRecord } from "@bot-factory/shared";
import {
  escapeInlineToken,
  escapeSingleLine,
  mergePlanDecisionsSection,
  type PlanDecisionEntry,
  renderPlanDecisionsSection as renderPlanEntries,
  writePlanDecisionsSection,
} from "./planDecisions";

export const DECISIONS_LEDGER_REL_PATH = ".botfactory/decisions.json";
export const PLAN_MD_REL_PATH = "Plan.md";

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

function writeFileAtomically(targetPath: string, content: string): void {
  // decisions.json mirrors the SQLite rows, so a transient lock may retry in the
  // background: the locked decision itself is already committed.
  writeFileAtomicVerified(targetPath, content, { lockPolicy: "defer" });
}

function toPlanDecisionEntry(decision: DecisionRecord): PlanDecisionEntry {
  const provenance: string[] = [`by=${decision.createdBy}`, `source=${decision.sourceKind}`];
  if (decision.sourceMessageId) provenance.push(`msg=${decision.sourceMessageId}`);
  if (decision.sourceWidgetId) provenance.push(`widget=${decision.sourceWidgetId}`);
  if (decision.sourceAnnotationId) provenance.push(`ann=${decision.sourceAnnotationId}`);
  return {
    id: decision.id,
    title: decision.title,
    summary: decision.summary,
    category: decision.category,
    status: decision.status,
    supersededBy: decision.supersededBy,
    tags: decision.tags,
    provenance,
    artifactSnippet: decision.artifactSnippet,
    userComments: decision.userComments,
  };
}

/** Thin adapter: the block itself is rendered by the one writer in `planDecisions.ts`. */
export function renderPlanDecisionsSection(decisions: DecisionRecord[]): string {
  const sorted = [...decisions].sort((a, b) => a.seqNum - b.seqNum);
  return renderPlanEntries(sorted.map(toPlanDecisionEntry));
}

/** Thin adapter: merging, marker checks and duplicate cleanup live in `planDecisions.ts`. */
export function mergePlanMarkdown(
  existingContent: string | null,
  projectName: string,
  decisions: DecisionRecord[],
): string {
  const sorted = [...decisions].sort((a, b) => a.seqNum - b.seqNum);
  return mergePlanDecisionsSection(existingContent, sorted.map(toPlanDecisionEntry), {
    planTitle: `Plan — ${projectName}`,
  });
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

  writePlanDecisionsSection(planPath, sorted.map(toPlanDecisionEntry), {
    planTitle: `Plan — ${project.name}`,
  });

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
