import {
  newId,
  type ProviderInstanceConfig,
  type RpcCommand,
  type SubscriptionTopic,
} from "@bot-factory/shared";
import {
  HARNESS_DRIVER_PRESETS,
  testProviderInstance,
  validateDriverCommand,
} from "../runtimes/providerInstances";
import {
  assertSafeProviderEnvOverrides,
  sanitizeProviderInstanceForExposure,
} from "../runtimes/secretGuard";
import type { EngineOperations } from "./engineContext";

export function handleProviderInstanceList(
  ctx: EngineOperations,
  cmd: Extract<RpcCommand, { type: "provider_instance.list" }>,
) {
  const instances = ctx.db
    .listProviderInstances()
    .map((inst) => sanitizeProviderInstanceForExposure(inst, ctx.scrubber));
  return ctx.core.commitCommand(cmd.commandId, cmd.type, () => ({
    result: { instances },
    applyProjections: () => {},
    events: [],
    effects: [],
  }));
}

export function handleProviderInstanceUpsert(
  ctx: EngineOperations,
  cmd: Extract<RpcCommand, { type: "provider_instance.upsert" }>,
) {
  const cleanLabel = ctx.scrubber.scrub(cmd.label.trim());
  if (!cleanLabel) throw new Error("provider_instance_label_required");

  const preset = HARNESS_DRIVER_PRESETS[cmd.driver];
  const existing = cmd.id ? ctx.db.getProviderInstance(cmd.id) : null;
  const resolvedCommand =
    cmd.command !== undefined
      ? (cmd.command?.trim() || null)
      : (existing?.command ?? (preset.defaultCommand || null));
  validateDriverCommand(cmd.driver, resolvedCommand);
  const resolvedEnvOverrides = cmd.envOverrides ?? existing?.envOverrides ?? {};
  assertSafeProviderEnvOverrides(resolvedEnvOverrides);

  const now = Date.now();
  const instance: ProviderInstanceConfig = {
    id: existing?.id ?? cmd.id?.trim() ?? newId("pinst"),
    label: cleanLabel,
    driver: cmd.driver,
    command: resolvedCommand,
    args: cmd.args ?? existing?.args ?? [...preset.defaultArgs],
    configDir: cmd.configDir !== undefined ? (cmd.configDir?.trim() || null) : (existing?.configDir ?? null),
    defaultModel:
      cmd.defaultModel !== undefined ? (cmd.defaultModel?.trim() || null) : (existing?.defaultModel ?? null),
    providerKey: cmd.providerKey !== undefined ? (cmd.providerKey?.trim() || null) : (existing?.providerKey ?? null),
    authMode: cmd.authMode ?? existing?.authMode ?? preset.defaultAuthMode,
    authStatus: existing?.authStatus ?? "unknown",
    envOverrides: resolvedEnvOverrides,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };
  const safeInstance = sanitizeProviderInstanceForExposure(instance, ctx.scrubber);

  const statusEvt = {
    topic: "global:status" as SubscriptionTopic,
    eventType: "status.updated",
    payload: null as unknown,
  };

  return ctx.core.commitCommand(cmd.commandId, cmd.type, () => ({
    result: { instance: safeInstance },
    applyProjections: () => {
      ctx.db.upsertProviderInstance(instance);
      statusEvt.payload = ctx.getQuietStatusProjection();
    },
    events: [
      { topic: "global:status", eventType: "provider_instance.updated", payload: safeInstance },
      statusEvt,
    ],
    effects: [],
  }));
}

export function handleProviderInstanceDelete(
  ctx: EngineOperations,
  cmd: Extract<RpcCommand, { type: "provider_instance.delete" }>,
) {
  const resObj = { id: cmd.id, deleted: false };
  const statusEvt = {
    topic: "global:status" as SubscriptionTopic,
    eventType: "status.updated",
    payload: null as unknown,
  };
  return ctx.core.commitCommand(cmd.commandId, cmd.type, () => ({
    result: resObj,
    applyProjections: () => {
      resObj.deleted = ctx.db.deleteProviderInstance(cmd.id);
      statusEvt.payload = ctx.getQuietStatusProjection();
    },
    events: [
      { topic: "global:status", eventType: "provider_instance.deleted", payload: resObj },
      statusEvt,
    ],
    effects: [],
  }));
}

export async function handleProviderInstanceTest(
  ctx: EngineOperations,
  cmd: Extract<RpcCommand, { type: "provider_instance.test" }>,
) {
  const instance = ctx.db.getProviderInstance(cmd.id);
  if (!instance) throw new Error(`provider_instance_not_found:${cmd.id}`);
  const testRes = await testProviderInstance(instance, {
    config: ctx.runtimeCfg.config,
    secrets: ctx.runtimeCfg.secrets,
  });
  const updated = ctx.db.updateProviderInstanceStatus(instance.id, testRes.authStatus) ?? {
    ...instance,
    authStatus: testRes.authStatus,
    updatedAt: Date.now(),
  };
  const safeUpdated = sanitizeProviderInstanceForExposure(updated, ctx.scrubber);
  ctx.core.emitDirectEvent("global:status", "provider_instance.updated", safeUpdated);
  return { ...testRes, instance: safeUpdated };
}

export function handleMcpList(ctx: EngineOperations, cmd: Extract<RpcCommand, { type: "mcp.list" }>) {
  const servers = ctx.mcpServerRegistry.listServers();
  return ctx.core.commitCommand(cmd.commandId, cmd.type, () => ({
    result: { servers },
    applyProjections: () => {},
    events: [],
    effects: [],
  }));
}

export function handleMcpUpsert(ctx: EngineOperations, cmd: Extract<RpcCommand, { type: "mcp.upsert" }>) {
  const server = ctx.mcpServerRegistry.upsertServer({
    id: cmd.id,
    name: cmd.name,
    transport: cmd.transport,
    command: cmd.command,
    args: cmd.args,
    url: cmd.url,
    env: cmd.env,
    headers: cmd.headers,
    secretRefs: cmd.secretRefs,
    enabled: cmd.enabled,
  });

  const statusEvt = {
    topic: "global:status" as SubscriptionTopic,
    eventType: "status.updated",
    payload: null as unknown,
  };

  const safeServer = ctx.mcpServerRegistry.sanitizeServer(server);
  return ctx.core.commitCommand(cmd.commandId, cmd.type, () => ({
    result: { server: safeServer },
    applyProjections: () => {
      statusEvt.payload = ctx.getQuietStatusProjection();
    },
    events: [
      { topic: "global:status", eventType: "mcp.updated", payload: safeServer },
      statusEvt,
    ],
    effects: [],
  }));
}

export function handleMcpDelete(ctx: EngineOperations, cmd: Extract<RpcCommand, { type: "mcp.delete" }>) {
  const deleted = ctx.mcpServerRegistry.deleteServer(cmd.id);
  const statusEvt = {
    topic: "global:status" as SubscriptionTopic,
    eventType: "status.updated",
    payload: null as unknown,
  };
  return ctx.core.commitCommand(cmd.commandId, cmd.type, () => ({
    result: { id: cmd.id, deleted },
    applyProjections: () => {
      statusEvt.payload = ctx.getQuietStatusProjection();
    },
    events: [
      { topic: "global:status", eventType: "mcp.deleted", payload: { id: cmd.id, deleted } },
      statusEvt,
    ],
    effects: [],
  }));
}

export async function handleMcpTest(ctx: EngineOperations, cmd: Extract<RpcCommand, { type: "mcp.test" }>) {
  const res = await ctx.mcpServerRegistry.testAndDiscoverServer(cmd.id);
  const safeServer = ctx.mcpServerRegistry.sanitizeServer(res.server);
  ctx.core.emitDirectEvent("global:status", "mcp.updated", safeServer);
  return { ...res, server: safeServer };
}

export function handleMcpBindBot(ctx: EngineOperations, cmd: Extract<RpcCommand, { type: "mcp.bind_bot" }>) {
  const res = ctx.mcpServerRegistry.setBotBinding(cmd.profileId, cmd.serverId, cmd.bound);
  const profile = ctx.db.getBotProfile(cmd.profileId);
  const statusEvt = {
    topic: "global:status" as SubscriptionTopic,
    eventType: "status.updated",
    payload: null as unknown,
  };
  return ctx.core.commitCommand(cmd.commandId, cmd.type, () => ({
    result: { ...res, profile },
    applyProjections: () => {
      statusEvt.payload = ctx.getQuietStatusProjection();
    },
    events: [
      { topic: "global:status", eventType: "mcp.binding_updated", payload: res },
      statusEvt,
    ],
    effects: [],
  }));
}
