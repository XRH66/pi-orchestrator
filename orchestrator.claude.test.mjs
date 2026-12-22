// 主控（Claude）第三批反向验收：执行方没见过的场景。
// Run: node --test starter-slice1/extensions/pi-orchestrator/orchestrator.claude.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";

// Pi injects the real typebox at runtime; the workspace intentionally has no local install.
const typeboxSource = `
const leaf = (kind, extra = {}) => ({ kind, ...extra });
export const Type = {
  Object: (properties) => ({ kind: "object", properties }),
  Array: (items, opts = {}) => ({ kind: "array", items, ...opts }),
  Union: (anyOf) => ({ kind: "union", anyOf }),
  Literal: (value) => ({ kind: "literal", value }),
  Optional: (schema) => ({ ...schema, optional: true }),
  String: (opts) => leaf("string", opts),
  Number: (opts) => leaf("number", opts),
  Boolean: (opts) => leaf("boolean", opts),
};
`;
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "typebox") {
      return { shortCircuit: true, url: "data:text/javascript," + encodeURIComponent(typeboxSource) };
    }
    return nextResolve(specifier, context);
  },
});
const { default: piOrchestrator } = await import("./index.ts");

const ALL_STATUSES = ["pending", "in_progress", "done", "blocked", "failed", "needs_confirm", "needs_followup"];
const REMINDER_PATTERN = /task board is still empty/;

function resultText(result) {
  if (!result || !Array.isArray(result.content)) return "";
  return result.content.map((b) => (b && b.type === "text" ? b.text : "")).join("\n");
}

function createHarness(options = {}) {
  const handlers = new Map();
  const tools = new Map();
  const entries = [...(options.branch ?? [])];
  const execCalls = [];
  const notifications = [];
  const execImpl = options.exec ?? (async () => ({ code: 0, stdout: "", stderr: "" }));
  const pi = {
    on(event, handler) {
      if (!handlers.has(event)) handlers.set(event, []);
      handlers.get(event).push(handler);
    },
    registerTool(def) {
      tools.set(def.name, def);
    },
    appendEntry(customType, data) {
      entries.push({ type: "custom", customType, data: structuredClone(data) });
    },
    events: { on() {} },
    async exec(command, args, execOptions) {
      execCalls.push({ command, args, execOptions });
      return execImpl(command, args, execOptions);
    },
  };
  piOrchestrator(pi, { runCommand: (...args) => pi.exec(...args) });
  const ctx = {
    cwd: options.cwd ?? process.cwd(),
    getContextUsage: () => ({ tokens: options.tokens ?? 0 }),
    sessionManager: { getBranch: () => entries, getEntries: () => entries, getSessionId: () => "s1" },
    ui: { notify: (msg, level) => notifications.push({ msg, level }) },
  };
  async function emit(event, payload, useCtx = ctx) {
    let result;
    for (const handler of handlers.get(event) ?? []) {
      const r = await handler(payload, useCtx);
      if (r !== undefined) result = r;
    }
    return result;
  }
  async function startUser(content = "go") {
    await emit("before_agent_start", { messageType: "user", message: { content } });
  }
  async function toolCall(name, extra = {}) {
    await emit("tool_call", { toolName: name, ...extra });
  }
  async function toolResult(name, extra = {}) {
    return emit("tool_result", {
      toolName: name,
      isError: false,
      content: [{ type: "text", text: "ok" }],
      ...extra,
    });
  }
  async function work(name = "bash", extra = {}) {
    await toolCall(name, extra);
    return toolResult(name, extra);
  }
  async function settle(extra = {}) {
    return emit("agent_before_settle", { outcome: "completed", entries: [], ...extra });
  }
  async function sync(tasks, extra = {}) {
    const tool = tools.get("orch_sync_tasks");
    assert.ok(tool, "orch_sync_tasks should be registered");
    return tool.execute("call-sync", { tasks, ...extra }, undefined, () => {});
  }
  function lastState() {
    for (let i = entries.length - 1; i >= 0; i--) {
      if (entries[i].customType === "orch_task_state") return entries[i].data;
    }
    return undefined;
  }
  return {
    pi, ctx, entries, tools, execCalls, notifications,
    emit, startUser, toolCall, toolResult, work, settle, sync, lastState,
  };
}

function assertGateContinues(result, pattern) {
  assert.ok(result && result.continue === true, "settle gate should force continue");
  assert.ok(Array.isArray(result.entries) && result.entries.length > 0);
  const gate = result.entries[result.entries.length - 1];
  assert.equal(gate.customType, "orch_settle_gate");
  assert.equal(gate.display, true);
  assert.match(gate.content, /\[SETTLE_GATE \d+\/6\]/);
  if (pattern) assert.match(gate.content, pattern);
  return gate;
}

function oldStateEntry(tasks, overrides = {}) {
  return {
    type: "custom",
    customType: "orch_task_state",
    data: {
      tasks,
      tasksVerified: false,
      settleRetries: 0,
      consecutiveFineGrainedOps: 0,
      activeBgTaskIds: [],
      isolationWarnedAtTokens: 0,
      ...overrides,
    },
  };
}

const T3 = (s) => [
  { id: "a", title: "A", status: s[0] },
  { id: "b", title: "B", status: s[1] },
  { id: "c", title: "C", status: s[2] },
];

test("主控：完成看板的同一次调用里就带了 assumptions，不再提醒", async () => {
  const h = createHarness();
  await h.startUser();
  await h.sync(T3(["pending", "pending", "pending"]));
  const r = await h.sync(T3(["done", "done", "needs_confirm"]), { assumptions: ["N/A 行不计入合计"] });
  assert.doesNotMatch(resultText(r), /\[ORCH_HINT\]/);
  assert.match(resultText(r), /\(1 assumptions\)/);
  assert.deepEqual(r.details.assumptions, ["N/A 行不计入合计"]);
});

test("主控：看板先回到未完成再完成，提醒仍只出现一次", async () => {
  const h = createHarness();
  await h.startUser();
  const first = await h.sync(T3(["done", "done", "done"]));
  assert.match(resultText(first), /\[ORCH_HINT\]/);
  await h.sync(T3(["done", "in_progress", "done"]));
  const second = await h.sync(T3(["done", "done", "done"]));
  assert.doesNotMatch(resultText(second), /\[ORCH_HINT\]/);
});

test("主控：xh_bg_wake 里状态不是终态的任务不清掉，门禁照常放行等待", async () => {
  const h = createHarness();
  await h.startUser();
  const details = { task: { id: "t1", name: "t1", status: "running" } };
  h.entries.push({ type: "message", message: { role: "toolResult", toolName: "bg_run", content: [{ type: "text", text: "Started t1" }], details } });
  await h.toolResult("bg_run", { details });
  h.entries.push({
    type: "custom_message", customType: "xh_bg_wake", display: true,
    content: "[XH_BG_WAKE] weird", details: { tasks: [{ id: "t1", name: "t1", status: "running" }], coalescedMs: 0 },
  });
  assert.equal(await h.settle(), undefined);
  assert.deepEqual(h.lastState().activeBgTaskIds, ["t1"]);
});

test("主控：xh_bg_wake 缺 details 或 tasks 不是数组时不崩、不清任务", async () => {
  const h = createHarness();
  await h.startUser();
  const details = { task: { id: "t2", name: "t2", status: "running" } };
  h.entries.push({ type: "message", message: { role: "toolResult", toolName: "bg_run", content: [{ type: "text", text: "Started t2" }], details } });
  await h.toolResult("bg_run", { details });
  h.entries.push({ type: "custom_message", customType: "xh_bg_wake", display: true, content: "[XH_BG_WAKE] t2 completed" });
  h.entries.push({ type: "custom_message", customType: "xh_bg_wake", display: true, content: "x", details: { tasks: "t2" } });
  await h.emit("before_agent_start", { messageType: "custom", message: { customType: "xh_bg_wake", content: "x", details: { tasks: null } } });
  assert.equal(await h.settle(), undefined);
  assert.deepEqual(h.lastState().activeBgTaskIds, ["t2"]);
});

test("主控：assumptions 传非字符串元素时被转成字符串，不抛错", async () => {
  const h = createHarness();
  const r = await h.sync(T3(["pending", "pending", "pending"]), { assumptions: ["a", 3] });
  assert.deepEqual(r.details.assumptions, ["a", "3"]);
});
