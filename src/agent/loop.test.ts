// Unit tests for the PURE verified-escalation decision (loop.ts `shouldEscalate`). The precondition — a
// genuine verified failure after the self-fix budget — is the caller's; this helper only gates the three
// policy flags, so it's fully testable without a model, subprocess, or filesystem. The end-to-end wiring
// (runTurn actually returning { escalate }) is exercised deterministically by scripts/escalation-smoke.ts.
// Run: bun test src/agent/loop.test.ts
import { test, expect } from "bun:test";
import { runTurn, shouldEscalate, type TurnDeps } from "./loop.ts";
import type { Tool } from "./tools.ts";
import type { ModelResponse } from "../providers/types.ts";

test("shouldEscalate — default allowed path (escalation on, act mode, not aborted) → escalate", () => {
  expect(shouldEscalate({ canEscalateOnFailure: true, planMode: false, aborted: false })).toBe(true);
});

test("shouldEscalate — escalation OFF (cfg.escalation=false / apply-turn override) → never", () => {
  expect(shouldEscalate({ canEscalateOnFailure: false, planMode: false, aborted: false })).toBe(false);
  // undefined (dep not wired) is treated as off, not on — no accidental escalation.
  expect(shouldEscalate({ canEscalateOnFailure: undefined, planMode: false, aborted: false })).toBe(false);
});

test("shouldEscalate — Plan mode (read-only) → never, even with escalation on", () => {
  expect(shouldEscalate({ canEscalateOnFailure: true, planMode: true, aborted: false })).toBe(false);
});

test("shouldEscalate — aborted (ESC) → never, even with escalation on", () => {
  expect(shouldEscalate({ canEscalateOnFailure: true, planMode: false, aborted: true })).toBe(false);
});

test("shouldEscalate — all three gates must hold; any single failing gate blocks", () => {
  // Exhaustive truth table over the 3 flags: escalate iff on && !plan && !aborted.
  for (const on of [true, false]) for (const plan of [true, false]) for (const aborted of [true, false]) {
    const expected = on && !plan && !aborted;
    expect(shouldEscalate({ canEscalateOnFailure: on, planMode: plan, aborted })).toBe(expected);
  }
});

const stubStore = { searchSemantic: async () => [], listFacts: () => [], listRelationships: () => [] } as any;
const stubCfg = (extra: Record<string, unknown> = {}) =>
  ({ cwd: process.cwd(), dataDir: "/tmp/ob1-loop-test", apiKey: "k", provider: "openai", model: "m", baseUrl: "http://127.0.0.1:0", planMode: false, permissionMode: "autopilot", qualityMode: "off", repoMap: false, ...extra }) as any;

test("runTurn loop-breaker — resets after mutating tool calls so edit→verify cycles are not blocked", async () => {
  let verifyRuns = 0;
  const tools = new Map<string, Tool>([
    ["verify", { def: { name: "verify", description: "", input_schema: { type: "object" } }, mutating: false, run: async () => `run #${++verifyRuns}` }],
    ["edit_file", { def: { name: "edit_file", description: "", input_schema: { type: "object" } }, mutating: true, run: async () => "edited" }],
  ]);
  const tu = (name: string, input: any, i: number): ModelResponse => ({
    stop_reason: "tool_use",
    content: [{ type: "tool_use", id: `${name}-${i}`, name, input }],
    usage: { input_tokens: 1, output_tokens: 1 },
  });
  const seq: ModelResponse[] = [
    tu("edit_file", { path: "a.ts" }, 1), tu("verify", { checks: "test" }, 1),
    tu("edit_file", { path: "a.ts" }, 2), tu("verify", { checks: "test" }, 2),
    tu("edit_file", { path: "a.ts" }, 3), tu("verify", { checks: "test" }, 3),
    tu("edit_file", { path: "a.ts" }, 4), tu("verify", { checks: "test" }, 4),
    { stop_reason: "end_turn", content: [{ type: "text", text: "done" }], usage: { input_tokens: 1, output_tokens: 1 } },
  ];
  let idx = 0;
  const deps: TurnDeps = { cfg: stubCfg(), tools, store: stubStore, approve: async () => true, log: () => {}, _callModel: async () => seq[idx++] };
  await runTurn("fix tests", [], deps);
  expect(verifyRuns).toBe(4);
});

test("runTurn — Plan mode does not advertise or execute spawn_write_subagents", async () => {
  let sawSpawnWrite = false;
  let workerRan = false;
  const seq: ModelResponse[] = [
    { stop_reason: "tool_use", content: [{ type: "tool_use", id: "sw1", name: "spawn_write_subagents", input: { subtasks: [{ task: "edit", files: ["a.ts"] }] } }], usage: { input_tokens: 1, output_tokens: 1 } },
    { stop_reason: "end_turn", content: [{ type: "text", text: "ok" }], usage: { input_tokens: 1, output_tokens: 1 } },
  ];
  let idx = 0;
  const history: any[] = [];
  await runTurn("plan only", history, {
    cfg: stubCfg({ planMode: true }),
    tools: new Map(),
    store: stubStore,
    approve: async () => true,
    log: () => {},
    canSpawnWrite: true,
    _runWorker: (async () => { workerRan = true; return { label: "w", text: "", inputTokens: 0, outputTokens: 0, ok: true }; }) as any,
    _callModel: async (o) => {
      if (o.tools?.some((t) => t.name === "spawn_write_subagents")) sawSpawnWrite = true;
      return seq[idx++];
    },
  });
  expect(sawSpawnWrite).toBe(false);
  expect(workerRan).toBe(false);
  const tr = history.flatMap((m) => (Array.isArray(m.content) ? m.content : [])).find((b: any) => b.tool_use_id === "sw1");
  expect(tr?.is_error).toBe(true);
  expect(String(tr?.content)).toContain("Plan mode is read-only");
});
