import type { SkillRecord } from "@bot-factory/shared";
import type { SecretScrubber } from "../config";
import type { StateDatabase } from "../db/database";
import { isSkillVisibleForProfile, loadProfileSkillVisibility } from "./skillRegistry";
import { scanSkillContent } from "./skillScanner";

const STOP_WORDS = new Set([
  "the",
  "and",
  "for",
  "with",
  "that",
  "this",
  "from",
  "into",
  "your",
  "when",
  "what",
  "how",
  "use",
  "are",
  "was",
  "were",
  "have",
  "has",
  "had",
  "will",
  "would",
  "could",
  "should",
  "not",
  "but",
  "all",
  "any",
  "can",
  "out",
  "about",
]);

function tokenize(text: string): Set<string> {
  const out = new Set<string>();
  for (const raw of text.toLowerCase().split(/[^a-z0-9_]+/)) {
    const tok = raw.trim();
    if (tok.length < 2 || STOP_WORDS.has(tok)) continue;
    out.add(tok);
  }
  return out;
}

export interface SkillMatchResult {
  matched: SkillRecord[];
  contextBlock: string;
}

export class SkillMatcher {
  constructor(
    private readonly db: StateDatabase,
    private readonly scrubber: SecretScrubber,
  ) {}

  public matchForTurn(input: {
    userText: string;
    taskSpec?: string;
    maxSkills?: number;
    maxCharsPerSkill?: number;
    profileId?: string;
  }): SkillMatchResult {
    const limit = Math.max(1, Math.min(3, Math.trunc(input.maxSkills ?? 3)));
    const maxCharsPerSkill = Math.max(256, Math.trunc(input.maxCharsPerSkill ?? 4000));
    const querySource = [input.userText, input.taskSpec ?? ""].filter(Boolean).join("\n").trim();

    const profileVis = input.profileId?.trim()
      ? loadProfileSkillVisibility(this.db, input.profileId.trim())
      : null;
    const boundRank = profileVis?.boundRank ?? new Map<string, number>();

    if (!querySource && boundRank.size === 0) {
      return { matched: [], contextBlock: "" };
    }

    const queryTokens = querySource ? tokenize(querySource) : new Set<string>();
    const ftsCandidates = querySource
      ? this.db.searchSkillsFts(querySource.slice(0, 400), 15).filter((s) => s.enabled)
      : [];
    const allEnabled = this.db.listSkills({ enabledOnly: true });

    const ftsSet = new Set(ftsCandidates.map((s) => s.id));
    const poolMap = new Map<string, SkillRecord>();
    for (const s of ftsCandidates) poolMap.set(s.id, s);
    for (const s of allEnabled) poolMap.set(s.id, s);

    const lowerQuery = querySource.toLowerCase();
    const scored: Array<{ skill: SkillRecord; score: number }> = [];

    for (const skill of poolMap.values()) {
      if (!skill.enabled) continue;
      if (profileVis && !isSkillVisibleForProfile(skill, profileVis)) {
        continue;
      }
      const isBound = boundRank.has(skill.id) || boundRank.has(skill.slug);
      if (!scanSkillContent(skill.contentMd, { slug: skill.slug }).safe) continue;

      const metaTokens = tokenize(`${skill.slug.replace(/[-_]/g, " ")} ${skill.name} ${skill.description} ${skill.category}`);
      const bodyTokens = tokenize(skill.contentMd.slice(0, 4000));

      let overlap = 0;
      for (const tok of queryTokens) {
        if (metaTokens.has(tok)) overlap += 3;
        else if (bodyTokens.has(tok)) overlap += 1;
      }

      const explicitMention =
        lowerQuery.length > 0 && lowerQuery.includes(skill.slug.toLowerCase()) ? 8 : 0;
      const ftsBonus = ftsSet.has(skill.id) ? 2 : 0;
      const boundBonus = isBound ? 5 : 0;
      const total = overlap + explicitMention + ftsBonus + boundBonus;

      if (overlap > 0 || explicitMention > 0 || ftsBonus > 0 || isBound) {
        scored.push({ skill, score: total });
      }
    }

    scored.sort((a, b) => {
      if (b.score !== a.score) return b.score - a.score;
      const rankA = boundRank.get(a.skill.id) ?? boundRank.get(a.skill.slug) ?? Number.MAX_SAFE_INTEGER;
      const rankB = boundRank.get(b.skill.id) ?? boundRank.get(b.skill.slug) ?? Number.MAX_SAFE_INTEGER;
      if (rankA !== rankB) return rankA - rankB;
      return a.skill.slug.localeCompare(b.skill.slug);
    });

    const matched = scored.slice(0, limit).map((item) => item.skill);
    if (matched.length === 0) {
      return { matched: [], contextBlock: "" };
    }

    const blocks = matched.map((skill) => {
      const scrubbed = this.scrubber.scrub(skill.contentMd.trim());
      const clipped =
        scrubbed.length > maxCharsPerSkill
          ? `${scrubbed.slice(0, maxCharsPerSkill - 20).trimEnd()}\n...[truncated]`
          : scrubbed;
      return `<activated_skill slug="${skill.slug}" category="${skill.category}">\n${clipped}\n</activated_skill>`;
    });

    return {
      matched,
      contextBlock: blocks.join("\n\n"),
    };
  }
}
