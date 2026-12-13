/* --------------------------------------------------------------------------
 * Decision artifact snippets
 *
 * A decision record stores one `artifactSnippet` string, capped at 64 000 characters
 * (`DecisionRecordSchema`). Some flows want to keep both an excerpt and a structured
 * payload in that single string, and slicing the concatenation corrupts whatever sits
 * at the cut: a JSON document truncated at an arbitrary offset no longer parses.
 *
 * So every part is clamped to its own budget first, the finished document is measured
 * as a whole, and a document that still cannot fit is refused by name instead of being
 * cut. Nothing is ever sliced at the top level.
 * ------------------------------------------------------------------------ */

/** Headroom below the 64 000 character schema cap of `DecisionRecordSchema.artifactSnippet`. */
export const DECISION_ARTIFACT_SNIPPET_BUDGET = 60_000;

/** Code is an excerpt by design; it is the elastic part of a choice-card snippet. */
const CODE_EXCERPT_MAX = 16_000;

/** A design token value is a colour, a radius or a font stack, never a document. */
const TOKEN_VALUE_MAX = 2_000;

const TOKEN_KEY_MAX = 200;

export type ChoiceCardArtifactSnippetResult =
  | { ok: true; snippet: string | null; clampedFields: number }
  | {
      ok: false;
      error: "choice_card_artifact_snippet_too_large";
      chars: number;
      budgetChars: number;
    };

/**
 * Builds the composite snippet of a ChoiceCard answer: the extracted code, then the
 * selected design tokens as indented JSON.
 *
 * The token JSON is never cut, because half a JSON document is worse than no excerpt.
 * When the two parts compete for space the code shrinks first, and when the tokens alone
 * exceed the budget the answer is refused so the card stays open.
 */
export function buildChoiceCardArtifactSnippet(opts: {
  extractedCode?: string | null;
  tokens?: Record<string, string> | null;
}): ChoiceCardArtifactSnippetResult {
  let clampedFields = 0;

  const tokens: Record<string, string> = {};
  for (const [rawKey, rawValue] of Object.entries(opts.tokens ?? {})) {
    const key = rawKey.trim().slice(0, TOKEN_KEY_MAX);
    if (key !== rawKey) clampedFields += 1;
    if (!key) continue;
    const rawText = typeof rawValue === "string" ? rawValue : String(rawValue ?? "");
    const trimmed = rawText.trim();
    const value = trimmed.slice(0, TOKEN_VALUE_MAX);
    if (value !== trimmed) clampedFields += 1;
    tokens[key] = value;
  }

  const tokenSnippet =
    Object.keys(tokens).length > 0 ? JSON.stringify(tokens, null, 2) : null;
  if (tokenSnippet && tokenSnippet.length > DECISION_ARTIFACT_SNIPPET_BUDGET) {
    return {
      ok: false,
      error: "choice_card_artifact_snippet_too_large",
      chars: tokenSnippet.length,
      budgetChars: DECISION_ARTIFACT_SNIPPET_BUDGET,
    };
  }

  const rawCode = (opts.extractedCode ?? "").trim();
  const codeAllowance = tokenSnippet
    ? DECISION_ARTIFACT_SNIPPET_BUDGET - tokenSnippet.length - 2
    : DECISION_ARTIFACT_SNIPPET_BUDGET;
  const codeLimit = Math.max(0, Math.min(CODE_EXCERPT_MAX, codeAllowance));
  const code = rawCode.slice(0, codeLimit);
  if (code !== rawCode) clampedFields += 1;

  const prefix = code && tokenSnippet ? `${code}\n\n` : code;
  const snippet = `${prefix}${tokenSnippet ?? ""}` || null;

  if (snippet && snippet.length > DECISION_ARTIFACT_SNIPPET_BUDGET) {
    // Defensive: the arithmetic above should make this unreachable.
    return {
      ok: false,
      error: "choice_card_artifact_snippet_too_large",
      chars: snippet.length,
      budgetChars: DECISION_ARTIFACT_SNIPPET_BUDGET,
    };
  }

  return { ok: true, snippet, clampedFields };
}
