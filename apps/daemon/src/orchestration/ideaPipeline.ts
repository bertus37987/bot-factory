import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { slugify } from "@bot-factory/shared";

/* --------------------------------------------------------------------------
 * Phase P11 — Dynamic `/idea` 3-Bot Brainstorming Pipeline
 *
 * Dynamically convenes 3 prompt-adapted specialist roles (never static generic
 * boilerplate) based on domain signals in the user's idea prompt, producing:
 *  - 3 tailored specialist briefs with distinct celestial archetypes
 *  - 3 actionable architectural/product trade-off options (A / B / C)
 *  - Structured Markdown specification & Plan.md draft
 * ------------------------------------------------------------------------ */

export interface IdeaSpecialistPerspective {
  handle: string;
  roleTitle: string;
  celestialBody: "earth" | "mars" | "saturn" | "meteorite" | "jupiter";
  focus: string;
  keyRecommendations: string[];
  risksToAvoid: string[];
}

export interface IdeaTradeoffOption {
  id: "A" | "B" | "C";
  label: string;
  description: string;
}

export interface IdeaBrainstormResult {
  prompt: string;
  slug: string;
  title: string;
  specialists: [IdeaSpecialistPerspective, IdeaSpecialistPerspective, IdeaSpecialistPerspective];
  options: [IdeaTradeoffOption, IdeaTradeoffOption, IdeaTradeoffOption];
  planMarkdown: string;
  savedDraftPath: string | null;
}

interface DomainRoleTemplate {
  pattern: RegExp;
  handle: string;
  roleTitle: string;
  celestialBody: IdeaSpecialistPerspective["celestialBody"];
  focus: string;
  recFactory: (topic: string) => string[];
  riskFactory: (topic: string) => string[];
}

const DOMAIN_ROLES: DomainRoleTemplate[] = [
  {
    pattern: /\b(ui|ux|design|glass|dashboard|chart|css|theme|layout|web|app|frontend|mobile)\b/i,
    handle: "@terra-ui",
    roleTitle: "Product & UI Design Architect",
    celestialBody: "earth",
    focus: "Visual hierarchy, calm motion discipline, responsive layouts, and rapid token-first prototyping",
    recFactory: (topic) => [
      `Lock core spacing, contrast, and typography tokens before implementing ${topic} views.`,
      "Keep primary flows within two clicks with clear empty, loading, and error states.",
    ],
    riskFactory: () => [
      "Avoid visual clutter, unrequested decorative animations, and low-contrast hairline controls.",
    ],
  },
  {
    pattern: /\b(3d|game|roblox|blender|shader|webgl|three|physics|avatar|world|map)\b/i,
    handle: "@terra-3d",
    roleTitle: "Real-Time 3D & Interactive Graphics Lead",
    celestialBody: "earth",
    focus: "Low-overhead rendering budgets, asset streaming, LOD discipline, and interactive controls",
    recFactory: (topic) => [
      `Gate heavy 3D viewports for ${topic} on demand with static snapshot fallbacks when idle.`,
      "Enforce explicit GPU resource disposal and deterministic frame budgets.",
    ],
    riskFactory: () => [
      "Avoid eager WebGL contexts on initial load or unthrottled animation loops in background tabs.",
    ],
  },
  {
    pattern: /\b(security|auth|billing|payment|finance|expense|bank|crypto|token|permission|sandbox)\b/i,
    handle: "@meteor-sec",
    roleTitle: "Security & Trust Boundary Auditor",
    celestialBody: "meteorite",
    focus: "Fail-closed validation, least-privilege isolation, audit trails, and secret hygiene",
    recFactory: (topic) => [
      `Model explicit trust boundaries and fail-closed defaults for every mutating path in ${topic}.`,
      "Persist immutable audit records and scrub secrets before disk or log emission.",
    ],
    riskFactory: () => [
      "Avoid trusting client-supplied privileges, unsanitized HTML/URLs, or fail-open fallbacks.",
    ],
  },
  {
    pattern: /\b(ai|agent|bot|llm|mcp|rag|memory|prompt|workflow|orchestrat|model)\b/i,
    handle: "@chronos-ai",
    roleTitle: "Agentic Systems & Eval Researcher",
    celestialBody: "saturn",
    focus: "Deterministic tool schemas, bounded context budgets, cross-family verification, and tracing",
    recFactory: (topic) => [
      `Define strict typed tool contracts and deterministic fallback paths for ${topic}.`,
      "Capture boundary traces across tool calls and verify outputs independently before shipping.",
    ],
    riskFactory: () => [
      "Avoid unbounded recursive loops, prompt injection bleed, or fabricated telemetry.",
    ],
  },
  {
    pattern: /\b(api|backend|db|sqlite|postgres|realtime|sync|scale|perf|cli|rust|tauri|desktop)\b/i,
    handle: "@ares-sys",
    roleTitle: "Systems & Data Architecture Engineer",
    celestialBody: "mars",
    focus: "Single-writer consistency, clean persistence schemas, low-latency IPC, and testable boundaries",
    recFactory: (topic) => [
      `Anchor ${topic} around a typed schema-first core with atomic persistence and idempotent commands.`,
      "Separate pure domain logic from I/O adapters so unit and integration tests run in milliseconds.",
    ],
    riskFactory: () => [
      "Avoid partial multi-step writes, unindexed hot queries, or platform-fragile file operations.",
    ],
  },
];

const FALLBACK_ROLES: DomainRoleTemplate[] = [
  {
    pattern: /.*/,
    handle: "@jove-pm",
    roleTitle: "Product Strategy & Scope Lead",
    celestialBody: "jupiter",
    focus: "User-visible milestones, crisp MVP scoping, and measurable acceptance criteria",
    recFactory: (topic) => [
      `Sequence ${topic} into vertical slices where every milestone is runnable and testable end-to-end.`,
      "Capture binding user decisions upfront so parallel engineering never drifts.",
    ],
    riskFactory: () => ["Avoid over-abstracting speculative features before the core loop is verified."],
  },
  {
    pattern: /.*/,
    handle: "@ares-eng",
    roleTitle: "Full-Stack Implementation Architect",
    celestialBody: "mars",
    focus: "Clean modular boundaries, strict type contracts, and automated regression tests",
    recFactory: (topic) => [
      `Keep ${topic} modular with explicit interfaces between storage, runtime, and presentation.`,
      "Pair every core invariant with falsifiable automated tests.",
    ],
    riskFactory: () => ["Avoid giant monolithic modules or untested edge cases."],
  },
  {
    pattern: /.*/,
    handle: "@meteor-qa",
    roleTitle: "Verification & Adversarial QA Lead",
    celestialBody: "meteorite",
    focus: "Edge-case falsification, live runtime checks, and regression-free delivery",
    recFactory: (topic) => [
      `Validate ${topic} against real runtime environments, empty/corrupt states, and reload recovery.`,
      "Require clean build, typecheck, and live UI smoke passes before marking done.",
    ],
    riskFactory: () => ["Avoid green unit mocks that hide broken runtime wiring."],
  },
];

function summarizeTopic(prompt: string): string {
  const cleaned = prompt.replace(/^\/idea\b/i, "").replace(/\s+/g, " ").trim();
  return cleaned.length > 96 ? `${cleaned.slice(0, 93)}...` : cleaned || "Untitled Concept";
}

export function runDynamicIdeaBrainstorm(opts: {
  prompt: string;
  repoPath?: string | null;
}): IdeaBrainstormResult {
  const cleanedPrompt = opts.prompt.replace(/^\/idea\b/i, "").trim();
  if (!cleanedPrompt) {
    throw new Error("idea_prompt_required");
  }
  const topic = summarizeTopic(cleanedPrompt);
  const slug = slugify(topic).slice(0, 32) || "idea";

  const matched: DomainRoleTemplate[] = [];
  for (const candidate of DOMAIN_ROLES) {
    if (candidate.pattern.test(cleanedPrompt)) {
      matched.push(candidate);
    }
    if (matched.length === 3) break;
  }
  for (const fallback of FALLBACK_ROLES) {
    if (matched.length >= 3) break;
    if (!matched.some((m) => m.handle === fallback.handle)) {
      matched.push(fallback);
    }
  }

  const chosen = matched.slice(0, 3) as [DomainRoleTemplate, DomainRoleTemplate, DomainRoleTemplate];
  const specialists = chosen.map((tpl) => ({
    handle: tpl.handle,
    roleTitle: tpl.roleTitle,
    celestialBody: tpl.celestialBody,
    focus: tpl.focus,
    keyRecommendations: tpl.recFactory(topic),
    risksToAvoid: tpl.riskFactory(topic),
  })) as [IdeaSpecialistPerspective, IdeaSpecialistPerspective, IdeaSpecialistPerspective];

  const options: [IdeaTradeoffOption, IdeaTradeoffOption, IdeaTradeoffOption] = [
    {
      id: "A",
      label: "Focused Vertical MVP (Fastest to Ship)",
      description: `Ship the tightest end-to-end loop for "${topic}" first, led by ${specialists[0].roleTitle} and verified in one milestone.`,
    },
    {
      id: "B",
      label: "Design-First Tokenized Build (Balanced)",
      description: `Run a 5-round Guided Design System Sprint first, lock DEC-NNN specs in Plan.md, then execute parallel tracks across all 3 specialists.`,
    },
    {
      id: "C",
      label: "Hardened Platform Architecture (Extensible)",
      description: `Invest upfront in strict persistence schemas, audit trails, and plugin/MCP boundaries for "${topic}" before expanding UI surfaces.`,
    },
  ];

  const planLines = [
    `# Idea Brief — ${topic}`,
    "",
    `> Generated by Dynamic \`/idea\` 3-Bot Pipeline`,
    "",
    "## Prompt",
    cleanedPrompt,
    "",
    "## Specialist Panel (3 Dynamic Roles)",
    ...specialists.flatMap((s, idx) => [
      `### ${idx + 1}. ${s.roleTitle} (${s.handle} · ${s.celestialBody})`,
      `- **Focus:** ${s.focus}`,
      ...s.keyRecommendations.map((r) => `- **Recommendation:** ${r}`),
      ...s.risksToAvoid.map((r) => `- **Guardrail:** ${r}`),
      "",
    ]),
    "## Recommended Execution Directions",
    ...options.map((o) => `- **Option ${o.id} — ${o.label}:** ${o.description}`),
    "",
  ];
  const planMarkdown = planLines.join("\n");

  let savedDraftPath: string | null = null;
  if (opts.repoPath?.trim()) {
    const relPath = join("plans", `idea-${slug}.md`);
    const absPath = join(opts.repoPath.trim(), relPath);
    mkdirSync(dirname(absPath), { recursive: true });
    if (!existsSync(absPath)) {
      writeFileSync(absPath, planMarkdown, "utf8");
    } else {
      const uniqueRel = join("plans", `idea-${slug}-${Date.now().toString(36)}.md`);
      writeFileSync(join(opts.repoPath.trim(), uniqueRel), planMarkdown, "utf8");
      savedDraftPath = uniqueRel.replace(/\\/g, "/");
    }
    if (!savedDraftPath) {
      savedDraftPath = relPath.replace(/\\/g, "/");
    }
  }

  return {
    prompt: cleanedPrompt,
    slug,
    title: topic,
    specialists,
    options,
    planMarkdown,
    savedDraftPath,
  };
}
