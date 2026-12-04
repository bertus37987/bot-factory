import { Check, Copy } from "lucide-react";
import { Fragment, memo, useEffect, useMemo, useRef, useState, type JSX, type ReactNode } from "react";

export interface MarkdownRendererProps {
  content: string;
  className?: string;
  /** When true, caches completed leading blocks across append-only updates and only parses the trailing block. */
  streaming?: boolean;
}

type MdBlock =
  | { kind: "heading"; level: 1 | 2 | 3 | 4; text: string }
  | { kind: "code"; lang: string; code: string }
  | { kind: "blockquote"; lines: string[] }
  | { kind: "list"; ordered: boolean; items: { text: string; checked?: boolean }[] }
  | { kind: "table"; headers: string[]; rows: string[][] }
  | { kind: "hr" }
  | { kind: "paragraph"; lines: string[] };

function isSafeLink(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  if (trimmed.startsWith("//") || trimmed.startsWith("/\\")) return false;
  if (trimmed.startsWith("/") || trimmed.startsWith("#")) return true;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === "http:" || parsed.protocol === "https:" || parsed.protocol === "mailto:";
  } catch {
    return false;
  }
}

function renderInline(text: string, keyPrefix: string): ReactNode[] {
  const out: ReactNode[] = [];
  const tokenRe =
    /(`[^`\n]+`|\[[^\]]+\]\((?:[^()\s]+|\([^()\s]*\))+\)|\*\*[^*\n]+\*\*|(?<![\p{L}\p{N}_])__[^_\n]+__(?![\p{L}\p{N}_])|~~[^~\n]+~~|\*[^*\n]+\*|(?<![\p{L}\p{N}_])_[^_\n]+_(?![\p{L}\p{N}_]))/gu;
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  let idx = 0;

  while ((match = tokenRe.exec(text)) !== null) {
    if (match.index > lastIndex) {
      out.push(text.slice(lastIndex, match.index));
    }
    const token = match[0];
    const key = `${keyPrefix}-${idx++}`;

    if (token.startsWith("`") && token.endsWith("`") && token.length >= 2) {
      out.push(
        <code key={key} className="md-inline-code">
          {token.slice(1, -1)}
        </code>,
      );
    } else if (token.startsWith("[")) {
      const linkMatch = /^\[([^\]]+)\]\((.+)\)$/.exec(token);
      const rawHref: string | undefined = linkMatch?.[2];
      if (linkMatch && rawHref !== undefined && isSafeLink(rawHref)) {
        const href = rawHref.trim();
        const isInternal = href.startsWith("/") || href.startsWith("#");
        out.push(
          <a
            key={key}
            className="md-link"
            href={href}
            target={isInternal ? undefined : "_blank"}
            rel={isInternal ? undefined : "noopener noreferrer"}
          >
            {linkMatch[1]}
          </a>,
        );
      } else {
        out.push(token);
      }
    } else if (
      (token.startsWith("**") && token.endsWith("**")) ||
      (token.startsWith("__") && token.endsWith("__"))
    ) {
      out.push(<strong key={key}>{renderInline(token.slice(2, -2), `${key}-b`)}</strong>);
    } else if (token.startsWith("~~") && token.endsWith("~~")) {
      out.push(<del key={key}>{renderInline(token.slice(2, -2), `${key}-d`)}</del>);
    } else if (
      (token.startsWith("*") && token.endsWith("*")) ||
      (token.startsWith("_") && token.endsWith("_"))
    ) {
      out.push(<em key={key}>{renderInline(token.slice(1, -1), `${key}-i`)}</em>);
    } else {
      out.push(token);
    }

    lastIndex = match.index + token.length;
  }

  if (lastIndex < text.length) {
    out.push(text.slice(lastIndex));
  }

  return out;
}

function splitTableRow(line: string): string[] {
  const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
  return trimmed.split("|").map((cell) => cell.trim());
}

function isTableDivider(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.includes("|") && !trimmed.includes("-")) return false;
  const cells = splitTableRow(trimmed);
  return cells.length > 0 && cells.every((c) => /^:?-{3,}:?$/.test(c));
}

function lineAt(lines: string[], index: number): string | undefined {
  return index >= 0 && index < lines.length ? lines[index] : undefined;
}

function parseMarkdown(source: string): MdBlock[] {
  const lines = source.replace(/\r\n/g, "\n").split("\n");
  const blocks: MdBlock[] = [];
  let i = 0;

  while (i < lines.length) {
    const line = lineAt(lines, i);
    if (line === undefined) {
      i += 1;
      continue;
    }
    const trimmed = line.trim();

    if (!trimmed) {
      i += 1;
      continue;
    }

    const fenceMatch = /^(`{3,})([^\s`]*)\s*$/.exec(trimmed);
    if (fenceMatch) {
      const fence: string | undefined = fenceMatch[1];
      if (!fence) {
        i += 1;
        continue;
      }
      const lang = fenceMatch[2] ?? "";
      const closeRe = new RegExp(`^\`{${fence.length},}\\s*$`);
      const codeLines: string[] = [];
      i += 1;
      while (i < lines.length) {
        const codeLine = lineAt(lines, i);
        if (codeLine === undefined || closeRe.test(codeLine.trim())) break;
        codeLines.push(codeLine);
        i += 1;
      }
      if (i < lines.length) i += 1;
      blocks.push({ kind: "code", lang, code: codeLines.join("\n") });
      continue;
    }

    if (/^([-*_])\1{2,}\s*$/.test(trimmed)) {
      blocks.push({ kind: "hr" });
      i += 1;
      continue;
    }

    const headingMatch = /^(#{1,4})\s+(.+)$/.exec(trimmed);
    if (headingMatch) {
      const headingMarks = headingMatch[1];
      const headingText = headingMatch[2];
      const level = headingMarks?.length;
      if ((level === 1 || level === 2 || level === 3 || level === 4) && headingText !== undefined) {
        blocks.push({
          kind: "heading",
          level,
          text: headingText.trim(),
        });
      }
      i += 1;
      continue;
    }

    if (trimmed.startsWith(">")) {
      const quoteLines: string[] = [];
      while (i < lines.length) {
        const quoteLine = lineAt(lines, i);
        if (quoteLine === undefined || !quoteLine.trim().startsWith(">")) break;
        quoteLines.push(quoteLine.trim().replace(/^>\s?/, ""));
        i += 1;
      }
      blocks.push({ kind: "blockquote", lines: quoteLines });
      continue;
    }

    const dividerLine = lineAt(lines, i + 1);
    if (line.includes("|") && dividerLine !== undefined && isTableDivider(dividerLine)) {
      const headers = splitTableRow(line);
      const rows: string[][] = [];
      i += 2;
      while (i < lines.length) {
        const rowLine = lineAt(lines, i);
        if (rowLine === undefined || !rowLine.includes("|") || rowLine.trim() === "") break;
        rows.push(splitTableRow(rowLine));
        i += 1;
      }
      blocks.push({ kind: "table", headers, rows });
      continue;
    }

    const ulMatch = /^\s*[-*+]\s+(.*)$/.exec(line);
    const olMatch = /^\s*\d+\.\s+(.*)$/.exec(line);
    if (ulMatch || olMatch) {
      const ordered = Boolean(olMatch);
      const items: { text: string; checked?: boolean }[] = [];
      while (i < lines.length) {
        const cur = lineAt(lines, i);
        if (cur === undefined) break;
        const m = ordered ? /^\s*\d+\.\s+(.*)$/.exec(cur) : /^\s*[-*+]\s+(.*)$/.exec(cur);
        if (!m) break;
        const body = m[1] ?? "";
        const taskMatch = /^\[( |x|X)\]\s+(.*)$/.exec(body);
        if (!ordered && taskMatch) {
          items.push({ checked: taskMatch[1]?.toLowerCase() === "x", text: taskMatch[2] ?? "" });
        } else {
          items.push({ text: body });
        }
        i += 1;
      }
      blocks.push({ kind: "list", ordered, items });
      continue;
    }

    const paraLines: string[] = [];
    while (i < lines.length) {
      const cur = lineAt(lines, i);
      if (cur === undefined) break;
      const curTrim = cur.trim();
      const nextLine = lineAt(lines, i + 1);
      if (
        !curTrim ||
        /^```/.test(curTrim) ||
        /^(#{1,4})\s+/.test(curTrim) ||
        curTrim.startsWith(">") ||
        /^([-*_])\1{2,}\s*$/.test(curTrim) ||
        /^\s*[-*+]\s+/.test(cur) ||
        /^\s*\d+\.\s+/.test(cur) ||
        (cur.includes("|") && nextLine !== undefined && isTableDivider(nextLine))
      ) {
        break;
      }
      paraLines.push(cur);
      i += 1;
    }
    if (paraLines.length > 0) {
      blocks.push({ kind: "paragraph", lines: paraLines });
    }
  }

  return blocks;
}

/**
 * Find the byte/char offset in `text` (normalized to \n) of the last blank-line
 * boundary outside any open fenced code block. Everything before that offset is
 * a completed sequence of markdown blocks that will not change as more tokens append.
 */
function findLastStableBoundary(text: string): number {
  let inFence = false;
  let fenceLen = 0;
  let lastBoundary = 0;
  let lineStart = 0;

  while (lineStart < text.length) {
    const nl = text.indexOf("\n", lineStart);
    const lineEnd = nl === -1 ? text.length : nl;
    const rawLine = text.slice(lineStart, lineEnd);
    const trimmed = rawLine.trim();

    if (!inFence) {
      const open = /^(`{3,})([^\s`]*)\s*$/.exec(trimmed);
      if (open?.[1]) {
        inFence = true;
        fenceLen = open[1].length;
      } else if (trimmed === "" && nl !== -1) {
        // Blank line outside a fence closes the preceding block cleanly.
        lastBoundary = nl + 1;
      }
    } else if (trimmed.length >= fenceLen && trimmed.startsWith("`".repeat(fenceLen)) && /^`+\s*$/.test(trimmed)) {
      inFence = false;
      fenceLen = 0;
    }

    if (nl === -1) break;
    lineStart = nl + 1;
  }

  return lastBoundary;
}

const CodeBlock = memo(function CodeBlock({ lang, code }: { lang: string; code: string }): JSX.Element {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
    };
  }, []);

  const handleCopy = () => {
    void navigator.clipboard
      ?.writeText(code)
      .then(() => {
        setCopied(true);
        if (timerRef.current) clearTimeout(timerRef.current);
        timerRef.current = setTimeout(() => setCopied(false), 1600);
      })
      .catch(() => {});
  };

  return (
    <div className="md-code-block">
      <div className="md-code-head">
        <span>{lang || "code"}</span>
        <button type="button" className="md-code-copy" onClick={handleCopy} aria-label="Code kopieren">
          {copied ? <Check size={11} strokeWidth={1.8} /> : <Copy size={11} strokeWidth={1.6} />}
          <span>{copied ? "Kopiert" : "Kopieren"}</span>
        </button>
      </div>
      <pre className="md-pre">
        <code>{code}</code>
      </pre>
    </div>
  );
});

const MarkdownBlockView = memo(function MarkdownBlockView({
  block,
  blockKey,
}: {
  block: MdBlock;
  blockKey: string;
}): JSX.Element {
  switch (block.kind) {
    case "heading": {
      const Tag = block.level === 1 ? "h1" : block.level === 2 ? "h2" : block.level === 3 ? "h3" : "h4";
      return (
        <Tag className={`md-h${block.level}`}>
          {renderInline(block.text, blockKey)}
        </Tag>
      );
    }
    case "code":
      return <CodeBlock lang={block.lang} code={block.code} />;
    case "hr":
      return <hr className="md-hr" />;
    case "blockquote":
      return (
        <blockquote className="md-blockquote">
          {block.lines.map((line, li) => (
            <p key={`${blockKey}-q-${li}`} className="md-p">
              {renderInline(line, `${blockKey}-q-${li}`)}
            </p>
          ))}
        </blockquote>
      );
    case "table":
      return (
        <div className="md-table-wrap">
          <table className="md-table">
            <thead>
              <tr>
                {block.headers.map((h, hi) => (
                  <th key={`${blockKey}-th-${hi}`}>{renderInline(h, `${blockKey}-th-${hi}`)}</th>
                ))}
              </tr>
            </thead>
            <tbody>
              {block.rows.map((row, ri) => (
                <tr key={`${blockKey}-tr-${ri}`}>
                  {block.headers.map((_, ci) => (
                    <td key={`${blockKey}-td-${ri}-${ci}`}>
                      {renderInline(row[ci] ?? "", `${blockKey}-td-${ri}-${ci}`)}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
    case "list": {
      const hasTasks = !block.ordered && block.items.some((item) => item.checked !== undefined);
      const ListTag = block.ordered ? "ol" : "ul";
      return (
        <ListTag className={`md-list ${hasTasks ? "md-task-list" : ""}`.trim()}>
          {block.items.map((item, li) => (
            <li key={`${blockKey}-li-${li}`} className={item.checked !== undefined ? "md-task-item" : undefined}>
              {item.checked !== undefined && (
                <span
                  className={`md-task-box ${item.checked ? "checked" : ""}`.trim()}
                  aria-hidden="true"
                >
                  {item.checked ? "✓" : ""}
                </span>
              )}
              <span>{renderInline(item.text, `${blockKey}-li-${li}`)}</span>
            </li>
          ))}
        </ListTag>
      );
    }
    case "paragraph":
      return (
        <p className="md-p">
          {block.lines.map((line, li) => (
            <Fragment key={`${blockKey}-p-${li}`}>
              {li > 0 && <br />}
              {renderInline(line, `${blockKey}-p-${li}`)}
            </Fragment>
          ))}
        </p>
      );
  }
});

export const MarkdownRenderer = memo(function MarkdownRenderer({
  content,
  className,
  streaming = false,
}: MarkdownRendererProps): JSX.Element {
  const incrementalCacheRef = useRef<{ stablePrefix: string; stableBlocks: MdBlock[] }>({
    stablePrefix: "",
    stableBlocks: [],
  });

  const blocks = useMemo(() => {
    const raw = content ?? "";
    if (!streaming) {
      incrementalCacheRef.current = { stablePrefix: "", stableBlocks: [] };
      return parseMarkdown(raw);
    }
    const normalized = raw.includes("\r") ? raw.replace(/\r\n/g, "\n") : raw;
    const cache = incrementalCacheRef.current;
    if (!normalized.startsWith(cache.stablePrefix)) {
      cache.stablePrefix = "";
      cache.stableBlocks = [];
    }
    const tail = normalized.slice(cache.stablePrefix.length);
    const splitAt = findLastStableBoundary(tail);
    if (splitAt > 0) {
      const newlyCompleted = parseMarkdown(tail.slice(0, splitAt));
      if (newlyCompleted.length > 0) {
        cache.stableBlocks = [...cache.stableBlocks, ...newlyCompleted];
      }
      cache.stablePrefix += tail.slice(0, splitAt);
    }
    const remainder = normalized.slice(cache.stablePrefix.length);
    const tailBlocks = remainder ? parseMarkdown(remainder) : [];
    return tailBlocks.length > 0 ? [...cache.stableBlocks, ...tailBlocks] : cache.stableBlocks;
  }, [content, streaming]);

  return (
    <div className={`md-root ${className ?? ""}`.trim()}>
      {blocks.map((block, idx) => {
        const key = `md-${idx}`;
        return <MarkdownBlockView key={key} block={block} blockKey={key} />;
      })}
    </div>
  );
});
