# Feature: Decision Ledger, Fidelity Gate & Conflict Resolution

## User-Visible Contract
1. Every architectural lock (from Choice Cards, Variant Locking, `/decisions`, or Conflict Resolution) writes to SQLite `DecisionLedger` (`DEC-NNN`) as the single source of truth and atomically mirrors to `.botfactory/decisions.json` + `Plan.md`.
2. Worker prompts automatically inject the locked Decisions block; Independent Verifiers enforce `decision_fidelity_check` fail-closed against locked decisions.
3. Resolving a `DecisionConflictCard` with `accept_proposal` updates the locked decision in SQLite and syncs `.botfactory/decisions.json` with a monotonic revision.

## Verification Checks
1. Run `bun test tests/p4_decision_ledger.test.ts tests/p5_decision_fidelity_conflicts.test.ts tests/v25_runtime_depth_gaps.test.ts`.
2. In Studio Bots -> Decisions tab, confirm locked `DEC-NNN` cards display category, status badge, rationale, and source reference.
