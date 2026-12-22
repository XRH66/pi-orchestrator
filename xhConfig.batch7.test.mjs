// starter-slice1/extensions/pi-orchestrator/xhConfig.batch7.test.mjs
// Batch 7 tests: pi-orchestrator xh-config schema + maxSettleRetries next-turn reload and out-of-range fallback.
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

function makeRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), "pi-orchestrator-batch7-"));
}

function removeRoot(root) {
  fs.rmSync(root, { recursive: true, force: true });
}

let mtimeTick = 0;
function writeValues(root, values) {
  const paths = settingsPaths(root, "pi-orchestrator");
  fs.mkdirSync(path.dirname(paths.valuesPath), { recursive: true });
  fs.writeFileSync(paths.valuesPath, JSON.stringify({ values, updatedAt: 55 }), "utf8");
  mtimeTick += 1;
  const when = new Date(Date.now() + mtimeTick * 5000);
  fs.utimesSync(paths.valuesPath, when, when);
  return paths.valuesPath;
}

function createHarness(options = {}) {
  const handlers = new Map();
  const tools = new Map();
  const entries = [...(options.branch ?? [])];
  const notifications = [];
  const logs = [];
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
      return { code: 0, stdout: "", stderr: "" };
    },
  };
  piOrchestrator(pi, {
      runCommand: (...args) => pi.exec(...args),
    piAgentRoot: options.root,
    env: options.env ?? {},
    now: options.now ?? (() => 1000),
    debugLog: (message) => logs.push(message),
  });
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
  async function settle(extra = {}) {
    return emit("agent_before_settle", { outcome: "completed", entries: [], ...extra });
  }
  async function agentSettled() {
    return emit("agent_settled", { type: "agent_settled", aborted: false });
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
  return { pi, ctx, entries, tools, notifications, logs, emit, startUser, settle, agentSettled, sync, lastState };
}

function gateContent(result) {
  assert.ok(result && result.continue === true, "expected settle gate to continue");
  const gate = result.entries[result.entries.length - 1];
  assert.equal(gate.customType, "orch_settle_gate");
  return gate.content;
}

const ONE_OPEN_TASK = [{ id: "open", title: "Still open", status: "pending" }];

test("pi-orchestrator 说明文件：加载即写，含 items/effective/source/writtenAt", async () => {
  const root = makeRoot();
  try {
    let nowValue = 1234;
    const h = createHarness({ root, now: () => nowValue });
    const paths = settingsPaths(root, "pi-orchestrator");
    const schema = JSON.parse(fs.readFileSync(paths.schemaPath, "utf8"));
    assert.equal(schema.extension, "pi-orchestrator");
    assert.ok(typeof schema.title === "string" && schema.title.length > 0);
    assert.ok(typeof schema.description === "string" && schema.description.length > 0);
    assert.equal(schema.version, 1);
    assert.equal(schema.writtenAt, 1234);
    assert.equal(schema.items.length, 2);
    const item = schema.items.find((entry) => entry.key === "maxSettleRetries");
    assert.ok(item);
    assert.equal(item.key, "maxSettleRetries");
    assert.equal(item.type, "number");
    assert.equal(item.default, 3);
    assert.equal(item.min, 1);
    assert.equal(item.max, 20);
    assert.equal(item.step, 1);
    assert.equal(item.applies, "next_turn");
    assert.ok(typeof item.label === "string" && item.label.includes("重试"));
    assert.ok(typeof item.help === "string" && item.help.length > 0);
    assert.deepEqual(schema.effective.maxSettleRetries, { value: 3, source: "default" });
    const repeatItem = schema.items.find((entry) => entry.key === "repeatCallLimit");
    assert.ok(repeatItem);
    assert.equal(repeatItem.type, "number");
    assert.equal(repeatItem.default, 3);
    assert.equal(repeatItem.min, 0);
    assert.equal(repeatItem.max, 10);
    assert.equal(repeatItem.step, 1);
    assert.equal(repeatItem.applies, "next_turn");
    assert.ok(typeof repeatItem.label === "string" && /[\u4e00-\u9fff]/.test(repeatItem.label));
    assert.ok(typeof repeatItem.help === "string" && repeatItem.help.includes("1") && repeatItem.help.includes("2"));
    assert.deepEqual(schema.effective.repeatCallLimit, { value: 3, source: "default" });

    // Invalid out-of-range file value is ignored with a log -> default 3.
    writeValues(root, { maxSettleRetries: 99 });
    nowValue = 2345;
    await h.emit("session_start", {}, h.ctx);
    const reloaded = JSON.parse(fs.readFileSync(paths.schemaPath, "utf8"));
    assert.equal(reloaded.writtenAt, 2345);
    assert.deepEqual(reloaded.effective.maxSettleRetries, { value: 3, source: "default" });
    assert.ok(h.logs.some((line) => line.includes("maxSettleRetries") && line.includes("无效")));
  } finally {
    removeRoot(root);
  }
});

test("pi-orchestrator 环境变量来源：用户值文件没有值时用环境变量", async () => {
  const root = makeRoot();
  try {
    const h = createHarness({ root, env: { XH_ORCH_MAX_SETTLE_RETRIES: "4" } });
    const paths = settingsPaths(root, "pi-orchestrator");
    const schema = JSON.parse(fs.readFileSync(paths.schemaPath, "utf8"));
    assert.deepEqual(schema.effective.maxSettleRetries, { value: 4, source: "env" });
    await h.startUser();
    await h.sync(ONE_OPEN_TASK);
    const content = gateContent(await h.settle());
    assert.match(content, /\[SETTLE_GATE 1\/4\]/);
  } finally {
    removeRoot(root);
  }
});

test("pi-orchestrator maxSettleRetries：轮中改值不打断本轮，轮末重读、下一轮生效；轮首也会重读", async () => {
  const root = makeRoot();
  try {
    const h = createHarness({ root });
    await h.startUser();
    // Change the user values file in the middle of turn 1: not picked up until a turn boundary.
    writeValues(root, { maxSettleRetries: 2 });
    await h.sync(ONE_OPEN_TASK);
    const turn1 = gateContent(await h.settle());
    assert.match(turn1, /\[SETTLE_GATE 1\/3\]/, "turn 1 still uses the value loaded at turn start");

    // Turn end (agent_settled) checks mtime and re-reads.
    await h.agentSettled();
    await h.startUser();
    await h.sync(ONE_OPEN_TASK);
    const second1 = gateContent(await h.settle());
    assert.match(second1, /\[SETTLE_GATE 1\/2\]/);
    // Change the open task so the next rejection has a different reason signature.
    await h.sync([]); // 合并语义下显式清空，换一组任务以改变门禁原因
    await h.sync([{ id: "open2", title: "Still open 2", status: "pending" }]);
    const second2 = gateContent(await h.settle());
    assert.match(second2, /\[SETTLE_GATE 2\/2\]/);
    await h.sync([]); // 合并语义下显式清空，换一组任务以改变门禁原因
    await h.sync([{ id: "open3", title: "Still open 3", status: "pending" }]);
    const stopped = await h.settle();
    assert.equal(stopped, undefined, "after hitting the configured limit control returns to the user");
    assert.equal(h.notifications.length, 1);
    assert.equal(h.notifications[0].level, "warning");
    assert.ok(h.notifications[0].msg.startsWith("收尾检查自动重试 2 次仍未通过，已暂停，等你处理："));
    assert.match(h.notifications[0].msg, /未完成任务 1 个：Still open 3（未开始）/);
    assert.ok(h.notifications[0].msg.length <= 200);

    // Change between turns without an agent_settled: turn start (before_agent_start) re-reads by mtime.
    writeValues(root, { maxSettleRetries: 3 });
    await h.startUser();
    await h.sync(ONE_OPEN_TASK);
    const third1 = gateContent(await h.settle());
    assert.match(third1, /\[SETTLE_GATE 1\/3\]/);
  } finally {
    removeRoot(root);
  }
});

test("pi-orchestrator maxSettleRetries：越界或类型不对回退默认 3（含损坏文件），边界值 1 与 20 有效", async () => {
  for (const bad of [0, 21, 99, -1, "3", null, true]) {
    const root = makeRoot();
    try {
      writeValues(root, { maxSettleRetries: bad });
      const h = createHarness({ root });
      await h.startUser();
      await h.sync(ONE_OPEN_TASK);
      const content = gateContent(await h.settle());
      assert.match(content, /\[SETTLE_GATE 1\/3\]/, "bad value " + JSON.stringify(bad) + " should fall back to 3");
      const schema = JSON.parse(fs.readFileSync(settingsPaths(root, "pi-orchestrator").schemaPath, "utf8"));
      assert.deepEqual(schema.effective.maxSettleRetries, { value: 3, source: "default" }, JSON.stringify(bad));
      assert.ok(h.logs.some((line) => line.includes("maxSettleRetries")), JSON.stringify(bad));
    } finally {
      removeRoot(root);
    }
  }
  // Corrupt file -> default, no throw.
  {
    const root = makeRoot();
    try {
      const paths = settingsPaths(root, "pi-orchestrator");
      fs.mkdirSync(path.dirname(paths.valuesPath), { recursive: true });
      fs.writeFileSync(paths.valuesPath, "{broken", "utf8");
      const h = createHarness({ root });
      await h.startUser();
      await h.sync(ONE_OPEN_TASK);
      assert.match(gateContent(await h.settle()), /\[SETTLE_GATE 1\/3\]/);
      assert.ok(h.logs.some((line) => line.includes("损坏") || line.includes("损坏")));
    } finally {
      removeRoot(root);
    }
  }
  // Lower/upper valid bounds.
  for (const [value, expected] of [[1, 1], [20, 20]]) {
    const root = makeRoot();
    try {
      writeValues(root, { maxSettleRetries: value });
      const h = createHarness({ root });
      await h.startUser();
      await h.sync(ONE_OPEN_TASK);
      assert.match(gateContent(await h.settle()), new RegExp("\\[SETTLE_GATE 1/" + expected + "\\]"));
      const schema = JSON.parse(fs.readFileSync(settingsPaths(root, "pi-orchestrator").schemaPath, "utf8"));
      assert.deepEqual(schema.effective.maxSettleRetries, { value, source: "file" });
    } finally {
      removeRoot(root);
    }
  }
});
