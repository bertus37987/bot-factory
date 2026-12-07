import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { resolve } from "node:path";

setDefaultTimeout(120_000);

const REPO_ROOT = resolve(import.meta.dir, "..");
const GALLERY_DIR = resolve(REPO_ROOT, "apps/gallery");
const PLAYWRIGHT_SCRIPT = resolve(import.meta.dir, "gallery_e2e_playwright.py");

interface ProbeResult {
  available: boolean;
  reason?: string;
}

function probePythonPlaywright(): ProbeResult {
  if (process.env.BOT_FACTORY_SKIP_PLAYWRIGHT === "1") {
    return { available: false, reason: "BOT_FACTORY_SKIP_PLAYWRIGHT=1" };
  }
  try {
    const probe = Bun.spawnSync(
      [
        "python",
        "-c",
        [
          "import os",
          "from playwright.sync_api import sync_playwright",
          "with sync_playwright() as p:",
          "    exe = p.chromium.executable_path",
          "    assert exe and os.path.exists(exe), f'missing chromium executable: {exe}'",
        ].join("\n"),
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    if (probe.exitCode !== 0) {
      const stderr = probe.stderr.toString("utf8").trim();
      const stdout = probe.stdout.toString("utf8").trim();
      return { available: false, reason: stderr || stdout || `python_exit_${probe.exitCode}` };
    }
    return { available: true };
  } catch (error) {
    return { available: false, reason: error instanceof Error ? error.message : String(error) };
  }
}

/**
 * Reserves a port by binding it, then releases it for the dev server.
 *
 * A hardcoded port would collide with a dev server the developer already has running, and
 * `--strictPort` would then fail the whole suite for an unrelated reason.
 */
function reservePort(): number {
  const server = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("") });
  const port = server.port;
  server.stop(true);
  if (typeof port !== "number") throw new Error("could not reserve a port: Bun did not report one");
  return port;
}

const probe = probePythonPlaywright();
const describeE2e = probe.available ? describe : describe.skip;

describeE2e("gallery shell in a real browser", () => {
  let port = 0;
  let proc: ReturnType<typeof Bun.spawn> | null = null;
  let baseUrl = "";

  beforeAll(async () => {
    if (!probe.available) {
      throw new Error(`python playwright unavailable: ${probe.reason}. Run "python -m playwright install chromium".`);
    }
    port = reservePort();
    baseUrl = `http://127.0.0.1:${port}`;
    proc = Bun.spawn(["bun", "x", "vite", "--port", String(port), "--strictPort"], {
      cwd: GALLERY_DIR,
      stdout: "pipe",
      stderr: "pipe",
      env: { ...process.env, GALLERY_ROOTS: "previews" },
    });

    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
      try {
        const response = await fetch(`${baseUrl}/`, { signal: AbortSignal.timeout(2_000) });
        if (response.ok) return;
      } catch {
        // Server not listening yet.
      }
      await Bun.sleep(200);
    }
    const stderr = proc?.stderr instanceof ReadableStream ? await new Response(proc.stderr).text() : "";
    throw new Error(`gallery dev server did not start on ${baseUrl}: ${stderr.slice(-2000)}`);
  });

  afterAll(() => {
    proc?.kill();
  });

  it("passes the browser contract checks", async () => {
    const run = Bun.spawnSync(["python", PLAYWRIGHT_SCRIPT], {
      stdout: "pipe",
      stderr: "pipe",
      env: {
        ...process.env,
        GALLERY_BASE_URL: baseUrl,
        GALLERY_OUTPUT_DIR: resolve(REPO_ROOT, "..", "scratch", "gallery-e2e"),
      },
    });

    const stdout = run.stdout.toString("utf8");
    const stderr = run.stderr.toString("utf8");
    expect(run.exitCode, `playwright script failed:\n${stderr.slice(-3000)}\n${stdout.slice(-3000)}`).toBe(0);

    const payloadLine = stdout
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.startsWith("{"))
      .pop();
    expect(payloadLine, `no JSON payload in output:\n${stdout.slice(-3000)}`).toBeTruthy();

    const result = JSON.parse(payloadLine ?? "{}") as {
      ok?: boolean;
      failures?: string[];
      checks?: Record<string, unknown>;
    };
    expect(result.failures ?? ["no failures array in payload"]).toEqual([]);
    expect(result.ok).toBe(true);
  });
});

describe("gallery e2e preconditions", () => {
  it("declares why the browser suite is skipped, instead of failing silently", () => {
    if (probe.available) {
      expect(probe.available).toBe(true);
      return;
    }
    // A skip is only honest when it says what is missing.
    expect(typeof probe.reason).toBe("string");
    expect((probe.reason ?? "").length).toBeGreaterThan(0);
  });
});
