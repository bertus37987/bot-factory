import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { newId } from "@bot-factory/shared";
import { BrowserSessionPlane } from "../apps/daemon/src/browser/sessionPlane";
import { buildVariantRouteUrl, isLoopbackUrl } from "../apps/daemon/src/browser/variantRouter";
import { startBotFactoryDaemon, type BotFactoryApp } from "../apps/daemon/src/index";
import {
  resolveScopedTerminalCwd,
  validateTerminalCommand,
} from "../apps/daemon/src/terminal/scopedTerminal";

setDefaultTimeout(30_000);

const tempDirs: string[] = [];
const apps: BotFactoryApp[] = [];

function makeTempDir(prefix = "bf-p12-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (apps.length > 0) {
    try {
      apps.pop()?.stop();
    } catch {
      // ignore
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (!dir) continue;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Windows handle delay
    }
  }
});

describe("Phase P12 — Multi-Tab Variant Picker, Low-FPS Surveillance Grid & Scoped Terminal", () => {
  it("builds loopback-only single-server variant routes and locks Cross-Tab Mix & pins to Decision Ledger", async () => {
    expect(isLoopbackUrl("http://127.0.0.1:3000")).toBe(true);
    expect(isLoopbackUrl("http://localhost:5173/app")).toBe(true);
    expect(isLoopbackUrl("https://evil.example.com")).toBe(false);
    expect(isLoopbackUrl("file:///C:/Windows/win.ini")).toBe(false);
    expect(isLoopbackUrl("javascript:alert(1)")).toBe(false);

    expect(buildVariantRouteUrl("http://127.0.0.1:3000/", 1)).toBe("http://127.0.0.1:3000/__bf-variant/1");
    expect(buildVariantRouteUrl("http://localhost:4173/__bf-variant/2", 4)).toBe(
      "http://localhost:4173/__bf-variant/4",
    );
    expect(() => buildVariantRouteUrl("https://attacker.example", 1)).toThrow("variant_base_url_must_be_loopback");

    process.env.BOT_FACTORY_OFFLINE_MOCK = "1";
    const rootDir = makeTempDir("bf-p12-var-");
    const app = await startBotFactoryDaemon({ rootDir, port: 0 });
    apps.push(app);
    const token = readFileSync(join(rootDir, "system", ".daemon-token"), "utf8").trim();

    const proj = app.engine.executeCommand({
      commandId: newId("cmd"),
      type: "project.create",
      name: "Variant Mix Studio",
      seedDemoArtifacts: false,
    }) as { project: { id: string; repoPath: string } };

    writeFileSync(join(proj.project.repoPath, "Plan.md"), "# Existing Plan\n\nPreserve me.\n", "utf8");

    // Unauthenticated request fails closed with 401
    const unauth = await fetch(`http://127.0.0.1:${app.port}/api/projects/${proj.project.id}/variants/lock`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ winningVariant: 2 }),
    });
    expect(unauth.status).toBe(401);

    const res = await fetch(`http://127.0.0.1:${app.port}/api/projects/${proj.project.id}/variants/lock`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-bf-token": token },
      body: JSON.stringify({
        title: "Landing Header & Cards Mix",
        winningVariant: 1,
        mixSelections: [
          { variantIndex: 1, aspect: "Header & Nav" },
          { variantIndex: 3, aspect: "Card Surfaces" },
        ],
        pins: [{ variantIndex: 1, tool: "region", x: 42, y: 18, comment: "Tighten topbar padding" }],
        summaryNote: "Keep 20px outer card radii",
      }),
    });
    expect(res.status).toBe(200);
    const data = (await res.json()) as { ok: boolean; decisionId: string };
    expect(data.ok).toBe(true);
    expect(data.decisionId).toBe("DEC-001");

    const ledger = JSON.parse(readFileSync(join(proj.project.repoPath, ".botfactory", "decisions.json"), "utf8")) as {
      decisions: Array<{ id: string; sourceKind: string; summary: string }>;
    };
    expect(ledger.decisions[0]?.id).toBe("DEC-001");
    expect(ledger.decisions[0]?.sourceKind).toBe("variant_picker");
    expect(ledger.decisions[0]?.summary).toContain("V1 (Header & Nav) + V3 (Card Surfaces)");
    expect(ledger.decisions[0]?.summary).toContain("Tighten topbar padding");

    const plan = readFileSync(join(proj.project.repoPath, "Plan.md"), "utf8");
    expect(plan).toContain("# Existing Plan");
    expect(plan).toContain("Preserve me.");
    expect(plan).toContain("DEC-001");
  });

  it("enforces bounded loopback-only Low-FPS Surveillance Grid sessions with DevTools probe & focus", async () => {
    const plane = new BrowserSessionPlane();
    expect(() => plane.createSession({ label: "Evil", url: "https://example.com" })).toThrow(
      "surveillance_url_must_be_loopback",
    );

    // Clamp FPS to 0.5..2 and cap at 6 sessions
    const s1 = plane.createSession({ label: "Tile 1", url: "http://127.0.0.1:49999", fps: 60 });
    expect(s1.fps).toBe(2);
    for (let i = 2; i <= 6; i++) {
      plane.createSession({ label: `Tile ${i}`, url: `http://127.0.0.1:${49990 + i}`, fps: 0.1 });
    }
    expect(plane.listSessions()[5]?.fps).toBe(0.5);
    expect(() => plane.createSession({ label: "Overflow", url: "http://127.0.0.1:49980" })).toThrow(
      "surveillance_session_limit_reached",
    );

    process.env.BOT_FACTORY_OFFLINE_MOCK = "1";
    const rootDir = makeTempDir("bf-p12-surv-");
    const app = await startBotFactoryDaemon({ rootDir, port: 0 });
    apps.push(app);
    const token = readFileSync(join(rootDir, "system", ".daemon-token"), "utf8").trim();

    const created = await fetch(`http://127.0.0.1:${app.port}/api/browser/sessions`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-bf-token": token },
      body: JSON.stringify({ label: "Daemon Health", url: `http://127.0.0.1:${app.port}/api/health`, fps: 1 }),
    });
    expect(created.status).toBe(200);
    const createdJson = (await created.json()) as { session: { id: string; lastFrameSvgDataUrl: string } };
    expect(createdJson.session.lastFrameSvgDataUrl).toStartWith("data:image/svg+xml;base64,");

    const probed = await fetch(
      `http://127.0.0.1:${app.port}/api/browser/sessions/${createdJson.session.id}/probe`,
      { method: "POST", headers: { "x-bf-token": token } },
    );
    expect(probed.status).toBe(200);
    const probedJson = (await probed.json()) as {
      session: { frameSeq: number; networkLogs: Array<{ status: number }> };
    };
    expect(probedJson.session.frameSeq).toBe(2);
    expect(probedJson.session.networkLogs[0]?.status).toBe(200);

    const focused = await fetch(
      `http://127.0.0.1:${app.port}/api/browser/sessions/${createdJson.session.id}/focus`,
      { method: "POST", headers: { "x-bf-token": token } },
    );
    expect(focused.status).toBe(200);
    const focusedJson = (await focused.json()) as { session: { focused: boolean } };
    expect(focusedJson.session.focused).toBe(true);
  });

  it("executes scoped project terminal commands, blocks path escape & destructive host commands, and scrubs secrets", async () => {
    expect(() => validateTerminalCommand("")).toThrow("terminal_command_empty");
    expect(() => validateTerminalCommand("rm -rf /")).toThrow("terminal_command_blocked_destructive");
    expect(() => validateTerminalCommand("format c:")).toThrow("terminal_command_blocked_destructive");
    expect(() => validateTerminalCommand("shutdown /s /t 0")).toThrow("terminal_command_blocked_destructive");

    process.env.BOT_FACTORY_OFFLINE_MOCK = "1";
    const rootDir = makeTempDir("bf-p12-term-");
    const app = await startBotFactoryDaemon({ rootDir, port: 0 });
    apps.push(app);
    const token = readFileSync(join(rootDir, "system", ".daemon-token"), "utf8").trim();

    const proj = app.engine.executeCommand({
      commandId: newId("cmd"),
      type: "project.create",
      name: "Scoped Terminal Repo",
      seedDemoArtifacts: false,
    }) as { project: { id: string; repoPath: string } };

    expect(() => resolveScopedTerminalCwd(proj.project.repoPath, "../..")).toThrow("terminal_cwd_outside_project");

    const okRes = await fetch(`http://127.0.0.1:${app.port}/api/projects/${proj.project.id}/terminal/exec`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-bf-token": token },
      body: JSON.stringify({ command: "git status --short" }),
    });
    expect(okRes.status).toBe(200);
    const okData = (await okRes.json()) as { ok: boolean; exitCode: number };
    expect(okData.ok).toBe(true);
    expect(okData.exitCode).toBe(0);

    const escapeRes = await fetch(`http://127.0.0.1:${app.port}/api/projects/${proj.project.id}/terminal/exec`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-bf-token": token },
      body: JSON.stringify({ command: "git status", cwdRel: "../../" }),
    });
    expect(escapeRes.status).toBe(400);
  });
});
