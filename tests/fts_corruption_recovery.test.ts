import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { closeSync, mkdtempSync, openSync, readSync, rmSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newId, type TimelineItem } from "@bot-factory/shared";
import { CommandCore } from "../apps/daemon/src/core/commandCore";
import { StateDatabase } from "../apps/daemon/src/db/database";

setDefaultTimeout(30_000);

const tempDirs: string[] = [];
const openDbs: StateDatabase[] = [];

function makeTempDir(prefix = "bf-fts-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeMessage(id: string, content: string, seq = 0): TimelineItem {
  return {
    id,
    sessionId: "ses_fts_test",
    agentId: "agt_fts_test",
    seq,
    kind: "message",
    role: "assistant",
    content,
    createdAt: Date.now(),
  };
}

function seedSession(db: StateDatabase): void {
  const now = Date.now();
  db.upsertAgent({
    id: "agt_fts_test",
    projectId: null,
    parentAgentId: null,
    scope: "global",
    name: "FTS Test Agent",
    runtimeType: "native_http",
    provider: "mistral-hosted",
    model: "mistral-large-4",
    status: "idle",
    worktreePath: null,
    worktreeBranch: null,
    pid: null,
    activeSessionId: null,
    lastSummary: "",
    updatedAt: now,
  });
  db.createSession({
    id: "ses_fts_test",
    agentId: "agt_fts_test",
    parentSessionId: null,
    systemPrompt: "frozen",
    systemPromptHash: "hash_fts",
    generation: 1,
    tokenIn: 0,
    tokenOut: 0,
    status: "active",
    createdAt: now,
    updatedAt: now,
  });
}

/**
 * Corrupt only the `messages_fts_data` shadow-table root page on disk so canonical
 * tables remain intact while any FTS5 trigger update raises SQLITE_CORRUPT.
 */
function corruptMessagesFtsDataPage(dbPath: string, db: StateDatabase): void {
  const pageSizeRow = db.db.query("PRAGMA page_size").get() as { page_size: number };
  const rootRow = db.db
    .query("SELECT rootpage FROM sqlite_master WHERE name = 'messages_fts_data'")
    .get() as { rootpage: number } | null;
  if (!rootRow || rootRow.rootpage <= 1) {
    throw new Error("Could not locate messages_fts_data root page");
  }
  db.db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
  db.close();

  const offset = (rootRow.rootpage - 1) * pageSizeRow.page_size;
  const garbage = Buffer.alloc(64, 0xff);
  const fd = openSync(dbPath, "r+");
  try {
    writeSync(fd, garbage, 0, garbage.length, offset);
  } finally {
    closeSync(fd);
  }
}

/**
 * Corrupt bytes inside the FTS5 inverted-index blob payload of `messages_fts_data`
 * without damaging the SQLite b-tree header, so FTS5 stays droppable and recoverable
 * on boot via rebuild or drop+recreate.
 */
function corruptMessagesFtsInvertedIndexTerm(dbPath: string, db: StateDatabase, needle: string): void {
  const pageSizeRow = db.db.query("PRAGMA page_size").get() as { page_size: number };
  const rootRow = db.db
    .query("SELECT rootpage FROM sqlite_master WHERE name = 'messages_fts_data'")
    .get() as { rootpage: number } | null;
  if (!rootRow || rootRow.rootpage <= 1) {
    throw new Error("Could not locate messages_fts_data root page");
  }
  db.db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
  db.close();

  const pageOffset = (rootRow.rootpage - 1) * pageSizeRow.page_size;
  const pageBuf = Buffer.alloc(pageSizeRow.page_size);
  const fd = openSync(dbPath, "r+");
  try {
    readSync(fd, pageBuf, 0, pageSizeRow.page_size, pageOffset);
    const idx = pageBuf.indexOf(Buffer.from(needle, "utf8"));
    if (idx < 0) {
      throw new Error(`Could not locate FTS5 term '${needle}' in messages_fts_data page`);
    }
    const replacement = Buffer.alloc(needle.length, 0x5a); // "ZZZZ..."
    writeSync(fd, replacement, 0, replacement.length, pageOffset + idx);
  } finally {
    closeSync(fd);
  }
}

afterEach(() => {
  while (openDbs.length > 0) {
    try {
      openDbs.pop()?.close();
    } catch {
      // best-effort
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (!dir) continue;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Windows handle release delay
    }
  }
});

describe("FTS5 derived-index corruption resilience (Invariant 5)", () => {
  it("detaches corrupt FTS5 triggers on physical shadow root-page corruption and keeps canonical writes alive across restart", () => {
    const dir = makeTempDir();
    const dbPath = join(dir, "state.db");

    const db1 = new StateDatabase(dbPath);
    openDbs.push(db1);
    seedSession(db1);
    db1.runAtomicWrite(() => {
      db1.appendMessage(makeMessage("msg_seed_1", "Initial canonical message before corruption"));
    });

    corruptMessagesFtsDataPage(dbPath, db1);

    // Reopen with physically corrupted messages_fts_data root page.
    const db2 = new StateDatabase(dbPath);
    openDbs.push(db2);

    // Canonical write hits SQLITE_CORRUPT inside trg_messages_ai -> must detach FTS and succeed!
    db2.runAtomicWrite(() => {
      db2.appendMessage(makeMessage("msg_after_corrupt", "Canonical write survives FTS5 corruption"));
    });

    expect(db2.isFtsStale()).toBe(true);
    expect(db2.isQuarantined()).toBe(false);
    expect(db2.getMessage("msg_after_corrupt")?.content).toBe("Canonical write survives FTS5 corruption");

    // Subsequent canonical writes continue to succeed normally.
    db2.runAtomicWrite(() => {
      db2.appendMessage(makeMessage("msg_second_write", "Second write also succeeds cleanly"));
    });
    expect(db2.getMessage("msg_second_write")?.content).toBe("Second write also succeeds cleanly");

    // LIKE fallback still finds rows while FTS is detached.
    const fallbackHits = db2.searchMessages("survives FTS5");
    expect(fallbackHits.map((m) => m.id)).toContain("msg_after_corrupt");
    db2.close();

    // Restarting with physically damaged shadow b-tree stays safely detached (no crash, no quarantine).
    const db3 = new StateDatabase(dbPath);
    openDbs.push(db3);
    expect(db3.isQuarantined()).toBe(false);
    expect(db3.searchMessages("survives FTS5").map((m) => m.id)).toContain("msg_after_corrupt");
    db3.runAtomicWrite(() => {
      db3.appendMessage(makeMessage("msg_post_restart", "Canonical write after restart still works"));
    });
    expect(db3.getMessage("msg_post_restart")?.content).toBe("Canonical write after restart still works");
  });

  it("rebuilds FTS5 cleanly on next boot after detach/payload corruption and indexes rows written while stale", () => {
    const dir = makeTempDir();
    const dbPath = join(dir, "state.db");

    const db1 = new StateDatabase(dbPath);
    openDbs.push(db1);
    seedSession(db1);
    db1.runAtomicWrite(() => {
      db1.appendMessage(makeMessage("msg_payload_seed", "Seed row containing uniquetoken before damage"));
    });

    // Corrupt only the inverted-index term bytes inside messages_fts_data (b-tree header intact).
    corruptMessagesFtsInvertedIndexTerm(dbPath, db1, "uniquetoken");

    const db2 = new StateDatabase(dbPath);
    openDbs.push(db2);
    // Detach triggers (simulating runtime FTS failure) and write canonical rows while stale.
    db2.detachFtsTriggers();
    db2.runAtomicWrite(() => {
      db2.appendMessage(makeMessage("msg_payload_after", "Canonical message written during FTS damage"));
    });
    expect(db2.isFtsStale()).toBe(true);
    expect(db2.isQuarantined()).toBe(false);
    expect(db2.getMessage("msg_payload_after")?.content).toBe("Canonical message written during FTS damage");
    db2.close();

    // Next boot recovers FTS5 from canonical rows and clears fts_stale.
    const db3 = new StateDatabase(dbPath);
    openDbs.push(db3);
    expect(db3.isFtsStale()).toBe(false);
    expect(db3.isQuarantined()).toBe(false);
    expect(db3.searchMessages("uniquetoken").map((m) => m.id)).toContain("msg_payload_seed");
    expect(db3.searchMessages("during FTS damage").map((m) => m.id)).toContain("msg_payload_after");

    // New writes work with rebuilt FTS triggers active.
    db3.runAtomicWrite(() => {
      db3.appendMessage(makeMessage("msg_post_repair", "Fresh post-repair indexed message"));
    });
    expect(db3.isFtsStale()).toBe(false);
    expect(db3.searchMessages("post-repair").map((m) => m.id)).toContain("msg_post_repair");
  });

  it("does not emit duplicate events or outbox effects when CommandCore retries after FTS detach", () => {
    const dir = makeTempDir();
    const dbPath = join(dir, "state.db");

    const db1 = new StateDatabase(dbPath);
    openDbs.push(db1);
    seedSession(db1);
    db1.runAtomicWrite(() => {
      db1.appendMessage(makeMessage("msg_core_seed", "Seed row for CommandCore retry test"));
    });
    corruptMessagesFtsDataPage(dbPath, db1);

    const db2 = new StateDatabase(dbPath);
    openDbs.push(db2);
    const core = new CommandCore(db2);
    const seenEvents: Array<{ topic: string; eventType: string; seq: number }> = [];
    core.onPostCommit((topic, eventType, _payload, seq) => {
      seenEvents.push({ topic, eventType, seq });
    });

    const msgId = newId("msg");
    core.commitCommand("cmd_fts_retry_1", "chat.send", () => ({
      result: { ok: true, msgId },
      applyProjections: () => {
        db2.appendMessage(makeMessage(msgId, "Committed via CommandCore across FTS detach"));
      },
      events: [{ topic: "chat:meta", eventType: "timeline.item", payload: { id: msgId } }],
      effects: [{ effectType: "test.noop", payload: { id: msgId } }],
    }));

    expect(db2.isFtsStale()).toBe(true);
    expect(db2.isQuarantined()).toBe(false);
    expect(db2.getMessage(msgId)?.content).toBe("Committed via CommandCore across FTS detach");
    expect(seenEvents).toHaveLength(1);

    const effectCount = db2.db
      .query("SELECT COUNT(*) AS c FROM outbox_effects WHERE effect_type = 'test.noop'")
      .get() as { c: number };
    expect(effectCount.c).toBe(1);
  });

  it("still quarantines when corruption persists after FTS detach, and appendMessage respects assertWritable()", () => {
    const dir = makeTempDir();
    const dbPath = join(dir, "state.db");

    const db = new StateDatabase(dbPath);
    openDbs.push(db);
    seedSession(db);
    db.detachFtsTriggers();

    expect(() =>
      db.runAtomicWrite(() => {
        const err = new Error("database disk image is malformed") as Error & { code?: string };
        err.code = "SQLITE_CORRUPT";
        throw err;
      }),
    ).toThrow(/malformed/i);

    expect(() => db.appendMessage(makeMessage("msg_blocked", "should fail"))).toThrow(/quarantined/i);
    expect(db.isQuarantined()).toBe(true);
  });

  it("detaches FTS on read-time FTS corruption, sanitizes FTS operators, and escapes LIKE wildcards", () => {
    const dir = makeTempDir();
    const dbPath = join(dir, "state.db");

    const db1 = new StateDatabase(dbPath);
    openDbs.push(db1);
    seedSession(db1);
    db1.runAtomicWrite(() => {
      db1.appendMessage(makeMessage("msg_1", "Discount is 50% today"));
      db1.appendMessage(makeMessage("msg_2", "We have 50 items in stock"));
      db1.appendMessage(makeMessage("msg_3", "Literal a_b token here"));
      db1.appendMessage(makeMessage("msg_4", "Word axb not underscore"));
      db1.appendMessage(makeMessage("msg_5", "note about search operators"));
    });

    // FTS5 operator input does not throw syntax errors.
    expect(() => db1.searchMessages("note AND")).not.toThrow();
    expect(() => db1.searchMessages("(((")).not.toThrow();

    // Corrupt messages_fts_data and trigger a read-only search -> must detach & fall back to LIKE.
    corruptMessagesFtsDataPage(dbPath, db1);
    const db2 = new StateDatabase(dbPath);
    openDbs.push(db2);
    expect(db2.isFtsStale()).toBe(false);

    const hits = db2.searchMessages("Discount");
    expect(db2.isFtsStale()).toBe(true);
    expect(hits.map((m) => m.id)).toEqual(["msg_1"]);

    // LIKE fallback escapes %, _, and \ literally.
    expect(db2.searchMessages("%").map((m) => m.id)).toEqual(["msg_1"]);
    expect(db2.searchMessages("50%").map((m) => m.id)).toEqual(["msg_1"]);
    expect(db2.searchMessages("a_b").map((m) => m.id)).toEqual(["msg_3"]);
  });
});
