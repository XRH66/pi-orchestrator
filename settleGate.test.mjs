// 收尾检查：什么情况打回、什么情况放行、什么时候停下交给用户。运行：node --test settleGate.test.mjs
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { createHarness, done, job, launchJob, open, scenario, stateEntry } from "./testKit.mjs";

const SAME_REASON = "收尾检查连续两次因同一原因未通过，已暂停，等你处理：";

// --- 打回还是放行 ---

test("没做完的打回并点名；做不成、等确认、不做了的不拦", async () => {
  for (const status of ["pending", "in_progress"]) {
    const h = createHarness();
    await h.user();
    await h.sync([open("left", { status }), done("ok"), { id: "bad", title: "bad", status: "failed" }]);
    const gate = await h.gateMessage();
    assert.deepEqual([gate.customType, gate.display], ["orch_settle_gate", true]);
    assert.ok(gate.content.startsWith("[SETTLE_GATE 1/3]\n"));
    assert.match(gate.content, new RegExp(`Open tasks remain \\(1\\): left\\[${status}\\]`));
    assert.deepEqual([h.state().settleRetries, h.state().tasksVerified], [1, false]);
  }
  const h = createHarness();
  await h.user();
  await h.sync(["failed", "needs_confirm", "cancelled"].map((status) => ({ id: status, title: status, status })));
  assert.equal(await h.gate(), undefined);
  assert.equal(h.state().tasksVerified, true);
});

scenario("中止或出错结束的不检查", {}, async (h) => {
  await h.sync([open("a")]);
  for (const outcome of ["aborted", "error"]) assert.equal(await h.emit("agent_before_settle", { outcome, entries: [] }), undefined);
});

scenario("产物要在、不能是空的，文件夹也行", {}, async (h) => {
  fs.mkdirSync(path.join(h.root, "out", "sub"), { recursive: true });
  for (const [artifactPath, ok] of [["out", true], ["out/", true], ["out/sub", false], ["none.txt", false]]) {
    await h.user();
    await h.sync([]);
    const text = (await h.sync([done("a", { artifactPath })])) + (await h.gate());
    assert.equal(/missing or empty artifact/.test(text), !ok, artifactPath);
  }
});

scenario("正文里漏出了工具调用的标记也打回", {}, async (h) => {
  h.assistant("<｜DSML｜tool_calls>oops");
  assert.match(await h.gate(), /Raw DSML tool markup leaked/);
  assert.equal(await h.gate(), undefined);
  assert.match(h.notices[0], /工具调用标记/);
});

test("用户不批准计划或某一步后不催；之后又动手了就照常检查", async () => {
  for (const [tool, extra] of [
    ["submit_plan", { details: { approved: false } }],
    ["write", { isError: true, content: [{ type: "text", text: "用户拒绝了本次 write 操作（标准确认模式）。" }] }],
  ]) {
    const h = createHarness();
    await h.user();
    await h.sync([open("a")]);
    h.assistant("先提交计划");
    h.result(tool, extra);
    assert.equal(await h.gate(), undefined);
    h.assistant("好的，等你决定。");
    assert.equal(await h.gate(), undefined);
    h.assistant("换个办法");
    h.result("read");
    h.assistant("看完了");
    assert.match(await h.gate(), /Open tasks remain/);
  }
});

scenario("只读规划模式不催没做完的", { mode: "readonly" }, async (h) => {
  await h.sync([open("a")]);
  assert.equal(await h.gate(), undefined);
});

// --- 什么时候停下 ---

scenario("同一个原因第二次就停下，写明还差什么；只换了先后也算同一个原因", {}, async (h) => {
  const tasks = [open("2", { title: "写函数", status: "in_progress" }), open("4", { title: "跑自测" })];
  await h.sync(tasks);
  assert.match(await h.gate(), /2\[in_progress\], 4\[pending\]/);
  await h.sync([]);
  await h.sync(tasks.toReversed());
  assert.equal(await h.gate(), undefined);
  assert.equal(h.notices.length, 1);
  assert.ok(h.notices[0].startsWith(SAME_REASON + "未完成任务 2 个："), h.notices[0]);
  for (const part of ["写函数（进行中）", "跑自测（未开始）"]) assert.ok(h.notices[0].includes(part));
  assert.equal(h.state().settleRetries, 1);
});

scenario("原因每次都不同，到了次数也停下", { values: { maxSettleRetries: 2 } }, async (h) => {
  for (const [id, expected] of [["a", "1/2"], ["b", "2/2"], ["c", null]]) {
    await h.sync([]);
    await h.sync([open(id)]);
    const text = await h.gate();
    if (expected) assert.ok(text.startsWith(`[SETTLE_GATE ${expected}]`));
    else assert.equal(text, undefined);
  }
  assert.equal(h.notices[0], "收尾检查自动重试 2 次仍未通过，已暂停，等你处理：未完成任务 1 个：c（未开始）");
});

scenario("同一项检查两次都没通过就停下", {}, async (h) => {
  h.exec = () => ({ code: 3, stderr: "boom" });
  await h.sync([done("d1", { verifyCmd: "exit 3" })]);
  const text = await h.gate();
  assert.match(text, /Task d1 verifyCmd failed \(exit=3/);
  assert.match(text, /boom/);
  assert.equal(await h.gate(), undefined);
  assert.ok(h.notices[0].startsWith(SAME_REASON) && h.notices[0].includes("没通过检查 1 项"));
});

scenario("用户发了新消息就从头数；重开会话接着上次的数", {}, async (h) => {
  await h.sync([open("a")]);
  await h.gate();
  await h.user();
  assert.deepEqual([h.state().settleRetries, h.state().lastSettleSignature], [0, null]);
  assert.ok((await h.gate()).startsWith("[SETTLE_GATE 1/3]"));

  const [same, other] = [createHarness({ branch: h.entries }), createHarness({ branch: h.entries })];
  await same.start();
  assert.equal(await same.gate(), undefined);
  assert.ok(same.notices[0].startsWith(SAME_REASON));
  await other.start();
  await other.sync([open("b")]);
  assert.ok((await other.gate()).startsWith("[SETTLE_GATE 2/3]"));
});

scenario("没做完的太多时，通知截到 200 字以内", {}, async (h) => {
  await h.sync(Array.from({ length: 30 }, (_, i) => open("很长的任务编号" + i)));
  await h.gate();
  await h.gate();
  assert.ok(h.notices[0].length <= 200 && h.notices[0].endsWith("…"));
});

// --- 后台任务还在不在跑 ---

test("日志和回复里的 failed、completed 字样，不会让还在跑的任务被当成已结束", async () => {
  for (const jobs of [[job("b1")], null]) {
    const h = createHarness({ jobs });
    await h.user();
    await h.sync([open("a")]);
    await launchJob(h, "b1");
    h.result("bg_logs", { content: [{ type: "text", text: "b1: 12 passed, 0 failed, step completed" }] });
    h.result("bg_status", { details: { tasks: [{ id: "b1", status: "running" }, { id: "b0", status: "completed" }] } });
    h.assistant("b1 could be killed if it fails");
    assert.equal(await h.gate(), undefined);
    assert.deepEqual(h.active(), ["b1"]);
  }
});

test("后台任务扩展不应答时，看会话里写明的状态、结束通知和合并唤醒", async () => {
  const task = { id: "b1", name: "b1", status: "failed" };
  // 每次都要等满一秒没人应答，所以一起跑。
  await Promise.all([
    (h) => h.result("bg_status", { details: { tasks: [task] } }),
    (h) => h.custom("background-task-notification", undefined, "<background-task-notification>b1 failed exit code 1</background-task-notification>"),
    (h) => h.custom("xh_bg_wake", { tasks: [task], coalescedMs: 0 }),
    (h) => h.emit("before_agent_start", { messageType: "custom", message: { customType: "xh_bg_wake", details: { tasks: [task] } } }),
    (h) => h.emit("before_agent_start", { messageType: "custom", message: { customType: "background-task-notification", content: "b1 failed exit code 1" } }),
  ].map(async (end) => {
    const h = createHarness({ jobs: null });
    await h.user();
    await h.sync([open("a")]);
    await launchJob(h, "b1");
    await launchJob(h, "b2");
    await end(h);
    assert.equal(await h.gate(), undefined, "b2 还在跑");
    assert.deepEqual(h.active(), ["b2"], String(end));
  }));
});

scenario("合并唤醒里没写任务，或写的还在跑：不清掉", { jobs: null }, async (h) => {
  await launchJob(h, "b1");
  for (const details of [undefined, { tasks: "b1" }, { tasks: null }, { tasks: [{ id: "b1", status: "running" }] }]) h.custom("xh_bg_wake", details, "[XH_BG_WAKE] b1 completed");
  await h.gate();
  assert.deepEqual(h.active(), ["b1"]);
});

test("服务重启或回到旧节点后，已经不在或早已结束的任务不再挡着", async () => {
  for (const jobs of [[], [job("b1", { status: "completed" })]]) {
    const h = createHarness({ jobs, branch: [stateEntry({ tasks: [open("a")], tasksVerified: false, activeBgTaskIds: ["b1"] })] });
    await h.start();
    await h.user();
    assert.match(await h.gate(), /Open tasks remain/);
    assert.deepEqual(h.active(), []);
  }
});

test("开发服务器一直在跑：没做完的提醒一次，不反复推，也不报“已暂停”", async () => {
  for (const server of [job("dev", { command: "npm run dev" }), job("old", { startTime: 1 })]) {
    const h = createHarness({ jobs: [server] });
    await h.user();
    await h.sync([open("a")]);
    await launchJob(h, server.id);
    assert.match(await h.gate(), new RegExp(`Open tasks remain[^]*Still running in the background: ${server.id}`));
    assert.equal(await h.gate(), undefined);
    assert.deepEqual(h.notices, []);
    await h.user();
    assert.match(await h.gate(), /Open tasks remain/, "新的请求重新提醒");
  }
});

scenario("后台任务还在跑时，标成完成的照样检查", { jobs: [job("b1")] }, async (h) => {
  await launchJob(h, "b1");
  await h.sync([done("a", { artifactPath: "没有这个文件.txt" })]);
  assert.match(await h.gate(), /missing or empty artifact/);
});

scenario("重新加载后，旧的那份不再听后台任务的结束消息", {}, async (h) => {
  const count = h.bus.listenerCount("pi-background-tasks:terminal:v1");
  await h.emit("session_shutdown");
  assert.equal(h.bus.listenerCount("pi-background-tasks:terminal:v1"), count - 1);
});

// --- 检查命令 ---

/** 时限超过两分钟，标完成时不跑，留到收尾。 */
const LATE = ["a", "b", "c"].map((id) => done(id, { verifyCmd: `check ${id}`, verifyTimeoutSeconds: 600 }));

scenario("留到收尾的检查在回答结束时跑一次，收尾直接用结果", {}, async (h) => {
  h.exec = () => ({ code: 3, stderr: "boom" });
  await h.sync(LATE);
  await h.end();
  assert.equal(h.commands.length, 3);
  assert.match(await h.gate(), /verifyCmd failed \(exit=3/);
  assert.equal(h.commands.length, 3);
  h.exec = () => ({ code: 0 });
  await h.end();
  assert.equal(await h.gate(), "Check passed: a, b, c.");
  assert.equal(h.commands.length, 6);
});

test("检查时按了停止：后面的命令不再启动，下次还会检查", async () => {
  const stop = new AbortController();
  const h = createHarness({ signal: stop.signal });
  await h.user();
  await h.sync(LATE);
  h.exec = (_command, options) => { assert.equal(options.signal, stop.signal); stop.abort(); return { code: 130 }; };
  await h.end();
  assert.equal(h.commands.length, 1);
  assert.equal(h.state().tasksVerified, false);
});
