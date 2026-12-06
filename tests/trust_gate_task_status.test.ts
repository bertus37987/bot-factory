import { describe, expect, it } from "bun:test";
import { MCP_TOOLS } from "../apps/daemon/src/mcp/mcpBridge";
import {
  MAIN_MANAGER_TOOL_DEFS,
  TEAM_LEAD_TOOL_DEFS,
} from "../apps/daemon/src/orchestration/agentTools";
import {
  AgentWritableTaskStatusSchema,
  isAgentWritableTaskStatus,
  TaskStatusSchema,
} from "../packages/shared/src/index";

/**
 * `verified` and `merged` are gate outcomes. The independent verifier produces `verified`
 * in a fresh cross-family session, and the merge handler produces `merged` after a real
 * git merge. Before this rule existed, `bf_task_update` accepted both, so a worker could
 * certify its own work and the board could claim a merge that never ran.
 *
 * These tests pin the two behaviors a caller can observe: the rule itself, and the tool
 * contracts that tell a model which statuses it may ask for.
 */

const GATE_OUTCOMES = ["verified", "merged"] as const;
const AGENT_WRITABLE = ["backlog", "ready", "claimed", "in_review", "blocked"] as const;

type ToolLike = {
  name: string;
  parametersJsonSchema?: unknown;
  inputSchema?: unknown;
};

function statusEnum(tool: ToolLike): unknown {
  const schema = (tool.parametersJsonSchema ?? tool.inputSchema) as
    | { properties?: Record<string, { enum?: unknown }> }
    | undefined;
  return schema?.properties?.status?.enum;
}

function toolsNamed(tools: readonly ToolLike[], name: string): ToolLike[] {
  return tools.filter((tool) => tool.name === name);
}

describe("Task status authority — gate outcomes are not agent-writable", () => {
  it("rejects verified and merged as agent-written statuses", () => {
    for (const status of GATE_OUTCOMES) {
      expect(isAgentWritableTaskStatus(status)).toBe(false);
    }
  });

  it("still allows every non-gate status an agent legitimately sets", () => {
    for (const status of AGENT_WRITABLE) {
      expect(isAgentWritableTaskStatus(status)).toBe(true);
    }
  });

  it("excludes gate outcomes from the agent-writable schema but keeps them readable", () => {
    expect(AgentWritableTaskStatusSchema.options).toEqual([...AGENT_WRITABLE]);
    // Reading and filtering by a gate outcome stays legal; only writing it is blocked.
    for (const status of GATE_OUTCOMES) {
      expect(TaskStatusSchema.options).toContain(status);
    }
  });

  it("advertises only agent-writable statuses on every bf_task_update surface", () => {
    const updateSurfaces = [
      ...toolsNamed(MAIN_MANAGER_TOOL_DEFS as ToolLike[], "bf_task_update"),
      ...toolsNamed(TEAM_LEAD_TOOL_DEFS as ToolLike[], "bf_task_update"),
      ...toolsNamed(MCP_TOOLS as unknown as ToolLike[], "bf_task_update"),
    ];

    // Guard against the test silently passing because a surface was renamed or removed.
    expect(updateSurfaces.length).toBeGreaterThanOrEqual(3);

    for (const surface of updateSurfaces) {
      const advertised = statusEnum(surface) as string[] | undefined;
      expect(advertised).toBeDefined();
      expect(advertised).toEqual([...AGENT_WRITABLE]);
      for (const gate of GATE_OUTCOMES) {
        expect(advertised).not.toContain(gate);
      }
    }
  });

  it("keeps the full status enum on bf_task_list so filtering by verified still works", () => {
    const listSurfaces = [
      ...toolsNamed(MAIN_MANAGER_TOOL_DEFS as ToolLike[], "bf_task_list"),
      ...toolsNamed(MCP_TOOLS as unknown as ToolLike[], "bf_task_list"),
    ];

    expect(listSurfaces.length).toBeGreaterThanOrEqual(2);

    for (const surface of listSurfaces) {
      const advertised = statusEnum(surface) as string[] | undefined;
      expect(advertised).toBeDefined();
      expect(advertised?.sort()).toEqual([...TaskStatusSchema.options].sort());
    }
  });
});
