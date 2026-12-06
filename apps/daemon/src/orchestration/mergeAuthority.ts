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
  context?: { pmApproved?: boolean },
): MergeAuthorityDecision {
  if (policy.mode === "manual") {
    return { authorized: false, reason: "merge_authority_manual_only" };
  }
  if (!policy.autoMergeOnPass) {
    return { authorized: false, reason: "auto_merge_disabled" };
  }
  if (report.verdict !== "pass") {
    return { authorized: false, reason: `verifier_verdict_${report.verdict}` };
  }

  const failedChecks = report.checks.filter((c) => !c.passed);
  if (policy.requireCleanChecks && failedChecks.length > 0) {
    return { authorized: false, reason: `failed_checks:${failedChecks.length}` };
  }

  if (policy.mode === "single_bot") {
    return { authorized: true, reason: "authorized_by_single_bot_verifier" };
  }

  if (policy.mode === "pm") {
    if (context?.pmApproved === false) {
      return { authorized: false, reason: "awaiting_pm_approval" };
    }
    return { authorized: true, reason: "authorized_by_pm" };
  }

  // review_team: requires clean verification with zero blocking findings
  if (report.findings.length > 0) {
    return { authorized: false, reason: `review_team_findings_present:${report.findings.length}` };
  }
  return { authorized: true, reason: "authorized_by_review_team" };
}
