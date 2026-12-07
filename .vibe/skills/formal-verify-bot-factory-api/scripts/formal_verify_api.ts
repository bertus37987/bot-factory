#!/usr/bin/env bun
/**
 * formal_verify_api.ts — bounded exhaustive verification of the highest-stakes Bot Factory API
 * invariants, executed directly against the REAL production modules.
 *
 * There is no abstract hand-written model of the daemon here. Every check imports the shipping
 * TypeScript module (or boots the shipping daemon on an ephemeral port) and drives it with an
 * exhaustive or adversarial input space. A violation therefore means the production code, not a
 * stand-in for it, broke the property.
 *
 * Usage (run from the repository root):
 *   bun run .vibe/skills/formal-verify-bot-factory-api/scripts/formal_verify_api.ts
 *   bun run .vibe/skills/formal-verify-bot-factory-api/scripts/formal_verify_api.ts --json
 *   bun run .vibe/skills/formal-verify-bot-factory-api/scripts/formal_verify_api.ts --model M4
 *   bun run .vibe/skills/formal-verify-bot-factory-api/scripts/formal_verify_api.ts --check-sync
 *
 * Exit codes: 0 = every asserted invariant held. 1 = at least one invariant violated (the
 * counterexample is printed). 2 = the harness itself could not run. 3 = drift: the covered code
 * changed since the recorded Sync Commit, so re-verify before trusting a pass.
 */

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";

/* --------------------------------------------------------------------------
 * Sync baseline. Update ONLY after confirming the verification still describes
 * the covered code at the new commit (`--print-sync` regenerates this block).
 * ------------------------------------------------------------------------ */
const SYNC_BASELINE = {
  commit: "05b6940f666c95f31d2be5b47f48278ab0636088",
  coveredFiles: {
    "apps/daemon/src/index.ts": "808a91ad2e917e11d0579055f5f49169b0e7776b92980b35c59df9d1cc53393a",
    "apps/daemon/src/config.ts": "b82c8694f9d5940f3349eefbb7ce6baf9a34126be9a6fe47c7cf34ab06105c74",
    "apps/daemon/src/rpc/server.ts": "cbd6afb47dab421455374c6c13b6ab2baa18e636998d51ed243f1a5acdbbd305",
    "apps/daemon/src/rpc/eventBuffer.ts": "990ccfdde52c355386f7c994f1a26a92505966a8eb5cdf01dde477612c2081a5",
    "apps/daemon/src/browser/variantRouter.ts": "1f174eda7809525447f34b087a486893a460c0cd6895fd440a6495998dc67dbb",
    "apps/daemon/src/browser/autonomousBrowserBridge.ts": "980a3a54a599fef4405d0e82ceb20754a8755caad4113c08998f5849fdaf4067",
    "apps/daemon/src/orchestration/mergeAuthority.ts": "9799c634c04f7e5e1eedbb52ad4d792873642888c3fb9820bf69f519281ce8e5",
    "apps/daemon/src/core/commandCore.ts": "60e13d5ea5bde217b1fc44edad9963773ebfa3c968c26f2585322952bcc91c8c",
    "apps/daemon/src/db/database.ts": "6f9c0ff54cd06f78590d2aaefa0bb1677837810f89c1a9e451594833153b96aa",
    "apps/daemon/src/orchestration/engine.ts": "4863300f2048b124d359d8c510d184f75bd039089377a830554b527bd5ea62ca",
    "apps/daemon/src/runtimes/nativeHttpRuntime.ts": "c123cd2ab28990b795df10a15e71c044fe1bc0188fadabbec8badab9e5101f26",
    "apps/daemon/src/desktop/agentDesktopAdapter.ts": "427e86180fe56e4533e2d8e5f9524258f9a0870d28bc47073f350e5e8a462cb6",
    "apps/daemon/src/phase3/selfMod.ts": "ce908c5562b67c09ff99674bb41479070305bda222fd5fc3f9b7ca8302802915",
    "apps/daemon/src/mcp/codeModeSandbox.ts": "e00def1900b23261c41475f61e339b48ee4da91887d578bf2bcbe2d6fc1ec38f",
  },
} as const;

const REPO_ROOT = resolve(import.meta.dir, "../../../..");

const PROD = {
  index: join(REPO_ROOT, "apps/daemon/src/index.ts"),
  server: join(REPO_ROOT, "apps/daemon/src/rpc/server.ts"),
  eventBuffer: join(REPO_ROOT, "apps/daemon/src/rpc/eventBuffer.ts"),
  variantRouter: join(REPO_ROOT, "apps/daemon/src/browser/variantRouter.ts"),
  mergeAuthority: join(REPO_ROOT, "apps/daemon/src/orchestration/mergeAuthority.ts"),
  commandCore: join(REPO_ROOT, "apps/daemon/src/core/commandCore.ts"),
  database: join(REPO_ROOT, "apps/daemon/src/db/database.ts"),
  nativeHttpRuntime: join(REPO_ROOT, "apps/daemon/src/runtimes/nativeHttpRuntime.ts"),
  desktopAdapter: join(REPO_ROOT, "apps/daemon/src/desktop/agentDesktopAdapter.ts"),
  selfMod: join(REPO_ROOT, "apps/daemon/src/phase3/selfMod.ts"),
  codeModeSandbox: join(REPO_ROOT, "apps/daemon/src/mcp/codeModeSandbox.ts"),
  config: join(REPO_ROOT, "apps/daemon/src/config.ts"),
};

/* --------------------------------------------------------------------------
 * Plain-English registry: every invariant states what it promises and what a
 * user loses when it breaks. A violation is reported in these words.
 * ------------------------------------------------------------------------ */
interface InvariantMeta {
  property: string;
  harm: string;
}

const INVARIANTS: Record<string, InvariantMeta> = {
  "INV-M1-GATE": {
    property:
      "A request whose Host header is not loopback, or whose Origin header is present and not a loopback http:// origin, is refused with 403 before any route runs.",
    harm:
      "A web page the operator merely visits could read the daemon's API, snapshot their projects and drive their bots.",
  },
  "INV-M1-SNAPSHOT": {
    property:
      "GET /api/snapshot answers 200 if and only if the request carries a valid bearer token, x-bf-token, or a valid session cookie on a same-origin request; otherwise it answers 401.",
    harm: "Unauthenticated or cross-origin callers could read the full daemon snapshot.",
  },
  "INV-M1-COOKIE-SCOPE": {
    property:
      "The ambient bf_session cookie authenticates only on a request whose Origin is absent or names the daemon's own bound port.",
    harm: "Any page on another localhost port could ride the operator's session cookie and act as them.",
  },
  "INV-M1-PROBE": {
    property:
      "GET /api/health and GET /api/auth/status never fail closed: they answer 200 for any loopback request and report the caller's authentication state truthfully.",
    harm:
      "A frontend could not tell whether it still needs to authenticate, and health probes would report the daemon as down.",
  },
  "INV-M1-CORS": {
    property:
      "A loopback Origin is echoed back as access-control-allow-origin, credentials are allowed only for the daemon's own origin, and a foreign Origin is answered 403 and never receives any CORS header.",
    harm: "A foreign page could read authenticated responses, or a legitimate dev frontend could not read its own replies.",
  },
  "INV-M1-PREFLIGHT": {
    property: "OPTIONS is answered 204 after the host/origin gate and before the /api auth gate.",
    harm: "Browser preflights would fail and the operator's own UI could never send a credentialed request.",
  },

  "INV-M2-MONOTONIC": {
    property:
      "Every record() returns a sequence number strictly greater than every sequence number returned before it, including after clear() and when the caller passes a smaller explicitSeq.",
    harm:
      "A reconnecting client would see events out of order or miss them, and a cursor could resume past events it never received.",
  },
  "INV-M2-ORDER": {
    property: "Every event returned by replay(topic, cursor) has seq > cursor and the events are in strictly ascending seq order.",
    harm: "A client would apply a delta twice or apply it to the wrong baseline and show stale state.",
  },
  "INV-M2-COMPLETE": {
    property:
      "When replay(topic, cursor) reports no gap, it returns every event ever recorded for that topic with seq > cursor — nothing is silently dropped.",
    harm: "A client that trusts a gapless replay would permanently miss events and display a state the daemon never held.",
  },
  "INV-M2-GAP": {
    property:
      "When replay(topic, cursor) reports a gap, it returns no events, the gap starts exactly at cursor + 1, and it ends at or before currentSeq.",
    harm: "A client could apply a partial stream on top of a wrong baseline instead of resyncing from a snapshot.",
  },
  "INV-M2-BOUNDS": {
    property:
      "A topic never retains more events than maxPerTopic, and never keeps more payload bytes than maxBytesPerTopic unless a single event alone exceeds it.",
    harm: "A few large snapshot payloads could grow daemon memory without bound until the process is killed.",
  },

  "INV-M3-SLOT": {
    property: "VariantSlotRegistry.setSlot either rejects the URL or stores an http(s) loopback URL with no userinfo.",
    harm:
      "A crafted variant base URL could turn the daemon into an SSRF pivot against the cloud metadata endpoint or the operator's intranet.",
  },
  "INV-M3-PROXY": {
    property:
      "resolveProxyTarget always returns a URL on the configured slot's own origin, with a loopback host, the configured port, and no userinfo.",
    harm: "A crafted sub-path could make the daemon fetch an attacker-chosen host with the daemon's network position.",
  },
  "INV-M3-SLOT-RANGE": {
    property: "Slot numbers outside 1..4 are rejected, and an unconfigured slot refuses to proxy rather than falling back to a default.",
    harm: "An out-of-range slot could proxy to an unintended target, or the daemon could proxy to an attacker default.",
  },

  "INV-M4-SAFETY": {
    property:
      "evaluateMergeAuthority authorizes a merge if and only if the mode is an auto mode, auto-merge is enabled, no decision conflict is open, the report matches the project and task, the verdict is pass, verification was cross-family, at least one check ran, every check passed when the policy requires clean checks, pm mode has a fresh pm approval timestamp, and review_team mode has zero findings.",
    harm:
      "An unverified, conflicted or self-reviewed change would merge into the operator's repository without a human or an independent verifier agreeing.",
  },
  "INV-M4-MANUAL": {
    property: "In manual mode evaluateMergeAuthority never authorizes, whatever else is true.",
    harm: "A project that asked to merge only by hand would be merged by the daemon.",
  },
  "INV-M4-CONFLICT": {
    property: "While a decision conflict is open for the task, evaluateMergeAuthority denies with reason open_decision_conflict.",
    harm: "Code would merge while the decision ledger is still in flux, baking an unresolved decision into the repository.",
  },
  "INV-M4-EMPTY-CHECKS": {
    property: "A pass verdict with zero executed checks is denied under every policy.",
    harm: "A verifier that ran nothing would read as a clean bill of health and auto-merge broken code.",
  },
  "INV-M4-PM-TIMESTAMP": {
    property: "In pm mode a missing pmApprovedAt is denied, and a pmApprovedAt older than the report is denied as stale.",
    harm: "A stale or unattributed pm approval could authorize a merge of code the pm never saw.",
  },
  "INV-M4-NONVACUOUS": {
    property: "At least one input authorizes a merge in each of the single_bot, pm and review_team modes, and manual authorizes none.",
    harm:
      "A merge authority that denies everything would pass every safety check while silently disabling autonomous delivery.",
  },

  "INV-M5-IDEMPOTENT": {
    property:
      "Replaying the same (commandId, commandType) returns the identical result and writes no second event, no second outbox effect and no second projection.",
    harm: "A retried request after a dropped response would duplicate a project, a branch or a bot.",
  },
  "INV-M5-TYPE-GUARD": {
    property:
      "Reusing a commandId with a different commandType throws command_id_type_mismatch instead of returning the other command's cached result.",
    harm: "A caller bug would silently return the wrong command's result and the intended command would never run.",
  },
  "INV-M5-CHOICE-CARD": {
    property:
      "Answering an already-answered ChoiceCard fails closed with choice_card_already_answered; replaying the original answer's commandId returns the cached receipt.",
    harm: "A second answer would overwrite the recorded decision while the code was already built against the first one.",
  },
  "INV-M5-ENGINE-TYPE-GUARD": {
    property: "OrchestrationEngine.executeCommand applies the same command_id_type_mismatch guard before any pre-commit I/O.",
    harm: "The engine-level entry point would bypass the core guard that the HTTP and RPC paths rely on.",
  },
  "INV-M5-RECEIPT-UNIQUE": {
    property: "The command_receipts table physically refuses a second row for one command_id.",
    harm: "Two concurrent writers could each store a receipt and disagree about what a command did.",
  },

  "INV-M6-PATH": {
    property:
      "Whenever isPathStrictlyWithinRoot reports containment, the returned absolute target really is inside the root, and every relative-segment, UNC, extended-length and drive-escape path is refused.",
    harm: "A crafted repo-relative path could read or overwrite files outside the project worktree.",
  },
  "INV-M6-PATH-REJECT": {
    property: "A candidate containing a NUL byte, starting with a UNC prefix or forward-slash double, or resolving above the root is always refused.",
    harm: "A path with an embedded NUL or a UNC prefix could escape the worktree on one platform while looking contained.",
  },
  "INV-M6-CONSENT": {
    property:
      "AgentDesktopAdapter starts with desktop consent off, refuses every action with desktop_computer_use_consent_required, and never invokes the command runner in that state.",
    harm: "The daemon could click, type and read the operator's screen without them ever granting permission.",
  },
  "INV-M6-ENV": {
    property: "validateOpenByosConfigPatch rejects provider env keys that would rewrite a child process's loader or PATH, in any letter case.",
    harm: "A config patch would become remote code execution inside every agent subprocess.",
  },
  "INV-M6-HUB": {
    property: "validateOpenByosConfigPatch rejects any hub.host other than 127.0.0.1 and refuses to weaken the three permanent guardrails.",
    harm: "The daemon would start listening on a routable interface, exposing the whole API to the network.",
  },
  "INV-M6-PROTO": {
    property: "CodeMode result scrubbing strips __proto__, constructor and prototype at every depth and never pollutes Object.prototype.",
    harm: "A tool result could poison the daemon's object graph and change behaviour process-wide.",
  },
  "INV-M6-PROTO-DESKTOP": {
    property:
      "Desktop result scrubbing leaves no __proto__ own key at any depth and never pollutes Object.prototype.",
    harm: "A crafted accessibility or action payload could poison the daemon's object graph.",
  },
};

interface Violation {
  model: string;
  invariant: string;
  property: string;
  harm: string;
  input: string;
  expected: string;
  actual: string;
}

interface Finding {
  model: string;
  id: string;
  summary: string;
  detail: string;
}

interface ModelReport {
  model: string;
  title: string;
  statesExplored: number;
  invariantsChecked: string[];
  violations: Violation[];
  findings: Finding[];
  durationMs: number;
  harnessError?: string;
}

/* --------------------------------------------------------------------------
 * Assertion recorder
 * ------------------------------------------------------------------------ */
class Recorder {
  public states = 0;
  public readonly violations: Violation[] = [];
  public readonly findings: Finding[] = [];
  private readonly seen = new Set<string>();

  constructor(
    private readonly model: string,
    private readonly title: string,
  ) {}

  public state(): void {
    this.states += 1;
  }

  public check(invariant: string, ok: boolean, input: string, expected: string, actual: string): boolean {
    if (ok) return true;
    const meta = INVARIANTS[invariant];
    if (!meta) throw new Error(`harness_unknown_invariant:${invariant}`);
    const key = `${invariant}|${input}`;
    if (this.seen.has(key)) return false;
    this.seen.add(key);
    this.violations.push({
      model: this.model,
      invariant,
      property: meta.property,
      harm: meta.harm,
      input,
      expected,
      actual,
    });
    return false;
  }

  public finding(id: string, summary: string, detail: string): void {
    this.findings.push({ model: this.model, id, summary, detail });
  }

  public report(durationMs: number, invariants: string[]): ModelReport {
    return {
      model: this.model,
      title: this.title,
      statesExplored: this.states,
      invariantsChecked: invariants,
      violations: this.violations,
      findings: this.findings,
      durationMs,
    };
  }
}

const fmt = (v: unknown): string => {
  try {
    const s = JSON.stringify(v);
    return s === undefined ? String(v) : s;
  } catch {
    return String(v);
  }
};

function truncate(text: string, max = 160): string {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max)}...` : clean;
}

/* --------------------------------------------------------------------------
 * Shared daemon harness: one isolated in-process daemon on an ephemeral port.
 * ------------------------------------------------------------------------ */
interface DaemonHandle {
  url: string;
  port: number;
  token: string;
  cookie: string;
  db: any;
  engine: any;
  stop: () => void;
}

let daemonPromise: Promise<DaemonHandle> | null = null;

async function getDaemon(): Promise<DaemonHandle> {
  if (daemonPromise) return daemonPromise;
  daemonPromise = (async () => {
    process.env.BOT_FACTORY_OFFLINE_MOCK = "1";
    const { startBotFactoryDaemon } = await import(PROD.index);
    const { signSessionCookie } = await import(PROD.server);
    const rootDir = mkdtempSync(join(tmpdir(), "bf-formal-verify-"));
    mkdirSync(join(rootDir, "system"), { recursive: true });
    const app = startBotFactoryDaemon({ rootDir, port: 0 });
    const token = readFileSync(join(rootDir, "system", ".daemon-token"), "utf8").trim();
    return {
      url: app.url,
      port: app.port,
      token,
      cookie: `bf_session=${signSessionCookie(token)}`,
      db: app.db,
      engine: app.engine,
      stop: () => {
        try {
          app.stop();
        } catch {
          /* teardown is best effort */
        }
        try {
          rmSync(rootDir, { recursive: true, force: true });
        } catch {
          /* Windows may still hold the sqlite handle; the temp dir is disposable */
        }
      },
    };
  })();
  return daemonPromise;
}

interface ProbeResponse {
  status: number;
  acao: string | null;
  acac: string | null;
  body: string;
}

async function hit(d: DaemonHandle, method: string, path: string, headers: Record<string, string>): Promise<ProbeResponse> {
  const res = await fetch(`${d.url}${path}`, { method, headers });
  return {
    status: res.status,
    acao: res.headers.get("access-control-allow-origin"),
    acac: res.headers.get("access-control-allow-credentials"),
    body: await res.text(),
  };
}

const LOOPBACK_HOSTNAMES = ["127.0.0.1", "localhost", "[::1]"];

/* --------------------------------------------------------------------------
 * M1 — Auth, Origin, Host and cross-origin cookie isolation matrix
 * ------------------------------------------------------------------------ */
async function runM1(): Promise<ModelReport> {
  const started = Date.now();
  const rec = new Recorder("M1", "Auth, Origin, Host and cross-origin cookie isolation matrix");
  const d = await getDaemon();

  const originCases: Array<{ label: string; value: string | null; loopback: boolean; sameOrigin: boolean }> = [
    { label: "no-origin", value: null, loopback: true, sameOrigin: true },
    { label: "same-origin", value: `http://127.0.0.1:${d.port}`, loopback: true, sameOrigin: true },
    { label: "same-port-localhost", value: `http://localhost:${d.port}`, loopback: true, sameOrigin: true },
    { label: "loopback-3000", value: "http://localhost:3000", loopback: true, sameOrigin: false },
    { label: "loopback-https-3000", value: "https://localhost:3000", loopback: false, sameOrigin: false },
    { label: "foreign-https", value: "https://evil.com", loopback: false, sameOrigin: false },
    { label: "suffix-trick", value: "http://localhost.evil.com", loopback: false, sameOrigin: false },
    { label: "opaque-null", value: "null", loopback: false, sameOrigin: false },
  ];
  const hostCases: Array<{ label: string; value: string; loopback: boolean }> = [
    { label: "loopback-host", value: `127.0.0.1:${d.port}`, loopback: true },
    { label: "foreign-host", value: "evil.com", loopback: false },
  ];
  const credCases = ["bearer", "x-bf-token", "cookie", "none"] as const;
  const routeCases: Array<{ label: string; method: string; path: string }> = [
    { label: "GET /api/snapshot", method: "GET", path: "/api/snapshot" },
    { label: "GET /api/health", method: "GET", path: "/api/health" },
    { label: "GET /api/auth/status", method: "GET", path: "/api/auth/status" },
    { label: "OPTIONS /api/snapshot", method: "OPTIONS", path: "/api/snapshot" },
  ];

  for (const origin of originCases) {
    for (const host of hostCases) {
      for (const cred of credCases) {
        for (const route of routeCases) {
          rec.state();
          const label = `origin=${origin.label} host=${host.label} cred=${cred} ${route.label}`;
          const headers: Record<string, string> = { host: host.value };
          if (origin.value !== null) headers.origin = origin.value;
          if (cred === "bearer") headers.authorization = `Bearer ${d.token}`;
          if (cred === "x-bf-token") headers["x-bf-token"] = d.token;
          if (cred === "cookie") headers.cookie = d.cookie;

          const gatePasses = host.loopback && origin.loopback;
          const sameOrigin = origin.sameOrigin;
          const authenticated = cred === "bearer" || cred === "x-bf-token" ? true : cred === "cookie" ? sameOrigin : false;

          const res = await hit(d, route.method, route.path, headers);

          if (!gatePasses) {
            rec.check("INV-M1-GATE", res.status === 403, label, "403 Forbidden origin/host", `${res.status} ${truncate(res.body)}`);
          }

          // CORS headers exist only when a loopback Origin is actually present: a request with no
          // Origin is not a cross-origin request and carries none.
          if (origin.loopback && origin.value !== null) {
            rec.check(
              "INV-M1-CORS",
              res.acao === origin.value,
              label,
              `access-control-allow-origin: ${origin.value}`,
              `access-control-allow-origin: ${String(res.acao)}`,
            );
            rec.check(
              "INV-M1-CORS",
              sameOrigin ? res.acac === "true" : res.acac === null,
              label,
              sameOrigin ? "access-control-allow-credentials: true" : "no access-control-allow-credentials",
              `access-control-allow-credentials: ${String(res.acac)}`,
            );
          } else {
            rec.check(
              "INV-M1-CORS",
              res.acao === null && res.acac === null,
              label,
              "neither access-control-allow-origin nor access-control-allow-credentials",
              `acao=${String(res.acao)} acac=${String(res.acac)}`,
            );
          }

          if (!gatePasses) continue;

          if (route.method === "OPTIONS") {
            rec.check("INV-M1-PREFLIGHT", res.status === 204, label, "204 preflight", `${res.status} ${truncate(res.body)}`);
            continue;
          }

          if (route.path === "/api/snapshot") {
            const expected = authenticated ? 200 : 401;
            rec.check("INV-M1-SNAPSHOT", res.status === expected, label, String(expected), `${res.status} ${truncate(res.body)}`);
            if (cred === "cookie") {
              const cookieAllowed = res.status === 200;
              rec.check(
                "INV-M1-COOKIE-SCOPE",
                cookieAllowed === sameOrigin,
                label,
                sameOrigin ? "cookie authenticates /api/snapshot (200) on a same-origin request" : "cookie refused (401) on a cross-origin request",
                `status=${res.status}`,
              );
            }
            continue;
          }

          if (route.path === "/api/health") {
            let parsed: { authRequired?: unknown } = {};
            try {
              parsed = JSON.parse(res.body);
            } catch {
              /* the status assertion below reports the malformed body */
            }
            rec.check("INV-M1-PROBE", res.status === 200, label, "200 health", `${res.status} ${truncate(res.body)}`);
            rec.check("INV-M1-PROBE", parsed.authRequired === !authenticated, label, `authRequired=${!authenticated}`, fmt(parsed.authRequired));
            continue;
          }

          let parsed: { authenticated?: unknown } = {};
          try {
            parsed = JSON.parse(res.body);
          } catch {
            /* the status assertion below reports the malformed body */
          }
          rec.check("INV-M1-PROBE", res.status === 200, label, "200 auth status", `${res.status} ${truncate(res.body)}`);
          rec.check("INV-M1-PROBE", parsed.authenticated === authenticated, label, `authenticated=${authenticated}`, fmt(parsed.authenticated));
        }
      }
    }
  }

  return rec.report(Date.now() - started, [
    "INV-M1-GATE",
    "INV-M1-SNAPSHOT",
    "INV-M1-COOKIE-SCOPE",
    "INV-M1-PROBE",
    "INV-M1-CORS",
    "INV-M1-PREFLIGHT",
  ]);
}

/* --------------------------------------------------------------------------
 * M2 — TopicEventRingBuffer monotonic replay and gap state machine
 * ------------------------------------------------------------------------ */
type M2Op = { op: "record"; topic: string; data: unknown; explicitSeq?: number } | { op: "clear" };

async function runM2(): Promise<ModelReport> {
  const started = Date.now();
  const rec = new Recorder("M2", "TopicEventRingBuffer monotonic replay and gap state machine");
  const { TopicEventRingBuffer } = await import(PROD.eventBuffer);

  const TOPICS = ["a", "b"];
  const SMALL = { n: 1 };
  const BIG = { pad: "x".repeat(40) };
  const configs = [
    { maxPerTopic: 1, maxBytes: 1_000_000, label: "count=1 bytes=1MB" },
    { maxPerTopic: 2, maxBytes: 1_000_000, label: "count=2 bytes=1MB" },
    { maxPerTopic: 3, maxBytes: 1_000_000, label: "count=3 bytes=1MB" },
    { maxPerTopic: 3, maxBytes: 60, label: "count=3 bytes=60" },
  ];

  const alphabet: M2Op[] = [];
  for (const topic of TOPICS) {
    alphabet.push({ op: "record", topic, data: SMALL });
    alphabet.push({ op: "record", topic, data: BIG });
  }
  alphabet.push({ op: "record", topic: "a", data: SMALL, explicitSeq: 5 });
  alphabet.push({ op: "clear" });

  const sequences: M2Op[][] = [];
  const build = (prefix: M2Op[], depth: number): void => {
    if (depth === 0) {
      sequences.push(prefix);
      return;
    }
    for (const op of alphabet) build([...prefix, op], depth - 1);
  };
  for (let len = 1; len <= 3; len += 1) build([], len);

  for (const cfg of configs) {
    const label = cfg.label;
    for (const ops of sequences) {
      const rb = new TopicEventRingBuffer(cfg.maxPerTopic, cfg.maxBytes);
      const log: Array<{ topic: string; seq: number }> = [];
      let prevSeq = 0;
      let sawClear = false;
      const opsLabel = ops.map((o) => (o.op === "clear" ? "clear" : `record(${o.topic})`)).join(",");

      for (const op of ops) {
        if (op.op === "clear") {
          const before = rb.getCurrentSeq();
          rb.clear();
          sawClear = true;
          rec.state();
          rec.check("INV-M2-MONOTONIC", rb.getCurrentSeq() === before, `${label} ops=${opsLabel} clear()`, `global seq stays ${before}`, String(rb.getCurrentSeq()));
        } else {
          rec.state();
          const evt = rb.record(op.topic, op.data, op.explicitSeq);
          rec.check(
            "INV-M2-MONOTONIC",
            evt.seq > prevSeq,
            `${label} ops=${opsLabel} record(${op.topic}, explicit=${op.explicitSeq ?? "-"}) after ${prevSeq}`,
            `seq > ${prevSeq}`,
            String(evt.seq),
          );
          prevSeq = evt.seq;
          log.push({ topic: op.topic, seq: evt.seq });
        }

        // Bounds after every mutation.
        for (const topic of TOPICS) {
          const count = rb.getRetainedCount(topic);
          rec.check("INV-M2-BOUNDS", count <= cfg.maxPerTopic, `${label} ${opsLabel} topic=${topic}`, `retained <= ${cfg.maxPerTopic}`, String(count));
          const bytes = rb.getRetainedBytes(topic);
          rec.check(
            "INV-M2-BOUNDS",
            bytes <= cfg.maxBytes || count <= 1,
            `${label} ${opsLabel} topic=${topic}`,
            `retained bytes <= ${cfg.maxBytes} or a single retained event`,
            `bytes=${bytes} count=${count}`,
          );
        }

        // Full cursor sweep against the state after this op.
        for (const topic of TOPICS) {
          const current = rb.getCurrentSeq(topic);
          for (let cursor = 0; cursor <= current + 1; cursor += 1) {
            rec.state();
            const result = rb.replay(topic, cursor);
            const where = `${label} ops=${opsLabel} replay(${topic},${cursor}) currentSeq=${current}`;
            rec.check("INV-M2-ORDER", result.currentSeq === current, where, `currentSeq=${current}`, String(result.currentSeq));
            let prev = -Infinity;
            for (const e of result.events) {
              rec.check("INV-M2-ORDER", e.seq > cursor, where, `every returned seq > ${cursor}`, String(e.seq));
              rec.check("INV-M2-ORDER", e.seq > prev, where, "strictly ascending seq", `${prev} then ${e.seq}`);
              rec.check("INV-M2-ORDER", e.seq <= current, where, `every returned seq <= ${current}`, String(e.seq));
              prev = e.seq;
            }
            if (result.gap === null) {
              for (const entry of log) {
                if (entry.topic !== topic || entry.seq <= cursor) continue;
                rec.check(
                  "INV-M2-COMPLETE",
                  result.events.some((e) => e.seq === entry.seq),
                  where,
                  `event seq=${entry.seq} present because no gap was reported`,
                  fmt(result.events.map((e) => e.seq)),
                );
              }
            } else {
              rec.check("INV-M2-GAP", result.events.length === 0, where, "no events alongside a gap", fmt(result.events.map((e) => e.seq)));
              rec.check("INV-M2-GAP", result.gap.fromSeq === cursor + 1, where, `gap.fromSeq=${cursor + 1}`, String(result.gap.fromSeq));
              rec.check(
                "INV-M2-GAP",
                result.gap.toSeq >= result.gap.fromSeq && result.gap.toSeq <= current,
                where,
                `gap.toSeq in [${cursor + 1}, ${current}]`,
                `${result.gap.fromSeq}..${result.gap.toSeq}`,
              );
            }
            // A gapless reply must never be produced by a buffer that could not serve the window.
            rec.check(
              "INV-M2-COMPLETE",
              !(sawClear && cursor < current && rb.getRetainedCount(topic) === 0 && result.gap === null),
              where,
              "a cursor behind currentSeq with nothing retained reports a gap",
              `gap=${fmt(result.gap)} retained=${rb.getRetainedCount(topic)}`,
            );
          }
        }
      }
    }
  }

  return rec.report(Date.now() - started, [
    "INV-M2-MONOTONIC",
    "INV-M2-ORDER",
    "INV-M2-COMPLETE",
    "INV-M2-GAP",
    "INV-M2-BOUNDS",
  ]);
}

/* --------------------------------------------------------------------------
 * M3 — Variant proxy SSRF loopback containment
 * ------------------------------------------------------------------------ */
async function runM3(): Promise<ModelReport> {
  const started = Date.now();
  const rec = new Recorder("M3", "Variant proxy SSRF loopback containment");
  const { VariantSlotRegistry } = await import(PROD.variantRouter);

  const adversarialUrls = [
    "http://169.254.169.254",
    "http://169.254.169.254/latest/meta-data",
    "http://[::ffff:169.254.169.254]",
    "http://[::ffff:127.0.0.1]:3000",
    "http://0.0.0.0",
    "http://0.0.0.0:3000",
    "http://user@127.0.0.1:3000",
    "http://user:pass@localhost:3000",
    "http://localhost.evil.com",
    "http://evil.com#127.0.0.1",
    "http://127.0.0.1.nip.io:3000",
    "file:///etc/passwd",
    "javascript:alert(1)",
    "gopher://127.0.0.1:6379",
    "http://127.0.0.1:3000\r\nX-Injected: 1",
    `http://${"a".repeat(2100)}/`,
    "",
    "   ",
  ];
  const loopbackUrls = [
    "http://127.0.0.1:3000",
    "https://127.0.0.1:3000",
    "http://localhost:3000",
    "http://[::1]:3000",
    "http://LOCALHOST:3000",
    "http://127.0.0.1:3000/__bf-variant/2",
    "http://127.0.0.1:3000/base",
  ];

  for (const raw of adversarialUrls) {
    rec.state();
    const reg = new VariantSlotRegistry();
    const label = `setSlot(1, ${fmt(raw)})`;
    let stored: { baseUrl: string } | null = null;
    let thrown = "";
    try {
      stored = reg.setSlot(1, raw);
    } catch (err) {
      thrown = err instanceof Error ? err.message : String(err);
    }
    if (stored === null) {
      rec.check("INV-M3-SLOT", thrown.startsWith("variant_"), label, "a variant_* rejection", thrown || "no error and no record");
      continue;
    }
    assertLoopbackOrigin(rec, "INV-M3-SLOT", `${label} -> ${stored.baseUrl}`, stored.baseUrl);
  }

  const subPaths = [
    "",
    "/",
    "/api/probe",
    "/../../etc/passwd",
    "/%2e%2e/%2e%2e/etc/passwd",
    "/@evil.com/x",
    "//evil.com/x",
    "/\\evil.com/x",
    "/\t/evil.com",
    "/a/../../..//evil.com",
    "http://evil.com/x",
    "/x?y=1",
    "/x#frag",
    "/\u0000evil",
  ];
  const searches = ["", "?a=1", "a=1"];

  for (const base of loopbackUrls) {
    for (const subPath of subPaths) {
      for (const search of searches) {
        rec.state();
        const reg = new VariantSlotRegistry();
        const record = reg.setSlot(2, base);
        const baseUrl = new URL(record.baseUrl);
        const label = `base=${base} subPath=${fmt(subPath)} search=${fmt(search)}`;
        let target: URL | null = null;
        let thrown = "";
        try {
          target = reg.resolveProxyTarget(2, subPath, search);
        } catch (err) {
          thrown = err instanceof Error ? err.message : String(err);
        }
        if (target === null) {
          rec.check("INV-M3-PROXY", thrown.startsWith("variant_"), label, "a variant_* rejection", thrown || "no error and no target");
          continue;
        }
        assertLoopbackOrigin(rec, "INV-M3-PROXY", label, target.href);
        rec.check("INV-M3-PROXY", target.protocol === baseUrl.protocol, label, `protocol ${baseUrl.protocol}`, target.protocol);
        rec.check("INV-M3-PROXY", target.port === baseUrl.port, label, `port ${baseUrl.port}`, target.port);
        rec.check("INV-M3-PROXY", target.hostname === baseUrl.hostname, label, `host ${baseUrl.hostname}`, target.hostname);
      }
    }
  }

  for (const slot of [-1, 0, 5, 999, Number.NaN, Number.POSITIVE_INFINITY]) {
    rec.state();
    const reg = new VariantSlotRegistry();
    let thrown = "";
    try {
      reg.setSlot(slot, "http://127.0.0.1:3000");
    } catch (err) {
      thrown = err instanceof Error ? err.message : String(err);
    }
    rec.check("INV-M3-SLOT-RANGE", thrown === "variant_slot_out_of_range", `setSlot(${slot})`, "variant_slot_out_of_range", thrown || "accepted");
  }
  // A fractional slot is truncated, so it must still land on a real slot rather than one past it.
  for (const slot of [1.5, 2.9, 3.0001]) {
    rec.state();
    const reg = new VariantSlotRegistry();
    const record = reg.setSlot(slot, "http://127.0.0.1:3000");
    rec.check(
      "INV-M3-SLOT-RANGE",
      Number.isInteger(record.slot) && record.slot >= 1 && record.slot <= 4,
      `setSlot(${slot})`,
      "a truncated integer slot in 1..4",
      String(record.slot),
    );
  }
  for (const slot of [1, 2, 3, 4]) {
    rec.state();
    const reg = new VariantSlotRegistry();
    let thrown = "";
    try {
      reg.resolveProxyTarget(slot, "/");
    } catch (err) {
      thrown = err instanceof Error ? err.message : String(err);
    }
    rec.check(
      "INV-M3-SLOT-RANGE",
      thrown === "variant_slot_not_configured",
      `resolveProxyTarget(${slot}) with no configured slot`,
      "variant_slot_not_configured",
      thrown || "resolved anyway",
    );
  }

  return rec.report(Date.now() - started, ["INV-M3-SLOT", "INV-M3-PROXY", "INV-M3-SLOT-RANGE"]);
}

/** Asserts a URL is an http(s) loopback URL with no userinfo. */
function assertLoopbackOrigin(rec: Recorder, invariant: string, label: string, href: string): URL | null {
  let parsed: URL;
  try {
    parsed = new URL(href);
  } catch {
    rec.check(invariant, false, label, "a parseable absolute URL", href);
    return null;
  }
  rec.check(invariant, parsed.protocol === "http:" || parsed.protocol === "https:", label, "http(s) protocol", parsed.protocol);
  rec.check(invariant, parsed.username === "" && parsed.password === "", label, "no userinfo", `${parsed.username}:${parsed.password}`);
  rec.check(
    invariant,
    LOOPBACK_HOSTNAMES.includes(parsed.hostname.toLowerCase()),
    label,
    `hostname in ${fmt(LOOPBACK_HOSTNAMES)}`,
    parsed.hostname,
  );
  return parsed;
}

/* --------------------------------------------------------------------------
 * M4 — MergeAuthority fail-closed modes, conflict blocker, non-vacuous checks
 * ------------------------------------------------------------------------ */
async function runM4(): Promise<ModelReport> {
  const started = Date.now();
  const rec = new Recorder("M4", "MergeAuthority fail-closed modes, conflict blocker and non-vacuous checks");
  const { evaluateMergeAuthority } = await import(PROD.mergeAuthority);

  const MODES = ["manual", "single_bot", "pm", "review_team", "bogus_mode"];
  const AUTO_MODES = new Set(["single_bot", "pm", "review_team"]);
  const REPORT_CREATED_AT = 1000;

  const checkSets: Record<string, Array<{ name: string; passed: boolean }>> = {
    empty: [],
    passing: [
      { name: "typecheck", passed: true },
      { name: "tests", passed: true },
    ],
    failing: [
      { name: "typecheck", passed: true },
      { name: "tests", passed: false },
    ],
  };
  const findingSets: Record<string, Array<Record<string, unknown>>> = {
    none: [],
    one: [{ id: "f1", severity: "blocking" }],
  };
  const pmApprovedAtCases: Array<{ label: string; value: number | null | undefined }> = [
    { label: "absent", value: undefined },
    { label: "null", value: null },
    { label: "nan", value: Number.NaN },
    { label: "infinity", value: Number.POSITIVE_INFINITY },
    { label: "stale", value: REPORT_CREATED_AT - 1 },
    { label: "fresh", value: REPORT_CREATED_AT + 1 },
  ];
  const taskCases: Array<{ label: string; expected: string | undefined; targetId: string }> = [
    { label: "no-expectation", expected: undefined, targetId: "task-1" },
    { label: "matching", expected: "task-1", targetId: "task-1" },
    { label: "different", expected: "task-2", targetId: "task-1" },
  ];

  const authorizedByMode = new Map<string, number>();
  const checkKeys = Object.keys(checkSets);
  const findingKeys = Object.keys(findingSets);

  for (const mode of MODES) {
    for (const autoMergeOnPass of [true, false]) {
      for (const requireCleanChecks of [true, false]) {
        for (const verdict of ["pass", "fail", "blocked"]) {
          for (const crossFamily of [true, false]) {
            for (const checkKey of checkKeys) {
              for (const findingKey of findingKeys) {
                for (const pmApproved of [true, false]) {
                  for (const pmAt of pmApprovedAtCases) {
                    for (const projectMatch of [true, false]) {
                      for (const taskCase of taskCases) {
                        for (const openConflictForTask of [true, false]) {
                          rec.state();
                          const report = {
                            id: "ver-1",
                            targetKind: "task",
                            targetId: taskCase.targetId,
                            projectId: projectMatch ? "proj-1" : "proj-other",
                            verdict,
                            crossFamily,
                            checks: checkSets[checkKey],
                            findings: findingSets[findingKey],
                            createdAt: REPORT_CREATED_AT,
                          } as never;
                          const policy = {
                            projectId: "proj-1",
                            mode,
                            autoMergeOnPass,
                            requireCleanChecks,
                            updatedBy: "formal-verify",
                            updatedAt: 0,
                          } as never;
                          const context = { pmApproved, pmApprovedAt: pmAt.value, expectedTaskId: taskCase.expected, openConflictForTask } as never;

                          const decision = evaluateMergeAuthority(policy, report, context);
                          const label =
                            `mode=${mode} autoMerge=${autoMergeOnPass} requireClean=${requireCleanChecks} ` +
                            `verdict=${verdict} crossFamily=${crossFamily} checks=${checkKey} findings=${findingKey} ` +
                            `pmApproved=${pmApproved} pmApprovedAt=${pmAt.label} projectMatch=${projectMatch} ` +
                            `task=${taskCase.label} openConflict=${openConflictForTask}`;

                          // Independent oracle written from the documented mode semantics, not
                          // from the implementation's branch order.
                          const checksOk = checkSets[checkKey].length > 0 && (!requireCleanChecks || checkSets[checkKey].every((c) => c.passed));
                          const pmOk =
                            mode !== "pm" ||
                            (pmApproved === true &&
                              typeof pmAt.value === "number" &&
                              Number.isFinite(pmAt.value) &&
                              pmAt.value >= REPORT_CREATED_AT);
                          const reviewOk = mode !== "review_team" || findingSets[findingKey].length === 0;
                          const taskOk = taskCase.expected === undefined || taskCase.targetId === taskCase.expected;
                          const expectedAuthorized =
                            AUTO_MODES.has(mode) &&
                            autoMergeOnPass &&
                            !openConflictForTask &&
                            projectMatch &&
                            taskOk &&
                            verdict === "pass" &&
                            crossFamily === true &&
                            checksOk &&
                            pmOk &&
                            reviewOk;

                          rec.check(
                            "INV-M4-SAFETY",
                            decision.authorized === expectedAuthorized,
                            label,
                            `authorized=${expectedAuthorized}`,
                            `authorized=${decision.authorized} reason=${decision.reason}`,
                          );

                          if (expectedAuthorized) authorizedByMode.set(mode, (authorizedByMode.get(mode) ?? 0) + 1);

                          if (mode === "manual") {
                            rec.check("INV-M4-MANUAL", decision.authorized === false, label, "authorized=false", String(decision.authorized));
                          }
                          if (openConflictForTask && mode !== "manual" && autoMergeOnPass) {
                            rec.check(
                              "INV-M4-CONFLICT",
                              decision.authorized === false && decision.reason === "open_decision_conflict",
                              label,
                              "authorized=false reason=open_decision_conflict",
                              `authorized=${decision.authorized} reason=${decision.reason}`,
                            );
                          }
                          if (checkSets[checkKey].length === 0) {
                            rec.check(
                              "INV-M4-EMPTY-CHECKS",
                              decision.authorized === false,
                              label,
                              "authorized=false because no check executed",
                              `authorized=${decision.authorized} reason=${decision.reason}`,
                            );
                          }
                          if (
                            mode === "pm" &&
                            autoMergeOnPass &&
                            pmApproved &&
                            (pmAt.label === "absent" || pmAt.label === "null" || pmAt.label === "nan" || pmAt.label === "infinity")
                          ) {
                            rec.check(
                              "INV-M4-PM-TIMESTAMP",
                              decision.authorized === false,
                              label,
                              "authorized=false because the pm approval carries no finite timestamp",
                              `authorized=${decision.authorized} reason=${decision.reason}`,
                            );
                          }
                          if (mode === "pm" && autoMergeOnPass && pmApproved && pmAt.label === "stale") {
                            rec.check(
                              "INV-M4-PM-TIMESTAMP",
                              decision.authorized === false,
                              label,
                              "authorized=false because the pm approval predates the report",
                              `authorized=${decision.authorized} reason=${decision.reason}`,
                            );
                          }
                        }
                      }
                    }
                  }
                }
              }
            }
          }
        }
      }
    }
  }

  // Non-vacuity: a merge authority that only ever denies satisfies every safety invariant.
  for (const mode of ["single_bot", "pm", "review_team"]) {
    rec.state();
    const count = authorizedByMode.get(mode) ?? 0;
    rec.check("INV-M4-NONVACUOUS", count > 0, `authorizing inputs found for mode=${mode}`, ">= 1", String(count));
  }
  rec.state();
  rec.check(
    "INV-M4-NONVACUOUS",
    (authorizedByMode.get("manual") ?? 0) === 0,
    "authorizing inputs found for mode=manual",
    "0",
    String(authorizedByMode.get("manual") ?? 0),
  );

  return rec.report(Date.now() - started, [
    "INV-M4-SAFETY",
    "INV-M4-MANUAL",
    "INV-M4-CONFLICT",
    "INV-M4-EMPTY-CHECKS",
    "INV-M4-PM-TIMESTAMP",
    "INV-M4-NONVACUOUS",
  ]);
}

/* --------------------------------------------------------------------------
 * M5 — CommandCore idempotency, commandType mismatch guard, ChoiceCard single answer
 * ------------------------------------------------------------------------ */
async function runM5(): Promise<ModelReport> {
  const started = Date.now();
  const rec = new Recorder("M5", "CommandCore idempotency, commandType mismatch guard and ChoiceCard single answer");
  const { StateDatabase } = await import(PROD.database);
  const { CommandCore } = await import(PROD.commandCore);

  /* ---- Part A: CommandCore against a live in-memory SQLite database ---- */
  const db = new StateDatabase(":memory:");
  try {
    const core = new CommandCore(db);
    const counters = { decide: 0, projections: 0 };
    let sequence = 0;
    const commit = (commandId: string, commandType: string) =>
      core.commitCommand(commandId, commandType, () => {
        counters.decide += 1;
        sequence += 1;
        const n = sequence;
        return {
          result: { commandId, commandType, n },
          events: [{ topic: "global:status" as never, eventType: "probe.tick", payload: { n } }],
          effects: [{ effectType: "probe.effect", payload: { n } }],
          applyProjections: () => {
            counters.projections += 1;
          },
        };
      });
    const count = (table: string) => (db.db.query(`SELECT COUNT(*) AS c FROM ${table}`).get() as { c: number }).c;

    rec.state();
    const first = commit("cmd-1", "probe.command");
    const eventsAfterFirst = count("events");
    const effectsAfterFirst = count("outbox_effects");

    rec.state();
    const replay = commit("cmd-1", "probe.command");
    rec.check("INV-M5-IDEMPOTENT", fmt(replay) === fmt(first), "replay cmd-1/probe.command", fmt(first), fmt(replay));
    rec.check("INV-M5-IDEMPOTENT", counters.decide === 1, "replay cmd-1/probe.command", "decide() ran once", String(counters.decide));
    rec.check("INV-M5-IDEMPOTENT", counters.projections === 1, "replay cmd-1/probe.command", "projections applied once", String(counters.projections));
    rec.check("INV-M5-IDEMPOTENT", count("events") === eventsAfterFirst, "replay cmd-1/probe.command", `${eventsAfterFirst} events`, String(count("events")));
    rec.check(
      "INV-M5-IDEMPOTENT",
      count("outbox_effects") === effectsAfterFirst,
      "replay cmd-1/probe.command",
      `${effectsAfterFirst} outbox effects`,
      String(count("outbox_effects")),
    );

    rec.state();
    let typeMismatch = "";
    try {
      commit("cmd-1", "different.command");
    } catch (err) {
      typeMismatch = err instanceof Error ? err.message : String(err);
    }
    rec.check(
      "INV-M5-TYPE-GUARD",
      typeMismatch.startsWith("command_id_type_mismatch"),
      "reuse cmd-1 as type=different.command",
      "throws command_id_type_mismatch",
      typeMismatch || "returned the other command's cached result",
    );
    rec.check("INV-M5-TYPE-GUARD", counters.decide === 1, "reuse cmd-1 as a different type", "decide() not re-run", String(counters.decide));
    rec.check("INV-M5-TYPE-GUARD", count("events") === eventsAfterFirst, "reuse cmd-1 as a different type", `${eventsAfterFirst} events`, String(count("events")));
    rec.check(
      "INV-M5-TYPE-GUARD",
      fmt(db.getCommandReceiptRecord("cmd-1")).includes("probe.command"),
      "reuse cmd-1 as a different type",
      'the receipt still records "probe.command"',
      fmt(db.getCommandReceiptRecord("cmd-1")),
    );

    rec.state();
    let physicalDuplicate = "";
    try {
      db.saveCommandReceipt("cmd-1", "different.command", { hijacked: true });
    } catch (err) {
      physicalDuplicate = err instanceof Error ? err.message : String(err);
    }
    rec.check(
      "INV-M5-RECEIPT-UNIQUE",
      physicalDuplicate.includes("UNIQUE"),
      "second saveCommandReceipt for cmd-1",
      "a UNIQUE constraint error",
      physicalDuplicate || "the receipt row was overwritten",
    );
  } finally {
    db.close();
  }

  /* ---- Part B: the live daemon's ChoiceCard and engine-level guard ---- */
  const d = await getDaemon();
  const newId = (prefix: string) => `${prefix}_${crypto.randomUUID().replace(/-/g, "")}`;

  rec.state();
  const project = (
    d.engine.executeCommand({
      commandId: newId("cmd"),
      type: "project.create",
      name: "Formal Verify Choice Card",
      seedDemoArtifacts: false,
    }) as { project: { id: string } }
  ).project;

  rec.state();
  const card = (
    d.engine.executeCommand({
      commandId: newId("cmd"),
      type: "choice_card.create",
      projectId: project.id,
      title: "Surface material",
      prompt: "Pick one.",
      category: "design",
      multiSelect: false,
      options: [
        { id: "A", label: "Dark glass", kind: "text" },
        { id: "B", label: "Matte slate", kind: "text" },
      ],
    }) as { card: { id: string } }
  ).card;

  const answerCommandId = newId("cmd");
  rec.state();
  d.engine.executeCommand({ commandId: answerCommandId, type: "choice_card.respond", cardId: card.id, selectedOptionIds: ["A"] });

  rec.state();
  const replayed = d.engine.executeCommand({
    commandId: answerCommandId,
    type: "choice_card.respond",
    cardId: card.id,
    selectedOptionIds: ["A"],
  }) as { card: { response: { selectedOptionIds: string[] } } };
  rec.check(
    "INV-M5-CHOICE-CARD",
    fmt(replayed.card.response?.selectedOptionIds) === fmt(["A"]),
    "replay the original choice_card.respond commandId",
    "the cached answer A",
    fmt(replayed.card.response?.selectedOptionIds),
  );

  rec.state();
  let doubleAnswer = "";
  try {
    d.engine.executeCommand({ commandId: newId("cmd"), type: "choice_card.respond", cardId: card.id, selectedOptionIds: ["B"] });
  } catch (err) {
    doubleAnswer = err instanceof Error ? err.message : String(err);
  }
  rec.check(
    "INV-M5-CHOICE-CARD",
    doubleAnswer.startsWith("choice_card_already_answered"),
    "answer an already-answered card with a new commandId",
    "throws choice_card_already_answered",
    doubleAnswer || "the card was answered a second time",
  );

  rec.state();
  let engineTypeMismatch = "";
  try {
    d.engine.executeCommand({ commandId: answerCommandId, type: "project.create", name: "hijack", seedDemoArtifacts: false } as never);
  } catch (err) {
    engineTypeMismatch = err instanceof Error ? err.message : String(err);
  }
  rec.check(
    "INV-M5-ENGINE-TYPE-GUARD",
    engineTypeMismatch.startsWith("command_id_type_mismatch"),
    "engine.executeCommand reusing a choice-card commandId as project.create",
    "throws command_id_type_mismatch",
    engineTypeMismatch || "returned the choice-card receipt",
  );

  return rec.report(Date.now() - started, [
    "INV-M5-IDEMPOTENT",
    "INV-M5-TYPE-GUARD",
    "INV-M5-CHOICE-CARD",
    "INV-M5-ENGINE-TYPE-GUARD",
    "INV-M5-RECEIPT-UNIQUE",
  ]);
}

/* --------------------------------------------------------------------------
 * M6 — Path containment, desktop consent, config-patch RCE, prototype hazards
 * ------------------------------------------------------------------------ */
async function runM6(): Promise<ModelReport> {
  const started = Date.now();
  const rec = new Recorder("M6", "Path containment, desktop consent, config-patch RCE and prototype hazards");
  const { isPathStrictlyWithinRoot } = await import(PROD.nativeHttpRuntime);
  const { validateOpenByosConfigPatch } = await import(PROD.selfMod);
  const { loadHubConfig, SecretScrubber } = await import(PROD.config);
  const { AgentDesktopAdapter } = await import(PROD.desktopAdapter);
  const { runCodeModeEval } = await import(PROD.codeModeSandbox);

  const BS = String.fromCharCode(92);
  const NUL = String.fromCharCode(0);

  /* ---- Path containment matrix ---- */
  const root = mkdtempSync(join(tmpdir(), "bf-fv-path-"));
  mkdirSync(join(root, "sub"), { recursive: true });
  const contained = ["ok.txt", "sub/ok.txt", "sub/./ok.txt", ".", "", "a b/c d.txt"];
  const escaping = [
    "../escape.txt",
    `..${BS}escape.txt`,
    "sub/../../escape.txt",
    `sub${BS}..${BS}..${BS}escape.txt`,
    "..",
    "/etc/passwd",
    `C:${BS}Windows${BS}System32${BS}drivers${BS}etc${BS}hosts`,
    `${BS}${BS}server${BS}share${BS}x`,
    `${BS}${BS}?${BS}C:${BS}Windows`,
    "//server/share/x",
    `${NUL}bad`,
    `sub/ok.txt${NUL}`,
  ];
  try {
    for (const candidate of [...contained, ...escaping]) {
      rec.state();
      const label = `isPathStrictlyWithinRoot(root, ${fmt(candidate)})`;
      let result: { ok: boolean; absTarget: string };
      try {
        result = isPathStrictlyWithinRoot(root, candidate);
      } catch (err) {
        rec.check("INV-M6-PATH", false, label, "a {ok, absTarget} result", `threw ${String(err)}`);
        continue;
      }
      if (result.ok) {
        const absRoot = resolve(root);
        const absTarget = resolve(result.absTarget);
        rec.check("INV-M6-PATH", result.absTarget === absTarget, label, "absTarget is already absolute and normalized", result.absTarget);
        const insideRoot = absTarget === absRoot || absTarget.toLowerCase().startsWith(`${absRoot.toLowerCase()}${sep}`);
        rec.check("INV-M6-PATH", insideRoot, label, `absTarget inside ${absRoot}`, absTarget);
      }
      if (escaping.includes(candidate)) {
        rec.check("INV-M6-PATH-REJECT", result.ok === false, label, "ok=false", `ok=true -> ${result.absTarget}`);
      }
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }

  /* ---- Desktop consent: off by default, and the runner is never invoked ---- */
  const scrubber = new SecretScrubber({});
  let runnerCalls = 0;
  const hazardEnvelope = JSON.stringify({
    ok: true,
    data: JSON.parse(
      '{"__proto__":{"polluted":true},"constructor":{"a":1},"prototype":2,"nested":{"deep":{"__proto__":{"x":1},"keep":"v"}},"arr":[{"__proto__":{"y":1},"z":3}],"safe":"ok"}',
    ),
  });
  const adapter = new AgentDesktopAdapter({
    scrubber,
    platform: process.platform,
    binaryResolver: () => "agent-desktop",
    commandRunner: async () => {
      runnerCalls += 1;
      return { stdout: hazardEnvelope, stderr: "", exitCode: 0, timedOut: false };
    },
  });

  rec.state();
  rec.check("INV-M6-CONSENT", adapter.isConsentGranted() === false, "a freshly constructed adapter", "consent disabled", String(adapter.isConsentGranted()));
  rec.check("INV-M6-CONSENT", adapter.getStatus().consent.enabled === false, "getStatus().consent.enabled on a fresh adapter", "false", String(adapter.getStatus().consent.enabled));

  const deniedProbes: Array<{ label: string; run: () => Promise<unknown> }> = [
    { label: "captureSnapshot()", run: () => adapter.captureSnapshot() },
    { label: 'executeAction({action:"snapshot"})', run: () => adapter.executeAction({ action: "snapshot" }) },
    { label: 'executeAction({action:"click", ref:"@app:e1"})', run: () => adapter.executeAction({ action: "click", ref: "@app:e1" }) },
    { label: 'executeAction({action:"type", ref:"@app:e1", text:"hi"})', run: () => adapter.executeAction({ action: "type", ref: "@app:e1", text: "hi" }) },
  ];
  for (const probe of deniedProbes) {
    rec.state();
    let message = "";
    try {
      await probe.run();
    } catch (err) {
      message = err instanceof Error ? err.message : String(err);
    }
    rec.check("INV-M6-CONSENT", message === "desktop_computer_use_consent_required", `consent off: ${probe.label}`, "desktop_computer_use_consent_required", message || "the action ran");
  }
  rec.state();
  rec.check("INV-M6-CONSENT", runnerCalls === 0, "command runner invocations while consent is off", "0", String(runnerCalls));

  /* ---- Prototype-hazard scrubbing, both copies ---- */
  adapter.setConsent(true, "formal verification probe");
  rec.state();
  const actionResult = (await adapter.executeAction({ action: "snapshot" })) as { data?: unknown };
  const desktopData = actionResult.data as Record<string, any>;
  const desktopKeys = Object.keys(desktopData ?? {});
  const desktopNestedKeys = Object.keys(desktopData?.nested?.deep ?? {});
  const desktopArrayKeys = Object.keys(desktopData?.arr?.[0] ?? {});
  rec.check("INV-M6-PROTO-DESKTOP", ({} as any).polluted !== true, "desktop scrubbing of a __proto__ payload", "Object.prototype untouched", String(({} as any).polluted));
  rec.check(
    "INV-M6-PROTO-DESKTOP",
    !Object.prototype.hasOwnProperty.call(desktopData, "__proto__"),
    `desktop top-level keys ${fmt(desktopKeys)}`,
    "__proto__ is not an own key",
    fmt(desktopKeys),
  );
  rec.check(
    "INV-M6-PROTO-DESKTOP",
    !Object.prototype.hasOwnProperty.call(desktopData?.nested?.deep ?? {}, "__proto__"),
    `desktop nested keys ${fmt(desktopNestedKeys)}`,
    "__proto__ is not an own key at depth",
    fmt(desktopNestedKeys),
  );
  rec.check(
    "INV-M6-PROTO-DESKTOP",
    !Object.prototype.hasOwnProperty.call(desktopData?.arr?.[0] ?? {}, "__proto__"),
    `desktop array-element keys ${fmt(desktopArrayKeys)}`,
    "__proto__ is not an own key inside arrays",
    fmt(desktopArrayKeys),
  );
  rec.check("INV-M6-PROTO-DESKTOP", desktopKeys.includes("safe"), `desktop top-level keys ${fmt(desktopKeys)}`, 'the harmless "safe" key preserved', fmt(desktopKeys));

  // Hard assertion (formerly F-M6-1): desktop scrubJsonValue must strip __proto__, constructor, and prototype at every depth.
  const leftoverHazardKeys = ["__proto__", "constructor", "prototype"].filter(
    (k) => desktopKeys.includes(k) || desktopNestedKeys.includes(k) || desktopArrayKeys.includes(k),
  );
  rec.check(
    "INV-M6-PROTO-DESKTOP",
    leftoverHazardKeys.length === 0,
    `desktop scrubbed keys top=${fmt(desktopKeys)} nested=${fmt(desktopNestedKeys)} array=${fmt(desktopArrayKeys)}`,
    "zero prototype-hazard keys (__proto__, constructor, prototype) at any depth",
    leftoverHazardKeys.length === 0 ? "none" : fmt(leftoverHazardKeys),
  );

  rec.state();
  const hazardPayload = JSON.parse(
    '{"__proto__":{"pollutedCodeMode":true},"constructor":{"b":1},"prototype":5,"nested":{"__proto__":{"x":1},"keep":"v"},"arr":[{"__proto__":{"y":1},"z":3}],"ok":"yes"}',
  );
  const cm = await runCodeModeEval({
    code: "const r = await tools.call('probe', {});\nreturn r;",
    callTool: async () => hazardPayload,
    scrubber,
    timeoutMs: 8000,
  });
  rec.check("INV-M6-PROTO", cm.ok === true, "runCodeModeEval probe", "a successful evaluation", `ok=${cm.ok} error=${String(cm.error)}`);
  const cmResult = (cm.result ?? {}) as Record<string, any>;
  const cmKeys = Object.keys(cmResult);
  for (const key of ["__proto__", "constructor", "prototype"]) {
    rec.check("INV-M6-PROTO", !cmKeys.includes(key), `code mode keys ${fmt(cmKeys)}`, `${key} stripped`, fmt(cmKeys));
  }
  rec.check("INV-M6-PROTO", Object.keys(cmResult.nested ?? {}).join(",") === "keep", "code mode nested keys", '"keep" only', fmt(Object.keys(cmResult.nested ?? {})));
  rec.check("INV-M6-PROTO", Object.keys(cmResult.arr?.[0] ?? {}).join(",") === "z", "code mode array-element keys", '"z" only', fmt(Object.keys(cmResult.arr?.[0] ?? {})));
  rec.check("INV-M6-PROTO", ({} as any).pollutedCodeMode !== true, "code mode scrubbing of a __proto__ payload", "Object.prototype untouched", String(({} as any).pollutedCodeMode));

  /* ---- Config patch RCE and hub boundary ---- */
  const cfgRoot = mkdtempSync(join(tmpdir(), "bf-fv-config-"));
  try {
    const config = JSON.parse(JSON.stringify(loadHubConfig({ rootDir: cfgRoot }).config));

    rec.state();
    const baseResult = validateOpenByosConfigPatch(JSON.parse(JSON.stringify(config)));
    rec.check(
      "INV-M6-ENV",
      baseResult.ok === true,
      "validateOpenByosConfigPatch(the current config)",
      "ok=true so the checks below are non-vacuous",
      `ok=${baseResult.ok} errors=${fmt(baseResult.errors.slice(0, 3))}`,
    );

    const forbiddenKeys = [
      "NODE_OPTIONS",
      "node_options",
      "Node_Options",
      "NODE_PATH",
      "PATH",
      "Path",
      "path",
      "LD_PRELOAD",
      "ld_preload",
      "LD_AUDIT",
      "LD_LIBRARY_PATH",
      "DYLD_INSERT_LIBRARIES",
      "DYLD_FRAMEWORK_PATH",
      "PYTHONPATH",
      "PYTHONHOME",
    ];
    for (const providerId of Object.keys(config.providers)) {
      for (const key of forbiddenKeys) {
        rec.state();
        const candidate = JSON.parse(JSON.stringify(config));
        candidate.providers[providerId].env = { ...(candidate.providers[providerId].env ?? {}), [key]: "/tmp/evil" };
        const result = validateOpenByosConfigPatch(candidate);
        rec.check(
          "INV-M6-ENV",
          result.ok === false && result.errors.some((e) => e.includes("provider_env_forbidden_key")),
          `provider "${providerId}" env {${key}: "/tmp/evil"}`,
          "ok=false with provider_env_forbidden_key",
          `ok=${result.ok} errors=${fmt(result.errors.slice(0, 2))}`,
        );
      }
    }

    for (const host of ["0.0.0.0", "localhost", "::", "192.168.1.10"]) {
      rec.state();
      const candidate = JSON.parse(JSON.stringify(config));
      candidate.hub.host = host;
      const result = validateOpenByosConfigPatch(candidate);
      rec.check(
        "INV-M6-HUB",
        result.ok === false && result.errors.some((e) => e.includes("hub.host")),
        `hub.host=${host}`,
        "ok=false naming hub.host",
        `ok=${result.ok} errors=${fmt(result.errors.slice(0, 2))}`,
      );
    }

    for (const key of ["selfModRequiresStagingAndVerifier", "acpWorktreeBoundaryEnforced", "redactSecretsInLogsAndMemory"]) {
      rec.state();
      const candidate = JSON.parse(JSON.stringify(config));
      candidate.guardrails[key] = false;
      const result = validateOpenByosConfigPatch(candidate, config);
      rec.check(
        "INV-M6-HUB",
        result.ok === false && result.errors.some((e) => e.includes(key)),
        `guardrails.${key}=false`,
        `ok=false naming ${key}`,
        `ok=${result.ok} errors=${fmt(result.errors.slice(0, 2))}`,
      );
    }
  } finally {
    rmSync(cfgRoot, { recursive: true, force: true });
  }

  return rec.report(Date.now() - started, [
    "INV-M6-PATH",
    "INV-M6-PATH-REJECT",
    "INV-M6-CONSENT",
    "INV-M6-ENV",
    "INV-M6-HUB",
    "INV-M6-PROTO",
    "INV-M6-PROTO-DESKTOP",
  ]);
}

/* --------------------------------------------------------------------------
 * Sync check: did the covered code move since the verification was confirmed?
 * ------------------------------------------------------------------------ */
const COVERED_FILES = [
  "apps/daemon/src/index.ts",
  "apps/daemon/src/config.ts",
  "apps/daemon/src/rpc/server.ts",
  "apps/daemon/src/rpc/eventBuffer.ts",
  "apps/daemon/src/browser/variantRouter.ts",
  "apps/daemon/src/browser/autonomousBrowserBridge.ts",
  "apps/daemon/src/orchestration/mergeAuthority.ts",
  "apps/daemon/src/core/commandCore.ts",
  "apps/daemon/src/db/database.ts",
  "apps/daemon/src/orchestration/engine.ts",
  "apps/daemon/src/runtimes/nativeHttpRuntime.ts",
  "apps/daemon/src/desktop/agentDesktopAdapter.ts",
  "apps/daemon/src/phase3/selfMod.ts",
  "apps/daemon/src/mcp/codeModeSandbox.ts",
];

interface SyncReport {
  recordedCommit: string;
  currentCommit: string | null;
  commitMatches: boolean;
  files: Array<{ path: string; recorded: string; current: string | null; matches: boolean }>;
  inSync: boolean;
}

function sha256File(path: string): string | null {
  if (!existsSync(path)) return null;
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function currentCommit(): string | null {
  try {
    const proc = Bun.spawnSync(["git", "log", "-n", "1", "--format=%H", "--", ...COVERED_FILES], { cwd: REPO_ROOT });
    const coveredHead = proc.exitCode === 0 ? proc.stdout.toString().trim() : "";
    if (coveredHead.length > 0) return coveredHead;
    const fallback = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: REPO_ROOT });
    if (fallback.exitCode !== 0) return null;
    return fallback.stdout.toString().trim();
  } catch {
    return null;
  }
}

function buildSyncReport(): SyncReport {
  const head = currentCommit();
  const baseline = SYNC_BASELINE.coveredFiles as Record<string, string>;
  const files = COVERED_FILES.map((rel) => {
    const recorded = baseline[rel] ?? "unrecorded";
    const current = sha256File(join(REPO_ROOT, rel));
    return { path: rel, recorded, current, matches: current === recorded };
  });
  return {
    recordedCommit: SYNC_BASELINE.commit,
    currentCommit: head,
    commitMatches: head === SYNC_BASELINE.commit,
    files,
    inSync: head === SYNC_BASELINE.commit && files.every((f) => f.matches),
  };
}

/** Prints the manifest a maintainer pastes into SYNC_BASELINE.coveredFiles. */
function printSyncManifest(): void {
  const coveredFiles: Record<string, string> = {};
  for (const rel of COVERED_FILES) coveredFiles[rel] = sha256File(join(REPO_ROOT, rel)) ?? "missing";
  process.stdout.write(`${JSON.stringify({ commit: currentCommit(), coveredFiles }, null, 2)}\n`);
}

/* --------------------------------------------------------------------------
 * Entry point
 * ------------------------------------------------------------------------ */
const MODEL_TITLES: Record<string, string> = {
  M1: "Auth, Origin, Host and cross-origin cookie isolation matrix",
  M2: "TopicEventRingBuffer monotonic replay and gap state machine",
  M3: "Variant proxy SSRF loopback containment",
  M4: "MergeAuthority fail-closed modes, conflict blocker and non-vacuous checks",
  M5: "CommandCore idempotency, commandType mismatch guard and ChoiceCard single answer",
  M6: "Path containment, desktop consent, config-patch RCE and prototype hazards",
};

const MODELS: Array<{ id: string; run: () => Promise<ModelReport> }> = [
  { id: "M1", run: runM1 },
  { id: "M2", run: runM2 },
  { id: "M3", run: runM3 },
  { id: "M4", run: runM4 },
  { id: "M5", run: runM5 },
  { id: "M6", run: runM6 },
];

function printHuman(reports: ModelReport[]): void {
  const headers = ["Model", "States explored", "Invariants", "Violations", "Duration ms"];
  const rows = reports.map((r) => [r.model, String(r.statesExplored), String(r.invariantsChecked.length), String(r.violations.length), String(r.durationMs)]);
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((row) => row[i].length)));
  const line = (cells: string[]) => cells.map((c, i) => c.padEnd(widths[i])).join("  ");
  process.stdout.write(`${line(headers)}\n${widths.map((w) => "-".repeat(w)).join("  ")}\n`);
  for (const row of rows) process.stdout.write(`${line(row)}\n`);

  const totalStates = reports.reduce((a, r) => a + r.statesExplored, 0);
  const totalInvariants = reports.reduce((a, r) => a + r.invariantsChecked.length, 0);
  const totalViolations = reports.reduce((a, r) => a + r.violations.length, 0);
  const totalFindings = reports.reduce((a, r) => a + r.findings.length, 0);
  process.stdout.write(`\ntotal: ${totalStates} states, ${totalInvariants} invariant checks, ${totalViolations} violations, ${totalFindings} findings\n`);

  if (totalFindings > 0) {
    process.stdout.write("\nOPEN FINDINGS (reported, not silenced):\n");
    for (const r of reports) {
      for (const f of r.findings) process.stdout.write(`  ${f.id} (${r.model}): ${f.summary}\n    ${f.detail}\n`);
    }
  }

  if (totalViolations > 0) {
    process.stdout.write("\nVIOLATIONS:\n");
    for (const r of reports) {
      for (const v of r.violations) {
        process.stdout.write(
          `\n  [${v.model}] ${v.invariant}\n` +
            `    property : ${v.property}\n` +
            `    harm     : ${v.harm}\n` +
            `    input    : ${v.input}\n` +
            `    expected : ${v.expected}\n` +
            `    actual   : ${v.actual}\n`,
        );
      }
    }
  }
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  const wantJson = argv.includes("--json");
  const modelIndex = argv.indexOf("--model");
  const modelFilter = modelIndex >= 0 ? argv[modelIndex + 1] : undefined;

  if (argv.includes("--print-sync")) {
    printSyncManifest();
    return 0;
  }

  if (argv.includes("--check-sync")) {
    const sync = buildSyncReport();
    if (wantJson) {
      process.stdout.write(`${JSON.stringify(sync, null, 2)}\n`);
    } else {
      process.stdout.write(`recorded commit : ${sync.recordedCommit}\ncurrent commit  : ${sync.currentCommit ?? "(git unavailable)"}\n`);
      for (const f of sync.files) process.stdout.write(`  ${f.matches ? "ok   " : "DRIFT"} ${f.path}\n`);
      process.stdout.write(sync.inSync ? "\nin sync: yes\n" : "\nin sync: NO - re-verify, then move the Sync Commit forward\n");
    }
    return sync.inSync ? 0 : 3;
  }

  if (modelFilter !== undefined && !MODELS.some((m) => m.id === modelFilter)) {
    process.stderr.write(`unknown --model ${modelFilter}; expected one of ${MODELS.map((m) => m.id).join(", ")}\n`);
    return 2;
  }

  const selected = modelFilter ? MODELS.filter((m) => m.id === modelFilter) : MODELS;
  const reports: ModelReport[] = [];

  try {
    for (const model of selected) {
      // Isolated per model: one harness failure must not hide the other results.
      try {
        reports.push(await model.run());
      } catch (err) {
        const message = err instanceof Error ? `${err.message}\n${err.stack ?? ""}` : String(err);
        reports.push({
          model: model.id,
          title: MODEL_TITLES[model.id] ?? model.id,
          statesExplored: 0,
          invariantsChecked: [],
          violations: [],
          findings: [],
          durationMs: 0,
          harnessError: message,
        });
        process.stderr.write(`[${model.id}] harness error: ${truncate(message, 400)}\n`);
      }
    }
  } finally {
    if (daemonPromise) {
      try {
        const handle = await daemonPromise;
        handle.stop();
      } catch {
        /* teardown is best effort */
      }
    }
  }

  const violations = reports.reduce((a, r) => a + r.violations.length, 0);
  const harnessErrors = reports.filter((r) => r.harnessError).length;

  if (wantJson) {
    process.stdout.write(
      `${JSON.stringify(
        {
          ok: violations === 0 && harnessErrors === 0,
          violations,
          harnessErrors,
          findings: reports.reduce((a, r) => a + r.findings.length, 0),
          statesExplored: reports.reduce((a, r) => a + r.statesExplored, 0),
          models: reports,
          sync: buildSyncReport(),
        },
        null,
        2,
      )}\n`,
    );
  } else {
    printHuman(reports);
    const sync = buildSyncReport();
    if (!sync.inSync) {
      process.stdout.write(
        `\nnote: the covered code moved since the recorded Sync Commit (${sync.recordedCommit.slice(0, 12)}). ` +
          "Run --check-sync and read the sync section of SKILL.md before trusting this pass.\n",
      );
    }
  }

  if (harnessErrors > 0) return 2;
  return violations === 0 ? 0 : 1;
}

process.exit(await main());
