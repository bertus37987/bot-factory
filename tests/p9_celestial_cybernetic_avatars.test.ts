import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  CELESTIAL_ARCHETYPES,
  mapAgentStatusToBearStatus,
  mapAgentStatusToCelestialStatus,
  ROLE_META,
  resolveBotRole,
  type BotRoleKind,
} from "../apps/web/src/components/celestialMeta";

setDefaultTimeout(30_000);

const REPO_ROOT = join(import.meta.dir, "..");
const ALL_ROLES: BotRoleKind[] = [
  "orchestrator",
  "team_lead",
  "builder",
  "artist_3d",
  "research",
  "verifier",
  "cub",
];

describe("Phase P9 — 3D Animated Celestial Cybernetic Bot Avatars", () => {
  it("maps every BotRoleKind to a distinct real celestial body and cybernetic accessory with zero bear PNG imports", () => {
    const src = readFileSync(join(REPO_ROOT, "apps/web/src/components/BotAvatars.tsx"), "utf8");
    expect(src).not.toMatch(/bear-[a-z-]+\.png/i);
    expect(src).not.toContain("eyeAnchors.json");

    const bodies = new Set(ALL_ROLES.map((r) => CELESTIAL_ARCHETYPES[r].body));
    const accessories = new Set(ALL_ROLES.map((r) => CELESTIAL_ARCHETYPES[r].accessory));
    expect(bodies.size).toBe(ALL_ROLES.length);
    expect(accessories.size).toBe(ALL_ROLES.length);

    expect(CELESTIAL_ARCHETYPES.orchestrator.body).toBe("sun");
    expect(CELESTIAL_ARCHETYPES.artist_3d.body).toBe("earth");
    expect(CELESTIAL_ARCHETYPES.builder.body).toBe("mars");
    expect(CELESTIAL_ARCHETYPES.cub.body).toBe("moon");
    expect(CELESTIAL_ARCHETYPES.verifier.body).toBe("meteorite");
    expect(CELESTIAL_ARCHETYPES.team_lead.body).toBe("jupiter");
    expect(CELESTIAL_ARCHETYPES.research.body).toBe("saturn");

    for (const role of ALL_ROLES) {
      expect(ROLE_META[role].celestialBody).toBe(CELESTIAL_ARCHETYPES[role].body);
      expect(ROLE_META[role].celestialLabel.length).toBeGreaterThan(2);
      expect(ROLE_META[role].accessoryLabel.length).toBeGreaterThan(2);
      expect(ROLE_META[role].visorLabel.length).toBeGreaterThan(2);
    }
  });

  it("resolves bot scopes and specialist handles to expected celestial archetypes", () => {
    expect(resolveBotRole({ scope: "global", name: "Main", model: "gpt" }).celestialBody).toBe("sun");
    expect(resolveBotRole({ scope: "project", name: "Lead", model: "gpt" }).celestialBody).toBe("jupiter");
    expect(resolveBotRole({ scope: "verifier", name: "QA", model: "claude" }).celestialBody).toBe("meteorite");
    expect(resolveBotRole({ scope: "sidekick", name: "Helper", model: "mini" }).celestialBody).toBe("moon");
    expect(resolveBotRole({ scope: "peer", name: "UI-Designer", model: "gpt" }).celestialBody).toBe("earth");
    expect(resolveBotRole({ scope: "peer", name: "Forge-Backend", model: "gpt" }).celestialBody).toBe("mars");
    expect(resolveBotRole({ scope: "peer", name: "Scout-Research", model: "gpt" }).celestialBody).toBe("saturn");

    expect(mapAgentStatusToCelestialStatus("working")).toBe("working");
    expect(mapAgentStatusToCelestialStatus("waiting_review")).toBe("waiting");
    expect(mapAgentStatusToCelestialStatus("requires_action")).toBe("waiting");
    expect(mapAgentStatusToCelestialStatus("error")).toBe("error");
    expect(mapAgentStatusToCelestialStatus("idle", false)).toBe("idle");
    expect(mapAgentStatusToBearStatus).toBe(mapAgentStatusToCelestialStatus);
  });

  it("renders dual-layer SVG structure (celestial body + visor/cyber glasses + ocular optics + role accessories)", () => {
    const src = readFileSync(join(REPO_ROOT, "apps/web/src/components/BotAvatars.tsx"), "utf8");
    expect(src).toContain("celestial-avatar-wrap");
    expect(src).toContain("celestial-avatar-svg");
    expect(src).toContain("celestial-visor-rig");
    expect(src).toContain("celestial-visor-scan");
    expect(src).toContain("celestial-accessory-layer");
    expect(src).toContain("celestial-orbit-ring");
    expect(src).toContain("celestial-antenna-pulse");
    expect(src).toContain("celestial-eye-group");
    expect(src).toContain("celestial-eye-glance");
    expect(src).toContain("celestial-eye-happy");
    expect(src).toContain("celestial-eye-error");
    expect(src).toContain('data-celestial={archetype.body}');
    expect(src).toContain('data-accessory={archetype.accessory}');
    expect(src).toContain("export const BearAvatar = BotAvatar;");
    // Every celestial body has dedicated geological/atmospheric rendering
    for (const body of ["sun", "jupiter", "mars", "earth", "saturn", "meteorite", "moon"]) {
      expect(src).toContain(`"${body}"`);
    }
  });

  it("enforces Visual Calm Discipline in CSS and !important reduced-motion override, with lazy 3D Hero Stage", () => {
    const css = readFileSync(join(REPO_ROOT, "apps/web/src/styles/app.css"), "utf8");

    // Idle elements must default to animation: none and will-change: auto
    expect(css).toMatch(/\.celestial-eye-group[\s\S]*?animation:\s*none;\s*will-change:\s*auto;/);
    // Active motion scoped to working / waiting / hover / focus-visible
    expect(css).toContain('.celestial-avatar-wrap[data-status="working"] .celestial-visor-scan');
    expect(css).toContain('.celestial-avatar-wrap[data-status="working"] .celestial-orbit-ring');
    expect(css).toContain('.celestial-avatar-wrap[data-status="waiting"] .celestial-visor-frame');
    // Reduced-motion override kills all animations with !important
    const reducedBlockMatch = css.match(/@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{[\s\S]*?\}\s*$/);
    expect(reducedBlockMatch).not.toBeNull();
    const reducedBlock = reducedBlockMatch?.[0] ?? "";
    expect(reducedBlock).toContain(".celestial-avatar-wrap .celestial-visor-scan");
    expect(reducedBlock).toContain(".celestial-avatar-wrap .celestial-orbit-ring");
    expect(reducedBlock).toContain("animation: none !important;");

    // App.tsx must NOT eagerly import Three.js / CelestialHeroStage (0% idle GPU)
    const appSrc = readFileSync(join(REPO_ROOT, "apps/web/src/App.tsx"), "utf8");
    expect(appSrc).not.toContain("CelestialHeroStage");
    expect(appSrc).not.toContain('from "three"');

    // BotSpawnModal and BotsTab lazy-load CelestialHeroStage on demand
    const spawnSrc = readFileSync(join(REPO_ROOT, "apps/web/src/studio/BotSpawnModal.tsx"), "utf8");
    const botsSrc = readFileSync(join(REPO_ROOT, "apps/web/src/bots/BotsTab.tsx"), "utf8");
    expect(spawnSrc).toContain('lazy(() => import("../components/CelestialHeroStage"))');
    expect(botsSrc).toContain('lazy(() => import("../components/CelestialHeroStage"))');

    // CelestialHeroStage has strict cleanup, visibility pause, and WebGL fallback
    const heroSrc = readFileSync(join(REPO_ROOT, "apps/web/src/components/CelestialHeroStage.tsx"), "utf8");
    expect(heroSrc).toContain("renderer?.dispose()");
    expect(heroSrc).toContain("visibilitychange");
    expect(heroSrc).toContain("setWebglFailed(true)");
    expect(heroSrc).toContain("celestial-hero-fallback");
  });
});
