import type { Context, FiberState } from "./context";

export type ServiceState = FiberState;

export interface ServiceMeta {
  readonly name: string;
  readonly inject?: readonly string[];
  readonly provide?: string;
}

export interface ServiceDescriptor<TProvided = void> {
  readonly name: string;
  readonly inject?: readonly string[];
  readonly provide?: string;
  start: (ctx: Context) => TProvided | Promise<TProvided>;
  stop?: (ctx: Context, provided: TProvided | undefined) => void | Promise<void>;
  stopSync?: (ctx: Context, provided: TProvided | undefined) => void;
}

export function defineService<TProvided = void>(descriptor: ServiceDescriptor<TProvided>): ServiceDescriptor<TProvided> {
  return descriptor;
}

/**
 * Cordis-style managed service fiber with deterministic lifecycle states
 * ("pending" -> "active" -> "disposed") and automatic Context cleanup.
 */
export abstract class Service<TConfig = void> {
  public readonly name: string;
  public readonly inject: readonly string[];
  public readonly provide?: string;
  protected readonly ctx: Context;
  protected readonly config: TConfig;
  private _state: FiberState = "pending";
  private stoppingPromise: Promise<void> | null = null;

  constructor(ctx: Context, meta: ServiceMeta, config?: TConfig) {
    this.ctx = ctx;
    this.name = meta.name;
    this.inject = meta.inject ?? [];
    this.provide = meta.provide;
    this.config = config as TConfig;
    if (this.ctx.state !== "disposed") {
      this.ctx.setState("pending");
    }
  }

  public get state(): FiberState {
    return this._state;
  }

  public get context(): Context {
    return this.ctx;
  }

  protected abstract onStart(): void | Promise<void>;

  protected onStop(): void | Promise<void> {}

  protected onStopSync(): void {}

  public async start(): Promise<void> {
    if (this._state === "active") return;
    if (this._state === "disposed" || this.ctx.disposed) {
      throw new Error(`Cannot start disposed service '${this.name}'`);
    }
    this.ctx.setState("active");
    try {
      await this.onStart();
      if (this.provide && !this.ctx.has(this.provide)) {
        this.ctx.provide(this.provide, this);
      }
      this._state = "active";
    } catch (err) {
      this._state = "disposed";
      await this.ctx.dispose().catch(() => {});
      throw err;
    }
  }

  public async stop(): Promise<void> {
    if (this.stoppingPromise) {
      return this.stoppingPromise;
    }
    if (this._state === "disposed") {
      return;
    }
    this.stoppingPromise = (async () => {
      try {
        await this.onStop();
      } finally {
        await this.ctx.dispose().catch(() => {});
        this._state = "disposed";
      }
    })();
    return this.stoppingPromise;
  }

  public stopSync(): void {
    if (this._state === "disposed") {
      return;
    }
    try {
      this.onStopSync();
    } catch {
      // Continue deterministic synchronous cleanup
    }
    try {
      this.ctx.disposeSync();
    } finally {
      this._state = "disposed";
    }
  }
}

export class DescriptorService<TProvided = void> extends Service<ServiceDescriptor<TProvided>> {
  private providedValue: TProvided | undefined;

  constructor(ctx: Context, descriptor: ServiceDescriptor<TProvided>) {
    super(
      ctx,
      {
        name: descriptor.name,
        inject: descriptor.inject,
        provide: descriptor.provide,
      },
      descriptor,
    );
  }

  protected override async onStart(): Promise<void> {
    this.providedValue = await this.config.start(this.ctx);
    if (this.provide && this.providedValue !== undefined) {
      this.ctx.provide(this.provide, this.providedValue);
    }
  }

  protected override async onStop(): Promise<void> {
    if (this.config.stop) {
      await this.config.stop(this.ctx, this.providedValue);
    }
  }

  protected override onStopSync(): void {
    if (this.config.stopSync) {
      this.config.stopSync(this.ctx, this.providedValue);
    }
  }
}
