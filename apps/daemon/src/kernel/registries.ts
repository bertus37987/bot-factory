import type { AgentScope, AutonomyLevel, RpcCommand } from "@bot-factory/shared";
import type { RuntimeKind, ToolCallExecutor, ToolDefinition } from "../runtimes/types";

// --- 1. CommandRegistry ---

export type RpcCommandType = RpcCommand["type"];
export type RpcCommandByType<K extends RpcCommandType> = Extract<RpcCommand, { type: K }>;
export type CommandHandler<K extends RpcCommandType, TContext = unknown, TResult = unknown> = (
  cmd: RpcCommandByType<K>,
  ctx: TContext,
) => TResult;

/**
 * Modular, compile-time type-safe RPC command registry.
 * Handlers can be registered per command type and unregistered automatically via Context disposal.
 */
export class CommandRegistry<TContext = unknown> {
  private readonly handlers = new Map<RpcCommandType, (cmd: RpcCommand, ctx: TContext) => unknown>();

  public register<K extends RpcCommandType>(
    type: K,
    handler: CommandHandler<K, TContext>,
    options?: { replace?: boolean },
  ): () => void {
    if (!options?.replace && this.handlers.has(type)) {
      throw new Error(`Command handler already registered for '${type}'`);
    }
    const wrapped = handler as (cmd: RpcCommand, ctx: TContext) => unknown;
    this.handlers.set(type, wrapped);
    return () => {
      if (this.handlers.get(type) === wrapped) {
        this.handlers.delete(type);
      }
    };
  }

  public unregister(type: RpcCommandType): boolean {
    return this.handlers.delete(type);
  }

  public has(type: string): boolean {
    return this.handlers.has(type as RpcCommandType);
  }

  public listTypes(): RpcCommandType[] {
    return [...this.handlers.keys()];
  }

  public get<K extends RpcCommandType>(type: K): CommandHandler<K, TContext> | undefined {
    return this.handlers.get(type) as CommandHandler<K, TContext> | undefined;
  }

  public dispatch<TResult = unknown>(cmd: RpcCommand, ctx: TContext): TResult {
    const handler = this.handlers.get(cmd.type);
    if (!handler) {
      throw new Error(`No registered RPC command handler for '${cmd.type}'`);
    }
    return handler(cmd, ctx) as TResult;
  }
}

// --- 2. ToolRegistry ---

export type ToolRole = AgentScope | "main" | "lead" | "worker" | "readonly" | "code" | (string & {});

export interface ToolExecutionContext {
  agentId: string;
  sessionId?: string;
  projectId?: string | null;
  cwd?: string;
  role?: ToolRole;
  runtimeKind?: RuntimeKind;
  metadata?: Record<string, unknown>;
}

export interface CanonicalToolSpec {
  definition: ToolDefinition;
  allowedRoles?: readonly ToolRole[];
  deniedRoles?: readonly ToolRole[];
  supportedRuntimes?: readonly RuntimeKind[];
  readonly?: boolean;
  execute: (args: Record<string, unknown>, execCtx: ToolExecutionContext) => Promise<unknown> | unknown;
}

/**
 * Canonical tool definition + role-gated execution handler registry usable
 * across native_http, acp_stdio, and cli_stream runtimes.
 */
export class ToolRegistry {
  private readonly tools = new Map<string, CanonicalToolSpec>();

  public register(spec: CanonicalToolSpec, options?: { replace?: boolean }): () => void {
    const name = spec.definition.name.trim();
    if (!name) {
      throw new Error("Tool definition name must be non-empty");
    }
    if (!options?.replace && this.tools.has(name)) {
      throw new Error(`Tool '${name}' is already registered`);
    }
    this.tools.set(name, spec);
    return () => {
      if (this.tools.get(name) === spec) {
        this.tools.delete(name);
      }
    };
  }

  public unregister(name: string): boolean {
    return this.tools.delete(name);
  }

  public has(name: string): boolean {
    return this.tools.has(name);
  }

  public get(name: string): CanonicalToolSpec | undefined {
    return this.tools.get(name);
  }

  public isAllowedForRole(name: string, role?: ToolRole, runtimeKind?: RuntimeKind): boolean {
    const spec = this.tools.get(name);
    if (!spec) return false;
    if (runtimeKind && spec.supportedRuntimes && spec.supportedRuntimes.length > 0) {
      if (!spec.supportedRuntimes.includes(runtimeKind)) return false;
    }
    if (role) {
      if (spec.deniedRoles?.includes(role)) return false;
      if (spec.allowedRoles && spec.allowedRoles.length > 0 && !spec.allowedRoles.includes(role)) {
        return false;
      }
    } else if (spec.allowedRoles && spec.allowedRoles.length > 0) {
      return false;
    }
    return true;
  }

  public listDefinitions(filter?: {
    role?: ToolRole;
    runtimeKind?: RuntimeKind;
    readonlyOnly?: boolean;
  }): ToolDefinition[] {
    const out: ToolDefinition[] = [];
    for (const spec of this.tools.values()) {
      if (filter?.readonlyOnly && !spec.readonly) continue;
      if (!this.isAllowedForRole(spec.definition.name, filter?.role, filter?.runtimeKind)) {
        if (filter?.role !== undefined || filter?.runtimeKind !== undefined) {
          continue;
        }
      }
      out.push(spec.definition);
    }
    return out;
  }

  public async execute(
    name: string,
    args: Record<string, unknown>,
    execCtx: ToolExecutionContext,
  ): Promise<unknown> {
    const spec = this.tools.get(name);
    if (!spec) {
      throw new Error(`Unknown tool '${name}'`);
    }
    if (!this.isAllowedForRole(name, execCtx.role, execCtx.runtimeKind)) {
      throw new Error(
        `Tool '${name}' is not permitted for role='${execCtx.role ?? "none"}' runtime='${execCtx.runtimeKind ?? "any"}'`,
      );
    }
    return await spec.execute(args, execCtx);
  }

  public createExecutor(execCtx: ToolExecutionContext): ToolCallExecutor {
    return async (call) => this.execute(call.name, call.args, execCtx);
  }
}

// --- 3. PromptContributorRegistry ---

export type PromptSectionTier = "frozen" | "volatile";

export interface PromptContributorContext {
  agentId: string;
  projectId?: string | null;
  taskId?: string | null;
  role?: string;
  runtimeKind?: RuntimeKind;
  metadata?: Record<string, unknown>;
}

export interface PromptSection {
  id: string;
  tier: PromptSectionTier;
  order: number;
  content: string;
}

export interface PromptContributor {
  id: string;
  tier: PromptSectionTier;
  order?: number;
  contribute: (ctx: PromptContributorContext) => string | null | undefined | Promise<string | null | undefined>;
}

/**
 * Ordered frozen/volatile prompt section contributor registry.
 * Frozen sections are always ordered before volatile sections to preserve prompt cache prefixes.
 */
export class PromptContributorRegistry {
  private readonly contributors = new Map<string, { contributor: PromptContributor; seq: number }>();
  private nextSeq = 1;

  public register(contributor: PromptContributor, options?: { replace?: boolean }): () => void {
    const id = contributor.id.trim();
    if (!id) {
      throw new Error("PromptContributor id must be non-empty");
    }
    if (!options?.replace && this.contributors.has(id)) {
      throw new Error(`PromptContributor '${id}' is already registered`);
    }
    const entry = { contributor, seq: this.nextSeq++ };
    this.contributors.set(id, entry);
    return () => {
      if (this.contributors.get(id) === entry) {
        this.contributors.delete(id);
      }
    };
  }

  public unregister(id: string): boolean {
    return this.contributors.delete(id);
  }

  public list(): PromptContributor[] {
    return [...this.contributors.values()]
      .sort((a, b) => {
        const tierRankA = a.contributor.tier === "frozen" ? 0 : 1;
        const tierRankB = b.contributor.tier === "frozen" ? 0 : 1;
        if (tierRankA !== tierRankB) return tierRankA - tierRankB;
        const orderA = a.contributor.order ?? 100;
        const orderB = b.contributor.order ?? 100;
        if (orderA !== orderB) return orderA - orderB;
        return a.seq - b.seq;
      })
      .map((entry) => entry.contributor);
  }

  public async buildSections(
    ctx: PromptContributorContext,
  ): Promise<{ frozen: PromptSection[]; volatile: PromptSection[] }> {
    const frozen: PromptSection[] = [];
    const volatile: PromptSection[] = [];
    for (const contributor of this.list()) {
      const raw = await contributor.contribute(ctx);
      const content = raw?.trim();
      if (!content) continue;
      const section: PromptSection = {
        id: contributor.id,
        tier: contributor.tier,
        order: contributor.order ?? 100,
        content,
      };
      if (contributor.tier === "frozen") {
        frozen.push(section);
      } else {
        volatile.push(section);
      }
    }
    return { frozen, volatile };
  }

  public async renderPrompt(
    ctx: PromptContributorContext,
    separator = "\n\n",
  ): Promise<{ frozenText: string; volatileText: string; fullText: string }> {
    const { frozen, volatile } = await this.buildSections(ctx);
    const frozenText = frozen.map((s) => s.content).join(separator);
    const volatileText = volatile.map((s) => s.content).join(separator);
    const fullText = [frozenText, volatileText].filter(Boolean).join(separator);
    return { frozenText, volatileText, fullText };
  }
}

// --- 4. EscalationChannelRegistry ---

export interface EscalationNotificationPayload {
  id: string;
  kind: string;
  projectId?: string | null;
  missionId?: string | null;
  taskId?: string | null;
  agentId?: string | null;
  sessionId?: string | null;
  riskTier?: string;
  title: string;
  summary: string;
  state?: string;
  decision?: string | null;
  createdAt?: number;
  expiresAt?: number | null;
  [key: string]: unknown;
}

export interface EscalationChannelHandler {
  id: string;
  notify: (escalation: EscalationNotificationPayload) => void | Promise<void>;
  notifyResolved?: (
    escalation: EscalationNotificationPayload & { decision?: string | null; state?: string },
  ) => void | Promise<void>;
}

export interface EscalationChannelResult {
  channelId: string;
  ok: boolean;
  error?: string;
}

/**
 * Post-commit escalation notifier registry (UI, OS notification, webhook, etc.).
 * Channel failures are isolated so one failing channel never blocks others.
 */
export class EscalationChannelRegistry {
  private readonly channels = new Map<string, EscalationChannelHandler>();

  public register(channel: EscalationChannelHandler, options?: { replace?: boolean }): () => void {
    const id = channel.id.trim();
    if (!id) {
      throw new Error("EscalationChannel id must be non-empty");
    }
    if (!options?.replace && this.channels.has(id)) {
      throw new Error(`EscalationChannel '${id}' is already registered`);
    }
    this.channels.set(id, channel);
    return () => {
      if (this.channels.get(id) === channel) {
        this.channels.delete(id);
      }
    };
  }

  public unregister(id: string): boolean {
    return this.channels.delete(id);
  }

  public list(): EscalationChannelHandler[] {
    return [...this.channels.values()];
  }

  public async notifyAll(escalation: EscalationNotificationPayload): Promise<EscalationChannelResult[]> {
    const results: EscalationChannelResult[] = [];
    for (const channel of this.channels.values()) {
      try {
        await channel.notify(escalation);
        results.push({ channelId: channel.id, ok: true });
      } catch (err) {
        results.push({
          channelId: channel.id,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return results;
  }

  public async notifyResolvedAll(
    escalation: EscalationNotificationPayload & { decision?: string | null; state?: string },
  ): Promise<EscalationChannelResult[]> {
    const results: EscalationChannelResult[] = [];
    for (const channel of this.channels.values()) {
      if (!channel.notifyResolved) continue;
      try {
        await channel.notifyResolved(escalation);
        results.push({ channelId: channel.id, ok: true });
      } catch (err) {
        results.push({
          channelId: channel.id,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
    return results;
  }
}

// --- 5. ExecutionBackendRegistry ---

export type SandboxTier = "host_worktree" | "restricted_process" | "container" | "remote_vm" | (string & {});

export interface SandboxPrepareSpec {
  agentId: string;
  projectId?: string | null;
  taskId?: string | null;
  worktreePath: string;
  autonomyLevel?: AutonomyLevel;
  env?: Record<string, string>;
}

export interface SandboxHandle {
  id: string;
  tier: SandboxTier;
  cwd: string;
  env?: Record<string, string>;
  dispose: () => Promise<void> | void;
}

export interface SandboxProvider {
  readonly id: string;
  readonly tier: SandboxTier;
  readonly priority?: number;
  isAvailable: () => Promise<boolean> | boolean;
  prepare: (spec: SandboxPrepareSpec) => Promise<SandboxHandle>;
}

/**
 * Registry for SandboxProvider execution backend tiers (e.g. host_worktree, restricted_process, container).
 */
export class ExecutionBackendRegistry {
  private readonly providers = new Map<string, SandboxProvider>();

  public register(provider: SandboxProvider, options?: { replace?: boolean }): () => void {
    const id = provider.id.trim();
    if (!id) {
      throw new Error("SandboxProvider id must be non-empty");
    }
    if (!options?.replace && this.providers.has(id)) {
      throw new Error(`SandboxProvider '${id}' is already registered`);
    }
    this.providers.set(id, provider);
    return () => {
      if (this.providers.get(id) === provider) {
        this.providers.delete(id);
      }
    };
  }

  public unregister(id: string): boolean {
    return this.providers.delete(id);
  }

  public get(id: string): SandboxProvider | undefined {
    return this.providers.get(id);
  }

  public listByTier(tier?: SandboxTier): SandboxProvider[] {
    return [...this.providers.values()]
      .filter((p) => (tier === undefined ? true : p.tier === tier))
      .sort((a, b) => (a.priority ?? 100) - (b.priority ?? 100));
  }

  public async resolveAvailable(preferredTiers?: readonly SandboxTier[]): Promise<SandboxProvider | undefined> {
    if (preferredTiers && preferredTiers.length > 0) {
      for (const tier of preferredTiers) {
        for (const provider of this.listByTier(tier)) {
          if (await provider.isAvailable()) {
            return provider;
          }
        }
      }
      return undefined;
    }

    for (const provider of this.listByTier()) {
      if (await provider.isAvailable()) {
        return provider;
      }
    }
    return undefined;
  }
}
