import type { SubscriptionTopic } from "@bot-factory/shared";
import type { OutboxEffectRow, StateDatabase } from "../db/database";

export interface DecidedAction<TResult = unknown> {
  result: TResult;
  events: Array<{ topic: SubscriptionTopic; eventType: string; payload: unknown }>;
  effects: Array<{ effectType: string; payload: Record<string, unknown> }>;
  applyProjections: () => void;
}

export type EffectHandler = (effect: OutboxEffectRow) => Promise<void>;
export type EffectLane = "control" | "interactive" | "work";
export interface RegisterEffectOptions {
  lane?: EffectLane;
  concurrencyKey?: (eff: OutboxEffectRow) => string | null;
}
export type PostCommitListener = (topic: SubscriptionTopic, eventType: string, payload: unknown, seq: number) => void;
export type EffectGuardResult = { allow: true } | { allow: false; reason: string; retryAt?: number };
export type EffectGuard = (eff: OutboxEffectRow) => EffectGuardResult;
export type TickCallback = () => void | Promise<void>;

interface RegisteredHandler {
  handler: EffectHandler;
  lane: EffectLane;
  concurrencyKey?: (eff: OutboxEffectRow) => string | null;
}

interface RegisteredTick {
  intervalMs: number;
  fn: TickCallback;
  timer: ReturnType<typeof setInterval> | null;
  inFlight: boolean;
}

export class CommandCore {
  private readonly handlers = new Map<string, RegisteredHandler>();
  private readonly listeners = new Set<PostCommitListener>();
  private readonly effectGuards = new Set<EffectGuard>();
  private readonly ticks = new Set<RegisteredTick>();
  private readonly inFlightIds = new Set<string>();
  private readonly yieldedWorkEffectIds = new Set<string>();
  private readonly activeConcurrencyKeys = new Set<string>();
  private readonly activePromises = new Set<Promise<void>>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private workInFlightCount = 0;
  private unscopedYieldedSlots = 0;
  private completedSinceBoot = 0;
  private stopped = false;
  private nextBroadcastSeq: number;

  constructor(
    private readonly db: StateDatabase,
    private readonly maxConcurrentWork = 8,
  ) {
    this.nextBroadcastSeq = this.db.getLatestEventSeq() + 1;
  }

  public onPostCommit(listener: PostCommitListener): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  public registerEffectGuard(guard: EffectGuard): () => void {
    this.effectGuards.add(guard);
    return () => {
      this.effectGuards.delete(guard);
    };
  }

  private startTickTimer(entry: RegisteredTick): void {
    if (entry.timer) return;
    entry.timer = setInterval(() => {
      if (this.stopped || this.db.isClosed() || entry.inFlight) return;
      entry.inFlight = true;
      void Promise.resolve()
        .then(() => entry.fn())
        .catch(() => {
          // Isolate tick failures from the outbox loop
        })
        .finally(() => {
          entry.inFlight = false;
        });
    }, entry.intervalMs);
  }

  public registerTick(intervalMs: number, fn: TickCallback): () => void {
    const entry: RegisteredTick = {
      intervalMs: Math.max(10, Math.trunc(intervalMs)),
      fn,
      timer: null,
      inFlight: false,
    };
    this.ticks.add(entry);
    if (!this.stopped && this.timer !== null) {
      this.startTickTimer(entry);
    }
    return () => {
      if (entry.timer) {
        clearInterval(entry.timer);
        entry.timer = null;
      }
      this.ticks.delete(entry);
    };
  }

  public getWorkInFlightCount(): number {
    return this.workInFlightCount;
  }

  public yieldWorkSlot(effectId?: string): boolean {
    if (effectId !== undefined) {
      if (!this.inFlightIds.has(effectId) || this.yieldedWorkEffectIds.has(effectId)) {
        return false;
      }
      this.yieldedWorkEffectIds.add(effectId);
      this.workInFlightCount = Math.max(0, this.workInFlightCount - 1);
    } else {
      if (this.workInFlightCount <= 0) {
        return false;
      }
      this.unscopedYieldedSlots += 1;
      this.workInFlightCount = Math.max(0, this.workInFlightCount - 1);
    }
    if (!this.stopped && !this.db.isClosed()) {
      queueMicrotask(() => {
        this.dispatchReadyEffects();
      });
    }
    return true;
  }

  public reclaimWorkSlot(effectId?: string): boolean {
    if (effectId !== undefined) {
      if (!this.yieldedWorkEffectIds.delete(effectId)) {
        return false;
      }
      this.workInFlightCount += 1;
      return true;
    }
    if (this.unscopedYieldedSlots <= 0) {
      return false;
    }
    this.unscopedYieldedSlots -= 1;
    this.workInFlightCount += 1;
    return true;
  }

  public adjustWorkInFlight(delta: number): number {
    const d = Math.trunc(delta);
    this.workInFlightCount = Math.max(0, this.workInFlightCount + d);
    if (d < 0 && !this.stopped && !this.db.isClosed()) {
      queueMicrotask(() => {
        this.dispatchReadyEffects();
      });
    }
    return this.workInFlightCount;
  }

  public registerEffectHandler(effectType: string, handler: EffectHandler, options?: RegisterEffectOptions): void {
    this.handlers.set(effectType, {
      handler,
      lane: options?.lane ?? "work",
      concurrencyKey: options?.concurrencyKey,
    });
  }

  public commitCommand<TResult>(commandId: string, commandType: string, decide: () => DecidedAction<TResult>): TResult {
    const existing = this.db.getCommandReceipt(commandId);
    if (existing !== null) {
      return existing as TResult;
    }

    const committedEvents: Array<{ topic: SubscriptionTopic; eventType: string; payload: unknown; seq: number }> = [];
    const enqueuedEffects: Array<{ id: string; effectType: string; payload: Record<string, unknown>; createdAt: number }> =
      [];

    const result = this.db.runAtomicWrite(() => {
      const action = decide();
      action.applyProjections();

      for (const evt of action.events) {
        const { seq } = this.db.appendEvent(evt.topic, evt.eventType, evt.payload);
        committedEvents.push({ ...evt, seq });
      }
      for (const eff of action.effects) {
        const id = this.db.enqueueOutboxEffect(eff.effectType, eff.payload);
        enqueuedEffects.push({ id, effectType: eff.effectType, payload: eff.payload, createdAt: Date.now() });
      }

      this.db.saveCommandReceipt(commandId, commandType, action.result);
      return action.result;
    });

    for (const evt of committedEvents) {
      this.fanoutEvent(evt.topic, evt.eventType, evt.payload, this.allocateBroadcastSeq(evt.seq));
    }

    // Immediate out-of-band dispatch for control-lane effects (e.g. bot.abort, permission.respond)
    for (const eff of enqueuedEffects) {
      const reg = this.handlers.get(eff.effectType);
      if (reg?.lane === "control") {
        this.tryDispatchImmediateControl(eff, reg);
      }
    }

    this.dispatchReadyEffects();
    return result;
  }

  public nextBroadcastSeqNumber(): number {
    return this.allocateBroadcastSeq();
  }

  private allocateBroadcastSeq(persistedSeq?: number): number {
    const seq = persistedSeq !== undefined && persistedSeq >= this.nextBroadcastSeq ? persistedSeq : this.nextBroadcastSeq;
    this.nextBroadcastSeq = seq + 1;
    return seq;
  }

  private fanoutEvent(topic: SubscriptionTopic, eventType: string, payload: unknown, seq: number): void {
    for (const listener of this.listeners) {
      try {
        listener(topic, eventType, payload, seq);
      } catch {
        // Never break post-commit fan-out
      }
    }
  }

  public emitDirectEvent(topic: SubscriptionTopic, eventType: string, payload: unknown): number {
    const { seq } = this.db.runAtomicWrite(() => this.db.appendEvent(topic, eventType, payload));
    const broadcastSeq = this.allocateBroadcastSeq(seq);
    this.fanoutEvent(topic, eventType, payload, broadcastSeq);
    return broadcastSeq;
  }

  public emitEphemeralEvent(topic: SubscriptionTopic, eventType: string, payload: Record<string, unknown>): void {
    this.fanoutEvent(topic, eventType, payload, this.allocateBroadcastSeq());
  }

  public startOutboxWorker(intervalMs = 250): void {
    this.stopped = false;
    if (!this.timer) {
      this.timer = setInterval(() => {
        this.dispatchReadyEffects();
      }, intervalMs);
    }
    for (const entry of this.ticks) {
      this.startTickTimer(entry);
    }
  }

  public stopOutboxWorker(): void {
    this.stopped = true;
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    for (const entry of this.ticks) {
      if (entry.timer) {
        clearInterval(entry.timer);
        entry.timer = null;
      }
    }
  }

  public async drainOutboxOnce(): Promise<number> {
    if (this.stopped || this.db.isClosed()) return 0;
    const startCompleted = this.completedSinceBoot;
    while (!this.stopped && !this.db.isClosed()) {
      const launched = this.dispatchReadyEffects();
      if (this.activePromises.size === 0) {
        if (launched === 0) break;
        continue;
      }
      await Promise.allSettled([...this.activePromises]);
    }
    return this.completedSinceBoot - startCompleted;
  }

  private resolveConcurrencyKey(reg: RegisteredHandler, eff: OutboxEffectRow): string | null {
    if (!reg.concurrencyKey) return null;
    const key = reg.concurrencyKey(eff);
    return key ? key : null;
  }

  private tryDispatchImmediateControl(
    enqueued: { id: string; effectType: string; payload: Record<string, unknown>; createdAt: number },
    reg: RegisteredHandler,
  ): void {
    if (this.stopped || this.db.isClosed() || this.inFlightIds.has(enqueued.id)) return;
    const preview: OutboxEffectRow = {
      id: enqueued.id,
      effectType: enqueued.effectType,
      payload: enqueued.payload,
      status: "pending",
      attempts: 0,
      nextAttemptAt: enqueued.createdAt,
      epoch: this.db.epoch,
      lastError: null,
      createdAt: enqueued.createdAt,
    };
    const key = this.resolveConcurrencyKey(reg, preview);
    if (key !== null && this.activeConcurrencyKeys.has(key)) {
      return;
    }
    const claimed = this.db.claimOutboxEffectById(enqueued.id);
    if (!claimed) return;
    this.launchClaimedEffect(claimed, reg, key);
  }

  public async waitForIdle(timeoutMs = 3000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (this.activePromises.size > 0 && Date.now() < deadline) {
      await Promise.race([
        Promise.allSettled([...this.activePromises]),
        new Promise<void>((r) => setTimeout(r, Math.max(10, deadline - Date.now()))),
      ]);
    }
  }

  private lastPruneAt = 0;

  private dispatchReadyEffects(): number {
    if (this.stopped || this.db.isClosed()) return 0;
    const now = Date.now();
    if (now - this.lastPruneAt >= 10 * 60_000) {
      this.lastPruneAt = now;
      try {
        this.db.pruneOldOperationalRows();
      } catch {
        // Best-effort operational pruning
      }
    }
    const scanLimit = Math.max(256, this.maxConcurrentWork * 32);
    const pending = this.db.listPendingOutboxEffects(scanLimit);
    let launched = 0;
    const skippedKeys = new Set<string>();

    for (const candidate of pending) {
      if (this.stopped || this.db.isClosed()) break;
      if (this.inFlightIds.has(candidate.id)) continue;

      const reg = this.handlers.get(candidate.effectType);
      if (!reg) {
        const claimed = this.db.claimOutboxEffectById(candidate.id);
        if (claimed) {
          this.db.settleOutboxEffect(claimed.id, "dead_letter", `No handler for effect ${claimed.effectType}`);
          this.notifyDeadLetter(claimed, `No handler for effect ${claimed.effectType}`);
        }
        continue;
      }

      if (reg.lane === "work" && this.workInFlightCount >= this.maxConcurrentWork) {
        continue;
      }

      const key = this.resolveConcurrencyKey(reg, candidate);
      if (key !== null && (this.activeConcurrencyKeys.has(key) || skippedKeys.has(key))) {
        skippedKeys.add(key);
        continue;
      }

      if (reg.lane !== "control" && this.effectGuards.size > 0) {
        let blocked: { reason: string; retryAt?: number } | null = null;
        for (const guard of this.effectGuards) {
          try {
            const verdict = guard(candidate);
            if (!verdict.allow) {
              blocked = { reason: verdict.reason, retryAt: verdict.retryAt };
              break;
            }
          } catch (err) {
            blocked = {
              reason: `effect_guard_error:${err instanceof Error ? err.message : String(err)}`,
            };
            break;
          }
        }
        if (blocked) {
          const nextAttemptAt = blocked.retryAt ?? Date.now() + 15_000;
          try {
            this.db.settleOutboxEffect(candidate.id, "pending", blocked.reason, nextAttemptAt);
          } catch {
            // Teardown / quarantine race
          }
          continue;
        }
      }

      const claimed = this.db.claimOutboxEffectById(candidate.id);
      if (!claimed) continue;

      this.launchClaimedEffect(claimed, reg, key);
      launched += 1;
    }

    return launched;
  }

  private notifyDeadLetter(eff: OutboxEffectRow, reason: string): void {
    try {
      const projectId = typeof eff.payload.projectId === "string" ? eff.payload.projectId : undefined;
      const agentId = typeof eff.payload.agentId === "string" ? eff.payload.agentId : undefined;
      this.db.runAtomicWrite(() => {
        this.db.addInboxNotice(
          "action",
          `Background job '${eff.effectType}' moved to dead-letter after retries: ${reason.slice(0, 120)}`,
          { projectId, agentId },
        );
      });
    } catch {
      // Best-effort dead-letter notification
    }
  }

  private launchClaimedEffect(eff: OutboxEffectRow, reg: RegisteredHandler, concurrencyKey: string | null): void {
    this.inFlightIds.add(eff.id);
    if (concurrencyKey !== null) {
      this.activeConcurrencyKeys.add(concurrencyKey);
    }
    if (reg.lane === "work") {
      this.workInFlightCount += 1;
    }

    const promise = this.executeClaimedEffect(eff, reg, concurrencyKey).finally(() => {
      this.inFlightIds.delete(eff.id);
      if (concurrencyKey !== null) {
        this.activeConcurrencyKeys.delete(concurrencyKey);
      }
      const wasYielded = this.yieldedWorkEffectIds.delete(eff.id);
      if (reg.lane === "work" && !wasYielded) {
        this.workInFlightCount = Math.max(0, this.workInFlightCount - 1);
      }
      this.activePromises.delete(promise);
      if (!this.stopped && !this.db.isClosed()) {
        queueMicrotask(() => {
          this.dispatchReadyEffects();
        });
      }
    });

    this.activePromises.add(promise);
  }

  private async executeClaimedEffect(
    eff: OutboxEffectRow,
    reg: RegisteredHandler,
    _concurrencyKey: string | null,
  ): Promise<void> {
    try {
      await reg.handler(eff);
      if (!this.stopped && !this.db.isClosed()) {
        try {
          this.db.settleOutboxEffect(eff.id, "done");
          this.completedSinceBoot += 1;
        } catch {
          // Teardown / quarantine race
        }
      }
    } catch (err) {
      if (this.stopped || this.db.isClosed()) return;
      const msg = err instanceof Error ? err.message : String(err);
      try {
        if (eff.attempts >= 3) {
          this.db.settleOutboxEffect(eff.id, "dead_letter", msg);
          this.notifyDeadLetter(eff, msg);
        } else {
          const backoffMs = Math.min(30_000, 1000 * 2 ** eff.attempts);
          this.db.settleOutboxEffect(eff.id, "pending", msg, Date.now() + backoffMs);
        }
      } catch {
        // Teardown / quarantine race
      }
    }
  }
}
