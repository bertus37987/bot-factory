/**
 * Frame-coalescing buffer for high-frequency WebSocket streaming deltas (Audit G-05).
 *
 * Instead of invoking React setState on every single model token chunk, chunks accumulate
 * in plain memory and flush at most once per animation frame (or 16ms fallback). Explicit
 * clear calls discard buffered chunks for a completed turn so a pending frame can never
 * resurrect stale streaming text after the final committed message lands.
 */

export interface DeltaFlushBatch {
  chatText: string;
  chatThought: string;
  botText: Record<string, string>;
  botThought: Record<string, string>;
}

export interface DeltaScheduler {
  schedule: (cb: () => void) => number;
  cancel: (handle: number) => void;
}

const defaultScheduler: DeltaScheduler = {
  schedule: (cb) => {
    if (typeof globalThis.requestAnimationFrame === "function") {
      return globalThis.requestAnimationFrame(cb);
    }
    return Number(setTimeout(cb, 16));
  },
  cancel: (handle) => {
    if (typeof globalThis.cancelAnimationFrame === "function") {
      globalThis.cancelAnimationFrame(handle);
      return;
    }
    clearTimeout(handle);
  },
};

export class DeltaCoalescer {
  private pendingChatText = "";
  private pendingChatThought = "";
  private pendingBotText = new Map<string, string>();
  private pendingBotThought = new Map<string, string>();
  private scheduledHandle: number | null = null;

  constructor(
    private readonly onFlush: (batch: DeltaFlushBatch) => void,
    private readonly scheduler: DeltaScheduler = defaultScheduler,
  ) {}

  private ensureScheduled(): void {
    if (this.scheduledHandle !== null) return;
    this.scheduledHandle = this.scheduler.schedule(() => {
      this.scheduledHandle = null;
      this.flushNow();
    });
  }

  public pushChatText(chunk: string): void {
    if (!chunk) return;
    this.pendingChatText += chunk;
    this.ensureScheduled();
  }

  public pushChatThought(chunk: string): void {
    if (!chunk) return;
    this.pendingChatThought += chunk;
    this.ensureScheduled();
  }

  public pushBotText(agentId: string, chunk: string): void {
    if (!chunk) return;
    this.pendingBotText.set(agentId, (this.pendingBotText.get(agentId) ?? "") + chunk);
    this.ensureScheduled();
  }

  public pushBotThought(agentId: string, chunk: string): void {
    if (!chunk) return;
    this.pendingBotThought.set(agentId, (this.pendingBotThought.get(agentId) ?? "") + chunk);
    this.ensureScheduled();
  }

  /** Discard pending Main Chat chunks when a final assistant chat.message commits. */
  public clearChat(): void {
    this.pendingChatText = "";
    this.pendingChatThought = "";
  }

  /** Discard pending bot chunks when a final timeline.item commits. */
  public clearBot(agentId: string, kind: "all" | "thought" = "all"): void {
    this.pendingBotThought.delete(agentId);
    if (kind === "all") {
      this.pendingBotText.delete(agentId);
    }
  }

  public flushNow(): void {
    if (this.scheduledHandle !== null) {
      this.scheduler.cancel(this.scheduledHandle);
      this.scheduledHandle = null;
    }
    if (
      !this.pendingChatText &&
      !this.pendingChatThought &&
      this.pendingBotText.size === 0 &&
      this.pendingBotThought.size === 0
    ) {
      return;
    }

    const batch: DeltaFlushBatch = {
      chatText: this.pendingChatText,
      chatThought: this.pendingChatThought,
      botText: Object.fromEntries(this.pendingBotText),
      botThought: Object.fromEntries(this.pendingBotThought),
    };
    this.pendingChatText = "";
    this.pendingChatThought = "";
    this.pendingBotText.clear();
    this.pendingBotThought.clear();

    this.onFlush(batch);
  }

  public cancel(): void {
    if (this.scheduledHandle !== null) {
      this.scheduler.cancel(this.scheduledHandle);
      this.scheduledHandle = null;
    }
    this.pendingChatText = "";
    this.pendingChatThought = "";
    this.pendingBotText.clear();
    this.pendingBotThought.clear();
  }
}
