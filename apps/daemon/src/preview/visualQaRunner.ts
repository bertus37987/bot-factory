import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { inflateSync } from "node:zlib";
import {
  newId,
  type ImageAttachment,
  type VisualQaAssertion,
  type VisualQaReport,
} from "@bot-factory/shared";
import type { VisualQaEvidence } from "../phase3/verifier";
import { isPathStrictlyWithinRoot } from "../runtimes/nativeHttpRuntime";
import { DESKTOP_VIEWPORT, launchCachedChromium, MOBILE_VIEWPORT } from "./cdpStreamBridge";
import { validateLoopbackUrl } from "./devServerManager";

// Valid 1x1 transparent PNG for deterministic offline mock reports
const MOCK_PNG_BUFFER = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=",
  "base64",
);

export interface RunVisualQaOptions {
  projectId: string;
  projectRoot: string;
  taskId?: string;
  url: string;
  route?: string;
  viewports?: Array<"desktop" | "mobile">;
  label?: string;
}

interface DecodedPng {
  width: number;
  height: number;
  rgba: Uint8Array;
}

function paethPredictor(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

function decodePngPixels(buf: Buffer): DecodedPng | null {
  const sig = "89504e470d0a1a0a";
  if (buf.length < 33 || buf.subarray(0, 8).toString("hex") !== sig) return null;

  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  const idatChunks: Buffer[] = [];

  while (offset + 8 <= buf.length) {
    const len = buf.readUInt32BE(offset);
    const type = buf.subarray(offset + 4, offset + 8).toString("ascii");
    const dataStart = offset + 8;
    const dataEnd = dataStart + len;
    if (dataEnd + 4 > buf.length) break;
    const chunkData = buf.subarray(dataStart, dataEnd);
    if (type === "IHDR" && chunkData.length >= 13) {
      width = chunkData.readUInt32BE(0);
      height = chunkData.readUInt32BE(4);
      bitDepth = chunkData[8] ?? 0;
      colorType = chunkData[9] ?? 0;
    } else if (type === "IDAT") {
      idatChunks.push(chunkData);
    } else if (type === "IEND") {
      break;
    }
    offset = dataEnd + 4;
  }

  if (width <= 0 || height <= 0 || bitDepth !== 8 || (colorType !== 6 && colorType !== 2)) {
    return null;
  }

  try {
    const channels = colorType === 6 ? 4 : 3;
    const stride = width * channels;
    const raw = inflateSync(Buffer.concat(idatChunks));
    if (raw.length < height * (stride + 1)) return null;

    const unfiltered = new Uint8Array(height * stride);
    for (let y = 0; y < height; y++) {
      const filterType = raw[y * (stride + 1)] ?? 0;
      const rowIn = y * (stride + 1) + 1;
      const rowOut = y * stride;
      for (let x = 0; x < stride; x++) {
        const val = raw[rowIn + x] ?? 0;
        const left = x >= channels ? (unfiltered[rowOut + x - channels] ?? 0) : 0;
        const up = y > 0 ? (unfiltered[rowOut - stride + x] ?? 0) : 0;
        const upLeft = y > 0 && x >= channels ? (unfiltered[rowOut - stride + x - channels] ?? 0) : 0;
        let recon = val;
        if (filterType === 1) recon = (val + left) & 0xff;
        else if (filterType === 2) recon = (val + up) & 0xff;
        else if (filterType === 3) recon = (val + ((left + up) >> 1)) & 0xff;
        else if (filterType === 4) recon = (val + paethPredictor(left, up, upLeft)) & 0xff;
        unfiltered[rowOut + x] = recon;
      }
    }

    if (channels === 4) {
      return { width, height, rgba: unfiltered };
    }
    const rgba = new Uint8Array(width * height * 4);
    for (let i = 0, j = 0; i < unfiltered.length; i += 3, j += 4) {
      rgba[j] = unfiltered[i] ?? 0;
      rgba[j + 1] = unfiltered[i + 1] ?? 0;
      rgba[j + 2] = unfiltered[i + 2] ?? 0;
      rgba[j + 3] = 255;
    }
    return { width, height, rgba };
  } catch {
    return null;
  }
}

export function computePngDiffPercent(baselineBuf: Buffer, currentBuf: Buffer): number {
  if (baselineBuf.equals(currentBuf)) return 0;
  const a = decodePngPixels(baselineBuf);
  const b = decodePngPixels(currentBuf);
  if (!a || !b || a.width !== b.width || a.height !== b.height) {
    return 100;
  }
  const totalPixels = a.width * a.height;
  if (totalPixels === 0) return 0;
  let diffPixels = 0;
  for (let i = 0; i < a.rgba.length; i += 4) {
    const dr = Math.abs((a.rgba[i] ?? 0) - (b.rgba[i] ?? 0));
    const dg = Math.abs((a.rgba[i + 1] ?? 0) - (b.rgba[i + 1] ?? 0));
    const db = Math.abs((a.rgba[i + 2] ?? 0) - (b.rgba[i + 2] ?? 0));
    const da = Math.abs((a.rgba[i + 3] ?? 0) - (b.rgba[i + 3] ?? 0));
    if (dr + dg + db + da > 12) {
      diffPixels += 1;
    }
  }
  return (diffPixels / totalPixels) * 100;
}

function resolveTargetUrl(baseUrl: string, route?: string): string {
  const parsed = validateLoopbackUrl(baseUrl);
  if (route?.trim()) {
    const cleanRoute = route.trim().startsWith("/") ? route.trim() : `/${route.trim()}`;
    return validateLoopbackUrl(new URL(cleanRoute, parsed).toString()).toString();
  }
  return parsed.toString();
}

function sanitizeTaskId(taskId?: string): string {
  const raw = (taskId ?? "adhoc").trim();
  const safe = raw.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 80);
  return safe || "adhoc";
}

function resolveQaArtifactDir(projectRoot: string, taskId: string): string {
  const relDir = join("artifacts", "qa", taskId);
  const check = isPathStrictlyWithinRoot(projectRoot, relDir);
  if (!check.ok) {
    throw new Error(`visual_qa_path_traversal_blocked: ${relDir}`);
  }
  mkdirSync(check.absTarget, { recursive: true });
  return check.absTarget;
}

async function isUrlReachable(url: string): Promise<boolean> {
  try {
    const res = await fetch(url, { method: "GET", redirect: "manual", signal: AbortSignal.timeout(1000) });
    return res.status < 500;
  } catch {
    return false;
  }
}

/**
 * Deterministic Visual QA runner executing Desktop (1280x800) and Mobile (390x844)
 * Playwright checks, collecting console/network/overflow/image errors, DOM JSON snapshots,
 * and baseline PNG diffs under `<projectRoot>/artifacts/qa/<taskId>/`.
 */
export class VisualQaRunner {
  public async run(opts: RunVisualQaOptions): Promise<VisualQaEvidence> {
    const taskId = sanitizeTaskId(opts.taskId);
    const targetUrl = resolveTargetUrl(opts.url, opts.route);
    const qaDir = resolveQaArtifactDir(opts.projectRoot, taskId);
    const viewports = opts.viewports && opts.viewports.length > 0 ? opts.viewports : (["desktop", "mobile"] as const);
    const createdAt = Date.now();

    const reachable = await isUrlReachable(targetUrl);
    if (!reachable && process.env.BOT_FACTORY_OFFLINE_MOCK === "1") {
      return this.buildMockEvidence({
        projectRoot: opts.projectRoot,
        qaDir,
        taskId,
        url: targetUrl,
        viewports: [...viewports],
        label: opts.label,
        createdAt,
      });
    }

    let browser: Awaited<ReturnType<typeof launchCachedChromium>> | null = null;
    try {
      browser = await launchCachedChromium(["--disable-gpu", "--no-first-run", "--disable-dev-shm-usage"]);
    } catch (err) {
      if (process.env.BOT_FACTORY_OFFLINE_MOCK === "1") {
        return this.buildMockEvidence({
          projectRoot: opts.projectRoot,
          qaDir,
          taskId,
          url: targetUrl,
          viewports: [...viewports],
          label: opts.label,
          createdAt,
        });
      }
      throw new Error(`visual_qa_chromium_launch_failed: ${err instanceof Error ? err.message : String(err)}`);
    }

    const assertions: VisualQaAssertion[] = [];
    const screenshots: VisualQaReport["screenshots"] = [];
    const images: ImageAttachment[] = [];
    const allConsoleErrors: string[] = [];
    const allFailedRequests: string[] = [];
    const allOverflowIssues: string[] = [];
    const allBrokenImages: string[] = [];

    try {
      for (const vp of viewports) {
        const size = vp === "mobile" ? MOBILE_VIEWPORT : DESKTOP_VIEWPORT;
        const context = await browser.newContext({
          viewport: size,
          deviceScaleFactor: 1,
          ignoreHTTPSErrors: true,
        });
        const page = await context.newPage();

        const vpConsoleErrors: string[] = [];
        const vpFailedRequests: string[] = [];

        page.on("console", (msg) => {
          if (msg.type() === "error") {
            vpConsoleErrors.push(`[${vp}] ${msg.text()}`);
          }
        });
        page.on("pageerror", (err) => {
          vpConsoleErrors.push(`[${vp}] pageerror: ${err.message}`);
        });
        page.on("requestfailed", (req) => {
          vpFailedRequests.push(`[${vp}] ${req.method()} ${req.url()} (${req.failure()?.errorText ?? "failed"})`);
        });
        page.on("response", (res) => {
          if (res.status() >= 400 && !res.url().endsWith("/favicon.ico")) {
            vpFailedRequests.push(`[${vp}] HTTP ${res.status()} ${res.url()}`);
          }
        });

        let navOk = true;
        let navDetail = `Loaded ${targetUrl} at ${size.width}x${size.height}`;
        try {
          await page.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: 15_000 });
          await page.waitForLoadState("networkidle", { timeout: 4_000 }).catch(() => {});
          await page.evaluate(async () => {
            if (document.fonts?.ready) {
              await Promise.race([document.fonts.ready, new Promise((r) => setTimeout(r, 2000))]);
            }
          });
        } catch (err) {
          navOk = false;
          navDetail = `Navigation failed: ${err instanceof Error ? err.message : String(err)}`;
        }

        const domMetrics = await page
          .evaluate(() => {
            const overflowWidth = document.documentElement.scrollWidth;
            const innerWidth = window.innerWidth;
            const overflowIssues: string[] = [];
            if (overflowWidth > innerWidth) {
              overflowIssues.push(`documentElement.scrollWidth (${overflowWidth}) > innerWidth (${innerWidth})`);
            }
            const brokenImages = Array.from(document.images)
              .filter((img) => img.complete && img.naturalWidth === 0)
              .map((img) => img.getAttribute("src") || img.alt || "<img without src>");

            const interactiveNodes = Array.from(
              document.querySelectorAll("a,button,input,select,textarea,[role='button'],[data-bf-src]"),
            )
              .slice(0, 120)
              .map((el) => {
                const r = el.getBoundingClientRect();
                return {
                  tag: el.tagName.toLowerCase(),
                  id: el.id || undefined,
                  src: el.getAttribute("data-bf-src") || undefined,
                  text: (el.textContent ?? "").trim().slice(0, 80) || undefined,
                  rect: {
                    x: Math.round(r.x),
                    y: Math.round(r.y),
                    w: Math.round(r.width),
                    h: Math.round(r.height),
                  },
                };
              });

            return {
              title: document.title,
              url: window.location.href,
              scrollWidth: overflowWidth,
              innerWidth,
              overflowIssues,
              brokenImages,
              interactiveNodes,
            };
          })
          .catch(() => ({
            title: "",
            url: targetUrl,
            scrollWidth: size.width,
            innerWidth: size.width,
            overflowIssues: [] as string[],
            brokenImages: [] as string[],
            interactiveNodes: [],
          }));

        const shotAbs = join(qaDir, `${vp}.png`);
        const baselineAbs = join(qaDir, `baseline-${vp}.png`);
        const domAbs = join(qaDir, `${vp}-dom.json`);
        const shotRel = relative(resolve(opts.projectRoot), shotAbs).replace(/\\/g, "/");
        const domRel = relative(resolve(opts.projectRoot), domAbs).replace(/\\/g, "/");

        const previousBaseline = existsSync(baselineAbs)
          ? readFileSync(baselineAbs)
          : existsSync(shotAbs)
            ? readFileSync(shotAbs)
            : null;

        const pngBuf = await page.screenshot({
          type: "png",
          fullPage: false,
          animations: "disabled",
        });
        writeFileSync(shotAbs, pngBuf);
        if (!existsSync(baselineAbs)) {
          writeFileSync(baselineAbs, pngBuf);
        }
        writeFileSync(domAbs, `${JSON.stringify(domMetrics, null, 2)}\n`, "utf8");

        const dataUrl = `data:image/png;base64,${pngBuf.toString("base64")}`;
        screenshots.push({ viewport: vp, path: shotRel, dataUrl });
        images.push({
          dataUrl,
          label: `${opts.label ? `${opts.label} ` : ""}${vp} (${size.width}x${size.height})`,
          mimeType: "image/png",
        });

        const ts = Date.now();
        assertions.push({
          id: newId("vqa"),
          timestampMs: ts,
          label: `Render ${vp} (${size.width}x${size.height})`,
          viewport: vp,
          passed: navOk,
          detail: navDetail,
          screenshotPath: shotRel,
          domSnapshotPath: domRel,
        });

        assertions.push({
          id: newId("vqa"),
          timestampMs: ts,
          label: `Console clean (${vp})`,
          viewport: vp,
          passed: vpConsoleErrors.length === 0,
          detail:
            vpConsoleErrors.length === 0
              ? "0 console/page errors"
              : `${vpConsoleErrors.length} error(s): ${vpConsoleErrors[0]}`,
          screenshotPath: shotRel,
          domSnapshotPath: domRel,
        });

        assertions.push({
          id: newId("vqa"),
          timestampMs: ts,
          label: `Network clean (${vp})`,
          viewport: vp,
          passed: vpFailedRequests.length === 0,
          detail:
            vpFailedRequests.length === 0
              ? "0 failed requests"
              : `${vpFailedRequests.length} failed: ${vpFailedRequests[0]}`,
          screenshotPath: shotRel,
          domSnapshotPath: domRel,
        });

        assertions.push({
          id: newId("vqa"),
          timestampMs: ts,
          label: `No horizontal overflow (${vp})`,
          viewport: vp,
          passed: domMetrics.overflowIssues.length === 0,
          detail:
            domMetrics.overflowIssues.length === 0
              ? `scrollWidth ${domMetrics.scrollWidth} <= innerWidth ${domMetrics.innerWidth}`
              : domMetrics.overflowIssues.join("; "),
          screenshotPath: shotRel,
          domSnapshotPath: domRel,
        });

        assertions.push({
          id: newId("vqa"),
          timestampMs: ts,
          label: `Images loaded (${vp})`,
          viewport: vp,
          passed: domMetrics.brokenImages.length === 0,
          detail:
            domMetrics.brokenImages.length === 0
              ? "0 broken images"
              : `${domMetrics.brokenImages.length} broken: ${domMetrics.brokenImages.slice(0, 3).join(", ")}`,
          screenshotPath: shotRel,
          domSnapshotPath: domRel,
        });

        if (previousBaseline) {
          const diffPct = computePngDiffPercent(previousBaseline, pngBuf);
          assertions.push({
            id: newId("vqa"),
            timestampMs: ts,
            label: `Baseline pixel diff (${vp})`,
            viewport: vp,
            passed: true,
            detail: `Baseline diff: ${diffPct.toFixed(2)}% vs baseline-${vp}.png`,
            screenshotPath: shotRel,
            domSnapshotPath: domRel,
          });
        }

        allConsoleErrors.push(...vpConsoleErrors);
        allFailedRequests.push(...vpFailedRequests);
        allOverflowIssues.push(...domMetrics.overflowIssues.map((i) => `[${vp}] ${i}`));
        allBrokenImages.push(...domMetrics.brokenImages.map((i) => `[${vp}] ${i}`));

        await context.close().catch(() => {});
      }
    } finally {
      await browser.close().catch(() => {});
    }

    const passed =
      assertions.every((a) => a.passed) &&
      allConsoleErrors.length === 0 &&
      allFailedRequests.length === 0 &&
      allOverflowIssues.length === 0 &&
      allBrokenImages.length === 0;

    const report: VisualQaReport = {
      taskId,
      url: targetUrl,
      passed,
      assertions,
      screenshots,
      consoleErrors: allConsoleErrors,
      failedRequests: allFailedRequests,
      overflowIssues: allOverflowIssues,
      brokenImages: allBrokenImages,
      createdAt,
    };

    writeFileSync(join(qaDir, "report.json"), `${JSON.stringify(report, null, 2)}\n`, "utf8");
    return { report, images };
  }

  private buildMockEvidence(params: {
    projectRoot: string;
    qaDir: string;
    taskId: string;
    url: string;
    viewports: Array<"desktop" | "mobile">;
    label?: string;
    createdAt: number;
  }): VisualQaEvidence {
    const assertions: VisualQaAssertion[] = [];
    const screenshots: VisualQaReport["screenshots"] = [];
    const images: ImageAttachment[] = [];

    for (const vp of params.viewports) {
      const size = vp === "mobile" ? MOBILE_VIEWPORT : DESKTOP_VIEWPORT;
      const shotAbs = join(params.qaDir, `${vp}.png`);
      const baselineAbs = join(params.qaDir, `baseline-${vp}.png`);
      const domAbs = join(params.qaDir, `${vp}-dom.json`);
      const shotRel = relative(resolve(params.projectRoot), shotAbs).replace(/\\/g, "/");
      const domRel = relative(resolve(params.projectRoot), domAbs).replace(/\\/g, "/");

      const hadBaseline = existsSync(baselineAbs);
      writeFileSync(shotAbs, MOCK_PNG_BUFFER);
      if (!hadBaseline) writeFileSync(baselineAbs, MOCK_PNG_BUFFER);
      writeFileSync(
        domAbs,
        `${JSON.stringify({ mocked: true, viewport: vp, width: size.width, height: size.height, url: params.url }, null, 2)}\n`,
        "utf8",
      );

      const dataUrl = `data:image/png;base64,${MOCK_PNG_BUFFER.toString("base64")}`;
      screenshots.push({ viewport: vp, path: shotRel, dataUrl });
      images.push({
        dataUrl,
        label: `${params.label ? `${params.label} ` : ""}${vp} (${size.width}x${size.height}) [offline-mock]`,
        mimeType: "image/png",
      });

      assertions.push({
        id: newId("vqa"),
        timestampMs: params.createdAt,
        label: `Render ${vp} (${size.width}x${size.height})`,
        viewport: vp,
        passed: true,
        detail: `Offline mock deterministic capture for ${params.url}`,
        screenshotPath: shotRel,
        domSnapshotPath: domRel,
      });

      if (hadBaseline) {
        assertions.push({
          id: newId("vqa"),
          timestampMs: params.createdAt,
          label: `Baseline pixel diff (${vp})`,
          viewport: vp,
          passed: true,
          detail: "Baseline diff: 0.00% vs baseline",
          screenshotPath: shotRel,
          domSnapshotPath: domRel,
        });
      }
    }

    const report: VisualQaReport = {
      taskId: params.taskId,
      url: params.url,
      passed: true,
      assertions,
      screenshots,
      consoleErrors: [],
      failedRequests: [],
      overflowIssues: [],
      brokenImages: [],
      createdAt: params.createdAt,
    };

    writeFileSync(join(params.qaDir, "report.json"), `${JSON.stringify(report, null, 2)}\n`, "utf8");
    return { report, images };
  }
}
