import { describe, expect, it } from "bun:test";
import type { EngineOperations } from "../apps/daemon/src/orchestration/engineContext";
import { handleMcpToolCall } from "../apps/daemon/src/orchestration/engineMcpTools";
import { clampCodeModeLimits, executeCodeModeQuery, toolRegistry } from "../apps/daemon/src/tools";

const SECRET = "sk-supersecretvalue1234";

function fakeCtx(agentOverrides: Record<string, unknown> = {}) {
  const claimed: string[] = [];
  const agent = { id: "agt1", projectId: "prj1", status: "idle", scope: "peer", ...agentOverrides };
  const ctx = {
    db: {
      getProject: (id: string) => (id === "prj1" ? { id: "prj1", slug: "demo", rootPath: "." } : null),
      getAgent: (id: string) => (id === "agt1" ? agent : null),
      listTasks: () => [{ id: "t1", projectId: "prj1", status: "ready", title: `leak ${SECRET}` }],
      listAnnotations: () => [],
      listDebates: () => [],
      listSkills: () => [
        { slug: "a", name: "A", description: "d", category: "c", contentMd: "x", source: "user", enabled: true },
      ],
      getSkillBySlug: () => null,
      upsertTask: (t: { id: string }) => claimed.push(t.id),
    },
    scrubber: { scrub: (s: string) => s.split(SECRET).join("[REDACTED]") },
    memory: { search: () => [] },
  } as unknown as EngineOperations;
  return { ctx, claimed };
}

const body = { projectId: "prj1", agentId: "agt1" };

describe("ToolRegistry", () => {
  it("lists read-only tools without codemode, mutators or wait", () => {
    const names = toolRegistry.listReadOnly().map((e) => e.name);
    expect(names.sort()).toEqual(
      [
        "bf_annotations_list",
        "bf_debate_list",
        "bf_fix_tasks_list",
        "bf_memory_search",
        "bf_skill_list",
        "bf_skill_read",
        "bf_subagent_status",
        "bf_task_list",
      ].sort(),
    );
    expect(toolRegistry.isReadOnly("bf_codemode_query")).toBe(true);
    expect(toolRegistry.isReadOnly("bf_subagent_wait")).toBe(false);
    expect(toolRegistry.getEntry("bf_task_claim")?.readOnly).toBe(false);
    expect(toolRegistry.listAll().length).toBe(19);
  });
});

describe("bf_codemode_query", () => {
  it("returns non-null composed values and scrubs secrets", async () => {
    const { ctx } = fakeCtx();
    const res = await executeCodeModeQuery(
      ctx,
      body,
      `const t = await tools.bf_task_list({}); const s = await tools.bf_skill_list({}); console.log("${SECRET}"); return { n: t.tasks.length, title: t.tasks[0].title, skills: s.skills.length };`,
    );
    expect(res.ok).toBe(true);
    expect(res.value).toEqual({ n: 1, title: "leak [REDACTED]", skills: 1 });
    expect(res.logs).toEqual(["[REDACTED]"]);
    expect(res.toolCalls.map((c) => c.name)).toEqual(["bf_task_list", "bf_skill_list"]);
  });

  it("does not expose mutating or recursive tools", async () => {
    const { ctx, claimed } = fakeCtx();
    for (const name of ["bf_task_claim", "bf_codemode_query", "bf_subagent_wait"]) {
      const res = await executeCodeModeQuery(ctx, body, `return await tools.${name}({});`);
      expect(res.ok).toBe(false);
    }
    expect(claimed).toEqual([]);
  });

  it("re-enters handleMcpToolCall checks (paused agent, wrong project)", async () => {
    const paused = fakeCtx({ status: "paused" }).ctx;
    const res = await executeCodeModeQuery(paused, body, "return await tools.bf_task_list({});");
    expect(res.value).toEqual({ error: "agent_not_active:paused" });
    const { ctx } = fakeCtx();
    const bad = await executeCodeModeQuery(ctx, { projectId: "nope", agentId: "agt1" }, "return await tools.bf_task_list({});");
    expect(bad.value).toEqual({ error: "project_not_found" });
  });

  it("enforces max tool calls and clamps limits to hard ceilings", async () => {
    expect(clampCodeModeLimits({ timeoutMs: 999999, maxToolCalls: 999, maxOutputBytes: 10 ** 9 })).toEqual({
      timeoutMs: 5000,
      maxToolCalls: 32,
      maxOutputBytes: 65536,
    });
    const { ctx } = fakeCtx();
    const res = await executeCodeModeQuery(
      ctx,
      body,
      "for (let i = 0; i < 5; i++) { await tools.bf_task_list({}); } return 1;",
      { maxToolCalls: 2 },
    );
    expect(res.ok).toBe(false);
  });

  it("is reachable through handleMcpToolCall and validates code", async () => {
    const { ctx } = fakeCtx();
    expect(await handleMcpToolCall(ctx, "bf_codemode_query", { ...body, args: { code: "  " } })).toEqual({
      error: "codemode_code_required",
    });
    const res = (await handleMcpToolCall(ctx, "bf_codemode_query", {
      ...body,
      args: { code: "return await tools.bf_annotations_list({});" },
    })) as { ok: boolean; value: unknown };
    expect(res.ok).toBe(true);
    expect(res.value).toEqual({ annotations: [] });
  });

  it("terminates runaway programs within the timeout without crashing", async () => {
    const { ctx } = fakeCtx();
    const started = Date.now();
    const res = await executeCodeModeQuery(ctx, body, "while (true) {}", { timeoutMs: 200 });
    expect(res.ok).toBe(false);
    expect(Date.now() - started).toBeLessThan(4000);
  });
});
