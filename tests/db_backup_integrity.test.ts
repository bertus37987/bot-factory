import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { StateDatabase } from "../apps/daemon/src/db/database";
import { startBotFactoryDaemon, type BotFactoryApp } from "../apps/daemon/src/index";

setDefaultTimeout(30_000);

const tempDirs: string[] = [];
const openDbs: StateDatabase[] = [];
const runningApps: BotFactoryApp[] = [];
let prevOfflineMock: string | undefined;

function makeTempDir(prefix = "bf-dbbak-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  if (prevOfflineMock === undefined) delete process.env.BOT_FACTORY_OFFLINE_MOCK;
  else process.env.BOT_FACTORY_OFFLINE_MOCK = prevOfflineMock;
  while (runningApps.length > 0) {
    try {
      runningApps.pop()?.stop();
    } catch {
      // best-effort
    }
  }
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

describe("StateDatabase backup rotation, integrity_check, and corrupt-DB recovery (Audit L-11)", () => {
  it("runs integrity_check, writes VACUUM INTO snapshots on clean close, and rotates to keep-5", () => {
    const dir = makeTempDir();
    const dbPath = join(dir, "state.db");
    const backupsDir = join(dir, "backups");

    const db = new StateDatabase(dbPath, { backupsDir, maxBackups: 5 });
    openDbs.push(db);
    expect(db.checkIntegrity()).toEqual({ ok: true, details: ["ok"] });

    const created: string[] = [];
    for (let i = 0; i < 6; i += 1) {
      const snap = db.createBackupSnapshot();
      expect(snap).not.toBeNull();
      if (snap) created.push(snap);
    }

    // Closing also writes a 7th snapshot and prunes down to the newest 5.
    db.close();
    const files = readdirSync(backupsDir).filter((f) => f.endsWith(".sqlite")).sort();
    expect(files).toHaveLength(5);
    // The oldest 2 snapshots must have been pruned.
    expect(existsSync(created[0] ?? "")).toBe(false);
    expect(existsSync(created[1] ?? "")).toBe(false);
    expect(existsSync(created[5] ?? "")).toBe(true);
  });

  it("quarantines a corrupt SQLITE_NOTADB state.db (and stale WAL) and restores the newest valid backup", () => {
    const dir = makeTempDir();
    const dbPath = join(dir, "state.db");
    const backupsDir = join(dir, "backups");

    const db1 = new StateDatabase(dbPath, { backupsDir });
    openDbs.push(db1);
    db1.insertProject({
      id: "prj_survive",
      name: "Survives Corruption",
      slug: "survives-corruption",
      rootPath: join(dir, "p"),
      repoPath: join(dir, "p"),
      routingOverrides: {},
      status: "active",
      verifyChecks: [],
      createdAt: Date.now(),
    });
    db1.close();

    const validSnapshots = readdirSync(backupsDir)
      .filter((f) => f.endsWith(".sqlite"))
      .sort();
    expect(validSnapshots.length).toBeGreaterThanOrEqual(1);
    const newestValidSnapshot = validSnapshots[validSnapshots.length - 1] ?? "";

    // Plant a newer *corrupt* backup file to verify recovery skips corrupt backups and picks the valid one.
    const badBackupPath = join(backupsDir, "db-999999999999999-9999.sqlite");
    writeFileSync(badBackupPath, randomBytes(4096));

    // Overwrite state.db with 200 KB of random bytes (L-11 repro) plus a bogus WAL sidecar.
    writeFileSync(dbPath, randomBytes(200 * 1024));
    writeFileSync(`${dbPath}-wal`, randomBytes(4096));

    const db2 = new StateDatabase(dbPath, { backupsDir });
    openDbs.push(db2);
    expect(db2.recoveryInfo).not.toBeNull();
    expect(existsSync(db2.recoveryInfo?.quarantinedCorruptPath ?? "")).toBe(true);
    expect(db2.recoveryInfo?.restoredFromBackupPath).toBe(join(backupsDir, newestValidSnapshot));
    expect(db2.getProject("prj_survive")?.name).toBe("Survives Corruption");
    expect(db2.checkIntegrity().ok).toBe(true);
  });

  it("writes a baseline snapshot on first boot and rethrows non-corruption open errors without quarantining", () => {
    const dir = makeTempDir();
    const dbPath = join(dir, "state.db");
    const backupsDir = join(dir, "backups");

    // First boot creates a baseline snapshot even before clean close (protects against first-session SIGKILL).
    const db = new StateDatabase(dbPath, { backupsDir });
    openDbs.push(db);
    expect(readdirSync(backupsDir).some((f) => /^db-\d+-\d+\.sqlite$/.test(f))).toBe(true);
    db.close();

    // Non-corruption open failure (e.g., path is a directory -> SQLITE_CANTOPEN) must rethrow, not quarantine.
    const dirCollision = join(dir, "occupied-dir.db");
    mkdirSync(dirCollision, { recursive: true });
    expect(() => new StateDatabase(dirCollision, { backupsDir })).toThrow(/database_open_failed/i);
    expect(existsSync(dirCollision)).toBe(true);
    expect(existsSync(`${dirCollision}.writer.lock`)).toBe(false);
  });

  it("quarantines a corrupt state.db and starts fresh when no valid backup exists", () => {
    const dir = makeTempDir();
    const dbPath = join(dir, "state.db");
    const backupsDir = join(dir, "backups");
    writeFileSync(dbPath, randomBytes(64 * 1024));

    const db = new StateDatabase(dbPath, { backupsDir });
    openDbs.push(db);
    expect(db.recoveryInfo).not.toBeNull();
    expect(db.recoveryInfo?.restoredFromBackupPath).toBeNull();
    expect(existsSync(db.recoveryInfo?.quarantinedCorruptPath ?? "")).toBe(true);
    expect(db.checkIntegrity().ok).toBe(true);
  });

  it("refuses to create a backup snapshot from a quarantined DB so good backups are never rotated out", () => {
    const dir = makeTempDir();
    const dbPath = join(dir, "state.db");
    const backupsDir = join(dir, "backups");

    const db = new StateDatabase(dbPath, { backupsDir, maxBackups: 1 });
    openDbs.push(db);
    const goodSnap = db.createBackupSnapshot();
    expect(goodSnap).not.toBeNull();

    expect(() =>
      db.runAtomicWrite(() => {
        const err = new Error("database disk image is malformed") as Error & { code?: string };
        err.code = "SQLITE_CORRUPT";
        throw err;
      }),
    ).toThrow(/malformed/i);

    expect(db.createBackupSnapshot()).toBeNull();
    db.close();
    expect(readdirSync(backupsDir).filter((f) => f.endsWith(".sqlite"))).toHaveLength(1);
    expect(existsSync(goodSnap ?? "")).toBe(true);
  });

  it("wires backupsDir in startBotFactoryDaemon so corrupt state.db recovers automatically across restart", () => {
    prevOfflineMock = process.env.BOT_FACTORY_OFFLINE_MOCK;
    process.env.BOT_FACTORY_OFFLINE_MOCK = "1";
    const rootDir = makeTempDir("bf-daemon-bak-");

    const app1 = startBotFactoryDaemon({ rootDir, port: 0 });
    runningApps.push(app1);
    const created = app1.engine.executeCommand({
      commandId: "cmd_bak_proj_1",
      type: "project.create",
      name: "Backup Verified Project",
      seedDemoArtifacts: false,
    }) as { project: { id: string; name: string } };
    app1.stop();
    runningApps.pop();

    const dbPath = join(rootDir, "system", "state.db");
    const backupsDir = join(rootDir, "system", "backups");
    expect(readdirSync(backupsDir).some((f) => /^db-\d+-\d+\.sqlite$/.test(f))).toBe(true);

    // Corrupt live state.db completely and restart daemon.
    writeFileSync(dbPath, randomBytes(128 * 1024));
    const app2 = startBotFactoryDaemon({ rootDir, port: 0 });
    runningApps.push(app2);
    expect(app2.db.recoveryInfo?.restoredFromBackupPath).not.toBeNull();
    expect(app2.db.getProject(created.project.id)?.name).toBe("Backup Verified Project");
  });
});
