---
name: formal-verify-bot-factory
description: Exhaustive state-space formal verification for Bot Factory v2.5 trust gates, merge authority, verifier anti-injection parsing, and CommandCore outbox/epoch fencing.
---

# Formal Verify Bot Factory v2.5

Use this skill whenever editing trust boundaries, merge authority policies, task status schemas, verifier verdict parsing, or CommandCore SQLite outbox/epoch transitions. Unlike sample unit tests, this verifier checks the **complete reachable state space** of each safety-critical transition system directly against the production TypeScript implementations.

## Run Command
```powershell
bun .vibe/skills/formal-verify-bot-factory/scripts/formal_verify_invariants.ts
```

Exits `0` with a JSON proof summary (exact state counts checked per model) when every invariant holds. Exits `1` with the shortest counterexample trace on any violation.

## Model-to-Code Map
| Model | Production Code Checked | State Space | Invariants |
|---|---|---|---|
| **M1: Merge Authority** | `apps/daemon/src/orchestration/mergeAuthority.ts` (`evaluateMergeAuthority`) | 576 states (complete Cartesian product of mode × flags × verdict × checks × findings × PM context) | `INV-M1`..`INV-M6` (fail-closed manual/PM/findings/verdict/checks) |
| **M2: Task Status Authority** | `packages/shared/src/index.ts` (`TaskStatusSchema`, `AgentWritableTaskStatusSchema`, `isAgentWritableTaskStatus`) | All schema options + adversarial strings | `INV-T1`..`INV-T2` (agents never self-write `verified` or `merged`) |
| **M3: Verifier Verdict & Fencing** | `apps/daemon/src/phase3/verifier.ts` (`parseVerifierVerdict`, `defangFenceMarkers`, `fenceUntrustedContent`) | All injection/fence/objective-check combinations | `INV-V1`..`INV-V3` (objective failure always fails; forged verdicts never pass; fence markers always defanged) |
| **M4: CommandCore Outbox & Epoch** | `apps/daemon/src/core/commandCore.ts` + `apps/daemon/src/db/database.ts` | Exhaustive BFS reachable graph + live SQLite `CommandCore` replay/reboot proof | `INV-C1`..`INV-C3` (at-most-once side effects, idempotent duplicate replay, strict epoch fencing) |

## Statecharts

### Merge Authority & Trust Gate
```mermaid
stateDiagram-v2
    [*] --> Queued
    Queued --> InProgress : AgentWritable
    InProgress --> Review : AgentWritable
    Review --> Blocked : AgentWritable
    Review --> Verified : IndependentVerifier(PASS)
    Verified --> Merged : evaluateMergeAuthority == true
    note right of Verified
      Agents CANNOT self-set Verified or Merged.
      PM mode fails closed unless pmApproved === true.
    end note
```

### CommandCore Outbox & Epoch Fencing
```mermaid
stateDiagram-v2
    [*] --> Uncommitted
    Uncommitted --> Pending : CommitNew(epoch=E)
    Pending --> Pending : ReplayDuplicate (receipt hit, no-op)
    Pending --> Running : DispatchWorker(workerEpoch=E)
    Running --> Pending : RestartDaemon(E -> E+1, recover)
    Running --> Done : CompleteSideEffect(workerEpoch == E)
    Running --> Running : StaleWorkerComplete(workerEpoch < E, fenced!)
```

## Counterexample Triage
When `formal_verify_invariants.ts` exits `1`:
1. Read the `counterexample` field in the JSON output (input tuple for M1-M3, or shortest BFS trace for M4).
2. Fix the violated guard in the mapped production file (never weaken the invariant unless the product security specification itself changed).
3. Re-run `bun .vibe/skills/formal-verify-bot-factory/scripts/formal_verify_invariants.ts` and confirm `0` violations.
