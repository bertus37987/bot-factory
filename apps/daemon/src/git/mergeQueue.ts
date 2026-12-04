import { createHash, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { newId, type MergeQueueEntry } from "@bot-factory/shared";
import {
  gitCommitEnv,
  mergeBotWorktree,
  runGit,
  runGitRaw,
  unstageSensitivePaths,
} from "./worktrees";

export interface MergeQueueRequest {
  projectId: string;
  taskId: string;
  agentId: string | null;
  repoPath: string;
  worktreePath: string;
  branch: string;
  strategy: "squash" | "merge_commit";
  commitMessage: string;
}

export interface MergeWithRebaseResult {
  ok: boolean;
  rebased: boolean;
  attempts: number;
  mergeCommitSha?: string;
  preMergeRef?: string;
  conflicts?: string[];
  cleanedWorktree: boolean;
  cleanupError?: string;
  error?: string;
}

const MAX_REBASE_RETRIES = 2;

/**
 * Commit any uncommitted non-sensitive changes in a task worktree, then rebase
 * onto the latest base repo HEAD whenever base moved ahead, before merging.
 * On genuine conflict, aborts the rebase cleanly and leaves both base repo and
 * worktree clean without corrupting base HEAD.
 */
export async function mergeWorktreeWithRebaseRetry(params: {
  repoPath: string;
  worktreePath: string;
  branch: string;
  strategy: "squash" | "merge_commit";
  commitMessage: string;
  onStatus?: (status: "rebasing" | "merging", attempt: number) => void;
}): Promise<MergeWithRebaseResult> {
  if (!params.repoPath || !existsSync(params.repoPath)) {
    return { ok: false, rebased: false, attempts: 1, cleanedWorktree: false, error: "repo_path_missing" };
  }

  const baseStatus = await runGitRaw(["--no-optional-locks", "status", "--porcelain"], params.repoPath, {
    allowFail: true,
  });
  if (baseStatus.code !== 0) {
    return {
      ok: false,
      rebased: false,
      attempts: 1,
      cleanedWorktree: false,
      error: baseStatus.stderr || "base_repo_git_error",
    };
  }
  if (baseStatus.stdout.trim().length > 0) {
    return { ok: false, rebased: false, attempts: 1, cleanedWorktree: false, error: "base_repo_dirty" };
  }

  const env = gitCommitEnv();
  const hasWorktree = Boolean(params.worktreePath && existsSync(params.worktreePath));

  if (hasWorktree) {
    const wtStatus = await runGitRaw(["--no-optional-locks", "status", "--porcelain"], params.worktreePath, {
      allowFail: true,
    });
    if (wtStatus.code !== 0) {
      return {
        ok: false,
        rebased: false,
        attempts: 1,
        cleanedWorktree: false,
        error: wtStatus.stderr || "bot_worktree_git_error",
      };
    }
    if (wtStatus.stdout.trim().length > 0) {
      await runGit(["add", "-A"], params.worktreePath, { env });
      await unstageSensitivePaths(params.worktreePath, env);
      const cachedDiff = await runGit(["diff", "--cached", "--quiet"], params.worktreePath, {
        env,
        allowFail: true,
      });
      if (cachedDiff.code === 1) {
        await runGit(
          ["-c", "commit.gpgsign=false", "commit", "-m", "chore(bf): commit task worktree changes before merge"],
          params.worktreePath,
          { env },
        );
      }
    }
  } else {
    const branchExists = await runGit(
      ["show-ref", "--verify", "--quiet", `refs/heads/${params.branch}`],
      params.repoPath,
      { allowFail: true },
    );
    if (branchExists.code !== 0) {
      return {
        ok: false,
        rebased: false,
        attempts: 1,
        cleanedWorktree: false,
        error: "worktree_and_branch_missing",
      };
    }
  }

  let rebased = false;
  let attempts = 0;

  for (let attempt = 1; attempt <= MAX_REBASE_RETRIES; attempt += 1) {
    attempts = attempt;
    const baseHead = (await runGit(["rev-parse", "HEAD"], params.repoPath)).stdout.trim();
    const shortId = createHash("sha1")
      .update(`${params.branch}:${baseHead}:${Date.now()}:${randomUUID()}`)
      .digest("hex")
      .slice(0, 8);
    const preMergeRef = `refs/bot-factory/pre-merge/${shortId}`;
    await runGit(["update-ref", preMergeRef, baseHead], params.repoPath);

    // Check whether baseHead is already an ancestor of the task branch.
    // If base moved ahead, rebase the task branch onto baseHead inside its worktree.
    const isAncestor = await runGit(["merge-base", "--is-ancestor", baseHead, params.branch], params.repoPath, {
      allowFail: true,
    });
    if (isAncestor.code !== 0 && hasWorktree) {
      params.onStatus?.("rebasing", attempt);
      const rebaseRes = await runGit(["-c", "commit.gpgsign=false", "rebase", baseHead], params.worktreePath, {
        env,
        allowFail: true,
      });
      if (rebaseRes.code !== 0) {
        const unmerged = await runGit(["diff", "--name-only", "--diff-filter=U"], params.worktreePath, {
          allowFail: true,
        });
        const conflicts = unmerged.stdout
          .split(/\r?\n/)
          .map((line) => line.trim())
          .filter(Boolean);
        await runGit(["rebase", "--abort"], params.worktreePath, { allowFail: true });
        return {
          ok: false,
          rebased: false,
          attempts,
          preMergeRef,
          conflicts,
          cleanedWorktree: false,
          error:
            conflicts.length > 0 || /conflict/i.test(rebaseRes.stderr || rebaseRes.stdout)
              ? "merge_conflict"
              : rebaseRes.stderr || rebaseRes.stdout || "rebase_failed",
        };
      }
      rebased = true;
    }

    params.onStatus?.("merging", attempt);
    const mergeRes = await mergeBotWorktree({
      repoPath: params.repoPath,
      worktreePath: params.worktreePath,
      branch: params.branch,
      strategy: params.strategy,
      commitMessage: params.commitMessage,
    });

    if (mergeRes.ok) {
      return {
        ...mergeRes,
        rebased,
        attempts,
      };
    }

    // If merge hit conflict despite base check (e.g. concurrent external commit),
    // retry rebase once if we haven't exhausted attempts and base moved.
    const nextBaseHead = (await runGit(["rev-parse", "HEAD"], params.repoPath, { allowFail: true })).stdout.trim();
    if (attempt < MAX_REBASE_RETRIES && hasWorktree && nextBaseHead && nextBaseHead !== baseHead) {
      continue;
    }

    return {
      ...mergeRes,
      rebased,
      attempts,
    };
  }

  return {
    ok: false,
    rebased,
    attempts,
    cleanedWorktree: false,
    error: "merge_retry_exhausted",
  };
}

interface PendingQueueJob {
  entry: MergeQueueEntry;
  req: MergeQueueRequest;
  onComplete?: (entry: MergeQueueEntry, result: MergeWithRebaseResult) => Promise<void> | void;
  resolve: (value: { entry: MergeQueueEntry; result: MergeWithRebaseResult }) => void;
}

/**
 * Serialized per-project merge queue with automatic rebase-retry.
 * Guarantees at most one active merge per projectId at any time so parallel
 * task worktrees never race on the base repository checkout.
 */
export class ProjectMergeQueue {
  private readonly queues = new Map<string, PendingQueueJob[]>();
  private readonly activeProjects = new Set<string>();
  private readonly history = new Map<string, MergeQueueEntry[]>();
  private readonly maxHistoryPerProject = 50;

  public enqueue(
    req: MergeQueueRequest,
    opts?: {
      onEntryUpdated?: (entry: MergeQueueEntry) => void;
      onComplete?: (entry: MergeQueueEntry, result: MergeWithRebaseResult) => Promise<void> | void;
    },
  ): { entry: MergeQueueEntry; done: Promise<{ entry: MergeQueueEntry; result: MergeWithRebaseResult }> } {
    const now = Date.now();
    const entry: MergeQueueEntry = {
      id: newId("mq"),
      projectId: req.projectId,
      taskId: req.taskId,
      agentId: req.agentId,
      branch: req.branch,
      worktreePath: req.worktreePath,
      strategy: req.strategy,
      commitMessage: req.commitMessage,
      status: "queued",
      attempts: 0,
      rebased: false,
      mergeCommitSha: null,
      preMergeRef: null,
      conflicts: [],
      escalationId: null,
      error: null,
      createdAt: now,
      updatedAt: now,
    };

    const projHist = this.history.get(req.projectId) ?? [];
    projHist.push(entry);
    if (projHist.length > this.maxHistoryPerProject) {
      projHist.splice(0, projHist.length - this.maxHistoryPerProject);
    }
    this.history.set(req.projectId, projHist);

    let resolveDone!: (value: { entry: MergeQueueEntry; result: MergeWithRebaseResult }) => void;
    const done = new Promise<{ entry: MergeQueueEntry; result: MergeWithRebaseResult }>((resolve) => {
      resolveDone = resolve;
    });

    const queue = this.queues.get(req.projectId) ?? [];
    queue.push({
      entry,
      req,
      onComplete: async (finishedEntry, result) => {
        if (opts?.onComplete) {
          await opts.onComplete(finishedEntry, result);
        }
      },
      resolve: resolveDone,
    });
    this.queues.set(req.projectId, queue);
    opts?.onEntryUpdated?.({ ...entry });

    void this.drainProject(req.projectId, opts?.onEntryUpdated);

    return { entry: { ...entry }, done };
  }

  public getQueue(projectId: string): MergeQueueEntry[] {
    return (this.history.get(projectId) ?? []).map((e) => ({ ...e, conflicts: [...e.conflicts] }));
  }

  public isBusy(projectId: string): boolean {
    return this.activeProjects.has(projectId) || (this.queues.get(projectId)?.length ?? 0) > 0;
  }

  private async drainProject(projectId: string, onEntryUpdated?: (entry: MergeQueueEntry) => void): Promise<void> {
    if (this.activeProjects.has(projectId)) return;
    this.activeProjects.add(projectId);
    try {
      while (true) {
        const queue = this.queues.get(projectId);
        const job = queue?.shift();
        if (!job) break;

        let result: MergeWithRebaseResult;
        try {
          result = await mergeWorktreeWithRebaseRetry({
            repoPath: job.req.repoPath,
            worktreePath: job.req.worktreePath,
            branch: job.req.branch,
            strategy: job.req.strategy,
            commitMessage: job.req.commitMessage,
            onStatus: (status, attempt) => {
              job.entry.status = status;
              job.entry.attempts = attempt;
              job.entry.updatedAt = Date.now();
              onEntryUpdated?.({ ...job.entry });
            },
          });
        } catch (err) {
          result = {
            ok: false,
            rebased: false,
            attempts: Math.max(1, job.entry.attempts),
            cleanedWorktree: false,
            error: err instanceof Error ? err.message : String(err),
          };
        }

        job.entry.attempts = result.attempts;
        job.entry.rebased = result.rebased;
        job.entry.mergeCommitSha = result.mergeCommitSha ?? null;
        job.entry.preMergeRef = result.preMergeRef ?? null;
        job.entry.conflicts = result.conflicts ? [...result.conflicts] : [];
        job.entry.error = result.ok ? null : (result.error ?? "merge_failed");
        job.entry.status = result.ok
          ? "merged"
          : result.error === "merge_conflict" || (result.conflicts?.length ?? 0) > 0
            ? "conflict"
            : "failed";
        job.entry.updatedAt = Date.now();

        try {
          if (job.onComplete) {
            await job.onComplete(job.entry, result);
          }
        } catch {
          // Do not stall subsequent queued merges on callback error
        }

        onEntryUpdated?.({ ...job.entry });
        job.resolve({ entry: { ...job.entry, conflicts: [...job.entry.conflicts] }, result });
      }
    } finally {
      this.activeProjects.delete(projectId);
      const remaining = this.queues.get(projectId);
      if (remaining && remaining.length > 0) {
        void this.drainProject(projectId, onEntryUpdated);
      }
    }
  }
}
