import { describe, expect, it, setDefaultTimeout } from "bun:test";
import { resolveBridgeToken } from "../apps/daemon/src/orchestration/engine";

setDefaultTimeout(30_000);

// The defect this covers: engine.ts used to fall back to runtimeCfg.sessionToken for any MCP-capable
// agent without a projectId. That is the daemon master token, and /api/mcp/ treats a master-token
// caller as unscoped (it may name any projectId and agentId per call), so a global agent held
// daemon-wide authority in place of its own scope.

type BridgeAgent = Parameters<typeof resolveBridgeToken>[0];

function makeAgent(over: Partial<Record<keyof BridgeAgent, unknown>> = {}): BridgeAgent {
  return { id: "agent-1", projectId: "proj-1", runtimeType: "acp_stdio", ...over } as BridgeAgent;
}

function recorder() {
  const calls: Array<{ projectId: string; agentId: string; sessionId: string }> = [];
  const mint = (projectId: string, agentId: string, sessionId: string): string => {
    calls.push({ projectId, agentId, sessionId });
    return `bfmcp_${calls.length}`;
  };
  return { calls, mint };
}

describe("engine bridge token selection", () => {
  it("mints a scoped token for a project-bound MCP agent", () => {
    const { calls, mint } = recorder();
    expect(resolveBridgeToken(makeAgent(), "session-1", mint)).toBe("bfmcp_1");
    expect(calls).toEqual([{ projectId: "proj-1", agentId: "agent-1", sessionId: "session-1" }]);
  });

  it("binds a projectless agent to the global sentinel, never to a pass-through token", () => {
    const { calls, mint } = recorder();
    expect(resolveBridgeToken(makeAgent({ projectId: null }), "session-1", mint)).toBe("bfmcp_1");
    expect(calls).toEqual([{ projectId: "global", agentId: "agent-1", sessionId: "session-1" }]);
  });

  it("binds a cli_stream agent with no project to the global sentinel too", () => {
    const { calls, mint } = recorder();
    resolveBridgeToken(makeAgent({ projectId: undefined, runtimeType: "cli_stream" }), "s", mint);
    expect(calls).toEqual([{ projectId: "global", agentId: "agent-1", sessionId: "s" }]);
  });

  it("hands no token at all to a runtime that cannot carry MCP", () => {
    const { calls, mint } = recorder();
    expect(resolveBridgeToken(makeAgent({ runtimeType: "native_http" }), "session-1", mint)).toBeNull();
    expect(calls).toEqual([]);
  });
});
