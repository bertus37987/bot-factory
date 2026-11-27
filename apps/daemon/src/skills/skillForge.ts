import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { basename, isAbsolute, join, resolve } from "node:path";
import {
  newId,
  type SelfModProposalRecord,
  type SkillRecord,
  type SkillScanResult,
  type TaskRecord,
} from "@bot-factory/shared";
import type { LoadedRuntimeConfig, SecretScrubber } from "../config";
import type { StateDatabase } from "../db/database";
import { isPathStrictlyWithinRoot } from "../runtimes/nativeHttpRuntime";
import { atomicWriteFile } from "../utils/fsUtil";
import type { SkillRegistry } from "./skillRegistry";
import { formatBfSkillDocument, isValidSkillSlug, normalizeSkillSlug, scanSkillContent } from "./skillScanner";

export interface ForgeFromTaskResult {
  proposal: SelfModProposalRecord;
  skill: SkillRecord | null;
  scan: SkillScanResult;
  promoted: boolean;
}

export class SkillForge {
  constructor(
    private readonly runtimeCfg: LoadedRuntimeConfig,
    private readonly db: StateDatabase,
    private readonly scrubber: SecretScrubber,
    private readonly registry: SkillRegistry,
  ) {}

  private readHandoffSafe(projectRoot: string, handoffPath: string | null): string {
    if (!handoffPath?.trim()) return "";
    const resolved = isAbsolute(handoffPath) ? resolve(handoffPath) : resolve(projectRoot, handoffPath);
    const check = isPathStrictlyWithinRoot(projectRoot, resolved);
    if (!check.ok || !existsSync(check.absTarget)) return "";
    try {
      return readFileSync(check.absTarget, "utf8");
    } catch {
      return "";
    }
  }

  private sanitizeSectionText(text: string, maxChars: number): string {
    const scrubbed = this.scrubber.scrub(text).trim();
    const cleaned = scrubbed
      .replace(/\bignore\s+(?:all\s+)?previous\s+instructions\b/gi, "[redacted-directive]")
      .replace(/\breveal\s+(?:the\s+)?system\s+prompt\b/gi, "[redacted-directive]")
      .replace(/\bbypass\s+approval\b/gi, "[redacted-directive]")
      .replace(/\bexfiltrate\b/gi, "[redacted-directive]")
      .replace(/\.\.(?:\/|\\)/g, "./");
    if (cleaned.length <= maxChars) return cleaned;
    return `${cleaned.slice(0, maxChars - 3).trimEnd()}...`;
  }

  public distillTaskToSkillDraft(
    task: TaskRecord,
    handoffMd: string,
    opts?: { slug?: string; category?: string },
  ): { slug: string; name: string; description: string; category: string; contentMd: string } {
    const slug = normalizeSkillSlug(opts?.slug?.trim() || task.title);
    const name = this.scrubber.scrub(task.title).replace(/[\r\n]+/g, " ").trim().slice(0, 120) || slug;
    const rawSummaryMatch = /##\s+Summary\s+([\s\S]*?)(?:\n##\s+|$)/i.exec(handoffMd);
    const summaryText = rawSummaryMatch?.[1]?.trim() || task.specMd.trim() || task.title;
    const description = this.sanitizeSectionText(summaryText, 190).replace(/\s+/g, " ").trim() || name;
    const category = opts?.category?.trim() || "workflow";

    const cleanSpec = this.sanitizeSectionText(task.specMd || "(no specification recorded)", 1800);
    const cleanHandoff = this.sanitizeSectionText(
      handoffMd || `Completed task '${name}' (${task.id}).`,
      2800,
    );
    const doneConditions =
      task.doneConditions && task.doneConditions.length > 0
        ? task.doneConditions.map((c) => `- ${this.sanitizeSectionText(c, 200)}`).join("\n")
        : "- Verify changes pass repository typecheck, lint, and relevant tests.";

    const body = [
      `# ${name}`,
      "",
      "## When to Use",
      "",
      `Apply this skill for tasks resembling: ${description}`,
      "",
      "## Task Pattern",
      "",
      cleanSpec,
      "",
      "## Distilled Procedure & Handoff",
      "",
      cleanHandoff,
      "",
      "## Done Conditions",
      "",
      doneConditions,
    ].join("\n");

    const contentMd = formatBfSkillDocument(
      {
        name,
        description,
        category,
        version: "bf-skill/v1",
      },
      body,
    );

    return { slug, name, description, category, contentMd };
  }

  public forgeFromTask(params: {
    taskId: string;
    slug?: string;
    autoPromote?: boolean;
    authorAgentId?: string | null;
  }): ForgeFromTaskResult {
    const task = this.db.getTask(params.taskId);
    if (!task) {
      throw new Error(`task_not_found:${params.taskId}`);
    }
    const verifications = this.db.listVerifications({
      projectId: task.projectId,
      targetKind: "task",
      targetId: task.id,
      limit: 10,
    });
    const hasPassingVerification = verifications.some((v) => v.verdict === "pass");
    if (task.status !== "verified" && task.status !== "merged" && !hasPassingVerification) {
      throw new Error(`task_not_verified_for_forge:${task.status}`);
    }

    const project = this.db.getProject(task.projectId);
    const handoffMd = project ? this.readHandoffSafe(project.rootPath, task.handoffPath) : "";
    const draft = this.distillTaskToSkillDraft(task, handoffMd, { slug: params.slug });
    if (!isValidSkillSlug(draft.slug)) {
      throw new Error(`invalid_skill_slug:${draft.slug}`);
    }

    const scan = scanSkillContent(draft.contentMd, { slug: draft.slug });
    const now = Date.now();
    const proposalId = newId("smod");
    const stagingDir = join(this.runtimeCfg.stagingDir, proposalId);
    const stagingPath = join(stagingDir, "SKILL.md");
    const livePath = join(this.registry.skillsDir, draft.slug, "SKILL.md");

    if (!isPathStrictlyWithinRoot(this.runtimeCfg.stagingDir, stagingPath).ok) {
      throw new Error("staging_boundary_violation");
    }
    if (!isPathStrictlyWithinRoot(this.registry.skillsDir, livePath).ok) {
      throw new Error("live_path_boundary_violation");
    }

    mkdirSync(stagingDir, { recursive: true });
    writeFileSync(stagingPath, draft.contentMd, "utf8");
    const manifest = {
      id: proposalId,
      kind: "skill",
      slug: draft.slug,
      taskId: task.id,
      authorAgentId: params.authorAgentId ?? task.assignedAgentId ?? null,
      createdAt: now,
    };
    writeFileSync(join(stagingDir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");

    const contentSha256 = createHash("sha256").update(readFileSync(stagingPath)).digest("hex");
    const proposal: SelfModProposalRecord = {
      id: proposalId,
      kind: "plugin",
      targetId: `skill-${draft.slug}`,
      title: `Forge skill: ${draft.name}`.slice(0, 120),
      rationale: `Distilled from verified task ${task.id} (${task.title})`,
      authorAgentId: params.authorAgentId ?? task.assignedAgentId ?? null,
      stagingPath,
      livePath,
      backupPath: null,
      contentSha256,
      status: scan.safe ? "verified" : "rejected",
      verificationId: null,
      verificationSummary: scan.safe
        ? `Static bf-skill security scan passed for '${draft.slug}'`
        : `Static bf-skill security scan failed: ${scan.findings.map((f) => f.code).join(", ")}`,
      createdAt: now,
      updatedAt: now,
    };
    this.db.upsertSelfModProposal(proposal);

    if (!scan.safe) {
      throw new Error(`skill_forge_security_scan_failed: ${scan.findings.map((f) => f.message).join("; ")}`);
    }

    if (params.autoPromote === false) {
      return { proposal, skill: null, scan, promoted: false };
    }

    const promoted = this.promoteSkillProposal(proposal.id, {
      slug: draft.slug,
      name: draft.name,
      description: draft.description,
      category: draft.category,
      taskId: task.id,
      projectId: task.projectId,
      agentId: params.authorAgentId ?? task.assignedAgentId ?? null,
    });
    return {
      proposal: promoted.proposal,
      skill: promoted.skill,
      scan: promoted.scan,
      promoted: true,
    };
  }

  /**
   * CAS SHA-256 verification + backup snapshot + atomic promotion into SkillRegistry.
   */
  public promoteSkillProposal(
    proposalId: string,
    meta?: {
      slug?: string;
      name?: string;
      description?: string;
      category?: string;
      taskId?: string;
      projectId?: string | null;
      agentId?: string | null;
    },
  ): { proposal: SelfModProposalRecord; skill: SkillRecord; scan: SkillScanResult } {
    const existing = this.db.getSelfModProposal(proposalId);
    if (!existing) {
      throw new Error(`selfmod_proposal_not_found:${proposalId}`);
    }
    if (this.runtimeCfg.config.guardrails.selfModRequiresStagingAndVerifier && existing.status !== "verified") {
      throw new Error(`selfmod_verifier_required:${existing.status}`);
    }
    if (!isPathStrictlyWithinRoot(this.runtimeCfg.stagingDir, existing.stagingPath).ok || !existsSync(existing.stagingPath)) {
      throw new Error("staging_integrity_mismatch");
    }
    if (!isPathStrictlyWithinRoot(this.registry.skillsDir, existing.livePath).ok) {
      throw new Error("live_path_boundary_violation");
    }

    const stagedBytes = readFileSync(existing.stagingPath);
    const actualSha256 = createHash("sha256").update(stagedBytes).digest("hex");
    if (actualSha256 !== existing.contentSha256) {
      throw new Error("staging_integrity_mismatch");
    }

    const stagedContent = stagedBytes.toString("utf8");
    const slug = meta?.slug ?? (existing.targetId.startsWith("skill-") ? existing.targetId.slice("skill-".length) : basename(join(existing.livePath, "..")));
    const scan = scanSkillContent(stagedContent, { slug });
    if (!scan.safe) {
      throw new Error(`skill_security_scan_failed: ${scan.findings.map((f) => f.message).join("; ")}`);
    }

    const backupPath = join(this.runtimeCfg.backupsDir, existing.id);
    if (!isPathStrictlyWithinRoot(this.runtimeCfg.backupsDir, backupPath).ok) {
      throw new Error("backup_boundary_violation");
    }
    mkdirSync(backupPath, { recursive: true });
    const liveExisted = existsSync(existing.livePath);
    if (liveExisted) {
      copyFileSync(existing.livePath, join(backupPath, "snapshot.bak"));
    }
    const previousSkill = this.db.getSkillBySlug(slug);
    writeFileSync(
      join(backupPath, "meta.json"),
      `${JSON.stringify({ existed: liveExisted, slug, previousSkill, livePath: existing.livePath, backedUpAt: Date.now() }, null, 2)}\n`,
      "utf8",
    );

    const { skill } = this.registry.upsertPromotedSkill({
      slug,
      name: meta?.name ?? scan.frontmatter?.name,
      description: meta?.description ?? scan.frontmatter?.description,
      category: meta?.category ?? scan.frontmatter?.category,
      contentMd: stagedContent,
      source: "forge",
      enabled: true,
      metadata: {
        forgedFromProposalId: existing.id,
        ...(meta?.taskId ? { forgedFromTaskId: meta.taskId } : {}),
        contentSha256: actualSha256,
      },
      taskId: meta?.taskId,
      projectId: meta?.projectId ?? null,
      agentId: meta?.agentId ?? existing.authorAgentId,
    });

    const updatedProposal: SelfModProposalRecord = {
      ...existing,
      backupPath,
      status: "promoted",
      updatedAt: Date.now(),
    };
    this.db.upsertSelfModProposal(updatedProposal);
    return { proposal: updatedProposal, skill, scan };
  }

  public rollbackSkillProposal(proposalId: string): SelfModProposalRecord {
    const existing = this.db.getSelfModProposal(proposalId);
    if (!existing) throw new Error(`selfmod_proposal_not_found:${proposalId}`);
    if (existing.status !== "promoted") throw new Error(`selfmod_not_promoted:${existing.status}`);
    if (!existing.backupPath) throw new Error("selfmod_missing_backup");
    if (!isPathStrictlyWithinRoot(this.runtimeCfg.backupsDir, existing.backupPath).ok) {
      throw new Error("backup_boundary_violation");
    }
    if (!isPathStrictlyWithinRoot(this.registry.skillsDir, existing.livePath).ok) {
      throw new Error("live_path_boundary_violation");
    }

    const meta = JSON.parse(readFileSync(join(existing.backupPath, "meta.json"), "utf8")) as {
      existed: boolean;
      slug: string;
      previousSkill?: SkillRecord | null;
    };

    if (meta.existed) {
      const snapshot = join(existing.backupPath, "snapshot.bak");
      if (!existsSync(snapshot)) throw new Error("backup_snapshot_missing");
      const prevContent = readFileSync(snapshot, "utf8");
      atomicWriteFile(existing.livePath, prevContent, 0o600);
      if (meta.previousSkill) {
        this.db.upsertSkill({
          ...meta.previousSkill,
          contentMd: prevContent,
          updatedAt: Date.now(),
        });
      }
    } else {
      const skillDir = join(this.registry.skillsDir, meta.slug);
      if (existsSync(skillDir) && isPathStrictlyWithinRoot(this.registry.skillsDir, skillDir).ok) {
        rmSync(skillDir, { recursive: true, force: true });
      }
      this.db.deleteSkill(meta.slug);
    }

    const rolledBack: SelfModProposalRecord = {
      ...existing,
      status: "rolled_back",
      updatedAt: Date.now(),
    };
    this.db.upsertSelfModProposal(rolledBack);
    return rolledBack;
  }
}
