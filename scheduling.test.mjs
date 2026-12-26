// 收尾检查按进展决定、等什么不等什么、谁能改哪个文件、失败后换模型、各种提示的触发条件。
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { STRONG, createHarness, done, job, launchAgent, launchJob, open, scenario } from "./testKit.mjs";
import { onlyLooks } from "./commandLine.ts";

// --- 收尾检查 ---

scenario("每次都关掉一项任务，就一直继续，不受 3 次限制", {}, async (h) => {
  const ids = ["a", "b", "c", "d", "e", "f", "g"];
  await h.sync(ids.map((id) => open(id)));
  for (const id of ids.slice(0, 6)) {
    assert.match(await h.gate(), /^\[SETTLE_GATE 1\/3\]/, id);
    await h.sync([{ id, status: "done" }]);
  }
  assert.deepEqual(h.notices, []);
});

scenario("动过手但没关掉任务：再给机会，次数照算；什么都没做就停", {}, async (h) => {
  await h.sync([open("a")]);
  assert.match(await h.gate(), /1\/3/);
  await h.reply(["edit", { path: "a.ts" }]);
  assert.match(await h.gate(), /2\/3/);
  assert.equal(await h.gate(), undefined);
  assert.match(h.notices.at(-1), /连续两次因同一原因/);
});

scenario("一直有进展也有总上限", { values: { maxSettleRetries: 1 } }, async (h) => {
  const ids = [..."abcdefgh"];
  await h.sync(ids.map((id) => open(id)));
  for (const id of ids.slice(0, 5)) {
    assert.ok(await h.gate(), id);
    await h.sync([{ id, status: "done" }]);
  }
  assert.equal(await h.gate(), undefined);
  assert.match(h.notices.at(-1), /已自动继续 5 次/);
});

scenario("检查一次比一次好，但到了总上限：停下，存下来的状态仍是没通过", { values: { maxSettleRetries: 1 } }, async (h) => {
  const broken = new Set("abcdef");
  h.exec = (command) => ({ code: broken.has(command) ? 1 : 0 });
  await h.sync([..."abcdef"].map((id) => done(id, { verifyCmd: id })));
  for (const id of "abcde") {
    assert.ok(await h.gate(), id);
    broken.delete(id);
    await h.reply(["edit", { path: `${id}.ts` }]);
  }
  assert.equal(await h.gate(), undefined);
  assert.match(h.notices.at(-1), /已自动继续 5 次/);
  assert.ok(h.state().settleRetries > 0, "xh-resilience 和 xh-suggest 把 0 当成通过了");
});

scenario("检查的时限由任务自己定，超出范围按边界算", {}, async (h) => {
  for (const [given, expected] of [[undefined, 120_000], [600, 600_000], [99_999, 1_800_000], [1, 5_000]]) {
    await h.sync([done("a", { verifyCmd: `x ${given}`, verifyTimeoutSeconds: given })]);
    await h.gate();
    assert.equal(h.timeout, expected);
  }
});

// --- 刚跑过的校验 ---

/** 标完成到收尾这段，有没有真的去跑检查命令。 */
async function ranCheck(h, task) {
  h.commands.length = 0;
  if (task !== undefined) await h.sync([task]);
  await h.gate();
  return h.commands.length > 0;
}
const CHECKED = done("a", { verifyCmd: "npm test" });
const TEST = ["bash", { command: "npm test" }];

test("只看不改的命令认得出，拿不准的都算会改", () => {
  for (const line of ["cat src/a.js", "ls -la && pwd", "git status --short", "grep -rn foo src | wc -l", "sed -n '1,30p;40p' a.ts", "find . -name '*.ts'", "tail -5 log.txt 2>/dev/null", "node_modules/.bin/../../x/cat a"]) {
    assert.equal(onlyLooks(line), true, line);
  }
  for (const line of ["", "cat a > b", "echo x >> a", "echo $(rm a)", "echo `rm a`", "cat a | tee b", "ls | xargs rm", "sed -i s/a/b/ a", "sed -n 'w b' a", "find . -delete", "find . -exec rm {} +",
    "git checkout .", "git diff --output=a", "git", "npm test", "ls; rm a", "cat a & rm b", "X=1 rm a", "sort -o a a"]) {
    assert.equal(onlyLooks(line), false, line);
  }
});

scenario("刚跑过而且之后没动过东西，收尾时不再跑一遍", {}, async (h) => {
  await h.reply(["edit", { path: "a.ts" }]);
  await h.reply(["bash", { command: " npm test 2>&1" }]);
  await h.reply(["read", { path: "a.ts" }]);
  await h.reply(["bash", { command: "cat a.ts | head -20; git diff --stat 2>&1" }]);
  assert.equal(await ranCheck(h, CHECKED), false);
  assert.equal(h.state().tasksVerified, true);
  assert.equal(h.task("a").check, "passed");
});

for (const [name, steps] of [
  ["之后又改了文件", [[TEST], [["edit", { path: "a.ts" }]]]],
  ["之后跑过别的命令", [[TEST], [["bash", { command: "git checkout ." }]]]],
  ["和改文件同时进行", [[["edit", { path: "a.ts" }], TEST]]],
  ["命令不一样", [[["bash", { command: "npm test | tail -5" }]]]],
  ["派过子会话", [[["spawn_subsession"]], [TEST]]],
]) scenario(`照样要跑：${name}`, {}, async (h) => {
  for (const calls of steps) await h.reply(...calls);
  assert.equal(await ranCheck(h, CHECKED), true);
});

scenario("照样要跑：上一条消息里跑的、没跑过的、子智能体还在忙", { agents: [{ id: "r1", state: "running" }] }, async (h) => {
  await h.reply(TEST);
  await h.user();
  assert.equal(await ranCheck(h, CHECKED), true, "上一条消息");
  await h.emit("tool_call", { toolName: "bash", toolCallId: "bad", input: { command: "npm test" } });
  await h.emit("tool_result", { toolName: "bash", toolCallId: "bad", isError: true, content: [] });
  assert.equal(await ranCheck(h, open("a")), false);
  assert.equal(await ranCheck(h, CHECKED), true, "没跑过");
  await launchAgent(h, "r1");
  await h.reply(TEST);
  await h.sync([open("a")]);
  assert.equal(await ranCheck(h, CHECKED), true, "子智能体在忙");
});

scenario("同一条命令还在后台跑：等它；跑过了就算数，没跑过再校验", {}, async (h) => {
  const running = job("bg1", { command: "npm test" });
  h.jobs.push(running);
  await h.reply(["bg_run", { command: "npm test" }, { task: { id: "bg1" } }]);
  assert.equal(await ranCheck(h, CHECKED), false, "还在跑");
  assert.equal(h.state().tasksVerified, false);
  assert.equal(h.task("a").check, undefined, "没查过就不说查过");
  Object.assign(running, { status: "failed", exitCode: 1 });
  assert.equal(await ranCheck(h), true, "没跑过");
  await h.sync([open("a")]);
  Object.assign(running, { status: "completed", exitCode: 0 });
  assert.equal(await ranCheck(h, CHECKED), false, "跑过了");
  assert.equal(h.state().tasksVerified, true);
});

scenario("标准确认模式：刚跑过的不用再问", { branch: [{ type: "custom", customType: "xh_permission_mode", data: { mode: "confirm" } }] }, async (h) => {
  await h.reply(TEST);
  await h.sync([done("a", { verifyCmd: "npm test" })]);
  await h.gate();
  assert.equal(h.state().tasksVerified, true);
});

scenario("校验反复不过：每次的建议不一样，次数记在任务上", {}, async (h) => {
  h.exec = () => ({ code: 1, stderr: "boom" });
  assert.match(await h.sync([done("a", { verifyCmd: "x" })]), /a failed once: find the cause/);
  await h.reply(["edit", { path: "a.ts" }]);
  assert.match(await h.gate(), /Next: a failed twice: .*different one/);
  await h.reply(["edit", { path: "a.ts" }]);
  assert.match(await h.gate(), /Next: a failed 3 times: let a read-only subagent/);
  assert.equal(h.state().tasks[0].attempts, 3);
});

// --- 等还是不等 ---

scenario("后台子智能体还在跑：不催；结束后照常检查", { agents: [{ id: "run-1", state: "running" }] }, async (h) => {
  await h.sync([open("a")]);
  await launchAgent(h, "run-1");
  assert.equal(await h.gate(), undefined);
  h.bus.emit("subagent:async-complete", { runId: "run-1" });
  assert.deepEqual(h.state().activeSubagentIds, []);
  assert.match(await h.gate(), /Open tasks remain/);
});

scenario("子智能体的结束消息漏了，也会按真实状态清掉", { agents: [{ id: "run-1", state: "complete" }] }, async (h) => {
  await h.sync([open("a")]);
  await launchAgent(h, "run-1");
  assert.match(await h.gate(), /Open tasks remain/);
});

scenario("在等后台任务，但有不依赖它的任务：提醒先做那一项，只提醒一次", { jobs: [job("bg1")] }, async (h) => {
  await launchJob(h, "bg1");
  await h.sync([open("build", { status: "in_progress", runBy: "bg1" }), open("test", { after: ["build"] }), open("docs")]);
  const text = await h.gate();
  assert.match(text, /Open tasks remain \(1\): docs\[pending\]/);
  assert.equal(await h.gate(), undefined);
  assert.deepEqual(h.notices, []);
});

scenario("清单写明在等它，名字再像服务也算等待", { jobs: [job("bg1", { command: "npm run dev" })] }, async (h) => {
  await launchJob(h, "bg1");
  await h.sync([open("a", { status: "in_progress", runBy: "bg1" })]);
  assert.equal(await h.gate(), undefined);
});

scenario("认不出的命令看日志：在监听地址就不等", {}, async (h) => {
  fs.writeFileSync(path.join(h.root, "out.log"), "Server listening on http://localhost:3000\n");
  h.jobs = [job("bg1", { command: "node index.js", cwd: h.root, outputPath: "out.log" })];
  await launchJob(h, "bg1");
  await h.sync([open("a")]);
  assert.match(await h.gate(), /Open tasks remain/);
  fs.writeFileSync(path.join(h.root, "out.log"), "step 1 done\n");
  await h.user();
  h.jobs[0].startTime = Date.now() + 1000;
  assert.equal(await h.gate(), undefined);
});

// --- 一个文件只许一个在写 ---

scenario("别的智能体正在改的文件，主会话不能改；它结束后可以", { agents: [{ id: "run-1", state: "running" }] }, async (h) => {
  await launchAgent(h, "run-1");
  await h.sync([open("ui", { status: "in_progress", runBy: "run-1", files: ["src/ui"] })]);
  assert.match(await h.reply(["edit", { path: path.join(h.root, "src/ui/Card.tsx") }]), /belongs to task ui, which run-1 is working on/);
  assert.equal(await h.reply(["edit", { path: "src/other.ts" }]), "");
  assert.equal(await h.reply(["read", { path: "src/ui/Card.tsx" }]), "");
  h.agents = [];
  assert.equal(await h.reply(["edit", { path: "src/ui/Card.tsx" }]), "");
});

// --- 换模型 ---

const failing = async (h, times) => {
  for (let i = 0; i < times; i += 1) {
    await h.sync([open("a", { status: "in_progress" })]);
    await h.sync([open("a", { status: "failed" })]);
  }
};
for (const [preference, needed] of [["balanced", 2], ["fast", 1]]) {
  scenario(`换强模型：${preference} 在第 ${needed} 次失败后换，这一轮结束换回，思考档位也还原`, { values: { preference, strongModel: "p/strong" } }, async (h) => {
    await failing(h, needed - 1);
    assert.deepEqual(h.switches, []);
    await failing(h, 1);
    assert.deepEqual(h.switches, ["strong"]);
    assert.match(h.notices.at(-1), new RegExp(`${needed} 次没做成，临时换用 p/strong`));
    h.thinking = "low";
    await failing(h, 1);
    assert.deepEqual(h.switches, ["strong"], "已经换了就不再换");
    await h.settled();
    assert.deepEqual([h.model.id, h.thinking, h.state().modelBoost], ["flash", "high", null]);
  });
}

scenario("省钱偏好、没指定强模型、对话太长放不下：都不换", {}, async (h) => {
  await failing(h, 4);
  assert.deepEqual(h.switches, []);
  for (const options of [{ values: { preference: "economy", strongModel: "p/strong" } }, { values: { strongModel: "p/strong" }, tokens: 190_000 }]) {
    const other = createHarness(options);
    await other.start();
    await other.user();
    await failing(other, 4);
    assert.deepEqual(other.switches, []);
  }
});

scenario("换过之后用户自己选了别的模型，就不动它", { values: { preference: "fast", strongModel: "p/strong" } }, async (h) => {
  await failing(h, 1);
  h.model = { provider: "p", id: "mine", contextWindow: 200_000 };
  await h.settled();
  assert.equal(h.model.id, "mine");
  assert.equal(h.state().modelBoost, null);
});

scenario("强模型用不了：说一声，继续用原来的", { values: { preference: "fast", strongModel: "p/gone" } }, async (h) => {
  await failing(h, 1);
  assert.equal(h.model.id, "flash");
  assert.match(h.notices.at(-1), /p\/gone 现在用不了/);
});

test("服务中途重启，也会换回原来的模型", async () => {
  const state = { tasks: [], modelBoost: { from: "p/flash", to: "p/strong", thinking: "medium" } };
  const h = createHarness({ branch: [{ type: "custom", customType: "orch_task_state", data: state }] });
  h.model = STRONG;
  await h.start();
  await h.user();
  assert.deepEqual([h.model.id, h.thinking], ["flash", "medium"]);
});

scenario("还有后台任务在跑时先不换回，下一条用户消息再换", { jobs: [job("bg1")], values: { preference: "fast", strongModel: "p/strong" } }, async (h) => {
  await launchJob(h, "bg1");
  await failing(h, 1);
  await h.settled();
  assert.equal(h.model.id, "strong");
  await h.user();
  assert.equal(h.model.id, "flash");
});

// --- 任务清单的返回 ---

scenario("返回里写明现在能做什么；失败次数由扩展数，模型写了也不算", {}, async (h) => {
  assert.match(await h.sync([open("a", { files: ["a.ts"] }), open("b", { files: ["b.ts"] }), open("c", { after: ["a"] })]), /Can run side by side now, at most 4 at once: a, b\.\nWaiting: c for a\./);
  await h.sync([{ id: "a", status: "failed", attempts: 9 }]);
  assert.equal(h.state().tasks[0].attempts, 1);
  await h.sync([{ id: "a", status: "failed" }]);
  assert.equal(h.state().tasks[0].attempts, 1, "重复报同一次失败不多算");
});

scenario("一直标着失败反复试，每次都算，照样给建议、换模型", { values: { strongModel: "p/strong" } }, async (h) => {
  await h.sync([open("a"), open("b")]);
  await h.sync([{ id: "a", status: "failed", note: "第 1 次：缺参数" }]);
  await h.reply(["edit", { path: "a.ts" }], ["bash"]);
  assert.match(await h.sync([{ id: "a", status: "failed", note: "第 2 次：地区不对" }]), /a failed twice/);
  assert.equal(h.model.id, "strong");
  await h.sync([{ id: "a", status: "failed", note: "第 2 次：地区不对，下面换个写法" }]);
  assert.equal(h.state().tasks[0].attempts, 2, "没再动手，只是改说明");
  await h.reply(["bash"]);
  await h.sync([{ id: "a", status: "failed", note: "第 2 次：地区不对，下面换个写法" }, { id: "b", status: "in_progress" }]);
  assert.equal(h.state().tasks[0].attempts, 2, "顺带重发整张清单");
  assert.match(await h.sync([{ id: "a", status: "failed" }]), /a failed 3 times/);
});

// --- 提示 ---

const PLAN = /without a task board/;
const SINGLE = /made one lone read or edit/;
const SPEAK = /user has seen nothing from you/;

scenario("连着两次只调用工具不说话，就提醒说一句；说了就重新数", {}, async (h) => {
  h.says = " \n";
  assert.equal(await h.reply(["bash"]), "");
  assert.match(await h.reply(["bash"], ["read"]), SPEAK);
  assert.equal(await h.reply(["bash"]), "", "刚提醒过");
  h.says = "找到原因了，现在改。";
  assert.equal(await h.reply(["bash"]), "");
  h.says = "";
  assert.equal(await h.reply(["bash"]), "");
  assert.match(await h.reply(["bash"]), SPEAK, "一直不说就接着提醒");
  await h.reply(["bash"]);
  await h.user();
  assert.equal(await h.reply(["bash"]), "", "新的请求重新数");
});

scenario("一次并行调用几个工具，只在一个结果后面提醒", {}, async (h) => {
  h.says = "";
  await h.reply(["bash"]);
  assert.equal((await h.reply(["bash"], ["read"], ["grep"])).match(new RegExp(SPEAK, "g")).length, 1);
});

scenario("子智能体里没人看，不提醒", { env: { PI_SUBAGENT_CHILD: "1" } }, async (h) => {
  h.says = "";
  for (let i = 0; i < 4; i += 1) assert.equal(await h.reply(["bash"]), "");
});

scenario("只查资料不催列计划；改了 3 个文件才催，每个请求最多一次", {}, async (h) => {
  for (let i = 0; i < 12; i += 1) assert.doesNotMatch(await h.reply(["bash"], ["read"]), PLAN);
  assert.doesNotMatch(await h.reply(["edit", { path: "a.ts" }], ["edit", { path: "A.ts" }]), PLAN, "同一个文件");
  await h.user();
  await h.reply(["edit", { path: "a.ts" }], ["edit", { path: "b.ts" }]);
  assert.match(await h.reply(["edit", { path: "c.ts" }]), PLAN);
  assert.doesNotMatch(await h.reply(["edit", { path: "d.ts" }]), PLAN);
  await h.user();
  assert.match(await h.reply(["write", { path: "1" }], ["write", { path: "2" }], ["write", { path: "3" }]), PLAN, "新的请求重新算");
});

scenario("只改一个文件但反复改了很多轮，也算多步", {}, async (h) => {
  for (let i = 0; i < 8; i += 1) assert.doesNotMatch(await h.reply(["edit", { path: "a.ts", oldText: `${i}` }], ["bash"]), PLAN);
  assert.match(await h.reply(["bash"]), PLAN);
});

scenario("后台任务加改动算多步；这次请求已经用过清单就不催", {}, async (h) => {
  await h.reply(["bg_run"]);
  assert.match(await h.reply(["edit", { path: "a.ts" }]), PLAN);
  await h.user();
  await h.sync([open("a")]);
  await h.sync([{ id: "a", status: "done" }]);
  assert.equal(await h.reply(["edit", { path: "1" }], ["edit", { path: "2" }], ["edit", { path: "3" }]), "");
});

scenario("上一个请求的清单都做完了，新的大活照样提醒", {}, async (h) => {
  await h.sync([done("old")]);
  await h.user();
  assert.match(await h.reply(["edit", { path: "1" }], ["edit", { path: "2" }], ["edit", { path: "3" }]), PLAN);
});

scenario("一次并行读很多不算零碎；连续 6 次每次只读一个才提醒", {}, async (h) => {
  assert.equal(await h.reply(...Array.from({ length: 10 }, (_, i) => ["read", { path: `${i}` }])), "");
  for (let i = 0; i < 5; i += 1) assert.equal(await h.reply(["read", { path: `${i}` }]), "");
  assert.match(await h.reply(["read", { path: "x" }], ["orch_sync_tasks"]), SINGLE);
  assert.equal(await h.reply(["read", { path: "y" }]), "", "只说一次");
  await h.reply(["bash"]);
  for (let i = 0; i < 5; i += 1) await h.reply(["edit", { path: "same", oldText: `${i}` }]);
  assert.match(await h.reply(["edit", { path: "same", oldText: "x" }]), SINGLE, "断开后重新算");
});

scenario("上下文提醒按这个模型的窗口算，压缩之后重新提醒", { models: [{ provider: "p", id: "small", contextWindow: 128_000 }] }, async (h) => {
  h.model = { provider: "p", id: "small", contextWindow: 128_000 };
  h.tokens = 60_000;
  assert.equal(await h.reply(["bash"]), "");
  h.tokens = 70_000;
  assert.match(await h.reply(["bash"]), /Main context at 70000 tokens, compacted at 111616/);
  h.tokens = 75_000;
  assert.equal(await h.reply(["bash"]), "");
  h.tokens = 88_000;
  assert.match(await h.reply(["bash"]), /Main context at 88000/);
  await h.emit("session_compact");
  h.tokens = 70_000;
  assert.match(await h.reply(["bash"]), /Main context at 70000/);
});

scenario("反复查同一个后台任务的状态，告诉它不用等着查", {}, async (h) => {
  const poll = async (id) => {
    const blocked = await h.emit("tool_call", { toolName: "bg_status", toolCallId: id, input: { task_id: "bg1" } });
    if (blocked) return blocked.reason;
    await h.emit("tool_result", { toolName: "bg_status", toolCallId: id, isError: false, content: [{ type: "text", text: "running" }] });
    return "";
  };
  assert.deepEqual([await poll("1"), await poll("2")], ["", ""]);
  assert.match(await poll("3"), /Do not poll: do other work, or end your turn/);
});

// --- 新请求另列清单 ---

const syncResult = (h) => h.state().tasks.map((task) => task.title);

scenario("上一份清单已了结，新请求的清单从头列：旧任务不再出现，也不再校验", {}, async (h) => {
  await h.sync([done("a", { verifyCmd: "old" }), { id: "b", title: "b", status: "failed", note: "x" }]);
  await h.gate();
  await h.settled();
  await h.user();
  assert.match(await h.sync([open("a", { title: "新的", verifyCmd: "new" })]), /^Synced 1 tasks/);
  assert.deepEqual(syncResult(h), ["新的"]);
  assert.equal(h.state().tasks[0].note, undefined);
  await h.sync([{ id: "a", status: "done" }, open("c")]);
  assert.deepEqual(syncResult(h), ["新的", "c"], "同一次请求里照旧按编号合并");
  await h.reply(["edit", { path: "x" }]);
  await h.sync([{ id: "c", status: "done" }]);
  h.commands.length = 0;
  await h.gate();
  assert.deepEqual(h.commands, ["new"]);
});

scenario("还有没做完的，或只报编号和状态：接着用原来的清单", {}, async (h) => {
  await h.sync([open("a"), done("b")]);
  await h.user();
  await h.sync([open("c")]);
  assert.deepEqual(syncResult(h), ["a", "b", "c"]);
  await h.sync([{ id: "a", status: "done" }, { id: "c", status: "done" }]);
  await h.user();
  await h.sync([{ id: "b", status: "in_progress" }]);
  assert.deepEqual(syncResult(h), ["a", "b", "c"]);
});

scenario("后台任务唤醒不是新请求，清单不会另起", {}, async (h) => {
  await h.sync([done("a")]);
  await h.emit("before_agent_start", { messageType: "custom", message: { customType: "xh_bg_wake", details: { tasks: [] }, content: "" } });
  await h.sync([open("b")]);
  assert.deepEqual(syncResult(h), ["a", "b"]);
});

// --- 进度跟着实际动作走 ---

const statuses = (h) => Object.fromEntries(h.state().tasks.map((task) => [task.id, task.status]));

scenario("改到哪项的文件，哪项就自动变成进行中，整份清单随这次改动的结果带给界面", {}, async (h) => {
  await h.sync([open("a", { files: ["src/a.ts"] }), open("b", { files: ["src/b"] }), open("c")]);
  await h.reply(["edit", { path: path.join(h.root, "src/b/x.ts") }, { diff: "d" }]);
  assert.deepEqual(statuses(h), { a: "pending", b: "in_progress", c: "pending" });
  assert.equal(h.shown.diff, "d", "原来的内容还在");
  assert.deepEqual(h.shown.orchTasks, h.state().tasks);
  assert.ok(h.shown.orchAt > 0);
  assert.ok(h.task("b").startedAt > 0);
  await h.reply(["edit", { path: "src/b/y.ts" }]);
  assert.equal(h.shown, undefined, "没有变化就不带");
  await h.reply(["read", { path: "src/a.ts" }], ["edit", { path: "other.ts" }]);
  assert.equal(h.task("a").status, "pending", "只看不改、对不上的不算");
});

scenario("文件写成通配也认得出，按它所在的文件夹算；只写 *.js 不当成整个工作区", {}, async (h) => {
  await h.sync([open("a", { files: ["src/lib/*"] }), open("b", { files: ["test/*.test.js"] }), open("c", { files: ["*.js"] })]);
  await h.reply(["write", { path: "other.js" }]);
  assert.deepEqual(statuses(h), { a: "pending", b: "pending", c: "pending" });
  await h.reply(["write", { path: "src/lib/x.js" }], ["write", { path: path.join(h.root, "test", "x.test.js") }]);
  assert.deepEqual(statuses(h), { a: "in_progress", b: "in_progress", c: "pending" });
});

scenario("几项要改同一个文件：先算前面都做完了的那项；已经有一项在做就不动别的", {}, async (h) => {
  await h.sync([open("a"), open("b", { after: ["a"], files: ["x.ts"] }), open("c", { files: ["x.ts"] })]);
  await h.reply(["edit", { path: "x.ts" }]);
  assert.deepEqual(statuses(h), { a: "pending", b: "pending", c: "in_progress" });
  await h.reply(["write", { path: "x.ts" }]);
  assert.deepEqual(statuses(h), { a: "pending", b: "pending", c: "in_progress" });
});

scenario("标了没做成又去改它的文件：回到进行中；等着它的那项不抢，已经能做的那项优先", {}, async (h) => {
  const failed = { id: "a", title: "a", status: "failed", note: "没过", files: ["src"] };
  await h.sync([failed, open("b", { after: ["a"], files: ["src"] })]);
  await h.reply(["edit", { path: "src/x.ts" }]);
  assert.deepEqual(statuses(h), { a: "in_progress", b: "pending" });
  assert.equal(h.task("a").endedAt, undefined);
  assert.deepEqual(h.shown.orchTasks.map((task) => task.status), ["in_progress", "pending"]);
  await h.sync([{ id: "a", status: "failed", note: "还是没过" }]);
  assert.equal(h.task("a").attempts, 2, "再标一次没做成算第二次");
  await h.sync([open("c", { files: ["src"] })]);
  await h.reply(["edit", { path: "src/y.ts" }]);
  assert.deepEqual(statuses(h), { a: "failed", b: "pending", c: "in_progress" });
});

scenario("没改成功不算开始", {}, async (h) => {
  await h.sync([open("a", { files: ["x.ts"] })]);
  await h.emit("tool_call", { toolName: "edit", toolCallId: "e", input: { path: "x.ts" } });
  await h.emit("tool_result", { toolName: "edit", toolCallId: "e", input: { path: "x.ts" }, isError: true, content: [] });
  assert.equal(h.task("a").status, "pending");
});

scenario("交给正在跑的后台任务，就是进行中", { jobs: [job("bg1")] }, async (h) => {
  await launchJob(h, "bg1");
  await h.sync([open("a", { runBy: "bg1" }), open("b", { runBy: "bg9" }), open("c", { runBy: "main" })]);
  assert.deepEqual(statuses(h), { a: "in_progress", b: "pending", c: "pending" });
});

// --- 标完成当场检查 ---

scenario("标完成就检查，通过了收尾不再跑；之后又改过才再查一遍", {}, async (h) => {
  const text = await h.sync([done("a", { verifyCmd: "one" }), done("b")]);
  assert.match(text, /\nCheck passed: a\./);
  assert.deepEqual([h.task("a").check, h.task("b").check], ["passed", undefined], "没有检查办法的不说查过");
  assert.deepEqual(h.updates[0].orchTasks.map((task) => task.checking), [true, undefined], "检查时界面先看得到");
  await h.gate();
  assert.deepEqual(h.commands, ["one"]);
  await h.sync([done("a")]);
  assert.deepEqual(h.commands, ["one"], "重发一遍不重查");
  await h.reply(["edit", { path: "z.ts" }]);
  await h.gate();
  assert.deepEqual(h.commands, ["one", "one"]);
  assert.equal(h.task("a").check, "passed");
});

scenario("没通过：退回进行中，附上报错；修好后没再标完成，收尾也会自己查", {}, async (h) => {
  h.exec = () => ({ code: 1, stdout: "running\n\u001b[31m✖ 空号没有跳过\u001b[0m\nmore" });
  const before = h.entries.length;
  const text = await h.sync([done("a", { verifyCmd: "t" }), open("b")]);
  assert.match(text, /^Synced 2 tasks \(2 open\)\.\nCheck failed, so a is in progress again\.\nTask a verifyCmd failed \(exit=1/);
  assert.match(text, /a failed once/);
  assert.ok(h.entries.slice(before).every((entry) => entry.data.tasks.every((task) => task.status !== "done")), "没通过的从没被记成完成");
  const { status, check, checkError, attempts, endedAt } = h.task("a");
  assert.deepEqual({ status, check, checkError, attempts, endedAt }, { status: "in_progress", check: "failed", checkError: "✖ 空号没有跳过", attempts: 1, endedAt: undefined });
  await h.sync([{ id: "b", status: "done" }]);
  const message = await h.gateMessage();
  assert.match(message.content, /Deterministic verification failed:\nTask a/);
  assert.doesNotMatch(message.content, /Open tasks remain/, "不重复列一遍");
  assert.equal(message.details.orchTasks[0].check, "failed");
  h.exec = () => ({ code: 0 });
  await h.reply(["edit", { path: "a.ts" }]);
  const passed = await h.gateMessage();
  assert.deepEqual([passed.customType, passed.content, passed.details.orchTasks[0].status], ["orch_board", "Check passed: a.", "done"], "界面也要知道通过了");
  assert.equal(await h.gate(), undefined, "只说一次");
  assert.deepEqual([h.task("a").status, h.task("a").check, h.task("a").checkError], ["done", "passed", undefined]);
});

scenario("产物没有生成：说清楚少了哪个", {}, async (h) => {
  await h.sync([done("a", { artifactPath: "out.txt" })]);
  assert.equal(h.task("a").checkError, "找不到 out.txt，或者它是空的");
  fs.writeFileSync(path.join(h.root, "out.txt"), "1");
  assert.match(await h.sync([done("a")]), /Check passed: a/);
  assert.equal(h.commands.length, 0);
});

scenario("几项用同一条命令，只跑一次", {}, async (h) => {
  await h.sync([done("a", { verifyCmd: "same" }), done("b", { verifyCmd: "same" })]);
  assert.deepEqual(h.commands, ["same"]);
  await h.reply(["edit", { path: "z.ts" }]);
  await h.gate();
  assert.deepEqual(h.commands, ["same", "same"]);
});

scenario("时限超过两分钟的留到收尾，不说查过", {}, async (h) => {
  assert.doesNotMatch(await h.sync([done("a", { verifyCmd: "slow", verifyTimeoutSeconds: 121 })]), /Check/);
  assert.equal(h.commands.length + h.updates.length, 0);
  assert.equal(h.task("a").check, undefined);
  await h.gate();
  assert.deepEqual(h.commands, ["slow"]);
});

for (const mode of ["readonly", "confirm"]) {
  scenario(`${mode} 模式：标完成时不跑命令，只看产物`, { branch: [{ type: "custom", customType: "xh_permission_mode", data: { mode } }] }, async (h) => {
    fs.writeFileSync(path.join(h.root, "out.txt"), "1");
    await h.sync([done("a", { verifyCmd: "x" }), done("b", { artifactPath: "out.txt" })]);
    assert.equal(h.commands.length, 0);
    assert.deepEqual([h.task("a").check, h.task("b").check], [undefined, "passed"]);
  });
}

scenario("同一步里还在改文件：等改完再检查", {}, async (h) => {
  await h.emit("tool_call", { toolName: "edit", toolCallId: "e1", input: { path: "a.ts" } });
  const pending = h.syncResult([done("a", { verifyCmd: "t" })]);
  await new Promise((resolve) => setTimeout(resolve, 120));
  assert.equal(h.commands.length, 0);
  await h.emit("tool_result", { toolName: "edit", toolCallId: "e1", input: { path: "a.ts" }, isError: false, content: [] });
  await pending;
  assert.deepEqual(h.commands, ["t"]);
});

scenario("被拦下的调用、自己所在的脚本，都不会让检查一直等", {}, async (h) => {
  await h.emit("tool_call", { toolName: "edit", toolCallId: "blocked", input: { path: "a.ts" } });
  await h.emit("tool_execution_end", { toolCallId: "blocked" });
  await h.emit("tool_call", { toolName: "script", toolCallId: "s1", input: {} });
  await h.syncResult([done("a", { verifyCmd: "t" })], { id: "s1/2" });
  assert.deepEqual(h.commands, ["t"]);
});

scenario("等的时候按了停止：不检查，也不算没通过", {}, async (h) => {
  const stop = new AbortController();
  await h.emit("tool_call", { toolName: "bash", toolCallId: "b1", input: { command: "long" } });
  setTimeout(() => stop.abort(), 60);
  await h.syncResult([done("a", { verifyCmd: "t" })], { signal: stop.signal });
  assert.equal(h.commands.length, 0);
  assert.deepEqual([h.task("a").status, h.task("a").check, h.task("a").attempts], ["done", undefined, undefined]);
});

scenario("“不做了”不算失败：不催，不换模型，等它的那项可以开始", { values: { preference: "fast", strongModel: "p/strong" } }, async (h) => {
  assert.match(await h.sync([{ id: "a", title: "a", status: "cancelled", note: "用户不要了" }, open("b", { after: ["a"] })]), /^Synced 2 tasks \(1 open, 1 cancelled\)\.\nReady now: b\.$/);
  await h.sync([{ id: "b", status: "done" }]);
  assert.equal(await h.gate(), undefined);
  assert.deepEqual([h.switches, h.task("a").attempts], [[], undefined]);
});

scenario("起止时间：重新做就没有结束时间，开始时间不变", {}, async (h) => {
  await h.sync([open("a", { status: "in_progress" })]);
  const { startedAt } = h.task("a");
  await h.sync([{ id: "a", status: "done" }]);
  assert.ok(h.task("a").endedAt >= startedAt);
  await h.sync([{ id: "a", status: "in_progress" }]);
  assert.deepEqual([h.task("a").startedAt, h.task("a").endedAt], [startedAt, undefined]);
});
