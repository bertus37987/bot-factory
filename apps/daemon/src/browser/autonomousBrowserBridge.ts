import type { VerificationCheckResult } from "@bot-factory/shared";
import type { SecretScrubber } from "../config";

export interface BrowserRuntimeStatus {
  browserUseInstalled: boolean;
  browserUsePath: string | null;
  playwrightPythonAvailable: boolean;
  cdpBridgeReady: boolean;
  loopbackOnly: true;
}

export interface BrowserCdpProbeReport {
  ok: boolean;
  url: string;
  title: string;
  durationMs: number;
  consoleErrors: string[];
  pageErrors: string[];
  failedRequests: Array<{ url: string; status: number }>;
  verdict: "pass" | "fail";
  engine: "playwright_cdp" | "injected_runner" | "unavailable";
  note: string;
}

export type BrowserProbeRunner = (
  url: string,
  env: Record<string, string>,
  timeoutMs: number,
) => Promise<{
  ok: boolean;
  title: string;
  consoleErrors: string[];
  pageErrors: string[];
  failedRequests: Array<{ url: string; status: number }>;
}>;

const SAFE_PROBE_ENV_KEYS = [
  "PATH",
  "Path",
  "PATHEXT",
  "SYSTEMROOT",
  "SystemRoot",
  "WINDIR",
  "HOME",
  "USERPROFILE",
  "TMPDIR",
  "TEMP",
  "TMP",
  "DISPLAY",
  "WAYLAND_DISPLAY",
  "PLAYWRIGHT_BROWSERS_PATH",
];

const DEFAULT_PROBE_TIMEOUT_MS = 12_000;
const MAX_PROBE_TIMEOUT_MS = 20_000;

function buildMinimalBrowserEnv(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of SAFE_PROBE_ENV_KEYS) {
    const val = process.env[key];
    if (typeof val === "string" && val.length > 0) {
      out[key] = val;
    }
  }
  return out;
}

/**
 * Strictly allows loopback http/https URLs (`127.0.0.1`, `localhost`, `[::1]`)
 * with zero userinfo (`username`/`password`) so CDP probes cannot be pivoted
 * into SSRF against LAN or external hosts.
 */
export function validateLoopbackProbeUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048 || /[\0\r\n]/.test(trimmed)) {
    throw new Error("browser_probe_url_invalid");
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("browser_probe_url_invalid");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("browser_probe_protocol_blocked");
  }
  if (parsed.username || parsed.password) {
    throw new Error("browser_probe_userinfo_blocked");
  }
  const host = parsed.hostname.toLowerCase();
  if (host !== "127.0.0.1" && host !== "localhost" && host !== "::1" && host !== "[::1]") {
    throw new Error("browser_probe_non_loopback_blocked");
  }
  return parsed.toString();
}

const CDP_PROBE_PYTHON = `
import json, os, sys
from urllib.parse import urlparse
from playwright.sync_api import sync_playwright

LOOPBACK_HOSTS = {"127.0.0.1", "localhost", "::1"}
def is_loopback(u):
    p = urlparse(u)
    if p.scheme in ("data", "blob", "about"):
        return True
    return p.scheme in ("http", "https") and (p.hostname or "").lower() in LOOPBACK_HOSTS

target_url = os.environ["BF_CDP_TARGET_URL"]
timeout_ms = int(os.environ.get("BF_CDP_TIMEOUT_MS", "12000"))
console_errors = []
page_errors = []
failed_requests = []
title = ""

with sync_playwright() as p:
    browser = p.chromium.launch(headless=True)
    page = browser.new_page(viewport={"width": 1280, "height": 800})
    page.route("**/*", lambda route: route.continue_() if is_loopback(route.request.url) else route.abort("blockedbyclient"))
    page.on("console", lambda m: console_errors.append(m.text[:400]) if m.type == "error" and len(console_errors) < 30 else None)
    page.on("pageerror", lambda e: page_errors.append(str(e)[:400]) if len(page_errors) < 30 else None)
    page.on("response", lambda r: failed_requests.append({"url": r.url[:300], "status": r.status}) if r.status >= 400 and len(failed_requests) < 30 else None)
    page.goto(target_url, wait_until="networkidle", timeout=timeout_ms)
    if not is_loopback(page.url):
        page_errors.append("redirect_blocked_non_loopback")
    else:
        title = page.title() or ""
    browser.close()

ok = len(console_errors) == 0 and len(page_errors) == 0 and len(failed_requests) == 0
print(json.dumps({
    "ok": ok,
    "title": title[:200],
    "consoleErrors": console_errors,
    "pageErrors": page_errors,
    "failedRequests": failed_requests,
}))
`;

export function detectBrowserRuntime(opts?: {
  whichFn?: (bin: string) => string | null;
  checkPlaywright?: () => boolean;
}): BrowserRuntimeStatus {
  const whichFn = opts?.whichFn ?? ((bin: string) => Bun.which(bin) ?? null);
  const browserUsePath = whichFn("browser-use");
  const playwrightPythonAvailable =
    opts?.checkPlaywright !== undefined
      ? opts.checkPlaywright()
      : (() => {
          const python = whichFn("python") ?? whichFn("python3");
          if (!python) return false;
          try {
            const res = Bun.spawnSync([python, "-c", "import playwright"], {
              env: buildMinimalBrowserEnv(),
              stdin: "ignore",
              stdout: "ignore",
              stderr: "ignore",
              timeout: 3_000,
            });
            return res.exitCode === 0;
          } catch {
            return false;
          }
        })();

  return {
    browserUseInstalled: Boolean(browserUsePath),
    browserUsePath,
    playwrightPythonAvailable,
    cdpBridgeReady: Boolean(browserUsePath) || playwrightPythonAvailable,
    loopbackOnly: true,
  };
}

export async function runAutonomousBrowserProbe(opts: {
  url: string;
  scrubber: SecretScrubber;
  timeoutMs?: number;
  runner?: BrowserProbeRunner;
}): Promise<BrowserCdpProbeReport> {
  const start = Date.now();
  const safeUrl = validateLoopbackProbeUrl(opts.url);
  const scrubbedUrl = opts.scrubber.scrub(safeUrl);
  const rawTimeout =
    typeof opts.timeoutMs === "number" && Number.isFinite(opts.timeoutMs) ? opts.timeoutMs : DEFAULT_PROBE_TIMEOUT_MS;
  const timeoutMs = Math.max(2_000, Math.min(MAX_PROBE_TIMEOUT_MS, Math.trunc(rawTimeout)));
  const env = buildMinimalBrowserEnv();

  if (opts.runner) {
    const out = await opts.runner(safeUrl, env, timeoutMs);
    const consoleErrors = out.consoleErrors.slice(0, 30).map((e) => opts.scrubber.scrub(e));
    const pageErrors = out.pageErrors.slice(0, 30).map((e) => opts.scrubber.scrub(e));
    const failedRequests = out.failedRequests.slice(0, 30).map((r) => ({
      url: opts.scrubber.scrub(r.url),
      status: r.status,
    }));
    const passed = out.ok && consoleErrors.length === 0 && pageErrors.length === 0 && failedRequests.length === 0;
    return {
      ok: passed,
      url: scrubbedUrl,
      title: opts.scrubber.scrub(out.title).slice(0, 200),
      durationMs: Math.max(1, Date.now() - start),
      consoleErrors,
      pageErrors,
      failedRequests,
      verdict: passed ? "pass" : "fail",
      engine: "injected_runner",
      note: passed
        ? "CDP probe passed with zero console, page, or HTTP 4xx/5xx errors."
        : `CDP probe detected ${consoleErrors.length} console errors, ${pageErrors.length} page errors, ${failedRequests.length} failed requests.`,
    };
  }

  const python = Bun.which("python") ?? Bun.which("python3");
  if (!python) {
    return {
      ok: false,
      url: scrubbedUrl,
      title: "",
      durationMs: Math.max(1, Date.now() - start),
      consoleErrors: [],
      pageErrors: ["playwright_python_unavailable"],
      failedRequests: [],
      verdict: "fail",
      engine: "unavailable",
      note: "Playwright Chromium runtime is not available on PATH.",
    };
  }

  const proc = Bun.spawn([python, "-c", CDP_PROBE_PYTHON], {
    env: { ...env, BF_CDP_TARGET_URL: safeUrl, BF_CDP_TIMEOUT_MS: String(timeoutMs) },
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
  timer.unref?.();

  try {
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    if (timedOut) {
      return {
        ok: false,
        url: scrubbedUrl,
        title: "",
        durationMs: Math.max(1, Date.now() - start),
        consoleErrors: [],
        pageErrors: [`cdp_probe_timeout:${timeoutMs}ms`],
        failedRequests: [],
        verdict: "fail",
        engine: "playwright_cdp",
        note: `CDP probe timed out after ${timeoutMs}ms.`,
      };
    }
    if (exitCode !== 0) {
      const errText = opts.scrubber.scrub(stderr || stdout || `exit ${exitCode}`).trim().slice(0, 300);
      return {
        ok: false,
        url: scrubbedUrl,
        title: "",
        durationMs: Math.max(1, Date.now() - start),
        consoleErrors: [],
        pageErrors: [errText],
        failedRequests: [],
        verdict: "fail",
        engine: "playwright_cdp",
        note: `CDP probe failed: ${errText}`,
      };
    }
    const parsed = JSON.parse(stdout.trim()) as {
      ok: boolean;
      title: string;
      consoleErrors: string[];
      pageErrors: string[];
      failedRequests: Array<{ url: string; status: number }>;
    };
    const consoleErrors = (parsed.consoleErrors ?? []).slice(0, 30).map((e) => opts.scrubber.scrub(String(e)));
    const pageErrors = (parsed.pageErrors ?? []).slice(0, 30).map((e) => opts.scrubber.scrub(String(e)));
    const failedRequests = (parsed.failedRequests ?? []).slice(0, 30).map((r) => ({
      url: opts.scrubber.scrub(String(r.url)),
      status: Number(r.status),
    }));
    const passed = Boolean(parsed.ok) && consoleErrors.length === 0 && pageErrors.length === 0 && failedRequests.length === 0;
    return {
      ok: passed,
      url: scrubbedUrl,
      title: opts.scrubber.scrub(String(parsed.title ?? "")).slice(0, 200),
      durationMs: Math.max(1, Date.now() - start),
      consoleErrors,
      pageErrors,
      failedRequests,
      verdict: passed ? "pass" : "fail",
      engine: "playwright_cdp",
      note: passed
        ? "CDP probe passed with zero console, page, or HTTP 4xx/5xx errors."
        : `CDP probe detected ${consoleErrors.length} console errors, ${pageErrors.length} page errors, ${failedRequests.length} failed requests.`,
    };
  } finally {
    clearTimeout(timer);
  }
}

export function toVerificationChecks(report: BrowserCdpProbeReport): VerificationCheckResult[] {
  return [
    {
      name: "browser:cdp:console_errors",
      passed: report.consoleErrors.length === 0,
      detail: report.consoleErrors.length === 0 ? "0 console errors" : report.consoleErrors.slice(0, 3).join("; "),
    },
    {
      name: "browser:cdp:page_exceptions",
      passed: report.pageErrors.length === 0,
      detail: report.pageErrors.length === 0 ? "0 uncaught exceptions" : report.pageErrors.slice(0, 3).join("; "),
    },
    {
      name: "browser:cdp:http_requests",
      passed: report.failedRequests.length === 0,
      detail:
        report.failedRequests.length === 0
          ? "0 failed HTTP requests"
          : report.failedRequests.slice(0, 3).map((r) => `${r.status} ${r.url}`).join("; "),
    },
  ];
}
