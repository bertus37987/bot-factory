import { afterAll, afterEach, describe, expect, it } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { type EscalationRecord, newId } from "@bot-factory/shared";
import { StateDatabase } from "../apps/daemon/src/db/database";
import { runDiagnosticCanaries } from "../apps/daemon/src/diagnostics/canaryHarness";
import { type BotFactoryApp, startBotFactoryDaemon } from "../apps/daemon/src/index";
import { DreamingWorker } from "../apps/daemon/src/memory/dreamingWorker";
import { TelegramNotifier } from "../apps/daemon/src/remote";
import { resolveTailscaleIdentity } from "../apps/daemon/src/rpc/server";
import {
  CredentialBroker,
  LoopbackEgressProxy,
  SandboxRegistry,
  Tier0HardenedSandboxProvider,
} from "../apps/daemon/src/sandbox";

const tempDirs: string[] = [];
const runningApps: BotFactoryApp[] = [];
const openDbs: StateDatabase[] = [];
const runningProxies: LoopbackEgressProxy[] = [];
const runningBrokers: CredentialBroker[] = [];
const savedEnv = new Map<string, string | undefined>();

function rememberEnv(key: string): void {
  if (!savedEnv.has(key)) {
    savedEnv.set(key, process.env[key]);
  }
}

function makeTempDir(prefix = "bf-w5-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeOpenDb(dir: string, filename = "state.db"): StateDatabase {
  const db = new StateDatabase(join(dir, filename));
  openDbs.push(db);
  return db;
}

function makeEscalation(overrides: Partial<EscalationRecord> & { id: string }): EscalationRecord {
  const now = Date.now();
  return {
    kind: "permission",
    projectId: null,
    missionId: null,
    taskId: null,
    agentId: null,
    sessionId: null,
    riskTier: "low",
    title: "Allow read-only workspace check",
    summary: "Verify file status inside project worktree",
    report: {
      evidence: ["Command: git status --short"],
      options: [
        {
          id: "allow_once",
          label: "Allow Once",
          summary: "Permit this single invocation",
          riskTier: "low",
          pros: ["Unblocks check"],
          cons: [],
          reversibility: "reversible",
        },
        {
          id: "deny",
          label: "Deny",
          summary: "Reject this invocation",
          riskTier: "low",
          pros: ["No execution"],
          cons: ["Task stays paused"],
          reversibility: "reversible",
        },
      ],
      steelman: {},
      assumptions: [],
    },
    state: "pending",
    decision: null,
    decidedBy: null,
    channel: null,
    nonceHash: null,
    resumePolicy: "manual",
    createdAt: now,
    expiresAt: now + 60_000,
    decidedAt: null,
    ...overrides,
  };
}

async function sendProxyHttpRequest(
  proxyPort: number,
  targetUrl: string,
): Promise<{ statusCode: number; body: string }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port: proxyPort,
        method: "GET",
        path: targetUrl,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          resolvePromise({
            statusCode: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
          });
        });
      },
    );
    req.on("error", rejectPromise);
    req.end();
  });
}

async function sendProxyConnectRequest(proxyPort: number, authority: string): Promise<number> {
  return new Promise((resolvePromise, rejectPromise) => {
    const req = httpRequest({
      host: "127.0.0.1",
      port: proxyPort,
      method: "CONNECT",
      path: authority,
    });
    req.on("connect", (res, socket) => {
      socket.destroy();
      resolvePromise(res.statusCode ?? 0);
    });
    req.on("response", (res) => {
      res.resume();
      resolvePromise(res.statusCode ?? 0);
    });
    req.on("error", rejectPromise);
    req.end();
  });
}

async function cleanupResources(): Promise<void> {
  for (const [key, val] of savedEnv.entries()) {
    if (val === undefined) delete process.env[key];
    else process.env[key] = val;
  }
  savedEnv.clear();

  while (runningApps.length > 0) {
    runningApps.pop()?.stop();
  }
  while (openDbs.length > 0) {
    openDbs.pop()?.close();
  }
  while (runningProxies.length > 0) {
    await runningProxies.pop()?.stop();
  }
  while (runningBrokers.length > 0) {
    await runningBrokers.pop()?.stop();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (!dir) continue;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup on Windows if handles settle asynchronously
    }
  }
}

afterEach(async () => {
  await cleanupResources();
});

afterAll(async () => {
  await cleanupResources();
});

describe("Wave 5 — Sandbox Isolation, Remote Approvals, Diagnostics & Tauri Shell", () => {
  describe("1. SandboxRegistry, LoopbackEgressProxy, and CredentialBroker", () => {
    it("tier0_hardened executes inside worktree, scrubs BOT_FACTORY_TOKEN & OPENAI_API_KEY, and rejects cwd outside worktreeRoot", async () => {
      const rootDir = makeTempDir("bf-w5-sandbox-");
      const worktreeRoot = join(rootDir, "worktree");
      const nestedCwd = join(worktreeRoot, "nested");
      const outsideDir = join(rootDir, "outside");
      mkdirSync(nestedCwd, { recursive: true });
      mkdirSync(outsideDir, { recursive: true });

      rememberEnv("BOT_FACTORY_TOKEN");
      rememberEnv("OPENAI_API_KEY");
      process.env.BOT_FACTORY_TOKEN = "bf-host-secret-token-xyz";
      process.env.OPENAI_API_KEY = "sk-host-openai-secret-xyz";

      const provider = new Tier0HardenedSandboxProvider({ worktreeRoot });
      const res = await provider.exec({
        command: "bun",
        args: [
          "-e",
          "console.log(JSON.stringify({ cwd: process.cwd(), bfToken: process.env.BOT_FACTORY_TOKEN ?? null, openaiKey: process.env.OPENAI_API_KEY ?? null, credToken: process.env.BOT_FACTORY_CREDENTIAL_TOKEN ?? null, safeVar: process.env.BF_SAFE_TEST ?? null }))",
        ],
        cwd: nestedCwd,
        env: {
          BOT_FACTORY_TOKEN: "bf-req-override-secret",
          OPENAI_API_KEY: "sk-req-override-secret",
          BF_SAFE_TEST: "allowed-value",
        },
        credentialToken: "scoped-cred-tok-123",
      });

      expect(res.tier).toBe("tier0_hardened");
      expect(res.timedOut).toBe(false);
      expect(res.exitCode).toBe(0);

      const parsed = JSON.parse(res.stdout.trim()) as {
        cwd: string;
        bfToken: string | null;
        openaiKey: string | null;
        credToken: string | null;
        safeVar: string | null;
      };
      expect(resolve(parsed.cwd)).toBe(resolve(nestedCwd));
      expect(parsed.bfToken).toBeNull();
      expect(parsed.openaiKey).toBeNull();
      expect(parsed.credToken).toBe("scoped-cred-tok-123");
      expect(parsed.safeVar).toBe("allowed-value");

      await expect(
        provider.exec({
          command: "bun",
          args: ["-e", "console.log('should_not_run')"],
          cwd: outsideDir,
        }),
      ).rejects.toThrow("sandbox_cwd_outside_worktree");
    }, 20_000);

    it("SandboxRegistry.probeAll() returns structured capabilities for all 5 tiers without throwing", async () => {
      const worktreeRoot = makeTempDir("bf-w5-probe-");
      const registry = new SandboxRegistry({ worktreeRoot });

      const caps = await registry.probeAll();
      const expectedTiers = [
        "tier0_hardened",
        "wsl_docker",
        "android_avd",
        "mxc_future",
        "remote_microvm_future",
      ] as const;

      expect(Object.keys(caps).sort()).toEqual([...expectedTiers].sort());

      for (const tier of expectedTiers) {
        const cap = caps[tier];
        expect(cap.tier).toBe(tier);
        expect(typeof cap.available).toBe("boolean");
        expect(typeof cap.supportsNetworkIsolation).toBe("boolean");
        expect(typeof cap.supportsFilesystemIsolation).toBe("boolean");
        expect(typeof cap.supportsProcessTreeKill).toBe("boolean");
        expect(Array.isArray(cap.supportedNetworkModes)).toBe(true);
        expect(cap.supportedNetworkModes.length).toBeGreaterThan(0);
      }

      expect(caps.tier0_hardened.available).toBe(true);
      expect(caps.tier0_hardened.supportsProcessTreeKill).toBe(true);
      expect(caps.tier0_hardened.supportsFilesystemIsolation).toBe(true);
      expect(caps.mxc_future.available).toBe(false);
      expect(caps.remote_microvm_future.available).toBe(false);
    }, 20_000);

    it("LoopbackEgressProxy rejects SSRF targets, allows allowlisted public hostnames, and logs audit records", async () => {
      const proxy = new LoopbackEgressProxy({
        allowlistDomains: [
          "api.openai.com",
          "*.example.com",
          // Even if misconfigured into allowlist, SSRF hosts must still be rejected
          "169.254.169.254",
          "10.0.0.1",
          "127.0.0.1",
          "metadata.google.internal",
        ],
      });
      runningProxies.push(proxy);
      const started = await proxy.start();
      expect(started.host).toBe("127.0.0.1");
      expect(started.port).toBeGreaterThan(0);

      for (const ssrfHost of ["169.254.169.254", "10.0.0.1", "127.0.0.1", "metadata.google.internal"]) {
        const decision = proxy.evaluateTarget(ssrfHost, 443);
        expect(decision.allowed).toBe(false);
        expect(decision.reason).toContain("ssrf_");
        expect(proxy.isTargetAllowed(ssrfHost, 443)).toBe(false);
      }

      const openaiDecision = proxy.evaluateTarget("api.openai.com", 443);
      expect(openaiDecision).toEqual({
        allowed: true,
        reason: "allowed",
        host: "api.openai.com",
        port: 443,
      });
      expect(proxy.isTargetAllowed("sub.example.com", 443)).toBe(true);
      expect(proxy.evaluateTarget("unlisted.example.org", 443).allowed).toBe(false);

      const httpMetaRes = await sendProxyHttpRequest(started.port, "http://169.254.169.254/latest/meta-data/");
      expect(httpMetaRes.statusCode).toBe(403);

      const httpGoogleMetaRes = await sendProxyHttpRequest(
        started.port,
        "http://metadata.google.internal/computeMetadata/v1/",
      );
      expect(httpGoogleMetaRes.statusCode).toBe(403);

      const httpNonAllowlisted = await sendProxyHttpRequest(started.port, "http://unlisted.example.org/test");
      expect(httpNonAllowlisted.statusCode).toBe(403);

      const connectPrivate = await sendProxyConnectRequest(started.port, "10.0.0.1:443");
      expect(connectPrivate).toBe(403);

      const connectLoopback = await sendProxyConnectRequest(started.port, "127.0.0.1:80");
      expect(connectLoopback).toBe(403);

      const audit = proxy.getAuditLog();
      expect(audit.length).toBe(5);
      expect(audit.every((e) => e.allowed === false && e.statusCode === 403 && e.timestamp > 0)).toBe(true);
      expect(audit.map((e) => e.host)).toEqual([
        "169.254.169.254",
        "metadata.google.internal",
        "unlisted.example.org",
        "10.0.0.1",
        "127.0.0.1",
      ]);
      expect(audit[0]?.reason).toContain("ssrf_");
      expect(audit[2]?.reason).toBe("domain_not_in_allowlist:unlisted.example.org");
    });

    it("CredentialBroker issues HMAC-signed scoped tokens, verifies/rejects tampered/revoked/expired tokens, and never exposes raw upstream secrets", async () => {
      const upstreamSecret = "sk-live-upstream-never-expose-987654";
      const broker = new CredentialBroker({
        signingSecret: "broker-test-hmac-secret-key",
        minTtlMs: 100,
        defaultTtlMs: 60_000,
        grants: [
          {
            provider: "openai",
            upstreamBaseUrl: "https://api.openai.com",
            secretValue: upstreamSecret,
          },
        ],
      });
      runningBrokers.push(broker);
      const started = await broker.start();

      const issued = broker.issueToken({
        agentId: "agt-1",
        projectId: "prj-1",
        scopes: ["provider:openai"],
      });

      expect(issued.token.split(".").length).toBe(3);
      expect(issued.token).not.toContain(upstreamSecret);

      const validRes = broker.verifyToken(issued.token);
      expect(validRes.valid).toBe(true);
      if (validRes.valid) {
        expect(validRes.claims.agentId).toBe("agt-1");
        expect(validRes.claims.projectId).toBe("prj-1");
        expect(validRes.claims.scopes).toEqual(["provider:openai"]);
      }

      // Tampered payload / signature rejected
      const [h, p, s] = issued.token.split(".");
      const tamperedSig = `${h}.${p}.${s?.slice(0, -2)}AA`;
      expect(broker.verifyToken(tamperedSig)).toEqual({ valid: false, reason: "invalid_signature" });

      const forgedPayload = Buffer.from(
        JSON.stringify({ ...issued, scopes: ["*"] }),
        "utf8",
      ).toString("base64url");
      expect(broker.verifyToken(`${h}.${forgedPayload}.${s}`)).toEqual({
        valid: false,
        reason: "invalid_signature",
      });

      // Exchange grant succeeds for matching scope and never exposes raw secret
      const exchanged = broker.exchangeScopedGrant(issued.token, "openai");
      expect(exchanged.ok).toBe(true);
      expect(exchanged.provider).toBe("openai");
      expect(exchanged.proxyUrl).toBe(`${started.url}/v1/proxy/openai`);
      expect(JSON.stringify(exchanged)).not.toContain(upstreamSecret);

      // HTTP /v1/verify and /v1/exchange endpoints
      const httpVerify = await fetch(`${started.url}/v1/verify`, {
        method: "POST",
        headers: { authorization: `Bearer ${issued.token}` },
      });
      expect(httpVerify.status).toBe(200);
      const httpVerifyBody = (await httpVerify.json()) as { valid: boolean };
      expect(httpVerifyBody.valid).toBe(true);
      expect(JSON.stringify(httpVerifyBody)).not.toContain(upstreamSecret);

      const httpExchange = await fetch(`${started.url}/v1/exchange`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${issued.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ provider: "openai" }),
      });
      expect(httpExchange.status).toBe(200);
      const httpExchangeText = await httpExchange.text();
      expect(httpExchangeText).not.toContain(upstreamSecret);

      // Revoked token rejected
      expect(broker.revokeToken(issued.token)).toBe(true);
      expect(broker.verifyToken(issued.token)).toEqual({ valid: false, reason: "token_revoked" });

      // Expired token rejected
      const shortLived = broker.issueToken({
        agentId: "agt-2",
        projectId: "prj-1",
        scopes: ["provider:openai"],
        ttlMs: 100,
      });
      await new Promise((r) => setTimeout(r, 140));
      expect(broker.verifyToken(shortLived.token)).toEqual({ valid: false, reason: "token_expired" });

      // Insufficient scope rejected on exchange
      const wrongScope = broker.issueToken({
        agentId: "agt-3",
        projectId: "prj-1",
        scopes: ["provider:anthropic"],
      });
      expect(broker.exchangeScopedGrant(wrongScope.token, "openai")).toEqual({
        ok: false,
        provider: "openai",
        reason: "insufficient_token_scope",
      });
    });
  });

  describe("2. TelegramNotifier, /api/remote/telegram/callback, and Tailscale Serve proxy trust", () => {
    it("gives low-risk escalations HMAC-signed 1-tap callback buttons and routes high-risk / merge_approval to /m without 1-tap callbacks", () => {
      const notifier = new TelegramNotifier({
        callbackSecret: "tg-test-secret",
        mobileBaseUrl: "https://botbox.tailnet.ts.net",
      });

      const lowEsc = makeEscalation({
        id: "esc_low_1",
        kind: "permission",
        riskTier: "low",
      });
      const lowAlert = notifier.formatEscalationAlert(lowEsc);
      const lowRows = lowAlert.reply_markup.inline_keyboard;
      expect(lowRows.length).toBe(2);
      const actionButtons = lowRows[0] ?? [];
      expect(actionButtons.length).toBe(2);
      expect(actionButtons.every((b) => typeof b.callback_data === "string" && b.callback_data.startsWith("bf1:"))).toBe(
        true,
      );
      expect(lowRows[1]?.[0]?.url).toBe("https://botbox.tailnet.ts.net/m?escalation=esc_low_1");

      const firstCb = actionButtons[0]?.callback_data ?? "";
      const verified = notifier.verifyAndConsumeCallback({ callbackData: firstCb });
      expect(verified.ok).toBe(true);
      if (verified.ok) {
        expect(verified.escalationId).toBe("esc_low_1");
        expect(verified.decision).toBe("allow_once");
      }

      // Merge approval must NEVER emit 1-tap approval callbacks even if options look low-risk
      const mergeEsc = makeEscalation({
        id: "esc_merge_1",
        kind: "merge_approval",
        riskTier: "low",
        title: "Merge feature branch into main",
      });
      const mergeAlert = notifier.formatEscalationAlert(mergeEsc);
      const mergeButtons = mergeAlert.reply_markup.inline_keyboard.flat();
      expect(mergeButtons.some((b) => Boolean(b.callback_data))).toBe(false);
      expect(mergeButtons).toEqual([
        {
          text: "Review in Mobile PWA (/m)",
          url: "https://botbox.tailnet.ts.net/m?escalation=esc_merge_1",
        },
      ]);
      expect(mergeAlert.text).toContain("https://botbox.tailnet.ts.net/m?escalation=esc_merge_1");

      // High-risk escalation must also route to /m without 1-tap callbacks
      const highEsc = makeEscalation({
        id: "esc_high_1",
        kind: "permission",
        riskTier: "high",
        title: "Execute destructive schema migration",
        report: {
          evidence: ["DROP TABLE legacy_cache"],
          options: [
            {
              id: "allow_once",
              label: "Allow Once",
              summary: "Run migration",
              riskTier: "high",
              pros: [],
              cons: ["Data loss risk"],
              reversibility: "irreversible",
            },
          ],
          steelman: {},
          assumptions: [],
        },
      });
      const highAlert = notifier.formatEscalationAlert(highEsc);
      const highButtons = highAlert.reply_markup.inline_keyboard.flat();
      expect(highButtons.some((b) => Boolean(b.callback_data))).toBe(false);
      expect(highButtons[0]?.url).toBe("https://botbox.tailnet.ts.net/m?escalation=esc_high_1");
    });

    it("POST /api/remote/telegram/callback rejects tampered/replayed callbacks with 403 and resolves valid signed nonces with 200", async () => {
      const rootDir = makeTempDir("bf-w5-tg-rpc-");
      rememberEnv("BOT_FACTORY_OFFLINE_MOCK");
      process.env.BOT_FACTORY_OFFLINE_MOCK = "1";

      const app = startBotFactoryDaemon({ rootDir, port: 0 });
      runningApps.push(app);

      const esc = app.engine.getEscalationService().createEscalation({
        kind: "permission",
        riskTier: "low",
        title: "Low-risk diagnostic read",
        summary: "Read package.json",
        report: {
          evidence: ["Read-only access"],
          options: [
            {
              id: "allow_once",
              label: "Allow Once",
              summary: "Allow this read",
              riskTier: "low",
              pros: [],
              cons: [],
              reversibility: "reversible",
            },
            {
              id: "deny",
              label: "Deny",
              summary: "Deny this read",
              riskTier: "low",
              pros: [],
              cons: [],
              reversibility: "reversible",
            },
          ],
          steelman: {},
          assumptions: [],
        },
      });

      const notifier = app.server.getTelegramNotifier();
      const signed = notifier.createSignedCallback(esc.id, "allow_once");

      // Tampered signature -> 403
      const tamperedRes = await fetch(`${app.url}/api/remote/telegram/callback`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          escalationId: signed.escalationId,
          decision: signed.decision,
          nonce: signed.nonce,
          expiresAt: signed.expiresAt,
          signature: `${signed.signature.slice(0, -4)}0000`,
        }),
      });
      expect(tamperedRes.status).toBe(403);
      const tamperedJson = (await tamperedRes.json()) as { ok: boolean; error: string };
      expect(tamperedJson.ok).toBe(false);
      expect(tamperedJson.error).toBe("invalid_signature");

      // Escalation remains pending after rejected tampered callback
      expect(app.db.getEscalation(esc.id)?.state).toBe("pending");

      // Valid signed callback -> 200 and resolves escalation
      const validRes = await fetch(`${app.url}/api/remote/telegram/callback`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(signed),
      });
      expect(validRes.status).toBe(200);
      const validJson = (await validRes.json()) as {
        ok: boolean;
        escalationId: string;
        decision: string;
      };
      expect(validJson.ok).toBe(true);
      expect(validJson.escalationId).toBe(esc.id);
      expect(validJson.decision).toBe("allow_once");

      const resolvedEsc = app.db.getEscalation(esc.id);
      expect(resolvedEsc?.state).toBe("decided");
      expect(resolvedEsc?.decision).toBe("allow_once");
      expect(resolvedEsc?.channel).toBe("telegram");

      // Replay of the exact same nonce -> 403
      const replayRes = await fetch(`${app.url}/api/remote/telegram/callback`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(signed),
      });
      expect(replayRes.status).toBe(403);
      const replayJson = (await replayRes.json()) as { ok: boolean; error: string };
      expect(replayJson.ok).toBe(false);
      expect(replayJson.error).toBe("replayed");
    });

    it("Tailscale Serve trusts Tailscale-User-Login on loopback, rejects spoofed non-loopback X-Forwarded-For, and serves /m + /manifest.webmanifest", async () => {
      const rootDir = makeTempDir("bf-w5-tailscale-");
      rememberEnv("BOT_FACTORY_TAILSCALE_SERVE");
      rememberEnv("BOT_FACTORY_OFFLINE_MOCK");
      process.env.BOT_FACTORY_TAILSCALE_SERVE = "1";
      process.env.BOT_FACTORY_OFFLINE_MOCK = "1";

      // Direct unit checks for peerIp and X-Forwarded-For enforcement
      const tsReq = new Request("http://127.0.0.1/api/auth/status", {
        headers: { "tailscale-user-login": "alice@example.ts.net" },
      });
      expect(resolveTailscaleIdentity(tsReq, "127.0.0.1")).toBe("alice@example.ts.net");
      expect(resolveTailscaleIdentity(tsReq, "192.168.1.50")).toBeNull();

      const spoofedXffReq = new Request("http://127.0.0.1/api/auth/status", {
        headers: {
          "tailscale-user-login": "alice@example.ts.net",
          "x-forwarded-for": "203.0.113.99",
        },
      });
      expect(resolveTailscaleIdentity(spoofedXffReq, "127.0.0.1")).toBeNull();

      const validCgnatXffReq = new Request("http://127.0.0.1/api/auth/status", {
        headers: {
          "tailscale-user-login": "alice@example.ts.net",
          "x-forwarded-for": "100.64.12.34, 127.0.0.1",
        },
      });
      expect(resolveTailscaleIdentity(validCgnatXffReq, "127.0.0.1")).toBe("alice@example.ts.net");

      const app = startBotFactoryDaemon({ rootDir, port: 0 });
      runningApps.push(app);

      // Loopback Tailscale Serve request succeeds without bearer token
      const authOkRes = await fetch(`${app.url}/api/auth/status`, {
        headers: { "tailscale-user-login": "alice@example.ts.net" },
      });
      expect(authOkRes.status).toBe(200);
      expect(await authOkRes.json()).toEqual({
        authenticated: true,
        tailscaleUser: "alice@example.ts.net",
      });

      const snapshotOkRes = await fetch(`${app.url}/api/snapshot`, {
        headers: { "tailscale-user-login": "alice@example.ts.net" },
      });
      expect(snapshotOkRes.status).toBe(200);

      // Spoofed non-loopback X-Forwarded-For is rejected
      const authSpoofRes = await fetch(`${app.url}/api/auth/status`, {
        headers: {
          "tailscale-user-login": "alice@example.ts.net",
          "x-forwarded-for": "8.8.8.8",
        },
      });
      expect(authSpoofRes.status).toBe(200);
      expect(await authSpoofRes.json()).toEqual({
        authenticated: false,
      });

      const snapshotSpoofRes = await fetch(`${app.url}/api/snapshot`, {
        headers: {
          "tailscale-user-login": "alice@example.ts.net",
          "x-forwarded-for": "198.51.100.25",
        },
      });
      expect(snapshotSpoofRes.status).toBe(401);

      // /m and /manifest.webmanifest serve cleanly
      const mobileRes = await fetch(`${app.url}/m`, {
        headers: { "tailscale-user-login": "alice@example.ts.net" },
      });
      expect(mobileRes.status).toBe(200);
      const mobileBody = await mobileRes.text();
      expect(mobileBody.length).toBeGreaterThan(0);

      const manifestRes = await fetch(`${app.url}/manifest.webmanifest`);
      expect(manifestRes.status).toBe(200);
      expect(manifestRes.headers.get("content-type")).toContain("application/manifest+json");
      const manifestJson = (await manifestRes.json()) as {
        name: string;
        start_url: string;
        display: string;
      };
      expect(manifestJson.start_url).toBe("/m");
      expect(manifestJson.display).toBe("standalone");
      expect(manifestJson.name).toContain("Bot-Factory");
    });
  });

  describe("3. DreamingWorker & CanaryHarness", () => {
    it("DreamingWorker consolidates pending documents, extracts facts cleanly, and is idempotent on a second run", async () => {
      const dir = makeTempDir("bf-w5-dream-");
      const db = makeOpenDb(dir);
      rememberEnv("BOT_FACTORY_OFFLINE_MOCK");
      process.env.BOT_FACTORY_OFFLINE_MOCK = "1";

      const namespace = `project:wave5-${newId("ns")}`;
      const docId = newId("doc");
      const now = Date.now();

      db.runAtomicWrite(() => {
        db.db
          .query(
            `INSERT INTO documents (id, namespace, content, metadata_json, status, dream_status, updated_at)
             VALUES (?, ?, ?, '{}', 'done', 'pending', ?)`,
          )
          .run(
            docId,
            namespace,
            [
              "Decision: Use SQLite WAL mode with single-writer transactions for daemon persistence.",
              "Prefer deterministic offline-safe extractors during test verification.",
              "Completed Wave 5 sandbox isolation and loopback egress proxy hardening.",
            ].join("\n"),
            now,
          );
      });

      const worker = new DreamingWorker({ db, namespace, batchLimit: 25 });
      const firstReport = await worker.runOnce({ namespace });

      expect(firstReport.processedDocuments).toBe(1);
      expect(firstReport.consolidatedFacts).toBeGreaterThanOrEqual(3);

      const docRow = db.db
        .query("SELECT dream_status FROM documents WHERE id = ?")
        .get(docId) as { dream_status: string } | null;
      expect(docRow?.dream_status).toBe("done");

      const factsAfterFirst = db.listLiveMemoryFacts(namespace, { limit: 50 });
      expect(factsAfterFirst.length).toBe(firstReport.consolidatedFacts);
      expect(factsAfterFirst.some((f) => f.kind === "decision" && f.factText.includes("SQLite WAL"))).toBe(true);
      expect(factsAfterFirst.some((f) => f.kind === "preference" && f.factText.includes("deterministic"))).toBe(true);

      // Second run must be completely idempotent
      const secondReport = await worker.runOnce({ namespace });
      expect(secondReport.processedDocuments).toBe(0);
      expect(secondReport.consolidatedFacts).toBe(0);

      const factsAfterSecond = db.listLiveMemoryFacts(namespace, { limit: 50 });
      expect(factsAfterSecond.length).toBe(factsAfterFirst.length);
    });

    it("runDiagnosticCanaries persists real htir_spans rows and passes all 4 diagnostic canaries", async () => {
      const dir = makeTempDir("bf-w5-canary-");
      const db = makeOpenDb(dir);

      const report = await runDiagnosticCanaries({ db, rootDir: dir });

      expect(report.ok).toBe(true);
      expect(report.traceId).toBeTruthy();
      expect(report.results.length).toBe(4);

      const byName = new Map(report.results.map((r) => [r.name, r]));
      const expectedCanaries = [
        "htir_span_persistence",
        "dreaming_consolidation",
        "skill_scanner_guard",
        "loopback_security_boundary",
      ] as const;

      for (const name of expectedCanaries) {
        const check = byName.get(name);
        expect(check).toBeDefined();
        expect(check?.passed).toBe(true);
      }

      const spanRows = db.db
        .query("SELECT id, trace_id, parent_span_id, name, status FROM htir_spans WHERE trace_id = ?")
        .all(report.traceId) as Array<{
        id: string;
        trace_id: string;
        parent_span_id: string | null;
        name: string;
        status: string;
      }>;

      // 1 root span ("canary.run") + 1 probe span ("canary.probe.htir_span_persistence") + 4 check spans
      expect(spanRows.length).toBe(6);
      expect(spanRows.every((row) => row.status === "ok" && row.trace_id === report.traceId)).toBe(true);
      expect(spanRows.some((row) => row.name === "canary.run" && row.parent_span_id === null)).toBe(true);
      expect(spanRows.some((row) => row.name === "canary.probe.htir_span_persistence")).toBe(true);
    });
  });

  describe("4. Thin Tauri v2 Desktop Shell config", () => {
    it("validates tauri.conf.json schema/build config and ensures zero GPL/FSL dependencies in Cargo.toml", () => {
      const tauriConfPath = resolve(import.meta.dir, "../apps/desktop/src-tauri/tauri.conf.json");
      const cargoTomlPath = resolve(import.meta.dir, "../apps/desktop/src-tauri/Cargo.toml");

      expect(existsSync(tauriConfPath)).toBe(true);
      expect(existsSync(cargoTomlPath)).toBe(true);

      const tauriConf = JSON.parse(readFileSync(tauriConfPath, "utf8")) as {
        $schema?: string;
        build?: {
          devUrl?: string;
          frontendDist?: string;
        };
      };

      expect(tauriConf.$schema).toBe("https://schema.tauri.app/config/2");
      expect(tauriConf.build?.devUrl).toBe("http://127.0.0.1:4310");
      expect(tauriConf.build?.frontendDist).toBe("../web/dist");

      const cargoToml = readFileSync(cargoTomlPath, "utf8");
      expect(cargoToml).toMatch(/license\s*=\s*"MIT OR Apache-2\.0"/);
      expect(cargoToml).not.toMatch(/\b(?:a?gpl|lgpl|fsl)\b/i);
      expect(cargoToml).toContain('tauri = { version = "2"');
      expect(cargoToml).toContain('tauri-build = { version = "2"');
    });
  });
});
