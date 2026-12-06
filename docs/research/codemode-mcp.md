# CodeMode via MCP Bridge — Architecture & Security Design

## Goal
Expose isolated JavaScript tool-orchestration (`bf_codemode_eval`, inspired by OpenCode CodeMode / psychoscript) over Bot Factory's standard stdio/HTTP MCP bridge so any connected ACP/CLI agent (Claude Code, Codex, Gemini CLI, Mistral Vibe, OpenCode) can compose multi-step read/filter/batch tool calls in a single turn without bloating the LLM context window.

## Trust & Isolation Model
1. **Separate OS Subprocess with Stripped Application Environment:** Every `bf_codemode_eval` invocation runs inside a fresh Bun child process launched with `env: {}` so zero provider API keys or `BOT_FACTORY_TOKEN` are inherited (note: Windows still injects minimal OS system variables such as `SYSTEMROOT` and `PATH`, never application secrets).
2. **`node:vm` Realm + Strict VM-Global Allowlist + Dual-Realm Constructor Lockdown:** Before evaluating user code, the child process:
   - Creates a clean `node:vm` context with `codeGeneration: { strings: false, wasm: false }` so `eval`/`Function`/Wasm code generation is disallowed at the VM level.
   - Wipes dangerous host globals (`ShadowRealm`, `WebAssembly`, `SharedArrayBuffer`, `Atomics`, `process`, `fetch`, `WebSocket`, `Worker`, `Buffer`, `eval`, `Function`, `require`, `module`, `exports`, etc.) before user code runs.
   - Enforces a **strict VM-global allowlist** (`Object.getOwnPropertyNames(globalThis)` inside the VM deletes or locks `undefined` every non-allowlisted intrinsic, eliminating `ShadowRealm`, `WebAssembly`, `SharedArrayBuffer`, `Atomics`, and any future realm-creating runtime global).
   - Locks down `Function.prototype.constructor`, `AsyncFunction.prototype.constructor`, `GeneratorFunction.prototype.constructor`, and `AsyncGeneratorFunction.prototype.constructor` across both host and VM realms so obfuscated `.constructor("return this")()` escapes fail closed (`codemode_constructor_blocked`), including when stack-trace hooks (`Error.prepareStackTrace`) surface host CallSite objects.
   - Exposes `console` and `tools.call(...)` through VM-realm JSON-marshalled wrappers, plus a fast-fail static API denylist (`validateCodeModeSource`) ahead of spawn.
3. **Typed Tool Proxy Over Stdio:** The only external capability granted to the script is `await tools.call(toolName, args)`, which sends a bounded JSON-RPC request to the parent daemon's scoped `handleMcpToolCall(agentId, toolName, args)` handler:
   - Recursive `bf_codemode_eval` calls are explicitly blocked (`codemode_recursion_blocked`).
   - Each evaluation is capped at **12 tool calls**, **250–8000ms finite wall-clock timeout** (with Windows `taskkill /T /F` process-tree teardown and Unix process-group `SIGKILL`), and **32 KB** output payload.
4. **Recursive Secret Scrubbing & Bounded Boundary Tracing:** Every tool result sent to the child, script log line (scrubbed before final slicing), return value (via null-prototype object cloning), and error passes through per-value `SecretScrubber` redaction and emits a `codemode` span to the SQLite `traces` table, which `BoundaryTracer` prunes automatically every 250 spans via `pruneOldOperationalRows`.
