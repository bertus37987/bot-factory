import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { SecretScrubber } from "../config";
import { validateLoopbackProbeUrl } from "./autonomousBrowserBridge";

/* --------------------------------------------------------------------------
 * browser-use Local Adapter (Informed by C:\Users\willy\browser-use intel)
 *
 * Detects a local browser-use installation (PATH binary, env override, or
 * standard local checkout venv such as ~/browser-use/.venv) and provides a
 * strictly loopback-only, scrubbed-env inspection bridge with bounded timeout
 * and Windows process-tree cleanup (taskkill /F /T).
 * ------------------------------------------------------------------------ */

export interface BrowserUseDetection {
  installed: boolean;
  pythonPath: string | null;
  cliPath: string | null;
  repoDir: string | null;
  source: "env" | "path" | "local_venv" | "none";
}

export interface BrowserUseInspectResult {
  ok: boolean;
  url: string;
  title: string;
  engine: "browser_use" | "unavailable";
  durationMs: number;
  interactiveCount: number;
  excerpt: string;
  error?: string;
}

const SAFE_ENV_KEYS = new Set([
  "PATH",
  "PATHEXT",
  "SYSTEMROOT",
  "COMSPEC",
  "WINDIR",
  "TEMP",
  "TMP",
  "TMPDIR",
  "HOME",
  "USERPROFILE",
  "LOCALAPPDATA",
  "APPDATA",
  "LANG",
  "LC_ALL",
]);

function buildMinimalEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (typeof v === "string" && SAFE_ENV_KEYS.has(k.toUpperCase())) {
      env[k] = v;
    }
  }
  env.PYTHONUTF8 = "1";
  env.ANONYMIZED_TELEMETRY = "false";
  return env;
}

export function detectBrowserUseRuntime(opts?: {
  env?: Record<string, string | undefined>;
  whichFn?: (bin: string) => string | null;
  existsFn?: (p: string) => boolean;
  homeDir?: string;
}): BrowserUseDetection {
  const env = opts?.env ?? process.env;
  const whichFn = opts?.whichFn ?? ((bin: string) => Bun.which(bin) ?? null);
  const existsFn = opts?.existsFn ?? existsSync;
  const home = opts?.homeDir ?? homedir();

  const envPy = env.BOT_FACTORY_BROWSER_USE_PYTHON?.trim();
  if (envPy && existsFn(envPy)) {
    return { installed: true, pythonPath: envPy, cliPath: null, repoDir: null, source: "env" };
  }

  const cliPath = whichFn("browser-use");
  if (cliPath) {
    return { installed: true, pythonPath: null, cliPath, repoDir: null, source: "path" };
  }

  const candidateRepo = join(home, "browser-use");
  const venvPy =
    process.platform === "win32"
      ? join(candidateRepo, ".venv", "Scripts", "python.exe")
      : join(candidateRepo, ".venv", "bin", "python");
  if (existsFn(venvPy)) {
    return {
      installed: true,
      pythonPath: venvPy,
      cliPath: null,
      repoDir: candidateRepo,
      source: "local_venv",
    };
  }

  return { installed: false, pythonPath: null, cliPath: null, repoDir: null, source: "none" };
}

const BROWSER_USE_INSPECT_PY = `
import json, os, sys
url = os.environ["BF_BU_URL"]
try:
    import browser_use
    ver = getattr(browser_use, "__version__", "installed")
except Exception as e:
    print(json.dumps({"ok": False, "title": "", "interactiveCount": 0, "excerpt": "", "error": f"browser_use_import_failed:{e}"}))
    sys.exit(0)

try:
    from playwright.sync_api import sync_playwright
    with sync_playwright() as p:
        b = p.chromium.launch(headless=True)
        page = b.new_page()
        page.goto(url, wait_until="domcontentloaded", timeout=int(os.environ.get("BF_BU_TIMEOUT_MS", "12000")))
        title = page.title() or ""
        interactive = page.locator("a,button,input,select,textarea,[role='button']").count()
        excerpt = (page.inner_text("body") or "")[:400]
        b.close()
    print(json.dumps({"ok": True, "title": title, "interactiveCount": int(interactive), "excerpt": excerpt, "version": str(ver)}))
except Exception as e:
    print(json.dumps({"ok": False, "title": "", "interactiveCount": 0, "excerpt": "", "error": str(e)[:280]}))
`;

export async function runBrowserUseLoopbackInspect(opts: {
  url: string;
  scrubber: SecretScrubber;
  timeoutMs?: number;
  detection?: BrowserUseDetection;
}): Promise<BrowserUseInspectResult> {
  const start = Date.now();
  const safeUrl = validateLoopbackProbeUrl(opts.url);
  const scrubbedUrl = opts.scrubber.scrub(safeUrl);
  const det = opts.detection ?? detectBrowserUseRuntime();

  if (!det.installed || !det.pythonPath) {
    return {
      ok: false,
      url: scrubbedUrl,
      title: "",
      engine: "unavailable",
      durationMs: Math.max(1, Date.now() - start),
      interactiveCount: 0,
      excerpt: "",
      error: "browser_use_python_venv_unavailable",
    };
  }

  const timeoutMs = Math.max(2_000, Math.min(25_000, Math.trunc(opts.timeoutMs ?? 12_000)));
  const proc = Bun.spawn([det.pythonPath, "-c", BROWSER_USE_INSPECT_PY], {
    env: { ...buildMinimalEnv(), BF_BU_URL: safeUrl, BF_BU_TIMEOUT_MS: String(timeoutMs) },
    stdin: "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });

  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    if (process.platform === "win32" && proc.pid) {
      try {
        Bun.spawnSync(["taskkill", "/F", "/T", "/PID", String(proc.pid)], {
          stdin: "ignore",
          stdout: "ignore",
          stderr: "ignore",
        });
      } catch {
        // ignore
      }
    }
    try {
      proc.kill();
    } catch {
      // ignore
    }
  }, timeoutMs + 2_000);

  try {
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (timedOut) {
      return {
        ok: false,
        url: scrubbedUrl,
        title: "",
        engine: "browser_use",
        durationMs: Math.max(1, Date.now() - start),
        interactiveCount: 0,
        excerpt: "",
        error: `browser_use_timeout:${timeoutMs}ms`,
      };
    }
    if (code !== 0 || !stdout.trim()) {
      return {
        ok: false,
        url: scrubbedUrl,
        title: "",
        engine: "browser_use",
        durationMs: Math.max(1, Date.now() - start),
        interactiveCount: 0,
        excerpt: "",
        error: opts.scrubber.scrub(stderr || `exit_${code}`).slice(0, 280),
      };
    }
    const parsed = JSON.parse(stdout.trim()) as {
      ok?: boolean;
      title?: string;
      interactiveCount?: number;
      excerpt?: string;
      error?: string;
    };
    return {
      ok: Boolean(parsed.ok),
      url: scrubbedUrl,
      title: opts.scrubber.scrub(String(parsed.title ?? "")).slice(0, 200),
      engine: "browser_use",
      durationMs: Math.max(1, Date.now() - start),
      interactiveCount: Number(parsed.interactiveCount ?? 0),
      excerpt: opts.scrubber.scrub(String(parsed.excerpt ?? "")).slice(0, 400),
      ...(parsed.error ? { error: opts.scrubber.scrub(String(parsed.error)).slice(0, 280) } : {}),
    };
  } finally {
    clearTimeout(timer);
  }
}
