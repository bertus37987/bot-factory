---
name: formal-verify-bot-factory-api
description: "Formally verify the highest-stakes Bot Factory daemon invariants before shipping a change to auth/origin gating, the event replay buffer, the variant proxy, merge authority, command idempotency, or the path/desktop/config guardrails. Exhaustively drives the real TypeScript modules and a live daemon rather than a hand model. Use for /formal-verify-bot-factory-api, \"verify the API security invariants\", \"did I break the merge authority\", \"model-check the auth gate\", or before merging anything under apps/daemon/src/rpc, browser, orchestration, core, desktop, phase3 or mcp."
---

# Formal verification — Bot Factory API invariants

This skill checks a promise the daemon makes to its operator, across **every** input in a stated
scope rather than the inputs someone remembered to test. It runs the shipping code, not a model of
it: each check imports the real module through Bun, and the HTTP checks boot the real
`startBotFactoryDaemon({ port: 0 })` and talk to it over loopback.

Six models (M1–M6) cover auth and origin gating, event replay, the variant proxy, merge authority,
command idempotency, and the path / desktop / config guardrails. A full run is about 1.2 seconds and
94,000 explored inputs, which is cheap enough to run on every change to those files.

## Run it

From the repository root:

```bash
# everything
bun run .vibe/skills/formal-verify-bot-factory-api/scripts/formal_verify_api.ts

# one model, machine-readable
bun run .vibe/skills/formal-verify-bot-factory-api/scripts/formal_verify_api.ts --model M4 --json

# has the verified code moved since the Sync Commit below?
bun run .vibe/skills/formal-verify-bot-factory-api/scripts/formal_verify_api.ts --check-sync
```

Exit codes: `0` every asserted invariant held · `1` at least one invariant violated (the
counterexample is printed in the code's own words) · `2` the harness itself could not run (wrong
working directory, a missing module, a daemon that would not boot) · `3` `--check-sync` found drift.

`--model` takes `M1` … `M6`. `--json` emits the full report including the sync status.
`--print-sync` prints the manifest to paste into `SYNC_BASELINE` (see *Keeping this in step*).

## Coverage Record

Sync Commit: **`5116dc2d57902471c609673ebcbf1c78471cf520`**
(`git rev-parse HEAD`, recorded after visiting the working tree below and confirming the models
describe it; the per-file SHA-256 baseline lives in `SYNC_BASELINE.coveredFiles` inside
`scripts/formal_verify_api.ts`.)

| Model | Production code (`file:line`) | Functions driven | Invariants |
|---|---|---|---|
| **M1** | [`apps/daemon/src/rpc/server.ts:243`](../../../apps/daemon/src/rpc/server.ts:243), [:234](../../../apps/daemon/src/rpc/server.ts:234), [:326](../../../apps/daemon/src/rpc/server.ts:326), [:259](../../../apps/daemon/src/rpc/server.ts:259), [:155](../../../apps/daemon/src/rpc/server.ts:155), [:163](../../../apps/daemon/src/rpc/server.ts:163), [:425](../../../apps/daemon/src/rpc/server.ts:425) | `isLoopbackRequest`, `isSameOrigin`, `isAuthenticated`, `applyResponseHeaders`, `extractAuthToken`, `signSessionCookie`, `handleHttpRequest` | `INV-M1-GATE`, `INV-M1-SNAPSHOT`, `INV-M1-COOKIE-SCOPE`, `INV-M1-PROBE`, `INV-M1-CORS`, `INV-M1-PREFLIGHT` |
| **M2** | [`apps/daemon/src/rpc/eventBuffer.ts:108`](../../../apps/daemon/src/rpc/eventBuffer.ts:108), [:195](../../../apps/daemon/src/rpc/eventBuffer.ts:195), [:225](../../../apps/daemon/src/rpc/eventBuffer.ts:225) | `TopicEventRingBuffer.record`, `.replay`, `.clear`, `.getCurrentSeq`, `.getRetainedCount`, `.getRetainedBytes` | `INV-M2-MONOTONIC`, `INV-M2-ORDER`, `INV-M2-COMPLETE`, `INV-M2-GAP`, `INV-M2-BOUNDS` |
| **M3** | [`apps/daemon/src/browser/variantRouter.ts:112`](../../../apps/daemon/src/browser/variantRouter.ts:112), [:157](../../../apps/daemon/src/browser/variantRouter.ts:157), [:79](../../../apps/daemon/src/browser/variantRouter.ts:79), [`apps/daemon/src/browser/autonomousBrowserBridge.ts:73`](../../../apps/daemon/src/browser/autonomousBrowserBridge.ts:73) | `VariantSlotRegistry.setSlot`, `.resolveProxyTarget`, `assertVariantSlot`, `validateLoopbackProbeUrl` | `INV-M3-SLOT`, `INV-M3-PROXY`, `INV-M3-SLOT-RANGE` |
| **M4** | [`apps/daemon/src/orchestration/mergeAuthority.ts:38`](../../../apps/daemon/src/orchestration/mergeAuthority.ts:38), [:50](../../../apps/daemon/src/orchestration/mergeAuthority.ts:50) | `evaluateMergeAuthority` (the `openConflictForTask` branch is line 50) | `INV-M4-SAFETY`, `INV-M4-MANUAL`, `INV-M4-CONFLICT`, `INV-M4-EMPTY-CHECKS`, `INV-M4-PM-TIMESTAMP`, `INV-M4-NONVACUOUS` |
| **M5** | [`apps/daemon/src/core/commandCore.ts:54`](../../../apps/daemon/src/core/commandCore.ts:54), [:58](../../../apps/daemon/src/core/commandCore.ts:58), [`apps/daemon/src/db/database.ts:1475`](../../../apps/daemon/src/db/database.ts:1475), [:1485](../../../apps/daemon/src/db/database.ts:1485), [`apps/daemon/src/orchestration/engine.ts:1030`](../../../apps/daemon/src/orchestration/engine.ts:1030), [:4261](../../../apps/daemon/src/orchestration/engine.ts:4261) | `CommandCore.commitCommand`, `StateDatabase.getCommandReceiptRecord`, `.saveCommandReceipt`, `OrchestrationEngine.executeCommand`, `.handleChoiceCardRespond` | `INV-M5-IDEMPOTENT`, `INV-M5-TYPE-GUARD`, `INV-M5-CHOICE-CARD`, `INV-M5-ENGINE-TYPE-GUARD`, `INV-M5-RECEIPT-UNIQUE` |
| **M6** | [`apps/daemon/src/runtimes/nativeHttpRuntime.ts:167`](../../../apps/daemon/src/runtimes/nativeHttpRuntime.ts:167), [`apps/daemon/src/desktop/agentDesktopAdapter.ts:525`](../../../apps/daemon/src/desktop/agentDesktopAdapter.ts:525), [:695](../../../apps/daemon/src/desktop/agentDesktopAdapter.ts:695), [:146](../../../apps/daemon/src/desktop/agentDesktopAdapter.ts:146), [`apps/daemon/src/phase3/selfMod.ts:109`](../../../apps/daemon/src/phase3/selfMod.ts:109), [:46](../../../apps/daemon/src/phase3/selfMod.ts:46), [`apps/daemon/src/mcp/codeModeSandbox.ts:70`](../../../apps/daemon/src/mcp/codeModeSandbox.ts:70), [:307](../../../apps/daemon/src/mcp/codeModeSandbox.ts:307) | `isPathStrictlyWithinRoot`, `AgentDesktopAdapter.assertConsent`, `.executeAction`, `.captureSnapshot`, `scrubJsonValue`, `validateOpenByosConfigPatch`, `FORBIDDEN_PROVIDER_ENV_KEYS`, `runCodeModeEval` | `INV-M6-PATH`, `INV-M6-PATH-REJECT`, `INV-M6-CONSENT`, `INV-M6-ENV`, `INV-M6-HUB`, `INV-M6-PROTO`, `INV-M6-PROTO-DESKTOP` |

The daemon itself is booted by [`apps/daemon/src/index.ts:229`](../../../apps/daemon/src/index.ts:229)
`startBotFactoryDaemon`. Line numbers are those of the sync commit above; they will drift, which is
what `--check-sync` is for.

## What is verified, in plain English

Every invariant is stated as a property and the harm a break causes. The same text is printed with
any violation, so a failure reads without knowing the tooling.

### M1 — Auth, Origin, Host and cross-origin cookie isolation

| Invariant | Property | Harm |
|---|---|---|
| `INV-M1-GATE` | A request whose `Host` is not loopback, or whose `Origin` is present and not a loopback `http://` origin, gets `403` before any route runs. | A page the operator merely visits could read the daemon's API, snapshot their projects and drive their bots. |
| `INV-M1-SNAPSHOT` | `GET /api/snapshot` answers `200` exactly when the request carries a valid bearer token, `x-bf-token`, or a valid session cookie on a same-origin request; otherwise `401`. | Unauthenticated or cross-origin callers could read the whole daemon snapshot. |
| `INV-M1-COOKIE-SCOPE` | The ambient `bf_session` cookie authenticates only when `Origin` is absent or names the daemon's own bound port. | Any page on another localhost port could ride the operator's session cookie and act as them. |
| `INV-M1-PROBE` | `/api/health` and `/api/auth/status` never fail closed: `200` for any loopback request, and they report the caller's authentication state truthfully. | A frontend could not tell whether it still needs to authenticate; health probes would report the daemon as down. |
| `INV-M1-CORS` | A loopback `Origin` is echoed as `access-control-allow-origin`; credentials are allowed only for the daemon's own origin; a foreign `Origin` is `403` with no CORS header at all. | A foreign page could read authenticated responses, or a legitimate dev frontend could not read its own replies. |
| `INV-M1-PREFLIGHT` | `OPTIONS` is answered `204` after the host/origin gate and before the `/api` auth gate. | Browser preflights would fail and the operator's own UI could never send a credentialed request. |

Exhaustive product: 8 origins × 2 hosts × 4 credentials × 4 routes = 256 live HTTP requests.
Origins: absent, the daemon's own origin, `localhost:<same port>`, `http://localhost:3000`,
`https://localhost:3000`, `https://evil.com`, `http://localhost.evil.com`, the literal `null`.
Credentials: bearer, `x-bf-token`, session cookie, none.

### M2 — Event replay buffer

| Invariant | Property | Harm |
|---|---|---|
| `INV-M2-MONOTONIC` | Every `record()` returns a seq strictly greater than every seq returned before it, including after `clear()` and when the caller passes a smaller `explicitSeq`. | A reconnecting client would see events out of order or miss them, and a cursor could resume past events it never received. |
| `INV-M2-ORDER` | Every event from `replay(topic, cursor)` has `seq > cursor` and events are strictly ascending. | A client would apply a delta twice, or onto the wrong baseline, and show stale state. |
| `INV-M2-COMPLETE` | When `replay` reports no gap, it returns **every** event ever recorded for that topic above the cursor. | A client trusting a gapless replay would permanently miss events and display a state the daemon never held. |
| `INV-M2-GAP` | When `replay` reports a gap it returns no events, the gap starts at exactly `cursor + 1`, and ends at or before `currentSeq`. | A client could apply a partial stream onto a wrong baseline instead of resyncing from a snapshot. |
| `INV-M2-BOUNDS` | A topic never retains more than `maxPerTopic` events, and never more bytes than `maxBytesPerTopic` unless one event alone exceeds it. | A few large snapshot payloads could grow daemon memory without bound until the process is killed. |

Exhaustive: every operation sequence up to length 3 over
`{record a small, record a big, record b small, record b big, record with explicitSeq, clear}`
(= 258 sequences) × 4 buffer configurations, with the **full cursor range `0 … currentSeq + 1`
swept after every operation**. Configurations: `(1, 1MB)`, `(2, 1MB)`, `(3, 1MB)`, `(3, 60 bytes)`.

### M3 — Variant proxy SSRF containment

| Invariant | Property | Harm |
|---|---|---|
| `INV-M3-SLOT` | `setSlot` either rejects the URL or stores an `http(s)` loopback URL with no userinfo. | A crafted variant base URL could turn the daemon into an SSRF pivot against the cloud metadata endpoint or the operator's intranet. |
| `INV-M3-PROXY` | `resolveProxyTarget` always returns a URL on the configured slot's own origin, with a loopback host, the configured port, and no userinfo. | A crafted sub-path could make the daemon fetch an attacker-chosen host with the daemon's network position. |
| `INV-M3-SLOT-RANGE` | Slots outside `1..4` are rejected; a fractional slot still lands on a real slot; an unconfigured slot refuses to proxy instead of falling back. | An out-of-range or unconfigured slot could proxy to an unintended target. |

Adversarial matrix: 18 base URLs (`169.254.169.254`, `[::ffff:169.254.169.254]`, `[::ffff:127.0.0.1]`,
`0.0.0.0`, `user@127.0.0.1`, `user:pass@localhost`, `localhost.evil.com`, `evil.com#127.0.0.1`,
`127.0.0.1.nip.io`, `file:`, `javascript:`, `gopher:`, CRLF injection, a 2100-byte URL, empty,
whitespace) × 7 loopback bases × 14 sub-paths (`/../../etc/passwd`, `/%2e%2e/…`, `/@evil.com/x`,
`//evil.com/x`, `/\evil.com/x`, tab-smuggled, absolute `http://evil.com/x`, with `?`, `#`, NUL)
× 3 search strings. Net effect: the proxy can walk **paths** inside the configured loopback origin,
but never leaves that origin.

### M4 — Merge authority

| Invariant | Property | Harm |
|---|---|---|
| `INV-M4-SAFETY` | `evaluateMergeAuthority` authorizes **iff** the mode is an auto mode, auto-merge is on, no decision conflict is open, the report matches project and task, the verdict is `pass`, verification was cross-family, at least one check ran, every check passed when the policy requires clean checks, `pm` mode has a fresh approval timestamp, and `review_team` mode has zero findings. | An unverified, conflicted or self-reviewed change would merge into the operator's repository without a human or an independent verifier agreeing. |
| `INV-M4-MANUAL` | In `manual` mode it never authorizes. | A project that asked to merge only by hand would be merged by the daemon. |
| `INV-M4-CONFLICT` | While a decision conflict is open for the task it denies with `open_decision_conflict`. | Code would merge while the decision ledger is still in flux, baking an unresolved decision into the repository. |
| `INV-M4-EMPTY-CHECKS` | A `pass` with zero executed checks is denied under every policy. | A verifier that ran nothing would read as a clean bill of health and auto-merge broken code. |
| `INV-M4-PM-TIMESTAMP` | In `pm` mode a missing timestamp is denied, and an approval older than the report is denied as stale. | A stale or unattributed pm approval could authorize a merge of code the pm never saw. |
| `INV-M4-NONVACUOUS` | At least one input authorizes a merge in each of `single_bot`, `pm` and `review_team`, and `manual` authorizes none. | A merge authority that denies everything would pass every safety check while silently disabling autonomous delivery. |

Exhaustive: `mode` (5, including an invalid one) × `autoMergeOnPass` (2) × `requireCleanChecks` (2) ×
`verdict` (3) × `crossFamily` (2) × `checks` (empty / passing / failing) × `findings` (0 / 1) ×
`pmApproved` (2) × `pmApprovedAt` (absent / null / stale / fresh) × project match (2) ×
task match (3) × `openConflictForTask` (2) = **69,120 cases**.

`INV-M4-SAFETY` compares against an oracle written from the documented mode semantics, not from the
implementation's branch order, so it is a genuine bidirectional equivalence and it subsumes every
individual deny clause. The per-clause invariants exist so a failure localizes to one guard.
`INV-M4-NONVACUOUS` is what stops the whole model from being satisfied by a function that always
denies.

### M5 — Command idempotency and ChoiceCard single answer

| Invariant | Property | Harm |
|---|---|---|
| `INV-M5-IDEMPOTENT` | Replaying the same `(commandId, commandType)` returns the identical result with no second event, no second outbox effect and no second projection. | A retried request after a dropped response would duplicate a project, a branch or a bot. |
| `INV-M5-TYPE-GUARD` | Reusing a `commandId` with a different `commandType` throws `command_id_type_mismatch` rather than returning the other command's cached result. | A caller bug would silently return the wrong command's result and the intended command would never run. |
| `INV-M5-CHOICE-CARD` | Answering an already-answered ChoiceCard fails closed with `choice_card_already_answered`; replaying the original answer's `commandId` returns the cached receipt. | A second answer would overwrite the recorded decision while code was already built against the first. |
| `INV-M5-ENGINE-TYPE-GUARD` | `OrchestrationEngine.executeCommand` applies the same guard before any pre-commit I/O. | The engine entry point would bypass the guard that HTTP and RPC rely on. |
| `INV-M5-RECEIPT-UNIQUE` | The `command_receipts` table physically refuses a second row for one `command_id`. | Two concurrent writers could each store a receipt and disagree about what a command did. |

Driven against a live in-memory SQLite `StateDatabase` plus a live daemon for the ChoiceCard path.

### M6 — Path containment, desktop consent, config-patch RCE, prototype hazards

| Invariant | Property | Harm |
|---|---|---|
| `INV-M6-PATH` | Whenever `isPathStrictlyWithinRoot` reports containment, the returned absolute target really is inside the root. | A crafted repo-relative path could read or overwrite files outside the worktree. |
| `INV-M6-PATH-REJECT` | `..` segments, UNC, `\\?\`, drive-absolute, `//server`, and any NUL-bearing candidate are always refused. | A path with an embedded NUL or a UNC prefix could escape the worktree on one platform while looking contained. |
| `INV-M6-CONSENT` | `AgentDesktopAdapter` starts with consent off, refuses every action with `desktop_computer_use_consent_required`, and never invokes the command runner in that state (proved with a counting spy). | The daemon could click, type and read the operator's screen without permission. |
| `INV-M6-ENV` | `validateOpenByosConfigPatch` rejects `NODE_OPTIONS`, `PATH`, `LD_PRELOAD`, `LD_LIBRARY_PATH`, `DYLD_INSERT_LIBRARIES` and `PYTHONPATH` in any provider `env`, in any letter case. | A config patch would become remote code execution inside every agent subprocess. |
| `INV-M6-HUB` | It rejects any `hub.host` other than `127.0.0.1` and refuses to weaken the three permanent guardrails. | The daemon would listen on a routable interface, exposing the whole API to the network. |
| `INV-M6-PROTO` | Code-mode result scrubbing strips `__proto__`, `constructor` and `prototype` at every depth and never pollutes `Object.prototype`. | A tool result could poison the daemon's object graph process-wide. |
| `INV-M6-PROTO-DESKTOP` | Desktop result scrubbing strips `__proto__`, `constructor`, and `prototype` at every depth and never pollutes `Object.prototype`. | A crafted accessibility or action payload could poison the daemon's object graph. |

## Tool choice and scope

**Chosen tool: bounded exhaustive state-space exploration plus adversarial input matrices, executed
in-process against the real modules under Bun.**

Why not an abstract hand model, and why not TLA+:

- Every one of these properties is about **the code's own behaviour on an input**, not about the
  order in which independent actors interleave. The interesting questions are "does this exact guard
  fire for this exact header combination" and "does this exact cursor produce a gap". A hand model
  would restate each guard in a second language and could be wrong in the same direction as the bug.
  Importing the module removes that failure mode entirely: what the check drives **is** what ships.
- The input spaces are genuinely small and finite. M4 is 69,120 cases, M1 is 256 live requests, M2
  is 258 operation sequences times a full cursor sweep. Exhaustive enumeration is stronger than
  random sampling and cheaper than modelling.
- Bun runs the repo's TypeScript directly with no build step, so the check costs one command and
  about 1.2 seconds. A TLA+ toolchain would add an install, a translation layer that can drift, and
  a model that has to be kept in step with the code it is supposed to describe.
- The one place the code *is* a state machine with a reordering hazard — `TopicEventRingBuffer` — is
  explicit and timer-free by design (see the header comment in `eventBuffer.ts`), so its full
  op-sequence space fits in a bounded exhaustive walk. No concurrency primitive is left to interleave.

Identical-step discipline: nothing in the models merges two production steps into one. `record()`,
`replay()` and `clear()` are called separately; each HTTP route is a separate request; each
`commitCommand` is a separate call.

**Bounds actually checked.** M1: 8×2×4×4 requests. M2: 4 buffer configurations × 258 op sequences ×
full cursor range after every op. M3: 18 base URLs, 7 loopback bases × 14 sub-paths × 3 searches, 9
slot numbers. M4: 69,120 policy/report/context combinations. M5: single-db and single-daemon
sequences, not a randomized crash harness. M6: 12 traversal payloads, 4 desktop action shapes,
11 forbidden env keys × every configured provider, 4 hub hosts, 3 guardrails, one nesting depth of
hazard payload.

**Out of scope — a pass here does not cover these:**

- Network reachability of any external provider, LLM reliability, retry storms, or TLS. All runs set
  `BOT_FACTORY_OFFLINE_MOCK=1`.
- Genuine OS-level concurrency: real thread preemption, filesystem races, SQLite lock contention
  under load, kernel scheduler behaviour, and power loss mid-write. M5 proves idempotency of
  *sequential* replay and the uniqueness constraint; it does not prove that two processes racing on
  the same database file both observe the receipt first.
- WebSocket framing, backpressure and `maxPayloadLength`; the HTTP models do not exercise `/ws`.
- Path containment against NTFS alternate data streams (`sub/ok.txt:stream`) and Windows reserved
  device names (`COM1`) — both are reported as contained and are lexically inside the root, which is
  correct for what the function promises. Deciding whether they should be refused belongs to the
  caller.
- Path *prefix* escape within a loopback origin by the variant proxy (`/../../etc/passwd` reaches
  `/etc/passwd` on that same origin). Host containment is verified; path-level structure is the
  upstream dev server's responsibility.
- The `agent-desktop` binary itself, accessibility backends, and Tauri shell behaviour. M6 proves the
  daemon's consent gate, not the tool's own safety.
- Anything under `apps/web`, `apps/gallery` or the UI: untouched by all six models.

## Known findings

These are **reported** by the run, with a counterexample, but deliberately **not** asserted — an
invariant that is red on a clean tree cannot be used as a falsification baseline, and the fix is a
product decision rather than a verification one. They appear in the run output, in `--json`, and here.

- **None open.** Earlier finding **F-M6-1** (`agentDesktopAdapter.ts:146 scrubJsonValue` keeping `constructor`/`prototype` as own keys) was closed by adding `PROTOTYPE_HAZARD_KEYS` filtering to `agentDesktopAdapter.ts` and promoting `INV-M6-PROTO-DESKTOP` to assert all three keys are stripped at every depth.

## Proving the checks can fail

`scripts/scratch_mutation_api.ts` proves that each model actually rejects a broken guard. For each
model it runs the verification on a clean tree, breaks one real production guard in place with an
explicit string edit, requires exit `1` with the specific expected invariant, restores the exact
original bytes inside `finally`, and requires exit `0` again.

```bash
# plan only — verifies each edit anchor is present and unique, touches nothing
bun run .vibe/skills/formal-verify-bot-factory-api/scripts/scratch_mutation_api.ts

# the real proof; writes to six production files for a few seconds each
bun run .vibe/skills/formal-verify-bot-factory-api/scripts/scratch_mutation_api.ts --apply-check \
  --out /tmp/falsification.json
```

| Model | Guard broken | Invariant that must fire |
|---|---|---|
| M1 | `isLoopbackRequest` stops rejecting a foreign `Origin` | `INV-M1-GATE` |
| M2 | `replay` stops reporting a gap after eviction | `INV-M2-COMPLETE` |
| M3 | `setSlot` stops validating the base URL | `INV-M3-SLOT` |
| M4 | the `openConflictForTask` fail-closed branch stops firing | `INV-M4-CONFLICT` |
| M5 | the pre-commit `commandType` guard stops firing | `INV-M5-TYPE-GUARD` |
| M6 | `assertConsent` stops enforcing the consent gate | `INV-M6-CONSENT` |

Never run `--apply-check` while another agent is editing those files, and never during a commit — it
writes to the files under test. DELETE the report file when you are done; it is evidence for one
run, not a checked-in artifact.

## A cold agent's checklist

1. **Decide whether your change is covered.** If you touched any file in the Coverage Record table
   (or `apps/daemon/src/orchestration/engine.ts` around the merge and ChoiceCard handlers), run the
   verification. If you touched nothing in that list, you do not need it.
2. **Check for drift first.**
   `bun run .vibe/skills/formal-verify-bot-factory-api/scripts/formal_verify_api.ts --check-sync`
   - exit `0` → the code matches what was verified; go to step 3.
   - exit `3` → the covered code moved. Go to step 3 anyway, then re-confirm the coverage record
     still describes it (step 6).
3. **Run it.** Add `--model M4` style filters for speed while iterating; run all six before handing
   off.
4. **Read a failure.** Each violation prints `property`, `harm`, `input`, `expected`, `actual`. Ask
   which of these it is:
   - **A real bug.** The guard the property names is genuinely absent or wrong at
     `file:line`. Fix the production code. Do not touch the model.
   - **A modeling error.** The property was written against an intention the code never had (for
     example it asserts a header is absent when the code legitimately never sets headers for that
     case). Fix the model and say so in the commit message.
   - **An intended change.** The product decided differently. Update the oracle *and* the plain
     English property together, then move the Sync Commit forward.

   The rule: never soften a property just to get green. A red model on a clean tree is a finding —
   report it in the "Known findings" section above and keep the run honest, exactly as F-M6-1 does.
5. **Prove the change is still caught.** Run the mutation runner for the models you touched
   (`--apply-check --model Mk`) when no one else is editing those files.
6. **Move the Sync Commit forward, only after confirming the record is still true.**
   - Re-read the Coverage Record rows for the code you changed and fix any `file:line` that moved.
   - Run `--print-sync` and paste its `commit` and `coveredFiles` into `SYNC_BASELINE` in
     `scripts/formal_verify_api.ts`.
   - Update the Sync Commit line in this file.
   - Re-run `--check-sync` and confirm exit `0`.
   Do this in the same commit as the code change, so the next agent sees a green sync and no drift.
7. **After a change you did not recheck**, or after a merge from another branch, use
   `/maintain-formal-verification-skill` to bring the verification back in line: it finds the commits
   that touched verified code, decides whether each difference is drift in the verification or a bug
   in the code, and reports which.

## Files

- `scripts/formal_verify_api.ts` — the six models, the invariant registry, the sync baseline.
- `scripts/scratch_mutation_api.ts` — the falsification runner described above.

Both resolve the repository root from their own location (`.vibe/skills/formal-verify-bot-factory-api/scripts`
is four levels down), so run them from the repository root with `bun run` and they work from any
checkout.
