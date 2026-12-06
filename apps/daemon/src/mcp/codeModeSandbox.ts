import type { SecretScrubber } from "../config";

/* --------------------------------------------------------------------------
 * Phase P13 — CodeMode via MCP Bridge (`bf_codemode_eval`)
 *
 * Sandboxed JS orchestration runner executed in an isolated child Bun process
 * with an empty environment, static API denylist, global shadowing, strict
 * timeout + Windows process-tree kill, and a typed JSON-RPC stdio proxy back
 * to the host agent's scoped MCP tool handler.
 * ------------------------------------------------------------------------ */

export interface CodeModeEvalResult {
  ok: boolean;
  result: unknown;
  logs: string[];
  toolCallsExecuted: number;
  durationMs: number;
  error?: string;
}

const MAX_CODE_CHARS = 16_000;
const MAX_OUTPUT_CHARS = 32_000;
const MAX_TOOL_CALLS = 12;
const DEFAULT_TIMEOUT_MS = 3_000;
const MAX_TIMEOUT_MS = 8_000;

const DISALLOWED_PATTERNS: ReadonlyArray<{ label: string; re: RegExp }> = [
  { label: "process", re: /\bprocess\b/ },
  { label: "Bun", re: /\bBun\b/ },
  { label: "Deno", re: /\bDeno\b/ },
  { label: "require", re: /\brequire\s*\(/ },
  { label: "dynamic_import", re: /\bimport\s*\(/ },
  { label: "fetch", re: /\bfetch\s*\(/ },
  { label: "WebSocket", re: /\bWebSocket\b/ },
  { label: "child_process", re: /child_process/ },
  { label: "node_fs", re: /node:fs|from\s+["']fs["']/ },
  { label: "eval", re: /\beval\s*\(/ },
  { label: "Function_ctor", re: /\bFunction\s*\(/ },
  { label: "globalThis_escape", re: /\bglobalThis\b/ },
];

export function validateCodeModeSource(code: string): string {
  const trimmed = code.trim();
  if (!trimmed) throw new Error("codemode_empty_script");
  if (trimmed.length > MAX_CODE_CHARS) throw new Error("codemode_script_too_large");
  for (const rule of DISALLOWED_PATTERNS) {
    if (rule.re.test(trimmed)) {
      throw new Error(`codemode_disallowed_api:${rule.label}`);
    }
  }
  return trimmed;
}

function killTreeBestEffort(pid: number | undefined): void {
  if (!pid || pid <= 0) return;
  try {
    if (process.platform === "win32") {
      Bun.spawnSync(["taskkill", "/PID", String(pid), "/T", "/F"], {
        stdin: "ignore",
        stdout: "ignore",
        stderr: "ignore",
      });
    } else {
      process.kill(pid, "SIGKILL");
    }
  } catch {
    // ignore
  }
}

const CHILD_HARNESS_SOURCE = `
const readline = (async () => {
  const decoder = new TextDecoder();
  const pending = new Map();
  let nextId = 1;
  let userCode = "";
  let started = false;
  let buf = "";

  function send(msg) {
    process.stdout.write(JSON.stringify(msg) + "\\n");
  }

  const logs = [];
  const safeConsole = {
    log: (...args) => {
      if (logs.length < 50) logs.push(args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" ").slice(0, 800));
    },
    warn: (...args) => {
      if (logs.length < 50) logs.push("[warn] " + args.map((a) => (typeof a === "string" ? a : JSON.stringify(a))).join(" ").slice(0, 800));
    },
  };

  const tools = Object.freeze({
    call: (name, args = {}) => {
      return new Promise((resolve, reject) => {
        const id = nextId++;
        pending.set(id, { resolve, reject });
        send({ type: "tool_call", id, name: String(name), args: args && typeof args === "object" ? args : {} });
      });
    },
  });

  async function executeScript(code) {
    try {
      const AsyncFn = Object.getPrototypeOf(async function () {}).constructor;
      const fn = new AsyncFn(
        "tools",
        "console",
        "process",
        "Bun",
        "Deno",
        "fetch",
        "WebSocket",
        "require",
        "globalThis",
        '"use strict";\\n' + code
      );
      const value = await fn(tools, safeConsole, undefined, undefined, undefined, undefined, undefined, undefined, undefined);
      send({ type: "done", ok: true, result: value === undefined ? null : value, logs });
    } catch (err) {
      send({ type: "done", ok: false, error: err instanceof Error ? err.message : String(err), logs });
    }
    process.exit(0);
  }

  for await (const chunk of Bun.stdin.stream()) {
    buf += decoder.decode(chunk, { stream: true });
    let nl;
    while ((nl = buf.indexOf("\\n")) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.type === "run" && !started) {
        started = true;
        userCode = String(msg.code || "");
        void executeScript(userCode);
      } else if (msg.type === "tool_result" && pending.has(msg.id)) {
        const p = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) p.reject(new Error(String(msg.error)));
        else p.resolve(msg.result);
      }
    }
  }
})();
`;

export async function runCodeModeEval(opts: {
  code: string;
  timeoutMs?: number;
  callTool: (name: string, args: Record<string, unknown>) => Promise<unknown>;
  scrubber: SecretScrubber;
}): Promise<CodeModeEvalResult> {
  const start = Date.now();
  const cleanCode = validateCodeModeSource(opts.code);
  const timeoutMs = Math.max(250, Math.min(MAX_TIMEOUT_MS, opts.timeoutMs ?? DEFAULT_TIMEOUT_MS));

  const proc = Bun.spawn([process.execPath, "-e", CHILD_HARNESS_SOURCE], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    env: {}, // Strict empty environment — zero inherited secrets
  });

  let timedOut = false;
  let toolCallsExecuted = 0;
  let finalMsg: { ok: boolean; result?: unknown; error?: string; logs?: string[] } | null = null;

  const timer = setTimeout(() => {
    timedOut = true;
    killTreeBestEffort(proc.pid);
    try {
      proc.kill();
    } catch {
      // ignore
    }
  }, timeoutMs);

  const sendToChild = (payload: Record<string, unknown>) => {
    try {
      proc.stdin.write(`${JSON.stringify(payload)}\n`);
    } catch {
      // child closed
    }
  };

  sendToChild({ type: "run", code: cleanCode });

  const reader = proc.stdout.getReader();
  const decoder = new TextDecoder();
  let buf = "";

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let nl = buf.indexOf("\n");
      while (nl !== -1) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (line) {
          try {
            const msg = JSON.parse(line) as {
              type?: string;
              id?: number;
              name?: string;
              args?: Record<string, unknown>;
              ok?: boolean;
              result?: unknown;
              error?: string;
              logs?: string[];
            };
            if (msg.type === "tool_call" && typeof msg.id === "number") {
              const toolName = String(msg.name ?? "");
              if (toolName === "bf_codemode_eval") {
                sendToChild({ type: "tool_result", id: msg.id, error: "codemode_recursion_blocked" });
              } else if (toolCallsExecuted >= MAX_TOOL_CALLS) {
                sendToChild({ type: "tool_result", id: msg.id, error: "codemode_tool_call_limit_exceeded" });
              } else {
                toolCallsExecuted += 1;
                try {
                  const res = await opts.callTool(toolName, msg.args ?? {});
                  sendToChild({ type: "tool_result", id: msg.id, result: res });
                } catch (err) {
                  sendToChild({
                    type: "tool_result",
                    id: msg.id,
                    error: opts.scrubber.scrub(err instanceof Error ? err.message : String(err)),
                  });
                }
              }
            } else if (msg.type === "done") {
              finalMsg = {
                ok: Boolean(msg.ok),
                result: msg.result,
                error: msg.error,
                logs: Array.isArray(msg.logs) ? msg.logs : [],
              };
            }
          } catch {
            // ignore non-JSON line
          }
        }
        nl = buf.indexOf("\n");
      }
    }
  } finally {
    clearTimeout(timer);
    try {
      proc.stdin.end();
    } catch {
      // ignore
    }
    await proc.exited.catch(() => 0);
  }

  const durationMs = Math.max(1, Date.now() - start);
  if (timedOut) {
    return {
      ok: false,
      result: null,
      logs: [],
      toolCallsExecuted,
      durationMs,
      error: `codemode_timeout:${timeoutMs}ms`,
    };
  }

  if (!finalMsg) {
    const stderrText = opts.scrubber.scrub((await new Response(proc.stderr).text()).slice(0, 1000));
    return {
      ok: false,
      result: null,
      logs: [],
      toolCallsExecuted,
      durationMs,
      error: stderrText || "codemode_exited_without_result",
    };
  }

  const scrubbedLogs = (finalMsg.logs ?? []).map((l) => opts.scrubber.scrub(String(l)).slice(0, 800));
  const rawResultStr = JSON.stringify(finalMsg.result ?? null) ?? "null";
  const safeResult =
    rawResultStr.length > MAX_OUTPUT_CHARS
      ? opts.scrubber.scrub(`${rawResultStr.slice(0, MAX_OUTPUT_CHARS)}...[truncated]`)
      : JSON.parse(opts.scrubber.scrub(rawResultStr));

  return {
    ok: finalMsg.ok,
    result: safeResult,
    logs: scrubbedLogs,
    toolCallsExecuted,
    durationMs,
    ...(finalMsg.error ? { error: opts.scrubber.scrub(finalMsg.error) } : {}),
  };
}
