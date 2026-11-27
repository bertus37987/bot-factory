import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { extname, isAbsolute, join, relative } from "node:path";
import type * as tsNamespace from "typescript";

export interface BfPreviewInspectorOptions {
  rootDir?: string;
  enabled?: boolean;
}

export interface VerifyDistResult {
  clean: boolean;
  matches: string[];
}

export interface SourceMap {
  version: 3;
  file?: string;
  sources: string[];
  sourcesContent?: string[];
  names: string[];
  mappings: string;
}

export interface PreviewInspectorPlugin {
  name: string;
  apply: "serve";
  enforce: "pre";
  configResolved(config: { root: string }): void;
  transform(code: string, id: string): { code: string; map: SourceMap | null } | null;
}

export interface InjectDataBfSrcResult {
  code: string;
  map: SourceMap | null;
  count: number;
}

interface Insertion {
  offset: number;
  text: string;
}

const SUPPORTED_EXTENSIONS = new Set([".tsx", ".jsx", ".vue", ".svelte", ".astro", ".html"]);
const DIST_SCAN_EXTENSIONS = new Set([".js", ".mjs", ".cjs", ".html", ".css"]);
const ATTR_NAME = "data-bf-src";
const VLQ_CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

type TsModule = typeof tsNamespace;
let cachedTs: TsModule | null | undefined;

function loadTypeScript(): TsModule | null {
  if (cachedTs !== undefined) return cachedTs;
  try {
    const req = createRequire(import.meta.url);
    cachedTs = req("typescript") as TsModule;
  } catch {
    cachedTs = null;
  }
  return cachedTs;
}

function normalizeSlashes(input: string): string {
  return input.replace(/\\/g, "/");
}

function stripQueryAndHash(id: string): string {
  const qIdx = id.indexOf("?");
  const hIdx = id.indexOf("#");
  let end = id.length;
  if (qIdx !== -1 && qIdx < end) end = qIdx;
  if (hIdx !== -1 && hIdx < end) end = hIdx;
  return id.slice(0, end);
}

function toRelativeSourcePath(filePath: string, rootDir: string): string {
  if (!isAbsolute(filePath)) {
    return normalizeSlashes(filePath);
  }
  const rel = relative(rootDir, filePath);
  return normalizeSlashes(rel || filePath);
}

function escapeAttrValue(value: string): string {
  return value.replace(/&/g, "&amp;").replace(/"/g, "&quot;");
}

function isSkippedTagName(tagName: string, ext: string): boolean {
  if (tagName === "Fragment" || tagName.endsWith(".Fragment")) {
    return true;
  }
  const lower = tagName.toLowerCase();
  if (ext === ".vue") {
    return lower === "template" || lower === "slot";
  }
  if (ext === ".svelte") {
    return lower.startsWith("svelte:") || lower === "slot";
  }
  if (ext === ".astro") {
    return lower === "slot";
  }
  return false;
}

function buildLineStarts(code: string): number[] {
  const starts = [0];
  for (let i = 0; i < code.length; i++) {
    if (code.charCodeAt(i) === 10) {
      starts.push(i + 1);
    }
  }
  return starts;
}

function offsetToLineCol(lineStarts: number[], offset: number): { line: number; col: number } {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const start = lineStarts[mid] ?? 0;
    if (start <= offset) {
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  const lineIdx = Math.max(0, hi);
  const lineStart = lineStarts[lineIdx] ?? 0;
  return { line: lineIdx + 1, col: offset - lineStart + 1 };
}

function encodeVlq(value: number): string {
  let vlq = value < 0 ? (-value << 1) + 1 : value << 1;
  let out = "";
  do {
    let digit = vlq & 31;
    vlq >>>= 5;
    if (vlq > 0) digit |= 32;
    out += VLQ_CHARS[digit] ?? "";
  } while (vlq > 0);
  return out;
}

function applyInsertionsWithSourceMap(
  code: string,
  sourcePath: string,
  insertions: Insertion[],
): { code: string; map: SourceMap } {
  const sorted = [...insertions].sort((a, b) => a.offset - b.offset);
  const lineStarts = buildLineStarts(code);

  // Build rewritten output
  const chunks: string[] = [];
  let cursor = 0;
  for (const ins of sorted) {
    chunks.push(code.slice(cursor, ins.offset), ins.text);
    cursor = ins.offset;
  }
  chunks.push(code.slice(cursor));
  const outCode = chunks.join("");

  // Group insertions by 0-based line index for V3 SourceMap generation
  const byLine = new Map<number, Array<{ origCol: number; len: number }>>();
  for (const ins of sorted) {
    const { line, col } = offsetToLineCol(lineStarts, ins.offset);
    const lineIdx = line - 1;
    const origCol = col - 1;
    let list = byLine.get(lineIdx);
    if (!list) {
      list = [];
      byLine.set(lineIdx, list);
    }
    list.push({ origCol, len: ins.text.length });
  }

  const lineCount = lineStarts.length;
  const mappingsLines: string[] = [];
  let prevOrigLine = 0;
  let prevOrigCol = 0;

  for (let lineIdx = 0; lineIdx < lineCount; lineIdx++) {
    const lineInsertions = byLine.get(lineIdx);
    const segments: string[] = [];
    let prevGenCol = 0;

    // Initial segment at column 0 of the line
    segments.push(
      encodeVlq(0 - prevGenCol) +
        encodeVlq(0) +
        encodeVlq(lineIdx - prevOrigLine) +
        encodeVlq(0 - prevOrigCol),
    );
    prevGenCol = 0;
    prevOrigLine = lineIdx;
    prevOrigCol = 0;

    if (lineInsertions) {
      let cumulativeDelta = 0;
      for (const item of lineInsertions) {
        const genColBefore = item.origCol + cumulativeDelta;
        segments.push(
          encodeVlq(genColBefore - prevGenCol) +
            encodeVlq(0) +
            encodeVlq(lineIdx - prevOrigLine) +
            encodeVlq(item.origCol - prevOrigCol),
        );
        prevGenCol = genColBefore;
        prevOrigLine = lineIdx;
        prevOrigCol = item.origCol;

        cumulativeDelta += item.len;
        const genColAfter = item.origCol + cumulativeDelta;
        segments.push(
          encodeVlq(genColAfter - prevGenCol) +
            encodeVlq(0) +
            encodeVlq(lineIdx - prevOrigLine) +
            encodeVlq(item.origCol - prevOrigCol),
        );
        prevGenCol = genColAfter;
        prevOrigLine = lineIdx;
        prevOrigCol = item.origCol;
      }
    }

    mappingsLines.push(segments.join(","));
  }

  return {
    code: outCode,
    map: {
      version: 3,
      file: sourcePath,
      sources: [sourcePath],
      sourcesContent: [code],
      names: [],
      mappings: mappingsLines.join(";"),
    },
  };
}

function collectJsxInsertionsWithTs(
  ts: TsModule,
  code: string,
  fileName: string,
  relPath: string,
  ext: string,
): Insertion[] {
  const scriptKind = ext === ".tsx" ? ts.ScriptKind.TSX : ts.ScriptKind.JSX;
  const sf = ts.createSourceFile(fileName, code, ts.ScriptTarget.Latest, false, scriptKind);
  const insertions: Insertion[] = [];

  const visit = (node: tsNamespace.Node): void => {
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const tagName = code.slice(node.tagName.getStart(sf), node.tagName.getEnd());
      if (!isSkippedTagName(tagName, ext)) {
        const hasAttr = node.attributes.properties.some(
          (prop) =>
            ts.isJsxAttribute(prop) &&
            code.slice(prop.name.getStart(sf), prop.name.getEnd()) === ATTR_NAME,
        );
        if (!hasAttr) {
          const { line, character } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
          const attrValue = escapeAttrValue(`${relPath}:${line + 1}:${character + 1}`);
          insertions.push({
            offset: node.attributes.pos,
            text: ` ${ATTR_NAME}="${attrValue}"`,
          });
        }
      }
    }
    ts.forEachChild(node, visit);
  };

  visit(sf);
  return insertions;
}

function isIdentStart(ch: number): boolean {
  return (ch >= 65 && ch <= 90) || (ch >= 97 && ch <= 122);
}

function isTagNameChar(ch: number): boolean {
  return (
    (ch >= 65 && ch <= 90) ||
    (ch >= 97 && ch <= 122) ||
    (ch >= 48 && ch <= 57) ||
    ch === 46 || // .
    ch === 95 || // _
    ch === 58 || // :
    ch === 45 // -
  );
}

function isAttrNameChar(ch: number): boolean {
  return isTagNameChar(ch);
}

function isWhitespace(ch: number): boolean {
  return ch === 32 || ch === 9 || ch === 10 || ch === 13;
}

function skipQuoted(code: string, start: number, quoteChar: number, allowEscape: boolean): number {
  let i = start + 1;
  while (i < code.length) {
    const ch = code.charCodeAt(i);
    if (allowEscape && ch === 92) {
      i += 2;
      continue;
    }
    if (ch === quoteChar) {
      return i + 1;
    }
    i++;
  }
  return code.length;
}

function skipTemplateLiteral(code: string, start: number): number {
  let i = start + 1;
  while (i < code.length) {
    const ch = code.charCodeAt(i);
    if (ch === 92) {
      i += 2;
      continue;
    }
    if (ch === 96) {
      return i + 1;
    }
    if (ch === 36 && code.charCodeAt(i + 1) === 123) {
      i = skipBraceBlock(code, i + 1);
      continue;
    }
    i++;
  }
  return code.length;
}

function skipBraceBlock(code: string, start: number): number {
  let depth = 1;
  let i = start + 1;
  while (i < code.length && depth > 0) {
    const ch = code.charCodeAt(i);
    if (ch === 34 || ch === 39) {
      i = skipQuoted(code, i, ch, true);
      continue;
    }
    if (ch === 96) {
      i = skipTemplateLiteral(code, i);
      continue;
    }
    if (ch === 47 && code.charCodeAt(i + 1) === 47) {
      const nl = code.indexOf("\n", i + 2);
      i = nl === -1 ? code.length : nl + 1;
      continue;
    }
    if (ch === 47 && code.charCodeAt(i + 1) === 42) {
      const end = code.indexOf("*/", i + 2);
      i = end === -1 ? code.length : end + 2;
      continue;
    }
    if (ch === 123) {
      depth++;
    } else if (ch === 125) {
      depth--;
    }
    i++;
  }
  return i;
}

function skipAngleBalanced(code: string, start: number): number {
  let depth = 1;
  let i = start + 1;
  while (i < code.length && depth > 0) {
    const ch = code.charCodeAt(i);
    if (ch === 34 || ch === 39) {
      i = skipQuoted(code, i, ch, true);
      continue;
    }
    if (ch === 96) {
      i = skipTemplateLiteral(code, i);
      continue;
    }
    if (ch === 123) {
      i = skipBraceBlock(code, i);
      continue;
    }
    if (ch === 60) {
      depth++;
    } else if (ch === 62) {
      // Ignore arrow '=>'
      if (i > start && code.charCodeAt(i - 1) === 61) {
        i++;
        continue;
      }
      depth--;
    }
    i++;
  }
  return i;
}

function findRawBlockEnd(code: string, afterOpenTag: number, tagLower: string): number {
  const closeNeedle = `</${tagLower}`;
  const lowerCode = code.toLowerCase();
  let pos = afterOpenTag;
  while (pos < code.length) {
    const idx = lowerCode.indexOf(closeNeedle, pos);
    if (idx === -1) return code.length;
    const afterName = idx + closeNeedle.length;
    const nextCh = code.charCodeAt(afterName);
    if (nextCh === 62 || isWhitespace(nextCh)) {
      const closeGt = code.indexOf(">", afterName);
      return closeGt === -1 ? code.length : closeGt + 1;
    }
    pos = afterName;
  }
  return code.length;
}

function scanOpeningTag(
  code: string,
  ltPos: number,
  isJsxLike: boolean,
): { tagName: string; attrInsertOffset: number; tagEnd: number; hasDataBfSrc: boolean } | null {
  let i = ltPos + 1;
  if (i >= code.length || !isIdentStart(code.charCodeAt(i))) {
    return null;
  }
  const nameStart = i;
  i++;
  while (i < code.length && isTagNameChar(code.charCodeAt(i))) {
    i++;
  }
  const tagName = code.slice(nameStart, i);

  // Optional TypeScript generic type arguments on JSX components: <List<Item> ...>
  if (isJsxLike && code.charCodeAt(i) === 60) {
    i = skipAngleBalanced(code, i);
  }

  const attrInsertOffset = i;
  // Must be followed by whitespace, '>', or '/>' to be a real tag
  const nextCh = code.charCodeAt(i);
  if (
    !isWhitespace(nextCh) &&
    nextCh !== 62 &&
    !(nextCh === 47 && code.charCodeAt(i + 1) === 62)
  ) {
    return null;
  }

  let hasDataBfSrc = false;
  while (i < code.length) {
    const ch = code.charCodeAt(i);
    if (isWhitespace(ch)) {
      i++;
      continue;
    }
    if (ch === 62) {
      return { tagName, attrInsertOffset, tagEnd: i + 1, hasDataBfSrc };
    }
    if (ch === 47 && code.charCodeAt(i + 1) === 62) {
      return { tagName, attrInsertOffset, tagEnd: i + 2, hasDataBfSrc };
    }
    if (ch === 123) {
      i = skipBraceBlock(code, i);
      continue;
    }
    if (ch === 34 || ch === 39) {
      i = skipQuoted(code, i, ch, isJsxLike);
      continue;
    }
    if (isJsxLike && ch === 47 && code.charCodeAt(i + 1) === 47) {
      const nl = code.indexOf("\n", i + 2);
      i = nl === -1 ? code.length : nl + 1;
      continue;
    }
    if (isJsxLike && ch === 47 && code.charCodeAt(i + 1) === 42) {
      const end = code.indexOf("*/", i + 2);
      i = end === -1 ? code.length : end + 2;
      continue;
    }
    if (isAttrNameChar(ch)) {
      const attrStart = i;
      i++;
      while (i < code.length && isAttrNameChar(code.charCodeAt(i))) {
        i++;
      }
      if (code.slice(attrStart, i) === ATTR_NAME) {
        hasDataBfSrc = true;
      }
      continue;
    }
    i++;
  }

  return null;
}

function collectTemplateInsertions(
  code: string,
  relPath: string,
  ext: string,
): Insertion[] {
  const lineStarts = buildLineStarts(code);
  const insertions: Insertion[] = [];
  const isJsxLike = ext === ".tsx" || ext === ".jsx";
  let i = 0;

  // Skip Astro frontmatter block (`--- ... ---`) at top of file
  if (ext === ".astro") {
    const trimmedStart = code.startsWith("\uFEFF") ? 1 : 0;
    if (code.startsWith("---\n", trimmedStart) || code.startsWith("---\r\n", trimmedStart)) {
      const searchFrom = trimmedStart + 3;
      const closeLf = code.indexOf("\n---", searchFrom);
      if (closeLf !== -1) {
        const afterDashes = closeLf + 4;
        const nextNl = code.indexOf("\n", afterDashes);
        i = nextNl === -1 ? code.length : nextNl + 1;
      }
    }
  }

  while (i < code.length) {
    const ch = code.charCodeAt(i);

    if ((ext === ".svelte" || ext === ".astro") && ch === 123) {
      i = skipBraceBlock(code, i);
      continue;
    }

    if (ext === ".vue" && ch === 123 && code.charCodeAt(i + 1) === 123) {
      const endMustache = code.indexOf("}}", i + 2);
      i = endMustache === -1 ? code.length : endMustache + 2;
      continue;
    }

    if (ch !== 60) {
      i++;
      continue;
    }

    // Skip HTML comments
    if (code.startsWith("<!--", i)) {
      const endComment = code.indexOf("-->", i + 4);
      i = endComment === -1 ? code.length : endComment + 3;
      continue;
    }

    // Skip closing tags, doctype, declarations, fragments `<>`
    const nextCh = code.charCodeAt(i + 1);
    if (nextCh === 47 || nextCh === 33 || nextCh === 63 || nextCh === 62) {
      const gt = code.indexOf(">", i + 2);
      i = gt === -1 ? code.length : gt + 1;
      continue;
    }

    const parsed = scanOpeningTag(code, i, isJsxLike);
    if (!parsed) {
      i++;
      continue;
    }

    const tagLower = parsed.tagName.toLowerCase();
    if (tagLower === "script" || tagLower === "style") {
      i = findRawBlockEnd(code, parsed.tagEnd, tagLower);
      continue;
    }

    if (!parsed.hasDataBfSrc && !isSkippedTagName(parsed.tagName, ext)) {
      const { line, col } = offsetToLineCol(lineStarts, i);
      const attrValue = escapeAttrValue(`${relPath}:${line}:${col}`);
      insertions.push({
        offset: parsed.attrInsertOffset,
        text: ` ${ATTR_NAME}="${attrValue}"`,
      });
    }

    i = parsed.tagEnd;
  }

  return insertions;
}

export function injectDataBfSrc(
  code: string,
  id: string,
  rootDir = process.cwd(),
): InjectDataBfSrcResult {
  if (!id || id.startsWith("\0")) {
    return { code, map: null, count: 0 };
  }
  if (id.includes("?vue&type=script") || id.includes("?vue&type=style")) {
    return { code, map: null, count: 0 };
  }

  const cleanId = stripQueryAndHash(id);
  const normalizedId = normalizeSlashes(cleanId);
  if (normalizedId.includes("/node_modules/")) {
    return { code, map: null, count: 0 };
  }

  const ext = extname(cleanId).toLowerCase();
  if (!SUPPORTED_EXTENSIONS.has(ext)) {
    return { code, map: null, count: 0 };
  }

  const relPath = toRelativeSourcePath(cleanId, rootDir);
  let insertions: Insertion[];

  if (ext === ".tsx" || ext === ".jsx") {
    const ts = loadTypeScript();
    insertions = ts
      ? collectJsxInsertionsWithTs(ts, code, cleanId, relPath, ext)
      : collectTemplateInsertions(code, relPath, ext);
  } else {
    insertions = collectTemplateInsertions(code, relPath, ext);
  }

  if (insertions.length === 0) {
    return { code, map: null, count: 0 };
  }

  const transformed = applyInsertionsWithSourceMap(code, relPath, insertions);
  return {
    code: transformed.code,
    map: transformed.map,
    count: insertions.length,
  };
}

export function bfPreviewInspectorPlugin(
  options: BfPreviewInspectorOptions = {},
): PreviewInspectorPlugin {
  let resolvedRoot = options.rootDir ?? process.cwd();
  const enabled = options.enabled ?? true;

  return {
    name: "bot-factory:preview-inspector",
    apply: "serve",
    enforce: "pre",
    configResolved(config: { root: string }) {
      if (!options.rootDir && config.root) {
        resolvedRoot = config.root;
      }
    },
    transform(code: string, id: string) {
      if (!enabled) return null;
      const result = injectDataBfSrc(code, id, resolvedRoot);
      if (result.count === 0) return null;
      return {
        code: result.code,
        map: result.map,
      };
    },
  };
}

function collectFilesRecursive(dir: string, out: string[]): void {
  const entries = readdirSync(dir, { withFileTypes: true });
  for (const entry of entries) {
    const fullPath = join(dir, entry.name);
    if (entry.isDirectory()) {
      collectFilesRecursive(fullPath, out);
    } else if (entry.isFile()) {
      const ext = extname(entry.name).toLowerCase();
      if (DIST_SCAN_EXTENSIONS.has(ext)) {
        out.push(fullPath);
      }
    }
  }
}

export function verifyNoDataBfSrcInDist(distDir: string): VerifyDistResult {
  if (!existsSync(distDir)) {
    return {
      clean: false,
      matches: [`dist directory does not exist: ${normalizeSlashes(distDir)}`],
    };
  }

  const files: string[] = [];
  collectFilesRecursive(distDir, files);
  const matches: string[] = [];

  for (const filePath of files) {
    const content = readFileSync(filePath, "utf8");
    if (!content.includes(ATTR_NAME)) continue;

    const relFile = normalizeSlashes(relative(distDir, filePath));
    const lines = content.split(/\r?\n/);
    for (let idx = 0; idx < lines.length; idx++) {
      if (lines[idx]?.includes(ATTR_NAME)) {
        matches.push(`${relFile}:${idx + 1}`);
      }
    }
  }

  return {
    clean: matches.length === 0,
    matches,
  };
}
