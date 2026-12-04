import type { MemoryFactRecord, MemoryKind } from "@bot-factory/shared";
import type { SecretScrubber } from "../config";
import type { StateDatabase } from "../db/database";

const DEFAULT_BATCH_LIMIT = 25;
const DEFAULT_STALE_FACT_MAX_AGE_MS = 30 * 24 * 60 * 60 * 1000;
const DEFAULT_POST_TURN_COOLDOWN_MS = 5_000;
const MAX_FACTS_PER_DOCUMENT = 8;

export interface DreamExtractedFact {
  entity?: string;
  factText: string;
  kind?: MemoryKind;
  isStatic?: boolean;
  confidence?: number;
}

export type DreamWorkerExtractor = (input: {
  namespace: string;
  docId: string;
  content: string;
  chunks: string[];
  existingFacts: MemoryFactRecord[];
}) => Promise<DreamExtractedFact[]> | DreamExtractedFact[];

export interface DreamingWorkerOptions {
  db: StateDatabase;
  batchLimit?: number;
  staleFactMaxAgeMs?: number;
  namespace?: string;
  extractor?: DreamWorkerExtractor;
  scrubber?: Pick<SecretScrubber, "scrub">;
  onReport?: (report: DreamingReport) => void;
  /** Returns true while any user or agent turn is active so background dreaming yields. */
  isTurnActive?: () => boolean;
  /** Returns epoch ms of the most recently finished turn for post-turn cooldown deferral. */
  getLastTurnEndedAt?: () => number;
  /** Milliseconds to wait after a turn ends before running background dreaming (default 5000). */
  postTurnCooldownMs?: number;
}

export interface DreamingRunOptions {
  namespace?: string;
  limit?: number;
  nowMs?: number;
  ignoreActivityGuard?: boolean;
}

export interface DreamingReport {
  processedDocuments: number;
  consolidatedFacts: number;
  decayedFacts: number;
  durationMs: number;
  deferred?: boolean;
  deferReason?: "active_turn" | "post_turn_cooldown";
}

interface PendingDocumentRow {
  id: string;
  namespace: string;
  content: string;
  updated_at: number;
}

export function normalizeFactKey(factText: string): string {
  return factText
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function classifyFactKind(text: string): { kind: MemoryKind; isStatic: boolean } {
  if (/^(?:prefer|preference|always|never|user prefers|style|convention)\b/i.test(text)) {
    return { kind: "preference", isStatic: true };
  }
  if (/^(?:decision|decided|stack|architecture|rule|steer|choose|chose)\b/i.test(text)) {
    return { kind: "decision", isStatic: true };
  }
  if (/^(?:completed|fixed|resolved|shipped|incident|error|warning|ran|verified)\b/i.test(text)) {
    return { kind: "episode", isStatic: false };
  }
  return { kind: "fact", isStatic: false };
}

function cleanCandidateLine(rawLine: string): string {
  return rawLine
    .replace(/^[-*•]\s*/, "")
    .replace(/^\d+\.\s*/, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function extractDeterministicFacts(input: {
  namespace: string;
  content: string;
  chunks: string[];
  existingFacts: MemoryFactRecord[];
  maxFacts?: number;
}): DreamExtractedFact[] {
  const maxFacts = Math.max(1, Math.min(20, input.maxFacts ?? MAX_FACTS_PER_DOCUMENT));
  const sources = input.chunks.length > 0 ? input.chunks : [input.content];
  const seenKeys = new Set<string>(input.existingFacts.map((fact) => normalizeFactKey(fact.factText)));
  const extracted: DreamExtractedFact[] = [];

  for (const source of sources) {
    for (const rawLine of source.split(/\r?\n/)) {
      const cleaned = cleanCandidateLine(rawLine);
      if (cleaned.length < 10 || cleaned.length > 280) continue;
      if (cleaned.startsWith("```")) continue;
      if (/^#{1,6}\s+/.test(cleaned) && !cleaned.includes(":")) continue;

      const key = normalizeFactKey(cleaned);
      if (!key || seenKeys.has(key)) continue;
      seenKeys.add(key);

      const { kind, isStatic } = classifyFactKind(cleaned);
      extracted.push({
        entity: input.namespace,
        factText: cleaned,
        kind,
        isStatic,
        confidence: isStatic ? 0.9 : 0.8,
      });

      if (extracted.length >= maxFacts) {
        return extracted;
      }
    }
  }

  if (extracted.length === 0) {
    const compactSummary = input.content.replace(/\s+/g, " ").trim().slice(0, 240);
    const key = normalizeFactKey(compactSummary);
    if (compactSummary.length >= 10 && key && !seenKeys.has(key)) {
      const { kind, isStatic } = classifyFactKind(compactSummary);
      extracted.push({
        entity: input.namespace,
        factText: compactSummary,
        kind,
        isStatic,
        confidence: 0.75,
      });
    }
  }

  return extracted;
}

export class DreamingWorker {
  private readonly db: StateDatabase;
  private readonly defaultBatchLimit: number;
  private readonly staleFactMaxAgeMs: number;
  private readonly defaultNamespace?: string;
  private readonly extractor?: DreamWorkerExtractor;
  private readonly scrubber?: Pick<SecretScrubber, "scrub">;
  private readonly onReport?: (report: DreamingReport) => void;
  private readonly isTurnActive?: () => boolean;
  private readonly getLastTurnEndedAt?: () => number;
  private readonly postTurnCooldownMs: number;
  private timer: ReturnType<typeof setInterval> | null = null;
  private runningPromise: Promise<DreamingReport> | null = null;
  private lastReport: DreamingReport | null = null;

  constructor(options: DreamingWorkerOptions) {
    this.db = options.db;
    this.defaultBatchLimit = Math.max(1, Math.min(200, Math.trunc(options.batchLimit ?? DEFAULT_BATCH_LIMIT)));
    this.staleFactMaxAgeMs = Math.max(1_000, Math.trunc(options.staleFactMaxAgeMs ?? DEFAULT_STALE_FACT_MAX_AGE_MS));
    this.defaultNamespace = options.namespace?.trim() || undefined;
    this.extractor = options.extractor;
    this.scrubber = options.scrubber;
    this.onReport = options.onReport;
    this.isTurnActive = options.isTurnActive;
    this.getLastTurnEndedAt = options.getLastTurnEndedAt;
    this.postTurnCooldownMs = Math.max(0, Math.trunc(options.postTurnCooldownMs ?? DEFAULT_POST_TURN_COOLDOWN_MS));
  }

  public getLastReport(): DreamingReport | null {
    return this.lastReport;
  }

  public async runOnce(opts?: DreamingRunOptions): Promise<DreamingReport> {
    if (this.runningPromise) {
      return this.runningPromise;
    }
    const runPromise = this.executePass(opts).finally(() => {
      this.runningPromise = null;
    });
    this.runningPromise = runPromise;
    return runPromise;
  }

  public start(intervalMs = 60_000): void {
    if (this.timer) return;
    const safeMs = Math.max(1_000, Math.trunc(intervalMs));
    this.timer = setInterval(() => {
      void this.runOnce().catch(() => {
        // Background dreaming worker is fail-open on periodic ticks.
      });
    }, safeMs);
    if (typeof this.timer.unref === "function") {
      this.timer.unref();
    }
  }

  public stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private scrubText(text: string): string {
    return this.scrubber ? this.scrubber.scrub(text) : text;
  }

  private async extractFactsForDocument(
    doc: PendingDocumentRow,
    chunks: string[],
    existingFacts: MemoryFactRecord[],
  ): Promise<DreamExtractedFact[]> {
    const offlineOnly = process.env.BOT_FACTORY_OFFLINE_MOCK === "1";
    if (!offlineOnly && this.extractor) {
      try {
        const custom = await this.extractor({
          namespace: doc.namespace,
          docId: doc.id,
          content: doc.content,
          chunks,
          existingFacts,
        });
        if (Array.isArray(custom)) {
          return custom;
        }
      } catch {
        // Fall back to deterministic offline-safe extraction.
      }
    }

    return extractDeterministicFacts({
      namespace: doc.namespace,
      content: doc.content,
      chunks,
      existingFacts,
    });
  }

  private decayStaleDynamicFacts(nowMs: number, namespace?: string): number {
    const expiredChanges = namespace
      ? (
          this.db.db
            .query(
              `UPDATE memory_facts
               SET is_forgotten = 1, is_latest = 0, forget_reason = 'expired', updated_at = ?
               WHERE namespace = ? AND is_forgotten = 0 AND forget_after IS NOT NULL AND forget_after <= ?`,
            )
            .run(nowMs, namespace, nowMs).changes
        )
      : this.db.sweepExpiredMemoryFacts();

    const cutoff = nowMs - this.staleFactMaxAgeMs;
    const staleRows = namespace
      ? (this.db.db
          .query(
            `SELECT f.id
             FROM memory_facts f
             LEFT JOIN documents d ON d.id = f.doc_id
             WHERE f.namespace = ?
               AND f.is_static = 0
               AND f.is_latest = 1
               AND f.is_forgotten = 0
               AND f.updated_at < ?
               AND (f.doc_id IS NULL OR d.id IS NULL OR (d.dream_status = 'done' AND d.updated_at < ?))
               AND NOT EXISTS (
                 SELECT 1 FROM memory_edges e WHERE e.src_id = f.id OR e.dst_id = f.id
               )`,
          )
          .all(namespace, cutoff, cutoff) as Array<{ id: string }>)
      : (this.db.db
          .query(
            `SELECT f.id
             FROM memory_facts f
             LEFT JOIN documents d ON d.id = f.doc_id
             WHERE f.is_static = 0
               AND f.is_latest = 1
               AND f.is_forgotten = 0
               AND f.updated_at < ?
               AND (f.doc_id IS NULL OR d.id IS NULL OR (d.dream_status = 'done' AND d.updated_at < ?))
               AND NOT EXISTS (
                 SELECT 1 FROM memory_edges e WHERE e.src_id = f.id OR e.dst_id = f.id
               )`,
          )
          .all(cutoff, cutoff) as Array<{ id: string }>);

    let decayedStale = 0;
    if (staleRows.length > 0) {
      const updateStmt = this.db.db.query(
        `UPDATE memory_facts
         SET is_forgotten = 1, is_latest = 0, forget_reason = 'dream_decay_stale', updated_at = ?
         WHERE id = ? AND is_forgotten = 0`,
      );
      for (const row of staleRows) {
        decayedStale += updateStmt.run(nowMs, row.id).changes;
      }
    }

    return expiredChanges + decayedStale;
  }

  private async executePass(opts?: DreamingRunOptions): Promise<DreamingReport> {
    const startedAt = Date.now();
    const nowMs = opts?.nowMs ?? startedAt;
    if (!opts?.ignoreActivityGuard) {
      if (this.isTurnActive?.()) {
        const report: DreamingReport = {
          processedDocuments: 0,
          consolidatedFacts: 0,
          decayedFacts: 0,
          durationMs: 0,
          deferred: true,
          deferReason: "active_turn",
        };
        this.lastReport = report;
        return report;
      }
      const lastEndedAt = this.getLastTurnEndedAt?.() ?? 0;
      if (this.postTurnCooldownMs > 0 && lastEndedAt > 0 && nowMs - lastEndedAt >= 0 && nowMs - lastEndedAt < this.postTurnCooldownMs) {
        const report: DreamingReport = {
          processedDocuments: 0,
          consolidatedFacts: 0,
          decayedFacts: 0,
          durationMs: 0,
          deferred: true,
          deferReason: "post_turn_cooldown",
        };
        this.lastReport = report;
        return report;
      }
    }
    const limit = Math.max(1, Math.min(200, Math.trunc(opts?.limit ?? this.defaultBatchLimit)));
    const namespace = opts?.namespace?.trim() || this.defaultNamespace;

    const pendingDocs = namespace
      ? (this.db.db
          .query(
            `SELECT id, namespace, content, updated_at
             FROM documents
             WHERE namespace = ? AND dream_status = 'pending'
             ORDER BY updated_at ASC, id ASC
             LIMIT ?`,
          )
          .all(namespace, limit) as PendingDocumentRow[])
      : (this.db.db
          .query(
            `SELECT id, namespace, content, updated_at
             FROM documents
             WHERE dream_status = 'pending'
             ORDER BY updated_at ASC, id ASC
             LIMIT ?`,
          )
          .all(limit) as PendingDocumentRow[]);

    const seenByNamespace = new Map<string, Set<string>>();
    const existingByNamespace = new Map<string, MemoryFactRecord[]>();
    const preparedDocs: Array<{ doc: PendingDocumentRow; facts: DreamExtractedFact[] }> = [];

    for (const doc of pendingDocs) {
      const chunkRows = this.db.db
        .query("SELECT text FROM chunks WHERE doc_id = ? ORDER BY position ASC")
        .all(doc.id) as Array<{ text: string }>;
      const chunks = chunkRows.map((r) => this.scrubText(r.text));

      let existingFacts = existingByNamespace.get(doc.namespace);
      let seenKeys = seenByNamespace.get(doc.namespace);
      if (!existingFacts || !seenKeys) {
        existingFacts = this.db.listLiveMemoryFacts(doc.namespace, { limit: 100 });
        existingByNamespace.set(doc.namespace, existingFacts);
        seenKeys = new Set(existingFacts.map((f) => normalizeFactKey(f.factText)));
        seenByNamespace.set(doc.namespace, seenKeys);
      }

      const rawCandidates = await this.extractFactsForDocument(
        { ...doc, content: this.scrubText(doc.content) },
        chunks,
        existingFacts,
      );

      const deduped: DreamExtractedFact[] = [];
      for (const candidate of rawCandidates) {
        const cleanText = this.scrubText(String(candidate.factText ?? "")).replace(/\s+/g, " ").trim();
        if (!cleanText) continue;
        const key = normalizeFactKey(cleanText);
        if (!key || seenKeys.has(key)) continue;
        seenKeys.add(key);
        deduped.push({
          ...candidate,
          factText: cleanText,
          entity: this.scrubText(String(candidate.entity ?? doc.namespace)).trim() || doc.namespace,
        });
      }

      preparedDocs.push({ doc, facts: deduped });
    }

    let processedDocuments = 0;
    let consolidatedFacts = 0;
    let decayedFacts = 0;

    this.db.runAtomicWrite(() => {
      const doneAt = Date.now();
      for (const entry of preparedDocs) {
        const markRes = this.db.db
          .query(
            `UPDATE documents
             SET dream_status = 'done', updated_at = ?
             WHERE id = ? AND dream_status = 'pending' AND updated_at <= ?`,
          )
          .run(doneAt, entry.doc.id, entry.doc.updated_at);

        if (markRes.changes === 0) {
          continue;
        }
        processedDocuments += 1;

        for (const fact of entry.facts) {
          const kind: MemoryKind =
            fact.kind === "fact" ||
            fact.kind === "preference" ||
            fact.kind === "decision" ||
            fact.kind === "episode"
              ? fact.kind
              : "fact";
          this.db.insertMemoryFact({
            namespace: entry.doc.namespace,
            docId: entry.doc.id,
            entity: fact.entity ?? entry.doc.namespace,
            factText: fact.factText,
            kind,
            isStatic: fact.isStatic ?? (kind === "preference" || kind === "decision"),
            confidence: fact.confidence ?? 0.85,
          });
          consolidatedFacts += 1;
        }
      }

      decayedFacts = this.decayStaleDynamicFacts(nowMs, namespace);
    });

    const report: DreamingReport = {
      processedDocuments,
      consolidatedFacts,
      decayedFacts,
      durationMs: Math.max(0, Date.now() - startedAt),
    };
    this.lastReport = report;
    this.onReport?.(report);
    return report;
  }
}
