# CodeMode via MCP Bridge — Architecture & Security Design

## Goal
Expose sandboxed JavaScript tool-orchestration (`bf_codemode_eval`, inspired by OpenCode CodeMode / psychoscript) over Bot Factory's standard stdio/HTTP MCP bridge so any connected ACP/CLI agent (Claude Code, Codex, Gemini CLI, Mistral Vibe, OpenCode) can compose multi-step read/filter/batch tool calls in a single turn without bloating the LLM context window.

## Trust & Isolation Model
1. **Separate OS Subprocess:** Every `bf_codemode_eval` invocation runs inside a fresh child process with an **empty environment (`env: {}`)** — zero inherited API keys, daemon tokens, or host env vars.
2. **Static API Denylist + Runtime Global Shadowing:** Before execution, source code is rejected if it references `process`, `Bun`, `Deno`, `require`, `import(`, `fetch`, `WebSocket`, `child_process`, `node:fs`, `eval`, or `Function(`. Inside the runner, those bindings are additionally shadowed to `undefined`.
3. **Typed Tool Proxy Over Stdio:** The only external capability granted to the script is `await tools.call(toolName, args)`, which sends a bounded JSON-RPC request to the parent daemon's scoped `handleMcpToolCall(agentId, toolName, args)` handler:
   - Recursive `bf_codemode_eval` calls are explicitly blocked (`codemode_recursion_blocked`).
   - Each evaluation is capped at **12 tool calls**, **3–8s wall-clock timeout** (with Windows `taskkill /T /F` process-tree teardown), and **32 KB** stdout/result payload.
4. **Secret Scrubbing & Boundary Tracing:** Every script log line, return value, and error passes through `SecretScrubber` and emits a `codemode` span to the SQLite `traces` table.
