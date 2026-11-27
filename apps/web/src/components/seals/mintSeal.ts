import type { AgentRecord, SealOrder } from "@bot-factory/shared";

/* --------------------------------------------------------------------------
 * Obsidian Sigil Seal Minter (v1)
 * Deterministic FNV-1a + avalanche mixer + Mulberry32 PRNG generating
 * crisp 4x4 octilinear SVG lattice walks with structural similarity guard.
 * ------------------------------------------------------------------------ */

export const SEAL_SEED_PREFIX = "seal/v1:";
export const SEAL_GRID_SIZE = 4;
export const SEAL_SIMILARITY_THRESHOLD = 0.85;

// 4x4 lattice mapped inside a 32x32 viewBox: [10, 14, 18, 22] x [10, 14, 18, 22]
const LATTICE_ORIGIN = 10;
const LATTICE_STEP = 4;

export interface LatticePoint {
  gx: number;
  gy: number;
  x: number;
  y: number;
}

export interface MintedSeal {
  d: string;
  callsign: string;
  seed: string;
  slug: string;
  edgesCount: number;
  anchorPoint: LatticePoint;
  terminalPoint: LatticePoint;
}

export const SEAL_ORDER_META: Record<
  SealOrder,
  {
    label: string;
    title: string;
    tier: string;
  }
> = {
  nous: {
    label: "Nous",
    title: "Main Agent",
    tier: "Order I · Sovereign",
  },
  octal: {
    label: "Octal",
    title: "Team Lead",
    tier: "Order II · Coordinator",
  },
  round: {
    label: "Round",
    title: "Specialist",
    tier: "Order III · Operative",
  },
  draft: {
    label: "Draft",
    title: "Subagent",
    tier: "Order IV · Ephemeral",
  },
};

export function fnv1a32(input: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

export function mix32(value: number): number {
  let h = value >>> 0;
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

function deriveSeedState(canonicalSeed: string, salt = 0): number {
  const h1 = fnv1a32(canonicalSeed);
  const h2 = fnv1a32(`${salt}:${canonicalSeed}:${h1.toString(16)}`);
  const h3 = mix32(h1 ^ Math.imul(h2 ^ 0x9e3779b9, 0x7f4a7c15));
  return mix32(h3 ^ Math.imul(salt + 1, 0x9e3779b1));
}

export function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function normalizeSealSeed(roleSlug: string): { slug: string; seed: string } {
  const trimmed = roleSlug.trim() || "agent";
  if (trimmed.startsWith(SEAL_SEED_PREFIX)) {
    const bare = trimmed.slice(SEAL_SEED_PREFIX.length) || "agent";
    return { slug: bare, seed: trimmed };
  }
  return { slug: trimmed, seed: `${SEAL_SEED_PREFIX}${trimmed}` };
}

export function deriveCallsign(input: string): string {
  const { slug } = normalizeSealSeed(input);
  const tokens = slug
    .replace(/[^a-zA-Z0-9]+/g, " ")
    .trim()
    .split(/\s+/)
    .filter(Boolean);

  if (tokens.length >= 2) {
    const first = tokens[0]?.[0] ?? "A";
    const second = tokens[1]?.[0] ?? "X";
    return `${first}${second}`.toUpperCase();
  }

  const word = (tokens[0] ?? "AGENT").toUpperCase();
  if (word.length >= 2) {
    const first = word[0] ?? "A";
    const consonants = word.slice(1).replace(/[AEIOU]/g, "");
    const second = consonants[0] ?? word[1] ?? "X";
    return `${first}${second}`;
  }

  const fallbackChars = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const h = fnv1a32(slug);
  return `${word[0] ?? "S"}${fallbackChars[h % fallbackChars.length]}`;
}

export function resolveSealOrder(
  agent: Pick<AgentRecord, "scope" | "name" | "model"> & { sealOrder?: SealOrder },
): SealOrder {
  if (agent.sealOrder) return agent.sealOrder;
  if (agent.scope === "global") return "nous";
  if (agent.scope === "project") return "octal";
  if (agent.scope === "sidekick") return "draft";
  if (agent.scope === "verifier" || agent.scope === "peer") return "round";

  const hint = `${agent.name} ${agent.model}`.toLowerCase();
  if (/main|orchestrator|nous/.test(hint)) return "nous";
  if (/lead|chief|pm|octal/.test(hint)) return "octal";
  if (/subagent|sidekick|cub|draft/.test(hint)) return "draft";
  return "round";
}

function toLatticePoint(gx: number, gy: number): LatticePoint {
  return {
    gx,
    gy,
    x: LATTICE_ORIGIN + gx * LATTICE_STEP,
    y: LATTICE_ORIGIN + gy * LATTICE_STEP,
  };
}

function vertexIndex(gx: number, gy: number): number {
  return gy * SEAL_GRID_SIZE + gx;
}

function canonicalEdgeKey(aIdx: number, bIdx: number): string {
  return aIdx < bIdx ? `${aIdx}-${bIdx}` : `${bIdx}-${aIdx}`;
}

// Precompute canonical index [0..41] for every valid octilinear edge on 4x4 grid.
const EDGE_KEY_TO_BIT = new Map<string, number>();
const ALL_OCTILINEAR_NEIGHBORS: number[][] = Array.from({ length: 16 }, () => []);

(() => {
  let bit = 0;
  for (let gy = 0; gy < SEAL_GRID_SIZE; gy++) {
    for (let gx = 0; gx < SEAL_GRID_SIZE; gx++) {
      const a = vertexIndex(gx, gy);
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          if (dx === 0 && dy === 0) continue;
          const nx = gx + dx;
          const ny = gy + dy;
          if (nx < 0 || nx >= SEAL_GRID_SIZE || ny < 0 || ny >= SEAL_GRID_SIZE) continue;
          const b = vertexIndex(nx, ny);
          ALL_OCTILINEAR_NEIGHBORS[a]?.push(b);
          const key = canonicalEdgeKey(a, b);
          if (!EDGE_KEY_TO_BIT.has(key)) {
            EDGE_KEY_TO_BIT.set(key, bit++);
          }
        }
      }
    }
  }
})();

function coordToGridIndex(x: number, y: number): number | null {
  const gx = Math.round((x - LATTICE_ORIGIN) / LATTICE_STEP);
  const gy = Math.round((y - LATTICE_ORIGIN) / LATTICE_STEP);
  if (
    gx < 0 ||
    gx >= SEAL_GRID_SIZE ||
    gy < 0 ||
    gy >= SEAL_GRID_SIZE ||
    Math.abs(x - (LATTICE_ORIGIN + gx * LATTICE_STEP)) > 0.05 ||
    Math.abs(y - (LATTICE_ORIGIN + gy * LATTICE_STEP)) > 0.05
  ) {
    return null;
  }
  return vertexIndex(gx, gy);
}

interface ParsedPathSignature {
  isLatticeMask: boolean;
  lo: number;
  hi: number;
  edgeCount: number;
  fallbackKeys: Set<string> | null;
}

const parsedSignatureCache = new Map<string, ParsedPathSignature>();

function parsePathSignature(d: string): ParsedPathSignature {
  const cached = parsedSignatureCache.get(d);
  if (cached) return cached;

  let lo = 0;
  let hi = 0;
  let maskEdgeCount = 0;
  let allLattice = true;
  const fallbackKeys = new Set<string>();

  const tokens = d.match(/[MLZmlz]|-?\d+(?:\.\d+)?/g) ?? [];
  let cmd = "";
  let curX = 0;
  let curY = 0;
  let startX = 0;
  let startY = 0;
  let i = 0;

  const recordSegment = (x1: number, y1: number, x2: number, y2: number) => {
    if (x1 === x2 && y1 === y2) return;
    const a = coordToGridIndex(x1, y1);
    const b = coordToGridIndex(x2, y2);
    const key =
      a !== null && b !== null
        ? canonicalEdgeKey(a, b)
        : (() => {
            const p1 = `${x1.toFixed(2)},${y1.toFixed(2)}`;
            const p2 = `${x2.toFixed(2)},${y2.toFixed(2)}`;
            return p1 < p2 ? `${p1}->${p2}` : `${p2}->${p1}`;
          })();

    fallbackKeys.add(key);

    if (allLattice && a !== null && b !== null) {
      const bit = EDGE_KEY_TO_BIT.get(key);
      if (bit !== undefined) {
        if (bit < 32) {
          const prev = lo;
          lo = (lo | (1 << bit)) >>> 0;
          if (lo !== prev) maskEdgeCount++;
        } else {
          const prev = hi;
          hi = (hi | (1 << (bit - 32))) >>> 0;
          if (hi !== prev) maskEdgeCount++;
        }
        return;
      }
    }
    allLattice = false;
  };

  while (i < tokens.length) {
    const token = tokens[i];
    if (!token) break;
    if (/^[MLZmlz]$/.test(token)) {
      cmd = token;
      i++;
      if (cmd === "Z" || cmd === "z") {
        recordSegment(curX, curY, startX, startY);
        curX = startX;
        curY = startY;
      }
      continue;
    }

    const x = Number(token);
    const y = Number(tokens[i + 1] ?? NaN);
    i += 2;
    if (!Number.isFinite(x) || !Number.isFinite(y)) break;

    if (cmd === "M") {
      curX = x;
      curY = y;
      startX = x;
      startY = y;
      cmd = "L";
    } else if (cmd === "m") {
      curX += x;
      curY += y;
      startX = curX;
      startY = curY;
      cmd = "l";
    } else if (cmd === "L") {
      recordSegment(curX, curY, x, y);
      curX = x;
      curY = y;
    } else if (cmd === "l") {
      const nx = curX + x;
      const ny = curY + y;
      recordSegment(curX, curY, nx, ny);
      curX = nx;
      curY = ny;
    }
  }

  const sig: ParsedPathSignature = {
    isLatticeMask: allLattice,
    lo,
    hi,
    edgeCount: allLattice ? maskEdgeCount : fallbackKeys.size,
    fallbackKeys: allLattice ? null : fallbackKeys,
  };

  if (parsedSignatureCache.size < 20000) {
    parsedSignatureCache.set(d, sig);
  }
  return sig;
}

function popcount32(x: number): number {
  let v = x >>> 0;
  v = v - ((v >>> 1) & 0x55555555);
  v = (v & 0x33333333) + ((v >>> 2) & 0x33333333);
  return (Math.imul((v + (v >>> 4)) & 0x0f0f0f0f, 0x01010101) >>> 24) & 0x3f;
}

/**
 * Computes structural similarity in [0, 1] between two octilinear SVG path
 * strings using undirected lattice edge Dice similarity.
 * Returns 1 for identical edge sets and 0 for disjoint edge sets.
 */
export function computePathSimilarity(pathA: string, pathB: string): number {
  if (pathA === pathB) return pathA.trim().length > 0 ? 1 : 0;
  const sigA = parsePathSignature(pathA);
  const sigB = parsePathSignature(pathB);
  const totalEdges = sigA.edgeCount + sigB.edgeCount;
  if (totalEdges === 0) return 0;

  if (sigA.isLatticeMask && sigB.isLatticeMask) {
    const shared = popcount32(sigA.lo & sigB.lo) + popcount32(sigA.hi & sigB.hi);
    return (2 * shared) / totalEdges;
  }

  const keysA = sigA.fallbackKeys ?? parseEdgeSetFallback(pathA);
  const keysB = sigB.fallbackKeys ?? parseEdgeSetFallback(pathB);
  let shared = 0;
  for (const key of keysA) {
    if (keysB.has(key)) shared++;
  }
  return (2 * shared) / (keysA.size + keysB.size);
}

function parseEdgeSetFallback(d: string): Set<string> {
  const sig = parsePathSignature(d);
  if (sig.fallbackKeys) return sig.fallbackKeys;
  const set = new Set<string>();
  for (const [key, bit] of EDGE_KEY_TO_BIT) {
    if (bit < 32 ? (sig.lo & (1 << bit)) !== 0 : (sig.hi & (1 << (bit - 32))) !== 0) {
      set.add(key);
    }
  }
  return set;
}

function pickWeightedNeighbor(
  current: number,
  visitedVertices: Set<number>,
  usedEdges: Set<string>,
  rand: () => number,
): number | null {
  const neighbors = ALL_OCTILINEAR_NEIGHBORS[current] ?? [];
  const freshVertexMoves: number[] = [];
  const unusedEdgeMoves: number[] = [];

  for (const next of neighbors) {
    const edge = canonicalEdgeKey(current, next);
    if (usedEdges.has(edge)) continue;
    unusedEdgeMoves.push(next);
    if (!visitedVertices.has(next)) {
      freshVertexMoves.push(next);
    }
  }

  const pool = freshVertexMoves.length > 0 ? freshVertexMoves : unusedEdgeMoves;
  if (pool.length === 0) return null;
  const idx = Math.floor(rand() * pool.length);
  return pool[idx] ?? null;
}

function generateOctilinearWalk(seedValue: number): {
  d: string;
  edgesCount: number;
  anchorPoint: LatticePoint;
  terminalPoint: LatticePoint;
} {
  const rand = mulberry32(seedValue);
  // Target 8-10 distinct edges across 1 primary walk + optional 1 secondary stroke
  // so 42-edge lattice yields >445M combinations with crisp visual readability.
  const targetEdges = 8 + Math.floor(rand() * 3);
  const usedEdges = new Set<string>();
  const visitedVertices = new Set<number>();

  let startVertex = Math.floor(rand() * 16);
  // Nudge slightly away from degenerate duplicate corners by mixing second draw
  startVertex = (startVertex + Math.floor(rand() * 4)) % 16;
  const firstPoint = toLatticePoint(startVertex % SEAL_GRID_SIZE, Math.floor(startVertex / SEAL_GRID_SIZE));
  visitedVertices.add(startVertex);

  const strokes: number[][] = [[startVertex]];
  let current = startVertex;

  for (let step = 0; step < targetEdges * 2 && usedEdges.size < targetEdges; step++) {
    const next = pickWeightedNeighbor(current, visitedVertices, usedEdges, rand);
    if (next !== null) {
      usedEdges.add(canonicalEdgeKey(current, next));
      visitedVertices.add(next);
      strokes[strokes.length - 1]?.push(next);
      current = next;

      // Occasional crisp pen-lift after at least 5 edges for structural glyph variety
      if (strokes.length === 1 && usedEdges.size >= 5 && usedEdges.size <= targetEdges - 2 && rand() < 0.34) {
        const jumpCandidates: number[] = [];
        for (let v = 0; v < 16; v++) {
          if (v !== current && !visitedVertices.has(v)) jumpCandidates.push(v);
        }
        if (jumpCandidates.length > 0) {
          const jumpStart = jumpCandidates[Math.floor(rand() * jumpCandidates.length)] ?? 0;
          visitedVertices.add(jumpStart);
          strokes.push([jumpStart]);
          current = jumpStart;
        }
      }
    } else {
      const altStarts: number[] = [];
      for (let v = 0; v < 16; v++) {
        if ((ALL_OCTILINEAR_NEIGHBORS[v] ?? []).some((n) => !usedEdges.has(canonicalEdgeKey(v, n)))) {
          altStarts.push(v);
        }
      }
      if (altStarts.length === 0) break;
      const newStart = altStarts[Math.floor(rand() * altStarts.length)] ?? 0;
      visitedVertices.add(newStart);
      strokes.push([newStart]);
      current = newStart;
    }
  }

  const segments: string[] = [];
  let lastVertex = startVertex;
  for (const stroke of strokes) {
    if (stroke.length < 2) continue;
    const head = stroke[0] ?? 0;
    const headPt = toLatticePoint(head % SEAL_GRID_SIZE, Math.floor(head / SEAL_GRID_SIZE));
    const parts = [`M ${headPt.x} ${headPt.y}`];
    for (let i = 1; i < stroke.length; i++) {
      const v = stroke[i] ?? 0;
      const pt = toLatticePoint(v % SEAL_GRID_SIZE, Math.floor(v / SEAL_GRID_SIZE));
      parts.push(`L ${pt.x} ${pt.y}`);
      lastVertex = v;
    }
    segments.push(parts.join(" "));
  }

  const terminalPoint = toLatticePoint(lastVertex % SEAL_GRID_SIZE, Math.floor(lastVertex / SEAL_GRID_SIZE));

  return {
    d: segments.join(" "),
    edgesCount: usedEdges.size,
    anchorPoint: firstPoint,
    terminalPoint,
  };
}

export function mintSeal(roleSlug: string, attempt = 0): MintedSeal {
  const { slug, seed } = normalizeSealSeed(roleSlug);
  const stateSeed = deriveSeedState(seed, attempt);
  const walk = generateOctilinearWalk(stateSeed);
  return {
    ...walk,
    callsign: deriveCallsign(slug),
    seed,
    slug,
  };
}

export function mintUniqueSeal(
  slug: string,
  existingPaths?: Iterable<string> | Set<string>,
): MintedSeal {
  const existing = existingPaths ? Array.from(existingPaths) : [];
  const existingSigs = existing.map((p) => parsePathSignature(p));

  const maxAttempts = 64;
  let bestCandidate: MintedSeal | null = null;
  let bestMaxSim = Number.POSITIVE_INFINITY;

  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const candidate = mintSeal(slug, attempt);
    if (existingSigs.length === 0) return candidate;

    const candSig = parsePathSignature(candidate.d);
    let maxSim = 0;
    let conflicted = false;

    for (let i = 0; i < existingSigs.length; i++) {
      const other = existingSigs[i];
      if (!other) continue;
      const total = candSig.edgeCount + other.edgeCount;
      if (total === 0) continue;

      let sim: number;
      if (candSig.isLatticeMask && other.isLatticeMask) {
        const shared = popcount32(candSig.lo & other.lo) + popcount32(candSig.hi & other.hi);
        sim = (2 * shared) / total;
      } else {
        const otherPath = existing[i] ?? "";
        sim = computePathSimilarity(candidate.d, otherPath);
      }

      if (sim > maxSim) maxSim = sim;
      if (sim >= SEAL_SIMILARITY_THRESHOLD) {
        conflicted = true;
        break;
      }
    }

    if (!conflicted) return candidate;
    if (maxSim < bestMaxSim) {
      bestMaxSim = maxSim;
      bestCandidate = candidate;
    }
  }

  return bestCandidate ?? mintSeal(slug, maxAttempts);
}
