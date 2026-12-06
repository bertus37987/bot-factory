/* --------------------------------------------------------------------------
 * Phase P11 — Smart Interactive Token Lexer
 *
 * Pure TypeScript lexer recognizing clickable tokens in composer input and
 * chat history:
 *   - `/command` (slash commands: /idea, /sprint, /diff, /preview, /plan, /verify, /spawn-bot)
 *   - `@handle`  (mentioned bots / roles)
 *   - `$skill`   (active skills)
 *   - `DEC-NNN`  (locked decision IDs)
 * ------------------------------------------------------------------------ */

export type SmartTokenKind = "command" | "mention" | "skill" | "decision";

export interface SmartToken {
  kind: SmartTokenKind;
  raw: string;
  value: string;
  start: number;
  end: number;
}

const KNOWN_SLASH_COMMANDS = new Set([
  "/idea",
  "/sprint",
  "/diff",
  "/preview",
  "/plan",
  "/verify",
  "/spawn-bot",
]);

const TOKEN_RE =
  /(^|[\s([{"'])(\/[a-z][a-z0-9-]{1,24}|@[a-zA-Z][a-zA-Z0-9._-]{1,31}|\$[a-z][a-z0-9_-]{1,31}|DEC-\d{3,6})(?=$|[\s.,;:!?)\]}"'])/g;

export function extractSmartTokens(text: string): SmartToken[] {
  if (!text) return [];
  const results: SmartToken[] = [];
  const seen = new Set<string>();
  TOKEN_RE.lastIndex = 0;

  let match: RegExpExecArray | null = TOKEN_RE.exec(text);
  while (match !== null) {
    const prefix = match[1] ?? "";
    const raw = match[2] ?? "";
    const start = match.index + prefix.length;
    const end = start + raw.length;

    let kind: SmartTokenKind | null = null;
    let value = raw;

    if (raw.startsWith("/")) {
      const lower = raw.toLowerCase();
      if (KNOWN_SLASH_COMMANDS.has(lower)) {
        kind = "command";
        value = lower;
      }
    } else if (raw.startsWith("@")) {
      kind = "mention";
      value = raw.slice(1);
    } else if (raw.startsWith("$")) {
      kind = "skill";
      value = raw.slice(1);
    } else if (/^DEC-\d{3,6}$/i.test(raw)) {
      kind = "decision";
      value = raw.toUpperCase();
    }

    if (kind) {
      const dedupeKey = `${kind}:${value.toLowerCase()}`;
      if (!seen.has(dedupeKey)) {
        seen.add(dedupeKey);
        results.push({ kind, raw, value, start, end });
      }
    }

    match = TOKEN_RE.exec(text);
  }

  return results;
}

export function describeSmartToken(token: SmartToken): string {
  switch (token.kind) {
    case "command": {
      if (token.value === "/idea") return "Convene 3 dynamic specialist bots to brainstorm a spec & Plan.md draft";
      if (token.value === "/sprint") return "Launch 5-round Guided Design System Sprint";
      if (token.value === "/diff") return "Open current Git diff in In-App Browser";
      if (token.value === "/preview" || token.value === "/plan") return "Open project plan/preview in In-App Browser";
      if (token.value === "/verify") return "Open Engineering Teams to inspect verification";
      if (token.value === "/spawn-bot") return "Open Engineering Teams to spawn a specialist bot";
      return `Execute ${token.value}`;
    }
    case "mention":
      return `Target specialist bot @${token.value}`;
    case "skill":
      return `Active skill definition: $${token.value}`;
    case "decision":
      return `Inspect locked decision ${token.value} in Plan.md / ledger`;
  }
}
