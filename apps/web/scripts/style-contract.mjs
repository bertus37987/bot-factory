#!/usr/bin/env node
/**
 * Style contract gate.
 *
 * Every number here comes from the reference sheet the design is measured
 * against. A declaration that is not one of these values is a contract
 * violation, no matter how good it looks in isolation — the whole point of
 * the sheet is that the interface stops inventing its own near-misses
 * (10.5 / 11.5 / 12.5px, 6px radii, 120 / 140ms hovers).
 *
 * Usage:
 *   node scripts/style-contract.mjs           report only, exit 1 on violations
 *   node scripts/style-contract.mjs --fix     rewrite the unambiguous cases
 *   node scripts/style-contract.mjs --json    machine-readable report
 */
import fs from "node:fs";
import path from "node:path";

const ROOT = path.resolve(import.meta.dirname, "..", "src");
const TOKEN_FILES = new Set(["styles/tokens.css", "styles/nous-glass-tokens.css"]);

// Six type steps: 11 section label, 12 time/tool meta, 13 preview/secondary,
// 14 message, 15 surface title, 22 surface heading.
const TYPE = [11, 12, 13, 14, 15, 22];
// Five radii: 8 / 10 / 12 / 14 / pill.
const RADIUS = [8, 10, 12, 14];
const PILL = 999;
// Motion: 90 hover, 150 press/focus, 220 surface/message, 1350 working dots.
const MOTION = [90, 150, 220, 1350];
// Endless animations are allowed only as a busy indicator, never at rest.
const LOADING_ANIMATION = /spin|shimmer|dots|pulse-aura/i;

const ARGS = new Set(process.argv.slice(2));
const FIX = ARGS.has("--fix");
const JSON_OUT = ARGS.has("--json");

function walk(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (/\.(css|tsx|ts)$/.test(entry.name)) out.push(full);
  }
  return out;
}

const nearest = (value, set) => {
  let best = null;
  for (const candidate of set) {
    const distance = Math.abs(value - candidate);
    if (best === null || distance < best.distance) best = { candidate, distance };
    else if (distance === best.distance) best.ambiguous = true;
  }
  return best;
};

const toPx = (raw, unit) =>
  unit === "rem" || unit === "em" ? Math.round(parseFloat(raw) * 16 * 100) / 100 : parseFloat(raw);

// Every custom property that anything defines, collected before the scan so a
// var() with no definition anywhere can be reported.
const scanned = walk(ROOT);
const definedProperties = new Set();
for (const file of scanned) {
  for (const match of fs.readFileSync(file, "utf8").matchAll(/(--[a-zA-Z0-9-]+)\s*:/g)) {
    definedProperties.add(match[1]);
  }
}

const violations = [];

function scan(file, _line, lineNo, rule, found, suggestion) {
  violations.push({ file: path.relative(ROOT, file).replaceAll("\\", "/"), line: lineNo, rule, found, suggestion });
}

for (const file of scanned) {
  const rel = path.relative(ROOT, file).replaceAll("\\", "/");
  const isTokenFile = TOKEN_FILES.has(rel);
  const source = fs.readFileSync(file, "utf8");
  const lines = source.split(/\r?\n/);

  lines.forEach((text, index) => {
    const lineNo = index + 1;

    // 1. Type steps.
    for (const match of text.matchAll(/font-size:\s*([0-9.]+)(px|rem|em)\b/g)) {
      const px = toPx(match[1], match[2]);
      if (TYPE.includes(px)) continue;
      const near = nearest(px, TYPE);
      scan(file, text, lineNo, "type", `${match[1]}${match[2]}`, near.ambiguous ? `${near.candidate}px or ${near.candidate + 1}px` : `${near.candidate}px`);
    }

    // 2. Radii.
    for (const match of text.matchAll(/border-radius:\s*([0-9.]+)px/g)) {
      const px = parseFloat(match[1]);
      if (px === 0 || RADIUS.includes(px) || px >= PILL) continue;
      const near = nearest(px, RADIUS);
      scan(file, text, lineNo, "radius", `${match[1]}px`, near.ambiguous ? `${near.candidate}px or ${near.candidate + 2}px` : `${near.candidate}px`);
    }
    for (const _match of text.matchAll(/border-radius:[^;]*(?:9999px|999px)/g)) {
      scan(file, text, lineNo, "radius", "raw pill", "var(--radius-pill)");
    }

    // 3. Motion.
    for (const decl of text.matchAll(/(transition|animation):\s*([^;]+)/g)) {
      const property = decl[1];
      const body = decl[2];
      if (property === "animation" && LOADING_ANIMATION.test(body)) continue;
      for (const duration of body.matchAll(/(?<![0-9.])([0-9.]+)(ms|s)\b/g)) {
        const ms = duration[2] === "s" ? Math.round(parseFloat(duration[1]) * 1000) : parseFloat(duration[1]);
        if (ms === 0 || MOTION.includes(ms)) continue;
        const near = nearest(ms, MOTION);
        scan(file, text, lineNo, "motion", `${ms}ms`, `${near.candidate}ms`);
      }
    }

    // 4. Colour literals outside the token layer.
    if (!isTokenFile) {
      for (const match of text.matchAll(/#[0-9a-fA-F]{3,8}\b/g)) {
        if (match[0].length === 4 || match[0].length === 7 || match[0].length === 9) {
          scan(file, text, lineNo, "hex", match[0], "var(--…)");
        }
      }
      // A chromatic rgb()/rgba() is a colour decision made outside the palette.
      for (const match of text.matchAll(/rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)/g)) {
        const [r, g, b] = [Number(match[1]), Number(match[2]), Number(match[3])];
        const max = Math.max(r, g, b);
        const saturation = max === 0 ? 0 : (max - Math.min(r, g, b)) / max;
        if (saturation > 0.12) scan(file, text, lineNo, "colour", match[0], "var(--…)");
      }
    }
  });

  // 5. var() referring to a custom property that nothing defines: the fallback
  //    wins, so the old palette keeps painting after the token rename.
  lines.forEach((text, index) => {
    for (const match of text.matchAll(/var\((--[a-zA-Z0-9-]+)/g)) {
      if (!definedProperties.has(match[1])) {
        scan(file, text, index + 1, "undefined", match[1], "define it or use an existing token");
      }
    }
  });
}

// 6. The five-step surface ramp must exist and every step must be painted.
const tokens = fs.readFileSync(path.join(ROOT, "styles/tokens.css"), "utf8");
const RAMP = ["#171717", "#1a1a1a", "#1b1b1b", "#212121", "#242424"];
const rampGaps = RAMP.filter((hex) => !new RegExp(hex, "i").test(tokens));
const surfaceTokens = [...tokens.matchAll(/--(bg-[a-z-]+):\s*(#[0-9a-fA-F]{6})/g)].map((m) => ({
  token: m[1],
  hex: m[2].toLowerCase(),
}));
const allSources = walk(ROOT)
  .map((f) => fs.readFileSync(f, "utf8"))
  .join("\n");
const unusedSurfaces = surfaceTokens
  .filter(({ token }) => (allSources.match(new RegExp(`var\\(--${token}\\)`, "g")) ?? []).length === 0)
  .map(({ token, hex }) => ({ token, hex }));

const byRule = violations.reduce((acc, item) => {
  acc[item.rule] = (acc[item.rule] ?? 0) + 1;
  return acc;
}, {});

if (JSON_OUT) {
  console.log(JSON.stringify({ counts: byRule, total: violations.length, rampGaps, unusedSurfaces, violations }, null, 2));
} else {
  const groups = Object.groupBy(violations, (item) => item.rule);
  for (const [rule, items] of Object.entries(groups)) {
    console.log(`\n${rule.toUpperCase()} — ${items.length}`);
    for (const item of items.slice(0, 400)) {
      console.log(`  ${item.file}:${item.line}  ${item.found.trim().slice(0, 70)}  ->  ${item.suggestion}`);
    }
  }
  console.log(`\nTOTAL ${violations.length}`);
  if (rampGaps.length) console.log(`RAMP missing: ${rampGaps.join(", ")}`);
  if (unusedSurfaces.length) {
    console.log(`RAMP never painted: ${unusedSurfaces.map((s) => `--${s.token} (${s.hex})`).join(", ")}`);
  }
}

if (FIX) {
  const writable = new Map();
  let changed = 0;
  for (const item of violations) {
    if (item.rule !== "type" && item.rule !== "radius") continue;
    if (item.suggestion.includes(" or ")) continue; // ambiguous: needs a design call
    const file = path.join(ROOT, item.file);
    if (TOKEN_FILES.has(item.file)) continue;
    const current = writable.get(file) ?? fs.readFileSync(file, "utf8");
    const target = item.rule === "type" ? `font-size: ${item.suggestion}` : `border-radius: ${item.suggestion}`;
    const line = current.split(/\r?\n/)[item.line - 1];
    const next = item.rule === "type" ? line.replace(/font-size:\s*[0-9.]+(px|rem|em)/, target) : line.replace(/border-radius:\s*[0-9.]+px/, target);
    if (next === line) continue;
    const lines = current.split(/\r?\n/);
    lines[item.line - 1] = next;
    writable.set(file, lines.join("\n"));
    changed += 1;
  }
  for (const [file, content] of writable) fs.writeFileSync(file, content);
  console.log(`\nFIXED ${changed} declarations in ${writable.size} files`);
}

process.exit(violations.length ? 1 : 0);
