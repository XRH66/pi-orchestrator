// starter-slice1/extensions/pi-orchestrator/orchestrator.batch8.claude.test.mjs
// 第八批“未”验收反向测试（主控编写，执行方未见）：打转拦截不得误伤“改完再跑”。
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { registerHooks } from "node:module";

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
const { settingsPaths } = await import("./extensionSettings.ts");

const BLOCK_REASON =
  "Blocked: the same call with identical arguments already ran twice with identical results. Try a different approach or ask the user with ask_user.";
const SAME_REASON_PREFIX = "收尾检查连续两次因同一原因未通过，已暂停，等你处理：";
const LIMIT_PREFIX = (n) => `收尾检查自动重试 ${n} 次仍未通过，已暂停，等你处理：`;

function makeRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "pi-orchestrator-batch8-"));
}

function removeRoot(root) {
  fs.rmSync(root, { recursive: true, force: true });
}

function writeValues(root, values) {
  const paths = settingsPaths(root, "pi-orchestrator");
  fs.mkdirSync(path.dirname(paths.valuesPath), { recursive: true });
  fs.writeFileSync(paths.valuesPath, JSON.stringify({ values, updatedAt: 1 }), "utf8");
  return paths.valuesPath;
}

function createHarness(options = {}) {
  const handlers = new Map();
  const tools = new Map();
  const entries = [...(options.branch ?? [])];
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
    async exec() {
      return execImpl();
    },
  };
  if (options.root) {
    piOrchestrator(pi, {
      runCommand: (...args) => pi.exec(...args),
      piAgentRoot: options.root,
      env: options.env ?? {},
      now: () => 1000,
      debugLog: () => {},
    });
  } else {
    piOrchestrator(pi, { runCommand: (...args) => pi.exec(...args) });
  }
  const ctx = {
    cwd: options.cwd ?? process.cwd(),
    getContextUsage: () => ({ tokens: 0 }),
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
    return emit("tool_call", { toolName: name, ...extra });
  }
  async function toolResult(name, extra = {}) {
    return emit("tool_result", {
      toolName: name,
      isError: false,
      content: [{ type: "text", text: "ok" }],
      ...extra,
    });
  }
  async function settle(extra = {}) {
    return emit("agent_before_settle", { outcome: "completed", entries: [], ...extra });
  }
  async function sync(tasks, extra = {}) {
    const tool = tools.get("orch_sync_tasks");
    assert.ok(tool);
    return tool.execute("call-sync", { tasks, ...extra }, undefined, () => {});
  }
  function lastState() {
    for (let i = entries.length - 1; i >= 0; i--) {
      if (entries[i].customType === "orch_task_state") return entries[i].data;
    }
    return undefined;
  }
  return { entries, notifications, emit, startUser, toolCall, toolResult, settle, sync, lastState };
}

const text = (t) => [{ type: "text", text: t }];

test("反向1：读两次同结果→编辑→再读，不得拦（中间有别的调用即算换了思路）", async () => {
  const h = createHarness();
  await h.startUser();
  for (const id of ["r1", "r2"]) {
    assert.equal(await h.toolCall("read", { toolCallId: id, input: { path: "a.ts" } }), undefined);
    await h.toolResult("read", { toolCallId: id, content: text("v1") });
  }
  assert.equal(await h.toolCall("edit", { toolCallId: "e1", input: { path: "a.ts", oldText: "x", newText: "y" } }), undefined);
  await h.toolResult("edit", { toolCallId: "e1", content: text("edited") });
  assert.equal(await h.toolCall("read", { toolCallId: "r3", input: { path: "a.ts" } }), undefined);
});

test("反向2：测试两次同样失败→改代码→重跑测试，不得拦", async () => {
  const h = createHarness();
  await h.startUser();
  const cmd = { command: "npm test" };
  for (const id of ["t1", "t2"]) {
    assert.equal(await h.toolCall("bash", { toolCallId: id, input: cmd }), undefined);
    await h.toolResult("bash", { toolCallId: id, content: text("FAIL 1 test") });
  }
  assert.equal(await h.toolCall("write", { toolCallId: "w1", input: { path: "a.ts", content: "fix" } }), undefined);
  await h.toolResult("write", { toolCallId: "w1", content: text("ok") });
  assert.equal(await h.toolCall("bash", { toolCallId: "t3", input: cmd }), undefined);
});

test("反向3：中间只夹豁免工具（emit_progress / orch_sync_tasks）仍算连续，第 3 次照拦", async () => {
  const h = createHarness();
  await h.startUser();
  const cmd = { command: "npm test" };
  for (const id of ["t1", "t2"]) {
    await h.toolCall("bash", { toolCallId: id, input: cmd });
    await h.toolResult("bash", { toolCallId: id, content: text("FAIL") });
    await h.toolCall("emit_progress", { toolCallId: id + "p", input: { message: "x" } });
    await h.toolResult("emit_progress", { toolCallId: id + "p", content: text("ok") });
  }
  assert.deepEqual(await h.toolCall("bash", { toolCallId: "t3", input: cmd }), { block: true, reason: BLOCK_REASON });
});

test("反向4：被拦后改走别的调用，再回到原调用时重新计数而非永久封死", async () => {
  const h = createHarness();
  await h.startUser();
  const cmd = { command: "npm test" };
  for (const id of ["t1", "t2"]) {
    await h.toolCall("bash", { toolCallId: id, input: cmd });
    await h.toolResult("bash", { toolCallId: id, content: text("FAIL") });
  }
  assert.ok(await h.toolCall("bash", { toolCallId: "t3", input: cmd }));
  await h.toolCall("read", { toolCallId: "r1", input: { path: "a.ts" } });
  await h.toolResult("read", { toolCallId: "r1", content: text("src") });
  assert.equal(await h.toolCall("bash", { toolCallId: "t4", input: cmd }), undefined);
});

test("反向5：修复后基本拦截不退化——同一路连续第 3 次仍拦", async () => {
  const h = createHarness();
  await h.startUser();
  const a = { command: "poll a" };
  for (const n of [1, 2]) {
    await h.toolCall("bash", { toolCallId: "a" + n, input: a });
    await h.toolResult("bash", { toolCallId: "a" + n, content: text("same-a") });
  }
  assert.deepEqual(await h.toolCall("bash", { toolCallId: "a3", input: a }), { block: true, reason: BLOCK_REASON });
});

test("反向6：任务清单按 id 合并——漏报的未完成任务仍在，门禁照拦", async () => {
  const h = createHarness();
  await h.startUser();
  await h.sync([
    { id: "t1", title: "写函数", status: "in_progress" },
    { id: "t2", title: "跑自测", status: "pending" },
  ]);
  await h.sync([{ id: "t1", title: "写函数", status: "done" }]);
  const tasks = h.lastState().tasks;
  assert.deepEqual(tasks.map((t) => `${t.id}:${t.status}`), ["t1:done", "t2:pending"]);
  const gate = await h.settle();
  assert.ok(gate && gate.continue === true, "漏报 t2 不能让门禁放行");
  assert.match(gate.entries.at(-1).content, /t2\[pending\]/);
});

test("反向7：部分更新保留原有字段；空数组显式清空", async () => {
  const h = createHarness();
  await h.startUser();
  await h.sync([{ id: "t1", title: "写函数", status: "in_progress", note: "先写" }]);
  await h.sync([{ id: "t1", title: "写函数", status: "done", verifyCmd: "echo ok" }]);
  const [t1] = h.lastState().tasks;
  assert.equal(t1.status, "done");
  assert.equal(t1.note, "先写");
  assert.equal(t1.verifyCmd, "echo ok");
  await h.sync([]);
  assert.deepEqual(h.lastState().tasks, []);
});
