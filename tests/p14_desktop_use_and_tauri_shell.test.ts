import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { loadHubConfig, SecretScrubber } from "../apps/daemon/src/config";
import { AgentDesktopAdapter, validateDesktopAction } from "../apps/daemon/src/desktop/agentDesktopAdapter";
import { type BotFactoryApp, startBotFactoryDaemon } from "../apps/daemon/src/index";

const cleanupDirs: string[] = [];
const runningApps: BotFactoryApp[] = [];

afterEach(() => {
  while (runningApps.length > 0) {
    runningApps.pop()?.stop();
  }
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop();
    if (!dir) continue;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore Windows cleanup lock
    }
  }
});

function createDaemonHarness(desktopAdapter?: AgentDesktopAdapter) {
  const dir = mkdtempSync(join(tmpdir(), "bf-p14-"));
  cleanupDirs.push(dir);
  const app = startBotFactoryDaemon({ rootDir: dir, port: 0, desktopAdapter });
  runningApps.push(app);
  const cfg = loadHubConfig({ rootDir: dir });
  return {
    url: app.url,
    token: cfg.sessionToken,
    headers: {
      "x-bf-token": cfg.sessionToken,
      "content-type": "application/json",
    },
  };
}

describe("Phase P14 — Headless Desktop Computer Use & Rust/Tauri v2 Shell", () => {
  test("fails closed without auth or explicit consent, then captures diagnostic surveillance snapshot after opt-in", async () => {
    const mockAdapter = new AgentDesktopAdapter({
      scrubber: new SecretScrubber({}),
      binaryResolver: () => null,
      platform: "win32",
    });
    const { url, headers } = createDaemonHarness(mockAdapter);

    // Unauthenticated requests fail closed with 401
    const unauth = await fetch(`${url}/api/desktop/status`);
    expect(unauth.status).toBe(401);

    // Authenticated status reports default-off fail-closed consent & honest CLI absence
    const statusRes = await fetch(`${url}/api/desktop/status`, { headers });
    expect(statusRes.status).toBe(200);
    const status = (await statusRes.json()) as {
      consent: { enabled: boolean };
      platform: string;
      accessibilityBackend: string;
      agentDesktop: { installed: boolean; binaryPath: string | null };
      isolation: { vmRequired: boolean };
      tauriShell: { scaffoldPresent: boolean; cratePath: string; daemonBoundary: string };
    };
    expect(status.consent.enabled).toBe(false);
    expect(status.platform).toBe("win32");
    expect(status.accessibilityBackend).toBe("windows_uia");
    expect(status.agentDesktop.installed).toBe(false);
    expect(status.agentDesktop.binaryPath).toBeNull();
    expect(status.isolation.vmRequired).toBe(false);
    expect(status.tauriShell.scaffoldPresent).toBe(true);
    expect(status.tauriShell.cratePath).toBe("apps/desktop/src-tauri");
    expect(status.tauriShell.daemonBoundary).toContain("127.0.0.1:4310");

    // Snapshot & action fail closed with 403 before explicit operator consent
    const deniedSnap = await fetch(`${url}/api/desktop/snapshot`, { headers });
    expect(deniedSnap.status).toBe(403);
    expect(((await deniedSnap.json()) as { error: string }).error).toBe("desktop_computer_use_consent_required");

    const deniedAction = await fetch(`${url}/api/desktop/action`, {
      method: "POST",
      headers,
      body: JSON.stringify({ action: "click", ref: "@s1234abcd:e1" }),
    });
    expect(deniedAction.status).toBe(403);

    // Invalid consent body rejected with 400
    const badConsent = await fetch(`${url}/api/desktop/consent`, {
      method: "POST",
      headers,
      body: JSON.stringify({ enabled: "yes" }),
    });
    expect(badConsent.status).toBe(400);

    // Grant explicit consent
    const grantRes = await fetch(`${url}/api/desktop/consent`, {
      method: "POST",
      headers,
      body: JSON.stringify({ enabled: true, reason: "test_operator_opt_in" }),
    });
    expect(grantRes.status).toBe(200);
    const grantData = (await grantRes.json()) as { ok: boolean; consent: { enabled: boolean } };
    expect(grantData.ok).toBe(true);
    expect(grantData.consent.enabled).toBe(true);

    // Snapshot succeeds with honest simulated_unavailable mode & SVG surveillance frame
    const snapRes = await fetch(`${url}/api/desktop/snapshot`, { headers });
    expect(snapRes.status).toBe(200);
    const snapBody = (await snapRes.json()) as {
      ok: boolean;
      snapshot: {
        mode: string;
        fpsBudget: number;
        actionableRefs: unknown[];
        surveillanceFrameDataUrl: string;
        tree: { role: string; children?: unknown[] };
      };
    };
    expect(snapBody.ok).toBe(true);
    expect(snapBody.snapshot.mode).toBe("simulated_unavailable");
    expect(snapBody.snapshot.fpsBudget).toBe(1);
    expect(snapBody.snapshot.actionableRefs).toEqual([]);
    expect(snapBody.snapshot.surveillanceFrameDataUrl.startsWith("data:image/svg+xml;base64,")).toBe(true);
    const decodedSvg = Buffer.from(
      snapBody.snapshot.surveillanceFrameDataUrl.slice("data:image/svg+xml;base64,".length),
      "base64",
    ).toString("utf8");
    expect(decodedSvg).toContain("Bot Factory Desktop Surveillance Tile");
    expect(decodedSvg).toContain("CLI NOT INSTALLED");

    // Live action fails honestly with 503 when agent-desktop CLI is absent
    const missingCli = await fetch(`${url}/api/desktop/action`, {
      method: "POST",
      headers,
      body: JSON.stringify({ action: "click", ref: "@s1234abcd:e1" }),
    });
    expect(missingCli.status).toBe(503);
    expect(((await missingCli.json()) as { error: string }).error).toBe("agent_desktop_not_installed");

    // Revoking consent immediately restores fail-closed 403
    const revokeRes = await fetch(`${url}/api/desktop/consent`, {
      method: "POST",
      headers,
      body: JSON.stringify({ enabled: false }),
    });
    expect(revokeRes.status).toBe(200);
    const deniedAgain = await fetch(`${url}/api/desktop/snapshot`, { headers });
    expect(deniedAgain.status).toBe(403);
  });

  test("extracts nested agent-desktop v2 ref_id trees recursively, validates actions strictly, strips secret env vars, and scrubs output/data", async () => {
    expect(() => validateDesktopAction({ action: "shell_exec" })).toThrow("desktop_action_invalid");
    expect(() => validateDesktopAction({ action: "focus_window", windowTitle: "X" })).toThrow("desktop_action_invalid");
    expect(() => validateDesktopAction({ action: "click", ref: "@e1" })).toThrow("desktop_ref_invalid");
    expect(() => validateDesktopAction({ action: "click", ref: "--headed" })).toThrow("desktop_ref_invalid");
    expect(() => validateDesktopAction({ action: "type", ref: "@s8f3k2p9:e1", text: "bad\0nul" })).toThrow(
      "desktop_text_invalid",
    );
    expect(() => validateDesktopAction({ action: "press", key: "ctrl+s" })).toThrow("desktop_target_app_required");
    expect(() => validateDesktopAction({ action: "press", key: "--flag", targetApp: "Finder" })).toThrow(
      "desktop_key_invalid",
    );
    expect(() => validateDesktopAction({ action: "snapshot", targetApp: "-evil" })).toThrow("desktop_target_app_invalid");

    const seenCalls: Array<{ bin: string; args: string[]; env: Record<string, string> }> = [];
    const scrubber = new SecretScrubber({
      TEST_DESKTOP_SECRET: "sk-desktop-super-secret-value-9999",
    });

    const adapter = new AgentDesktopAdapter({
      scrubber,
      platform: "darwin",
      binaryResolver: () => "/usr/local/bin/agent-desktop",
      commandRunner: async (bin, args, env) => {
        seenCalls.push({ bin, args, env });
        if (args[0] === "snapshot") {
          // Authentic agent-desktop v2.7 nested JSON using `ref_id` at depth 4
          return {
            exitCode: 0,
            stdout: JSON.stringify({
              version: "2.7",
              ok: true,
              command: "snapshot",
              data: {
                tree: {
                  role: "Window",
                  name: "Finder token sk-desktop-super-secret-value-9999",
                  children: [
                    {
                      role: "Group",
                      name: "Toolbar",
                      children: [
                        {
                          role: "Group",
                          name: "Actions",
                          children: [
                            { ref_id: "@s8f3k2p9:e1", role: "Button", name: "Open Project" },
                            { ref_id: "@s8f3k2p9:e2", role: "TextField", name: "Search" },
                          ],
                        },
                      ],
                    },
                  ],
                },
              },
            }),
            stderr: "",
          };
        }
        return {
          exitCode: 0,
          stdout: JSON.stringify({
            version: "2.7",
            ok: true,
            command: args[0],
            data: { detail: "clicked ok with sk-desktop-super-secret-value-9999" },
          }),
          stderr: "",
        };
      },
    });

    const { url, headers } = createDaemonHarness(adapter);
    await fetch(`${url}/api/desktop/consent`, {
      method: "POST",
      headers,
      body: JSON.stringify({ enabled: true, reason: "live_mock_test" }),
    });

    const prevKey = process.env.OPENAI_API_KEY;
    const prevToken = process.env.BOT_FACTORY_TOKEN;
    process.env.OPENAI_API_KEY = "sk-should-not-leak-to-agent-desktop";
    process.env.BOT_FACTORY_TOKEN = "bf-token-should-not-leak";
    try {
      const snapRes = await fetch(`${url}/api/desktop/snapshot?targetApp=Finder`, { headers });
      expect(snapRes.status).toBe(200);
      const snapData = (await snapRes.json()) as {
        ok: boolean;
        snapshot: {
          mode: string;
          tree: { name: string };
          actionableRefs: Array<{ ref: string; role: string; name: string }>;
          surveillanceFrameDataUrl: string;
        };
      };
      expect(snapData.snapshot.mode).toBe("live_accessibility");
      expect(snapData.snapshot.tree.name).not.toContain("sk-desktop-super-secret-value-9999");
      expect(snapData.snapshot.actionableRefs).toEqual([
        { ref: "@s8f3k2p9:e1", role: "Button", name: "Open Project" },
        { ref: "@s8f3k2p9:e2", role: "TextField", name: "Search" },
      ]);
      const svgText = Buffer.from(
        snapData.snapshot.surveillanceFrameDataUrl.slice("data:image/svg+xml;base64,".length),
        "base64",
      ).toString("utf8");
      expect(svgText).toContain("[@s8f3k2p9:e1] Button: Open Project");

      const clickRes = await fetch(`${url}/api/desktop/action`, {
        method: "POST",
        headers,
        body: JSON.stringify({ action: "click", ref: snapData.snapshot.actionableRefs[0]?.ref }),
      });
      expect(clickRes.status).toBe(200);
      const clickData = (await clickRes.json()) as { ok: boolean; output: string; data?: { detail?: string } };
      expect(clickData.ok).toBe(true);
      expect(clickData.output).not.toContain("sk-desktop-super-secret-value-9999");
      expect(clickData.data?.detail).not.toContain("sk-desktop-super-secret-value-9999");

      const invalidRes = await fetch(`${url}/api/desktop/action`, {
        method: "POST",
        headers,
        body: JSON.stringify({ action: "click", ref: "not-a-ref" }),
      });
      expect(invalidRes.status).toBe(400);

      expect(seenCalls.length).toBe(2);
      expect(seenCalls[0]?.args).toEqual(["snapshot", "-i", "--compact", "--max-depth", "6", "--app=Finder"]);
      expect(seenCalls[1]?.args).toEqual(["click", "--", "@s8f3k2p9:e1"]);
      expect(seenCalls[0]?.args.includes("--headed")).toBe(false);
      expect(seenCalls[1]?.args.includes("--headed")).toBe(false);
      expect(seenCalls[0]?.env.OPENAI_API_KEY).toBeUndefined();
      expect(seenCalls[0]?.env.BOT_FACTORY_TOKEN).toBeUndefined();
      expect(seenCalls[0]?.env.BOT_FACTORY_DESKTOP_HEADLESS).toBe("1");
    } finally {
      if (prevKey === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = prevKey;
      if (prevToken === undefined) delete process.env.BOT_FACTORY_TOKEN;
      else process.env.BOT_FACTORY_TOKEN = prevToken;
    }

    // Verify graceful session_unavailable handling on structured error AND non-JSON stdout
    for (const stdout of [
      JSON.stringify({
        version: "2.7",
        ok: false,
        command: "snapshot",
        error: { code: "INTERNAL", message: "EnumWindows failed to enumerate top-level windows" },
      }),
      "non-json garbage output",
    ]) {
      const isolatedAdapter = new AgentDesktopAdapter({
        scrubber,
        platform: "win32",
        binaryResolver: () => "C:\\npm\\agent-desktop.cmd",
        commandRunner: async () => ({ exitCode: 0, stdout, stderr: "" }),
      });
      isolatedAdapter.setConsent(true, "test");
      const isoSnap = await isolatedAdapter.captureSnapshot();
      expect(isoSnap.mode).toBe("session_unavailable");
      expect(isoSnap.surveillanceFrameDataUrl.startsWith("data:image/svg+xml;base64,")).toBe(true);
    }
  });

  test("scaffolds Rust/Tauri v2 desktop shell with loopback CSP, capabilities, port 4310, and daemon cleanup", () => {
    const root = resolve(import.meta.dir, "..");
    const pkgPath = join(root, "apps/desktop/package.json");
    const cargoPath = join(root, "apps/desktop/src-tauri/Cargo.toml");
    const buildRsPath = join(root, "apps/desktop/src-tauri/build.rs");
    const tauriConfPath = join(root, "apps/desktop/src-tauri/tauri.conf.json");
    const capPath = join(root, "apps/desktop/src-tauri/capabilities/default.json");
    const mainRsPath = join(root, "apps/desktop/src-tauri/src/main.rs");
    const docPath = join(root, "docs/architecture/desktop-use-and-tauri.md");

    for (const p of [pkgPath, cargoPath, buildRsPath, tauriConfPath, capPath, mainRsPath, docPath]) {
      expect(existsSync(p)).toBe(true);
    }

    const cargo = readFileSync(cargoPath, "utf8");
    expect(cargo).toContain('name = "bot-factory-desktop"');
    expect(cargo).toContain('rust-version = "1.77"');
    expect(cargo).toContain('tauri = { version = "2"');
    expect(cargo).toContain('tauri-build = { version = "2"');

    const conf = JSON.parse(readFileSync(tauriConfPath, "utf8")) as {
      productName: string;
      identifier: string;
      build: { beforeDevCommand: string; beforeBuildCommand: string; devUrl: string; frontendDist: string };
      app: { windows: Array<{ backgroundColor: string; titleBarStyle: string }>; security: { csp: string } };
      bundle: { active: boolean };
    };
    expect(conf.productName).toBe("Bot Factory Studio");
    expect(conf.build.beforeDevCommand).toContain("--cwd ../..");
    expect(conf.build.beforeBuildCommand).toContain("--cwd ../..");
    expect(conf.build.devUrl).toBe("http://127.0.0.1:5173");
    expect(conf.build.frontendDist).toBe("../../web/dist");
    expect(conf.app.windows[0]?.backgroundColor).toBe("#0B0D12");
    expect(conf.app.security.csp).toContain("127.0.0.1");
    expect(conf.app.security.csp).toContain("localhost");
    expect(conf.app.security.csp).not.toContain("0.0.0.0");
    expect(conf.bundle.active).toBe(false);

    const cap = JSON.parse(readFileSync(capPath, "utf8")) as { windows: string[]; permissions: string[] };
    expect(cap.windows).toContain("main");
    expect(cap.permissions).toContain("core:default");

    const mainRs = readFileSync(mainRsPath, "utf8");
    expect(mainRs).toContain("DEFAULT_DAEMON_PORT: u16 = 4310");
    expect(mainRs).toContain("http://127.0.0.1:4310");
    expect(mainRs).toContain("rest.contains('@')");
    expect(mainRs).toContain("BOT_FACTORY_PORT");
    expect(mainRs).toContain("daemon_status");
    expect(mainRs).toContain("stop_daemon");
    expect(mainRs).toContain("RunEvent::Exit");
    expect(mainRs).toContain("terminate_child");

    const doc = readFileSync(docPath, "utf8");
    expect(doc).toContain("vercel-labs/agent-desktop");
    expect(doc).toContain("desktop_computer_use_consent_required");
    expect(doc).toContain("127.0.0.1");
  });
});
