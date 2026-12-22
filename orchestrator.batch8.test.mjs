// starter-slice1/extensions/pi-orchestrator/orchestrator.batch8.test.mjs
// Batch 8 tests: settle gate signature/notifications and repeat-call interception.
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

function gateText(result) {
  assert.ok(result && result.continue === true, "expected settle gate to continue");
  const gate = result.entries[result.entries.length - 1];
  assert.equal(gate.customType, "orch_settle_gate");
  assert.equal(gate.display, true);
  return gate.content;
}

test("门禁：同一原因连续两次即停，通知格式正确且原因中文≤200字", async () => {
  const h = createHarness();
  await h.startUser();
  await h.sync([
    { id: "2", title: "Working", status: "in_progress" },
    { id: "4", title: "Queued", status: "pending" },
  ]);
  const first = gateText(await h.settle());
  assert.ok(first.startsWith("[SETTLE_GATE 1/3]\n"));
  assert.match(first, /Open tasks remain \(2\): 2\[in_progress\], 4\[pending\]/);
  assert.equal(typeof h.lastState().lastSettleSignature, "string");
  assert.equal(h.lastState().settleRetries, 1);

  const stopped = await h.settle();
  assert.equal(stopped, undefined, "same reason twice hands control back");
  assert.equal(h.notifications.length, 1);
  const notice = h.notifications[0];
  assert.equal(notice.level, "warning");
  assert.equal(notice.msg, "收尾检查连续两次因同一原因未通过，已暂停，等你处理：未完成任务 2 个：Working（进行中）、Queued（未开始）");
  assert.ok(notice.msg.length <= 200);
  assert.equal(h.lastState().settleRetries, 1, "stopped retry is not counted as another rejection");
});

test("门禁：原因变化时照常打回，默认最多 3 次，第四次按上限通知", async () => {
  const h = createHarness();
  await h.startUser();
  const ids = ["a", "b", "c"];
  for (let i = 0; i < ids.length; i++) {
    await h.sync([]); // 合并语义下显式清空，换一组任务以改变门禁原因
    await h.sync([{ id: ids[i], title: ids[i], status: "pending" }]);
    const gate = gateText(await h.settle());
    assert.ok(gate.startsWith(`[SETTLE_GATE ${i + 1}/3]\n`));
    assert.ok(gate.includes(`${ids[i]}[pending]`));
  }
  await h.sync([]); // 合并语义下显式清空，换一组任务以改变门禁原因
  await h.sync([{ id: "d", title: "D", status: "pending" }]);
  const stopped = await h.settle();
  assert.equal(stopped, undefined);
  assert.equal(h.notifications.length, 1);
  assert.equal(h.notifications[0].level, "warning");
  assert.ok(h.notifications[0].msg.startsWith(LIMIT_PREFIX(3)));
  assert.ok(h.notifications[0].msg.includes("未完成任务 1 个：D（未开始）"));
  assert.ok(h.notifications[0].msg.length <= 200);
  assert.equal(h.lastState().settleRetries, 3);
});

test("门禁：签名按排序后的集合比较，任务顺序变化仍算同因", async () => {
  const h = createHarness();
  await h.startUser();
  await h.sync([
    { id: "b", title: "B", status: "in_progress" },
    { id: "a", title: "A", status: "pending" },
  ]);
  gateText(await h.settle());
  const sig = h.lastState().lastSettleSignature;
  await h.sync([
    { id: "a", title: "A", status: "pending" },
    { id: "b", title: "B", status: "in_progress" },
  ]);
  const stopped = await h.settle();
  assert.equal(stopped, undefined);
  assert.equal(h.notifications.length, 1);
  assert.ok(h.notifications[0].msg.startsWith(SAME_REASON_PREFIX));
  assert.equal(h.lastState().lastSettleSignature, sig);
});

test("门禁：确定性校验失败按条目签名，同一失败两次即停", async () => {
  const h = createHarness({ exec: async () => ({ code: 3, stdout: "", stderr: "boom" }) });
  await h.startUser();
  await h.sync([{ id: "d1", title: "Verify", status: "done", verifyCmd: "exit 3" }]);
  const first = gateText(await h.settle());
  assert.ok(first.startsWith("[SETTLE_GATE 1/3]\n"));
  assert.match(first, /Task d1 verifyCmd failed \(exit=3/);
  const stopped = await h.settle();
  assert.equal(stopped, undefined);
  assert.equal(h.notifications.length, 1);
  assert.equal(h.notifications[0].level, "warning");
  assert.ok(h.notifications[0].msg.startsWith(SAME_REASON_PREFIX));
  assert.ok(h.notifications[0].msg.includes("校验失败 1 项"));
});

test("门禁：DSML 泄漏签名同因两次即停，中文原因写明泄漏", async () => {
  const h = createHarness();
  h.entries.push({
    type: "message",
    message: { role: "assistant", content: [{ type: "text", text: "<｜DSML｜tool_calls>oops" }] },
  });
  await h.startUser();
  const first = gateText(await h.settle());
  assert.ok(first.startsWith("[SETTLE_GATE 1/3]\n"));
  assert.match(first, /Raw DSML tool markup leaked/);
  const stopped = await h.settle();
  assert.equal(stopped, undefined);
  assert.equal(h.notifications.length, 1);
  assert.ok(h.notifications[0].msg.startsWith(SAME_REASON_PREFIX));
  assert.match(h.notifications[0].msg, /工具调用标记/);
});

test("门禁：用户改 maxSettleRetries 后按新值，上限通知带新 N", async () => {
  const root = makeRoot();
  try {
    writeValues(root, { maxSettleRetries: 2 });
    const h = createHarness({ root });
    await h.startUser();
    await h.sync([]); // 合并语义下显式清空，换一组任务以改变门禁原因
    await h.sync([{ id: "a", title: "A", status: "pending" }]);
    assert.ok(gateText(await h.settle()).startsWith("[SETTLE_GATE 1/2]\n"));
    await h.sync([]); // 合并语义下显式清空，换一组任务以改变门禁原因
    await h.sync([{ id: "b", title: "B", status: "pending" }]);
    assert.ok(gateText(await h.settle()).startsWith("[SETTLE_GATE 2/2]\n"));
    await h.sync([]); // 合并语义下显式清空，换一组任务以改变门禁原因
    await h.sync([{ id: "c", title: "C", status: "pending" }]);
    assert.equal(await h.settle(), undefined);
    assert.equal(h.notifications.length, 1);
    assert.ok(h.notifications[0].msg.startsWith(LIMIT_PREFIX(2)));
    assert.ok(h.notifications[0].msg.includes("未完成任务 1 个：C（未开始）"));
  } finally {
    removeRoot(root);
  }
});

test("门禁：新用户消息清空签名和补检次数；签名可随 state 恢复", async () => {
  const h = createHarness();
  await h.startUser();
  await h.sync([{ id: "open", title: "Open", status: "pending" }]);
  gateText(await h.settle());
  assert.ok(h.lastState().lastSettleSignature);
  assert.equal(h.lastState().settleRetries, 1);

  await h.startUser("next request");
  assert.equal(h.lastState().lastSettleSignature, null);
  assert.equal(h.lastState().settleRetries, 0);
  assert.ok(gateText(await h.settle()).startsWith("[SETTLE_GATE 1/3]\n"), "same reason after a new user message is rejected again");

  const restored = createHarness({ branch: h.entries });
  await restored.emit("session_start", {}, restored.ctx);
  assert.equal(restored.lastState().settleRetries, 1);
  assert.equal(typeof restored.lastState().lastSettleSignature, "string");
  assert.equal(await restored.settle(), undefined, "persisted signature survives restore");
  assert.equal(restored.notifications.length, 1);
  assert.ok(restored.notifications[0].msg.startsWith(SAME_REASON_PREFIX));
});

test("门禁：原因过长时通知截断到 200 字以内", async () => {
  const h = createHarness();
  await h.startUser();
  const tasks = Array.from({ length: 30 }, (_, i) => ({
    id: "task-with-a-long-id-" + String(i).padStart(3, "0"),
    title: "T",
    status: "pending",
  }));
  await h.sync(tasks);
  gateText(await h.settle());
  assert.equal(await h.settle(), undefined);
  const msg = h.notifications[0].msg;
  assert.ok(msg.startsWith(SAME_REASON_PREFIX));
  assert.ok(msg.length <= 200, "notice length " + msg.length);
  assert.ok(msg.endsWith("…"));
});

test("打转拦截：同工具同规范化参数且前两次结果文字相同，第 3 次拦下", async () => {
  const h = createHarness();
  await h.startUser();
  assert.equal(await h.toolCall("bash", { toolCallId: "c1", input: { command: "echo hi", path: " a " } }), undefined);
  await h.toolResult("bash", { toolCallId: "c1", content: [{ type: "text", text: "same" }, { type: "image", data: "x" }] });
  assert.equal(await h.toolCall("bash", { toolCallId: "c2", input: { path: "a", command: "  echo hi  " } }), undefined);
  await h.toolResult("bash", { toolCallId: "c2", content: [{ type: "text", text: "same" }, { type: "image", data: "y" }] });
  const blocked = await h.toolCall("bash", { toolCallId: "c3", input: { command: "echo hi", path: "a" } });
  assert.deepEqual(blocked, { block: true, reason: BLOCK_REASON });
  assert.equal(await h.toolCall("bash", { toolCallId: "c4", input: { command: "other" } }), undefined);
});

test("打转拦截：同参但结果不同不拦（轮询增长）", async () => {
  const h = createHarness();
  await h.startUser();
  for (let i = 1; i <= 4; i++) {
    assert.equal(await h.toolCall("read", { toolCallId: "r" + i, input: { path: "log.txt" } }), undefined);
    await h.toolResult("read", { toolCallId: "r" + i, content: [{ type: "text", text: "line " + i }] });
  }
});

test("打转拦截：豁免工具不拦", async () => {
  for (const toolName of ["ask_user", "orch_sync_tasks", "emit_progress", "xh_bg_expect_quiet"]) {
    const h = createHarness();
    await h.startUser();
    for (let i = 1; i <= 4; i++) {
      const res = await h.toolCall(toolName, { toolCallId: toolName + i, input: { same: true } });
      assert.equal(res, undefined, toolName + " must be exempt");
      await h.toolResult(toolName, { toolCallId: toolName + i, content: [{ type: "text", text: "ok" }] });
    }
  }
});

test("打转拦截：新一轮用户消息清零计数", async () => {
  const h = createHarness();
  await h.startUser("first");
  for (let i = 1; i <= 2; i++) {
    assert.equal(await h.toolCall("bash", { toolCallId: "a" + i, input: { command: "ls" } }), undefined);
    await h.toolResult("bash", { toolCallId: "a" + i, content: [{ type: "text", text: "same" }] });
  }
  assert.equal((await h.toolCall("bash", { toolCallId: "a3", input: { command: "ls" } }))?.block, true);

  await h.startUser("second");
  assert.equal(await h.toolCall("bash", { toolCallId: "b1", input: { command: "ls" } }), undefined);
  await h.toolResult("bash", { toolCallId: "b1", content: [{ type: "text", text: "same" }] });
  assert.equal(await h.toolCall("bash", { toolCallId: "b2", input: { command: "ls" } }), undefined);
  await h.toolResult("bash", { toolCallId: "b2", content: [{ type: "text", text: "same" }] });
  assert.deepEqual(await h.toolCall("bash", { toolCallId: "b3", input: { command: "ls" } }), {
    block: true,
    reason: BLOCK_REASON,
  });
});

test("打转拦截：repeatCallLimit=0 关闭，1 视为 2（配置与行为）", async () => {
  const offRoot = makeRoot();
  try {
    writeValues(offRoot, { repeatCallLimit: 0 });
    const h = createHarness({ root: offRoot });
    const schema = JSON.parse(fs.readFileSync(settingsPaths(offRoot, "pi-orchestrator").schemaPath, "utf8"));
    assert.deepEqual(schema.effective.repeatCallLimit, { value: 0, source: "file" });
    await h.startUser();
    for (let i = 1; i <= 5; i++) {
      assert.equal(await h.toolCall("bash", { toolCallId: "o" + i, input: { command: "ls" } }), undefined);
      await h.toolResult("bash", { toolCallId: "o" + i, content: [{ type: "text", text: "same" }] });
    }
  } finally {
    removeRoot(offRoot);
  }

  const oneRoot = makeRoot();
  try {
    writeValues(oneRoot, { repeatCallLimit: 1 });
    const h = createHarness({ root: oneRoot });
    const schema = JSON.parse(fs.readFileSync(settingsPaths(oneRoot, "pi-orchestrator").schemaPath, "utf8"));
    assert.deepEqual(schema.effective.repeatCallLimit, { value: 2, source: "file" });
    await h.startUser();
    assert.equal(await h.toolCall("bash", { toolCallId: "v1", input: { command: "ls" } }), undefined);
    await h.toolResult("bash", { toolCallId: "v1", content: [{ type: "text", text: "same" }] });
    assert.deepEqual(await h.toolCall("bash", { toolCallId: "v2", input: { command: "ls" } }), {
      block: true,
      reason: BLOCK_REASON,
    });
  } finally {
    removeRoot(oneRoot);
  }
});

test("打转拦截：agent_settled 清理本轮计数与记录", async () => {
  const h = createHarness();
  await h.startUser();
  assert.equal(await h.toolCall("bash", { toolCallId: "a1", input: { command: "ls" } }), undefined);
  await h.toolResult("bash", { toolCallId: "a1", content: [{ type: "text", text: "same" }] });
  assert.equal(await h.toolCall("bash", { toolCallId: "a2", input: { command: "ls" } }), undefined);
  await h.toolResult("bash", { toolCallId: "a2", content: [{ type: "text", text: "same" }] });
  assert.equal((await h.toolCall("bash", { toolCallId: "a3", input: { command: "ls" } }))?.block, true);
  await h.emit("agent_settled", { type: "agent_settled", aborted: true });
  assert.equal(await h.toolCall("bash", { toolCallId: "a4", input: { command: "ls" } }), undefined);
});
