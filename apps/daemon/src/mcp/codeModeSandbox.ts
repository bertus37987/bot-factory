import type { SecretScrubber } from "../config";

/* --------------------------------------------------------------------------
 * Phase P13 — CodeMode via MCP Bridge (`bf_codemode_eval`)
 *
 * Isolated JS orchestration runner executed in a separate Bun child process:
 *   1. Host process strips all application/provider secrets via `env: {}`
 *      (Windows retains minimal OS system vars only; zero API keys or BOT_FACTORY_TOKEN).
 *   2. Before evaluating user code, the child captures only private stdio/exit
 *      closures, wipes dangerous host globals (`ShadowRealm`, `process`, `fetch`,
 *      `WebSocket`, `Worker`, `Buffer`, `eval`, `Function`, etc.), and locks down
 *      `Function`/`AsyncFunction`/`GeneratorFunction` `.constructor` across
 *      both host and VM realms.
 *   3. User code runs inside a `node:vm` context with
 *      `codeGeneration: { strings: false, wasm: false }` and a strict
 *      VM-global allowlist (removing `ShadowRealm`, `WebAssembly`,
 *      `SharedArrayBuffer`, `Atomics`, `Function`, `eval`, and any other
 *      non-allowlisted realm/host intrinsic), VM-realm JSON marshalling for
 *      `tools.call(...)` results and errors, a 12-call cap, recursion block,
 *      strict finite timeout + Windows process-tree kill, and recursive
 *      null-prototype `SecretScrubber` redaction.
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
const MAX_CHILD_STDOUT_BYTES = 512 * 1024;
const MAX_TOOL_CALLS = 12;
const DEFAULT_TIMEOUT_MS = 3_000;
const MAX_TIMEOUT_MS = 8_000;

const DISALLOWED_PATTERNS: ReadonlyArray<{ label: string; re: RegExp }> = [
  { label: "process", re: /\bprocess\b/ },
  { label: "Bun", re: /\bBun\b/ },
  { label: "Deno", re: /\bDeno\b/ },
  { label: "ShadowRealm", re: /\bShadowRealm\b/ },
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

const PROTO_HAZARD_KEYS: ReadonlySet<string> = new Set(["__proto__", "constructor", "prototype"]);

function scrubJsonValue(value: unknown, scrubber: SecretScrubber, depth = 0): unknown {
  if (depth > 20) return "[max_depth]";
  if (typeof value === "string") return scrubber.scrub(value);
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) {
    return value.map((item) => scrubJsonValue(item, scrubber, depth + 1));
  }
  const out = Object.create(null) as Record<string, unknown>;
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    // Prototype-polluting keys never survive into MCP results, even as own
    // enumerable properties produced by JSON.parse or defineProperty.
    if (PROTO_HAZARD_KEYS.has(k)) continue;
    Object.defineProperty(out, scrubber.scrub(k), {
      value: scrubJsonValue(v, scrubber, depth + 1),
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return out;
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
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        process.kill(pid, "SIGKILL");
      }
    }
  } catch {
    // ignore
  }
}

const CHILD_HARNESS_SOURCE = `
const vm = require("node:vm");
const _stdoutWrite = process.stdout.write.bind(process.stdout);
const _exit = process.exit.bind(process);
const _stdinStream = Bun.stdin.stream.bind(Bun.stdin);
const _TextDecoder = TextDecoder;
const _JSONStringify = JSON.stringify;
const _JSONParse = JSON.parse;
const _Map = Map;
const _Object = Object;
const _HostFnProto = Function.prototype;
const _HostAsyncFnProto = _Object.getPrototypeOf(async function () {});
const _HostGenFnProto = _Object.getPrototypeOf(function* () {});
const _HostAsyncGenFnProto = _Object.getPrototypeOf(async function* () {});

// Create VM context with string/wasm code generation disabled BEFORE wiping host globals
const _vmCtx = vm.createContext(_Object.create(null), {
  codeGeneration: { strings: false, wasm: false },
});

// Wipe dangerous host globals (including ShadowRealm) before any untrusted code runs
const _DANGEROUS_GLOBALS = [
  "ShadowRealm", "WebAssembly", "SharedArrayBuffer", "Atomics",
  "Bun", "process", "fetch", "WebSocket", "require", "module", "exports",
  "XMLHttpRequest", "Worker", "SharedWorker", "EventSource", "eval", "Function",
  "__dirname", "__filename", "Buffer", "importScripts", "dns", "net"
];
for (const key of _DANGEROUS_GLOBALS) {
  try {
    const desc = _Object.getOwnPropertyDescriptor(globalThis, key);
    if (!desc) continue;
    if (desc.configurable) {
      _Object.defineProperty(globalThis, key, { value: undefined, writable: false, configurable: false, enumerable: false });
    } else if (desc.writable) {
      globalThis[key] = undefined;
    }
  } catch {}
}

// Lock down Function / AsyncFunction / Generator constructors in BOTH host and VM realms
const _blockedCtor = function blocked() { throw new Error("codemode_constructor_blocked"); };
for (const proto of [_HostFnProto, _HostAsyncFnProto, _HostGenFnProto, _HostAsyncGenFnProto]) {
  try {
    _Object.defineProperty(proto, "constructor", { value: _blockedCtor, writable: false, configurable: false });
  } catch {}
}

const _vmHelpers = vm.runInContext(\`(() => {
  const b = function blocked() { throw new Error("codemode_constructor_blocked"); };
  for (const p of [
    Function.prototype,
    Object.getPrototypeOf(async function(){}),
    Object.getPrototypeOf(function*(){}),
    Object.getPrototypeOf(async function*(){})
  ]) {
    try { Object.defineProperty(p, "constructor", { value: b, writable: false, configurable: false }); } catch {}
  }

  // Strict VM-global allowlist: delete or lock undefined EVERY non-allowlisted global
  // (eliminates ShadowRealm, WebAssembly, SharedArrayBuffer, Atomics, eval, Function, and any future realm intrinsics)
  const ALLOWED_VM_GLOBALS = new Set([
    "Object", "Array", "String", "Number", "Boolean", "BigInt", "Symbol",
    "Math", "Date", "RegExp", "JSON", "Map", "Set", "WeakMap", "WeakSet",
    "Promise", "Error", "TypeError", "RangeError", "SyntaxError", "ReferenceError",
    "URIError", "EvalError", "AggregateError", "Reflect", "Proxy", "Intl",
    "ArrayBuffer", "DataView", "Uint8Array", "Int8Array", "Uint16Array", "Int16Array",
    "Uint32Array", "Int32Array", "Float32Array", "Float64Array", "Uint8ClampedArray",
    "parseInt", "parseFloat", "isNaN", "isFinite",
    "encodeURI", "decodeURI", "encodeURIComponent", "decodeURIComponent",
    "Infinity", "NaN", "undefined", "globalThis"
  ]);
  for (const key of Object.getOwnPropertyNames(globalThis)) {
    if (ALLOWED_VM_GLOBALS.has(key)) continue;
    try {
      if (!delete globalThis[key]) {
        Object.defineProperty(globalThis, key, { value: undefined, writable: false, configurable: false, enumerable: false });
      }
    } catch {
      try { Object.defineProperty(globalThis, key, { value: undefined, writable: false, configurable: false, enumerable: false }); } catch {}
    }
  }
  try { Object.defineProperty(globalThis, "Function", { value: b, writable: false, configurable: false, enumerable: false }); } catch {}
  try { Object.defineProperty(globalThis, "eval", { value: b, writable: false, configurable: false, enumerable: false }); } catch {}

  const VmJSONStringify = JSON.stringify;
  return {
    stringifyJson: (v) => VmJSONStringify(v),
  };
})()\`, _vmCtx);

(async () => {
  const decoder = new _TextDecoder();
  const pending = new _Map();
  let nextId = 1;
  let started = false;
  let buf = "";

  function send(msg) {
    _stdoutWrite(_JSONStringify(msg) + "\\n");
  }

  const logs = [];
  const pushLog = (prefix, argsText) => {
    if (logs.length >= 50) return;
    // Cap generously in child; parent scrubs secrets BEFORE final 800-char slice
    logs.push((prefix + String(argsText)).slice(0, 4096));
  };

  // Expose VM-realm wrapper functions so user code never gets direct host function references
  _vmCtx.__bfLog = (prefix, text) => pushLog(prefix, text);
  _vmCtx.__bfCallTool = (name, argsJson, onResolve, onReject) => {
    const id = nextId++;
    pending.set(id, { onResolve, onReject });
    let parsedArgs = {};
    try {
      const candidate = _JSONParse(String(argsJson || "{}"));
      if (candidate && typeof candidate === "object" && !Array.isArray(candidate)) parsedArgs = candidate;
    } catch {}
    send({ type: "tool_call", id, name: String(name), args: parsedArgs });
  };

  vm.runInContext(\`(() => {
    const _log = globalThis.__bfLog;
    const _call = globalThis.__bfCallTool;
    delete globalThis.__bfLog;
    delete globalThis.__bfCallTool;
    const fmt = (args) => args.map((a) => {
      if (typeof a === "string") return a;
      try { return JSON.stringify(a); } catch { return String(a); }
    }).join(" ");
    globalThis.console = Object.freeze({
      log: (...args) => _log("", fmt(args)),
      warn: (...args) => _log("[warn] ", fmt(args)),
    });
    globalThis.tools = Object.freeze({
      call: (name, args = {}) => new Promise((resolve, reject) => {
        let serialized = "{}";
        try { serialized = JSON.stringify(args && typeof args === "object" ? args : {}); } catch {}
        _call(
          String(name),
          serialized,
          (resJson) => {
            try { resolve(JSON.parse(resJson)); } catch { resolve(null); }
          },
          (errMsg) => reject(new Error(String(errMsg)))
        );
      }),
    });
  })()\`, _vmCtx);

  function safeErrorText(err) {
    try {
      if (err && typeof err.message === "string") return err.message;
      return String(err);
    } catch {
      return "codemode_unreadable_error";
    }
  }

  async function executeScript(code) {
    try {
      const wrapped = '(async () => { "use strict";\\n' + code + '\\n})()';
      const value = await vm.runInContext(wrapped, _vmCtx);
      const serialized = value === undefined ? "null" : _vmHelpers.stringifyJson(value);
      const safeVal = serialized === undefined ? null : _JSONParse(serialized);
      send({ type: "done", ok: true, result: safeVal, logs });
    } catch (err) {
      send({ type: "done", ok: false, error: safeErrorText(err), logs });
    }
    _exit(0);
  }

  for await (const chunk of _stdinStream()) {
    buf += decoder.decode(chunk, { stream: true });
    let nl;
    while ((nl = buf.indexOf("\\n")) !== -1) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      const msg = _JSONParse(line);
      if (msg.type === "run" && !started) {
        started = true;
        void executeScript(String(msg.code || ""));
      } else if (msg.type === "tool_result" && pending.has(msg.id)) {
        const p = pending.get(msg.id);
        pending.delete(msg.id);
        if (msg.error) p.onReject(String(msg.error));
        else p.onResolve(_JSONStringify(msg.result === undefined ? null : msg.result));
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
  const rawTimeout =
    typeof opts.timeoutMs === "number" && Number.isFinite(opts.timeoutMs) ? opts.timeoutMs : DEFAULT_TIMEOUT_MS;
  const timeoutMs = Math.max(250, Math.min(MAX_TIMEOUT_MS, Math.trunc(rawTimeout)));

  const proc = Bun.spawn([process.execPath, "-e", CHILD_HARNESS_SOURCE], {
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    env: {}, // Strips all application/provider secrets & BOT_FACTORY_TOKEN
  });

  let timedOut = false;
  let outputLimitExceeded = false;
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
  let stdoutBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      // Hard ceiling on everything the child writes: a runaway console.log inside
      // the VM cannot grow the host accumulator without bound.
      stdoutBytes += value.byteLength;
      if (stdoutBytes > MAX_CHILD_STDOUT_BYTES) {
        outputLimitExceeded = true;
        killTreeBestEffort(proc.pid);
        try {
          proc.kill();
        } catch {
          // ignore
        }
        break;
      }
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
                  sendToChild({ type: "tool_result", id: msg.id, result: scrubJsonValue(res, opts.scrubber) });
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
  if (outputLimitExceeded) {
    return {
      ok: false,
      result: null,
      logs: [],
      toolCallsExecuted,
      durationMs,
      error: "codemode_output_limit_exceeded",
    };
  }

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
  const scrubbedResult = scrubJsonValue(finalMsg.result ?? null, opts.scrubber);
  const rawResultStr = JSON.stringify(scrubbedResult) ?? "null";
  const safeResult =
    rawResultStr.length > MAX_OUTPUT_CHARS
      ? { truncated: true, preview: `${rawResultStr.slice(0, MAX_OUTPUT_CHARS)}...[truncated]` }
      : scrubbedResult;

  return {
    ok: finalMsg.ok,
    result: safeResult,
    logs: scrubbedLogs,
    toolCallsExecuted,
    durationMs,
    ...(finalMsg.error ? { error: opts.scrubber.scrub(finalMsg.error) } : {}),
  };
}
