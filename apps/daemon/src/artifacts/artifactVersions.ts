import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

/* --------------------------------------------------------------------------
 * Real Versioned Artifact Snapshots
 *
 * Persists bounded historical snapshots of project artifacts under:
 *   <projectRoot>/.botfactory/artifact-versions/<sha256(relPath)>/
 *     manifest.json
 *     v1.bin, v2.bin, ...
 *
 * Enables InlineArtifactCard Prev/Next version steppers to load real
 * historical bytes via GET /api/projects/:id/artifact?path=...&version=vN.
 * ------------------------------------------------------------------------ */

export const MAX_VERSIONS_PER_ARTIFACT = 20;
const VERSION_ID_RE = /^v\d+$/;

export interface ArtifactVersionEntry {
  versionId: string;
  seq: number;
  relativePath: string;
  sha256: string;
  bytes: number;
  label: string;
  createdAt: number;
}

interface ArtifactVersionManifest {
  relativePath: string;
  nextSeq: number;
  versions: ArtifactVersionEntry[];
}

function normalizeRelPath(relPath: string): string {
  return relPath.replace(/\\/g, "/").replace(/^\/+/, "");
}

function artifactBucketDir(projectRoot: string, relPath: string): string {
  const key = createHash("sha256").update(normalizeRelPath(relPath)).digest("hex").slice(0, 24);
  return join(resolve(projectRoot), ".botfactory", "artifact-versions", key);
}

function writeAtomic(targetPath: string, data: Uint8Array | string): void {
  mkdirSync(dirname(targetPath), { recursive: true });
  const tmp = `${targetPath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    writeFileSync(tmp, data);
    renameSync(tmp, targetPath);
  } catch (err) {
    try {
      rmSync(tmp, { force: true });
    } catch {
      // ignore
    }
    throw err;
  }
}

function loadManifest(dir: string, relPath: string): ArtifactVersionManifest {
  const manifestPath = join(dir, "manifest.json");
  if (!existsSync(manifestPath)) {
    return { relativePath: normalizeRelPath(relPath), nextSeq: 1, versions: [] };
  }
  try {
    const parsed = JSON.parse(readFileSync(manifestPath, "utf8")) as Partial<ArtifactVersionManifest>;
    return {
      relativePath: normalizeRelPath(parsed.relativePath ?? relPath),
      nextSeq: typeof parsed.nextSeq === "number" && parsed.nextSeq >= 1 ? Math.trunc(parsed.nextSeq) : 1,
      versions: Array.isArray(parsed.versions) ? (parsed.versions as ArtifactVersionEntry[]) : [],
    };
  } catch {
    return { relativePath: normalizeRelPath(relPath), nextSeq: 1, versions: [] };
  }
}

export function recordArtifactVersion(
  projectRoot: string,
  relPath: string,
  bytes: Uint8Array,
  label = "Saved revision",
): ArtifactVersionEntry {
  const normalized = normalizeRelPath(relPath);
  const dir = artifactBucketDir(projectRoot, normalized);
  const manifest = loadManifest(dir, normalized);
  const sha256 = createHash("sha256").update(bytes).digest("hex");

  // Deduplicate consecutive identical saves so identical retries do not spam versions
  const latest = manifest.versions[manifest.versions.length - 1];
  if (latest && latest.sha256 === sha256) {
    return latest;
  }

  const seq = manifest.nextSeq;
  const versionId = `v${seq}`;
  const entry: ArtifactVersionEntry = {
    versionId,
    seq,
    relativePath: normalized,
    sha256,
    bytes: bytes.byteLength,
    label: label.trim().slice(0, 120) || "Saved revision",
    createdAt: Date.now(),
  };

  writeAtomic(join(dir, `${versionId}.bin`), bytes);
  manifest.nextSeq = seq + 1;
  manifest.versions.push(entry);

  while (manifest.versions.length > MAX_VERSIONS_PER_ARTIFACT) {
    const evicted = manifest.versions.shift();
    if (evicted && VERSION_ID_RE.test(evicted.versionId)) {
      try {
        rmSync(join(dir, `${evicted.versionId}.bin`), { force: true });
      } catch {
        // ignore
      }
    }
  }

  writeAtomic(join(dir, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`);
  return entry;
}

export function listArtifactVersions(projectRoot: string, relPath: string): ArtifactVersionEntry[] {
  const dir = artifactBucketDir(projectRoot, relPath);
  return loadManifest(dir, relPath).versions;
}

export function readArtifactVersionBytes(
  projectRoot: string,
  relPath: string,
  versionId: string,
): Uint8Array | null {
  if (!VERSION_ID_RE.test(versionId)) return null;
  const dir = artifactBucketDir(projectRoot, relPath);
  const binPath = join(dir, `${versionId}.bin`);
  if (!existsSync(binPath)) return null;
  return new Uint8Array(readFileSync(binPath));
}
