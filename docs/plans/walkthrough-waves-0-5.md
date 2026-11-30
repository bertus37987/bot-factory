# Bot-Factory Production Build Walkthrough (Waves 0–5)

**Repository:** [bot-factory](file:///C:/Users/willy/source/repos/bot-factory)
**Branch:** `feat/vanta-omarchy-unified` (6 clean local commits, no remote push)
**Final Verification (`bun run check`):**
- `bun run typecheck`: **exit 0** (`packages/shared`, `apps/daemon`, `apps/web`, `tests`)
- `bun run lint` (`biome check --error-on-warnings`): **195 files checked, 0 errors/warnings**
- `bun run build:web` (`vite build`): **clean production bundle**, zero `zod-vendor` leak, zero `data-bf-src` leak
- `bun test tests`: **128 pass, 0 fail** (`203,124` assertions across `22` test files)

---

## Commit Ledger (Waves 0–5)

| Wave | Commit | Scope | Tests Passing |
| :--- | :--- | :--- | :--- |
| **Wave 0** | `251e203` | P0 fixes (`A2`/`A3`/`A8`/`A10`/`B3`), `packages/shared` types/schemas split, 5 Windows security & Win32 Job Object fixes | `88 / 88` |
| **Wave 1** | `d858944` | Schema v6, Cordis `DaemonKernel`, Cost Ledger, Durable Escalations (`DecisionReport` + cross-family 2nd opinion), Scheduler, Fenced Task Leases, 4-Tier Crews & Quick Lane | `96 / 96` |
| **Wave 2** | `6a982bc` | Topology B Engraved Vanta Plate × Floating Leica Glass UI (`<=3` `backdrop-filter` layers), OFL-1.1 typography, Track 08 Obsidian Sigil Seals (`>=24px`, `TeamCrest`, 7-state ring), `Ctrl+Enter` composer, `NeedsYouRangefinder` | `100 / 100` |
| **Wave 3** | `915c494` | Track 05 Streamed-CDP Preview, `agent-browser@0.45.0`, dev-only `@bot-factory/preview-inspector` (`data-bf-src`), 0ms What-If & 7 verification gates, Multi-Image Runtimes & Blind Visual Verifier | `105 / 105` |
| **Wave 4** | `0a3b3e9` | Unified `ToolRegistry`, hard-budgeted read-only `bf_codemode_query` (`@opencode/codemode@2.4.2`), native `bf-skill` v1 Scanner/Registry/Matcher/Forge with frozen-prefix SHA-256 invariance, Skill Studio UI | `118 / 118` |
| **Wave 5** | `620ef25` | `SandboxProvider` (Tier 0 Hardened, WSL2/Docker, Android AVD, MXC/MicroVM contracts), Loopback Egress Proxy & Credential Broker, Telegram signed-nonce notifier, Tailscale Serve proxy trust, `/m` Mobile Review PWA, Thin Tauri v2 shell, `DreamingWorker` & HTIR `CanaryHarness` | `128 / 128` |

---

## Live Browser Verification Evidence

````carousel
![Wave 2 Desktop Studio — Vanta Plate, Leica Glass & Obsidian Sigil Seals](C:/Users/willy/.gemini/antigravity/brain/1ab48c5a-a51d-4a89-8b16-02beb287a531/browser_evidence/2e3d4cc9-4864-4879-b601-1037afadf908/final_step_38.png)
<!-- slide -->
![Wave 3 Streamed-CDP Visual Edit Drawer & Timestamped Visual Assertion Checklist](C:/Users/willy/.gemini/antigravity/brain/1ab48c5a-a51d-4a89-8b16-02beb287a531/browser_evidence/4bf58d83-7680-4063-85ab-6d870d3f59fe/final_step_65.png)
<!-- slide -->
![Wave 5 Mobile Review PWA (/m at 390×844, zero horizontal overflow)](C:/Users/willy/.gemini/antigravity/brain/1ab48c5a-a51d-4a89-8b16-02beb287a531/browser_evidence/4491e9e1-852e-4a04-ae1b-7ea1809b4202/final_step_20.png)
````

---

## Key Modules Delivered

- **Windows & Process Hardening:** [worktrees.ts](file:///C:/Users/willy/source/repos/bot-factory/apps/daemon/src/git/worktrees.ts), [processTree.ts](file:///C:/Users/willy/source/repos/bot-factory/apps/daemon/src/utils/processTree.ts), [winSpawn.ts](file:///C:/Users/willy/source/repos/bot-factory/apps/daemon/src/utils/winSpawn.ts), [doctor.ts](file:///C:/Users/willy/source/repos/bot-factory/apps/daemon/src/cli/doctor.ts)
- **Control-Plane Spine & Kernel:** [kernel.ts](file:///C:/Users/willy/source/repos/bot-factory/apps/daemon/src/kernel/kernel.ts), [costLedgerService.ts](file:///C:/Users/willy/source/repos/bot-factory/apps/daemon/src/cost/costLedgerService.ts), [escalationService.ts](file:///C:/Users/willy/source/repos/bot-factory/apps/daemon/src/escalations/escalationService.ts), [schedulerService.ts](file:///C:/Users/willy/source/repos/bot-factory/apps/daemon/src/scheduler/schedulerService.ts), [taskLeaseManager.ts](file:///C:/Users/willy/source/repos/bot-factory/apps/daemon/src/orchestration/taskLeaseManager.ts)
- **Topology B UI & Obsidian Sigils:** [nous-glass-tokens.css](file:///C:/Users/willy/source/repos/bot-factory/apps/web/src/styles/nous-glass-tokens.css), [BotSeal.tsx](file:///C:/Users/willy/source/repos/bot-factory/apps/web/src/components/seals/BotSeal.tsx), [BotProfileDrawer.tsx](file:///C:/Users/willy/source/repos/bot-factory/apps/web/src/components/seals/BotProfileDrawer.tsx), [NeedsYouRangefinder.tsx](file:///C:/Users/willy/source/repos/bot-factory/apps/web/src/components/NeedsYouRangefinder.tsx)
- **Visual Testing & Click-to-Edit (Track 05):** [vite.ts](file:///C:/Users/willy/source/repos/bot-factory/packages/preview-inspector/vite.ts), [previewService.ts](file:///C:/Users/willy/source/repos/bot-factory/apps/daemon/src/preview/previewService.ts), [cdpStreamBridge.ts](file:///C:/Users/willy/source/repos/bot-factory/apps/daemon/src/preview/cdpStreamBridge.ts), [visualQaRunner.ts](file:///C:/Users/willy/source/repos/bot-factory/apps/daemon/src/preview/visualQaRunner.ts), [VisualEditDrawer.tsx](file:///C:/Users/willy/source/repos/bot-factory/apps/web/src/preview/VisualEditDrawer.tsx)
- **CodeMode & Native Skill Forge:** [toolRegistry.ts](file:///C:/Users/willy/source/repos/bot-factory/apps/daemon/src/tools/toolRegistry.ts), [codeModeGateway.ts](file:///C:/Users/willy/source/repos/bot-factory/apps/daemon/src/tools/codeModeGateway.ts), [skillScanner.ts](file:///C:/Users/willy/source/repos/bot-factory/apps/daemon/src/skills/skillScanner.ts), [skillRegistry.ts](file:///C:/Users/willy/source/repos/bot-factory/apps/daemon/src/skills/skillRegistry.ts), [skillForge.ts](file:///C:/Users/willy/source/repos/bot-factory/apps/daemon/src/skills/skillForge.ts), [SkillStudio.tsx](file:///C:/Users/willy/source/repos/bot-factory/apps/web/src/components/SkillStudio.tsx)
- **Sandbox, Remote Supervision, Desktop Shell & Diagnostics:** [sandbox/index.ts](file:///C:/Users/willy/source/repos/bot-factory/apps/daemon/src/sandbox/index.ts), [egressProxy.ts](file:///C:/Users/willy/source/repos/bot-factory/apps/daemon/src/sandbox/egressProxy.ts), [credentialBroker.ts](file:///C:/Users/willy/source/repos/bot-factory/apps/daemon/src/sandbox/credentialBroker.ts), [telegramNotifier.ts](file:///C:/Users/willy/source/repos/bot-factory/apps/daemon/src/remote/telegramNotifier.ts), [MobileReviewApp.tsx](file:///C:/Users/willy/source/repos/bot-factory/apps/web/src/mobile/MobileReviewApp.tsx), [tauri.conf.json](file:///C:/Users/willy/source/repos/bot-factory/apps/desktop/src-tauri/tauri.conf.json), [dreamingWorker.ts](file:///C:/Users/willy/source/repos/bot-factory/apps/daemon/src/memory/dreamingWorker.ts), [canaryHarness.ts](file:///C:/Users/willy/source/repos/bot-factory/apps/daemon/src/diagnostics/canaryHarness.ts)

> [!NOTE]
> `apps/desktop/src-tauri/` was authored and validated against Tauri v2 JSON schema (`tauri.conf.json`) and MIT/Apache-2.0 Cargo dependencies; `cargo`/`rustc` is not installed on this Windows host, so native Rust compilation was not executed locally.
