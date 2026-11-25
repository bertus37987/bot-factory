import { existsSync, readFileSync, rmSync } from "node:fs";
import { dirname } from "node:path";
import {
  HubConfigSchema,
  newId,
  type RpcCommand,
  type SelfModProposalRecord,
} from "@bot-factory/shared";
import { resolveHubConfigInspection } from "../config";
import type { EngineOperations } from "./engineContext";


export function handleSelfModPropose(ctx: EngineOperations, cmd: Extract<RpcCommand, { type: "selfmod.propose" }>) {
    if (cmd.authorAgentId && !ctx.db.getAgent(cmd.authorAgentId)) {
      throw new Error(`Agent not found: ${cmd.authorAgentId}`);
    }
    const proposalId = newId("smod");
    const staged = ctx.selfMod.stageProposal({
      id: proposalId,
      kind: cmd.kind,
      targetId: cmd.targetId,
      title: ctx.scrubber.scrub(cmd.title),
      rationale: ctx.scrubber.scrub(cmd.rationale),
      content: cmd.content,
      authorAgentId: cmd.authorAgentId ?? null,
    });
    const toPersist: SelfModProposalRecord = cmd.autoVerify ? { ...staged, status: "verifying" } : staged;

    try {
      return ctx.core.commitCommand(cmd.commandId, cmd.type, () => ({
        result: { proposal: toPersist },
        applyProjections: () => {
          ctx.db.upsertSelfModProposal(toPersist);
          ctx.db.addInboxNotice("info", `Self-mod staged (${toPersist.kind}:${toPersist.targetId}): ${toPersist.title}`, {});
        },
        events: [
          { topic: "global:selfmod", eventType: "selfmod.updated", payload: toPersist },
          { topic: "global:status", eventType: "status.updated", payload: ctx.getQuietStatusProjection() },
        ],
        effects: cmd.autoVerify ? [{ effectType: "selfmod.verify.run", payload: { proposalId: toPersist.id } }] : [],
      }));
    } catch (err) {
      try {
        rmSync(dirname(staged.stagingPath), { recursive: true, force: true });
      } catch {
        // best-effort orphan staging cleanup
      }
      throw err;
    }
  }

export function handleSelfModVerify(ctx: EngineOperations, cmd: Extract<RpcCommand, { type: "selfmod.verify" }>) {
    const existing = ctx.db.getSelfModProposal(cmd.proposalId);
    if (!existing) throw new Error(`Self-mod proposal not found: ${cmd.proposalId}`);
    if (existing.status !== "staged" && existing.status !== "rejected") {
      throw new Error(`selfmod_not_verifiable:${existing.status}`);
    }
    const updated: SelfModProposalRecord = { ...existing, status: "verifying", updatedAt: Date.now() };
    return ctx.core.commitCommand(cmd.commandId, cmd.type, () => ({
      result: { proposal: updated },
      applyProjections: () => {
        ctx.db.upsertSelfModProposal(updated);
      },
      events: [
        { topic: "global:selfmod", eventType: "selfmod.updated", payload: updated },
        { topic: "global:status", eventType: "status.updated", payload: ctx.getQuietStatusProjection() },
      ],
      effects: [{ effectType: "selfmod.verify.run", payload: { proposalId: updated.id } }],
    }));
  }

export async function executeSelfModVerification(ctx: EngineOperations, proposalId: string): Promise<void> {
    const proposal = ctx.db.getSelfModProposal(proposalId);
    if (proposal?.status !== "verifying") return;
    const staticChecks = ctx.selfMod.runSandboxStaticChecks(proposal);
    let stagedContent = "";
    try {
      stagedContent = ctx.selfMod.readStagedContent(proposal);
    } catch {
      stagedContent = "";
    }
    const report = await ctx.verifier.verifySelfMod({ proposal, staticChecks, stagedContent });
    const nextStatus: SelfModProposalRecord["status"] = report.verdict === "pass" ? "verified" : "rejected";

    let persisted: SelfModProposalRecord | null = null;
    ctx.db.runAtomicWrite(() => {
      // Guard against stale async verify regressing an already-promoted/rolled-back proposal
      const latest = ctx.db.getSelfModProposal(proposalId);
      if (latest?.status !== "verifying") return;
      persisted = {
        ...latest,
        status: nextStatus,
        verificationId: report.id,
        verificationSummary: report.summary.slice(0, 240),
        updatedAt: Date.now(),
      };
      ctx.db.upsertVerification(report);
      ctx.db.upsertSelfModProposal(persisted);
      ctx.db.addInboxNotice(
        nextStatus === "verified" ? "info" : "action",
        `Self-mod '${latest.title}' verification → ${report.verdict.toUpperCase()} (${report.verifierProvider}/${report.verifierModel})`,
        {},
      );
    });

    if (persisted) {
      ctx.core.emitDirectEvent("global:selfmod", "selfmod.updated", persisted);
      ctx.core.emitDirectEvent("global:status", "status.updated", ctx.getQuietStatusProjection());
    }
  }

export function reloadLiveConfigFromDisk(ctx: EngineOperations): void {
    if (existsSync(ctx.runtimeCfg.configPath)) {
      const parsed = HubConfigSchema.parse(JSON.parse(readFileSync(ctx.runtimeCfg.configPath, "utf8")));
      ctx.reloadConfig(parsed);
      return;
    }
    const inspected = resolveHubConfigInspection({
      rootDir: ctx.runtimeCfg.rootDir,
      dbPath: ctx.runtimeCfg.dbPath,
      port: ctx.runtimeCfg.config.hub.port,
    });
    ctx.reloadConfig(inspected.config);
  }

export function handleSelfModPromote(ctx: EngineOperations, cmd: Extract<RpcCommand, { type: "selfmod.promote" }>) {
    const existing = ctx.db.getSelfModProposal(cmd.proposalId);
    if (!existing) throw new Error(`Self-mod proposal not found: ${cmd.proposalId}`);
    const candidate: SelfModProposalRecord = { ...existing };
    // Enforces selfModRequiresStagingAndVerifier + single-read SHA-256 integrity + creates live backup before swap
    ctx.selfMod.promoteProposal(candidate);

    try {
      const committed = ctx.core.commitCommand(cmd.commandId, cmd.type, () => ({
        result: { proposal: candidate },
        applyProjections: () => {
          ctx.db.upsertSelfModProposal(candidate);
          ctx.db.addInboxNotice("info", `Self-mod promoted (${candidate.kind}:${candidate.targetId}) with rollback backup`, {});
        },
        events: [
          { topic: "global:selfmod", eventType: "selfmod.updated", payload: candidate },
          { topic: "global:status", eventType: "status.updated", payload: ctx.getQuietStatusProjection() },
        ],
        effects: [],
      }));
      if (candidate.kind === "config_patch") {
        ctx.reloadLiveConfigFromDisk();
      }
      return committed;
    } catch (err) {
      try {
        ctx.selfMod.rollbackProposal(candidate);
      } catch {
        // best-effort FS restore if DB commit failed
      }
      throw err;
    }
  }

export function handleSelfModRollback(ctx: EngineOperations, cmd: Extract<RpcCommand, { type: "selfmod.rollback" }>) {
    const existing = ctx.db.getSelfModProposal(cmd.proposalId);
    if (!existing) throw new Error(`Self-mod proposal not found: ${cmd.proposalId}`);
    const candidate: SelfModProposalRecord = { ...existing };
    ctx.selfMod.rollbackProposal(candidate);

    const committed = ctx.core.commitCommand(cmd.commandId, cmd.type, () => ({
      result: { proposal: candidate },
      applyProjections: () => {
        ctx.db.upsertSelfModProposal(candidate);
        ctx.db.addInboxNotice(
          "warn",
          `Self-mod rolled back (${candidate.kind}:${candidate.targetId})${cmd.reason ? `: ${ctx.scrubber.scrub(cmd.reason)}` : ""}`,
          {},
        );
      },
      events: [
        { topic: "global:selfmod", eventType: "selfmod.updated", payload: candidate },
        { topic: "global:status", eventType: "status.updated", payload: ctx.getQuietStatusProjection() },
      ],
      effects: [],
    }));
    if (candidate.kind === "config_patch") {
      ctx.reloadLiveConfigFromDisk();
    }
    return committed;
  }
