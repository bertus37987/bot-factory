import { afterEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

setDefaultTimeout(30_000);
import { newId } from "@bot-factory/shared";
import {
  detectBrowserRuntime,
  runAutonomousBrowserProbe,
  toVerificationChecks,
  validateLoopbackProbeUrl,
} from "../apps/daemon/src/browser/autonomousBrowserBridge";
import { loadHubConfig, SecretScrubber } from "../apps/daemon/src/config";
import { type BotFactoryApp, startBotFactoryDaemon } from "../apps/daemon/src/index";
import { inferBrowserTabKind } from "../apps/web/src/browser/types";
import {
  computeInlineViewportStates,
  MAX_ACTIVE_INLINE_VIEWPORTS,
  stepArtifactVersion,
} from "../apps/web/src/chat/inlineArtifactLifecycle";

const cleanupDirs: string[] = [];
const runningApps: BotFactoryApp[] = [];
const tempServers: Array<ReturnType<typeof Bun.serve>> = [];

afterEach(() => {
  while (tempServers.length > 0) {
    tempServers.pop()?.stop(true);
  }
  while (runningApps.length > 0) {
    runningApps.pop()?.stop();
  }
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop();
    if (!dir) continue;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore Windows lock
    }
  }
});

describe("Phase P16 — Mini-Browser Media Viewers, Inline Artifact Lifecycle & Autonomous Browser CDP Bridge", () => {
  test("infers PDF/video/image/3D/doc/code tab kinds and enforces performance-adaptive inline lifecycle + version stepping", () => {
    expect(inferBrowserTabKind("artifacts/spec.pdf")).toBe("pdf");
    expect(inferBrowserTabKind("artifacts/demo.mp4")).toBe("video");
    expect(inferBrowserTabKind("artifacts/clip.webm")).toBe("video");
    expect(inferBrowserTabKind("artifacts/render.png")).toBe("image");
    expect(inferBrowserTabKind("artifacts/model.glb")).toBe("model_3d");
    expect(inferBrowserTabKind("plans/roadmap.md")).toBe("doc");
    expect(inferBrowserTabKind("src/app.ts")).toBe("code");

    // Performance-adaptive inline lifecycle caps concurrent live viewports at MAX_ACTIVE_INLINE_VIEWPORTS (2)
    expect(MAX_ACTIVE_INLINE_VIEWPORTS).toBe(2);
    const states = computeInlineViewportStates([
      { id: "c1", visible: true, pausedByUser: false, docked: false, lastActivatedAt: 100 },
      { id: "c2", visible: true, pausedByUser: false, docked: false, lastActivatedAt: 300 },
      { id: "c3", visible: true, pausedByUser: false, docked: false, lastActivatedAt: 200 },
      { id: "c4", visible: false, pausedByUser: false, docked: false, lastActivatedAt: 400 },
      { id: "c5", visible: true, pausedByUser: true, docked: false, lastActivatedAt: 500 },
      { id: "c6", visible: true, pausedByUser: false, docked: true, lastActivatedAt: 600 },
    ]);
    expect(states).toEqual({
      c1: "frozen_snapshot",
      c2: "live",
      c3: "live",
      c4: "frozen_snapshot",
      c5: "frozen_snapshot",
      c6: "docked",
    });

    // Version comparison stepper clamps cleanly and reports hasPrev/hasNext
    const versions = ["v1.png", "v2.png", "v3.png"];
    const first = stepArtifactVersion(versions, 0, -1);
    expect(first).toEqual({ index: 0, total: 3, label: "v1 / v3", current: "v1.png", hasPrev: false, hasNext: true });
    const mid = stepArtifactVersion(versions, 0, 1);
    expect(mid).toEqual({ index: 1, total: 3, label: "v2 / v3", current: "v2.png", hasPrev: true, hasNext: true });
    const last = stepArtifactVersion(versions, 2, 5);
    expect(last).toEqual({ index: 2, total: 3, label: "v3 / v3", current: "v3.png", hasPrev: true, hasNext: false });
  });

  test("enforces loopback-only CDP probe URLs, strips secret env vars, scrubs errors, and feeds VerificationCheckResult[]", async () => {
    expect(() => validateLoopbackProbeUrl("https://evil.example/")).toThrow("browser_probe_non_loopback_blocked");
    expect(() => validateLoopbackProbeUrl("http://127.0.0.1:9@evil.example/")).toThrow("browser_probe_userinfo_blocked");
    expect(() => validateLoopbackProbeUrl("file:///etc/passwd")).toThrow("browser_probe_protocol_blocked");
    expect(validateLoopbackProbeUrl("http://127.0.0.1:4310/test")).toBe("http://127.0.0.1:4310/test");

    const scrubber = new SecretScrubber({ PROBE_SECRET: "sk-browser-cdp-secret-7777" });
    let capturedEnv: Record<string, string> = {};
    const prevKey = process.env.OPENAI_API_KEY;
    process.env.OPENAI_API_KEY = "sk-must-not-reach-browser-probe";
    try {
      const failReport = await runAutonomousBrowserProbe({
        url: "http://127.0.0.1:3000/app",
        scrubber,
        runner: async (_u, env) => {
          capturedEnv = env;
          return {
            ok: false,
            title: "Broken App sk-browser-cdp-secret-7777",
            consoleErrors: ["TypeError: undefined token sk-browser-cdp-secret-7777"],
            pageErrors: ["Uncaught ReferenceError: boom"],
            failedRequests: [{ url: "http://127.0.0.1:3000/api/missing", status: 500 }],
          };
        },
      });
      expect(failReport.verdict).toBe("fail");
      expect(failReport.title).not.toContain("sk-browser-cdp-secret-7777");
      expect(failReport.consoleErrors[0]).not.toContain("sk-browser-cdp-secret-7777");
      expect(capturedEnv.OPENAI_API_KEY).toBeUndefined();

      const checks = toVerificationChecks(failReport);
      expect(checks.map((c) => [c.name, c.passed])).toEqual([
        ["browser:cdp:console_errors", false],
        ["browser:cdp:page_exceptions", false],
        ["browser:cdp:http_requests", false],
      ]);
    } finally {
      if (prevKey === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = prevKey;
    }

    const runtime = detectBrowserRuntime({ whichFn: () => null, checkPlaywright: () => false });
    expect(runtime.browserUseInstalled).toBe(false);
    expect(runtime.cdpBridgeReady).toBe(false);
    expect(runtime.loopbackOnly).toBe(true);
  });

  test("serves PDF/MP4 artifacts with accurate MIME types and runs live authenticated CDP probe against a loopback page", async () => {
    const dir = mkdtempSync(join(tmpdir(), "bf-p16-"));
    cleanupDirs.push(dir);
    const app = startBotFactoryDaemon({ rootDir: dir, port: 0 });
    runningApps.push(app);
    const cfg = loadHubConfig({ rootDir: dir });
    const headers = { "x-bf-token": cfg.sessionToken, "content-type": "application/json" };

    const created = app.engine.executeCommand({
      commandId: newId("cmd"),
      type: "project.create",
      name: "Media Lab",
      seedDemoArtifacts: false,
    }) as { project: { id: string; rootPath: string } };

    const artifactsDir = join(created.project.rootPath, "artifacts");
    mkdirSync(artifactsDir, { recursive: true });
    writeFileSync(join(artifactsDir, "brief.pdf"), "%PDF-1.4\n%stub\n", "utf8");
    writeFileSync(join(artifactsDir, "demo.mp4"), Buffer.from([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70]));
    writeFileSync(join(artifactsDir, "clip.mov"), Buffer.from([0, 0, 0, 24, 0x66, 0x74, 0x79, 0x70]));

    const pdfRes = await fetch(
      `${app.url}/api/projects/${created.project.id}/artifact?path=artifacts/brief.pdf`,
      { headers },
    );
    expect(pdfRes.status).toBe(200);
    expect(pdfRes.headers.get("content-type")).toContain("application/pdf");

    const mp4Res = await fetch(
      `${app.url}/api/projects/${created.project.id}/artifact?path=artifacts/demo.mp4`,
      { headers },
    );
    expect(mp4Res.status).toBe(200);
    expect(mp4Res.headers.get("content-type")).toContain("video/mp4");

    const movRes = await fetch(
      `${app.url}/api/projects/${created.project.id}/artifact?path=artifacts/clip.mov`,
      { headers },
    );
    expect(movRes.status).toBe(200);
    expect(movRes.headers.get("content-type")).toContain("video/quicktime");

    // Verify App.tsx routes preview & artifact tabs through inferBrowserTabKind (no dead PdfViewer/VideoViewer)
    const appSrc = readFileSync(resolve(import.meta.dir, "../apps/web/src/App.tsx"), "utf8");
    expect(appSrc).toContain("inferBrowserTabKind");

    // Authenticated browser runtime-status & cdp-probe endpoints fail closed without auth
    expect((await fetch(`${app.url}/api/browser/runtime-status`)).status).toBe(401);
    expect(
      (await fetch(`${app.url}/api/browser/cdp-probe`, { method: "POST", body: JSON.stringify({ url: "http://127.0.0.1:1" }) }))
        .status,
    ).toBe(401);

    // Non-loopback URL rejected with 400
    const ssrfRes = await fetch(`${app.url}/api/browser/cdp-probe`, {
      method: "POST",
      headers,
      body: JSON.stringify({ url: "https://example.com/" }),
    });
    expect(ssrfRes.status).toBe(400);

    // Real loopback HTTP server with clean page + broken page probed via Playwright CDP if available
    const testSite = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch(req) {
        const u = new URL(req.url);
        if (u.pathname === "/broken") {
          return new Response(
            "<html><head><title>Broken</title></head><body><script>console.error('boom_console'); throw new Error('boom_uncaught');</script></body></html>",
            { headers: { "content-type": "text/html" } },
          );
        }
        return new Response("<html><head><title>Clean Studio App</title></head><body><h1>OK</h1></body></html>", {
          headers: { "content-type": "text/html" },
        });
      },
    });
    tempServers.push(testSite);

    const statusRes = await fetch(`${app.url}/api/browser/runtime-status`, { headers });
    expect(statusRes.status).toBe(200);
    const statusJson = (await statusRes.json()) as { ok: boolean; runtime: { playwrightPythonAvailable: boolean } };
    if (statusJson.runtime.playwrightPythonAvailable) {
      const cleanRes = await fetch(`${app.url}/api/browser/cdp-probe`, {
        method: "POST",
        headers,
        body: JSON.stringify({ url: `http://127.0.0.1:${testSite.port}/` }),
      });
      expect(cleanRes.status).toBe(200);
      const cleanData = (await cleanRes.json()) as {
        ok: boolean;
        report: { verdict: string; title: string; consoleErrors: string[]; pageErrors: string[] };
      };
      expect(cleanData.report.verdict).toBe("pass");
      expect(cleanData.report.title).toBe("Clean Studio App");

      const brokenRes = await fetch(`${app.url}/api/browser/cdp-probe`, {
        method: "POST",
        headers,
        body: JSON.stringify({ url: `http://127.0.0.1:${testSite.port}/broken` }),
      });
      expect(brokenRes.status).toBe(200);
      const brokenData = (await brokenRes.json()) as {
        ok: boolean;
        report: { verdict: string; consoleErrors: string[]; pageErrors: string[] };
      };
      expect(brokenData.report.verdict).toBe("fail");
      expect(brokenData.report.consoleErrors.some((e) => e.includes("boom_console"))).toBe(true);
      expect(brokenData.report.pageErrors.some((e) => e.includes("boom_uncaught"))).toBe(true);
    }
  });
});
