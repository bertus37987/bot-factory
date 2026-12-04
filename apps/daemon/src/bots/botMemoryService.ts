import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { MemoryFactRecord, MemoryKind } from "@bot-factory/shared";
import type { LoadedRuntimeConfig, SecretScrubber } from "../config";
import type { StateDatabase } from "../db/database";
import { DEFAULT_TURN_RECALL_BUDGET_MS, type LocalSuperHermesMemory } from "../memory/memoryEngine";
import { isPathStrictlyWithinRoot } from "../runtimes/nativeHttpRuntime";
import { atomicWriteFile } from "../utils/fsUtil";

export const BOT_MEMORY_MAX_CHARS = 4000;
const DEFAULT_BOT_MEMORY_HEADER = "# Bot Memory";

function toSafeProfileId(profileId: string): string {
  const trimmed = profileId.trim();
  if (
    !trimmed ||
    trimmed === "." ||
    trimmed === ".." ||
    trimmed.includes("..") ||
    trimmed.includes("/") ||
    trimmed.includes("\\") ||
    trimmed.includes("\0")
  ) {
    throw new Error(`invalid_bot_profile_id:${profileId}`);
  }
  const safe = trimmed.replace(/[^A-Za-z0-9._-]/g, "_");
  if (!safe || safe === "." || safe === ".." || safe.includes("..")) {
    throw new Error(`invalid_bot_profile_id:${profileId}`);
  }
  return safe;
}

function normalizeLessonKey(line: string): string {
  return line
    .replace(/^[-*]\s*/, "")
    .replace(/^\[[^\]]+\]\s*/, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

export class BotMemoryService {
  public static readonly MAX_CHARS = BOT_MEMORY_MAX_CHARS;

  constructor(
    private runtimeCfg: LoadedRuntimeConfig,
    private readonly db: StateDatabase,
    private readonly memory: LocalSuperHermesMemory,
    private readonly scrubber: SecretScrubber,
  ) {}

  public updateRuntimeConfig(runtimeCfg: LoadedRuntimeConfig): void {
    this.runtimeCfg = runtimeCfg;
  }

  private getBotsRootDir(): string {
    return join(this.runtimeCfg.rootDir, "bots");
  }

  public getMemoryPath(profileId: string): string {
    const safeId = toSafeProfileId(profileId);
    const botsRoot = this.getBotsRootDir();
    const relTarget = join(safeId, "BOT_MEMORY.md");
    const check = isPathStrictlyWithinRoot(botsRoot, relTarget);
    if (!check.ok) {
      throw new Error(`bot_memory_path_traversal_blocked:${profileId}`);
    }
    return check.absTarget;
  }

  public readMemoryMd(profileId: string): string {
    const filePath = this.getMemoryPath(profileId);
    if (!existsSync(filePath)) return "";
    const raw = readFileSync(filePath, "utf8");
    return this.scrubber.scrub(raw).slice(0, BOT_MEMORY_MAX_CHARS);
  }

  public writeMemoryMd(profileId: string, content: string): { path: string; content: string } {
    const filePath = this.getMemoryPath(profileId);
    const scrubbed = this.scrubber.scrub(content ?? "");
    let capped = scrubbed;
    if (capped.length > BOT_MEMORY_MAX_CHARS) {
      capped = capped.slice(0, BOT_MEMORY_MAX_CHARS).trimEnd();
    }
    if (capped.length > 0 && !capped.endsWith("\n") && capped.length < BOT_MEMORY_MAX_CHARS) {
      capped = `${capped}\n`;
    }
    atomicWriteFile(filePath, capped, 0o600);
    return { path: filePath, content: capped };
  }

  public appendLesson(profileId: string, entry: string): { path: string; content: string } {
    const filePath = this.getMemoryPath(profileId);
    const cleanEntry = this.scrubber.scrub(entry).replace(/\s+/g, " ").trim();
    if (!cleanEntry) {
      return { path: filePath, content: this.readMemoryMd(profileId) };
    }

    const bulletCore = cleanEntry.replace(/^[-*]\s*/, "").trim();
    const maxBulletBodyChars = BOT_MEMORY_MAX_CHARS - DEFAULT_BOT_MEMORY_HEADER.length - 16;
    const clippedBody =
      bulletCore.length > maxBulletBodyChars ? `${bulletCore.slice(0, maxBulletBodyChars - 1).trimEnd()}…` : bulletCore;
    const newLine = `- ${clippedBody}`;
    const newKey = normalizeLessonKey(newLine);

    const existing = this.readMemoryMd(profileId);
    const rawLines = existing
      .split(/\r?\n/)
      .map((l) => l.trimEnd())
      .filter((l) => l.trim().length > 0);

    const headers: string[] = [];
    const lessonLines: string[] = [];
    for (const line of rawLines) {
      if (lessonLines.length === 0 && line.trimStart().startsWith("#")) {
        headers.push(line.trim());
      } else {
        lessonLines.push(line.trim());
      }
    }
    if (headers.length === 0) {
      headers.push(DEFAULT_BOT_MEMORY_HEADER);
    }

    const deduped = lessonLines.filter((line) => {
      const key = normalizeLessonKey(line);
      return key.length > 0 && key !== newKey;
    });
    deduped.push(newLine);

    const render = (lessons: string[]) => `${[...headers, ...lessons].join("\n")}\n`;
    let candidate = render(deduped);
    while (candidate.length > BOT_MEMORY_MAX_CHARS && deduped.length > 1) {
      deduped.shift();
      candidate = render(deduped);
    }
    if (candidate.length > BOT_MEMORY_MAX_CHARS) {
      const headerText = `${headers.join("\n")}\n`;
      const avail = Math.max(32, BOT_MEMORY_MAX_CHARS - headerText.length - 4);
      const last = deduped[deduped.length - 1] ?? newLine;
      candidate = `${headerText}${last.slice(0, avail)}\n`;
    }

    return this.writeMemoryMd(profileId, candidate);
  }

  public async rememberFact(
    profileId: string,
    factText: string,
    opts?: { kind?: MemoryKind; isStatic?: boolean; entity?: string },
  ): Promise<MemoryFactRecord> {
    toSafeProfileId(profileId);
    const namespace = `bot:${profileId}`;
    return this.memory.rememberFact({
      namespace,
      factText,
      kind: opts?.kind ?? "fact",
      isStatic: opts?.isStatic,
      entity: opts?.entity ?? namespace,
    });
  }

  public async recallForBot(
    profileId: string,
    query: string,
    limit = 6,
    opts?: { budgetMs?: number },
  ): Promise<string> {
    toSafeProfileId(profileId);
    const safeLimit = Math.max(1, Math.min(20, Math.trunc(limit)));
    const namespace = `bot:${profileId}`;
    const cleanQuery = this.scrubber.scrub(query ?? "").trim();
    const budgetMs = opts?.budgetMs ?? DEFAULT_TURN_RECALL_BUDGET_MS;

    const collected = new Map<string, MemoryFactRecord>();
    if (cleanQuery) {
      try {
        const res = await this.memory.hybridSearch(namespace, cleanQuery, safeLimit, {
          embeddingTimeoutMs: budgetMs,
        });
        for (const f of res.facts) {
          if (!collected.has(f.id)) collected.set(f.id, f);
        }
        for (const rf of res.relatedFacts) {
          if (collected.size >= safeLimit) break;
          if (!collected.has(rf.id)) collected.set(rf.id, rf);
        }
      } catch {
        // Fall back to direct live facts below
      }
    }

    if (collected.size < safeLimit) {
      const fallbackFacts = this.db.listLiveMemoryFacts(namespace, { limit: safeLimit });
      for (const f of fallbackFacts) {
        if (collected.size >= safeLimit) break;
        if (!collected.has(f.id)) collected.set(f.id, f);
      }
    }

    if (collected.size === 0) return "";

    const lines = [...collected.values()]
      .slice(0, safeLimit)
      .map((f) => `- (${f.kind}, v${f.version}) ${f.factText}`);

    return this.scrubber.scrub(
      `<ephemeral_memory_recall namespace="${namespace}">\n${lines.join("\n")}\n</ephemeral_memory_recall>`,
    );
  }
}
