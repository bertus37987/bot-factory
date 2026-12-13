import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { loadHubConfig, saveHubConfig } from "../apps/daemon/src/config";
import { AtomicWriteNotAppliedError } from "../apps/daemon/src/fs/atomicRename";

setDefaultTimeout(30_000);

const tempDirs: string[] = [];

function makeTempDir(prefix = "bf-w10-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (!dir) continue;
    try {
      // A read-only file would block the recursive delete on Windows.
      const stack = [dir];
      while (stack.length > 0) {
        const current = stack.pop();
        if (!current) break;
        for (const entry of readdirSync(current, { withFileTypes: true })) {
          const full = join(current, entry.name);
          if (entry.isDirectory()) stack.push(full);
          else {
            try {
              chmodSync(full, 0o666);
            } catch {
              // ignore
            }
          }
        }
      }
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Windows handle release delay
    }
  }
});

function lockFile(path: string): void {
  chmodSync(path, 0o444);
}

function unlockFile(path: string): void {
  try {
    chmodSync(path, 0o666);
  } catch {
    // ignore
  }
}

describe("S1c — one atomic write implementation, and none of them blocks", () => {
  it("(a) saveHubConfig returns at once on a locked config and keeps its bytes", async () => {
    const rootDir = makeTempDir();
    const runtimeCfg = loadHubConfig({ rootDir });
    saveHubConfig(runtimeCfg.configPath, runtimeCfg.config);
    const original = readFileSync(runtimeCfg.configPath, "utf8");
    lockFile(runtimeCfg.configPath);

    const startedAt = Date.now();
    // A setting the daemon cannot persist must never be reported as saved (S1d).
    expect(() => saveHubConfig(runtimeCfg.configPath, runtimeCfg.config)).toThrow(
      AtomicWriteNotAppliedError,
    );
    const callMs = Date.now() - startedAt;
    unlockFile(runtimeCfg.configPath);

    // The old helper slept 4 x 50 ms synchronously before giving up.
    expect(callMs).toBeLessThan(50);
    expect(readFileSync(runtimeCfg.configPath, "utf8")).toBe(original);
    // Nothing is left behind, and no timer may land a stale copy after the call.
    await new Promise<void>((resolve) => setTimeout(resolve, 450));
    expect(readdirSync(dirname(runtimeCfg.configPath)).filter((name) => name.endsWith(".tmp"))).toEqual([]);
    expect(readFileSync(runtimeCfg.configPath, "utf8")).toBe(original);
  });

  it("(d) no module keeps a private copy of the atomic write or a blocking retry", async () => {
    const daemonSrc = join(import.meta.dir, "..", "apps", "daemon", "src");
    const offenders: string[] = [];

    const walk = async (dir: string): Promise<void> => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          await walk(full);
          continue;
        }
        if (!entry.name.endsWith(".ts")) continue;
        const rel = full.slice(daemonSrc.length + 1).replace(/\\/g, "/");
        if (rel === "fs/atomicRename.ts") continue;
        const content = readFileSync(full, "utf8");
        if (/function\s+renameSyncWithRetry\s*\(/.test(content)) offenders.push(`${rel}: renameSyncWithRetry`);
        if (/while\s*\(\s*Date\.now\(\)\s*<\s*[^)]*\)\s*\{\s*\}/.test(content)) {
          offenders.push(`${rel}: busy wait loop`);
        }
        if (/function\s+writeFileAtomically\s*\(/.test(content) && !content.includes("writeFileAtomicVerified")) {
          offenders.push(`${rel}: private atomic write`);
        }
      }
    };

    await walk(daemonSrc);
    expect(offenders).toEqual([]);
    expect(existsSync(join(daemonSrc, "fs", "atomicRename.ts"))).toBe(true);
  });
});
