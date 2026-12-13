import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { slugify } from "@bot-factory/shared";
import { startBotFactoryDaemon, type BotFactoryApp } from "../apps/daemon/src/index";
import { loadHubConfig, renderHomeRelativePath, SecretScrubber } from "../apps/daemon/src/config";
import { inspectSeedArtifacts, renderSeedArtifactClause } from "../apps/daemon/src/git/worktrees";
import { NativeHttpRuntime } from "../apps/daemon/src/runtimes/nativeHttpRuntime";

setDefaultTimeout(30_000);

const tempDirs: string[] = [];
const runningApps: BotFactoryApp[] = [];

function makeTempDir(prefix = "bf-w03-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

interface ArtifactCard {
  title: string;
  subtitle: string;
}

/** Reads the project card out of the chat:meta event ring, exactly as the UI does. */
async function readProjectCards(app: BotFactoryApp, token: string): Promise<ArtifactCard[]> {
  const res = await fetch(`${app.url}/api/events/replay?topic=chat%3Ameta&afterSeq=0`, {
    headers: { "x-bf-token": token },
  });
  expect(res.status).toBe(200);
  const body = (await res.json()) as {
    events: Array<{ eventType: string; data?: { title?: string; subtitle?: string } }>;
  };
  return body.events
    .filter((event) => event.eventType === "chat.artifact_card")
    .map((event) => ({ title: String(event.data?.title ?? ""), subtitle: String(event.data?.subtitle ?? "") }));
}

function isNonEmptyFile(absPath: string): boolean {
  try {
    const stat = statSync(absPath);
    return stat.isFile() && stat.size > 0;
  } catch {
    return false;
  }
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

describe("W0.3 — the project card states only what was checked", () => {
  it("(a) (b) names the real workspace root and claims seeding only for files that exist", async () => {
    const rootDir = makeTempDir();
    const app = startBotFactoryDaemon({ rootDir, port: 0 });
    runningApps.push(app);
    const token = String(await Bun.file(join(rootDir, "system", ".daemon-token")).text()).trim();

    const { project } = app.engine.executeCommand({
      commandId: "cmd_w03_ok",
      type: "project.create",
      name: "Truthful Card Lab",
    }) as { project: { id: string; rootPath: string; slug: string } };

    const cards = await readProjectCards(app, token);
    const card = cards.find((c) => c.title.includes("Truthful Card Lab"));
    expect(card).toBeDefined();
    if (!card) return;

    // (a) The subtitle carries the real root, not a hardcoded ~/bot-factory.
    expect(card.subtitle).toContain(project.rootPath);
    expect(card.subtitle).toContain(rootDir);
    expect(card.subtitle).not.toContain("~/bot-factory");

    // (b) The claim is backed by the files themselves.
    expect(isNonEmptyFile(join(project.rootPath, "plans", "roadmap.md"))).toBe(true);
    expect(isNonEmptyFile(join(project.rootPath, "artifacts", "ui-mockup.svg"))).toBe(true);
    expect(card.subtitle).toContain("Preview artifacts seeded");
  });

  it("(c1) does not claim seeded artifacts when seeding is disabled", async () => {
    const rootDir = makeTempDir();
    const app = startBotFactoryDaemon({ rootDir, port: 0 });
    runningApps.push(app);
    const token = String(await Bun.file(join(rootDir, "system", ".daemon-token")).text()).trim();

    const created = app.engine.executeCommand({
      commandId: "cmd_w03_disabled",
      type: "project.create",
      name: "Disabled Seed Lab",
      seedDemoArtifacts: false,
    }) as {
      project: { rootPath: string };
      seed: { requested: boolean; missingRelPaths: string[] };
    };

    expect(created.seed.requested).toBe(false);
    expect(created.seed.missingRelPaths.length).toBeGreaterThan(0);

    const card = (await readProjectCards(app, token)).find((c) => c.title.includes("Disabled Seed Lab"));
    expect(card).toBeDefined();
    if (!card) return;
    expect(card.subtitle).not.toContain("Preview artifacts seeded");
    expect(card.subtitle).toContain("disabled");
  });

  it("(c2) names the artifact when seeding silently skips a broken path", async () => {
    const rootDir = makeTempDir();
    // A directory where the mockup file belongs: seedDemoArtifacts sees it as existing,
    // skips writing, and the old card still claimed "seeded".
    const projectsDir = loadHubConfig({ rootDir }).projectsDir;
    const slug = slugify("Broken Seed Lab");
    mkdirSync(join(projectsDir, slug, "artifacts", "ui-mockup.svg"), { recursive: true });

    const app = startBotFactoryDaemon({ rootDir, port: 0 });
    runningApps.push(app);
    const token = String(await Bun.file(join(rootDir, "system", ".daemon-token")).text()).trim();

    const created = app.engine.executeCommand({
      commandId: "cmd_w03_broken",
      type: "project.create",
      name: "Broken Seed Lab",
    }) as {
      project: { rootPath: string; slug: string };
      seed: { missingRelPaths: string[]; failureReason: string | null };
    };

    expect(created.project.slug).toBe(slug);
    expect(created.seed.failureReason).toBeNull();
    expect(created.seed.missingRelPaths).toContain("artifacts/ui-mockup.svg");

    const card = (await readProjectCards(app, token)).find((c) => c.title.includes("Broken Seed Lab"));
    expect(card).toBeDefined();
    if (!card) return;
    expect(card.subtitle).not.toContain("Preview artifacts seeded");
    expect(card.subtitle).toContain("NOT seeded");
    expect(card.subtitle).toContain("artifacts/ui-mockup.svg");
    // The roadmap really was written, so it must not be reported as missing.
    expect(card.subtitle).not.toContain("plans/roadmap.md");
  });

  it("(c3) reports a thrown seeding error instead of hiding it", () => {
    const rootDir = makeTempDir();
    mkdirSync(join(rootDir, "plans"), { recursive: true });

    const created = inspectSeedArtifacts(rootDir, "EPERM: operation not permitted, open 'roadmap.md.tmp'");
    expect(created.failureReason).toContain("EPERM");

    const clause = renderSeedArtifactClause(created);
    expect(clause).toContain("NOT seeded");
    expect(clause).toContain("seeding failed: EPERM");
    expect(clause).toContain("plans/roadmap.md");
  });
  it("(d1) puts no hardcoded ~/bot-factory into the meta-orchestrator prompt", async () => {
    const rootDir = makeTempDir();
    const app = startBotFactoryDaemon({ rootDir, port: 0 });
    runningApps.push(app);
    const loaded = loadHubConfig({ rootDir });

    const meta = app.db.getAgent(app.engine.metaAgentId);
    expect(meta?.activeSessionId).toBeTruthy();
    const session = app.db.getSession(String(meta?.activeSessionId));
    expect(session).toBeTruthy();
    const prompt = String(session?.systemPrompt ?? "");

    expect(prompt).not.toContain("~/bot-factory");
    expect(prompt).toContain(renderHomeRelativePath(loaded.projectsDir));
  });

  it("(d2) writes the starter user profile with the real root", async () => {
    const rootDir = makeTempDir();
    const app = startBotFactoryDaemon({ rootDir, port: 0 });
    runningApps.push(app);
    const loaded = loadHubConfig({ rootDir });

    const userFile = join(loaded.memoryDir, loaded.config.memory.l1Files.globalUser.file);
    const profile = readFileSync(userFile, "utf8");

    expect(profile).not.toContain("~/bot-factory");
    expect(profile).toContain(renderHomeRelativePath(loaded.rootDir));
    expect(profile).toContain("Local-first workflow under");
  });

  it("(d3) names the real secrets file in the local-simulation reply", async () => {
    const rootDir = makeTempDir();
    const loaded = loadHubConfig({ rootDir });
    const entry = Object.entries(loaded.config.providers).find(
      ([, provider]) => provider.runtime === "native_http" && Object.keys(provider.models).length > 0,
    );
    expect(entry).toBeDefined();
    if (!entry) return;
    const [providerName, providerCfg] = entry;
    const modelKey = Object.keys(providerCfg.models)[0] as string;

    const previous = process.env.BOT_FACTORY_OFFLINE_MOCK;
    process.env.BOT_FACTORY_OFFLINE_MOCK = "1";
    const runtime = new NativeHttpRuntime(loaded.config, {}, new SecretScrubber({}));
    try {
      const handle = await runtime.startSession({
        agentId: "bot_d3",
        sessionId: "ses_d3",
        provider: providerName,
        model: modelKey,
        cwd: rootDir,
        systemPrompt: "test",
      });
      let reply = "";
      for await (const event of runtime.sendTurn(handle, { userText: "do the thing", history: [] })) {
        if (event.type === "done") reply = event.finalText;
      }
      await runtime.closeSession(handle);

      expect(reply).toContain("local-sim");
      expect(reply).not.toContain("~/bot-factory");
      expect(reply).toContain(renderHomeRelativePath(loaded.secretsPath));
    } finally {
      if (previous === undefined) delete process.env.BOT_FACTORY_OFFLINE_MOCK;
      else process.env.BOT_FACTORY_OFFLINE_MOCK = previous;
    }
  });

  it("(d4) renders a path under home as ~/... and anything else as absolute", () => {
    const home = join(tmpdir(), "bf-home-probe");
    expect(renderHomeRelativePath(join(home, "bot-factory", "projects"), home)).toBe("~/bot-factory/projects");
    // A root outside the home directory must never be dressed up as ~/bot-factory.
    const outside = join(tmpdir(), "bf-elsewhere", "root");
    expect(renderHomeRelativePath(outside, home)).toBe(outside);
  });
});
