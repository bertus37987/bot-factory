/**
 * Bounded, strictly monotonic per-topic event replay ring buffer.
 *
 * The daemon broadcasts `{ kind: "event", topic, eventType, data, seq }` frames to WS
 * subscribers with a sequence number supplied by `CommandCore.onPostCommit`. A client that
 * reconnects (or a custom frontend that polls `GET /api/events/replay`) needs to resume from
 * a cursor without silently losing events. This buffer keeps the last `maxPerTopic` events
 * per topic and answers "what happened after seq N" with either the retained events or an
 * explicit gap so the client knows it must resync from a full snapshot.
 *
 * Design constraints:
 * - Zero module-level mutable state and no timers, so unit tests and a formal model can drive
 *   `record` / `replay` / `clear` exhaustively and deterministically.
 * - Sequence numbers are global and strictly monotonic (`seq >= 1`), never reused, never
 *   decreasing, even when `clear()` is called or a caller passes an `explicitSeq`.
 * - Eviction is per topic: one busy topic cannot evict another topic's history.
 * - Two per-topic bounds, count *and* bytes. A burst of few-but-huge snapshot payloads must not
 *   grow RAM without limit just because it fits the event count, so past `maxBytesPerTopic` the
 *   oldest entries are dropped and the client is told to resync through the usual `gap`.
 */

/** A single retained event for a topic. */
export interface BufferedTopicEvent {
  /** Globally monotonic sequence number, `>= 1`. */
  readonly seq: number;
  readonly topic: string;
  readonly data: unknown;
  /** Wall-clock insertion time, metadata only; never used for ordering. */
  readonly recordedAt: number;
  /** Approximate retained cost of `data` in UTF-8 bytes, metadata only; drives the byte cap. */
  readonly byteSize: number;
}

/** Inclusive sequence range the buffer can no longer serve. */
export interface TopicReplayGap {
  readonly fromSeq: number;
  readonly toSeq: number;
}

/** Result of `replay`: either retained events, or a gap, or neither. */
export interface TopicReplayResult {
  readonly events: readonly BufferedTopicEvent[];
  readonly gap: TopicReplayGap | null;
  /** Latest seq known for the topic (0 when the topic has never been recorded). */
  readonly currentSeq: number;
}

export const DEFAULT_MAX_EVENTS_PER_TOPIC = 500;
/** 2 MiB of retained payload per topic, so 500 fat snapshots cannot pin gigabytes of RAM. */
export const DEFAULT_MAX_BYTES_PER_TOPIC = 2 * 1024 * 1024;

const UTF8_ENCODER = new TextEncoder();

function estimateByteSize(data: unknown): number {
  try {
    const json = JSON.stringify(data);
    return json === undefined ? 0 : UTF8_ENCODER.encode(json).byteLength;
  } catch {
    // Unserializable payload: charge nothing rather than drop the event.
    return 0;
  }
}

function normalizeCursor(afterSeq: number): number {
  if (!Number.isFinite(afterSeq)) return 0;
  return Math.max(Math.trunc(afterSeq), 0);
}

export class TopicEventRingBuffer {
  private readonly maxPerTopic: number;
  private readonly maxBytesPerTopic: number;
  private readonly buffers = new Map<string, BufferedTopicEvent[]>();
  private readonly topicSeq = new Map<string, number>();
  private readonly topicFirstSeq = new Map<string, number>();
  private readonly topicBytes = new Map<string, number>();
  private lastSeq = 0;

  constructor(
    maxPerTopic: number = DEFAULT_MAX_EVENTS_PER_TOPIC,
    maxBytesPerTopic: number = DEFAULT_MAX_BYTES_PER_TOPIC,
  ) {
    if (!Number.isFinite(maxPerTopic) || Math.trunc(maxPerTopic) < 1) {
      throw new Error("event_buffer_invalid_capacity");
    }
    if (!Number.isFinite(maxBytesPerTopic) || Math.trunc(maxBytesPerTopic) < 1) {
      throw new Error("event_buffer_invalid_byte_capacity");
    }
    this.maxPerTopic = Math.trunc(maxPerTopic);
    this.maxBytesPerTopic = Math.trunc(maxBytesPerTopic);
  }

  /** Maximum retained events per topic. */
  public get capacity(): number {
    return this.maxPerTopic;
  }

  /** Maximum retained payload bytes per topic. */
  public get byteCapacity(): number {
    return this.maxBytesPerTopic;
  }

  /**
   * Append an event for `topic`.
   *
   * `explicitSeq` lets a caller reuse the authoritative seq from `CommandCore`; the stored seq
   * is still `Math.max(lastSeq + 1, explicitSeq)` so the global sequence never regresses.
   */
  public record(topic: string, data: unknown, explicitSeq?: number): BufferedTopicEvent {
    if (typeof topic !== "string" || topic.length === 0) {
      throw new Error("event_buffer_topic_required");
    }
    const requested = typeof explicitSeq === "number" && Number.isFinite(explicitSeq)
      ? Math.trunc(explicitSeq)
      : null;
    const seq = requested === null ? this.lastSeq + 1 : Math.max(this.lastSeq + 1, requested);
    const event: BufferedTopicEvent = {
      seq,
      topic,
      data,
      recordedAt: Date.now(),
      byteSize: estimateByteSize(data),
    };

    this.lastSeq = seq;
    this.topicSeq.set(topic, seq);
    if (!this.topicFirstSeq.has(topic)) this.topicFirstSeq.set(topic, seq);

    let retained = this.buffers.get(topic);
    if (!retained) {
      retained = [];
      this.buffers.set(topic, retained);
    }
    retained.push(event);

    let bytes = (this.topicBytes.get(topic) ?? 0) + event.byteSize;
    while (retained.length > this.maxPerTopic) {
      const evicted = retained.shift();
      if (!evicted) break;
      bytes -= evicted.byteSize;
    }
    // Keep the newest entry even when it alone exceeds the cap: dropping it would make the
    // topic look empty while `topicSeq` still reports a newer seq.
    while (bytes > this.maxBytesPerTopic && retained.length > 1) {
      const evicted = retained.shift();
      if (!evicted) break;
      bytes -= evicted.byteSize;
    }
    this.topicBytes.set(topic, bytes);
    return event;
  }

  /** Latest global seq, or latest seq for `topic` (0 when nothing was ever recorded). */
  public getCurrentSeq(topic?: string): number {
    if (topic === undefined) return this.lastSeq;
    return this.topicSeq.get(topic) ?? 0;
  }

  /** Oldest seq still retained for `topic`, or null when nothing is retained. */
  public getOldestRetainedSeq(topic: string): number | null {
    const retained = this.buffers.get(topic);
    if (!retained || retained.length === 0) return null;
    return retained[0].seq;
  }

  /** Number of events currently retained for `topic`. */
  public getRetainedCount(topic: string): number {
    return this.buffers.get(topic)?.length ?? 0;
  }

  /** Approximate payload bytes currently retained for `topic`. */
  public getRetainedBytes(topic: string): number {
    return this.topicBytes.get(topic) ?? 0;
  }

  /** Topics that currently hold at least one retained event or a known seq. */
  public listTopics(): string[] {
    return [...this.topicSeq.keys()];
  }

  /**
   * Events for `topic` with `seq > afterSeq`, in ascending seq order.
   *
   * Sequence numbers are global, so a topic's own events are a subsequence of all seqs. The
   * replay is complete when no event *for this topic* after the cursor was dropped:
   *
   * - `afterSeq >= currentSeq` -> nothing to do: no events, no gap.
   * - Nothing retained but the topic still reports a newer seq -> every remaining event was
   *   dropped: `gap` covers `afterSeq + 1 .. currentSeq`.
   * - The retained window starts above `afterSeq + 1` *and* this topic had earlier events that
   *   are gone -> `gap` covers `afterSeq + 1 .. oldestRetainedSeq - 1`, so the client resyncs
   *   from a snapshot instead of applying an inconsistent partial stream.
   * - Otherwise (the topic's first event is still retained) -> every retained event after the
   *   cursor, contiguous by construction, and no gap.
   */
  public replay(topic: string, afterSeq: number): TopicReplayResult {
    const currentSeq = this.getCurrentSeq(topic);
    const cursor = normalizeCursor(afterSeq);
    const retained = this.buffers.get(topic) ?? [];

    if (cursor >= currentSeq) {
      return { events: [], gap: null, currentSeq };
    }

    const oldest = retained.length > 0 ? retained[0] : null;
    if (oldest === null) {
      return { events: [], gap: { fromSeq: cursor + 1, toSeq: currentSeq }, currentSeq };
    }

    if (oldest.seq > cursor + 1) {
      const firstEver = this.topicFirstSeq.get(topic);
      const nothingEvicted = firstEver === undefined || firstEver >= oldest.seq;
      if (!nothingEvicted) {
        return { events: [], gap: { fromSeq: cursor + 1, toSeq: oldest.seq - 1 }, currentSeq };
      }
    }

    return { events: retained.filter((event) => event.seq > cursor), gap: null, currentSeq };
  }

  /**
   * Drop all retained event payloads while keeping cursor bookkeeping (`topicSeq`,
   * `topicFirstSeq`) and the global sequence counter. A client that reconnects with a cursor from
   * before the clear therefore sees a `gap`, never a silently rewound sequence.
   */
  public clear(): void {
    this.buffers.clear();
    this.topicBytes.clear();
  }
}
