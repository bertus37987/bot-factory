---
name: formal-verify-bot-factory
description: Exhaustive state-space formal verification for Bot Factory v2.5 trust gates, merge authority, verifier anti-injection parsing, and CommandCore outbox/epoch fencing.
---

# Formal Verify Bot Factory v2.5

Use this skill whenever editing trust boundaries, merge authority policies, task status schemas, verifier verdict parsing, or CommandCore SQLite outbox/epoch transitions. Unlike sample unit tests, this verifier checks the **complete reachable state space** of each safety-critical transition system directly against the production TypeScript implementations, verifying both **safety** (invalid transitions fail closed) and **liveness** (valid transitions succeed).

## Run Command
```powershell
bun .vibe/skills/formal-verify-bot-factory/scripts/formal_verify_invariants.ts
```

Exits `0` with a JSON proof summary (exact state counts checked per model) when every invariant holds. Exits `1` with the shortest counterexample trace on any violation.

## Model-to-Code Map
| Model | Production Code Checked | State Space | Invariants |
|---|---|---|---|
| **M1: Merge Authority** | `apps/daemon/src/orchestration/mergeAuthority.ts` (`evaluateMergeAuthority`) | Complete Cartesian product of mode (including unknown mode) × flags × verdict × `crossFamily` × check shapes (`[]`, `[pass]`, `[pass, fail]`) × findings × PM context (omitted/denied/stale/fresh) + cross-project binding | `INV-M1`..`INV-M11` (fail-closed safety + exact liveness) |
| **M2: Task Status Authority** | `packages/shared/src/index.ts` (`TaskStatusSchema`, `AgentWritableTaskStatusSchema`, `isAgentWritableTaskStatus`) | All 7 enum statuses + 8 adversarial strings | `INV-T1`..`INV-T3` (agents never self-write `verified` or `merged`) |
| **M3: Verifier Trust Gate** | `apps/daemon/src/phase3/verifier.ts` (`parseVerifierVerdict`, `decideVerifierVerdict`, `defangFenceMarkers`, `fenceUntrustedContent`) | All forged/clean verdict shapes + bold `FINDING:` + 72-state `decideVerifierVerdict` Cartesian product + fence breakouts | `INV-V1`..`INV-V6` (objective failure always fails; non-cross-family escalates; forged verdicts never pass) |
| **M4: CommandCore Outbox & Epoch** | `apps/daemon/src/core/commandCore.ts` + `apps/daemon/src/db/database.ts` | Retirement BFS + live SQLite `CommandCore` outbox drain, null-result receipt replay, `recoverAfterRestart()` retirement, and `stale_epoch` fencing | `INV-C1`..`INV-C6` (at-most-once side effects, idempotent replay, prior-epoch retirement, strict epoch fencing) |

## Statecharts

### Task Status & Merge Authority Trust Gate
```mermaid
stateDiagram-v2
    [*] --> backlog
    backlog --> ready : AgentWritable
    ready --> claimed : AgentWritable
    claimed --> in_review : AgentWritable
    in_review --> blocked : AgentWritable
    in_review --> verified : IndependentVerifier(PASS, crossFamily=true)
    verified --> merged : evaluateMergeAuthority == true
    note right of verified
      Agents CANNOT self-set verified or merged.
      PM mode fails closed unless pmApproved === true and pmApprovedAt >= report.createdAt.
    end note
```

### CommandCore Outbox & Epoch Retirement
```mermaid
stateDiagram-v2
    [*] --> Uncommitted
    Uncommitted --> Pending : CommitNew(epoch=E)
    Pending --> Pending : ReplayDuplicate (receipt hit, no-op)
    Pending --> Running : Claim(epoch=E)
    Running --> Done : Settle(epoch=E)
    Pending --> Retired : RestartDaemon(E -> E+1, recoverAfterRestart)
    Running --> Retired : RestartDaemon(E -> E+1, recoverAfterRestart)
```

## Counterexample Triage
When `formal_verify_invariants.ts` exits `1`:
1. Read the `counterexample` field in the JSON output.
2. Fix the violated guard in the mapped production file (never weaken the invariant unless the product security specification itself changed).
3. Re-run `bun .vibe/skills/formal-verify-bot-factory/scripts/formal_verify_invariants.ts` and confirm `0` violations.
