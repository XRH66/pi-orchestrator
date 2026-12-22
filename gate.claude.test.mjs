// 收尾门禁：后台任务的真实状态、产物目录、校验命令的外壳与中止、用户不批准、各类一次性提示。
import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { registerHooks } from "node:module";

const typeboxSource = "export const Type = new Proxy({}, { get: (_t, kind) => (...args) => ({ kind, args }) });";
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "typebox") return { shortCircuit: true, url: "data:text/javascript," + encodeURIComponent(typeboxSource) };
    return nextResolve(specifier, context);
  },
});
const { default: piOrchestrator } = await import("./index.ts");
const { findPowerShell, runCommandTree, runVerifyCommand } = await import("./verify.ts");

/** jobs 是后台任务扩展此刻的真实清单；为 null 时扩展不应答。 */
function createHarness({ jobs = null, branch = [], mode, cwd = process.cwd(), signal } = {}) {
  const handlers = new Map();
  const tools = new Map();
  const entries = [...branch, ...(mode ? [{ type: "custom", customType: "xh_permission_mode", data: { mode } }] : [])];
  const bus = new EventEmitter();
  const h = { jobs, runs: [], entries, notices: [], tokens: 0, exec: async () => ({ code: 0 }) };
  bus.on("pi-background-tasks:request:v1", (request) => {
    if (h.jobs) bus.emit("pi-background-tasks:response:v1", { request_id: request.request_id, ok: true, result: { tasks: h.jobs } });
  });
  const pi = {
    on: (event, handler) => handlers.set(event, [...(handlers.get(event) ?? []), handler]),
    registerTool: (def) => tools.set(def.name, def),
    appendEntry: (customType, data) => entries.push({ type: "custom", customType, data: structuredClone(data) }),
    events: { emit: (channel, data) => bus.emit(channel, data), on: (channel, handler) => { bus.on(channel, handler); return () => bus.off(channel, handler); } },
  };
  piOrchestrator(pi, { runCommand: async (command, args, options) => { h.runs.push({ command, args, options }); return h.exec(options); } });
  const ctx = {
    cwd, signal,
    getContextUsage: () => ({ tokens: h.tokens }),
    sessionManager: { getBranch: () => entries, getEntries: () => entries, getSessionId: () => "s1" },
    ui: { notify: (message) => h.notices.push(message) },
  };
  const emit = async (event, payload = {}) => {
    let result;
    for (const handler of handlers.get(event) ?? []) result = (await handler(payload, ctx)) ?? result;
    return result;
  };
  const message = (msg) => entries.push({ type: "message", message: msg });
  return Object.assign(h, {
    emit, bus,
    user: () => emit("before_agent_start", { messageType: "user", message: { content: "go" } }),
    sync: (tasks) => tools.get("orch_sync_tasks").execute("c", { tasks }),
    launch: (id) => emit("tool_result", { toolName: "bg_run", isError: false, content: [], details: { task: { id, status: "running" } } }),
    result: (toolName, extra = {}) => message({ role: "toolResult", toolName, isError: false, content: [], ...extra }),
    reply: (text) => message({ role: "assistant", content: [{ type: "text", text }] }),
    end: () => emit("agent_end", { messages: [{ role: "assistant", stopReason: "stop" }] }),
    gate: async () => (await emit("agent_before_settle", { outcome: "completed", entries: [] }))?.entries.at(-1).content,
    active: () => entries.findLast((e) => e.customType === "orch_task_state")?.data.activeBgTaskIds ?? [],
  });
}
const OPEN = [{ id: "T1", title: "收尾", status: "pending" }];
const job = (id, extra = {}) => ({ id, name: id, command: "node build.mjs", status: "running", startTime: Date.now() + 1000, ...extra });

test("日志里的 failed、completed 字样不会让还在跑的任务被当成已结束", async () => {
  for (const jobs of [[job("b1")], null]) {
    const h = createHarness({ jobs });
    await h.user();
    await h.sync(OPEN);
    await h.launch("b1");
    h.result("bg_logs", { content: [{ type: "text", text: "b1: 12 passed, 0 failed, step completed" }] });
    h.result("bg_status", { content: [{ type: "text", text: "▶ b1 running\n✓ b0 completed" }], details: { tasks: [{ id: "b1", status: "running" }, { id: "b0", status: "completed" }] } });
    assert.equal(await h.gate(), undefined);
    assert.deepEqual(h.active(), ["b1"]);
  }
});

test("后台任务扩展不应答时，按会话里的结构化状态判断", async () => {
  const h = createHarness();
  await h.user();
  await h.sync(OPEN);
  await h.launch("b1");
  h.result("bg_status", { details: { tasks: [{ id: "b1", status: "failed" }] } });
  assert.match(await h.gate(), /Open tasks remain/);
});

test("服务重启或回到旧节点后，已经不存在或早已结束的任务不再挡住门禁", async () => {
  for (const jobs of [[], [job("b1", { status: "completed" })]]) {
    const state = { type: "custom", customType: "orch_task_state", data: { tasks: OPEN, tasksVerified: false, activeBgTaskIds: ["b1"] } };
    const h = createHarness({ jobs, branch: [state] });
    await h.emit("session_start");
    await h.user();
    assert.match(await h.gate(), /Open tasks remain/);
    assert.deepEqual(h.active(), []);
  }
});

test("开发服务器一直在跑：未完成任务提醒一次，不反复推，也不报“已暂停”", async () => {
  for (const server of [job("dev", { command: "npm run dev" }), job("old", { startTime: 1 })]) {
    const h = createHarness({ jobs: [server] });
    await h.user();
    await h.sync(OPEN);
    await h.launch(server.id);
    assert.match(await h.gate(), new RegExp(`Open tasks remain[^]*Still running in the background: ${server.id}`));
    assert.equal(await h.gate(), undefined);
    assert.deepEqual(h.notices, []);
  }
});

test("后台任务还在跑时，标成完成的任务照样校验", async () => {
  const h = createHarness({ jobs: [job("b1")] });
  await h.user();
  await h.launch("b1");
  await h.sync([{ id: "T1", title: "x", status: "done", artifactPath: "没有这个文件.txt" }]);
  assert.match(await h.gate(), /missing or empty artifact/);
});

test("产物可以是目录：有内容算通过，空目录不算", async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "orch-gate-"));
  try {
    fs.mkdirSync(path.join(cwd, "out/sub"), { recursive: true });
    for (const [artifactPath, ok] of [["out", true], ["out/", true], ["out/sub", false], ["none", false]]) {
      const h = createHarness({ cwd });
      await h.user();
      await h.sync([{ id: "T1", title: "x", status: "done", artifactPath }]);
      assert.equal((await h.gate()) === undefined, ok, artifactPath);
    }
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

const DONE = ["a", "b", "c"].map((id) => ({ id, title: id, status: "done", verifyCmd: `check ${id}` }));

test("校验在回答结束时跑一次，门禁直接用结果", async () => {
  const h = createHarness();
  await h.user();
  await h.sync(DONE);
  h.exec = async () => ({ code: 3, stderr: "boom" });
  await h.end();
  assert.equal(h.runs.length, 3);
  assert.match(await h.gate(), /verifyCmd failed \(exit=3/);
  assert.equal(h.runs.length, 3);
});

test("校验中按停止：后面的命令不再启动，下次还会校验", async () => {
  const stop = new AbortController();
  const h = createHarness({ signal: stop.signal });
  await h.user();
  await h.sync(DONE);
  h.exec = async (options) => { assert.equal(options.signal, stop.signal); stop.abort(); return { code: 130 }; };
  await h.end();
  assert.equal(h.runs.length, 1);
  assert.equal(h.entries.findLast((e) => e.customType === "orch_task_state").data.tasksVerified, false);
});

test("真实命令：停止和超时都会连子进程一起结束，输出和退出码照常", { timeout: 60_000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "orch-tree-"));
  const mark = path.join(dir, "late.txt");
  // 外层起一个 3 秒后写文件的孙进程；整棵树被结束就不会有这个文件。
  const inner = `setTimeout(()=>require("fs").writeFileSync(${JSON.stringify(mark)},"x"),3000)`;
  const outer = `require("child_process").spawnSync(process.execPath,["-e",${JSON.stringify(inner)}])`;
  try {
    const ok = await runVerifyCommand(runCommandTree, "node -e \"console.log('好');process.exit(4)\"", dir);
    assert.notEqual(ok.code, 0);
    assert.match(ok.stdout, /好/);
    const started = Date.now();
    const aborted = await runCommandTree(process.execPath, ["-e", outer], { cwd: dir, timeout: 30_000, signal: AbortSignal.timeout(700) });
    assert.equal(aborted.code, 130);
    const late = await runCommandTree(process.execPath, ["-e", outer], { cwd: dir, timeout: 700 });
    assert.equal(late.code, 124);
    assert.match(late.stderr, /没有结束，已停止/);
    assert.ok(Date.now() - started < 3000);
    await new Promise((resolve) => setTimeout(resolve, 3500));
    assert.equal(fs.existsSync(mark), false);
    assert.equal((await runCommandTree("没有这个程序.exe", [], { cwd: dir, timeout: 1000 })).code, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});

test("没装 PowerShell 7 时用系统自带的 powershell.exe", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "orch-path-"));
  try {
    assert.equal(findPowerShell(dir), "powershell.exe");
    fs.writeFileSync(path.join(dir, "pwsh.exe"), "");
    assert.equal(findPowerShell(`C:\\none${path.delimiter}"${dir}"`), "pwsh.exe");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const DECLINED = [
  ["submit_plan", { details: { approved: false } }],
  ["write", { isError: true, content: [{ type: "text", text: "用户拒绝了本次 write 操作（标准确认模式）。" }] }],
];
test("用户不批准计划或某一步后，门禁不催；之后又动手了就照常检查", async () => {
  for (const [tool, extra] of DECLINED) {
    const h = createHarness();
    await h.user();
    await h.sync(OPEN);
    h.reply("先提交计划");
    h.result(tool, extra);
    assert.equal(await h.gate(), undefined);
    h.reply("好的，等你决定。");
    assert.equal(await h.gate(), undefined);
    h.reply("换个办法");
    h.result("read");
    h.reply("看完了");
    assert.match(await h.gate(), /Open tasks remain/);
  }
});

test("只读规划模式不催未完成任务", async () => {
  const h = createHarness({ mode: "readonly" });
  await h.user();
  await h.sync(OPEN);
  assert.equal(await h.gate(), undefined);
});

async function reads(h, sizes) {
  const texts = [];
  for (const size of sizes) {
    for (let i = 0; i < size; i += 1) await h.emit("tool_call", { toolName: "read", toolCallId: `${Math.random()}`, input: { path: `${Math.random()}` } });
    for (let i = 0; i < size; i += 1) texts.push((await h.emit("tool_result", { toolName: "read", content: [], isError: false }))?.content.at(-1).text ?? "");
  }
  return texts.filter((text) => text.includes("consecutive fine-grained")).length;
}
test("连续读改的提示：一批并行也只提示一次，断开后重新算", async () => {
  for (const sizes of [[10], [6], [4, 3], [6, 6]]) {
    const h = createHarness();
    await h.user();
    await h.sync(OPEN);
    assert.equal(await reads(h, sizes), 1, String(sizes));
    await h.emit("tool_call", { toolName: "bash", toolCallId: "x", input: {} });
    assert.equal(await reads(h, [7]), 1);
  }
});

test("压缩之后，上下文过大的提示重新生效", async () => {
  const h = createHarness();
  await h.user();
  await h.sync(OPEN);
  const warned = async (tokens) => { h.tokens = tokens; return /Main context at/.test((await h.emit("tool_result", { toolName: "read", content: [], isError: false }))?.content.at(-1).text ?? ""); };
  assert.equal(await warned(180_000), true);
  assert.equal(await warned(179_000), false);
  await h.emit("session_compact");
  assert.equal(await warned(130_000), true);
});

test("重新加载后，旧实例不再听后台任务的结束消息", async () => {
  const h = createHarness({ jobs: [] });
  const count = h.bus.listenerCount("pi-background-tasks:terminal:v1");
  await h.emit("session_shutdown");
  assert.equal(h.bus.listenerCount("pi-background-tasks:terminal:v1"), count - 1);
});
