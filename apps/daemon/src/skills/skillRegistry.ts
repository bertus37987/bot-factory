import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  newId,
  type SkillEventRecord,
  type SkillIndexCaps,
  type SkillRecord,
  type SkillScanResult,
  type SkillSource,
} from "@bot-factory/shared";
import type { LoadedRuntimeConfig, SecretScrubber } from "../config";
import type { StateDatabase } from "../db/database";
import { isPathStrictlyWithinRoot } from "../runtimes/nativeHttpRuntime";
import { atomicWriteFile } from "../utils/fsUtil";
import {
  ensureBfSkillFrontmatter,
  isValidSkillSlug,
  normalizeSkillSlug,
  parseSkillDocument,
  scanSkillContent,
} from "./skillScanner";

export const DEFAULT_SKILL_INDEX_CAPS: SkillIndexCaps = {
  maxEntries: 100,
  maxDescChars: 200,
  maxTotalBytes: 8192,
};

export interface CreateSkillInput {
  slug?: string;
  name?: string;
  description?: string;
  category?: string;
  contentMd: string;
  source?: SkillSource;
  enabled?: boolean;
  metadata?: Record<string, unknown>;
}

export interface UpdateSkillInput {
  idOrSlug: string;
  name?: string;
  description?: string;
  category?: string;
  contentMd?: string;
  enabled?: boolean;
  metadata?: Record<string, unknown>;
}

export interface ProfileSkillVisibility {
  boundRank: Map<string, number>;
  disabledSet: Set<string>;
  boundElsewhereSet: Set<string>;
}

export function loadProfileSkillVisibility(db: StateDatabase, profileId: string): ProfileSkillVisibility {
  const pid = profileId.trim();
  const boundRank = new Map<string, number>();
  const boundIds = db.listProfileSkillIds(pid);
  for (let i = 0; i < boundIds.length; i += 1) {
    const id = boundIds[i];
    if (id && !boundRank.has(id)) boundRank.set(id, i);
  }
  const disabledSet = new Set<string>();
  const profile = db.getBotProfile(pid);
  for (const dis of profile?.disabledSkills ?? []) {
    const norm = dis.trim().toLowerCase();
    if (norm) disabledSet.add(norm);
  }
  const boundElsewhereSet = new Set(db.listSkillIdsBoundToOtherProfiles(pid));
  return { boundRank, disabledSet, boundElsewhereSet };
}

export function isSkillVisibleForProfile(
  skill: Pick<SkillRecord, "id" | "slug" | "category" | "source" | "metadata">,
  vis: ProfileSkillVisibility,
): boolean {
  if (vis.disabledSet.has(skill.id.toLowerCase()) || vis.disabledSet.has(skill.slug.toLowerCase())) {
    return false;
  }
  if (vis.boundRank.has(skill.id) || vis.boundRank.has(skill.slug)) {
    return true;
  }
  if (skill.metadata?.globalDefault === false) {
    return false;
  }
  if (skill.metadata?.globalDefault === true || skill.source === "builtin") {
    return true;
  }
  const boundElsewhere = vis.boundElsewhereSet.has(skill.id) || vis.boundElsewhereSet.has(skill.slug);
  return skill.category === "general" && !boundElsewhere;
}

export class SkillRegistry {
  public readonly skillsDir: string;

  constructor(
    private runtimeCfg: LoadedRuntimeConfig,
    private readonly db: StateDatabase,
    private readonly scrubber: SecretScrubber,
  ) {
    this.skillsDir = join(this.runtimeCfg.rootDir, "skills");
    mkdirSync(this.skillsDir, { recursive: true });
    this.syncFromDisk();
  }

  public updateRuntimeConfig(runtimeCfg: LoadedRuntimeConfig): void {
    this.runtimeCfg = runtimeCfg;
  }

  public getCaps(): SkillIndexCaps {
    return this.runtimeCfg.config.skillIndexCaps ?? DEFAULT_SKILL_INDEX_CAPS;
  }

  public scanContent(contentMd: string, slug?: string): SkillScanResult {
    return scanSkillContent(contentMd, slug !== undefined ? { slug } : undefined);
  }

  private resolveSkillFilePath(slug: string): string {
    if (!isValidSkillSlug(slug)) {
      throw new Error(`invalid_skill_slug:${slug}`);
    }
    const target = join(this.skillsDir, slug, "SKILL.md");
    const check = isPathStrictlyWithinRoot(this.skillsDir, target);
    if (!check.ok) {
      throw new Error(`skill_path_traversal_blocked:${slug}`);
    }
    return check.absTarget;
  }

  private writeSkillFile(slug: string, contentMd: string): string {
    const filePath = this.resolveSkillFilePath(slug);
    atomicWriteFile(filePath, contentMd, 0o600);
    return filePath;
  }

  public syncFromDisk(): void {
    if (!existsSync(this.skillsDir)) return;
    let dirStat;
    try {
      dirStat = lstatSync(this.skillsDir);
    } catch {
      return;
    }
    if (!dirStat.isDirectory() || dirStat.isSymbolicLink()) return;

    const entries = readdirSync(this.skillsDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      if (!isValidSkillSlug(entry.name)) continue;

      const filePath = join(this.skillsDir, entry.name, "SKILL.md");
      const check = isPathStrictlyWithinRoot(this.skillsDir, filePath);
      if (!check.ok || !existsSync(check.absTarget)) continue;

      try {
        const stat = lstatSync(check.absTarget);
        if (!stat.isFile() || stat.isSymbolicLink()) continue;
        const rawContent = readFileSync(check.absTarget, "utf8");
        const scan = scanSkillContent(rawContent, { slug: entry.name });
        const parsed = parseSkillDocument(rawContent);
        const existing = this.db.getSkillBySlug(entry.name);
        const now = Date.now();
        const name = scan.frontmatter?.name ?? parsed.frontmatter.name ?? existing?.name ?? entry.name;
        const description =
          scan.frontmatter?.description ?? parsed.frontmatter.description ?? existing?.description ?? "";
        const category =
          scan.frontmatter?.category ?? parsed.frontmatter.category ?? existing?.category ?? "general";

        const record: SkillRecord = {
          id: existing?.id ?? newId("skl"),
          slug: entry.name,
          name: this.scrubber.scrub(name),
          description: this.scrubber.scrub(description),
          category: this.scrubber.scrub(category),
          contentMd: rawContent,
          source: existing?.source ?? "local",
          enabled: scan.safe ? (existing?.enabled ?? true) : false,
          metadata: {
            ...(existing?.metadata ?? {}),
            lastScanSafe: scan.safe,
            lastScanFindingsCount: scan.findings.length,
            ...(scan.frontmatter?.version ? { version: scan.frontmatter.version } : {}),
          },
          createdAt: existing?.createdAt ?? now,
          updatedAt: now,
        };
        this.db.upsertSkill(record);
      } catch {
        // Ignore unreadable or concurrently removed skill files
      }
    }
  }

  public listSkills(opts?: { category?: string; enabledOnly?: boolean; query?: string }): SkillRecord[] {
    if (opts?.query?.trim()) {
      const hits = this.db.searchSkillsFts(opts.query.trim(), 100);
      return hits.filter((s) => {
        if (opts.enabledOnly && !s.enabled) return false;
        if (opts.category?.trim() && s.category !== opts.category.trim()) return false;
        return true;
      });
    }
    return this.db.listSkills({
      category: opts?.category,
      enabledOnly: opts?.enabledOnly,
    });
  }

  public getSkill(idOrSlug: string): SkillRecord | null {
    return this.db.getSkill(idOrSlug);
  }

  public listEvents(idOrSlug: string, limit = 50): SkillEventRecord[] {
    const skill = this.db.getSkill(idOrSlug);
    if (!skill) return [];
    return this.db.listSkillEvents(skill.id, limit);
  }

  public createSkill(input: CreateSkillInput): { skill: SkillRecord; scan: SkillScanResult } {
    const slug = normalizeSkillSlug(input.slug?.trim() || input.name?.trim() || "skill");
    if (!isValidSkillSlug(slug)) {
      throw new Error(`invalid_skill_slug:${slug}`);
    }
    const existing = this.db.getSkillBySlug(slug);
    if (existing) {
      throw new Error(`skill_already_exists:${slug}`);
    }

    const hydratedMd = ensureBfSkillFrontmatter(input.contentMd, {
      name: input.name?.trim() || slug,
      description: input.description?.trim() || "",
      category: input.category?.trim() || "general",
    });
    const scan = scanSkillContent(hydratedMd, { slug });
    const desiredEnabled = input.enabled ?? true;
    if (desiredEnabled && !scan.safe) {
      throw new Error(`skill_security_scan_failed: ${scan.findings.map((f) => f.message).join("; ")}`);
    }

    const parsed = parseSkillDocument(hydratedMd);
    const now = Date.now();
    const skill: SkillRecord = {
      id: newId("skl"),
      slug,
      name: this.scrubber.scrub(input.name?.trim() || scan.frontmatter?.name || parsed.frontmatter.name || slug),
      description: this.scrubber.scrub(
        input.description?.trim() || scan.frontmatter?.description || parsed.frontmatter.description || "",
      ),
      category: this.scrubber.scrub(
        input.category?.trim() || scan.frontmatter?.category || parsed.frontmatter.category || "general",
      ),
      contentMd: hydratedMd,
      source: input.source ?? "local",
      enabled: scan.safe ? desiredEnabled : false,
      metadata: {
        ...(input.metadata ?? {}),
        lastScanSafe: scan.safe,
        lastScanFindingsCount: scan.findings.length,
        ...(scan.frontmatter?.version ? { version: scan.frontmatter.version } : {}),
      },
      createdAt: now,
      updatedAt: now,
    };

    this.writeSkillFile(slug, hydratedMd);
    this.db.upsertSkill(skill);
    this.db.appendSkillEvent({
      id: newId("skev"),
      skillId: skill.id,
      eventType: "created",
      detail: { source: skill.source, safe: scan.safe },
      createdAt: now,
    });
    return { skill, scan };
  }

  public updateSkill(input: UpdateSkillInput): { skill: SkillRecord; scan: SkillScanResult } {
    const existing = this.db.getSkill(input.idOrSlug);
    if (!existing) {
      throw new Error(`skill_not_found:${input.idOrSlug}`);
    }

    const nextName = input.name?.trim() || existing.name;
    const nextDesc = input.description?.trim() ?? existing.description;
    const nextCat = input.category?.trim() || existing.category;
    const baseMd = input.contentMd ?? existing.contentMd;
    const hydratedMd = ensureBfSkillFrontmatter(baseMd, {
      name: nextName,
      description: nextDesc,
      category: nextCat,
    });

    const scan = scanSkillContent(hydratedMd, { slug: existing.slug });
    const nextEnabled = input.enabled ?? existing.enabled;
    if (nextEnabled && !scan.safe) {
      throw new Error(`skill_security_scan_failed: ${scan.findings.map((f) => f.message).join("; ")}`);
    }

    const parsed = parseSkillDocument(hydratedMd);
    const now = Date.now();
    const updated: SkillRecord = {
      ...existing,
      name: this.scrubber.scrub(input.name?.trim() || scan.frontmatter?.name || parsed.frontmatter.name || existing.name),
      description: this.scrubber.scrub(
        input.description?.trim() || scan.frontmatter?.description || parsed.frontmatter.description || existing.description,
      ),
      category: this.scrubber.scrub(
        input.category?.trim() || scan.frontmatter?.category || parsed.frontmatter.category || existing.category,
      ),
      contentMd: hydratedMd,
      enabled: scan.safe ? nextEnabled : false,
      metadata: {
        ...existing.metadata,
        ...(input.metadata ?? {}),
        lastScanSafe: scan.safe,
        lastScanFindingsCount: scan.findings.length,
        ...(scan.frontmatter?.version ? { version: scan.frontmatter.version } : {}),
      },
      updatedAt: now,
    };

    this.writeSkillFile(updated.slug, hydratedMd);
    this.db.upsertSkill(updated);
    this.db.appendSkillEvent({
      id: newId("skev"),
      skillId: updated.id,
      eventType: "updated",
      detail: { safe: scan.safe, enabled: updated.enabled },
      createdAt: now,
    });
    return { skill: updated, scan };
  }

  public upsertPromotedSkill(input: {
    slug: string;
    name?: string;
    description?: string;
    category?: string;
    contentMd: string;
    source: SkillSource;
    enabled?: boolean;
    metadata?: Record<string, unknown>;
    taskId?: string;
    agentId?: string | null;
    projectId?: string | null;
  }): { skill: SkillRecord; scan: SkillScanResult } {
    const slug = normalizeSkillSlug(input.slug);
    const existing = this.db.getSkillBySlug(slug);
    if (existing) {
      const updated = this.updateSkill({
        idOrSlug: existing.id,
        name: input.name,
        description: input.description,
        category: input.category,
        contentMd: input.contentMd,
        enabled: input.enabled ?? true,
        metadata: {
          ...existing.metadata,
          ...(input.metadata ?? {}),
        },
      });
      this.db.appendSkillEvent({
        id: newId("skev"),
        skillId: updated.skill.id,
        eventType: "promoted",
        projectId: input.projectId ?? null,
        agentId: input.agentId ?? null,
        taskId: input.taskId ?? null,
        detail: { source: input.source },
        createdAt: Date.now(),
      });
      return updated;
    }
    const created = this.createSkill({
      slug,
      name: input.name,
      description: input.description,
      category: input.category,
      contentMd: input.contentMd,
      source: input.source,
      enabled: input.enabled ?? true,
      metadata: input.metadata,
    });
    this.db.appendSkillEvent({
      id: newId("skev"),
      skillId: created.skill.id,
      eventType: "promoted",
      projectId: input.projectId ?? null,
      agentId: input.agentId ?? null,
      taskId: input.taskId ?? null,
      detail: { source: input.source },
      createdAt: Date.now(),
    });
    return created;
  }

  public toggleSkill(idOrSlug: string, enabled: boolean): { skill: SkillRecord; scan: SkillScanResult } {
    const existing = this.db.getSkill(idOrSlug);
    if (!existing) {
      throw new Error(`skill_not_found:${idOrSlug}`);
    }
    const scan = scanSkillContent(existing.contentMd, { slug: existing.slug });
    if (enabled && !scan.safe) {
      throw new Error(`skill_security_scan_failed: ${scan.findings.map((f) => f.message).join("; ")}`);
    }
    const now = Date.now();
    const updated: SkillRecord = {
      ...existing,
      enabled,
      metadata: {
        ...existing.metadata,
        lastScanSafe: scan.safe,
        lastScanFindingsCount: scan.findings.length,
      },
      updatedAt: now,
    };
    this.db.upsertSkill(updated);
    this.db.appendSkillEvent({
      id: newId("skev"),
      skillId: updated.id,
      eventType: enabled ? "enabled" : "disabled",
      detail: { safe: scan.safe },
      createdAt: now,
    });
    return { skill: updated, scan };
  }

  public deleteSkill(idOrSlug: string): { deleted: boolean; skill: SkillRecord | null } {
    const existing = this.db.getSkill(idOrSlug);
    if (!existing) {
      return { deleted: false, skill: null };
    }
    const filePath = this.resolveSkillFilePath(existing.slug);
    const skillFolder = dirname(filePath);
    if (existsSync(skillFolder) && isPathStrictlyWithinRoot(this.skillsDir, skillFolder).ok) {
      rmSync(skillFolder, { recursive: true, force: true });
    }
    this.db.deleteSkill(existing.id);
    return { deleted: true, skill: existing };
  }

  /**
   * Append a Hermes timestamped usage delta note to SKILL.md and record a skill_events entry.
   */
  public recordSkillDelta(
    slugOrId: string,
    deltaNote: string,
    meta?: { projectId?: string | null; agentId?: string | null; taskId?: string | null; outcome?: string },
  ): SkillRecord {
    const existing = this.db.getSkill(slugOrId);
    if (!existing) {
      throw new Error(`skill_not_found:${slugOrId}`);
    }
    const cleanNote = this.scrubber.scrub(deltaNote).replace(/\s+/g, " ").trim();
    if (!cleanNote) {
      throw new Error("empty_skill_delta_note");
    }
    const now = Date.now();
    const iso = new Date(now).toISOString();
    const bullet = `- [${iso}]${meta?.taskId ? ` (${meta.taskId})` : ""} ${cleanNote}`;

    const sectionHeading = "## Hermes Usage Notes";
    const baseContent = existing.contentMd.trimEnd();
    const nextContent = baseContent.includes(sectionHeading)
      ? `${baseContent}\n${bullet}\n`
      : `${baseContent}\n\n${sectionHeading}\n\n${bullet}\n`;

    const scan = scanSkillContent(nextContent, { slug: existing.slug });
    if (!scan.safe) {
      throw new Error(`skill_delta_security_scan_failed: ${scan.findings.map((f) => f.message).join("; ")}`);
    }

    const updated: SkillRecord = {
      ...existing,
      contentMd: nextContent,
      updatedAt: now,
    };
    this.writeSkillFile(updated.slug, nextContent);
    this.db.upsertSkill(updated);
    this.db.appendSkillEvent({
      id: newId("skev"),
      skillId: updated.id,
      eventType: "delta_note",
      projectId: meta?.projectId ?? null,
      agentId: meta?.agentId ?? null,
      taskId: meta?.taskId ?? null,
      detail: {
        note: cleanNote,
        ...(meta?.outcome ? { outcome: meta.outcome } : {}),
      },
      createdAt: now,
    });
    return updated;
  }

  /**
   * Render a deterministic sorted skills index strictly bounded by SkillIndexCaps.
   * When `profileId` is supplied, bound skills are prioritized first by binding order.
   */
  public renderSkillsIndex(opts?: { profileId?: string }): string {
    const caps = this.getCaps();
    const profileVis = opts?.profileId?.trim()
      ? loadProfileSkillVisibility(this.db, opts.profileId.trim())
      : null;
    const enabledSkills = this.db
      .listSkills({ enabledOnly: true })
      .filter((s) => (profileVis ? isSkillVisibleForProfile(s, profileVis) : true))
      .sort((a, b) => {
        if (profileVis && profileVis.boundRank.size > 0) {
          const rankA = profileVis.boundRank.get(a.id) ?? profileVis.boundRank.get(a.slug) ?? Number.MAX_SAFE_INTEGER;
          const rankB = profileVis.boundRank.get(b.id) ?? profileVis.boundRank.get(b.slug) ?? Number.MAX_SAFE_INTEGER;
          if (rankA !== rankB) return rankA - rankB;
        }
        return a.slug.localeCompare(b.slug);
      });
    if (enabledSkills.length === 0) return "";

    const lines: string[] = [];
    let usedBytes = 0;
    const maxEntries = Math.max(1, caps.maxEntries);
    const maxDescChars = Math.max(16, caps.maxDescChars);
    const maxTotalBytes = Math.max(128, caps.maxTotalBytes);

    for (const skill of enabledSkills) {
      if (lines.length >= maxEntries) break;
      const collapsedDesc = this.scrubber.scrub(skill.description).replace(/\s+/g, " ").trim();
      const clippedDesc =
        collapsedDesc.length > maxDescChars ? `${collapsedDesc.slice(0, maxDescChars - 1).trimEnd()}…` : collapsedDesc;
      const line = `- \`${skill.slug}\` [${skill.category}]: ${clippedDesc}`;
      const addedBytes = Buffer.byteLength(lines.length > 0 ? `\n${line}` : line, "utf8");
      if (usedBytes + addedBytes > maxTotalBytes) break;
      lines.push(line);
      usedBytes += addedBytes;
    }

    return lines.join("\n");
  }
}
