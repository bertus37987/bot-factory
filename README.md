# Bot-Factory Backend & Orchestration Engine

> **Local-First Multi-Agent Orchestration Control Plane (Headless Daemon & Shared Contracts)**
> Bun · TypeScript · SQLite (WAL + FTS5 + Embeddings) · Open BYOS (Native HTTP SSE + ACP stdio + Claude/Codex CLI Stream + 14-Tool MCP Bridge)

**Bot-Factory** is a headless local-first orchestration daemon and engine for delegating, steering, verifying, and merging work across autonomous AI coding teams on your own machine. This repository contains **only the backend, orchestration engine, shared contracts/API client, and automated backend test suite** — no frontend or UI layer.

See [`docs/API_REFERENCE.md`](./docs/API_REFERENCE.md) for the full HTTP JSON-RPC, OpenAPI, and WebSocket protocol catalog.

---

## Repository Layout

- `apps/daemon/` — Headless HTTP/WebSocket daemon, orchestration engine, SQLite WAL/FTS5 state store, 3-layer memory engine, Git worktree manager, ACP/CLI/HTTP runtimes, MCP bridge, independent verifier, self-mod sandbox, decision ledger, and diagnostics CLI (`doctor`, `devIsolated`).
- `packages/shared/` — Shared Zod schemas, wire contracts, `MachineProfile` contract, and typed `BotFactoryApiClient`.
- `tests/` — End-to-end, security, runtime, ledger, memory, and API integration tests.
- `docs/API_REFERENCE.md` — Complete HTTP/WS API reference.
- `config.example.json` & `secrets.env.example` — Example runtime configuration and secret declarations.

---

## Runtime Data Root (`BOT_FACTORY_ROOT`)

Mutable runtime state is strictly separated from this source repository (default `~/bot-factory`, or override with `BOT_FACTORY_ROOT`):

- `system/state.db` (+ `-wal`, `-shm`, `.writer.lock`) — Single-writer SQLite state plane
- `system/config.json` — Provider, routing, memory, and guardrail configuration
- `system/secrets.env` — Local API keys (never echoed back over HTTP/WS)
- `system/.daemon-token` — Per-hub localhost bearer secret
- `memory/` & `projects/<slug>/` — Curated L1 Markdown memory, plans, artifacts, worktrees, and handoffs

---

## Core Architecture

1. **Main Managing Agent & 3-Layer Memory (`LocalSuperHermesMemory`):** L1 curated Markdown, L2 temporal fact graph + batch dreaming, L3 hybrid vector + FTS5 retrieval with auto-compaction.
2. **Team Leads, Parallel Peer Bots & Depth-1 Subagents:** Isolated Git worktrees (`bf/<shortId>`), hidden workspace checkpoints with rollback, and a 14-tool MCP bridge.
3. **Autonomous DAG Loop & `IndependentVerifier`:** Acyclic task graphs, cross-family ephemeral verification sessions running real verification checks, fail-closed `VERDICT` parsing, self-mod staging/promotion, and approved `task.merge`.
4. **Open BYOS Runtimes & Boundary Tracing:** Native HTTP SSE, ACP stdio subprocesses, and Claude/Codex CLI stream runtimes with boundary trace spans, quota telemetry, and secret scrubbing.
5. **Typed Control Plane:** Authenticated loopback HTTP API (`/api/*`), live OpenAPI schema (`/api/openapi.json`), and WebSocket event replay (`/ws`).

---

## Quick Start

```bash
# Install dependencies
bun install

# Inspect runtime environment & config (read-only)
bun run doctor

# Start headless daemon against an isolated local runtime (.dev-runtime/)
bun run dev:daemon:isolated

# Start headless daemon against BOT_FACTORY_ROOT (default ~/bot-factory)
bun run start
```

## Verification

```bash
bun run typecheck   # TypeScript strict check
bun run lint        # Biome lint across packages, apps, tests
bun test tests      # Backend integration, runtime & security test suite
bun run check       # All of the above
```
