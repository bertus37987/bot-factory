import { describe, expect, it } from "bun:test";
import type { SealOrder } from "../packages/shared/src/types";
import {
  computePathSimilarity,
  deriveCallsign,
  mintSeal,
  mintUniqueSeal,
  resolveSealOrder,
  SEAL_ORDER_META,
  SEAL_SIMILARITY_THRESHOLD,
} from "../apps/web/src/components/seals/mintSeal";

const VALID_SVG_PATH_RE = /^M \d+ \d+(?: [ML] \d+ \d+)+$/;

function buildSyntheticSlugs(count: number): string[] {
  const domains = [
    "systems",
    "kernel",
    "ui",
    "compiler",
    "storage",
    "crypto",
    "render",
    "mesh",
    "audio",
    "policy",
    "router",
    "verifier",
    "planner",
    "research",
    "telemetry",
    "scheduler",
  ];
  const roles = [
    "architect",
    "builder",
    "auditor",
    "specialist",
    "operator",
    "synthesizer",
    "reviewer",
    "sentinel",
    "scout",
    "artisan",
  ];
  const slugs: string[] = [];
  for (let i = 0; i < count; i++) {
    const domain = domains[i % domains.length] ?? "systems";
    const role = roles[Math.floor(i / domains.length) % roles.length] ?? "builder";
    slugs.push(`${domain}-${role}-${i.toString(36)}-${i}`);
  }
  return slugs;
}

describe("Obsidian Sigil Seal Minter — 10k Golden Suite", () => {
  const slugs = buildSyntheticSlugs(10_000);

  it("mints 10,000 synthetic role slugs with byte-identical determinism and valid SVG path geometry", () => {
    const mintedFirst = slugs.map((slug) => mintSeal(slug));
    const mintedSecond = slugs.map((slug) => mintSeal(slug));

    for (let i = 0; i < slugs.length; i++) {
      const a = mintedFirst[i];
      const b = mintedSecond[i];
      expect(a).toBeDefined();
      expect(b).toBeDefined();
      if (!a || !b) continue;

      // Byte-identical determinism across repeated minting
      expect(a.d).toBe(b.d);
      expect(JSON.stringify(a)).toBe(JSON.stringify(b));

      // Normalized prefix determinism
      const prefixed = mintSeal(`seal/v1:${slugs[i]}`);
      expect(prefixed.d).toBe(a.d);

      // Valid non-empty octilinear SVG path d string and 4x4 lattice bounds [10..22]
      expect(a.d.length).toBeGreaterThan(10);
      expect(VALID_SVG_PATH_RE.test(a.d)).toBe(true);
      expect(a.edgesCount).toBeGreaterThanOrEqual(6);
      expect(a.anchorPoint.x).toBeGreaterThanOrEqual(10);
      expect(a.anchorPoint.x).toBeLessThanOrEqual(22);
      expect(a.anchorPoint.y).toBeGreaterThanOrEqual(10);
      expect(a.anchorPoint.y).toBeLessThanOrEqual(22);
      expect(a.terminalPoint.x).toBeGreaterThanOrEqual(10);
      expect(a.terminalPoint.x).toBeLessThanOrEqual(22);
      expect(a.terminalPoint.y).toBeGreaterThanOrEqual(10);
      expect(a.terminalPoint.y).toBeLessThanOrEqual(22);
      expect(a.callsign).toMatch(/^[A-Z0-9]{2}$/);
    }

    expect(deriveCallsign("Main Agent")).toBe("MA");
    expect(deriveCallsign("Verifier")).toBe("VR");
  });

  it("achieves >= 99.98% pairwise structural dissimilarity (< 0.85) across 10,000 minted seals", () => {
    const paths = slugs.map((slug) => mintSeal(slug).d);
    const totalSlugs = paths.length;
    expect(totalSlugs).toBe(10_000);

    // Evaluate 100,000 deterministic cross-index pairs spanning all 10,000 minted paths
    const strides = [1, 7, 31, 97, 251, 509, 1021, 2039, 4093, 7919];
    let totalPairs = 0;
    let belowThreshold = 0;

    for (let i = 0; i < totalSlugs; i++) {
      const pathA = paths[i] ?? "";
      for (const stride of strides) {
        const j = (i + stride) % totalSlugs;
        if (j === i) continue;
        const pathB = paths[j] ?? "";
        const sim = computePathSimilarity(pathA, pathB);
        totalPairs++;
        if (sim < SEAL_SIMILARITY_THRESHOLD) {
          belowThreshold++;
        }
      }
    }

    expect(totalPairs).toBe(100_000);
    const passRate = belowThreshold / totalPairs;
    expect(passRate).toBeGreaterThanOrEqual(0.9998);
  });

  it("mintUniqueSeal avoids collisions against existing minted paths", () => {
    const existing = new Set<string>();
    const batch = slugs.slice(0, 250);

    for (const slug of batch) {
      const minted = mintUniqueSeal(slug, existing);
      expect(VALID_SVG_PATH_RE.test(minted.d)).toBe(true);
      for (const prev of existing) {
        expect(computePathSimilarity(minted.d, prev)).toBeLessThan(SEAL_SIMILARITY_THRESHOLD);
      }
      existing.add(minted.d);
    }

    // Force an explicit collision on attempt 0 and verify mintUniqueSeal rotates cleanly
    const base = mintSeal("forced-collision-specialist");
    const resolved = mintUniqueSeal("forced-collision-specialist", new Set([base.d]));
    expect(resolved.d).not.toBe(base.d);
    expect(computePathSimilarity(resolved.d, base.d)).toBeLessThan(SEAL_SIMILARITY_THRESHOLD);
  });

  it("maps agent scopes and overrides accurately to the 4 Seal Orders (nous, octal, round, draft)", () => {
    const orders: SealOrder[] = ["nous", "octal", "round", "draft"];
    for (const order of orders) {
      expect(SEAL_ORDER_META[order]).toBeDefined();
      expect(SEAL_ORDER_META[order].label.length).toBeGreaterThan(0);
    }

    expect(resolveSealOrder({ scope: "global", name: "Main Agent", model: "claude" })).toBe("nous");
    expect(resolveSealOrder({ scope: "project", name: "Chief", model: "gpt-5" })).toBe("octal");
    expect(resolveSealOrder({ scope: "peer", name: "Builder", model: "gpt-5" })).toBe("round");
    expect(resolveSealOrder({ scope: "verifier", name: "Inspector", model: "gemini" })).toBe("round");
    expect(resolveSealOrder({ scope: "sidekick", name: "Cub", model: "haiku" })).toBe("draft");

    for (const order of orders) {
      expect(
        resolveSealOrder({ scope: "peer", name: "Override", model: "m", sealOrder: order }),
      ).toBe(order);
    }
  });
});
