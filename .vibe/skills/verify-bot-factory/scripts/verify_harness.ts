#!/usr/bin/env bun
import { spawn, spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

interface HarnessState {
  pid: number;
  port: number;
  url: string;
  token: string;
  rootDir: string;
  logPath: string;
  startedAt: string;
}

const ALLOWED_FEATURES = new Set(["onboarding", "theme-and-browser", "smoke"]);

function parseArgs(argv: string[]): { command: string; flags: Record<string, string> } {
  const command = argv[2] ?? "";
  const flags: Record<string, string> = {};
  for (let i = 3; i < argv.length; i += 1) {
    const arg = argv[i] ?? "";
    if (!arg.startsWith("--")) continue;
    const eq = arg.indexOf("=");
    if (eq > 2) {
      flags[arg.slice(2, eq)] = arg.slice(eq + 1);
      continue;
    }
    const key = arg.slice(2);
    const val = argv[i + 1] && !argv[i + 1]!.startsWith("--") ? argv[i + 1]! : "true";
    flags[key] = val;
    if (val !== "true") i += 1;
  }
  return { command, flags };
}

function resolvePythonBin(): string {
  const envPy = process.env.PYTHON?.trim();
  if (envPy) return envPy;
  const order = process.platform === "win32" ? ["python", "python3"] : ["python3", "python"];
  for (const name of order) {
    const found = Bun.which(name);
    if (found && !found.toLowerCase().includes("\\windowsapps\\")) {
      return found;
    }
  }
  return process.platform === "win32" ? "python" : "python3";
}

function scrubToken(text: string, token: string): string {
  if (!text || !token) return text;
  return text.split(token).join("[REDACTED_TOKEN]");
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
  // Detached POSIX child leads its own process group (-pid); fall back to direct pid
  const signalGroup = (sig: NodeJS.Signals) => {
    try {
      process.kill(-pid, sig);
    } catch {
      try {
        process.kill(pid, sig);
      } catch {
        // already dead
      }
    }
  };
  signalGroup("SIGTERM");
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline && isPidAlive(pid)) {
    Bun.sleepSync(100);
  }
  if (isPidAlive(pid)) {
    signalGroup("SIGKILL");
  }
}

function isInsideDir(candidate: string, root: string): boolean {
  const normCand = process.platform === "win32" ? resolve(candidate).toLowerCase() : resolve(candidate);
  const normRoot = process.platform === "win32" ? resolve(root).toLowerCase() : resolve(root);
  const rel = relative(normRoot, normCand);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function safeRmDir(dir: string): boolean {
  if (!dir || !existsSync(dir)) return true;
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 75 });
  } catch {
    // ignore transient lock
  }
  return !existsSync(dir);
}

const REPO_ROOT = resolve(import.meta.dir, "..", "..", "..", "..");

async function cmdLaunch(flags: Record<string, string>): Promise<void> {
  const statePath = resolve(flags.state ?? join(tmpdir(), "bf-verify-state.json"));
  // Clean up any prior live harness daemon referenced by statePath before overwriting
  if (existsSync(statePath)) {
    try {
      const prev = JSON.parse(readFileSync(statePath, "utf8")) as Partial<HarnessState>;
      if (typeof prev.pid === "number" && prev.pid > 0) killProcessTree(prev.pid);
      if (typeof prev.rootDir === "string") safeRmDir(prev.rootDir);
    } catch {
      // ignore corrupt prior state
    }
  }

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
}, null, 2), { encoding: "utf8", mode: 0o600 });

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
    const rawLogs = existsSync(logPath) ? readFileSync(logPath, "utf8") : "";
    const redactedLogs = rawLogs.replace(/token=[A-Za-z0-9._-]+/gi, "token=[REDACTED_TOKEN]");
    safeRmDir(rootDir);
    console.error(JSON.stringify({ ok: false, error: "daemon_launch_timeout", logs: redactedLogs }, null, 2));
    process.exit(1);
  }

  writeFileSync(statePath, JSON.stringify(state, null, 2), { encoding: "utf8", mode: 0o600 });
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

  const pyBin = resolvePythonBin();
  const pyCheck = spawnSync(
    pyBin,
    [
      "-c",
      "import os; from playwright.sync_api import sync_playwright\nwith sync_playwright() as p:\n  exe = p.chromium.executable_path\n  assert os.path.exists(exe), f'missing:{exe}'\n  print('ok:' + exe)",
    ],
    { encoding: "utf8", timeout: 20_000 },
  );
  checks.push({
    name: "playwright_chromium",
    ok: pyCheck.status === 0 && (pyCheck.stdout ?? "").includes("ok:"),
    detail:
      pyCheck.status === 0
        ? (pyCheck.stdout ?? "").trim()
        : (pyCheck.stderr || "python playwright chromium unavailable").trim(),
  });

  if (!existsSync(statePath)) {
    checks.push({ name: "state_file", ok: false, detail: `missing ${statePath}` });
    console.log(JSON.stringify({ ok: false, checks }, null, 2));
    process.exit(1);
  }

  const state = JSON.parse(readFileSync(statePath, "utf8")) as HarnessState;
  checks.push({ name: "daemon_pid_alive", ok: isPidAlive(state.pid), detail: `pid=${state.pid}` });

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
  if (!ALLOWED_FEATURES.has(feature)) {
    console.error(
      JSON.stringify({
        ok: false,
        error: "unknown_feature",
        allowed: [...ALLOWED_FEATURES],
      }),
    );
    process.exit(2);
  }
  const evidenceDir = resolve(flags.evidence ?? join(tmpdir(), "bf-verify-evidence"));

  if (!existsSync(statePath)) {
    console.error(JSON.stringify({ ok: false, error: `missing state file: ${statePath}` }));
    process.exit(1);
  }
  const state = JSON.parse(readFileSync(statePath, "utf8")) as HarnessState;
  if (isInsideDir(evidenceDir, state.rootDir)) {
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

def scrub(s):
    return str(s).replace(token, "[REDACTED_TOKEN]") if token else str(s)

t0 = time.time()
console_errors = []
page_errors = []
assertions = []
fatal_error = None

try:
    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True)
        try:
            context = browser.new_context(viewport={"width": 1440, "height": 900})
            page = context.new_page()
            page.on("console", lambda msg: console_errors.append(scrub(msg.text)) if msg.type == "error" else None)
            page.on("pageerror", lambda err: page_errors.append(scrub(err)))

            # Authenticate via HttpOnly cookie redirect (/?token=... -> /)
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

                # Step 1 (Hardware) -> Step 2 (Provider Keys) -> Step 3 (Merge Authority) -> Enter Bot Factory
                page.locator('[data-testid="onboarding-wizard-modal"] button:has-text("Next")').click()
                page.wait_for_timeout(200)
                page.locator('[data-testid="onboarding-wizard-modal"] button:has-text("Next")').click()
                page.wait_for_timeout(200)
                page.locator('[data-testid="onboarding-wizard-modal"] button:has-text("Enter Bot Factory")').click()
                modal.wait_for(state="hidden", timeout=5000)
                assertions.append({"name": "onboarding_completed_and_closed", "passed": True})
            else:
                page.screenshot(path=before_png, full_page=False)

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

            browser_btn = page.locator('button[title="Toggle In-App Browser"]')
            browser_btn.click()
            page.locator(".browser-sidebar, .in-app-browser, [class*='browser-workspace']").first.wait_for(state="visible", timeout=5000)
            assertions.append({"name": "browser_sidebar_visible", "passed": True})
            page.screenshot(path=after_png, full_page=False)
        finally:
            browser.close()
except Exception as exc:
    fatal_error = scrub(exc)

all_passed = (
    fatal_error is None
    and len(page_errors) == 0
    and len(console_errors) == 0
    and len(assertions) > 0
    and all(a["passed"] for a in assertions)
)
report = {
    "ok": all_passed,
    "feature": feature,
    "url": url,
    "durationMs": int((time.time() - t0) * 1000),
    "assertions": assertions,
    "consoleErrors": console_errors,
    "pageErrors": page_errors,
    "fatalError": fatal_error,
    "evidence": {"beforePng": before_png, "afterPng": after_png, "reportPath": report_path},
    "timestamp": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
}
with open(report_path, "w", encoding="utf-8") as f:
    json.dump(report, f, indent=2)
print(json.dumps(report, indent=2))
sys.exit(0 if all_passed else 1)
`;
  writeFileSync(driverScript, pyCode, "utf8");

  const run = spawnSync(resolvePythonBin(), [driverScript], {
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

  if (run.stdout) process.stdout.write(scrubToken(run.stdout, state.token));
  if (run.stderr) process.stderr.write(scrubToken(run.stderr, state.token));
  process.exit(run.status ?? 1);
}

async function cmdCleanup(flags: Record<string, string>): Promise<void> {
  const statePath = resolve(flags.state ?? join(tmpdir(), "bf-verify-state.json"));
  const evidenceDir = flags.evidence ? resolve(flags.evidence) : null;
  const evidenceExistedBefore = evidenceDir ? existsSync(evidenceDir) : false;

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
  const rootDirRemoved = rootDir ? safeRmDir(rootDir) : true;
  if (existsSync(statePath)) {
    try {
      rmSync(statePath, { force: true });
    } catch {
      // ignore
    }
  }

  const evidenceIntact = evidenceDir && evidenceExistedBefore ? existsSync(evidenceDir) : null;
  const ok = !stillAlive && rootDirRemoved && (evidenceIntact === null || evidenceIntact);
  console.log(
    JSON.stringify(
      {
        ok,
        killedPid: pid,
        pidStillAlive: stillAlive,
        rootDirRemoved,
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
