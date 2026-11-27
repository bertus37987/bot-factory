import { Context, type FiberState } from "./context";
import {
  CommandRegistry,
  EscalationChannelRegistry,
  ExecutionBackendRegistry,
  PromptContributorRegistry,
  ToolRegistry,
} from "./registries";
import { DescriptorService, Service, type ServiceDescriptor } from "./service";

export type ServiceFactory<TConfig = void> = (ctx: Context) => Service<TConfig>;
export type RegistrableService<TProvided = unknown> =
  | Service<unknown>
  | ServiceDescriptor<TProvided>
  | ServiceFactory<unknown>;

export interface RegisteredServiceInfo {
  name: string;
  state: FiberState;
  inject: readonly string[];
  provide?: string;
}

/**
 * Cordis-style DaemonKernel managing root Context, typed extension registries,
 * topological service dependency ordering (inject/provide), and deterministic
 * async + synchronous reverse-order shutdown for Windows daemon termination.
 */
export class DaemonKernel<TCommandContext = unknown> {
  public readonly ctx: Context;
  public readonly commands: CommandRegistry<TCommandContext>;
  public readonly tools: ToolRegistry;
  public readonly prompts: PromptContributorRegistry;
  public readonly escalations: EscalationChannelRegistry;
  public readonly backends: ExecutionBackendRegistry;

  private readonly services = new Map<string, Service<unknown>>();
  private readonly registrationOrder: string[] = [];
  private readonly startedOrder: string[] = [];
  private stoppingPromise: Promise<void> | null = null;

  constructor(rootName = "daemon-kernel") {
    this.ctx = new Context({ name: rootName });
    this.commands = new CommandRegistry<TCommandContext>();
    this.tools = new ToolRegistry();
    this.prompts = new PromptContributorRegistry();
    this.escalations = new EscalationChannelRegistry();
    this.backends = new ExecutionBackendRegistry();

    this.ctx.provide("kernel", this);
    this.ctx.provide("kernel.commands", this.commands);
    this.ctx.provide("kernel.tools", this.tools);
    this.ctx.provide("kernel.prompts", this.prompts);
    this.ctx.provide("kernel.escalations", this.escalations);
    this.ctx.provide("kernel.backends", this.backends);
  }

  public provide<T>(token: string, value: T): this {
    this.ctx.provide(token, value);
    return this;
  }

  public register<TProvided = unknown>(entry: RegistrableService<TProvided>): this {
    let instance: Service<unknown>;
    if (entry instanceof Service) {
      instance = entry;
    } else if (typeof entry === "function") {
      instance = entry(this.ctx.fork("service"));
    } else {
      instance = new DescriptorService(
        this.ctx.fork(entry.name, "pending"),
        entry as ServiceDescriptor<unknown>,
      );
    }

    if (this.services.has(instance.name)) {
      throw new Error(`Service '${instance.name}' is already registered on DaemonKernel`);
    }
    this.services.set(instance.name, instance);
    this.registrationOrder.push(instance.name);
    return this;
  }

  public getService<T = unknown>(nameOrToken: string): T | undefined {
    const fromCtx = this.ctx.get<T>(nameOrToken);
    if (fromCtx !== undefined) return fromCtx;
    return this.services.get(nameOrToken) as T | undefined;
  }

  public getFiberState(name: string): FiberState | undefined {
    return this.services.get(name)?.state;
  }

  public listServices(): RegisteredServiceInfo[] {
    return this.registrationOrder
      .map((name) => this.services.get(name))
      .filter((svc): svc is Service<unknown> => svc !== undefined)
      .map((svc) => ({
        name: svc.name,
        state: svc.state,
        inject: svc.inject,
        provide: svc.provide,
      }));
  }

  private resolveStartupOrder(): Service<unknown>[] {
    const tokenToProviderName = new Map<string, string>();
    for (const name of this.registrationOrder) {
      const svc = this.services.get(name);
      if (!svc) continue;
      tokenToProviderName.set(svc.name, svc.name);
      if (svc.provide) {
        if (tokenToProviderName.has(svc.provide) && tokenToProviderName.get(svc.provide) !== svc.name) {
          throw new Error(
            `Duplicate service token '${svc.provide}' provided by '${tokenToProviderName.get(svc.provide)}' and '${svc.name}'`,
          );
        }
        tokenToProviderName.set(svc.provide, svc.name);
      }
    }

    const visitState = new Map<string, "visiting" | "visited">();
    const ordered: Service<unknown>[] = [];

    const visit = (serviceName: string, stack: string[]) => {
      const state = visitState.get(serviceName);
      if (state === "visited") return;
      if (state === "visiting") {
        const cycle = [...stack, serviceName].join(" -> ");
        throw new Error(`Circular service dependency detected: ${cycle}`);
      }

      const svc = this.services.get(serviceName);
      if (!svc) {
        throw new Error(`Unknown service '${serviceName}'`);
      }

      visitState.set(serviceName, "visiting");
      for (const dep of svc.inject) {
        const providerName = tokenToProviderName.get(dep);
        if (providerName) {
          if (providerName !== serviceName) {
            visit(providerName, [...stack, serviceName]);
          }
          continue;
        }
        if (this.ctx.has(dep)) {
          continue;
        }
        throw new Error(`Service '${serviceName}' requires missing dependency '${dep}'`);
      }
      visitState.set(serviceName, "visited");
      ordered.push(svc);
    };

    for (const name of this.registrationOrder) {
      visit(name, []);
    }

    return ordered;
  }

  public async startAll(): Promise<void> {
    if (this.ctx.disposed) {
      throw new Error("Cannot startAll() on a disposed DaemonKernel");
    }
    this.stoppingPromise = null;
    const ordered = this.resolveStartupOrder();
    for (const svc of ordered) {
      if (svc.state === "active") continue;
      try {
        await svc.start();
        if (!this.ctx.has(svc.name)) {
          this.ctx.provide(svc.name, svc);
        }
        if (!this.startedOrder.includes(svc.name)) {
          this.startedOrder.push(svc.name);
        }
      } catch (err) {
        await this.stopAll().catch(() => {});
        throw err;
      }
    }
  }

  public async stopAll(): Promise<void> {
    if (this.stoppingPromise) {
      return this.stoppingPromise;
    }
    this.stoppingPromise = (async () => {
      const toStopNames =
        this.startedOrder.length > 0 ? [...this.startedOrder].reverse() : [...this.registrationOrder].reverse();
      this.startedOrder.length = 0;

      for (const name of toStopNames) {
        const svc = this.services.get(name);
        if (!svc) continue;
        try {
          await svc.stop();
        } catch {
          // Continue reverse-order shutdown across all remaining services
        }
      }

      for (const name of [...this.registrationOrder].reverse()) {
        const svc = this.services.get(name);
        if (svc && svc.state !== "disposed") {
          try {
            await svc.stop();
          } catch {
            // Continue cleanup
          }
        }
      }

      await this.ctx.dispose().catch(() => {});
    })();
    return this.stoppingPromise;
  }

  public shutdownSync(): void {
    const toStopNames =
      this.startedOrder.length > 0 ? [...this.startedOrder].reverse() : [...this.registrationOrder].reverse();
    this.startedOrder.length = 0;

    for (const name of toStopNames) {
      const svc = this.services.get(name);
      if (!svc) continue;
      try {
        svc.stopSync();
      } catch {
        // Continue reverse-order sync shutdown
      }
    }

    for (const name of [...this.registrationOrder].reverse()) {
      const svc = this.services.get(name);
      if (svc && svc.state !== "disposed") {
        try {
          svc.stopSync();
        } catch {
          // Continue cleanup
        }
      }
    }

    this.ctx.disposeSync();
  }
}
