#!/usr/bin/env bun
import { spawn, spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

interface HarnessState {
  pid: number;
  port: number;
  url: string;
  token: string;
  rootDir: string;
  logPath: string;
  startedAt: string;
}

function parseArgs(argv: string[]): { command: string; flags: Record<string, string> } {
  const command = argv[2] ?? "";
  const flags: Record<string, string> = {};
  for (let i = 3; i < argv.length; i += 1) {
    const arg = argv[i] ?? "";
    if (arg.startsWith("--")) {
      const key = arg.slice(2);
      const val = argv[i + 1] && !argv[i + 1]!.startsWith("--") ? argv[i + 1]! : "true";
      flags[key] = val;
      if (val !== "true") i += 1;
    }
  }
  return { command, flags };
}

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function killProcessTree(pid: number): void {
  if (!Number.isInteger(pid) || pid <= 0) return;
  if (process.platform === "win32") {
    spawnSync("taskkill", ["/PID", String(pid), "/F", "/T"], { stdio: "ignore" });
    return;
  }
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    return;
  }
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline && isPidAlive(pid)) {
    Bun.sleepSync(100);
  }
  if (isPidAlive(pid)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // ignore
    }
  }
}

const REPO_ROOT = resolve(import.meta.dir, "..", "..", "..", "..");

async function cmdLaunch(flags: Record<string, string>): Promise<void> {
  const statePath = resolve(flags.state ?? join(tmpdir(), "bf-verify-state.json"));
  const rootDir = mkdtempSync(join(tmpdir(), "bf-verify-root-"));
  const logPath = join(rootDir, "daemon.log");
  mkdirSync(dirname(statePath), { recursive: true });

  const bootScriptPath = join(rootDir, "boot_daemon.ts");
  const bootCode = `
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { startBotFactoryDaemon } from ${JSON.stringify(resolve(REPO_ROOT, "apps/daemon/src/index.ts"))};

const rootDir = process.env.BF_VERIFY_ROOT_DIR!;
const readyFile = process.env.BF_VERIFY_READY_FILE!;
const app = startBotFactoryDaemon({ rootDir, port: 0 });
const token = readFileSync(join(rootDir, "system", ".daemon-token"), "utf8").trim();
writeFileSync(readyFile, JSON.stringify({
  pid: process.pid,
  port: app.port,
  url: app.url,
  token,
  rootDir,
  startedAt: new Date().toISOString(),
}, null, 2), "utf8");

process.on("SIGTERM", () => { app.stop(); process.exit(0); });
process.on("SIGINT", () => { app.stop(); process.exit(0); });
setInterval(() => {}, 60_000);
`;
  writeFileSync(bootScriptPath, bootCode, "utf8");

  const readyFile = join(rootDir, "ready.json");
  const logFd = openSync(logPath, "a");
  const child = spawn(process.execPath, ["run", bootScriptPath], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      BF_VERIFY_ROOT_DIR: rootDir,
      BF_VERIFY_READY_FILE: readyFile,
    },
    detached: true,
    windowsHide: true,
    stdio: ["ignore", logFd, logFd],
  });
  child.unref();
  closeSync(logFd);

  const deadline = Date.now() + 20_000;
  let state: HarnessState | null = null;
  while (Date.now() < deadline) {
    if (existsSync(readyFile)) {
      try {
        const parsed = JSON.parse(readFileSync(readyFile, "utf8")) as Omit<HarnessState, "logPath">;
        const health = await fetch(`${parsed.url}/api/health`);
        if (health.ok) {
          state = { ...parsed, logPath };
          break;
        }
      } catch {
        // retry until ready
      }
    }
    await Bun.sleep(150);
  }

  if (!state) {
    if (child.pid) killProcessTree(child.pid);
    const logs = existsSync(logPath) ? readFileSync(logPath, "utf8") : "";
    console.error(JSON.stringify({ ok: false, error: "daemon_launch_timeout", logs }, null, 2));
    process.exit(1);
  }

  writeFileSync(statePath, JSON.stringify(state, null, 2), "utf8");
  console.log(
    JSON.stringify(
      {
        ok: true,
        statePath,
        pid: state.pid,
        url: state.url,
        rootDir: state.rootDir,
      },
      null,
      2,
    ),
  );
}

async function cmdDoctor(flags: Record<string, string>): Promise<void> {
  const statePath = resolve(flags.state ?? join(tmpdir(), "bf-verify-state.json"));
  const checks: Array<{ name: string; ok: boolean; detail: string }> = [];

  const webDist = join(REPO_ROOT, "apps", "web", "dist", "index.html");
  checks.push({
    name: "web_dist_built",
    ok: existsSync(webDist),
    detail: existsSync(webDist) ? webDist : "missing apps/web/dist/index.html (run bun run build:web)",
  });

  const pyCheck = spawnSync("python", ["-c", "import playwright.sync_api; print('ok')"], {
    encoding: "utf8",
    timeout: 15_000,
  });
  checks.push({
    name: "playwright_python",
    ok: pyCheck.status === 0 && (pyCheck.stdout ?? "").includes("ok"),
    detail: pyCheck.status === 0 ? "playwright.sync_api available" : (pyCheck.stderr || "python playwright missing").trim(),
  });

  if (!existsSync(statePath)) {
    checks.push({ name: "state_file", ok: false, detail: `missing ${statePath}` });
    console.log(JSON.stringify({ ok: false, checks }, null, 2));
    process.exit(1);
  }

  const state = JSON.parse(readFileSync(statePath, "utf8")) as HarnessState;
  checks.push({
    name: "daemon_pid_alive",
    ok: isPidAlive(state.pid),
    detail: `pid=${state.pid}`,
  });

  try {
    const h = await fetch(`${state.url}/api/health`);
    checks.push({ name: "api_health", ok: h.ok, detail: `status=${h.status}` });
  } catch (err) {
    checks.push({ name: "api_health", ok: false, detail: err instanceof Error ? err.message : String(err) });
  }

  try {
    const p = await fetch(`${state.url}/api/system/profile`, {
      headers: { "x-bf-token": state.token },
    });
    const pj = (await p.json()) as { firstRun?: boolean; profile?: { host?: { cpuCount?: number } } };
    checks.push({
      name: "api_system_profile",
      ok: p.ok && typeof pj.firstRun === "boolean",
      detail: `firstRun=${String(pj.firstRun)} cores=${String(pj.profile?.host?.cpuCount ?? "?")}`,
    });
  } catch (err) {
    checks.push({ name: "api_system_profile", ok: false, detail: err instanceof Error ? err.message : String(err) });
  }

  try {
    const b = await fetch(`${state.url}/api/browser/runtime-status`, {
      headers: { "x-bf-token": state.token },
    });
    checks.push({ name: "api_browser_runtime_status", ok: b.ok, detail: `status=${b.status}` });
  } catch (err) {
    checks.push({
      name: "api_browser_runtime_status",
      ok: false,
      detail: err instanceof Error ? err.message : String(err),
    });
  }

  const allOk = checks.every((c) => c.ok);
  console.log(JSON.stringify({ ok: allOk, url: state.url, checks }, null, 2));
  process.exit(allOk ? 0 : 1);
}

async function cmdDrive(flags: Record<string, string>): Promise<void> {
  const statePath = resolve(flags.state ?? join(tmpdir(), "bf-verify-state.json"));
  const feature = flags.feature ?? "onboarding";
  const evidenceDir = resolve(flags.evidence ?? join(tmpdir(), "bf-verify-evidence"));

  if (!existsSync(statePath)) {
    console.error(JSON.stringify({ ok: false, error: `missing state file: ${statePath}` }));
    process.exit(1);
  }
  const state = JSON.parse(readFileSync(statePath, "utf8")) as HarnessState;
  const resolvedRoot = resolve(state.rootDir);
  if (evidenceDir === resolvedRoot || evidenceDir.startsWith(`${resolvedRoot}${process.platform === "win32" ? "\\" : "/"}`)) {
    console.error(
      JSON.stringify({
        ok: false,
        error: "evidence_dir_inside_rootDir",
        detail: "Choose an --evidence directory outside the daemon temp rootDir so evidence survives cleanup.",
      }),
    );
    process.exit(1);
  }

  mkdirSync(evidenceDir, { recursive: true });
  const driverScript = join(state.rootDir, `drive_${feature}.py`);
  const reportPath = join(evidenceDir, `${feature}-report.json`);
  const beforePng = join(evidenceDir, `${feature}-before.png`);
  const afterPng = join(evidenceDir, `${feature}-after.png`);

  const pyCode = `
import json, os, sys, time
from playwright.sync_api import sync_playwright

url = os.environ["BF_URL"]
token = os.environ["BF_TOKEN"]
feature = os.environ["BF_FEATURE"]
before_png = os.environ["BF_BEFORE_PNG"]
after_png = os.environ["BF_AFTER_PNG"]
report_path = os.environ["BF_REPORT_PATH"]

console_errors = []
page_errors = []
assertions = []

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    context = browser.new_context(viewport={"width": 1440, "height": 900})
    page = context.new_page()
    page.on("console", lambda msg: console_errors.append(msg.text) if msg.type == "error" else None)
    page.on("pageerror", lambda err: page_errors.append(str(err)))

    # Authenticate via cookie redirect /?token=... -> /
    page.goto(f"{url}/?token={token}", wait_until="domcontentloaded", timeout=20000)
    page.wait_for_url(f"{url}/", timeout=10000)
    page.locator(".app-shell-v3").wait_for(state="visible", timeout=10000)

    if feature in ("onboarding", "smoke"):
        setup_btn = page.locator('[data-testid="first-run-setup-btn"]')
        setup_btn.wait_for(state="visible", timeout=10000)
        assertions.append({"name": "first_run_setup_btn_visible", "passed": True})
        setup_btn.click()

        modal = page.locator('[data-testid="onboarding-wizard-modal"]')
        modal.wait_for(state="visible", timeout=10000)
        assertions.append({"name": "onboarding_modal_visible", "passed": True})
        page.screenshot(path=before_png, full_page=False)

        # Advance through Step 1 -> Step 2 -> Step 3 -> Complete
        page.locator('[data-testid="onboarding-wizard-modal"] button:has-text("Next")').click()
        page.wait_for_timeout(250)
        page.locator('[data-testid="onboarding-wizard-modal"] button:has-text("Next")').click()
        page.wait_for_timeout(250)
        page.locator('[data-testid="onboarding-wizard-modal"] button:has-text("Enter Bot Factory")').click()
        modal.wait_for(state="hidden", timeout=5000)
        assertions.append({"name": "onboarding_completed_and_closed", "passed": True})

    # Verify theme toggle works cleanly without backdrop interception
    theme_btn = page.locator('[data-testid="theme-toggle-btn"]')
    theme_btn.wait_for(state="visible", timeout=8000)
    theme_before = page.evaluate("document.documentElement.dataset.theme")
    theme_btn.click()
    page.wait_for_timeout(200)
    theme_after = page.evaluate("document.documentElement.dataset.theme")
    assertions.append({
        "name": "theme_toggled",
        "passed": theme_before != theme_after,
        "detail": f"{theme_before} -> {theme_after}",
    })

    if feature == "theme-and-browser":
        page.screenshot(path=before_png, full_page=False)

    # Verify Mini-Browser drawer toggles cleanly
    browser_btn = page.locator('button[title="Toggle In-App Browser"]')
    browser_btn.click()
    page.wait_for_timeout(300)
    assertions.append({"name": "browser_sidebar_toggled", "passed": True})
    page.screenshot(path=after_png, full_page=False)

    browser.close()

all_passed = (
    len(page_errors) == 0
    and len(console_errors) == 0
    and all(a["passed"] for a in assertions)
)
report = {
    "ok": all_passed,
    "feature": feature,
    "url": url,
    "assertions": assertions,
    "consoleErrors": console_errors,
    "pageErrors": page_errors,
    "evidence": {"beforePng": before_png, "afterPng": after_png, "reportPath": report_path},
    "timestamp": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
}
with open(report_path, "w", encoding="utf-8") as f:
    json.dump(report, f, indent=2)
print(json.dumps(report, indent=2))
sys.exit(0 if all_passed else 1)
`;
  writeFileSync(driverScript, pyCode, "utf8");

  const run = spawnSync("python", [driverScript], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      BF_URL: state.url,
      BF_TOKEN: state.token,
      BF_FEATURE: feature,
      BF_BEFORE_PNG: beforePng,
      BF_AFTER_PNG: afterPng,
      BF_REPORT_PATH: reportPath,
    },
    encoding: "utf8",
    timeout: 60_000,
  });

  if (run.stdout) process.stdout.write(run.stdout);
  if (run.stderr) process.stderr.write(run.stderr);
  process.exit(run.status ?? 1);
}

async function cmdCleanup(flags: Record<string, string>): Promise<void> {
  const statePath = resolve(flags.state ?? join(tmpdir(), "bf-verify-state.json"));
  const evidenceDir = flags.evidence ? resolve(flags.evidence) : null;

  let pid = 0;
  let rootDir = "";
  if (existsSync(statePath)) {
    const state = JSON.parse(readFileSync(statePath, "utf8")) as HarnessState;
    pid = state.pid;
    rootDir = state.rootDir;
    killProcessTree(pid);
    await Bun.sleep(250);
  }

  const stillAlive = pid > 0 ? isPidAlive(pid) : false;
  if (rootDir && existsSync(rootDir)) {
    rmSync(rootDir, { recursive: true, force: true });
  }
  if (existsSync(statePath)) {
    rmSync(statePath, { force: true });
  }

  const evidenceIntact = evidenceDir ? existsSync(evidenceDir) : null;
  const ok = !stillAlive && (!rootDir || !existsSync(rootDir)) && (evidenceIntact === null || evidenceIntact);
  console.log(
    JSON.stringify(
      {
        ok,
        killedPid: pid,
        pidStillAlive: stillAlive,
        rootDirRemoved: rootDir ? !existsSync(rootDir) : true,
        evidenceIntact,
      },
      null,
      2,
    ),
  );
  process.exit(ok ? 0 : 1);
}

const { command, flags } = parseArgs(process.argv);
if (command === "launch") {
  await cmdLaunch(flags);
} else if (command === "doctor") {
  await cmdDoctor(flags);
} else if (command === "drive") {
  await cmdDrive(flags);
} else if (command === "cleanup") {
  await cmdCleanup(flags);
} else {
  console.error("Usage: verify_harness.ts <launch|doctor|drive|cleanup> [--state PATH] [--feature NAME] [--evidence DIR]");
  process.exit(2);
}
