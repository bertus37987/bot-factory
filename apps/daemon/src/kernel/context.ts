export type FiberState = "pending" | "active" | "disposed";

export type DisposeCallback = () => void | Promise<void>;

export interface ContextOptions {
  name?: string;
  parent?: Context | null;
  initialState?: FiberState;
  services?: Map<string, unknown>;
}

/**
 * Cordis-style hierarchical execution context.
 * Tracks child contexts, intervals, timeouts, and disposal hooks so everything
 * registered on a service context is deterministically cleaned up on stop.
 */
export class Context {
  public readonly name: string;
  public readonly parent: Context | null;
  private _state: FiberState;
  private readonly children = new Set<Context>();
  private readonly disposers = new Map<number, DisposeCallback>();
  private readonly timers = new Set<ReturnType<typeof setInterval>>();
  private readonly timeouts = new Set<ReturnType<typeof setTimeout>>();
  private readonly services: Map<string, unknown>;
  private nextDisposerId = 1;
  private disposingPromise: Promise<void> | null = null;

  constructor(opts?: ContextOptions) {
    this.name = opts?.name ?? "root";
    this.parent = opts?.parent ?? null;
    this._state = opts?.initialState ?? "active";
    this.services = opts?.services ?? new Map<string, unknown>();
  }

  public get state(): FiberState {
    return this._state;
  }

  public get disposed(): boolean {
    return this._state === "disposed";
  }

  public setState(state: FiberState): void {
    if (this._state === "disposed" && state !== "disposed") {
      throw new Error(`Cannot transition disposed context '${this.name}' to '${state}'`);
    }
    this._state = state;
  }

  public fork(name?: string, initialState: FiberState = "active"): Context {
    if (this._state === "disposed") {
      throw new Error(`Cannot fork disposed context '${this.name}'`);
    }
    const child = new Context({
      name: name ?? `${this.name}:child`,
      parent: this,
      initialState,
      services: this.services,
    });
    this.children.add(child);
    return child;
  }

  public provide<T>(token: string, value: T): this {
    this.services.set(token, value);
    return this;
  }

  public has(token: string): boolean {
    return this.services.has(token);
  }

  public get<T>(token: string): T | undefined {
    return this.services.get(token) as T | undefined;
  }

  public require<T>(token: string): T {
    if (!this.services.has(token)) {
      throw new Error(`Missing service dependency '${token}' in context '${this.name}'`);
    }
    return this.services.get(token) as T;
  }

  public on(event: "dispose", fn: DisposeCallback): () => void {
    if (event !== "dispose") {
      return () => {};
    }
    return this.effect(fn);
  }

  public effect(disposeFn: DisposeCallback): () => void {
    if (this._state === "disposed") {
      try {
        const res = disposeFn();
        if (res && typeof (res as Promise<void>).catch === "function") {
          void (res as Promise<void>).catch(() => {});
        }
      } catch {
        // Ignore late disposal errors
      }
      return () => {};
    }
    const id = this.nextDisposerId++;
    this.disposers.set(id, disposeFn);
    return () => {
      this.disposers.delete(id);
    };
  }

  public setInterval(fn: () => void | Promise<void>, ms: number): () => void {
    if (this._state === "disposed") {
      return () => {};
    }
    const delayMs = Math.max(10, Math.trunc(ms));
    const handle = setInterval(() => {
      if (this._state === "disposed") return;
      try {
        const res = fn();
        if (res && typeof (res as Promise<void>).catch === "function") {
          void (res as Promise<void>).catch(() => {});
        }
      } catch {
        // Never allow interval callback exceptions to crash the daemon loop
      }
    }, delayMs);
    this.timers.add(handle);
    return () => {
      if (this.timers.delete(handle)) {
        clearInterval(handle);
      }
    };
  }

  public setTimeout(fn: () => void | Promise<void>, ms: number): () => void {
    if (this._state === "disposed") {
      return () => {};
    }
    const delayMs = Math.max(0, Math.trunc(ms));
    const handle = setTimeout(() => {
      this.timeouts.delete(handle);
      if (this._state === "disposed") return;
      try {
        const res = fn();
        if (res && typeof (res as Promise<void>).catch === "function") {
          void (res as Promise<void>).catch(() => {});
        }
      } catch {
        // Never allow timeout callback exceptions to crash the daemon loop
      }
    }, delayMs);
    this.timeouts.add(handle);
    return () => {
      if (this.timeouts.delete(handle)) {
        clearTimeout(handle);
      }
    };
  }

  private clearAllTimers(): void {
    for (const handle of this.timers) {
      clearInterval(handle);
    }
    this.timers.clear();
    for (const handle of this.timeouts) {
      clearTimeout(handle);
    }
    this.timeouts.clear();
  }

  public async dispose(): Promise<void> {
    if (this.disposingPromise) {
      return this.disposingPromise;
    }
    if (this._state === "disposed") {
      return;
    }
    this.disposingPromise = (async () => {
      this._state = "disposed";
      this.parent?.children.delete(this);

      const childrenSnapshot = [...this.children].reverse();
      this.children.clear();
      for (const child of childrenSnapshot) {
        await child.dispose().catch(() => {});
      }

      this.clearAllTimers();

      const disposersSnapshot = [...this.disposers.values()].reverse();
      this.disposers.clear();
      for (const fn of disposersSnapshot) {
        try {
          await fn();
        } catch {
          // Continue tearing down remaining resources
        }
      }
    })();
    return this.disposingPromise;
  }

  public disposeSync(): void {
    if (this._state === "disposed") {
      return;
    }
    this._state = "disposed";
    this.parent?.children.delete(this);

    const childrenSnapshot = [...this.children].reverse();
    this.children.clear();
    for (const child of childrenSnapshot) {
      try {
        child.disposeSync();
      } catch {
        // Continue tearing down remaining children
      }
    }

    this.clearAllTimers();

    const disposersSnapshot = [...this.disposers.values()].reverse();
    this.disposers.clear();
    for (const fn of disposersSnapshot) {
      try {
        fn();
      } catch {
        // Continue tearing down remaining resources
      }
    }
  }
}
