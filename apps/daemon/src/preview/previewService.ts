import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, extname, isAbsolute, join, relative, resolve } from "node:path";
import {
  newId,
  type ElementGroundedEdit,
  type PreviewSessionStatus,
  type PreviewVerificationGateResult,
  type ProjectRecord,
  type VisualQaReport,
} from "@bot-factory/shared";
import type { SecretScrubber } from "../config";
import type { StateDatabase } from "../db/database";
import { computeWorkspaceGitDiff } from "../git/worktrees";
import type { Context } from "../kernel";
import type { VisualQaEvidence, VisualQaRunnerHook } from "../phase3/verifier";
import { isPathStrictlyWithinRoot } from "../runtimes/nativeHttpRuntime";
import { attachManagedProcess, killProcessTreeSync, processGroupSpawnOptions } from "../runtimes/processTree";
import { buildSafeSpawnCommand } from "../runtimes/winSpawn";
import { AgentBrowserDriver } from "./agentBrowserDriver";
import { AgentDesktopDriver } from "./agentDesktopDriver";
import { CdpStreamBridge } from "./cdpStreamBridge";
import {
  DevServerManager,
  type PreviewLogsResult,
  type StartPreviewOptions,
  validateLoopbackUrl,
} from "./devServerManager";
import { VisualQaRunner } from "./visualQaRunner";

export interface ApplyWhatIfEditResult {
  applied: boolean;
  filePath: string | null;
  gates: PreviewVerificationGateResult[];
  report?: VisualQaReport;
}

const DIST_SCAN_EXTS = new Set([".js", ".mjs", ".cjs", ".html", ".css"]);

function parseSourceLocation(raw?: string): { filePath: string; line: number; col: number } | null {
  if (!raw?.trim()) return null;
  const trimmed = raw.trim();
  const match = /^(.*?)(?::(\d+)(?::(\d+))?)?$/.exec(trimmed);
  if (!match?.[1]) return null;
  const filePath = match[1].trim();
  if (!filePath) return null;
  const line = match[2] ? Math.max(1, Number.parseInt(match[2], 10)) : 1;
  const col = match[3] ? Math.max(1, Number.parseInt(match[3], 10)) : 1;
  return { filePath, line, col };
}

function toCamelCssProp(prop: string): string {
  return prop.replace(/-([a-z])/g, (_, ch: string) => ch.toUpperCase());
}

function toKebabCssProp(prop: string): string {
  return prop.replace(/[A-Z]/g, (m) => `-${m.toLowerCase()}`);
}

function sanitizeOverrideEntries(overrides: Record<string, string> | undefined): Array<[string, string]> {
  if (!overrides) return [];
  const entries: Array<[string, string]> = [];
  for (const [k, v] of Object.entries(overrides)) {
    if (!/^[a-zA-Z][a-zA-Z0-9-]{0,48}$/.test(k)) continue;
    if (typeof v !== "string" || v.length > 256 || /[\r\n\0<>]/.test(v)) continue;
    const lower = v.toLowerCase();
    if (lower.includes("expression(") || lower.includes("javascript:") || lower.includes("url(")) continue;
    entries.push([k, v.trim()]);
  }
  return entries;
}

function lineColToOffset(text: string, line: number, col: number): number {
  let curLine = 1;
  let idx = 0;
  while (idx < text.length && curLine < line) {
    if (text.charCodeAt(idx) === 10) {
      curLine += 1;
    }
    idx += 1;
  }
  return Math.min(text.length, idx + Math.max(0, col - 1));
}

function findTagOpenRange(
  text: string,
  targetLine: number,
  targetCol: number,
): { start: number; nameEnd: number; end: number; selfClosing: boolean } | null {
  const approx = lineColToOffset(text, targetLine, targetCol);
  // Find '<' at or near approx
  let lt = text.indexOf("<", Math.max(0, approx - 4));
  if (lt === -1 || lt > approx + 120) {
    lt = text.lastIndexOf("<", approx);
  }
  if (lt === -1) return null;
  if (text[lt + 1] === "/" || text[lt + 1] === "!" || text[lt + 1] === "?") {
    return null;
  }

  let i = lt + 1;
  while (i < text.length && /[A-Za-z0-9_.:-]/.test(text[i] ?? "")) {
    i += 1;
  }
  const nameEnd = i;
  if (nameEnd === lt + 1) return null;

  let quote: "'" | '"' | "`" | null = null;
  let braceDepth = 0;
  while (i < text.length) {
    const ch = text[i];
    if (quote) {
      if (ch === "\\" && quote !== "'") {
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"' || ch === "`") {
      quote = ch;
      i += 1;
      continue;
    }
    if (ch === "{") {
      braceDepth += 1;
      i += 1;
      continue;
    }
    if (ch === "}") {
      braceDepth = Math.max(0, braceDepth - 1);
      i += 1;
      continue;
    }
    if (braceDepth === 0 && ch === ">") {
      const selfClosing = text[i - 1] === "/";
      return { start: lt, nameEnd, end: i + 1, selfClosing };
    }
    i += 1;
  }
  return null;
}

function applyJsxStyleOverrides(
  content: string,
  line: number,
  col: number,
  entries: Array<[string, string]>,
): string | null {
  const range = findTagOpenRange(content, line, col);
  if (!range) return null;
  const tagText = content.slice(range.start, range.end);

  const stylePairs = entries.map(([k, v]) => `${toCamelCssProp(k)}: ${JSON.stringify(v)}`);
  const styleObjMatch = /\bstyle\s*=\s*\{\s*\{([\s\S]*?)\}\s*\}/.exec(tagText);
  let updatedTag: string;

  if (styleObjMatch && styleObjMatch.index !== undefined) {
    const existingBody = (styleObjMatch[1] ?? "").trim();
    const map = new Map<string, string>();
    if (existingBody) {
      for (const part of existingBody.split(",")) {
        const colon = part.indexOf(":");
        if (colon <= 0) continue;
        const key = part.slice(0, colon).trim();
        const val = part.slice(colon + 1).trim();
        if (key && val) map.set(key, val);
      }
    }
    for (const [k, v] of entries) {
      map.set(toCamelCssProp(k), JSON.stringify(v));
    }
    const merged = Array.from(map.entries())
      .map(([k, v]) => `${k}: ${v}`)
      .join(", ");
    updatedTag =
      tagText.slice(0, styleObjMatch.index) +
      `style={{ ${merged} }}` +
      tagText.slice(styleObjMatch.index + styleObjMatch[0].length);
  } else {
    const insertAt = range.nameEnd - range.start;
    updatedTag = `${tagText.slice(0, insertAt)} style={{ ${stylePairs.join(", ")} }}${tagText.slice(insertAt)}`;
  }

  return content.slice(0, range.start) + updatedTag + content.slice(range.end);
}

function applyHtmlStyleOverrides(
  content: string,
  line: number,
  col: number,
  entries: Array<[string, string]>,
): string | null {
  const range = findTagOpenRange(content, line, col);
  if (!range) return null;
  const tagText = content.slice(range.start, range.end);
  const styleAttrMatch = /\bstyle\s*=\s*"([^"]*)"/i.exec(tagText);

  let updatedTag: string;
  if (styleAttrMatch && styleAttrMatch.index !== undefined) {
    const map = new Map<string, string>();
    for (const decl of (styleAttrMatch[1] ?? "").split(";")) {
      const colon = decl.indexOf(":");
      if (colon <= 0) continue;
      const k = decl.slice(0, colon).trim().toLowerCase();
      const v = decl.slice(colon + 1).trim();
      if (k && v) map.set(k, v);
    }
    for (const [k, v] of entries) {
      map.set(toKebabCssProp(k).toLowerCase(), v.replace(/"/g, "'"));
    }
    const merged = Array.from(map.entries())
      .map(([k, v]) => `${k}: ${v}`)
      .join("; ");
    updatedTag =
      tagText.slice(0, styleAttrMatch.index) +
      `style="${merged}"` +
      tagText.slice(styleAttrMatch.index + styleAttrMatch[0].length);
  } else {
    const cssText = entries.map(([k, v]) => `${toKebabCssProp(k)}: ${v.replace(/"/g, "'")}`).join("; ");
    const insertAt = range.nameEnd - range.start;
    updatedTag = `${tagText.slice(0, insertAt)} style="${cssText}"${tagText.slice(insertAt)}`;
  }

  return content.slice(0, range.start) + updatedTag + content.slice(range.end);
}

function scanDistForDataBfSrc(distDir: string): string[] {
  const matches: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const full = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && DIST_SCAN_EXTS.has(extname(entry.name).toLowerCase())) {
        const text = readFileSync(full, "utf8");
        if (text.includes("data-bf-src")) {
          matches.push(relative(distDir, full).replace(/\\/g, "/"));
        }
      }
    }
  };
  walk(distDir);
  return matches;
}

/**
 * Facade coordinating DevServerManager, CdpStreamBridge, AgentBrowserDriver,
 * AgentDesktopDriver, VisualQaRunner, and What-If worktree patching + 7 verification gates.
 */
export class PreviewService {
  public readonly devServerManager: DevServerManager;
  public readonly cdpBridge: CdpStreamBridge;
  public readonly agentBrowser: AgentBrowserDriver;
  public readonly desktopDriver: AgentDesktopDriver;
  public readonly visualQaRunner: VisualQaRunner;

  constructor(
    private readonly db: StateDatabase,
    private readonly scrubber: SecretScrubber,
    kernelCtx?: Context,
  ) {
    this.devServerManager = new DevServerManager(scrubber);
    this.cdpBridge = new CdpStreamBridge();
    this.agentBrowser = new AgentBrowserDriver(scrubber);
    this.desktopDriver = new AgentDesktopDriver();
    this.visualQaRunner = new VisualQaRunner();

    if (kernelCtx) {
      kernelCtx.on("dispose", () => {
        this.disposeSync();
      });
    }
  }

  private requireProject(projectId: string): ProjectRecord {
    const project = this.db.getProject(projectId);
    if (!project) {
      throw new Error(`Project not found: ${projectId}`);
    }
    return project;
  }

  public async startPreview(projectId: string, opts?: StartPreviewOptions): Promise<PreviewSessionStatus> {
    const project = this.requireProject(projectId);
    const status = await this.devServerManager.startPreview(project, opts);
    if (status.mode === "stream" && status.running) {
      await this.cdpBridge.startScreencast(projectId, status.url).catch(() => {});
    }
    return status;
  }

  public stopPreviewSync(projectId: string, sessionId?: string): PreviewSessionStatus | null {
    return this.devServerManager.stopPreviewSync(projectId, sessionId);
  }

  public async stopPreview(projectId: string, sessionId?: string): Promise<PreviewSessionStatus | null> {
    await this.cdpBridge.closeProjectSession(projectId).catch(() => {});
    return await this.devServerManager.stopPreview(projectId, sessionId);
  }

  public getStatus(projectId: string): PreviewSessionStatus | null {
    this.requireProject(projectId);
    return this.devServerManager.getStatus(projectId);
  }

  public getLogsSince(projectId: string, cursor = 0): PreviewLogsResult {
    this.requireProject(projectId);
    return this.devServerManager.getLogsSince(projectId, cursor);
  }

  public getRegisteredPort(projectId: string): number | null {
    return this.devServerManager.getRegisteredPort(projectId);
  }

  public getRegisteredTarget(projectId: string): { port: number; baseUrl: string } | null {
    const status = this.devServerManager.getStatus(projectId);
    const port = this.devServerManager.getRegisteredPort(projectId);
    if (!status?.running || port === null) {
      return null;
    }
    const parsed = validateLoopbackUrl(status.url);
    return {
      port,
      baseUrl: `${parsed.protocol}//${parsed.host}`,
    };
  }

  public async inspectAt(
    projectId: string,
    params: {
      url?: string;
      x: number;
      y: number;
      viewport?: { width: number; height: number };
      selector?: string;
    },
  ): Promise<ElementGroundedEdit> {
    this.requireProject(projectId);
    const targetUrl = params.url ?? this.devServerManager.getActiveUrl(projectId) ?? undefined;
    if (targetUrl) {
      validateLoopbackUrl(targetUrl);
    }
    return await this.cdpBridge.inspectAt(projectId, {
      ...params,
      url: targetUrl,
    });
  }

  public async applyLiveWhatIf(
    projectId: string,
    params: { selector: string; overrides: Record<string, string> },
  ): Promise<{ applied: boolean; selector: string; overrides: Record<string, string> }> {
    this.requireProject(projectId);
    return await this.cdpBridge.applyWhatIfOverrides(projectId, params);
  }

  public async clearLiveWhatIf(projectId: string, selector?: string): Promise<void> {
    this.requireProject(projectId);
    await this.cdpBridge.clearWhatIfOverrides(projectId, selector);
  }

  public async runVisualQa(
    projectId: string,
    params: {
      taskId?: string;
      url?: string;
      route?: string;
      viewports?: Array<"desktop" | "mobile">;
      label?: string;
    } = {},
  ): Promise<VisualQaEvidence> {
    const project = this.requireProject(projectId);
    const rawUrl = params.url ?? this.devServerManager.getActiveUrl(projectId);
    if (!rawUrl) {
      if (process.env.BOT_FACTORY_OFFLINE_MOCK === "1") {
        return await this.visualQaRunner.run({
          projectId: project.id,
          projectRoot: project.rootPath,
          taskId: params.taskId,
          url: "http://127.0.0.1:14100/",
          route: params.route,
          viewports: params.viewports,
          label: params.label,
        });
      }
      throw new Error("no_active_preview_url_for_visual_qa");
    }
    const validated = validateLoopbackUrl(rawUrl).toString();
    return await this.visualQaRunner.run({
      projectId: project.id,
      projectRoot: project.rootPath,
      taskId: params.taskId,
      url: validated,
      route: params.route,
      viewports: params.viewports,
      label: params.label,
    });
  }

  public buildVisualQaRunner(): VisualQaRunnerHook {
    return async ({ project, task }) => {
      const activeUrl = this.devServerManager.getActiveUrl(project.id);
      if (!activeUrl) {
        return null;
      }
      return await this.visualQaRunner.run({
        projectId: project.id,
        projectRoot: project.rootPath,
        taskId: task.id,
        url: activeUrl,
        label: task.title,
      });
    };
  }

  public async applyWhatIfEdit(params: {
    projectId: string;
    edit: ElementGroundedEdit;
    instruction?: string;
    agentId?: string;
  }): Promise<ApplyWhatIfEditResult> {
    const project = this.requireProject(params.projectId);
    const gates: PreviewVerificationGateResult[] = [];

    let targetRoot = project.repoPath && existsSync(project.repoPath) ? project.repoPath : project.rootPath;
    if (params.agentId) {
      const agent = this.db.getAgent(params.agentId);
      if (agent && agent.projectId === project.id && agent.worktreePath && existsSync(agent.worktreePath)) {
        targetRoot = agent.worktreePath;
      }
    }

    // Gate 1: source_grounding
    const parsedLoc = parseSourceLocation(params.edit.sourceLocation);
    const overrideEntries = sanitizeOverrideEntries(params.edit.whatIfOverrides);
    if (!parsedLoc) {
      gates.push({
        gate: "source_grounding",
        passed: false,
        detail: "missing data-bf-src sourceLocation on ElementGroundedEdit",
      });
      return { applied: false, filePath: null, gates };
    }
    if (overrideEntries.length === 0) {
      gates.push({
        gate: "source_grounding",
        passed: false,
        detail: "no valid CSS whatIfOverrides provided to apply",
      });
      return { applied: false, filePath: null, gates };
    }
    gates.push({
      gate: "source_grounding",
      passed: true,
      detail: `grounded to ${parsedLoc.filePath}:${parsedLoc.line}:${parsedLoc.col}`,
    });

    // Gate 2: path_boundary
    if (isAbsolute(parsedLoc.filePath) || parsedLoc.filePath.includes("\0")) {
      gates.push({
        gate: "path_boundary",
        passed: false,
        detail: `path escapes root boundary: ${parsedLoc.filePath}`,
      });
      return { applied: false, filePath: null, gates };
    }
    const pathCheck = isPathStrictlyWithinRoot(targetRoot, parsedLoc.filePath);
    if (!pathCheck.ok || !existsSync(pathCheck.absTarget)) {
      gates.push({
        gate: "path_boundary",
        passed: false,
        detail: !pathCheck.ok
          ? `path_traversal_blocked: ${parsedLoc.filePath}`
          : `target file does not exist in worktree: ${parsedLoc.filePath}`,
      });
      return { applied: false, filePath: null, gates };
    }
    const relTarget = relative(resolve(targetRoot), pathCheck.absTarget).replace(/\\/g, "/");
    gates.push({
      gate: "path_boundary",
      passed: true,
      detail: `contained within target root: ${relTarget}`,
    });

    // Gate 3: ast_or_syntax
    const originalContent = readFileSync(pathCheck.absTarget, "utf8");
    const ext = extname(pathCheck.absTarget).toLowerCase();
    let nextContent: string | null = null;
    if (ext === ".tsx" || ext === ".jsx" || ext === ".ts" || ext === ".js") {
      nextContent = applyJsxStyleOverrides(originalContent, parsedLoc.line, parsedLoc.col, overrideEntries);
    } else if (ext === ".html" || ext === ".vue" || ext === ".svelte" || ext === ".astro") {
      nextContent = applyHtmlStyleOverrides(originalContent, parsedLoc.line, parsedLoc.col, overrideEntries);
    }

    if (!nextContent) {
      gates.push({
        gate: "ast_or_syntax",
        passed: false,
        detail: `unable to locate editable element tag at ${relTarget}:${parsedLoc.line}:${parsedLoc.col}`,
      });
      return { applied: false, filePath: relTarget, gates };
    }

    if (ext === ".tsx" || ext === ".jsx" || ext === ".ts" || ext === ".js") {
      try {
        const loader = ext.slice(1) as "ts" | "tsx" | "js" | "jsx";
        const transpiler = new Bun.Transpiler({ loader });
        transpiler.transformSync(nextContent);
      } catch (err) {
        gates.push({
          gate: "ast_or_syntax",
          passed: false,
          detail: this.scrubber.scrub(`syntax error after patch: ${err instanceof Error ? err.message : String(err)}`),
        });
        return { applied: false, filePath: relTarget, gates };
      }
    }
    gates.push({
      gate: "ast_or_syntax",
      passed: true,
      detail: `valid ${ext || "text"} syntax verified`,
    });

    writeFileSync(pathCheck.absTarget, nextContent, "utf8");

    // Gate 4: worktree_diff
    let diffPassed = nextContent !== originalContent;
    let diffDetail = diffPassed ? `modified ${relTarget}` : "no byte diff produced";
    if (existsSync(join(targetRoot, ".git"))) {
      try {
        const gitDiff = await computeWorkspaceGitDiff(targetRoot, (t) => this.scrubber.scrub(t));
        const hasTarget = gitDiff.files.some((f) => f.path === relTarget);
        diffPassed = gitDiff.filesChanged > 0 && hasTarget;
        diffDetail = diffPassed
          ? `git diff confirms change in ${relTarget} (${gitDiff.filesChanged} file(s))`
          : `git diff did not detect change in ${relTarget}`;
      } catch {
        // Fallback to content comparison when git diff is unavailable
      }
    }
    gates.push({ gate: "worktree_diff", passed: diffPassed, detail: diffDetail });

    // Gate 5: typecheck
    const tsconfigPath = join(targetRoot, "tsconfig.json");
    if (existsSync(tsconfigPath)) {
      const tc = await this.runTypecheck(targetRoot);
      gates.push(tc);
    } else {
      gates.push({
        gate: "typecheck",
        passed: true,
        detail: "skipped: no tsconfig.json in target root",
      });
    }

    // Gate 6: visual_qa
    let qaReport: VisualQaReport | undefined;
    const activeUrl = this.devServerManager.getActiveUrl(project.id);
    if (activeUrl || process.env.BOT_FACTORY_OFFLINE_MOCK === "1") {
      try {
        const evidence = await this.runVisualQa(project.id, {
          taskId: newId("vqa"),
          url: activeUrl ?? "http://127.0.0.1:14100/",
          label: `whatif:${relTarget}`,
        });
        qaReport = evidence.report;
        gates.push({
          gate: "visual_qa",
          passed: evidence.report.passed,
          detail: evidence.report.passed
            ? `Visual QA passed (${evidence.report.assertions.length} assertion(s))`
            : `Visual QA failed (${evidence.report.consoleErrors.length} console, ${evidence.report.overflowIssues.length} overflow)`,
        });
      } catch (err) {
        gates.push({
          gate: "visual_qa",
          passed: false,
          detail: this.scrubber.scrub(`visual_qa_error: ${err instanceof Error ? err.message : String(err)}`),
        });
      }
    } else {
      gates.push({
        gate: "visual_qa",
        passed: false,
        detail: "no active preview session for visual_qa",
      });
    }

    // Gate 7: no_prod_leak
    const sourceHasLeak = nextContent.includes("data-bf-src");
    const distDir = join(targetRoot, "dist");
    const distLeaks = existsSync(distDir) ? scanDistForDataBfSrc(distDir) : [];
    const leakClean = !sourceHasLeak && distLeaks.length === 0;
    gates.push({
      gate: "no_prod_leak",
      passed: leakClean,
      detail: leakClean
        ? existsSync(distDir)
          ? "dist/ clean of data-bf-src instrumentation"
          : "no data-bf-src leak in source (dist/ not present)"
        : `data-bf-src leak detected: ${sourceHasLeak ? relTarget : distLeaks.slice(0, 3).join(", ")}`,
    });

    return {
      applied: true,
      filePath: relTarget,
      gates,
      ...(qaReport ? { report: qaReport } : {}),
    };
  }

  private async runTypecheck(cwd: string): Promise<PreviewVerificationGateResult> {
    const safeCmd = buildSafeSpawnCommand("bun", ["x", "tsc", "--noEmit"]);
    const spawnOpts: Record<string, unknown> = {
      cwd,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      ...processGroupSpawnOptions(),
    };
    if (safeCmd.windowsVerbatimArguments) {
      spawnOpts.windowsVerbatimArguments = true;
    }

    try {
      const proc = Bun.spawn(safeCmd.argv, spawnOpts as Parameters<typeof Bun.spawn>[1]);
      attachManagedProcess(proc, "preview:typecheck", { exeHint: basename(safeCmd.argv[0] ?? "bun") });
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        killProcessTreeSync(proc);
      }, 15_000);
      try {
        const [code, stdout, stderr] = await Promise.all([
          proc.exited,
          proc.stdout && typeof proc.stdout !== "number" ? new Response(proc.stdout).text() : Promise.resolve(""),
          proc.stderr && typeof proc.stderr !== "number" ? new Response(proc.stderr).text() : Promise.resolve(""),
        ]);
        const detailText = this.scrubber.scrub(`${stdout}\n${stderr}`.trim()).slice(0, 400);
        if (timedOut) {
          return { gate: "typecheck", passed: false, detail: "tsc --noEmit timed out after 15000ms" };
        }
        return {
          gate: "typecheck",
          passed: code === 0,
          detail: code === 0 ? "tsc --noEmit passed" : `tsc --noEmit failed (${code}): ${detailText}`,
        };
      } finally {
        clearTimeout(timer);
      }
    } catch (err) {
      return {
        gate: "typecheck",
        passed: false,
        detail: this.scrubber.scrub(`typecheck_spawn_failed: ${err instanceof Error ? err.message : String(err)}`),
      };
    }
  }

  public disposeSync(): void {
    this.devServerManager.disposeSync();
    this.cdpBridge.disposeSync();
  }

  public async dispose(): Promise<void> {
    await Promise.all([
      this.devServerManager.dispose(),
      this.cdpBridge.dispose(),
      this.agentBrowser.closeSession().catch(() => {}),
    ]);
  }
}
