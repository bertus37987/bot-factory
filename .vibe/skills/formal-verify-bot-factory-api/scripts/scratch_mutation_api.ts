#!/usr/bin/env bun
/**
 * scratch_mutation_api.ts — proves every formal_verify_api.ts invariant can actually fail.
 *
 * A check you have never seen fail proves nothing. This runner, for each model M1..M6:
 *
 *   1. runs formal_verify_api.ts --model Mk and requires exit 0 (a clean baseline),
 *   2. breaks exactly one real production guard in place by an explicit string edit,
 *   3. re-runs --model Mk and requires exit 1 with the specific expected invariant reported,
 *   4. restores the file's original bytes inside `finally`, whatever happened,
 *   5. re-runs --model Mk and requires exit 0 again.
 *
 * Without `--apply-check` it only proves the edit anchors are present and unique, prints the
 * plan, and touches nothing.
 *
 * Usage (run from the repository root):
 *   bun run .vibe/skills/formal-verify-bot-factory-api/scripts/scratch_mutation_api.ts
 *   bun run .vibe/skills/formal-verify-bot-factory-api/scripts/scratch_mutation_api.ts --apply-check
 *   bun run .vibe/skills/formal-verify-bot-factory-api/scripts/scratch_mutation_api.ts --apply-check --out /tmp/falsification.json
 *   bun run .vibe/skills/formal-verify-bot-factory-api/scripts/scratch_mutation_api.ts --apply-check --model M4
 *
 * WARNING: --apply-check writes to the files under test for a few seconds each. Do not run it
 * while another agent is editing those files, and never in the middle of a commit.
 *
 * Exit codes: 0 = every mutation was falsified correctly. 1 = at least one mutation did not
 * behave as required. 2 = the harness could not run.
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "../../../..");
const VERIFY_SCRIPT = join(import.meta.dir, "formal_verify_api.ts");

interface Mutation {
  model: string;
  file: string;
  /** One real production guard. Must occur exactly once in `file`. */
  find: string;
  replace: string;
  /** The invariant formal_verify_api.ts must report once the guard is broken. */
  expectedInvariant: string;
  description: string;
}

const MUTATIONS: Mutation[] = [
  {
    model: "M1",
    file: "apps/daemon/src/rpc/server.ts",
    find: "  return !origin || LOOPBACK_ORIGIN_RE.test(origin);",
    replace: "  return true;",
    expectedInvariant: "INV-M1-GATE",
    description:
      "isLoopbackRequest stops rejecting a foreign Origin, so https://evil.com reaches the API with a valid bearer token.",
  },
  {
    model: "M2",
    file: "apps/daemon/src/rpc/eventBuffer.ts",
    find:
      "      if (!nothingEvicted) {\n" +
      "        return { events: [], gap: { fromSeq: cursor + 1, toSeq: oldest.seq - 1 }, currentSeq };\n" +
      "      }",
    replace:
      "      if (!nothingEvicted && (false as boolean)) {\n" +
      "        return { events: [], gap: { fromSeq: cursor + 1, toSeq: oldest.seq - 1 }, currentSeq };\n" +
      "      }",
    expectedInvariant: "INV-M2-COMPLETE",
    description:
      "replay stops reporting a gap after eviction, so a reconnecting client is handed a partial list and told it is complete.",
  },
  {
    model: "M3",
    file: "apps/daemon/src/browser/variantRouter.ts",
    find: "      verified = validateLoopbackProbeUrl(baseUrl);",
    replace: "      verified = new URL(baseUrl).toString();",
    expectedInvariant: "INV-M3-SLOT",
    description: "VariantSlotRegistry.setSlot stops validating the base URL, so a slot can point at 169.254.169.254.",
  },
  {
    model: "M4",
    file: "apps/daemon/src/orchestration/mergeAuthority.ts",
    find:
      '  if (context?.openConflictForTask === true) {\n' +
      '    return { authorized: false, reason: "open_decision_conflict" };\n' +
      "  }",
    replace:
      "  if (context?.openConflictForTask === true && (false as boolean)) {\n" +
      '    return { authorized: false, reason: "open_decision_conflict" };\n' +
      "  }",
    expectedInvariant: "INV-M4-CONFLICT",
    description: "The open-conflict fail-closed branch stops firing, so a conflicted task can auto-merge.",
  },
  {
    model: "M5",
    file: "apps/daemon/src/core/commandCore.ts",
    find:
      "      if (pre.commandType !== commandType) {\n" +
      "        throw new Error(`command_id_type_mismatch:${commandId}:${pre.commandType}!=${commandType}`);\n" +
      "      }\n" +
      "      return pre.result as TResult;",
    replace:
      "      if (pre.commandType !== commandType && (false as boolean)) {\n" +
      "        throw new Error(`command_id_type_mismatch:${commandId}:${pre.commandType}!=${commandType}`);\n" +
      "      }\n" +
      "      return pre.result as TResult;",
    expectedInvariant: "INV-M5-TYPE-GUARD",
    description:
      "The pre-commit commandType guard stops firing, so reusing a commandId returns another command's receipt instead of throwing.",
  },
  {
    model: "M6",
    file: "apps/daemon/src/desktop/agentDesktopAdapter.ts",
    find: "  private assertConsent(): void {\n    if (!this.consent.enabled) {",
    replace: "  private assertConsent(): void {\n    if (false as boolean) {",
    expectedInvariant: "INV-M6-CONSENT",
    description: "assertConsent stops enforcing the consent gate, so the desktop adapter drives the OS with consent off.",
  },
];

interface VerifyRun {
  exitCode: number;
  violations: string[];
  harnessError: boolean;
}

interface MutationResult {
  model: string;
  file: string;
  expectedInvariant: string;
  description: string;
  status: "falsified" | "not_falsified" | "missing_anchor" | "ambiguous_anchor" | "baseline_not_clean" | "restore_failed" | "harness_error";
  detail: string;
  baselineExit: number | null;
  mutatedExit: number | null;
  restoredExit: number | null;
  observedInvariants: string[];
}

/** Files currently under test, so a crash can still put them back. */
const inFlight = new Map<string, string>();

function restoreAll(): void {
  for (const [path, original] of inFlight) {
    try {
      writeFileSync(path, original, "utf8");
    } catch {
      /* nothing more we can do while unwinding */
    }
  }
  inFlight.clear();
}

process.on("exit", restoreAll);
for (const signal of ["SIGINT", "SIGTERM", "SIGBREAK"] as const) {
  process.on(signal as never, () => {
    restoreAll();
    process.exit(130);
  });
}

function runVerify(model: string): VerifyRun {
  const proc = Bun.spawnSync([process.execPath, "run", VERIFY_SCRIPT, "--model", model, "--json"], {
    cwd: REPO_ROOT,
    stdout: "pipe",
    stderr: "pipe",
  });
  const stdout = proc.stdout.toString();
  const exitCode = proc.exitCode ?? -1;
  let violations: string[] = [];
  let harnessError = false;
  try {
    const parsed = JSON.parse(stdout) as { models?: Array<{ violations?: Array<{ invariant: string }>; harnessError?: string }> };
    const modelReport = parsed.models?.[0];
    violations = (modelReport?.violations ?? []).map((v) => v.invariant);
    harnessError = Boolean(modelReport?.harnessError);
  } catch {
    // A json parse failure means the harness itself broke; report it instead of guessing.
    harnessError = true;
  }
  return { exitCode, violations, harnessError };
}

function countOccurrences(haystack: string, needle: string): number {
  if (!needle) return 0;
  let count = 0;
  let from = 0;
  for (;;) {
    const at = haystack.indexOf(needle, from);
    if (at < 0) return count;
    count += 1;
    from = at + needle.length;
  }
}

function falsify(mutation: Mutation, apply: boolean): MutationResult {
  const path = join(REPO_ROOT, mutation.file);
  const base: MutationResult = {
    model: mutation.model,
    file: mutation.file,
    expectedInvariant: mutation.expectedInvariant,
    description: mutation.description,
    status: "harness_error",
    detail: "",
    baselineExit: null,
    mutatedExit: null,
    restoredExit: null,
    observedInvariants: [],
  };

  if (!existsSync(path)) {
    return { ...base, status: "missing_anchor", detail: `${mutation.file} does not exist` };
  }

  const original = readFileSync(path, "utf8");
  // The repository mixes CRLF and LF files, so the anchors above are written with plain newlines
  // and adapted to whatever this file actually uses.
  const eol = original.includes("\r\n") ? "\r\n" : "\n";
  const find = mutation.find.replace(/\r?\n/g, eol);
  const replace = mutation.replace.replace(/\r?\n/g, eol);

  const occurrences = countOccurrences(original, find);
  if (occurrences === 0) {
    return {
      ...base,
      status: "missing_anchor",
      detail: `the edit anchor is not present in ${mutation.file}; the guard was renamed or rewritten, so this mutation must be updated`,
    };
  }
  if (occurrences > 1) {
    return {
      ...base,
      status: "ambiguous_anchor",
      detail: `the edit anchor occurs ${occurrences} times in ${mutation.file}; it must be unique to mutate one guard`,
    };
  }

  if (!apply) {
    return { ...base, status: "not_falsified", detail: "dry run: anchor is present and unique; pass --apply-check to run the falsification" };
  }

  // 1. Baseline must be clean, otherwise a mutation "failing" would prove nothing.
  const baseline = runVerify(mutation.model);
  base.baselineExit = baseline.exitCode;
  if (baseline.harnessError) {
    return { ...base, status: "harness_error", detail: `the baseline run of ${mutation.model} reported a harness error` };
  }
  if (baseline.exitCode !== 0 || baseline.violations.length > 0) {
    return {
      ...base,
      status: "baseline_not_clean",
      detail: `the baseline run of ${mutation.model} exited ${baseline.exitCode} with ${JSON.stringify(baseline.violations)}; fix the finding before falsifying`,
    };
  }

  // 2. Break the guard, 3. require the specific invariant to fire, 4. restore, 5. require green.
  let mutated: VerifyRun;
  let restored: VerifyRun;
  try {
    inFlight.set(path, original);
    writeFileSync(path, original.replace(find, replace), "utf8");
    mutated = runVerify(mutation.model);
    base.mutatedExit = mutated.exitCode;
    base.observedInvariants = mutated.violations;
  } finally {
    writeFileSync(path, original, "utf8");
    inFlight.delete(path);
  }

  const restoredBytes = readFileSync(path, "utf8");
  if (restoredBytes !== original) {
    return { ...base, status: "restore_failed", detail: `${mutation.file} was not restored byte for byte` };
  }

  restored = runVerify(mutation.model);
  base.restoredExit = restored.exitCode;

  if (mutated.harnessError) {
    return {
      ...base,
      status: "harness_error",
      detail: `the mutated run of ${mutation.model} crashed instead of reporting ${mutation.expectedInvariant}`,
    };
  }
  if (mutated.exitCode !== 1) {
    return {
      ...base,
      status: "not_falsified",
      detail: `the mutated run exited ${mutated.exitCode}, expected 1; reported ${JSON.stringify(mutated.violations)}`,
    };
  }
  if (!mutated.violations.includes(mutation.expectedInvariant)) {
    return {
      ...base,
      status: "not_falsified",
      detail: `the mutated run did not report ${mutation.expectedInvariant}; reported ${JSON.stringify(mutated.violations)}`,
    };
  }
  if (restored.exitCode !== 0) {
    return {
      ...base,
      status: "not_falsified",
      detail: `after restoring the file, ${mutation.model} exited ${restored.exitCode} with ${JSON.stringify(restored.violations)}`,
    };
  }

  return {
    ...base,
    status: "falsified",
    detail: `breaking "${mutation.description}" produced ${mutation.expectedInvariant}, restore returned the model to green`,
  };
}

function main(): number {
  const argv = process.argv.slice(2);
  const apply = argv.includes("--apply-check");
  const modelIndex = argv.indexOf("--model");
  const modelFilter = modelIndex >= 0 ? argv[modelIndex + 1] : undefined;
  const outIndex = argv.indexOf("--out");
  const outPath = outIndex >= 0 ? argv[outIndex + 1] : undefined;

  const selected = modelFilter ? MUTATIONS.filter((m) => m.model === modelFilter) : MUTATIONS;
  if (selected.length === 0) {
    process.stderr.write(`unknown --model ${String(modelFilter)}; expected one of ${MUTATIONS.map((m) => m.model).join(", ")}\n`);
    return 2;
  }

  process.stdout.write(
    apply
      ? `FALSIFICATION MODE: ${selected.length} production guard(s) will be broken and restored in place.\n\n`
      : `DRY RUN: no files will be modified. Pass --apply-check to actually break the guards.\n\n`,
  );

  const results: MutationResult[] = [];
  for (const mutation of selected) {
    const result = falsify(mutation, apply);
    results.push(result);
    const mark = result.status === "falsified" ? "PASS" : apply ? "FAIL" : "plan";
    process.stdout.write(`[${mark}] ${result.model} -> ${result.expectedInvariant}\n        ${result.detail}\n`);
  }

  const falsified = results.filter((r) => r.status === "falsified").length;
  const planned = results.filter((r) => r.detail.startsWith("dry run")).length;
  const failed = results.length - falsified - planned;

  const report = {
    generatedAt: new Date().toISOString(),
    repoCommit: (() => {
      try {
        const proc = Bun.spawnSync(["git", "rev-parse", "HEAD"], { cwd: REPO_ROOT });
        return proc.exitCode === 0 ? proc.stdout.toString().trim() : null;
      } catch {
        return null;
      }
    })(),
    applied: apply,
    ok: apply ? failed === 0 : planned === results.length,
    summary: { total: results.length, falsified, planned, failed },
    mutations: results,
  };

  if (outPath) {
    writeFileSync(outPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    process.stdout.write(`\nreport written to ${outPath}\n`);
  }

  process.stdout.write(
    `\nsummary: ${results.length} mutation(s), ${falsified} falsified, ${planned} planned, ${failed} failed\n`,
  );

  if (!apply) return planned === results.length ? 0 : 1;
  return failed === 0 ? 0 : 1;
}

process.exit(main());
