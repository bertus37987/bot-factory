import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/* --------------------------------------------------------------------------
 * Phase P12 — Single-Server Variant Router & Cross-Tab Mix & Lock Persistence
 *
 * Supports serving multiple UI variants from a single local dev server via
 * `/__bf-variant/1..4` routes (no multi-port sprawl) and locking Cross-Tab
 * Mix & Lock selections + per-tab comment pins directly into
 * `.botfactory/decisions.json` and `Plan.md`.
 * ------------------------------------------------------------------------ */

export interface VariantPinNote {
  variantIndex: number;
  tool: "select" | "region" | "lasso" | "freehand" | "capture";
  x: number;
  y: number;
  comment: string;
}

export interface VariantMixSelection {
  variantIndex: number;
  aspect: string;
  note?: string;
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

export function isLoopbackUrl(raw: string): boolean {
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
    return LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase());
  } catch {
    return false;
  }
}

export function buildVariantRouteUrl(baseUrl: string, variantIndex: number): string {
  const idx = Math.max(1, Math.min(4, Math.trunc(variantIndex)));
  const trimmed = baseUrl.trim();
  if (!isLoopbackUrl(trimmed)) {
    throw new Error("variant_base_url_must_be_loopback");
  }
  const parsed = new URL(trimmed);
  const cleanPath = parsed.pathname.replace(/\/__bf-variant\/\d+\/?$/i, "").replace(/\/+$/, "");
  parsed.pathname = `${cleanPath}/__bf-variant/${idx}`;
  return parsed.toString();
}

function writeFileAtomically(targetPath: string, content: string): void {
  mkdirSync(dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    writeFileSync(tmpPath, content, "utf8");
    renameSync(tmpPath, targetPath);
  } catch (err) {
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch {
      // ignore cleanup errors
    }
    throw err;
  }
}

function sanitizeLine(input: string, maxLen = 240): string {
  return input
    .replace(/<!--\s*BOT_FACTORY_DECISIONS_(?:START|END)\s*-->/gi, "[marker]")
    .replace(/[\r\n]+/g, " ")
    .trim()
    .slice(0, maxLen);
}

const PLAN_START = "<!-- BOT_FACTORY_DECISIONS_START -->";
const PLAN_END = "<!-- BOT_FACTORY_DECISIONS_END -->";

export function buildVariantMixDecisionSummary(opts: {
  winningVariant?: number | null;
  mixSelections: VariantMixSelection[];
  pins: VariantPinNote[];
  summaryNote?: string;
}): string {
  const mixDesc = opts.mixSelections
    .map((m) => `V${m.variantIndex} (${sanitizeLine(m.aspect, 64)}${m.note ? `: ${sanitizeLine(m.note, 120)}` : ""})`)
    .join(" + ");
  const pinDesc = opts.pins
    .map((p) => `[V${p.variantIndex}/${p.tool}@${Math.round(p.x)},${Math.round(p.y)}] ${sanitizeLine(p.comment, 160)}`)
    .join("; ");

  const parts: string[] = [];
  if (opts.winningVariant) parts.push(`Primary Variant: V${opts.winningVariant}.`);
  if (mixDesc) parts.push(`Cross-Tab Mix: ${mixDesc}.`);
  if (pinDesc) parts.push(`Feedback Pins: ${pinDesc}.`);
  if (opts.summaryNote?.trim()) parts.push(`Operator Note: ${sanitizeLine(opts.summaryNote, 300)}`);
  return parts.join(" ") || "Locked UI Variant selection.";
}

export function lockVariantMixToRepo(opts: {
  repoPath: string;
  title: string;
  winningVariant?: number | null;
  mixSelections: VariantMixSelection[];
  pins: VariantPinNote[];
  summaryNote?: string;
}): { decisionId: string; ledgerPath: string; planPath: string } {
  const repoRoot = opts.repoPath.trim();
  if (!repoRoot) throw new Error("variant_lock_repo_path_empty");

  const ledgerPath = join(repoRoot, ".botfactory", "decisions.json");
  const planPath = join(repoRoot, "Plan.md");

  let existing: Array<Record<string, unknown>> = [];
  if (existsSync(ledgerPath)) {
    const raw = readFileSync(ledgerPath, "utf8").trim();
    if (raw) {
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed)) {
        existing = parsed as Array<Record<string, unknown>>;
      } else if (parsed && typeof parsed === "object" && Array.isArray((parsed as { decisions?: unknown }).decisions)) {
        existing = (parsed as { decisions: Array<Record<string, unknown>> }).decisions;
      } else {
        throw new Error("variant_ledger_invalid_shape");
      }
    }
  }

  let maxNum = 0;
  for (const d of existing) {
    const m = /^DEC-(\d+)$/i.exec(String(d?.id ?? ""));
    if (m) {
      const n = Number(m[1]);
      if (Number.isFinite(n) && n > maxNum) maxNum = n;
    }
  }
  const decisionId = `DEC-${String(maxNum + 1).padStart(3, "0")}`;

  const mixDesc = opts.mixSelections
    .map((m) => `V${m.variantIndex} (${sanitizeLine(m.aspect, 64)}${m.note ? `: ${sanitizeLine(m.note, 120)}` : ""})`)
    .join(" + ");
  const pinDesc = opts.pins
    .map((p) => `[V${p.variantIndex}/${p.tool}@${Math.round(p.x)},${Math.round(p.y)}] ${sanitizeLine(p.comment, 160)}`)
    .join("; ");

  const parts: string[] = [];
  if (opts.winningVariant) parts.push(`Primary Variant: V${opts.winningVariant}.`);
  if (mixDesc) parts.push(`Cross-Tab Mix: ${mixDesc}.`);
  if (pinDesc) parts.push(`Feedback Pins: ${pinDesc}.`);
  if (opts.summaryNote?.trim()) parts.push(`Operator Note: ${sanitizeLine(opts.summaryNote, 300)}`);
  const summary = parts.join(" ") || "Locked UI Variant selection.";

  const nowIso = new Date().toISOString();
  const entry: Record<string, unknown> = {
    id: decisionId,
    title: sanitizeLine(opts.title || "UI Variant Mix & Lock", 140),
    category: "design",
    status: "locked",
    summary,
    sourceKind: "variant_picker",
    createdBy: "user",
    createdAt: nowIso,
    winningVariant: opts.winningVariant ?? null,
    mixSelections: opts.mixSelections,
    pins: opts.pins,
  };

  const nextList = [...existing, entry];
  writeFileAtomically(
    ledgerPath,
    `${JSON.stringify({ schemaVersion: 1, updatedAt: nowIso, decisions: nextList }, null, 2)}\n`,
  );

  const lines = [PLAN_START, "## Locked Decisions", ""];
  for (const d of nextList) {
    if (d.status && d.status !== "locked") continue;
    lines.push(
      `- **${sanitizeLine(String(d.id ?? "DEC-000"), 32)}** (${sanitizeLine(String(d.category ?? "design"), 32)}): ${sanitizeLine(String(d.title ?? ""), 140)} — ${sanitizeLine(String(d.summary ?? ""), 400)}`,
    );
  }
  lines.push("", PLAN_END);
  const block = lines.join("\n");

  let nextPlan = `# Project Plan\n\n${block}\n`;
  if (existsSync(planPath)) {
    const prev = readFileSync(planPath, "utf8");
    const s = prev.indexOf(PLAN_START);
    const e = s >= 0 ? prev.indexOf(PLAN_END, s + PLAN_START.length) : -1;
    if (s >= 0 && e > s) {
      nextPlan = `${prev.slice(0, s)}${block}${prev.slice(e + PLAN_END.length)}`;
    } else {
      const trimmed = prev.trimEnd();
      nextPlan = trimmed ? `${trimmed}\n\n${block}\n` : `${block}\n`;
    }
  }
  writeFileAtomically(planPath, nextPlan);

  return { decisionId, ledgerPath, planPath };
}
