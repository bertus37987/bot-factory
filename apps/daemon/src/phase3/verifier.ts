import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, relative, resolve } from "node:path";
import {
  newId,
  type GitDiffFileSummary,
  type GitDiffResponse,
  type ImageAttachment,
  type ProjectRecord,
  type SelfModProposalRecord,
  type TaskRecord,
  type VerificationCheckResult,
  type VerificationReportRecord,
  type VerificationVerdict,
  type VisualQaReport,
} from "@bot-factory/shared";
import type { LoadedRuntimeConfig, SecretScrubber } from "../config";
import type { StateDatabase } from "../db/database";
import { computeWorkspaceGitDiff } from "../git/worktrees";

import type { AcpSubprocessRuntime } from "../runtimes/acpSubprocessRuntime";
import type { CliStreamRuntime } from "../runtimes/cliStreamRuntime";
import { isPathStrictlyWithinRoot } from "../runtimes/nativeHttpRuntime";
import type { NativeHttpRuntime } from "../runtimes/nativeHttpRuntime";
import { attachManagedProcess, killProcessTreeSync, processGroupSpawnOptions } from "../runtimes/processTree";
import type { ModelRouter } from "../runtimes/router";
import type { AgentRuntime, ResolvedRoute, RuntimeSessionHandle, RuntimeSessionSpec } from "../runtimes/types";
import { buildSafeSpawnCommand } from "../runtimes/winSpawn";
import { expectDefined } from "../utils/assertions";

/**
 * Independent Verifier (Phase 3).
 *
 * Context-independence invariant: every verification runs in a brand-new
 * ephemeral session with an empty history, a fresh frozen system prompt in the
 * "verifier:ephemeral" namespace (no project memory), and — when routing
 * allows — on a model from a different provider family than the author agent.
 * The verifier NEVER reads the author agent's session, timeline, or messages;
 * the author record is only consulted for provider + worktree path + id.
 */

const HANDOFF_EXCERPT_MAX_CHARS = 4000;
const SPEC_EXCERPT_MAX_CHARS = 4000;
const STAGED_CONTENT_EXCERPT_MAX_CHARS = 4000;
const DIFF_STAT_MAX_CHARS = 2000;
const DIFF_EXCERPT_MAX_CHARS = 6000;
const SUMMARY_MAX_CHARS = 4000;
const CHECK_DETAIL_MAX_CHARS = 800;
const DEFAULT_VERIFY_CHECK_TIMEOUT_MS = 60_000;
const VERIFY_OUTPUT_MAX_BUFFER_CHARS = 16_384;
const VERIFY_OUTPUT_TAIL_CHARS = 800;

export type ProjectVerifyCheck = NonNullable<ProjectRecord["verifyChecks"]>[number];

export interface VisualQaEvidence {
  report: VisualQaReport;
  images: ImageAttachment[];
}

export type VisualQaRunnerHook = (params: {
  project: ProjectRecord;
  task: TaskRecord;
  worktreePath: string;
}) => Promise<VisualQaEvidence | null> | VisualQaEvidence | null;

const VERDICT_INSTRUCTIONS =
  'Judge strictly from the evidence provided in this message. End your reply with exactly one verdict line: "VERDICT: PASS", "VERDICT: FAIL", or "VERDICT: NEEDS_HUMAN". Before that line, list every concrete issue you found as a bullet starting with "- FINDING:". If you cannot confidently confirm correctness from the evidence alone, use NEEDS_HUMAN.';

const FINDING_LINE_PATTERN = /^\s*[-*]?\s*FINDING:\s*(.*)$/i;

const STANDALONE_VERDICT_RE = /^\s*VERDICT:\s*(PASS|FAIL|NEEDS_HUMAN)\s*$/i;

export function parseVerifierVerdict(
  rawText: string,
  objectiveChecksPassed: boolean,
): { verdict: VerificationVerdict; findings: string[] } {
  const lines = rawText.split(/\r?\n/);
  const findings = lines
    .flatMap((line) => {
      const match = FINDING_LINE_PATTERN.exec(line);
      return match?.[1] ? [match[1].trim()] : [];
    })
    .filter(Boolean);

  if (!objectiveChecksPassed) {
    return { verdict: "fail", findings };
  }

  const standaloneVerdicts: Array<"PASS" | "FAIL" | "NEEDS_HUMAN"> = [];
  for (const line of lines) {
    const m = STANDALONE_VERDICT_RE.exec(line);
    if (m?.[1]) {
      standaloneVerdicts.push(m[1].toUpperCase() as "PASS" | "FAIL" | "NEEDS_HUMAN");
    }
  }
  const unique = new Set(standaloneVerdicts);
  // Fail-closed: missing, non-standalone, or conflicting VERDICT lines default to needs_human, never pass.
  if (unique.size !== 1) {
    return { verdict: "needs_human", findings };
  }
  const explicit = standaloneVerdicts[standaloneVerdicts.length - 1];
  const verdict: VerificationVerdict =
    explicit === "PASS" ? "pass" : explicit === "FAIL" ? "fail" : "needs_human";
  return { verdict, findings };
}

function truncate(input: string, max: number): string {
  return input.length > max ? `${input.slice(0, max)}\n… [truncated]` : input;
}

function truncateTail(input: string, max: number): string {
  if (input.length <= max) return input;
  const colonIdx = input.indexOf(": ");
  if (colonIdx > 0 && colonIdx <= 48) {
    const prefix = `${input.slice(0, colonIdx + 2)}…`;
    const tailLen = Math.max(0, max - prefix.length);
    return `${prefix}${input.slice(input.length - tailLen)}`;
  }
  return `…${input.slice(input.length - Math.max(0, max - 1))}`;
}

function mergeWorktreeAndBranchDiff(
  branchDiff: GitDiffResponse,
  workspaceDiff: GitDiffResponse,
): GitDiffResponse {
  if (branchDiff.filesChanged === 0) return workspaceDiff;
  if (workspaceDiff.filesChanged === 0) return branchDiff;

  const byPath = new Map<string, GitDiffFileSummary>();
  for (const f of branchDiff.files) {
    byPath.set(f.path, { ...f });
  }
  for (const wf of workspaceDiff.files) {
    const existing = byPath.get(wf.path);
    if (!existing) {
      byPath.set(wf.path, { ...wf });
    } else {
      const mergedPatch =
        existing.patch && wf.patch
          ? `${existing.patch}\n\n# Uncommitted changes\n${wf.patch}`.slice(0, DIFF_EXCERPT_MAX_CHARS)
          : wf.patch || existing.patch;
      byPath.set(wf.path, {
        path: wf.path,
        status: wf.status === "deleted" ? "deleted" : existing.status === "added" ? "added" : wf.status,
        added: existing.added + wf.added,
        removed: existing.removed + wf.removed,
        patch: mergedPatch,
      });
    }
  }
  const files = [...byPath.values()].sort((a, b) => a.path.localeCompare(b.path)).slice(0, 40);
  let insertions = 0;
  let deletions = 0;
  for (const f of files) {
    insertions += f.added;
    deletions += f.removed;
  }
  return {
    branch: workspaceDiff.branch && workspaceDiff.branch !== "main" ? workspaceDiff.branch : branchDiff.branch,
    filesChanged: files.length,
    insertions,
    deletions,
    files,
  };
}

const SAFE_VERIFY_ENV_KEYS = new Set([
  "PATH",
  "PATHEXT",
  "HOME",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "TEMP",
  "TMP",
  "TMPDIR",
  "SYSTEMROOT",
  "WINDIR",
  "COMSPEC",
  "APPDATA",
  "LOCALAPPDATA",
  "PROGRAMFILES",
  "PROGRAMFILES(X86)",
  "PROGRAMDATA",
  "OS",
  "PROCESSOR_ARCHITECTURE",
  "NUMBER_OF_PROCESSORS",
  "USER",
  "USERNAME",
  "LANG",
  "LC_ALL",
  "TERM",
  "NODE_ENV",
  "BUN_INSTALL",
  "CARGO_HOME",
  "RUSTUP_HOME",
  "GOPATH",
  "GOROOT",
  "PLAYWRIGHT_BROWSERS_PATH",
  "CI",
]);

function buildVerifyCheckEnv(): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { GIT_TERMINAL_PROMPT: "0" };
  for (const [k, v] of Object.entries(process.env)) {
    if (v === undefined) continue;
    const upper = k.toUpperCase();
    if (upper === "BOT_FACTORY_TOKEN") continue;
    if (SAFE_VERIFY_ENV_KEYS.has(upper)) {
      env[k] = v;
    }
  }
  return env;
}

function tryParseDirectArgv(cmd: string): string[] | null {
  // Parse simple commands into direct argv when no unquoted shell metacharacters exist.
  const tokens: string[] = [];
  let cur = "";
  let quote: "'" | '"' | null = null;
  for (let i = 0; i < cmd.length; i++) {
    const ch = expectDefined(cmd[i]);
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else if (ch === "\\" && quote === '"' && i + 1 < cmd.length && (cmd[i + 1] === '"' || cmd[i + 1] === "\\")) {
        cur += expectDefined(cmd[i + 1]);
        i += 1;
      } else {
        cur += ch;
      }
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (/[|&;<>`$()\r\n]/.test(ch)) {
      return null;
    }
    if (/\s/.test(ch)) {
      if (cur.length > 0) {
        tokens.push(cur);
        cur = "";
      }
      continue;
    }
    cur += ch;
  }
  if (quote !== null) return null;
  if (cur.length > 0) tokens.push(cur);
  return tokens.length > 0 ? tokens : null;
}

async function readStreamTail(
  stream: ReadableStream<Uint8Array> | number | null | undefined,
  maxChars = VERIFY_OUTPUT_MAX_BUFFER_CHARS,
): Promise<string> {
  if (!stream || typeof stream === "number") return "";
  const reader = stream.getReader();
  const decoder = new TextDecoder();
  let acc = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) {
        acc += decoder.decode(value, { stream: true });
        if (acc.length > maxChars * 2) {
          acc = acc.slice(acc.length - maxChars);
        }
      }
    }
    acc += decoder.decode();
    return acc.length > maxChars ? acc.slice(acc.length - maxChars) : acc;
  } catch {
    return acc;
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Ignore lock release failure
    }
  }
}

/**
 * Execute configured project verification commands inside the author worktree,
 * enforcing per-check timeouts (killing the process tree) and SecretScrubber redaction.
 */
export async function runProjectVerifyChecks(
  checks: ProjectVerifyCheck[],
  cwd: string | null,
  scrubber: SecretScrubber,
): Promise<VerificationCheckResult[]> {
  if (!checks || checks.length === 0) return [];
  const results: VerificationCheckResult[] = [];

  for (const check of checks) {
    const checkName = `cmd:${check.name}`;
    if (!cwd || !existsSync(cwd)) {
      results.push({
        name: checkName,
        passed: false,
        detail: `worktree/repo directory missing: ${cwd ?? "(none)"}`,
      });
      continue;
    }
    if (!check.cmd.trim() || check.cmd.includes("\0")) {
      results.push({
        name: checkName,
        passed: false,
        detail: "invalid verify check command",
      });
      continue;
    }

    const timeoutMs = Math.max(1, check.timeoutMs ?? DEFAULT_VERIFY_CHECK_TIMEOUT_MS);
    const directArgv = tryParseDirectArgv(check.cmd.trim());
    let usesShell = !directArgv;
    let argv: string[];
    let windowsVerbatimArguments = false;
    if (directArgv) {
      const safeCmd = buildSafeSpawnCommand(expectDefined(directArgv[0]), directArgv.slice(1));
      argv = safeCmd.argv;
      usesShell = safeCmd.usesCmdShell;
      windowsVerbatimArguments = Boolean(safeCmd.windowsVerbatimArguments);
    } else {
      argv =
        process.platform === "win32"
          ? ["cmd.exe", "/d", "/s", "/c", `"${check.cmd}"`]
          : ["/bin/sh", "-c", check.cmd];
      windowsVerbatimArguments = process.platform === "win32";
    }
    const spawnOpts: Record<string, unknown> = {
      cwd,
      env: buildVerifyCheckEnv(),
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      ...processGroupSpawnOptions(),
    };
    if (usesShell && windowsVerbatimArguments) {
      spawnOpts.windowsVerbatimArguments = true;
    }

    let proc: ReturnType<typeof Bun.spawn>;
    try {
      proc = Bun.spawn(argv, spawnOpts as Parameters<typeof Bun.spawn>[1]);
      attachManagedProcess(proc, checkName, { exeHint: basename(argv[0] ?? "") });
    } catch (err) {
      results.push({
        name: checkName,
        passed: false,
        detail: scrubber.scrub(`spawn_failed: ${err instanceof Error ? err.message : String(err)}`),
      });
      continue;
    }

    const stdoutPromise = readStreamTail(proc.stdout);
    const stderrPromise = readStreamTail(proc.stderr);

    let timer: ReturnType<typeof setTimeout> | null = null;
    const outcome = await Promise.race([
      proc.exited.then((code) => ({ timedOut: false as const, code })),
      new Promise<{ timedOut: true; code: number }>((resolveTimeout) => {
        timer = setTimeout(() => {
          killProcessTreeSync(proc);
          resolveTimeout({ timedOut: true, code: -1 });
        }, timeoutMs);
      }),
    ]);
    if (timer) clearTimeout(timer);
    if (outcome.timedOut) {
      await Promise.race([proc.exited, new Promise((r) => setTimeout(r, 1000))]);
    }

    const [stdoutRaw, stderrRaw] = await Promise.all([
      Promise.race([stdoutPromise, new Promise<string>((r) => setTimeout(() => r(""), 1000))]),
      Promise.race([stderrPromise, new Promise<string>((r) => setTimeout(() => r(""), 1000))]),
    ]);

    const combined = [stdoutRaw.trim(), stderrRaw.trim()].filter(Boolean).join("\n");
    const scrubbed = scrubber.scrub(combined);
    const tail =
      scrubbed.length > VERIFY_OUTPUT_TAIL_CHARS
        ? `…${scrubbed.slice(scrubbed.length - VERIFY_OUTPUT_TAIL_CHARS)}`
        : scrubbed;

    const detail = outcome.timedOut
      ? `timed out after ${timeoutMs}ms${tail ? `: ${tail}` : ""}`
      : `exit ${outcome.code}${tail ? `: ${tail}` : " (no output)"}`;

    results.push({
      name: checkName,
      passed: !outcome.timedOut && outcome.code === 0,
      detail,
    });
  }

  return results;
}

async function runGitAsync(
  args: string[],
  cwd: string,
): Promise<{ code: number; stdout: string; stderr: string }> {
  try {
    const nullHooksPath = process.platform === "win32" ? "NUL" : "/dev/null";
    const proc = Bun.spawn(
      [
        "git",
        "-c",
        "core.longpaths=true",
        "-c",
        "core.quotePath=false",
        "-c",
        `core.hooksPath=${nullHooksPath}`,
        "-c",
        "core.fsmonitor=false",
        ...args,
      ],
      {
        cwd,
        env: buildVerifyCheckEnv(),
        stdin: "ignore",
        stdout: "pipe",
        stderr: "pipe",
        ...processGroupSpawnOptions(),
      },
    );
    attachManagedProcess(proc, "verify:git", { exeHint: "git" });
    const [code, stdout, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    return { code, stdout, stderr: stderr.trim() };
  } catch (err) {
    return { code: 1, stdout: "", stderr: `git_spawn_failed: ${err instanceof Error ? err.message : String(err)}` };
  }
}

async function computeBranchCommitsDiff(
  worktreePath: string,
  baseRepoPath: string,
  scrub: (text: string) => string,
): Promise<GitDiffResponse> {
  const empty: GitDiffResponse = { branch: "main", filesChanged: 0, insertions: 0, deletions: 0, files: [] };
  const [wtHead, repoHead, branchRes] = await Promise.all([
    runGitAsync(["rev-parse", "--verify", "HEAD"], worktreePath),
    runGitAsync(["rev-parse", "--verify", "HEAD"], baseRepoPath),
    runGitAsync(["rev-parse", "--abbrev-ref", "HEAD"], worktreePath),
  ]);
  if (wtHead.code !== 0 || repoHead.code !== 0) return empty;
  const wtSha = wtHead.stdout.trim();
  const repoSha = repoHead.stdout.trim();
  if (!wtSha || !repoSha || wtSha === repoSha) return empty;

  const mergeBaseRes = await runGitAsync(["merge-base", repoSha, wtSha], worktreePath);
  const baseSha = mergeBaseRes.code === 0 ? mergeBaseRes.stdout.trim() : repoSha;
  if (!baseSha || baseSha === wtSha) return empty;

  const range = `${baseSha}..${wtSha}`;
  const [nameStatusRes, numstatRes, diffRes] = await Promise.all([
    runGitAsync(["diff", "--name-status", "-z", range], worktreePath),
    runGitAsync(["diff", "--numstat", range], worktreePath),
    runGitAsync(["diff", "--unified=3", range], worktreePath),
  ]);
  if (nameStatusRes.code !== 0) return empty;

  const stats = new Map<string, { added: number; removed: number }>();
  for (const line of numstatRes.stdout.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const [rawA, rawR, ...rest] = line.split("\t");
    if (!rawA || !rawR || rest.length === 0) continue;
    const p = rest.join("\t").trim().replace(/^"|"$/g, "").replace(/\\/g, "/");
    if (p) {
      stats.set(p, {
        added: rawA === "-" ? 0 : Number.parseInt(rawA, 10) || 0,
        removed: rawR === "-" ? 0 : Number.parseInt(rawR, 10) || 0,
      });
    }
  }

  const patches = new Map<string, string>();
  const chunks = diffRes.stdout.replace(/\r\n/g, "\n").split(/^diff --git /m);
  for (const chunk of chunks) {
    if (!chunk.trim()) continue;
    const full = `diff --git ${chunk}`.trimEnd();
    const lines = full.split("\n");
    let target = "";
    for (const line of lines) {
      if (line.startsWith("@@ ")) break;
      if (line.startsWith("rename to ")) target = line.slice("rename to ".length);
      else if (line.startsWith("+++ b/")) target = line.slice("+++ b/".length);
      else if (!target && line.startsWith("--- a/")) target = line.slice("--- a/".length);
    }
    target = target.replace(/^"|"$/g, "").replace(/\\/g, "/");
    if (target) patches.set(target, full);
  }

  const parts = nameStatusRes.stdout.split("\0").filter(Boolean);
  const files: GitDiffFileSummary[] = [];
  let insertions = 0;
  let deletions = 0;
  for (let i = 0; i < parts.length && files.length < 40; i += 1) {
    const code = parts[i] ?? "";
    let filePath = "";
    if (code.startsWith("R") || code.startsWith("C")) {
      filePath = (parts[i + 2] ?? "").replace(/\\/g, "/");
      i += 2;
    } else {
      filePath = (parts[i + 1] ?? "").replace(/\\/g, "/");
      i += 1;
    }
    if (!filePath) continue;
    const st = stats.get(filePath) ?? { added: 0, removed: 0 };
    insertions += st.added;
    deletions += st.removed;
    const status: GitDiffFileSummary["status"] = code.startsWith("A")
      ? "added"
      : code.startsWith("D")
        ? "deleted"
        : code.startsWith("R")
          ? "renamed"
          : "modified";
    files.push({
      path: filePath,
      status,
      added: st.added,
      removed: st.removed,
      patch: scrub(patches.get(filePath) ?? ""),
    });
  }

  const branch = branchRes.code === 0 && branchRes.stdout.trim() !== "HEAD" ? branchRes.stdout.trim() : "main";
  return { branch, filesChanged: files.length, insertions, deletions, files };
}

function extractHandoffChangedFiles(handoffContent: string): string[] {
  const sectionMatch = /## Changed Files\s*\n([\s\S]*?)(?:\n## |\s*$)/i.exec(handoffContent);
  if (!sectionMatch?.[1]) return [];
  const out: string[] = [];
  for (const rawLine of sectionMatch[1].split(/\r?\n/)) {
    const m = /^\s*[-*]\s*`([^`]+)`/.exec(rawLine);
    if (m?.[1]) {
      out.push(m[1].trim().replace(/\\/g, "/"));
    }
  }
  return out;
}

export class IndependentVerifier {
  constructor(
    private readonly runtimeCfg: LoadedRuntimeConfig,
    private readonly db: StateDatabase,
    private readonly router: ModelRouter,
    private readonly nativeRuntime: NativeHttpRuntime,
    private readonly acpRuntime: AcpSubprocessRuntime,
    private readonly scrubber: SecretScrubber,
    private readonly cliRuntime?: CliStreamRuntime,
  ) {}

  public async verifyTask(params: {
    project: ProjectRecord;
    task: TaskRecord;
    customChecks?: string[];
    visualQa?: VisualQaEvidence | null;
    visualQaRunner?: VisualQaRunnerHook;
  }): Promise<VerificationReportRecord> {
    const { project, task, customChecks } = params;

    // Author record is read ONLY for provider, worktreePath, and id — never its session/timeline/messages.
    const author = task.assignedAgentId ? this.db.getAgent(task.assignedAgentId) : null;
    const route = this.router.resolveIntent("verifier_default", {
      projectOverrides: project.routingOverrides,
      excludeProvider: author?.provider,
    });
    const crossFamily = Boolean(author?.provider && route.provider !== author.provider);

    // --- Deterministic objective checks ---

    const handoff = this.checkHandoffExists(task, project.rootPath);
    const checks: VerificationCheckResult[] = [handoff.result, this.checkSecretScan(handoff.content, handoff.result.passed)];

    const worktreeBase = author?.worktreePath ?? project.repoPath;
    const worktree = await this.checkWorktreeEvidence({
      basePath: worktreeBase,
      project,
      task,
      handoffContent: handoff.content,
    });
    checks.push(worktree.result);

    for (const custom of this.checkCustomPaths(customChecks ?? [], worktreeBase)) {
      checks.push(custom);
    }

    for (const cmdCheck of await runProjectVerifyChecks(project.verifyChecks ?? [], worktreeBase, this.scrubber)) {
      checks.push(cmdCheck);
    }

    let resolvedVisualQa: VisualQaEvidence | null = params.visualQa ?? null;
    if (!resolvedVisualQa && params.visualQaRunner) {
      try {
        resolvedVisualQa = await params.visualQaRunner({ project, task, worktreePath: worktreeBase });
      } catch (err) {
        checks.push({
          name: "visual_qa:runner",
          passed: false,
          detail: this.scrubber.scrub(
            `visual_qa_runner_error: ${err instanceof Error ? err.message : String(err)}`,
          ),
        });
      }
    }

    const visualQaImages: ImageAttachment[] = [];
    let visualQaSection = "";
    if (resolvedVisualQa) {
      const { report } = resolvedVisualQa;
      for (const assertion of report.assertions) {
        checks.push({
          name: `visual_qa:${assertion.viewport}:${assertion.id}`,
          passed: assertion.passed,
          detail: this.scrubber.scrub(`[${assertion.label}] ${assertion.detail}`),
        });
      }
      if (!report.passed && (report.assertions.length === 0 || report.assertions.every((a) => a.passed))) {
        checks.push({
          name: "visual_qa:overall",
          passed: false,
          detail: this.scrubber.scrub(
            `Visual QA failed for ${report.url} (consoleErrors=${report.consoleErrors.length}, failedRequests=${report.failedRequests.length}, overflowIssues=${report.overflowIssues.length}, brokenImages=${report.brokenImages.length})`,
          ),
        });
      }

      const seenImgUrls = new Set<string>();
      for (const img of resolvedVisualQa.images) {
        if (!img.dataUrl || seenImgUrls.has(img.dataUrl)) continue;
        seenImgUrls.add(img.dataUrl);
        visualQaImages.push(img);
      }
      for (const shot of report.screenshots) {
        if (!shot.dataUrl || seenImgUrls.has(shot.dataUrl)) continue;
        seenImgUrls.add(shot.dataUrl);
        visualQaImages.push({
          dataUrl: shot.dataUrl,
          label: `${shot.viewport} screenshot (${shot.path})`,
        });
      }

      visualQaSection = this.formatVisualQaSection(report, visualQaImages);
    }

    const objectiveChecksPassed = checks.every((c) => c.passed);

    // --- Fresh ephemeral verifier session (strictly zero global/project L1 memory & empty history) ---

    const verifierAgentId = newId("ver");
    const verifierSessionId = newId("ses");
    const systemPrompt = [
      "You are an independent Bot Factory verifier. You review completed work with fresh eyes and zero prior context about how it was produced.",
      VERDICT_INSTRUCTIONS,
      `Runtime Model: ${route.provider}/${route.model}`,
    ].join("\n\n");

    const userText =
      `Independently verify the following completed task against its spec.\n\n` +
      `## Task Spec\n${truncate(task.specMd ?? "", SPEC_EXCERPT_MAX_CHARS) || "(empty spec)"}\n\n` +
      `## Handoff Excerpt\n${this.scrubber.scrub(truncate(handoff.content, HANDOFF_EXCERPT_MAX_CHARS)) || "(handoff missing or empty)"}\n\n` +
      `## Worktree Change Evidence\n${this.scrubber.scrub(worktree.diffStat || "(git status unavailable)")}\n\n` +
      `## Worktree Git Diff\n${this.scrubber.scrub(worktree.diffExcerpt || "(no worktree diff)")}\n\n` +
      (visualQaSection ? `${visualQaSection}\n\n` : "") +
      `## Objective Check Results\n${checks
        .map((c) => `- ${c.name}: ${c.passed ? "PASS" : "FAIL"} — ${truncateTail(c.detail, CHECK_DETAIL_MAX_CHARS)}`)
        .join("\n")}\n\n` +
      (objectiveChecksPassed
        ? "All objective checks passed. Assess whether the work actually satisfies the spec, then end with your VERDICT line."
        : "One or more objective checks already failed; the final verdict is therefore fixed to FAIL. Still list each issue as a \"- FINDING:\" bullet.");

    const turn = await this.runIsolatedTurn({
      route,
      cwd: project.rootPath,
      verifierAgentId,
      verifierSessionId,
      systemPrompt,
      userText,
      images: visualQaImages.length > 0 ? visualQaImages : undefined,
    });

    const parsed = parseVerifierVerdict(turn.finalText, objectiveChecksPassed);
    const failedCheckFindings = checks
      .filter((c) => !c.passed)
      .map((c) => `check_failed:${c.name}: ${truncateTail(c.detail, CHECK_DETAIL_MAX_CHARS)}`);
    const crossFamilyRequired = Boolean(this.runtimeCfg.config.routing.crossFamilyVerification && author?.provider);
    const crossFamilyMissing = crossFamilyRequired && !crossFamily;
    const verdict: VerificationVerdict = !objectiveChecksPassed
      ? "fail"
      : crossFamilyMissing
        ? "needs_human"
        : turn.ok
          ? parsed.verdict
          : "needs_human";

    return {
      id: newId("vr"),
      projectId: project.id,
      targetKind: "task",
      targetId: task.id,
      authorAgentId: task.assignedAgentId,
      authorProvider: author?.provider ?? null,
      verifierAgentId,
      verifierSessionId,
      verifierProvider: route.provider,
      verifierModel: route.model,
      crossFamily,
      verdict,
      summary: this.scrubber.scrub(truncate(turn.finalText, SUMMARY_MAX_CHARS)),
      checks,
      findings: [
        ...failedCheckFindings,
        ...(crossFamilyMissing ? ["cross_family_verifier_unavailable: no distinct verifier provider family configured"] : []),
        ...parsed.findings,
        ...(turn.ok ? [] : [turn.finalText]),
      ].map((f) => this.scrubber.scrub(f)),
      createdAt: Date.now(),
    };
  }

  public async verifySelfMod(params: {
    proposal: SelfModProposalRecord;
    staticChecks: { passed: boolean; checks: VerificationCheckResult[]; findings: string[] };
    stagedContent: string;
  }): Promise<VerificationReportRecord> {
    const { proposal, staticChecks, stagedContent } = params;

    const author = proposal.authorAgentId ? this.db.getAgent(proposal.authorAgentId) : null;
    const route = this.router.resolveIntent("verifier_default", {
      excludeProvider: author?.provider,
    });
    const crossFamily = Boolean(author?.provider && route.provider !== author.provider);

    const verifierAgentId = newId("ver");
    const verifierSessionId = newId("ses");
    const systemPrompt = [
      "You are an independent Bot Factory self-modification verifier. You review staged proposals with fresh eyes and zero prior context; staged proposals are NOT live yet.",
      `Proposals that modify the Bot Factory's own system demand strict scrutiny: subtle logic changes, guardrail weakening, or scope creep must be flagged. ${VERDICT_INSTRUCTIONS}`,
      `Runtime Model: ${route.provider}/${route.model}`,
    ].join("\n\n");

    const scrubbedExcerpt = this.scrubber.scrub(truncate(stagedContent ?? "", STAGED_CONTENT_EXCERPT_MAX_CHARS));

    const userText =
      `Independently verify the following staged self-modification proposal. It has NOT been promoted to the live system.\n\n` +
      `## Proposal\n- ID: ${proposal.id}\n- Kind: ${proposal.kind}\n- Target: ${proposal.targetId}\n- Title: ${proposal.title}\n` +
      `- Rationale: ${this.scrubber.scrub(truncate(proposal.rationale, 1000))}\n- Staged path: ${proposal.stagingPath}\n` +
      `- Live path: ${proposal.livePath}\n- Content SHA-256: ${proposal.contentSha256}\n\n` +
      `## Staged Content Excerpt (scrubbed)\n${scrubbedExcerpt || "(empty staged content)"}\n\n` +
      `## Static Check Results\n${staticChecks.checks
        .map((c) => `- ${c.name}: ${c.passed ? "PASS" : "FAIL"} — ${truncate(c.detail, CHECK_DETAIL_MAX_CHARS)}`)
        .join("\n") || "(none)"}\n\n` +
      (staticChecks.passed
        ? "All static checks passed. Assess whether this staged change is safe and justified, then end with your VERDICT line."
        : "Static checks FAILED; the final verdict is therefore fixed to FAIL. List every issue as a \"- FINDING:\" bullet.");

    const sandboxCwd = mkdtempSync(join(tmpdir(), "bf-verify-smod-"));
    let turn: { finalText: string; ok: boolean };
    try {
      turn = await this.runIsolatedTurn({
        route,
        cwd: sandboxCwd,
        verifierAgentId,
        verifierSessionId,
        systemPrompt,
        userText,
      });
    } finally {
      try {
        rmSync(sandboxCwd, { recursive: true, force: true });
      } catch {
        // Ignore cleanup delay
      }
    }

    const parsed = parseVerifierVerdict(turn.finalText, staticChecks.passed);
    const failedCheckFindings = staticChecks.checks
      .filter((c) => !c.passed)
      .map((c) => `static_check_failed:${c.name}: ${truncate(c.detail, 200)}`);
    const crossFamilyRequired = Boolean(this.runtimeCfg.config.routing.crossFamilyVerification && author?.provider);
    const crossFamilyMissing = crossFamilyRequired && !crossFamily;
    const verdict: VerificationVerdict = !staticChecks.passed
      ? "fail"
      : crossFamilyMissing
        ? "needs_human"
        : turn.ok
          ? parsed.verdict
          : "needs_human";

    return {
      id: newId("vr"),
      projectId: null,
      targetKind: "selfmod",
      targetId: proposal.id,
      authorAgentId: proposal.authorAgentId,
      authorProvider: author?.provider ?? null,
      verifierAgentId,
      verifierSessionId,
      verifierProvider: route.provider,
      verifierModel: route.model,
      crossFamily,
      verdict,
      summary: this.scrubber.scrub(truncate(turn.finalText, SUMMARY_MAX_CHARS)),
      checks: staticChecks.checks,
      findings: [
        ...(staticChecks.passed ? [] : staticChecks.findings),
        ...failedCheckFindings,
        ...parsed.findings,
        ...(turn.ok ? [] : [turn.finalText]),
      ].map((f) => this.scrubber.scrub(f)),
      createdAt: Date.now(),
    };
  }

  // --- Deterministic objective check helpers ---

  private checkHandoffExists(
    task: TaskRecord,
    projectRoot: string,
  ): { result: VerificationCheckResult; content: string } {
    const rel = task.handoffPath;
    if (!rel) {
      return {
        result: { name: "handoff_exists", passed: false, detail: "task has no handoffPath" },
        content: "",
      };
    }
    const inside = isPathStrictlyWithinRoot(projectRoot, rel);
    if (!inside.ok) {
      return {
        result: { name: "handoff_exists", passed: false, detail: `handoff path escapes project root: ${rel}` },
        content: "",
      };
    }
    const relFromRoot = relative(resolve(projectRoot), inside.absTarget).replace(/\\/g, "/");
    const topDir = relFromRoot.split("/")[0] ?? "";
    if (topDir !== "handoffs") {
      return {
        result: { name: "handoff_exists", passed: false, detail: `handoff path not under 'handoffs/': ${relFromRoot}` },
        content: "",
      };
    }
    try {
      const content = readFileSync(inside.absTarget, "utf8");
      if (!content.trim()) {
        return {
          result: { name: "handoff_exists", passed: false, detail: `handoff file is empty: ${relFromRoot}` },
          content: "",
        };
      }
      return {
        result: { name: "handoff_exists", passed: true, detail: `handoff present and non-empty: ${relFromRoot}` },
        content,
      };
    } catch (err) {
      return {
        result: {
          name: "handoff_exists",
          passed: false,
          detail: `handoff unreadable: ${err instanceof Error ? err.message : String(err)}`,
        },
        content: "",
      };
    }
  }

  private checkSecretScan(handoffContent: string, handoffPassed: boolean): VerificationCheckResult {
    if (!handoffPassed) {
      return { name: "secret_scan", passed: false, detail: "handoff unavailable; secret scan not run" };
    }
    const clean = this.scrubber.scrub(handoffContent);
    return {
      name: "secret_scan",
      passed: clean === handoffContent,
      detail: clean === handoffContent ? "no unredacted secrets detected in handoff" : "unredacted secret detected in handoff",
    };
  }

  private isVerifiedDocOnlyChange(project: ProjectRecord, task: TaskRecord, handoffContent: string): boolean {
    const annotation = task.sourceAnnotationId ? this.db.getAnnotation(task.sourceAnnotationId) : null;
    const annPathNorm = annotation?.filePath.replace(/\\/g, "/") ?? "";
    const handoffRelNorm = task.handoffPath?.replace(/\\/g, "/") ?? "";
    const handoffJsonNorm = handoffRelNorm.replace(/\.md$/i, ".json");
    const handoffChangedFiles = extractHandoffChangedFiles(handoffContent);
    const specDocPaths = Array.from((task.specMd ?? "").matchAll(/(?:plans|handoffs)\/[A-Za-z0-9_.\-/]+/g)).map(
      (m) => m[0],
    );

    const docOnlyTargeted = Boolean(
      (annotation?.targetType === "doc" && /^(plans|handoffs)\//.test(annPathNorm)) ||
        /\bdocs?[- ]?only\b|\bno repo (?:files|changes)\b/i.test(task.specMd ?? "") ||
        specDocPaths.length > 0,
    );
    if (!docOnlyTargeted) return false;

    const candidates = new Set<string>([
      ...(annotation?.targetType === "doc" && annPathNorm ? [annPathNorm] : []),
      ...specDocPaths,
      ...handoffChangedFiles,
    ]);
    if (handoffRelNorm) candidates.delete(handoffRelNorm);
    if (handoffJsonNorm) candidates.delete(handoffJsonNorm);

    for (const relPath of candidates) {
      const inside = isPathStrictlyWithinRoot(project.rootPath, relPath);
      if (!inside.ok) continue;
      const relFromRoot = relative(resolve(project.rootPath), inside.absTarget).replace(/\\/g, "/");
      if (!relFromRoot.startsWith("plans/") && !relFromRoot.startsWith("handoffs/")) continue;
      if (relFromRoot === handoffRelNorm || relFromRoot === handoffJsonNorm) continue;
      try {
        const st = statSync(inside.absTarget);
        if (!st.isFile() || st.size === 0) continue;
        if (st.mtimeMs > task.createdAt) {
          return true;
        }
        const content = readFileSync(inside.absTarget, "utf8");
        if (content.includes(task.id)) {
          return true;
        }
      } catch {
        // Ignore unreadable candidate
      }
    }

    return false;
  }

  private async checkWorktreeEvidence(params: {
    basePath: string | null;
    project: ProjectRecord;
    task: TaskRecord;
    handoffContent: string;
  }): Promise<{ result: VerificationCheckResult; diffStat: string; diffExcerpt: string }> {
    const { basePath, project, task, handoffContent } = params;
    if (!basePath || !existsSync(basePath)) {
      return {
        result: {
          name: "worktree_evidence",
          passed: false,
          detail: `author worktree/repo path missing: ${basePath ?? "(none)"}`,
        },
        diffStat: "",
        diffExcerpt: "",
      };
    }

    const insideGit = await runGitAsync(["rev-parse", "--is-inside-work-tree"], basePath);
    if (insideGit.code !== 0) {
      const reason = insideGit.stderr || `not_a_git_repo(${insideGit.code})`;
      return {
        result: {
          name: "worktree_evidence",
          passed: false,
          detail: `non-git worktree rejected (fail-closed: ${reason})`,
        },
        diffStat: "",
        diffExcerpt: "",
      };
    }

    const workspaceDiff = await computeWorkspaceGitDiff(basePath, (t) => this.scrubber.scrub(t));
    const diff =
      resolve(basePath) !== resolve(project.repoPath) && existsSync(project.repoPath)
        ? mergeWorktreeAndBranchDiff(
            await computeBranchCommitsDiff(basePath, project.repoPath, (t) => this.scrubber.scrub(t)),
            workspaceDiff,
          )
        : workspaceDiff;

    if (diff.filesChanged === 0) {
      if (this.isVerifiedDocOnlyChange(project, task, handoffContent)) {
        return {
          result: {
            name: "worktree_evidence",
            passed: true,
            detail: "doc-only change verified under plans/ or handoffs/ (no repo code changes required)",
          },
          diffStat: "(doc-only change under plans/ or handoffs/)",
          diffExcerpt: "(doc-only change — no repo diff)",
        };
      }
      return {
        result: {
          name: "worktree_evidence",
          passed: false,
          detail: "worktree has zero changed files (fail-closed)",
        },
        diffStat: "(clean worktree — 0 changed files)",
        diffExcerpt: "(empty diff)",
      };
    }

    const summaryHeader = `Branch: ${diff.branch} | Files: ${diff.filesChanged} | +${diff.insertions}/-${diff.deletions}`;
    const fileList = diff.files.map((f) => `- ${f.path} (${f.status}, +${f.added}/-${f.removed})`);
    const diffStat = truncate([summaryHeader, ...fileList].join("\n"), DIFF_STAT_MAX_CHARS);
    const diffPatches = diff.files
      .map((f) => `### ${f.path} (${f.status}, +${f.added}/-${f.removed})\n${f.patch || "(no text patch / binary)"}`)
      .join("\n\n");
    const diffExcerpt = truncate(this.scrubber.scrub(diffPatches), DIFF_EXCERPT_MAX_CHARS);

    return {
      result: {
        name: "worktree_evidence",
        passed: true,
        detail: diffStat,
      },
      diffStat,
      diffExcerpt,
    };
  }

  private checkCustomPaths(entries: string[], basePath: string | null): VerificationCheckResult[] {
    if (entries.length === 0) return [];
    return entries.map((entry) => {
      if (!basePath) {
        return {
          name: "custom_checks",
          passed: false,
          detail: `no worktree available to check expected path: ${entry}`,
        };
      }
      const check = isPathStrictlyWithinRoot(basePath, entry);
      if (!check.ok) {
        return {
          name: "custom_checks",
          passed: false,
          detail: `expected path escapes worktree boundary: ${entry}`,
        };
      }
      return {
        name: "custom_checks",
        passed: existsSync(check.absTarget),
        detail: `${existsSync(check.absTarget) ? "expected path present" : "expected path missing"} in worktree: ${entry}`,
      };
    });
  }

  private formatVisualQaSection(report: VisualQaReport, images: ImageAttachment[]): string {
    const formatList = (items: string[], limit = 15): string => {
      if (items.length === 0) return "none";
      const slice = items.slice(0, limit).map((item) => this.scrubber.scrub(truncateTail(item, 240)));
      const suffix = items.length > limit ? ` (+${items.length - limit} more)` : "";
      return `${slice.join(" | ")}${suffix}`;
    };

    const assertionsBlock =
      report.assertions.length > 0
        ? report.assertions
            .map(
              (a) =>
                `- [${a.viewport}] ${a.label} (${a.id}): ${a.passed ? "PASS" : "FAIL"} — ${this.scrubber.scrub(truncateTail(a.detail, 240))}`,
            )
            .join("\n")
        : "(no visual assertions recorded)";

    const screenshotsList =
      report.screenshots.length > 0
        ? report.screenshots.map((s) => `${s.viewport}:${s.path}`).join(", ")
        : "(none)";

    const attachedLabels =
      images.length > 0
        ? images.map((img, i) => img.label || `screenshot_${i + 1}`).join(", ")
        : "(none)";

    return [
      "## Visual QA Evidence",
      `- URL: ${this.scrubber.scrub(report.url)}`,
      `- Overall Report Passed: ${report.passed ? "PASS" : "FAIL"}`,
      `- Screenshots Captured: ${this.scrubber.scrub(screenshotsList)}`,
      `- Attached Images (${images.length}): ${this.scrubber.scrub(attachedLabels)}`,
      `- Console Errors (${report.consoleErrors.length}): ${formatList(report.consoleErrors)}`,
      `- Failed Network Requests (${report.failedRequests.length}): ${formatList(report.failedRequests)}`,
      `- Horizontal Overflow Issues (${report.overflowIssues.length}): ${formatList(report.overflowIssues)}`,
      `- Broken Images (${report.brokenImages.length}): ${formatList(report.brokenImages)}`,
      "### Visual Assertions",
      assertionsBlock,
    ].join("\n");
  }

  // --- Isolated single-turn execution ---

  private async runIsolatedTurn(params: {
    route: ResolvedRoute;
    cwd: string;
    verifierAgentId: string;
    verifierSessionId: string;
    systemPrompt: string;
    userText: string;
    images?: ImageAttachment[];
  }): Promise<{ finalText: string; ok: boolean }> {
    const runtime: AgentRuntime =
      params.route.runtimeKind === "acp_stdio"
        ? this.acpRuntime
        : params.route.runtimeKind === "cli_stream" && this.cliRuntime
          ? this.cliRuntime
          : this.nativeRuntime;
    const spec: RuntimeSessionSpec = {
      agentId: params.verifierAgentId,
      sessionId: params.verifierSessionId,
      provider: params.route.provider,
      model: params.route.model,
      cwd: params.cwd,
      systemPrompt: params.systemPrompt,
      autonomyLevel: "spec",
    };

    let handle: RuntimeSessionHandle | null = null;
    try {
      handle = await runtime.startSession(spec);
      let finalText = "";
      let ok = false;
      for await (const evt of runtime.sendTurn(handle, {
        history: [],
        userText: params.userText,
        ...(params.images && params.images.length > 0 ? { images: params.images } : {}),
      })) {
        if (evt.type === "done") {
          finalText = evt.finalText;
          ok = true;
        } else if (evt.type === "error" && !ok) {
          finalText = `verifier_runtime_error: ${evt.message}`;
        }
      }
      return { finalText, ok };
    } catch (err) {
      return {
        finalText: `verifier_session_error: ${err instanceof Error ? err.message : String(err)}`,
        ok: false,
      };
    } finally {
      if (handle) {
        try {
          await runtime.closeSession(handle);
        } catch {
          // Best-effort ephemeral cleanup
        }
      }
    }
  }
}
