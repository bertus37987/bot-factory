import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ProjectRecord, TaskRecord } from "@bot-factory/shared";
import { loadHubConfig, SecretScrubber } from "../apps/daemon/src/config";
import { startBotFactoryDaemon, type BotFactoryApp } from "../apps/daemon/src/index";
import {
  buildDecisionFidelityPromptSection,
  readRepoDecisionLedger,
} from "../apps/daemon/src/phase3/decisionFidelity";
import { buildTaskVerifierPrompt, IndependentVerifier } from "../apps/daemon/src/phase3/verifier";
import { ModelRouter } from "../apps/daemon/src/runtimes/router";

setDefaultTimeout(30_000);

const tempDirs: string[] = [];
const runningApps: BotFactoryApp[] = [];

function makeTempDir(prefix = "bf-w01-ledger-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function writeLedger(repoDir: string, payload: unknown): void {
  mkdirSync(join(repoDir, ".botfactory"), { recursive: true });
  writeFileSync(join(repoDir, ".botfactory", "decisions.json"), JSON.stringify(payload, null, 2), "utf8");
}

afterEach(() => {
  while (runningApps.length > 0) {
    try {
      runningApps.pop()?.stop();
    } catch {
      // ignore teardown errors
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

describe("W0.1 — the repo decision ledger is read, or it fails loudly", () => {
  it("(a) loads well-formed locked decisions from a repo ledger without dropping entries", () => {
    const repoDir = makeTempDir();
    writeLedger(repoDir, {
      schemaVersion: 1,
      decisions: [
        { id: "DEC-001", status: "locked", title: "SQLite WAL state plane", summary: "Keep durable state in local SQLite WAL without external database servers." },
        { id: "DEC-002", status: "locked", title: "Fail-closed verification", summary: "Independent verifier fails closed on parse errors or missing checks." },
        { id: "DEC-003", status: "locked", title: "Loopback-only control plane", summary: "Bind HTTP and WebSocket control plane strictly to 127.0.0.1." },
      ],
    });
    const ledger = readRepoDecisionLedger(repoDir);

    expect(ledger.problems).toEqual([]);
    expect(ledger.decisions.map((d) => d.id)).toEqual(["DEC-001", "DEC-002", "DEC-003"]);
    for (const decision of ledger.decisions) {
      expect(decision.status).toBe("locked");
      expect(decision.title.length).toBeGreaterThan(0);
      expect(decision.summary.length).toBeGreaterThan(0);
    }
  });

  it("(b) reports an entry it cannot parse instead of dropping it", () => {
    const repoDir = makeTempDir();
    writeLedger(repoDir, {
      schemaVersion: 1,
      decisions: [
        // The shape this repository used until now: `decision` instead of `summary`.
        { id: "DEC-001", status: "locked", title: "Legacy shape", decision: "Quoted under the wrong key." },
        // A well-formed sibling must still load, so one bad entry cannot blind the gate.
        { id: "DEC-002", status: "locked", title: "Good shape", summary: "Readable and binding." },
        // An open question is not a parse failure, whatever its id looks like.
        { id: "DEC-Q1", status: "open", title: "Undecided", question: "Which store?" },
      ],
    });

    const ledger = readRepoDecisionLedger(repoDir);

    expect(ledger.decisions.map((d) => d.id)).toEqual(["DEC-002"]);
    expect(ledger.problems).toHaveLength(1);
    expect(ledger.problems[0]?.id).toBe("DEC-001");
    expect(ledger.problems[0]?.reason).toContain("missing_summary");
    // The reason must name the offending keys so the fix is obvious.
    expect(ledger.problems[0]?.reason).toContain("decision");
  });

  it("(b2) reports an unreadable ledger file instead of returning zero decisions", () => {
    const repoDir = makeTempDir();
    mkdirSync(join(repoDir, ".botfactory"), { recursive: true });
    writeFileSync(join(repoDir, ".botfactory", "decisions.json"), "{ not json", "utf8");

    const ledger = readRepoDecisionLedger(repoDir);

    expect(ledger.decisions).toEqual([]);
    expect(ledger.problems).toHaveLength(1);
    expect(ledger.problems[0]?.reason).toContain("ledger_unparseable_json");
  });

  it("(c) puts locked decision text and the violating diff into the verifier prompt", () => {
    const repoDir = makeTempDir();
    writeLedger(repoDir, {
      schemaVersion: 1,
      decisions: [
        { id: "DEC-001", status: "locked", title: "SQLite WAL state plane", summary: "Keep durable state in local SQLite WAL without external database servers." },
      ],
    });
    const ledger = readRepoDecisionLedger(repoDir);
    expect(ledger.problems).toEqual([]);

    const section = buildDecisionFidelityPromptSection(ledger.decisions);
    const dec1 = ledger.decisions[0];
    expect(dec1).toBeDefined();
    if (!dec1) return;

    const violatingDiff = '+import { MongoClient } from "mongodb";\n+const client = new MongoClient(process.env.MONGO_URL);';
    const prompt = buildTaskVerifierPrompt({
      specMd: "Harden the daemon persistence layer.",
      fidelityPromptSection: section,
      handoffExcerpt: "Switched durable state to a new client.",
      diffStat: "1 file changed, 2 insertions(+)",
      diffExcerpt: violatingDiff,
      checks: [],
      objectiveChecksPassed: true,
    });

    // Decision text from the real ledger ...
    expect(prompt).toContain("Mandatory PR Decision Fidelity Check");
    expect(prompt).toContain("DEC-001");
    expect(prompt).toContain(dec1.title);
    expect(prompt).toContain(dec1.summary.slice(0, 40));
    // ... and the diff it must be compared against.
    expect(prompt).toContain("MongoClient");
  });

  it("(c2) fails the verifier closed when the ledger cannot be parsed, even if the model says PASS", async () => {
    process.env.BOT_FACTORY_OFFLINE_MOCK = "1";
    const rootDir = makeTempDir();
    const app = startBotFactoryDaemon({ rootDir, port: 0 });
    runningApps.push(app);

    const { project } = app.engine.executeCommand({
      commandId: "cmd_w01_proj",
      type: "project.create",
      name: "Ledger Parse Gate",
      seedDemoArtifacts: false,
    }) as { project: ProjectRecord };

    // A locked decision in the retired shape: binding for the user, invisible before.
    writeLedger(project.repoPath, {
      schemaVersion: 1,
      projectId: project.id,
      decisions: [
        { id: "DEC-001", status: "locked", title: "No External CDNs", decision: "Bundle all fonts locally." },
      ],
    });

    mkdirSync(join(project.rootPath, "handoffs"), { recursive: true });
    const handoffRel = "handoffs/task_ledger_parse.md";
    writeFileSync(join(project.rootPath, handoffRel), "# Handoff\nBundled the font locally.\n", "utf8");
    writeFileSync(join(project.repoPath, "index.html"), "<p>local font</p>\n", "utf8");

    const task: TaskRecord = {
      id: "task_ledger_parse",
      projectId: project.id,
      parentTaskId: null,
      title: "Bundle typography locally",
      specMd: "Load the font without any external CDN.",
      status: "in_review",
      priority: 1,
      retryCount: 0,
      dependsOn: [],
      autoRetryCount: 0,
      assignedAgentId: null,
      worktreeBranch: null,
      handoffPath: handoffRel,
      sourceAnnotationId: null,
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };

    const fakeNativeRuntime = {
      async startSession() {
        return { sessionId: "ver-ses", runtimeKind: "native_http" as const };
      },
      async *sendTurn() {
        // The model claims a clean pass over zero visible decisions.
        yield { type: "done", finalText: "Everything satisfies the decisions.\nVERDICT: PASS" };
      },
      async abort() {},
      async closeSession() {},
    };

    const runtimeCfg = loadHubConfig({ rootDir });
    const scrubber = new SecretScrubber(runtimeCfg.secrets);
    const verifier = new IndependentVerifier(
      runtimeCfg,
      app.db,
      app.memory,
      new ModelRouter(runtimeCfg.config),
      fakeNativeRuntime as never,
      {} as never,
      scrubber,
    );

    const report = await verifier.verifyTask({ project, task });

    const parseCheck = report.checks.find((c) => c.name === "decision_ledger_parse");
    expect(parseCheck).toBeDefined();
    expect(parseCheck?.passed).toBe(false);
    expect(parseCheck?.detail).toContain("DEC-001");
    expect(parseCheck?.detail).toContain("missing_summary");

    // The gate must not report green over a ledger it could not read.
    expect(report.verdict).toBe("fail");
  });
});
