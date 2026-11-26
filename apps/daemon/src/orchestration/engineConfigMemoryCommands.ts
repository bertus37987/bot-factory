import type { ProjectRecord, RpcCommand, SubscriptionTopic } from "@bot-factory/shared";
import { redactHubConfigForExposure, restoreRedactedProviderEnvValues, saveHubConfig } from "../config";
import { mergeOpenByosConfigPatch } from "../phase3/selfMod";
import type { EngineOperations } from "./engineContext";


export function handleConfigUpdate(ctx: EngineOperations, cmd: Extract<RpcCommand, { type: "config.update" }>) {
    let patch: unknown;
    try {
      patch = JSON.parse(cmd.patchJson);
    } catch {
      throw new Error("invalid_config_patch_json");
    }
    if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
      throw new Error("invalid_config_patch_json");
    }

    const patchObj = patch as Record<string, unknown>;
    restoreRedactedProviderEnvValues(patchObj, ctx.runtimeCfg.config);
    const nextCfg = mergeOpenByosConfigPatch(
      ctx.runtimeCfg.config,
      patchObj,
      ctx.runtimeCfg.config,
    );
    const prevCfg = ctx.runtimeCfg.config;
    const savedCfg = saveHubConfig(ctx.runtimeCfg.configPath, nextCfg);
    const exposedCfg = redactHubConfigForExposure(savedCfg);
    ctx.reloadConfig(savedCfg);

    const statusEvt = { topic: "global:status" as SubscriptionTopic, eventType: "status.updated", payload: null as unknown };
    try {
      return ctx.core.commitCommand(cmd.commandId, cmd.type, () => ({
        result: { config: exposedCfg },
        applyProjections: () => {
          ctx.db.addInboxNotice("info", "Hub configuration updated and hot-reloaded", {});
          statusEvt.payload = ctx.getQuietStatusProjection();
        },
        events: [
          { topic: "global:status", eventType: "config.updated", payload: { config: exposedCfg } },
          statusEvt,
        ],
        effects: [],
      }));
    } catch (err) {
      try {
        saveHubConfig(ctx.runtimeCfg.configPath, prevCfg);
      } catch {
        // Best-effort disk rollback
      }
      ctx.reloadConfig(prevCfg);
      throw err;
    }
  }

export function handleRoutingSetOverride(ctx: EngineOperations, cmd: Extract<RpcCommand, { type: "routing.set_override" }>) {
    const project = ctx.db.getProject(cmd.projectId);
    if (!project) throw new Error(`Project not found: ${cmd.projectId}`);
    if (cmd.target !== null) {
      ctx.router.resolveTarget(cmd.target);
    }
    const nextOverrides = { ...project.routingOverrides };
    if (cmd.target === null) {
      delete nextOverrides[cmd.intent];
    } else {
      nextOverrides[cmd.intent] = cmd.target;
    }
    const updatedProject: ProjectRecord = { ...project, routingOverrides: nextOverrides };
    const statusEvt = { topic: "global:status" as SubscriptionTopic, eventType: "status.updated", payload: null as unknown };

    return ctx.core.commitCommand(cmd.commandId, cmd.type, () => ({
      result: { project: updatedProject },
      applyProjections: () => {
        ctx.db.db
          .query("UPDATE projects SET routing_overrides_json = ? WHERE id = ?")
          .run(JSON.stringify(nextOverrides), project.id);
        statusEvt.payload = ctx.getQuietStatusProjection();
      },
      events: [
        { topic: "global:status", eventType: "project.updated", payload: updatedProject },
        statusEvt,
      ],
      effects: [],
    }));
  }

export function handleMemoryL1Get(ctx: EngineOperations, cmd: Extract<RpcCommand, { type: "memory.l1.get" }>) {
    let project: ProjectRecord | null = null;
    if (cmd.target === "project") {
      if (!cmd.projectId) throw new Error("project_id_required_for_project_l1");
      project = ctx.db.getProject(cmd.projectId);
      if (!project) throw new Error(`Project not found: ${cmd.projectId}`);
    }
    const snap = ctx.memory.getL1Target(cmd.target, project?.rootPath);
    const result = { ...snap, projectId: project?.id ?? null };
    return ctx.core.commitCommand(cmd.commandId, cmd.type, () => ({
      result,
      applyProjections: () => {},
      events: [],
      effects: [],
    }));
  }

export function handleMemoryL1Update(ctx: EngineOperations, cmd: Extract<RpcCommand, { type: "memory.l1.update" }>) {
    let project: ProjectRecord | null = null;
    if (cmd.target === "project") {
      if (!cmd.projectId) throw new Error("project_id_required_for_project_l1");
      project = ctx.db.getProject(cmd.projectId);
      if (!project) throw new Error(`Project not found: ${cmd.projectId}`);
    }
    const snap = ctx.memory.updateL1Target(cmd.target, cmd.content, project?.rootPath);
    const result = { ...snap, projectId: project?.id ?? null };
    return ctx.core.commitCommand(cmd.commandId, cmd.type, () => ({
      result,
      applyProjections: () => {},
      events: [
        {
          topic: "global:status",
          eventType: "memory.l1.updated",
          payload: { target: cmd.target, projectId: project?.id ?? null, usedChars: snap.usedChars, maxChars: snap.maxChars },
        },
      ],
      effects: [],
    }));
  }
