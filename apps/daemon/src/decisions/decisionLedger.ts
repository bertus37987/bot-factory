import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { DecisionRecord, ProjectRecord } from "@bot-factory/shared";

export const DECISIONS_LEDGER_REL_PATH = ".botfactory/decisions.json";
export const PLAN_MD_REL_PATH = "Plan.md";

const PLAN_START_MARKER = "<!-- BOT_FACTORY_DECISIONS_START -->";
const PLAN_END_MARKER = "<!-- BOT_FACTORY_DECISIONS_END -->";

const ALWAYS_INCLUDE_CATEGORIES = new Set(["architecture", "security", "design", "ux", "core"]);

function writeFileAtomically(targetPath: string, content: string): void {
  mkdirSync(dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    writeFileSync(tmpPath, content, "utf8");
    renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // Best-effort temp cleanup
    }
    throw err;
  }
}

function escapeSingleLine(value: string): string {
  return value.replace(/\r?\n/g, " ").replace(/\s+/g, " ").trim();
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
      const tagsSuffix = d.tags.length > 0 ? ` \`[${d.tags.join(", ")}]\`` : "";
      const provParts: string[] = [`source=${d.sourceKind}`];
      if (d.sourceMessageId) provParts.push(`msg=${d.sourceMessageId}`);
      if (d.sourceWidgetId) provParts.push(`widget=${d.sourceWidgetId}`);
      if (d.sourceAnnotationId) provParts.push(`ann=${d.sourceAnnotationId}`);

      lines.push(`### ${d.id}: ${escapeSingleLine(d.title)}`);
      lines.push(`- **Category:** \`${d.category}\`${tagsSuffix} | **Status:** \`locked\` | **Provenance:** ${provParts.join(", ")}`);
      lines.push(`- **Decision:** ${escapeSingleLine(d.summary)}`);
      if (d.userComments?.trim()) {
        lines.push(`- **User Comments:** ${escapeSingleLine(d.userComments)}`);
      }
      if (d.artifactSnippet?.trim()) {
        const snippet = d.artifactSnippet.trim();
        const fence = snippet.includes("```") ? "~~~~" : "```";
        lines.push("- **Locked Artifact / Tokens:**");
        lines.push(fence);
        lines.push(snippet.slice(0, 4000));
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

export function mergePlanMarkdown(existingContent: string | null, projectName: string, decisions: DecisionRecord[]): string {
  const renderedBlock = renderPlanDecisionsSection(decisions);
  if (!existingContent?.trim()) {
    return `# Plan — ${escapeSingleLine(projectName)}\n\n${renderedBlock}\n`;
  }

  const normalized = existingContent.replace(/\r\n/g, "\n");
  const startIdx = normalized.indexOf(PLAN_START_MARKER);
  const endIdx = normalized.indexOf(PLAN_END_MARKER);

  if (startIdx !== -1 && endIdx !== -1 && endIdx > startIdx) {
    const before = normalized.slice(0, startIdx).trimEnd();
    const after = normalized.slice(endIdx + PLAN_END_MARKER.length).trimStart();
    const parts = [before, renderedBlock, after].filter((part) => part.length > 0);
    return `${parts.join("\n\n")}\n`;
  }

  return `${normalized.trimEnd()}\n\n${renderedBlock}\n`;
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
  const ledgerPayload = {
    schemaVersion: 1,
    projectId: project.id,
    projectSlug: project.slug,
    projectName: project.name,
    updatedAt: new Date().toISOString(),
    decisions: sorted,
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
    tokens.add(m);
  }
  return tokens;
}

/**
 * Select active locked decisions most relevant to a worker's task brief while always preserving
 * core architecture/design/security canon up to maxItems.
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

  const taskTokens = tokenizeKeywords(`${taskTitle} ${taskSpecMd}`);
  const scored = active.map((d) => {
    let score = ALWAYS_INCLUDE_CATEGORIES.has(d.category.toLowerCase()) ? 2 : 0;
    const decTokens = tokenizeKeywords(`${d.id} ${d.title} ${d.summary} ${d.category} ${d.tags.join(" ")}`);
    for (const tok of decTokens) {
      if (taskTokens.has(tok)) score += 3;
    }
    // Explicit DEC-NNN citation in spec always wins top priority.
    if (taskSpecMd.toUpperCase().includes(d.id.toUpperCase())) {
      score += 50;
    }
    return { decision: d, score };
  });

  scored.sort((a, b) => b.score - a.score || b.decision.seqNum - a.decision.seqNum);
  return scored
    .slice(0, maxItems)
    .map((entry) => entry.decision)
    .sort((a, b) => a.seqNum - b.seqNum);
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
    const snippetLine = d.artifactSnippet?.trim()
      ? `\n  Artifact: ${escapeSingleLine(d.artifactSnippet).slice(0, 260)}`
      : "";
    const commentLine = d.userComments?.trim()
      ? `\n  User note: ${escapeSingleLine(d.userComments).slice(0, 220)}`
      : "";
    const entry = `- **${d.id}** [${d.category}] ${escapeSingleLine(d.title)}: ${escapeSingleLine(d.summary).slice(0, 400)}${commentLine}${snippetLine}`;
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
 * Returns true when a `git status --porcelain` line refers ONLY to Bot Factory's
 * daemon-managed decision ledger files (`.botfactory/decisions.json` or `Plan.md`),
 * so locking decisions in the base repo never falsely blocks `mergeBotWorktree`.
 */
export function isManagedLedgerPorcelainLine(line: string): boolean {
  if (!line || line.length < 4) return false;
  const rawPath = line.slice(3).trim();
  if (!rawPath) return false;
  // Unquote git C-style quoting if present, and reject renames touching non-managed paths.
  if (rawPath.includes(" -> ")) return false;
  const unquoted = rawPath.startsWith('"') && rawPath.endsWith('"') ? rawPath.slice(1, -1) : rawPath;
  const normalized = unquoted.replace(/\\/g, "/");
  return normalized === DECISIONS_LEDGER_REL_PATH || normalized === PLAN_MD_REL_PATH;
}
