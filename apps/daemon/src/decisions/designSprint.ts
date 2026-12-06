import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { ChoiceCardOption, ChoiceCardRecord, DesignSprintStep } from "@bot-factory/shared";

/* --------------------------------------------------------------------------
 * Phase P10 — Guided Design System Sprint & Repo-Native Token/Decision Writer
 *
 * 5 sequential interactive widget rounds:
 *   1. layout      (Layout & Navigation Shell)
 *   2. typography  (Typography & Scale)
 *   3. surfaces    (Surfaces, Glass & Borders)
 *   4. buttons     (Buttons & Input Controls)
 *   5. data        (Data Visualization & Cards)
 *
 * Locking choices persists DEC-NNN entries into .botfactory/decisions.json
 * and Plan.md, and completing all 5 rounds compiles .botfactory/design-tokens.css
 * and .botfactory/design-tokens.json directly in the project repository.
 * ------------------------------------------------------------------------ */

export const DESIGN_SPRINT_STEPS: readonly DesignSprintStep[] = [
  "layout",
  "typography",
  "surfaces",
  "buttons",
  "data",
] as const;

export interface SprintRoundTemplate {
  step: DesignSprintStep;
  stepIndex: number;
  totalSteps: number;
  title: string;
  prompt: string;
  category: string;
  options: ChoiceCardOption[];
}

const SPRINT_TEMPLATES: Record<DesignSprintStep, Omit<SprintRoundTemplate, "stepIndex" | "totalSteps">> = {
  layout: {
    step: "layout",
    title: "Design Sprint 1/5 — Layout & Navigation Shell",
    prompt: "Pick the spatial layout skeleton for your application. Leave comments on any card to adjust proportions before locking.",
    category: "design",
    options: [
      {
        id: "A",
        label: "Command Rail + Fluid Split",
        description: "Slim 56px left icon rail, collapsible drawer, and fluid main workspace with optional right inspector.",
        kind: "widget",
        tokens: {
          "--layout-shell": "rail-drawer-fluid",
          "--layout-rail-width": "56px",
          "--layout-drawer-width": "248px",
          "--layout-max-content": "1280px",
        },
        codeSnippet: ":root { --layout-rail-width: 56px; --layout-drawer-width: 248px; }",
        widgetHtml: `<div style="display:grid;grid-template-columns:22px 68px 1fr;gap:6px;height:112px;padding:8px;background:#07090e;color:#f4f4f5;font:11px system-ui">
  <div style="background:#111520;border:1px solid rgba(255,255,255,.12);border-radius:6px;display:flex;flex-direction:column;align-items:center;gap:6px;padding:6px 0">
    <span style="width:8px;height:8px;border-radius:99px;background:#f97316"></span>
    <span style="width:8px;height:8px;border-radius:3px;background:#3f3f46"></span>
    <span style="width:8px;height:8px;border-radius:3px;background:#3f3f46"></span>
  </div>
  <div style="background:#0d1018;border:1px solid rgba(255,255,255,.09);border-radius:8px;padding:7px">
    <div style="height:6px;width:44px;background:#52525b;border-radius:3px;margin-bottom:8px"></div>
    <div style="height:14px;background:rgba(249,115,22,.18);border-radius:5px;margin-bottom:5px"></div>
    <div style="height:14px;background:#181c26;border-radius:5px;margin-bottom:5px"></div>
    <div style="height:14px;background:#181c26;border-radius:5px"></div>
  </div>
  <div style="background:#0a0d14;border:1px solid rgba(255,255,255,.09);border-radius:10px;padding:8px;display:flex;flex-direction:column;justify-content:space-between">
    <div style="display:flex;justify-content:space-between;align-items:center"><strong style="font-size:11px">Fluid Canvas</strong><span style="font-size:9px;color:#a1a1aa">56px rail</span></div>
    <div style="display:grid;grid-template-columns:1fr 1fr;gap:6px"><div style="height:44px;background:#141824;border-radius:7px"></div><div style="height:44px;background:#141824;border-radius:7px"></div></div>
  </div>
</div>`,
      },
      {
        id: "B",
        label: "Centered Editorial Focus",
        description: "Distraction-free single centered column (760px max) with floating top bar and contextual drawer.",
        kind: "widget",
        tokens: {
          "--layout-shell": "centered-editorial",
          "--layout-rail-width": "0px",
          "--layout-drawer-width": "220px",
          "--layout-max-content": "760px",
        },
        codeSnippet: ":root { --layout-max-content: 760px; --layout-shell: centered-editorial; }",
        widgetHtml: `<div style="display:flex;flex-direction:column;gap:8px;height:112px;padding:8px;background:#080a0f;color:#f4f4f5;font:11px system-ui">
  <div style="height:20px;background:#12151f;border:1px solid rgba(255,255,255,.1);border-radius:99px;display:flex;align-items:center;justify-content:space-between;padding:0 10px">
    <span style="font-size:10px;font-weight:600">Focus Bar</span><span style="font-size:9px;color:#38bdf8">760px</span>
  </div>
  <div style="flex:1;width:72%;margin:0 auto;background:#111520;border:1px solid rgba(255,255,255,.1);border-radius:10px;padding:9px;display:flex;flex-direction:column;gap:6px">
    <div style="height:7px;width:65%;background:#e4e4e7;border-radius:3px"></div>
    <div style="height:5px;width:92%;background:#52525b;border-radius:3px"></div>
    <div style="height:5px;width:80%;background:#52525b;border-radius:3px"></div>
  </div>
</div>`,
      },
      {
        id: "C",
        label: "Multi-Pane Bento Grid",
        description: "Asymmetric multi-tile dashboard grid surfacing live feeds, metrics, and actions simultaneously.",
        kind: "widget",
        tokens: {
          "--layout-shell": "bento-grid",
          "--layout-grid-gap": "12px",
          "--layout-max-content": "1440px",
        },
        codeSnippet: ":root { --layout-shell: bento-grid; --layout-grid-gap: 12px; }",
        widgetHtml: `<div style="display:grid;grid-template-columns:1.3fr 1fr;grid-template-rows:1fr 1fr;gap:6px;height:112px;padding:8px;background:#07090e;color:#f4f4f5;font:11px system-ui">
  <div style="grid-row:span 2;background:linear-gradient(155deg,#171c2b,#0e121b);border:1px solid rgba(56,189,248,.28);border-radius:10px;padding:8px;display:flex;flex-direction:column;justify-content:space-between">
    <strong style="font-size:11px">Hero Tile</strong><span style="font-size:9px;color:#7dd3fc">2x1 primary</span>
  </div>
  <div style="background:#121622;border:1px solid rgba(255,255,255,.1);border-radius:10px;padding:7px;font-size:10px;color:#d4d4d8">Telemetry</div>
  <div style="background:#121622;border:1px solid rgba(255,255,255,.1);border-radius:10px;padding:7px;font-size:10px;color:#d4d4d8">Live Feed</div>
</div>`,
      },
    ],
  },
  typography: {
    step: "typography",
    title: "Design Sprint 2/5 — Typography & Hierarchy",
    prompt: "Select the typographic pairing and density scale for headings, UI copy, and tabular technical metrics.",
    category: "design",
    options: [
      {
        id: "A",
        label: "Inter + JetBrains Mono Precision",
        description: "Crisp geometric sans for UI paired with tabular JetBrains Mono for metrics, badges, and code.",
        kind: "widget",
        tokens: {
          "--font-sans": "'Inter', system-ui, sans-serif",
          "--font-mono": "'JetBrains Mono', monospace",
          "--text-scale-base": "13.5px",
          "--heading-tracking": "-0.02em",
        },
        codeSnippet: ":root { --font-sans: 'Inter', sans-serif; --font-mono: 'JetBrains Mono', monospace; }",
        widgetHtml: `<div style="padding:10px;height:112px;background:#090c12;color:#f4f4f5;font-family:Inter,system-ui,sans-serif;display:flex;flex-direction:column;justify-content:space-between">
  <div>
    <div style="font-size:16px;font-weight:600;letter-spacing:-0.02em">Command Precision</div>
    <div style="font-size:11px;color:#a1a1aa;margin-top:2px">Tight tracking, balanced contrast, clean UI legibility.</div>
  </div>
  <div style="font-family:monospace;font-size:10.5px;color:#38bdf8;background:rgba(56,189,248,.12);padding:4px 8px;border-radius:6px;display:inline-block;width:fit-content">DEC-014 · 99.4% · 12.4ms</div>
</div>`,
      },
      {
        id: "B",
        label: "Editorial Display + Clean Sans",
        description: "Expressive high-contrast serif headlines paired with relaxed modern sans body text.",
        kind: "widget",
        tokens: {
          "--font-display": "Georgia, 'Times New Roman', serif",
          "--font-sans": "'Inter', system-ui, sans-serif",
          "--text-scale-base": "14.5px",
          "--heading-tracking": "-0.01em",
        },
        codeSnippet: ":root { --font-display: Georgia, serif; --text-scale-base: 14.5px; }",
        widgetHtml: `<div style="padding:10px;height:112px;background:#0b0c10;color:#fafaf9;display:flex;flex-direction:column;justify-content:space-between">
  <div>
    <div style="font-family:Georgia,serif;font-size:18px;font-weight:600;letter-spacing:-0.01em">Editorial Craft</div>
    <div style="font-family:system-ui,sans-serif;font-size:11px;color:#a8a29e;margin-top:3px">Warm hierarchy suited for narrative docs and reviews.</div>
  </div>
  <div style="font-size:10px;letter-spacing:0.08em;text-transform:uppercase;color:#f59e0b">Edition 2.5</div>
</div>`,
      },
      {
        id: "C",
        label: "High-Density Technical System",
        description: "Compact 12.5px scale with uppercase micro-labels and dense tabular alignment for power operators.",
        kind: "widget",
        tokens: {
          "--font-sans": "system-ui, -apple-system, sans-serif",
          "--font-mono": "'JetBrains Mono', ui-monospace, monospace",
          "--text-scale-base": "12.5px",
          "--heading-tracking": "0em",
        },
        codeSnippet: ":root { --text-scale-base: 12.5px; --font-mono: 'JetBrains Mono', monospace; }",
        widgetHtml: `<div style="padding:10px;height:112px;background:#06080d;color:#e4e4e7;font-family:monospace;display:flex;flex-direction:column;justify-content:space-between">
  <div style="font-size:9px;letter-spacing:.1em;text-transform:uppercase;color:#71717a">SYSTEM // TELEMETRY</div>
  <div style="font-size:13px;font-weight:700">OPS_GRID_V2 · 60FPS</div>
  <div style="display:flex;gap:8px;font-size:10px;color:#4ade80"><span>CPU 14%</span><span>MEM 412MB</span><span>ERR 0</span></div>
</div>`,
      },
    ],
  },
  surfaces: {
    step: "surfaces",
    title: "Design Sprint 3/5 — Surfaces, Glass & Borders",
    prompt: "Choose the elevation material language for cards, panels, and borders.",
    category: "design",
    options: [
      {
        id: "A",
        label: "Vanta Dark Glass + Specular Hairline",
        description: "Deep obsidian canvas with translucent blurred glass panels and 1px specular top/edge hairlines.",
        kind: "widget",
        tokens: {
          "--surface-style": "dark-glass",
          "--bg-canvas": "#000000",
          "--surface-glass-bg": "rgba(18, 20, 28, 0.72)",
          "--border-specular": "rgba(255, 255, 255, 0.14)",
          "--radius-card": "20px",
        },
        codeSnippet: ":root { --bg-canvas: #000000; --surface-glass-bg: rgba(18,20,28,0.72); --radius-card: 20px; }",
        widgetHtml: `<div style="height:112px;padding:12px;background:radial-gradient(circle at 20% 20%,rgba(249,115,22,.22),transparent 55%),#000;display:flex;align-items:center;justify-content:center;font:11px system-ui">
  <div style="width:100%;padding:12px;border-radius:16px;background:rgba(18,20,28,.76);border:1px solid rgba(255,255,255,.16);box-shadow:inset 0 1px 0 rgba(255,255,255,.15);color:#f4f4f5">
    <div style="font-weight:600">Dark Glass Surface</div>
    <div style="font-size:10px;color:#a1a1aa;margin-top:3px">20px radius · 1px specular rim</div>
  </div>
</div>`,
      },
      {
        id: "B",
        label: "Matte Elevated Graphite",
        description: "Opaque layered graphite neutrals with subtle tonal stepping and zero backdrop blur overhead.",
        kind: "widget",
        tokens: {
          "--surface-style": "matte-graphite",
          "--bg-canvas": "#0b0d12",
          "--surface-card-bg": "#151922",
          "--border-subtle": "#262c3a",
          "--radius-card": "14px",
        },
        codeSnippet: ":root { --bg-canvas: #0b0d12; --surface-card-bg: #151922; --radius-card: 14px; }",
        widgetHtml: `<div style="height:112px;padding:12px;background:#0b0d12;display:flex;align-items:center;justify-content:center;font:11px system-ui">
  <div style="width:100%;padding:12px;border-radius:12px;background:#151922;border:1px solid #262c3a;color:#f4f4f5">
    <div style="font-weight:600">Matte Graphite</div>
    <div style="font-size:10px;color:#94a3b8;margin-top:3px">Zero blur · crisp tonal step</div>
  </div>
</div>`,
      },
      {
        id: "C",
        label: "Warm Minimalist Paper (Light)",
        description: "High-contrast warm alabaster canvas with crisp neutral borders and calm ink hierarchy.",
        kind: "widget",
        tokens: {
          "--surface-style": "warm-paper",
          "--bg-canvas": "#faf9f6",
          "--surface-card-bg": "#ffffff",
          "--border-subtle": "#d6d3d1",
          "--radius-card": "16px",
        },
        codeSnippet: ":root { --bg-canvas: #faf9f6; --surface-card-bg: #ffffff; --border-subtle: #d6d3d1; }",
        widgetHtml: `<div style="height:112px;padding:12px;background:#faf9f6;display:flex;align-items:center;justify-content:center;font:11px system-ui">
  <div style="width:100%;padding:12px;border-radius:14px;background:#ffffff;border:1px solid #d6d3d1;color:#1c1917;box-shadow:0 2px 8px rgba(0,0,0,.05)">
    <div style="font-weight:600">Warm Paper</div>
    <div style="font-size:10px;color:#57534e;margin-top:3px">Clean daylight readability</div>
  </div>
</div>`,
      },
    ],
  },
  buttons: {
    step: "buttons",
    title: "Design Sprint 4/5 — Buttons & Interactive Controls",
    prompt: "Click and test the interactive controls inside each preview widget, then lock your preferred control style.",
    category: "design",
    options: [
      {
        id: "A",
        label: "12px Precision Accent Controls",
        description: "Crisp 12px radius controls with strong contrast, subtle focus rings, and interactive feedback.",
        kind: "widget",
        tokens: {
          "--radius-control": "12px",
          "--accent-primary": "#f97316",
          "--control-height": "34px",
        },
        codeSnippet: ":root { --radius-control: 12px; --accent-primary: #f97316; --control-height: 34px; }",
        widgetHtml: `<div style="height:112px;padding:10px;background:#0a0c12;color:#f4f4f5;font:11px system-ui;display:flex;flex-direction:column;justify-content:center;gap:8px">
  <div style="display:flex;gap:6px">
    <button id="bA" style="flex:1;height:32px;border-radius:12px;border:none;background:#f97316;color:#fff;font-weight:600;cursor:pointer">Deploy</button>
    <button style="height:32px;padding:0 12px;border-radius:12px;border:1px solid rgba(255,255,255,.18);background:#181b24;color:#e4e4e7;cursor:pointer">Preview</button>
  </div>
  <input placeholder="Filter commands..." style="height:30px;padding:0 10px;border-radius:12px;border:1px solid rgba(255,255,255,.16);background:#11141c;color:#f4f4f5;font-size:11px;outline:none" />
  <script>document.getElementById('bA').onclick=function(){this.textContent='Deployed ✓';}</script>
</div>`,
      },
      {
        id: "B",
        label: "Sharp 6px Tactical Controls",
        description: "Compact industrial geometry with high-density buttons and crisp cyan accent borders.",
        kind: "widget",
        tokens: {
          "--radius-control": "6px",
          "--accent-primary": "#0ea5e9",
          "--control-height": "30px",
        },
        codeSnippet: ":root { --radius-control: 6px; --accent-primary: #0ea5e9; --control-height: 30px; }",
        widgetHtml: `<div style="height:112px;padding:10px;background:#090b10;color:#f4f4f5;font:11px monospace;display:flex;flex-direction:column;justify-content:center;gap:8px">
  <div style="display:flex;gap:6px">
    <button id="bB" style="flex:1;height:30px;border-radius:6px;border:1px solid #38bdf8;background:rgba(14,165,233,.22);color:#e0f2fe;font-weight:600;cursor:pointer">EXECUTE</button>
    <button style="height:30px;padding:0 10px;border-radius:6px;border:1px solid #334155;background:#0f172a;color:#94a3b8;cursor:pointer">LOG</button>
  </div>
  <input placeholder="> run command" style="height:28px;padding:0 8px;border-radius:6px;border:1px solid #334155;background:#020617;color:#e2e8f0;font:11px monospace;outline:none" />
  <script>document.getElementById('bB').onclick=function(){this.textContent='RUNNING...';}</script>
</div>`,
      },
      {
        id: "C",
        label: "Full Pill Soft-Glass Controls",
        description: "Friendly rounded pill buttons and soft translucent input capsules.",
        kind: "widget",
        tokens: {
          "--radius-control": "9999px",
          "--accent-primary": "#8b5cf6",
          "--control-height": "36px",
        },
        codeSnippet: ":root { --radius-control: 9999px; --accent-primary: #8b5cf6; --control-height: 36px; }",
        widgetHtml: `<div style="height:112px;padding:10px;background:#0c0a14;color:#f4f4f5;font:11px system-ui;display:flex;flex-direction:column;justify-content:center;gap:8px">
  <div style="display:flex;gap:6px">
    <button id="bC" style="flex:1;height:32px;border-radius:9999px;border:none;background:linear-gradient(135deg,#8b5cf6,#6366f1);color:#fff;font-weight:600;cursor:pointer">Launch</button>
    <button style="height:32px;padding:0 12px;border-radius:9999px;border:1px solid rgba(255,255,255,.16);background:rgba(255,255,255,.06);color:#e4e4e7;cursor:pointer">Share</button>
  </div>
  <input placeholder="Ask anything..." style="height:30px;padding:0 12px;border-radius:9999px;border:1px solid rgba(255,255,255,.15);background:rgba(255,255,255,.05);color:#f4f4f5;font-size:11px;outline:none" />
  <script>document.getElementById('bC').onclick=function(){this.textContent='Launched ✓';}</script>
</div>`,
      },
    ],
  },
  data: {
    step: "data",
    title: "Design Sprint 5/5 — Data Cards & Status Density",
    prompt: "Final round! Pick how metrics, task status cards, and badges should be structured. Locking compiles your Design Tokens into the repo.",
    category: "design",
    options: [
      {
        id: "A",
        label: "Tabular KPI Strips + 20px Cards",
        description: "Clean numeric KPI strips with tabular figures, muted labels, and calm semantic status dots.",
        kind: "widget",
        tokens: {
          "--data-card-style": "tabular-kpi",
          "--data-density": "comfortable",
          "--status-dot-size": "8px",
        },
        codeSnippet: ":root { --data-card-style: tabular-kpi; --data-density: comfortable; }",
        widgetHtml: `<div style="height:112px;padding:10px;background:#080a10;color:#f4f4f5;font:11px system-ui;display:flex;flex-direction:column;justify-content:center;gap:6px">
  <div style="padding:10px;border-radius:14px;background:#121622;border:1px solid rgba(255,255,255,.12)">
    <div style="display:flex;justify-content:space-between;align-items:center"><span style="font-size:10px;color:#a1a1aa">ACTIVE BUILDS</span><span style="font-size:10px;color:#4ade80">● Healthy</span></div>
    <div style="font:700 20px monospace;margin-top:4px;font-variant-numeric:tabular-nums">24 <span style="font-size:11px;color:#71717a;font-weight:400">/ 24 pass</span></div>
  </div>
</div>`,
      },
      {
        id: "B",
        label: "Dense Split-Row Telemetry",
        description: "Compact key-value rows optimized for high-signal engineering dashboards and audit logs.",
        kind: "widget",
        tokens: {
          "--data-card-style": "split-row-dense",
          "--data-density": "compact",
          "--status-dot-size": "6px",
        },
        codeSnippet: ":root { --data-card-style: split-row-dense; --data-density: compact; }",
        widgetHtml: `<div style="height:112px;padding:10px;background:#07090e;color:#e4e4e7;font:10.5px monospace;display:flex;flex-direction:column;justify-content:center;gap:4px">
  <div style="display:flex;justify-content:space-between;padding:5px 8px;background:#111520;border-radius:6px"><span>Latency P95</span><span style="color:#38bdf8">18.2ms</span></div>
  <div style="display:flex;justify-content:space-between;padding:5px 8px;background:#111520;border-radius:6px"><span>Fidelity Gate</span><span style="color:#4ade80">PASS</span></div>
  <div style="display:flex;justify-content:space-between;padding:5px 8px;background:#111520;border-radius:6px"><span>Open Conflicts</span><span style="color:#fbbf24">0</span></div>
</div>`,
      },
      {
        id: "C",
        label: "Visual Progress & Pill Cards",
        description: "Expressive progress bars and tonal pill tags for milestone tracking and sprint boards.",
        kind: "widget",
        tokens: {
          "--data-card-style": "progress-pills",
          "--data-density": "relaxed",
          "--status-dot-size": "9px",
        },
        codeSnippet: ":root { --data-card-style: progress-pills; --data-density: relaxed; }",
        widgetHtml: `<div style="height:112px;padding:10px;background:#090b12;color:#f4f4f5;font:11px system-ui;display:flex;flex-direction:column;justify-content:center;gap:8px">
  <div style="display:flex;justify-content:space-between;font-size:10px"><span>Design System Sprint</span><span style="color:#f97316;font-weight:600">80%</span></div>
  <div style="height:8px;background:#1e2433;border-radius:99px;overflow:hidden"><div style="width:80%;height:100%;background:linear-gradient(90deg,#f97316,#fbbf24)"></div></div>
  <div style="display:flex;gap:5px;font-size:9.5px"><span style="padding:2px 7px;border-radius:99px;background:rgba(74,222,128,.15);color:#4ade80">Tokens Ready</span><span style="padding:2px 7px;border-radius:99px;background:rgba(56,189,248,.15);color:#38bdf8">Plan.md Synced</span></div>
</div>`,
      },
    ],
  },
};

export function getDesignSprintRoundTemplate(stepIndex: number): SprintRoundTemplate | null {
  const step = DESIGN_SPRINT_STEPS[stepIndex];
  if (!step) return null;
  const tpl = SPRINT_TEMPLATES[step];
  return {
    ...tpl,
    stepIndex,
    totalSteps: DESIGN_SPRINT_STEPS.length,
  };
}

function renameSyncWithRetry(src: string, dst: string): void {
  const retryable = new Set(["EPERM", "EBUSY", "EACCES"]);
  let lastErr: unknown;
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      renameSync(src, dst);
      return;
    } catch (err) {
      lastErr = err;
      const code = (err as NodeJS.ErrnoException | null)?.code ?? "";
      if (!retryable.has(code) || attempt === 5) throw err;
      const delayMs = 20 * (attempt + 1);
      const end = Date.now() + delayMs;
      while (Date.now() < end) {
        // brief synchronous backoff for Windows handle release
      }
    }
  }
  throw lastErr;
}

function writeFileAtomically(targetPath: string, content: string): void {
  mkdirSync(dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  try {
    writeFileSync(tmpPath, content, "utf8");
    renameSyncWithRetry(tmpPath, targetPath);
  } catch (err) {
    try {
      if (existsSync(tmpPath)) unlinkSync(tmpPath);
    } catch {
      // best-effort cleanup
    }
    throw err;
  }
}

function formatDecisionId(num: number): string {
  return `DEC-${String(num).padStart(3, "0")}`;
}

function nextDecisionIdFromList(decisions: Array<{ id?: unknown }>): string {
  let maxNum = 0;
  for (const item of decisions) {
    const id = typeof item?.id === "string" ? item.id : "";
    const match = /^DEC-(\d+)$/i.exec(id);
    if (match) {
      const n = Number(match[1]);
      if (Number.isFinite(n) && n > maxNum) maxNum = n;
    }
  }
  return formatDecisionId(maxNum + 1);
}

function sanitizeLine(input: string, maxLen = 240): string {
  return input
    .replace(/<!--\s*BOT_FACTORY_DECISIONS_(?:START|END)\s*-->/gi, "[marker]")
    .replace(/[\r\n]+/g, " ")
    .trim()
    .slice(0, maxLen);
}

const PLAN_START = "<!-- BOT_FACTORY_DECISIONS_START -->";
const PLAN_END = "<!-- BOT_FACTORY_DECISIONS_END -->";

export interface PersistedChoiceDecisionResult {
  decisionId: string;
  ledgerPath: string;
  planPath: string;
}

/**
 * Appends a locked user decision from an answered Choice Card into
 * `<repoPath>/.botfactory/decisions.json` and updates the managed Locked
 * Decisions block in `<repoPath>/Plan.md` without disturbing hand-written prose.
 */
export function persistChoiceDecisionToRepo(opts: {
  repoPath: string;
  card: ChoiceCardRecord;
  selectedOptionIds: string[];
  commentsByOption: Record<string, string>;
  customReply?: string;
  extractedTokens: Record<string, string>;
  extractedCode?: string;
}): PersistedChoiceDecisionResult {
  const repoRoot = opts.repoPath.trim();
  if (!repoRoot) {
    throw new Error("choice_decision_repo_path_empty");
  }
  const ledgerPath = join(repoRoot, ".botfactory", "decisions.json");
  const planPath = join(repoRoot, "Plan.md");

  let existingDecisions: Array<Record<string, unknown>> = [];
  if (existsSync(ledgerPath)) {
    const raw = readFileSync(ledgerPath, "utf8").trim();
    if (raw.length > 0) {
      const parsed = JSON.parse(raw) as unknown;
      if (Array.isArray(parsed)) {
        existingDecisions = parsed as Array<Record<string, unknown>>;
      } else if (parsed && typeof parsed === "object" && Array.isArray((parsed as { decisions?: unknown }).decisions)) {
        existingDecisions = (parsed as { decisions: Array<Record<string, unknown>> }).decisions;
      } else {
        throw new Error("choice_decision_ledger_invalid_shape");
      }
    }
  }

  const decisionId = nextDecisionIdFromList(existingDecisions);
  const winners = opts.card.options.filter((o) => opts.selectedOptionIds.includes(o.id));
  const winnerLabels = winners.map((w) => `${w.id}: ${w.label}`).join(", ") || opts.selectedOptionIds.join(", ");
  const commentLines = Object.entries(opts.commentsByOption)
    .filter(([, text]) => text.trim().length > 0)
    .map(([optId, text]) => `[${optId}] ${sanitizeLine(text, 300)}`);
  if (opts.customReply?.trim()) {
    commentLines.push(`[custom] ${sanitizeLine(opts.customReply, 400)}`);
  }

  const summaryParts = [
    `Selected ${winnerLabels} for "${sanitizeLine(opts.card.title, 120)}".`,
    ...(commentLines.length > 0 ? [`User notes: ${commentLines.join("; ")}`] : []),
  ];

  const nowIso = new Date().toISOString();
  const newEntry: Record<string, unknown> = {
    id: decisionId,
    title: sanitizeLine(`${opts.card.title} (${winnerLabels})`, 140),
    category: sanitizeLine(opts.card.category || "design", 48),
    status: "locked",
    summary: summaryParts.join(" "),
    sourceKind: "choice_widget",
    sourceRef: opts.card.id,
    createdBy: "user",
    createdAt: nowIso,
    tokens: opts.extractedTokens,
    commentsByOption: opts.commentsByOption,
    ...(opts.extractedCode ? { artifactSnippet: opts.extractedCode } : {}),
  };

  const nextList = [...existingDecisions, newEntry];
  const ledgerDoc = {
    schemaVersion: 1,
    updatedAt: nowIso,
    decisions: nextList,
  };
  writeFileAtomically(ledgerPath, `${JSON.stringify(ledgerDoc, null, 2)}\n`);

  // Update Plan.md managed block cleanly
  const lockedLines: string[] = [
    PLAN_START,
    "## Locked Decisions",
    "",
  ];
  for (const d of nextList) {
    if (d.status && d.status !== "locked") continue;
    const id = sanitizeLine(String(d.id ?? "DEC-000"), 32);
    const title = sanitizeLine(String(d.title ?? "Decision"), 140);
    const summary = sanitizeLine(String(d.summary ?? ""), 400);
    const cat = sanitizeLine(String(d.category ?? "design"), 32);
    lockedLines.push(`- **${id}** (${cat}): ${title} — ${summary}`);
  }
  lockedLines.push("", PLAN_END);
  const block = lockedLines.join("\n");

  let nextPlan = `# Project Plan\n\n${block}\n`;
  if (existsSync(planPath)) {
    const prev = readFileSync(planPath, "utf8");
    const startIdx = prev.indexOf(PLAN_START);
    const endIdx = startIdx >= 0 ? prev.indexOf(PLAN_END, startIdx + PLAN_START.length) : -1;
    if (startIdx >= 0 && endIdx > startIdx) {
      nextPlan = `${prev.slice(0, startIdx)}${block}${prev.slice(endIdx + PLAN_END.length)}`;
    } else {
      const trimmed = prev.trimEnd();
      nextPlan = trimmed ? `${trimmed}\n\n${block}\n` : `${block}\n`;
    }
  }
  writeFileAtomically(planPath, nextPlan);

  return { decisionId, ledgerPath, planPath };
}

export interface CompiledDesignTokensResult {
  cssPath: string;
  jsonPath: string;
  tokenCount: number;
}

/**
 * Compiles all winning design tokens from a completed 5-round Guided Design System Sprint
 * into `<repoPath>/.botfactory/design-tokens.css` and `<repoPath>/.botfactory/design-tokens.json`.
 */
export function compileDesignSprintTokensToRepo(opts: {
  repoPath: string;
  sprintId: string;
  cards: ChoiceCardRecord[];
}): CompiledDesignTokensResult {
  const repoRoot = opts.repoPath.trim();
  const mergedTokens: Record<string, string> = {};
  const rounds: Array<{
    step: string;
    decisionId?: string;
    selectedOptionIds: string[];
    comments: Record<string, string>;
    tokens: Record<string, string>;
  }> = [];

  for (const card of opts.cards) {
    if (card.status !== "answered" || !card.response) continue;
    const tokens = card.response.extractedTokens ?? {};
    for (const [k, v] of Object.entries(tokens)) {
      if (/^--[a-z0-9-]+$/i.test(k)) {
        mergedTokens[k] = v;
      }
    }
    rounds.push({
      step: card.sprintStep ?? card.category,
      decisionId: card.response.decisionId,
      selectedOptionIds: card.response.selectedOptionIds,
      comments: card.response.commentsByOption ?? {},
      tokens,
    });
  }

  const cssLines = [
    "/* Generated by Bot Factory Guided Design System Sprint */",
    `/* Sprint ID: ${opts.sprintId} */`,
    ":root {",
    ...Object.entries(mergedTokens).map(
      ([k, v]) => `  ${k}: ${v.replace(/[;{}\r\n]|\/\*|\*\//g, "").trim()};`,
    ),
    "}",
    "",
  ];
  const cssPath = join(repoRoot, ".botfactory", "design-tokens.css");
  const jsonPath = join(repoRoot, ".botfactory", "design-tokens.json");

  writeFileAtomically(cssPath, cssLines.join("\n"));
  writeFileAtomically(
    jsonPath,
    `${JSON.stringify(
      {
        schemaVersion: 1,
        sprintId: opts.sprintId,
        compiledAt: new Date().toISOString(),
        tokens: mergedTokens,
        rounds,
      },
      null,
      2,
    )}\n`,
  );

  return { cssPath, jsonPath, tokenCount: Object.keys(mergedTokens).length };
}
