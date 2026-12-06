import { describe, expect, setDefaultTimeout, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { DeltaCoalescer, type DeltaFlushBatch, type DeltaScheduler } from "../apps/web/src/client/deltaCoalescer";

setDefaultTimeout(30_000);

const ROOT = resolve(import.meta.dir, "..");
const TOKENS_CSS = readFileSync(resolve(ROOT, "apps/web/src/styles/tokens.css"), "utf8");
const APP_CSS = readFileSync(resolve(ROOT, "apps/web/src/styles/app.css"), "utf8");
const APP_TSX = readFileSync(resolve(ROOT, "apps/web/src/App.tsx"), "utf8");
const BOT_AVATARS_TSX = readFileSync(resolve(ROOT, "apps/web/src/components/BotAvatars.tsx"), "utf8");
const CHAT_TAB_TSX = readFileSync(resolve(ROOT, "apps/web/src/chat/ChatTab.tsx"), "utf8");
const BOT_CHAT_STREAM_TSX = readFileSync(resolve(ROOT, "apps/web/src/bots/BotChatStream.tsx"), "utf8");
const USE_BOT_FACTORY_TS = readFileSync(resolve(ROOT, "apps/web/src/client/useBotFactory.ts"), "utf8");

function createManualScheduler(): {
  scheduler: DeltaScheduler;
  tick: () => void;
  pendingCount: () => number;
  scheduleCalls: () => number;
  cancelCalls: () => number;
} {
  let nextId = 1;
  let scheduled = 0;
  let cancelled = 0;
  const queue = new Map<number, () => void>();
  return {
    scheduler: {
      schedule(cb) {
        const id = nextId++;
        scheduled += 1;
        queue.set(id, cb);
        return id;
      },
      cancel(handle) {
        cancelled += 1;
        queue.delete(handle);
      },
    },
    tick() {
      const entries = Array.from(queue.entries());
      queue.clear();
      for (const [, cb] of entries) {
        cb();
      }
    },
    pendingCount: () => queue.size,
    scheduleCalls: () => scheduled,
    cancelCalls: () => cancelled,
  };
}

describe("Phase P8 — Radii ladder, Visual Calm motion, G-02 single safety target, G-05 delta coalescing & a11y", () => {
  test("G-05 benchmark: DeltaCoalescer collapses 200 rapid token chunks into 1 state flush (99.5% commit reduction)", () => {
    const manual = createManualScheduler();
    const batches: DeltaFlushBatch[] = [];
    const coalescer = new DeltaCoalescer((batch) => batches.push(batch), manual.scheduler);

    const chunkCount = 200;
    for (let i = 0; i < chunkCount; i++) {
      coalescer.pushChatText(`tok${i} `);
      coalescer.pushChatThought(`t${i}`);
      coalescer.pushBotText("bot-1", `b${i}`);
      coalescer.pushBotThought("bot-2", `bt${i}`);
    }

    // Before the frame fires, 800 inbound WS chunks scheduled exactly 1 frame callback.
    expect(manual.scheduleCalls()).toBe(1);
    expect(manual.pendingCount()).toBe(1);
    expect(batches.length).toBe(0);

    manual.tick();

    expect(batches.length).toBe(1);
    expect(batches[0]?.chatText).toBe(Array.from({ length: chunkCount }, (_, i) => `tok${i} `).join(""));
    expect(batches[0]?.chatThought).toBe(Array.from({ length: chunkCount }, (_, i) => `t${i}`).join(""));
    expect(batches[0]?.botText["bot-1"]).toBe(Array.from({ length: chunkCount }, (_, i) => `b${i}`).join(""));
    expect(batches[0]?.botThought["bot-2"]).toBe(Array.from({ length: chunkCount }, (_, i) => `bt${i}`).join(""));

    // Subsequent empty tick emits nothing.
    manual.tick();
    expect(batches.length).toBe(1);
  });

  test("G-05 race safety: clearChat and clearBot discard buffered deltas before frame flush so stale text never resurrects", () => {
    const manual = createManualScheduler();
    const batches: DeltaFlushBatch[] = [];
    const coalescer = new DeltaCoalescer((batch) => batches.push(batch), manual.scheduler);

    coalescer.pushChatText("partial answer");
    coalescer.pushChatThought("partial thought");
    coalescer.pushBotText("bot-a", "stale bot text");
    coalescer.pushBotThought("bot-a", "stale bot thought");
    coalescer.pushBotText("bot-b", "still streaming");

    // Final messages commit for Main Chat and bot-a before the rAF fires.
    coalescer.clearChat();
    coalescer.clearBot("bot-a", "all");

    manual.tick();

    expect(batches.length).toBe(1);
    expect(batches[0]?.chatText).toBe("");
    expect(batches[0]?.chatThought).toBe("");
    expect(batches[0]?.botText["bot-a"]).toBeUndefined();
    expect(batches[0]?.botThought["bot-a"]).toBeUndefined();
    expect(batches[0]?.botText["bot-b"]).toBe("still streaming");

    // Partial thought commit preserves pending bot message text.
    coalescer.pushBotText("bot-c", "answer chunk");
    coalescer.pushBotThought("bot-c", "thought chunk");
    coalescer.clearBot("bot-c", "thought");
    manual.tick();

    expect(batches.length).toBe(2);
    expect(batches[1]?.botThought["bot-c"]).toBeUndefined();
    expect(batches[1]?.botText["bot-c"]).toBe("answer chunk");

    // cancel() aborts pending scheduled frame cleanly.
    coalescer.pushChatText("aborted");
    expect(manual.pendingCount()).toBe(1);
    coalescer.cancel();
    expect(manual.cancelCalls()).toBe(1);
    manual.tick();
    expect(batches.length).toBe(2);
  });

  test("G-05 wiring: useBotFactory routes chat and timeline deltas through DeltaCoalescer and cancels on close/unmount", () => {
    expect(USE_BOT_FACTORY_TS).toContain('import { DeltaCoalescer } from "./deltaCoalescer"');
    expect(USE_BOT_FACTORY_TS).toContain("deltaCoalescer.pushChatText(");
    expect(USE_BOT_FACTORY_TS).toContain("deltaCoalescer.pushChatThought(");
    expect(USE_BOT_FACTORY_TS).toContain("deltaCoalescer.clearChat()");
    expect(USE_BOT_FACTORY_TS).toContain("deltaCoalescer.pushBotText(");
    expect(USE_BOT_FACTORY_TS).toContain("deltaCoalescer.pushBotThought(");
    expect(USE_BOT_FACTORY_TS).toContain('deltaCoalescer.clearBot(agentId, "all")');
    expect(USE_BOT_FACTORY_TS).toContain('deltaCoalescer.clearBot(agentId, "thought")');
    expect(USE_BOT_FACTORY_TS).toContain("deltaCoalescer.cancel()");
  });

  test("P8 radii ladder: defines container (22px), card (20px), control (12px) while preserving --radius-md (8px) for 32px rail icons", () => {
    expect(TOKENS_CSS).toContain("--radius-md: 8px;");
    expect(TOKENS_CSS).toContain("--radius-control: 12px;");
    expect(TOKENS_CSS).toContain("--radius-card: 20px;");
    expect(TOKENS_CSS).toContain("--radius-container: 22px;");

    expect(APP_CSS).toMatch(/\.pc-card\s*\{[^}]*border-radius:\s*var\(--radius-card\)/);
    expect(APP_CSS).toMatch(/\.modal-card\s*\{[^}]*border-radius:\s*var\(--radius-container\)/);
    expect(APP_CSS).toMatch(/\.escalation-card\s*\{[^}]*border-radius:\s*var\(--radius-control\)/);
  });

  test("G-04 Visual Calm: idle bot avatars have zero unconditional animation or will-change; motion is strictly active/hover-gated and respects reduced motion", () => {
    const eyeGroupBlock = APP_CSS.match(/\.bear-eye-group\s*\{([^}]*)\}/)?.[1] ?? "";
    const eyeGlanceBlock = APP_CSS.match(/\.bear-eye-glance\s*\{([^}]*)\}/)?.[1] ?? "";
    const shadesGleamBlock = APP_CSS.match(/\.bear-shades-gleam\s*\{([^}]*)\}/)?.[1] ?? "";

    expect(eyeGroupBlock).not.toContain("animation:");
    expect(eyeGroupBlock).not.toContain("will-change:");
    expect(eyeGlanceBlock).not.toContain("animation:");
    expect(eyeGlanceBlock).not.toContain("will-change:");
    expect(shadesGleamBlock).not.toContain("animation:");
    expect(shadesGleamBlock).not.toContain("will-change:");

    // Active/working/hover selectors activate motion.
    expect(APP_CSS).toContain('.bear-avatar-wrap[data-status="working"] .bear-eye-group');
    expect(APP_CSS).toContain('.bear-avatar-wrap[data-active="true"] .bear-eye-group');
    expect(APP_CSS).toContain(".bear-avatar-wrap:hover .bear-eye-group");
    expect(BOT_AVATARS_TSX).toContain('data-active={active ? "true" : "false"}');

    // Reduced-motion guardrail overrides higher-specificity active rules.
    const reducedBlock = APP_CSS.match(/@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{([\s\S]*?)\n\}/)?.[1] ?? "";
    expect(reducedBlock).toContain(".bear-avatar-wrap .bear-eye-group");
    expect(reducedBlock).toContain("animation: none !important;");
  });

  test("G-02 & accessibility: removes duplicate unlabeled safety-controls from App topbar and adds polite live log regions to chat streams", () => {
    expect(APP_TSX).not.toContain("safety-controls");
    expect(APP_CSS).not.toContain(".safety-controls");

    // The stream is a log region and stays silent: streaming tokens must not re-announce per chunk.
    const chatStreamTag = CHAT_TAB_TSX.match(/<div\b[^>]*\bclassName="chat-stream"[^>]*>/)?.[0] ?? "";
    expect(chatStreamTag).not.toBe("");
    expect(chatStreamTag).toContain('role="log"');
    expect(chatStreamTag).not.toContain('aria-live="polite"');
    expect(chatStreamTag).not.toContain('aria-relevant="additions text"');

    // One dedicated polite status region carries milestones instead.
    expect(CHAT_TAB_TSX).toContain('className="sr-only chat-status-announcer"');
    expect(CHAT_TAB_TSX).toMatch(/role="status"[\s\S]*?aria-live="polite"[\s\S]*?aria-atomic="true"/);
    expect(BOT_CHAT_STREAM_TSX).toContain('className="bcs-root" role="log" aria-live="polite" aria-relevant="additions text"');
  });
});
