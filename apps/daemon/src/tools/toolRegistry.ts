import { MCP_TOOLS, type McpToolDef } from "../mcp/mcpBridge";

export type ToolScope = "global" | "project" | "peer" | "sidekick" | "verifier";

export interface ToolCatalogEntry {
  name: string;
  readOnly: boolean;
  description: string;
  inputSchema: Record<string, unknown>;
  outputSchema: Record<string, unknown>;
  allowedScopes?: ToolScope[];
}

/** The CodeMode tool itself: read-only, but never callable recursively from within CodeMode. */
export const CODEMODE_TOOL_NAME = "bf_codemode_query";

/** Tools that perform no mutation and never block on other agents. */
const READ_ONLY_TOOLS: ReadonlySet<string> = new Set([
  "bf_task_list",
  "bf_memory_search",
  "bf_fix_tasks_list",
  "bf_annotations_list",
  "bf_debate_list",
  "bf_subagent_status",
  "bf_skill_list",
  "bf_skill_read",
  CODEMODE_TOOL_NAME,
]);

/** Mutating tools are unavailable to verifiers (and readonly sidekicks) at the MCP layer. */
const MUTATING_SCOPES: ToolScope[] = ["global", "project", "peer", "sidekick"];
const MUTATING_TOOLS: ReadonlySet<string> = new Set([
  "bf_task_claim",
  "bf_task_update",
  "bf_handoff_write",
  "bf_fix_task_resolve",
  "bf_debate_post",
]);

const GENERIC_OUTPUT_SCHEMA: Record<string, unknown> = { type: "object", additionalProperties: true };

function toEntry(def: McpToolDef): ToolCatalogEntry {
  const entry: ToolCatalogEntry = {
    name: def.name,
    readOnly: READ_ONLY_TOOLS.has(def.name),
    description: def.description,
    inputSchema: def.inputSchema as unknown as Record<string, unknown>,
    outputSchema: { ...GENERIC_OUTPUT_SCHEMA },
  };
  if (MUTATING_TOOLS.has(def.name)) entry.allowedScopes = [...MUTATING_SCOPES];
  return entry;
}

export class ToolRegistry {
  private readonly entries: Map<string, ToolCatalogEntry>;

  constructor(defs: readonly McpToolDef[] = MCP_TOOLS) {
    this.entries = new Map(defs.map((d) => [d.name, toEntry(d)]));
  }

  listAll(): ToolCatalogEntry[] {
    return [...this.entries.values()];
  }

  /**
   * Tools safe to expose inside CodeMode: strictly read-only, excluding `bf_codemode_query`
   * itself (no recursion), and excluding blocking/mutating tools such as `bf_subagent_wait`.
   */
  listReadOnly(): ToolCatalogEntry[] {
    return this.listAll().filter((e) => e.readOnly && e.name !== CODEMODE_TOOL_NAME);
  }

  isReadOnly(toolName: string): boolean {
    return this.entries.get(toolName)?.readOnly === true;
  }

  getEntry(toolName: string): ToolCatalogEntry | undefined {
    return this.entries.get(toolName);
  }
}

export const toolRegistry = new ToolRegistry();
