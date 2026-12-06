# Feature: CodeMode Sandbox, Independent Verifier & Merge Authority

## User-Visible Contract
1. `bf_code_execute` runs JavaScript/TypeScript snippets inside a worker-thread VM sandbox with wall-clock timeout, no `process`/`require`/`fs` escape, and scrubbed output.
2. Agents can never self-set `verified` or `merged` via `bf_task_update` (`AgentWritableTaskStatusSchema` rejects gate outcomes).
3. `evaluateMergeAuthority` fails closed across all four modes (`manual`, `single_bot`, `pm`, `review_team`), requiring explicit `task.pm_approve_merge` (`bf_approve_merge`) in `pm` mode and zero blocking findings in `review_team` mode.

## Verification Checks
1. Run `bun test tests/p13_codemode_tracing_teams.test.ts tests/p15_merge_authority_and_self_review.test.ts tests/phase3_verifier_isolation.test.ts tests/trust_gate_task_status.test.ts`.
2. Run formal invariant checker: `bun .vibe/skills/formal-verify-bot-factory/scripts/formal_verify_invariants.ts`.
