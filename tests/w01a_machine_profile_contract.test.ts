import { afterEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MachineProfileResponseSchema, MachineProfileSchema } from "@bot-factory/shared";
import { startBotFactoryDaemon, type BotFactoryApp } from "../apps/daemon/src/index";

setDefaultTimeout(30_000);

const tempDirs: string[] = [];
const apps: BotFactoryApp[] = [];

function makeTempDir(prefix = "bf-w01a-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (apps.length > 0) {
    try {
      apps.pop()?.stop();
    } catch {
      // ignore teardown errors
    }
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (!dir) continue;
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Windows handle release delay
    }
  }
});

describe("W0.1a — MachineProfile has exactly one field contract", () => {
  it("serves /api/system/profile in the shared schema shape with no undefined fields", async () => {
    const rootDir = makeTempDir();
    const app = await startBotFactoryDaemon({ rootDir, port: 0 });
    apps.push(app);
    const token = readFileSync(join(rootDir, "system", ".daemon-token"), "utf8").trim();

    const res = await fetch(`http://127.0.0.1:${app.port}/api/system/profile`, {
      headers: { "x-bf-token": token },
    });
    expect(res.status).toBe(200);

    // No cast: the schema validates the live HTTP body. A field the daemon stops
    // sending (or renames) fails here rather than rendering as "undefined GB RAM".
    const parsed = MachineProfileResponseSchema.safeParse(await res.json());
    expect(parsed.success).toBe(true);
    if (!parsed.success) return;

    const profile = parsed.data.profile;
    expect(profile.schemaVersion).toBe(1);
    expect(profile.host.totalRamGb).toBeGreaterThan(0);
    expect(profile.host.cpuCount).toBeGreaterThan(0);
    expect(profile.host.platform.length).toBeGreaterThan(0);
    expect(profile.recommendations.maxConcurrentPeers).toBeGreaterThan(0);
    expect(profile.recommendations.maxSubagentsPerPeer).toBeGreaterThan(0);
    expect(profile.recommendations.rationale.length).toBeGreaterThan(0);
    expect(profile.harnesses.length).toBeGreaterThanOrEqual(8);

    // Every harness entry carries the resolved path field the Studio reads.
    for (const harness of profile.harnesses) {
      expect(typeof harness.installed).toBe("boolean");
      expect(harness.resolvedPath === null || typeof harness.resolvedPath === "string").toBe(true);
      expect(harness.category === "acp_cli" || harness.category === "toolchain").toBe(true);
    }

    // The persisted profile.json is the same contract, so a restart reads back
    // exactly what the API serves.
    const persisted = MachineProfileSchema.safeParse(
      JSON.parse(readFileSync(join(rootDir, "system", "profile.json"), "utf8")),
    );
    expect(persisted.success).toBe(true);
  });

  it("rejects the retired onboarding field names", () => {
    const legacy = {
      profile: {
        schemaVersion: 1,
        probedAt: new Date().toISOString(),
        // The names the onboarding wizard used to read before the contract existed.
        host: { platform: "win32", arch: "x64", osRelease: "10.0", cpuCount: 8, totalMemoryGb: 16 },
        recommendations: {
          maxConcurrentPeers: 4,
          maxSubagentsPerPeer: 2,
          tier: "standard",
          rationale: "4 peers",
        },
        harnesses: [
          {
            id: "claude",
            label: "Claude Code CLI",
            command: "claude",
            category: "acp_cli",
            installed: true,
            binaryPath: "/usr/bin/claude",
          },
        ],
        providers: [],
      },
      firstRun: true,
    };

    const parsed = MachineProfileResponseSchema.safeParse(legacy);
    expect(parsed.success).toBe(false);
    if (parsed.success) return;
    const paths = parsed.error.issues.map((issue) => issue.path.join("."));
    expect(paths.some((p) => p.endsWith("totalRamGb"))).toBe(true);
    expect(paths.some((p) => p.endsWith("resolvedPath"))).toBe(true);
  });
});
