import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

/* --------------------------------------------------------------------------
 * The one writer for the managed decisions block in `Plan.md`
 *
 * Three flows used to own a private copy of the marker constants, the block
 * renderer and the merge logic: the ledger sync, the choice-card answer and the
 * variant mix & lock. Two of them wrote a poorer block than the third, so a
 * design sprint used to strip the provenance lines that the ledger sync had
 * written. This module is now the only place that knows the markers, the format
 * and the merge rules.
 * ------------------------------------------------------------------------ */

export const PLAN_DECISIONS_START = "<!-- BOT_FACTORY_DECISIONS_START -->";
export const PLAN_DECISIONS_END = "<!-- BOT_FACTORY_DECISIONS_END -->";

/** The artifact is rendered as an excerpt; the record itself stays untouched. */
const ARTIFACT_EXCERPT_MAX = 4_000;

const DEFAULT_PLAN_TITLE = "Project Plan";

export interface PlanDecisionEntry {
  id: string;
  title: string;
  summary: string;
  category: string;
  /** Anything but `locked` is listed under "Superseded Decisions". */
  status?: string | null;
  supersededBy?: string | null;
  tags?: string[];
  /** Pre-rendered provenance tokens, e.g. `by=user`, `source=choice_widget`, `widget=chc_1`. */
  provenance?: string[];
  artifactSnippet?: string | null;
  userComments?: string | null;
}

export function neutralizePlanMarkers(value: string): string {
  return value
    .replaceAll(PLAN_DECISIONS_START, "[BOT_FACTORY_DECISIONS_START]")
    .replaceAll(PLAN_DECISIONS_END, "[BOT_FACTORY_DECISIONS_END]");
}

export function escapeSingleLine(value: string): string {
  return neutralizePlanMarkers(value).replace(/\r?\n/g, " ").replace(/\s+/g, " ").trim();
}

export function escapeInlineToken(value: string): string {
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

function clamp(text: string, max: number): string {
  return text.length > max ? text.slice(0, max) : text;
}

/**
 * Reads plan entries out of raw `.botfactory/decisions.json` records.
 *
 * The ledger file is written by three flows with slightly different record shapes, so the
 * reader stays tolerant: everything is coerced to a string and provenance falls back to the
 * defaults a manual lock would have.
 */
export function planEntriesFromRepoLedger(entries: Array<Record<string, unknown>>): PlanDecisionEntry[] {
  const asText = (value: unknown, fallback = ""): string => {
    if (typeof value === "string") return value;
    if (typeof value === "number" || typeof value === "boolean") return String(value);
    return fallback;
  };
  return entries.map((entry) => {
    const provenance = [`by=${asText(entry.createdBy, "user")}`, `source=${asText(entry.sourceKind, "manual")}`];
    const sourceRef = entry.sourceRef ?? entry.sourceWidgetId ?? entry.sourceAnnotationId ?? entry.sourceMessageId;
    if (typeof sourceRef === "string" && sourceRef.trim()) provenance.push(`ref=${sourceRef.trim()}`);
    const tags = Array.isArray(entry.tags) ? entry.tags.map((tag) => asText(tag)).filter(Boolean) : [];
    return {
      id: asText(entry.id, "DEC-000"),
      title: asText(entry.title, "Decision"),
      summary: asText(entry.summary ?? entry.decision, ""),
      category: asText(entry.category, "general"),
      status: asText(entry.status, "locked"),
      supersededBy: typeof entry.supersededBy === "string" ? entry.supersededBy : null,
      tags,
      provenance,
      artifactSnippet: typeof entry.artifactSnippet === "string" ? entry.artifactSnippet : null,
      userComments: typeof entry.userComments === "string" ? entry.userComments : null,
    };
  });
}

/** Renders the managed block, markers included. */
export function renderPlanDecisionsSection(entries: PlanDecisionEntry[]): string {
  const locked = entries.filter((entry) => (entry.status ?? "locked") === "locked");
  const superseded = entries.filter((entry) => (entry.status ?? "locked") !== "locked");

  const lines: string[] = [
    PLAN_DECISIONS_START,
    "## Locked Decisions",
    "",
    "_Managed automatically from `.botfactory/decisions.json`. These user decisions are binding canon; workers and reviewers must not deviate silently._",
    "",
  ];

  if (locked.length === 0) {
    lines.push("- _No locked decisions yet._", "");
  } else {
    for (const entry of locked) {
      const cleanTags = (entry.tags ?? []).map((tag) => escapeInlineToken(tag)).filter(Boolean);
      const tagsSuffix = cleanTags.length > 0 ? ` \`[${cleanTags.join(", ")}]\`` : "";
      const provenance = (entry.provenance ?? []).map((part) => escapeInlineToken(part));
      const status = entry.status ?? "locked";

      lines.push(`### ${escapeInlineToken(entry.id)}: ${escapeSingleLine(entry.title)}`);
      const provenanceSuffix = provenance.length > 0 ? ` | **Provenance:** ${provenance.join(", ")}` : "";
      lines.push(
        `- **Category:** \`${escapeInlineToken(entry.category)}\`${tagsSuffix} | **Status:** \`${escapeInlineToken(status)}\`${provenanceSuffix}`,
      );
      lines.push(`- **Decision:** ${escapeSingleLine(entry.summary)}`);
      if (entry.userComments?.trim()) {
        lines.push(`- **User Comments:** ${escapeSingleLine(entry.userComments)}`);
      }
      if (entry.artifactSnippet?.trim()) {
        const snippet = clamp(neutralizePlanMarkers(entry.artifactSnippet.trim()), ARTIFACT_EXCERPT_MAX);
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
    for (const entry of superseded) {
      const pointer = entry.supersededBy ? ` -> superseded by **${escapeInlineToken(entry.supersededBy)}**` : "";
      lines.push(`- ~~**${escapeInlineToken(entry.id)}**: ${escapeSingleLine(entry.title)}~~${pointer}`);
    }
    lines.push("");
  }

  lines.push(PLAN_DECISIONS_END);
  return lines.join("\n");
}

type PlanSegment = { kind: "text"; value: string } | { kind: "block"; value: string };

/**
 * Splits a plan document into hand-written text and managed blocks.
 *
 * A start marker without an end marker (or an end marker without a start) is an
 * error, not a guess: the alternative is silently deleting hand-written prose
 * that sits between the two markers.
 */
function splitManagedBlocks(content: string): PlanSegment[] {
  const segments: PlanSegment[] = [];
  let cursor = 0;
  let blocks = 0;

  while (cursor < content.length) {
    const start = content.indexOf(PLAN_DECISIONS_START, cursor);
    if (start === -1) {
      segments.push({ kind: "text", value: content.slice(cursor) });
      break;
    }
    if (start > cursor) {
      segments.push({ kind: "text", value: content.slice(cursor, start) });
    }
    const end = content.indexOf(PLAN_DECISIONS_END, start + PLAN_DECISIONS_START.length);
    if (end === -1) {
      throw new Error("plan_marker_unbalanced:start_without_end");
    }
    const nextStart = content.indexOf(PLAN_DECISIONS_START, start + PLAN_DECISIONS_START.length);
    if (nextStart !== -1 && nextStart < end) {
      throw new Error("plan_marker_unbalanced:nested_start");
    }
    segments.push({ kind: "block", value: content.slice(start, end + PLAN_DECISIONS_END.length) });
    blocks += 1;
    cursor = end + PLAN_DECISIONS_END.length;
  }

  if (blocks === 0) {
    const strayEnd = content.indexOf(PLAN_DECISIONS_END);
    if (strayEnd !== -1) {
      throw new Error("plan_marker_unbalanced:end_without_start");
    }
  }

  return segments;
}

/** Merges the rendered block into an existing plan document without touching its prose. */
export function mergePlanDecisionsSection(
  existingContent: string | null,
  entries: PlanDecisionEntry[],
  opts: { planTitle?: string } = {},
): string {
  const renderedBlock = renderPlanDecisionsSection(entries);
  const normalized = (existingContent ?? "").replace(/\r\n/g, "\n");

  if (!normalized.trim()) {
    return `# ${escapeSingleLine(opts.planTitle ?? DEFAULT_PLAN_TITLE)}\n\n${renderedBlock}\n`;
  }

  const segments = splitManagedBlocks(normalized);
  const pieces: string[] = [];
  let blockWritten = false;

  for (const segment of segments) {
    if (segment.kind === "block") {
      // Duplicate managed blocks collapse into the single canonical one.
      if (!blockWritten) {
        pieces.push(renderedBlock);
        blockWritten = true;
      }
      continue;
    }
    const text = segment.value.trim();
    if (text) pieces.push(text);
  }

  if (!blockWritten) pieces.push(renderedBlock);
  return `${pieces.join("\n\n")}\n`;
}

/**
 * Reads, merges and atomically replaces `Plan.md`.
 *
 * The rename is a single attempt on purpose: `Plan.md` is a human-edited document, so a
 * failed write has to reach the caller as `plan_write_failed` instead of retrying behind
 * its back. The original file is never truncated, because the replacement only happens
 * through the rename and that rename is what fails.
 */
export function writePlanDecisionsSection(
  planPath: string,
  entries: PlanDecisionEntry[],
  opts: { planTitle?: string } = {},
): { changed: boolean } {
  const existing = existsSync(planPath) ? readFileSync(planPath, "utf8") : null;
  const merged = mergePlanDecisionsSection(existing, entries, opts);
  if (existing === merged) return { changed: false };

  mkdirSync(dirname(planPath), { recursive: true });
  const tmpPath = `${planPath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    writeFileSync(tmpPath, merged, "utf8");
    renameSync(tmpPath, planPath);
  } catch (err) {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // best effort, the point is to not leave a temp file behind
    }
    const code = (err as NodeJS.ErrnoException)?.code ?? "unknown";
    throw new Error(`plan_write_failed:${planPath}:${code}`);
  }
  return { changed: true };
}
