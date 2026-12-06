import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

export interface LedgerDecisionEntry {
  id: string;
  seqNum?: number;
  title: string;
  summary: string;
  category?: string;
  tags?: string[];
  status: "locked" | "superseded" | string;
  supersededBy?: string | null;
  artifactSnippet?: string | null;
  userComments?: string | null;
}

export interface FidelityViolation {
  decisionId: string;
  detail: string;
}

const FIDELITY_FINDING_RE = /fidelity_violation:(DEC-\d{3,})\s*:?\s*(.*)/i;

/**
 * Load active locked decisions from `<repoPath>/.botfactory/decisions.json`.
 * Returns an empty array when the ledger file is absent or malformed so verification
 * degrades safely without crashing when a project has not locked decisions yet.
 */
export function loadLockedDecisionsFromRepo(repoPath: string): LedgerDecisionEntry[] {
  if (!repoPath) return [];
  const ledgerPath = join(resolve(repoPath), ".botfactory", "decisions.json");
  if (!existsSync(ledgerPath)) return [];
  try {
    const raw = JSON.parse(readFileSync(ledgerPath, "utf8")) as { decisions?: unknown } | unknown[];
    const list = Array.isArray(raw) ? raw : Array.isArray(raw?.decisions) ? raw.decisions : [];
    const out: LedgerDecisionEntry[] = [];
    for (const item of list) {
      if (!item || typeof item !== "object") continue;
      const obj = item as Record<string, unknown>;
      const id = typeof obj.id === "string" ? obj.id.trim() : "";
      const title = typeof obj.title === "string" ? obj.title.trim() : "";
      const summary = typeof obj.summary === "string" ? obj.summary.trim() : "";
      const status = typeof obj.status === "string" ? obj.status.trim().toLowerCase() : "locked";
      if (!/^DEC-\d{3,}$/.test(id) || !title || !summary) continue;
      if (status !== "locked") continue;
      out.push({
        id,
        seqNum: typeof obj.seqNum === "number" ? obj.seqNum : undefined,
        title,
        summary,
        category: typeof obj.category === "string" ? obj.category : undefined,
        tags: Array.isArray(obj.tags) ? obj.tags.map((t) => String(t)) : undefined,
        status: "locked",
        supersededBy: typeof obj.supersededBy === "string" ? obj.supersededBy : null,
        artifactSnippet: typeof obj.artifactSnippet === "string" ? obj.artifactSnippet : null,
        userComments: typeof obj.userComments === "string" ? obj.userComments : null,
      });
    }
    return out;
  } catch {
    return [];
  }
}

export function buildDecisionFidelityPromptSection(decisions: LedgerDecisionEntry[], maxChars = 4000): string {
  if (decisions.length === 0) return "";
  const lines: string[] = [
    "## Locked User Decisions — Mandatory PR Decision Fidelity Check",
    "The user locked the following binding decisions in `.botfactory/decisions.json`.",
    "You MUST check the diff and handoff against EVERY locked decision below.",
    'If the implementation silently deviates from ANY locked decision, you MUST emit a finding in the exact format `- FINDING: fidelity_violation:DEC-NNN: <concrete deviation>` and end with `VERDICT: FAIL`.',
    "",
  ];
  let total = lines.join("\n").length;
  for (const d of decisions) {
    const cleanTitle = d.title.replace(/\r?\n/g, " ").trim();
    const cleanSummary = d.summary.replace(/\r?\n/g, " ").trim().slice(0, 360);
    const snippet = d.artifactSnippet
      ? ` | Artifact: ${d.artifactSnippet.replace(/\r?\n/g, " ").trim().slice(0, 180)}`
      : "";
    const line = `- **${d.id}** (${d.category ?? "general"}): ${cleanTitle} — ${cleanSummary}${snippet}`;
    if (total + line.length + 2 > maxChars) {
      lines.push(`- _(${decisions.length} total locked decisions; truncated at prompt budget)_`);
      break;
    }
    lines.push(line);
    total += line.length + 1;
  }
  return lines.join("\n");
}

export function extractFidelityViolations(findings: string[]): FidelityViolation[] {
  const violations: FidelityViolation[] = [];
  for (const f of findings) {
    const m = FIDELITY_FINDING_RE.exec(f);
    if (m?.[1]) {
      violations.push({
        decisionId: m[1].toUpperCase(),
        detail: (m[2] ?? "").trim() || f.trim(),
      });
    }
  }
  return violations;
}

/**
 * When a user resolves a Conflict Card with `adjust_decision`, atomically supersede
 * the target `DEC-NNN` in `<repoPath>/.botfactory/decisions.json` with a new `DEC-MMM`
 * entry so both the repo ledger and future verifier runs immediately reflect the change.
 */
export function applyAdjustedDecisionToLedgerFile(params: {
  repoPath: string;
  projectId: string;
  projectName: string;
  projectSlug: string;
  oldDecisionId: string;
  fallbackTitle: string;
  adjustedSummary: string;
  note?: string | null;
}): { newDecisionId: string; ledgerPath: string } {
  const absRepo = resolve(params.repoPath);
  const ledgerPath = join(absRepo, ".botfactory", "decisions.json");
  let existingList: Array<Record<string, unknown>> = [];
  let schemaVersion = 1;

  if (existsSync(ledgerPath)) {
    try {
      const parsed = JSON.parse(readFileSync(ledgerPath, "utf8")) as {
        schemaVersion?: number;
        decisions?: Array<Record<string, unknown>>;
      };
      if (typeof parsed.schemaVersion === "number") schemaVersion = parsed.schemaVersion;
      if (Array.isArray(parsed.decisions)) existingList = parsed.decisions;
    } catch {
      existingList = [];
    }
  }

  let maxSeq = 0;
  for (const item of existingList) {
    const seq = typeof item.seqNum === "number" ? item.seqNum : 0;
    const idMatch = typeof item.id === "string" ? /^DEC-(\d+)$/i.exec(item.id) : null;
    const idSeq = idMatch?.[1] ? Number.parseInt(idMatch[1], 10) : 0;
    maxSeq = Math.max(maxSeq, seq, idSeq);
  }
  const nextSeq = maxSeq + 1;
  const newDecisionId = `DEC-${String(nextSeq).padStart(3, "0")}`;
  const now = Date.now();

  let matchedTitle = params.fallbackTitle;
  let matchedCategory = "general";
  let matchedTags: string[] = [];

  const updatedList = existingList.map((item) => {
    if (typeof item.id === "string" && item.id.toUpperCase() === params.oldDecisionId.toUpperCase()) {
      if (typeof item.title === "string" && item.title.trim()) matchedTitle = item.title.trim();
      if (typeof item.category === "string" && item.category.trim()) matchedCategory = item.category.trim();
      if (Array.isArray(item.tags)) matchedTags = item.tags.map((t) => String(t));
      return {
        ...item,
        status: "superseded",
        supersededBy: newDecisionId,
        updatedAt: now,
      };
    }
    return item;
  });

  updatedList.push({
    id: newDecisionId,
    projectId: params.projectId,
    seqNum: nextSeq,
    title: matchedTitle,
    summary: params.adjustedSummary,
    category: matchedCategory,
    tags: matchedTags,
    status: "locked",
    supersededBy: null,
    sourceKind: "chat",
    sourceMessageId: null,
    sourceWidgetId: null,
    sourceAnnotationId: null,
    artifactSnippet: null,
    userComments: params.note ?? `Adjusted from ${params.oldDecisionId} via Conflict Card resolution.`,
    createdBy: "user",
    createdAt: now,
    updatedAt: now,
  });

  const payload = {
    schemaVersion,
    projectId: params.projectId,
    projectSlug: params.projectSlug,
    projectName: params.projectName,
    updatedAt: new Date(now).toISOString(),
    decisions: updatedList,
  };

  mkdirSync(dirname(ledgerPath), { recursive: true });
  const tmpPath = `${ledgerPath}.tmp-${process.pid}-${now}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    writeFileSync(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
    renameSync(tmpPath, ledgerPath);
  } catch (err) {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // ignore
    }
    throw err;
  }

  return { newDecisionId, ledgerPath };
}
