import type { ProjectMergePolicy, VerificationReportRecord } from "@bot-factory/shared";

export interface MergeAuthorityDecision {
  authorized: boolean;
  reason: string;
}

export function defaultProjectMergePolicy(projectId: string): ProjectMergePolicy {
  return {
    projectId,
    mode: "review_team",
    autoMergeOnPass: false,
    requireCleanChecks: true,
    updatedBy: "setup",
    updatedAt: 0,
  };
}

/**
 * Evaluates whether a verified task may be autonomously merged under the
 * project's configured PR review & merge authority mode.
 *
 * Modes:
 * - `manual`: never auto-merges; requires explicit operator `task.merge`.
 * - `single_bot`: authorizes merge on a single passing independent cross-family verifier report.
 * - `pm`: authorizes merge when independent verification passes and PM oversight is active.
 * - `review_team`: authorizes merge only when independent verification passes with zero
 *   blocking findings and clean checks (when `requireCleanChecks` is enabled).
 */
export function evaluateMergeAuthority(
  policy: ProjectMergePolicy,
  report: VerificationReportRecord,
  context?: { pmApproved?: boolean; pmApprovedAt?: number | null; expectedTaskId?: string },
): MergeAuthorityDecision {
  if (policy.mode === "manual") {
    return { authorized: false, reason: "merge_authority_manual_only" };
  }
  if (!policy.autoMergeOnPass) {
    return { authorized: false, reason: "auto_merge_disabled" };
  }
  if (report.projectId !== policy.projectId) {
    return { authorized: false, reason: "report_project_mismatch" };
  }
  if (context?.expectedTaskId && report.targetId !== context.expectedTaskId) {
    return { authorized: false, reason: "report_task_mismatch" };
  }
  if (report.verdict !== "pass") {
    return { authorized: false, reason: `verifier_verdict_${report.verdict}` };
  }
  if (report.crossFamily !== true) {
    return { authorized: false, reason: "verifier_not_cross_family" };
  }

  const failedChecks = report.checks.filter((c) => !c.passed);
  if (policy.requireCleanChecks) {
    if (report.checks.length === 0) {
      return { authorized: false, reason: "no_verification_checks" };
    }
    if (failedChecks.length > 0) {
      return { authorized: false, reason: `failed_checks:${failedChecks.length}` };
    }
  }

  switch (policy.mode) {
    case "single_bot":
      return { authorized: true, reason: "authorized_by_single_bot_verifier" };
    case "pm":
      if (context?.pmApproved !== true) {
        return { authorized: false, reason: "awaiting_pm_approval" };
      }
      if (typeof context.pmApprovedAt === "number" && context.pmApprovedAt < report.createdAt) {
        return { authorized: false, reason: "stale_pm_approval" };
      }
      return { authorized: true, reason: "authorized_by_pm" };
    case "review_team":
      if (report.findings.length > 0) {
        return { authorized: false, reason: `review_team_findings_present:${report.findings.length}` };
      }
      return { authorized: true, reason: "authorized_by_review_team" };
    default:
      return { authorized: false, reason: "unknown_merge_authority_mode" };
  }
}
