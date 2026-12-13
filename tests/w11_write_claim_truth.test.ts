import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ChoiceCardRecord } from "@bot-factory/shared";
import { loadHubConfig, saveHubConfig } from "../apps/daemon/src/config";
import { compileDesignSprintTokensToRepo } from "../apps/daemon/src/decisions/designSprint";
import { AtomicWriteNotAppliedError } from "../apps/daemon/src/fs/atomicRename";

setDefaultTimeout(30_000);

const tempDirs: string[] = [];

function makeTempDir(prefix = "bf-w11-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function unlockTree(dir: string): void {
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
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (!dir) continue;
    try {
      unlockTree(dir);
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Windows handle release delay
    }
  }
});

/** A read-only file makes `renameSync` fail with EPERM, the transient lock the retry exists for. */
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

function tempDebris(dir: string): string[] {
  return readdirSync(dir).filter((name) => name.includes(".tmp"));
}

function answeredSprintCard(): ChoiceCardRecord {
  const now = Date.now();
  return {
    id: "choice_w11",
    projectId: null,
    agentId: null,
    title: "Layout & Navigation Shell",
    prompt: "Pick a shell layout",
    category: "design",
    multiSelect: false,
    sprintId: "sprint_w11",
    sprintStep: "layout",
    sprintStepIndex: 0,
    sprintTotalSteps: 5,
    options: [
      { id: "a", label: "Sidebar shell", kind: "text" },
      { id: "b", label: "Top bar shell", kind: "text" },
    ],
    status: "answered",
    response: {
      selectedOptionIds: ["a"],
      commentsByOption: {},
      extractedTokens: { "--radius-sm": "4px" },
      frozenSnapshots: {},
      decisionId: "DEC-001",
    },
    createdAt: now,
    answeredAt: now,
  };
}

describe("S1d — a save that did not happen is never reported as saved", () => {
  it("(a) a locked config file makes saveHubConfig throw and leaves the old bytes", () => {
    const rootDir = makeTempDir();
    const runtimeCfg = loadHubConfig({ rootDir });
    const pinned = '{"pinned":"old config"}\n';
    writeFileSync(runtimeCfg.configPath, pinned, "utf8");
    lockFile(runtimeCfg.configPath);

    const startedAt = Date.now();
    let thrown: unknown = null;
    try {
      saveHubConfig(runtimeCfg.configPath, runtimeCfg.config);
    } catch (err) {
      thrown = err;
    }
    const callMs = Date.now() - startedAt;
    unlockFile(runtimeCfg.configPath);

    expect(thrown).toBeInstanceOf(AtomicWriteNotAppliedError);
    expect((thrown as AtomicWriteNotAppliedError).code).toBe("atomic_write_not_applied");
    // Fail fast: no retry window, no blocking wait for a write that cannot land.
    expect(callMs).toBeLessThan(50);
    expect(readFileSync(runtimeCfg.configPath, "utf8")).toBe(pinned);
    expect(tempDebris(dirname(runtimeCfg.configPath))).toEqual([]);
  });

  it("(b) compiled design tokens are not announced when the file did not take them", () => {
    const repoPath = makeTempDir("bf-w11-repo-");
    const tokensPath = join(repoPath, ".botfactory", "design-tokens.css");
    const jsonPath = join(repoPath, ".botfactory", "design-tokens.json");
    mkdirSync(dirname(tokensPath), { recursive: true });
    const pinned = "/* pinned old tokens */\n";
    writeFileSync(tokensPath, pinned, "utf8");
    lockFile(tokensPath);

    let thrown: unknown = null;
    try {
      compileDesignSprintTokensToRepo({
        repoPath,
        sprintId: "sprint_w11",
        cards: [answeredSprintCard()],
      });
    } catch (err) {
      thrown = err;
    }
    unlockFile(tokensPath);

    expect(thrown).toBeInstanceOf(AtomicWriteNotAppliedError);
    expect(readFileSync(tokensPath, "utf8")).toBe(pinned);
    expect(existsSync(jsonPath)).toBe(false);
    expect(tempDebris(dirname(tokensPath))).toEqual([]);
  });

  it("(c) the same two writes land when the disk allows them", () => {
    const rootDir = makeTempDir();
    const runtimeCfg = loadHubConfig({ rootDir });
    const saved = saveHubConfig(runtimeCfg.configPath, runtimeCfg.config);
    expect(JSON.parse(readFileSync(runtimeCfg.configPath, "utf8"))).toEqual(
      JSON.parse(JSON.stringify(saved)),
    );

    const repoPath = makeTempDir("bf-w11-repo-");
    const compiled = compileDesignSprintTokensToRepo({
      repoPath,
      sprintId: "sprint_w11",
      cards: [answeredSprintCard()],
    });
    const css = readFileSync(compiled.cssPath, "utf8");
    expect(css).toContain("--radius-sm: 4px;");
    expect(compiled.tokenCount).toBe(1);
    expect(JSON.parse(readFileSync(compiled.jsonPath, "utf8")).sprintId).toBe("sprint_w11");
  });

  it("(d) only projections and caches may still defer a write into the background", () => {
    const daemonSrc = join(import.meta.dir, "..", "apps", "daemon", "src");
    // A deferred write returns before it lands, so its caller must be a file whose
    // staleness nothing reports: the SQLite row or the in-memory value is the truth.
    const deferredAllowed = new Set([
      "fs/atomicRename.ts",
      "decisions/decisionLedger.ts",
      "phase3/decisionFidelity.ts",
      "system/machineProfile.ts",
    ]);
    const offenders: string[] = [];

    const walk = (dir: string): void => {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full);
          continue;
        }
        if (!entry.name.endsWith(".ts")) continue;
        const rel = full.slice(daemonSrc.length + 1).replace(/\\/g, "/");
        const content = readFileSync(full, "utf8");
        if (/renameWithDeferredRetry\s*\(/.test(content) && !deferredAllowed.has(rel)) {
          offenders.push(`${rel}: deferred write outside a projection`);
        }
        if (/lockPolicy:\s*"fail"/.test(content) && !content.includes("writeFileAtomicVerified")) {
          offenders.push(`${rel}: fail policy without the shared writer`);
        }
      }
    };

    walk(daemonSrc);
    expect(offenders).toEqual([]);
  });
});
