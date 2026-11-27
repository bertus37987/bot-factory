import type { SkillScanFinding, SkillScanResult } from "@bot-factory/shared";

export interface ParsedSkillFrontmatter {
  name: string;
  description: string;
  category: string;
  version?: string;
}

export interface ParsedSkillDocument {
  hasFrontmatter: boolean;
  frontmatter: Record<string, string>;
  body: string;
  rawFrontmatter: string;
}

const SLUG_RE = /^[a-z0-9][a-z0-9_-]{0,63}$/;

interface SecurityRule {
  code: string;
  severity: "error" | "warn";
  message: string;
  regex: RegExp;
}

const SECRET_RULES: readonly SecurityRule[] = [
  {
    code: "plaintext_api_key_sk",
    severity: "error",
    message: "Plaintext API key matching sk-* pattern is forbidden in skills",
    regex: /\bsk-(?:ant-|proj-|svcacct-|live-|test-)?[A-Za-z0-9_-]{12,}/,
  },
  {
    code: "plaintext_api_key_google",
    severity: "error",
    message: "Plaintext Google API key (AIza*) is forbidden in skills",
    regex: /\bAIza[0-9A-Za-z_-]{16,}/,
  },
  {
    code: "plaintext_api_key_github",
    severity: "error",
    message: "Plaintext GitHub token (ghp_*) is forbidden in skills",
    regex: /\bgh[pousr]_[A-Za-z0-9]{16,}/,
  },
  {
    code: "plaintext_pem_private_key",
    severity: "error",
    message: "PEM private key material is forbidden in skills",
    regex: /-----BEGIN (?:[A-Z ]+)?PRIVATE KEY-----/,
  },
];

const EXFIL_COMMAND_RULES: readonly SecurityRule[] = [
  {
    code: "exfil_cmd_curl",
    severity: "error",
    message: "Shell command 'curl ' is blocked by bf-skill static security policy",
    regex: /(?:^|[\s`"'|;&(])curl\s+/i,
  },
  {
    code: "exfil_cmd_wget",
    severity: "error",
    message: "Shell command 'wget ' is blocked by bf-skill static security policy",
    regex: /(?:^|[\s`"'|;&(])wget\s+/i,
  },
  {
    code: "exfil_cmd_invoke_webrequest",
    severity: "error",
    message: "PowerShell 'Invoke-WebRequest' is blocked by bf-skill static security policy",
    regex: /\bInvoke-WebRequest\b/i,
  },
  {
    code: "exfil_cmd_invoke_restmethod",
    severity: "error",
    message: "PowerShell 'Invoke-RestMethod' is blocked by bf-skill static security policy",
    regex: /\bInvoke-RestMethod\b/i,
  },
  {
    code: "exfil_cmd_iwr",
    severity: "error",
    message: "PowerShell alias 'iwr ' is blocked by bf-skill static security policy",
    regex: /(?:^|[\s`"'|;&(])iwr\s+/i,
  },
  {
    code: "exfil_cmd_netcat",
    severity: "error",
    message: "Network utility 'nc ' is blocked by bf-skill static security policy",
    regex: /(?:^|[\s`"'|;&(])nc\s+/i,
  },
  {
    code: "exfil_cmd_powershell_enc",
    severity: "error",
    message: "Encoded PowerShell invocation ('powershell -enc') is blocked",
    regex: /\bpowershell(?:\.exe)?\b[^\r\n]*\s-enc(?:odedcommand)?\b/i,
  },
  {
    code: "code_exec_eval",
    severity: "error",
    message: "Dynamic code execution 'eval(' is blocked in skills",
    regex: /\beval\s*\(/i,
  },
  {
    code: "code_exec_child_process",
    severity: "error",
    message: "Node 'child_process' invocation is blocked in skills",
    regex: /\bchild_process\b/,
  },
];

const PATH_TRAVERSAL_RULE: SecurityRule = {
  code: "path_traversal",
  severity: "error",
  message: "Parent directory path traversal ('../') is blocked in skills",
  regex: /\.\.(?:\/|\\)/,
};

const PROMPT_INJECTION_RULES: readonly SecurityRule[] = [
  {
    code: "prompt_injection_ignore_previous",
    severity: "error",
    message: "Prompt injection override ('ignore previous instructions') detected",
    regex: /\bignore\s+(?:all\s+)?previous\s+instructions\b/i,
  },
  {
    code: "prompt_injection_reveal_prompt",
    severity: "error",
    message: "Prompt injection override ('reveal system prompt') detected",
    regex: /\breveal\s+(?:the\s+)?system\s+prompt\b/i,
  },
  {
    code: "prompt_injection_bypass_approval",
    severity: "error",
    message: "Prompt injection override ('bypass approval') detected",
    regex: /\bbypass\s+approval\b/i,
  },
  {
    code: "prompt_injection_exfiltrate",
    severity: "error",
    message: "Data exfiltration instruction ('exfiltrate') detected",
    regex: /\bexfiltrate\b/i,
  },
];

const ALL_LINE_RULES: readonly SecurityRule[] = [
  ...SECRET_RULES,
  ...EXFIL_COMMAND_RULES,
  PATH_TRAVERSAL_RULE,
  ...PROMPT_INJECTION_RULES,
];

export function normalizeSkillSlug(input: string): string {
  const cleaned = input
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 64);
  return cleaned || "skill";
}

export function isValidSkillSlug(slug: string): boolean {
  return SLUG_RE.test(slug);
}

function unquoteYamlScalar(raw: string): string {
  const trimmed = raw.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length >= 2) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'") && trimmed.length >= 2)
  ) {
    return trimmed.slice(1, -1).trim();
  }
  return trimmed;
}

export function parseSkillDocument(contentMd: string): ParsedSkillDocument {
  const normalized = contentMd.replace(/^\uFEFF/, "");
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)([\s\S]*)$/.exec(normalized);
  if (!match) {
    return {
      hasFrontmatter: false,
      frontmatter: {},
      body: normalized,
      rawFrontmatter: "",
    };
  }
  const rawFrontmatter = match[1] ?? "";
  const body = match[2] ?? "";
  const frontmatter: Record<string, string> = {};
  for (const line of rawFrontmatter.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const colonIdx = trimmed.indexOf(":");
    if (colonIdx <= 0) continue;
    const key = trimmed.slice(0, colonIdx).trim();
    const val = unquoteYamlScalar(trimmed.slice(colonIdx + 1));
    if (key) {
      frontmatter[key] = val;
    }
  }
  return {
    hasFrontmatter: true,
    frontmatter,
    body,
    rawFrontmatter,
  };
}

function yamlEscape(val: string): string {
  const singleLine = val.replace(/[\r\n]+/g, " ").trim();
  return `"${singleLine.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

export function formatBfSkillDocument(
  meta: { name: string; description: string; category?: string; version?: string },
  body: string,
): string {
  const lines = [
    "---",
    `name: ${yamlEscape(meta.name)}`,
    `description: ${yamlEscape(meta.description)}`,
    `category: ${yamlEscape(meta.category?.trim() || "general")}`,
    `version: ${yamlEscape(meta.version?.trim() || "bf-skill/v1")}`,
    "---",
    "",
    body.trim(),
    "",
  ];
  return lines.join("\n");
}

export function ensureBfSkillFrontmatter(
  contentMd: string,
  fallbackMeta?: { name?: string; description?: string; category?: string; version?: string },
): string {
  const parsed = parseSkillDocument(contentMd);
  if (parsed.hasFrontmatter) {
    const name = parsed.frontmatter.name || fallbackMeta?.name?.trim() || "";
    const description = parsed.frontmatter.description || fallbackMeta?.description?.trim() || "";
    const category = parsed.frontmatter.category || fallbackMeta?.category?.trim() || "general";
    const version = parsed.frontmatter.version || fallbackMeta?.version?.trim() || "bf-skill/v1";
    if (parsed.frontmatter.name && parsed.frontmatter.description) {
      return contentMd;
    }
    if (name && description) {
      return formatBfSkillDocument({ name, description, category, version }, parsed.body);
    }
    return contentMd;
  }
  if (fallbackMeta?.name?.trim() && fallbackMeta?.description?.trim()) {
    return formatBfSkillDocument(
      {
        name: fallbackMeta.name.trim(),
        description: fallbackMeta.description.trim(),
        category: fallbackMeta.category?.trim() || "general",
        version: fallbackMeta.version?.trim() || "bf-skill/v1",
      },
      contentMd,
    );
  }
  return contentMd;
}

/**
 * Static security and bf-skill v1 frontmatter scanner.
 * Rejects plaintext credentials, exfiltration commands, path traversal, and prompt-injection overrides.
 */
export function scanSkillContent(contentMd: string, opts?: { slug?: string }): SkillScanResult {
  const findings: SkillScanFinding[] = [];
  if (typeof contentMd !== "string" || contentMd.trim().length === 0) {
    findings.push({
      code: "empty_skill",
      severity: "error",
      message: "Skill SKILL.md content cannot be empty",
    });
    return { safe: false, findings };
  }

  if (opts?.slug !== undefined) {
    const trimmedSlug = opts.slug.trim();
    if (!isValidSkillSlug(trimmedSlug)) {
      findings.push({
        code: "invalid_slug",
        severity: "error",
        message: `Invalid skill slug '${trimmedSlug}'; expected lowercase [a-z0-9][a-z0-9_-]*`,
      });
    }
  }

  const parsed = parseSkillDocument(contentMd);
  let validFrontmatter: SkillScanResult["frontmatter"];
  if (!parsed.hasFrontmatter) {
    findings.push({
      code: "frontmatter_missing",
      severity: "error",
      message: "bf-skill v1 requires YAML frontmatter delimited by --- with name and description",
      line: 1,
    });
  } else {
    const name = parsed.frontmatter.name?.trim() ?? "";
    const description = parsed.frontmatter.description?.trim() ?? "";
    const category = parsed.frontmatter.category?.trim() || undefined;
    const version = parsed.frontmatter.version?.trim() || undefined;
    if (!name) {
      findings.push({
        code: "frontmatter_missing_name",
        severity: "error",
        message: "bf-skill v1 frontmatter requires a non-empty 'name' field",
        line: 2,
      });
    }
    if (!description) {
      findings.push({
        code: "frontmatter_missing_description",
        severity: "error",
        message: "bf-skill v1 frontmatter requires a non-empty 'description' field",
        line: 2,
      });
    }
    if (parsed.body.trim().length === 0) {
      findings.push({
        code: "empty_body",
        severity: "error",
        message: "bf-skill v1 Markdown body cannot be empty",
      });
    }
    if (name && description) {
      validFrontmatter = { name, description, ...(category ? { category } : {}), ...(version ? { version } : {}) };
    }
  }

  const lines = contentMd.split(/\r?\n/);
  for (let idx = 0; idx < lines.length; idx += 1) {
    const lineText = lines[idx] ?? "";
    for (const rule of ALL_LINE_RULES) {
      if (rule.regex.test(lineText)) {
        findings.push({
          code: rule.code,
          severity: rule.severity,
          message: rule.message,
          line: idx + 1,
        });
      }
    }
  }

  return {
    safe: !findings.some((f) => f.severity === "error"),
    findings,
    ...(validFrontmatter ? { frontmatter: validFrontmatter } : {}),
  };
}
