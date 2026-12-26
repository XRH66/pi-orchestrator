// 任务清单：怎么合并、返回什么、重开会话后怎么接上。运行：node --test taskBoard.test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";
import { createHarness, done, open, scenario, stateEntry } from "./testKit.mjs";

const REMINDER = /\[ORCH_HINT\] The task board is fully complete/;

scenario("返回里按状态报数，附的说明存下来", {}, async (h) => {
  const text = await h.sync([open("a"), open("b", { status: "in_progress" }), done("c"), { id: "d", title: "d", status: "needs_confirm", note: "选哪家店" }, { id: "e", title: "e", status: "cancelled" }]);
  assert.match(text, /^Synced 5 tasks \(2 open, 1 done, 1 needs_confirm, 1 cancelled\)\./);
  assert.equal(h.task("d").note, "选哪家店");
});

scenario("按编号合并：漏报的还在，没提到的字段保留；空清单才清空", {}, async (h) => {
  await h.sync([open("a", { title: "写函数", note: "先写" }), open("b", { title: "跑自测" })]);
  await h.sync([{ id: "a", status: "done", verifyCmd: "echo ok" }, { id: "c", status: "pending" }]);
  assert.deepEqual(h.state().tasks.map(({ id, title, status }) => [id, title, status]), [["a", "写函数", "done"], ["b", "跑自测", "pending"], ["c", "c", "pending"]]);
  assert.deepEqual([h.task("a").note, h.task("a").verifyCmd], ["先写", "echo ok"]);
  await h.sync([]);
  assert.deepEqual(h.state().tasks, []);
});

scenario("自作主张的选择：没再提就沿用，空清单才清掉", {}, async (h) => {
  const first = await h.syncResult([open("a")], { assumptions: ["空价格行不计入合计", 3] });
  assert.deepEqual(first.details.assumptions, ["空价格行不计入合计", "3"]);
  assert.match(first.content[0].text, /\(2 assumptions\)/);
  assert.match(await h.sync([open("a")]), /\(2 assumptions\)/);
  assert.doesNotMatch(await h.sync([open("a")], { assumptions: [] }), /assumptions/);
  assert.deepEqual(h.state().assumptions, []);
});

const finished = (...ids) => ids.map((id) => done(id));

scenario("三项以上全部了结时提醒一次，重开会话后也不再提", {}, async (h) => {
  await h.sync([open("a"), open("b"), open("c")]);
  const text = await h.sync([done("a"), { id: "b", status: "failed", note: "boom" }, { id: "c", status: "needs_confirm" }]);
  assert.match(text, REMINDER);
  await h.sync([open("b")]);
  assert.doesNotMatch(await h.sync([done("b")]), REMINDER);

  const restored = createHarness({ branch: h.entries });
  await restored.start();
  await restored.user();
  assert.doesNotMatch(await restored.sync([{ id: "a", status: "done" }]), REMINDER);
});

test("只有两项，或已经交代过自作主张的选择，就不提醒", async () => {
  assert.doesNotMatch(await createHarness().sync(finished("a", "b")), REMINDER);
  assert.doesNotMatch(await createHarness().sync(finished("a", "b", "c"), { assumptions: [] }), REMINDER);
  const h = createHarness();
  await h.sync([open("a"), open("b"), open("c")], { assumptions: ["按全部门店算"] });
  assert.doesNotMatch(await h.sync(finished("a", "b", "c")), REMINDER);
});

test("旧会话的清单读得回来：旧状态照旧算，认不出的状态当没做成，原样留着", async () => {
  const restored = async (tasks, extra) => {
    const h = createHarness({ branch: [stateEntry({ tasks, ...extra })] });
    await h.start();
    return h;
  };
  const mixed = await restored([open("p1"), open("p2", { status: "in_progress" }), done("p3"), { id: "p4", title: "p4", status: "blocked" }]);
  assert.match(await mixed.gate(), /Open tasks remain \(2\): p1\[pending\], p2\[in_progress\]/);
  for (const status of ["blocked", "someday_maybe", { custom: true }]) {
    const h = await restored([{ id: "x", title: "x", status, note: "留着", verifyCmd: "不该跑" }]);
    assert.equal(await h.gate(), undefined);
    assert.deepEqual(h.commands, []);
    assert.deepEqual([h.task("x").status, h.task("x").note], [status, "留着"]);
  }
  const finishedOne = await restored([done("old", { verifyCmd: "echo old" })]);
  await finishedOne.gate();
  assert.deepEqual(finishedOne.commands, ["echo old"]);
});

test("重开会话：选择说明接着用，旧版本只写在返回里的也找得到；历史记录不被改动", async () => {
  const h = createHarness();
  await h.sync([open("a")], { assumptions: ["留着"] });
  const restored = createHarness({ branch: h.entries });
  await restored.start();
  assert.match(await restored.sync([open("a")]), /\(1 assumptions\)/);

  const old = createHarness({ branch: [stateEntry({ tasks: [open("a")], assumptionsPassed: true })] });
  for (const text of ["早的", "最新的"]) old.result("orch_sync_tasks", { details: { assumptions: [text] } });
  await old.start();
  assert.deepEqual((await old.syncResult([open("a")])).details.assumptions, ["最新的"]);

  const stored = stateEntry({ tasks: [], activeBgTaskIds: ["old"], assumptions: [] });
  const running = createHarness({ branch: [stored] });
  await running.start();
  await running.reply(["bg_run", {}, { task: { id: "new" } }]);
  assert.deepEqual(running.active(), ["old", "new"]);
  assert.deepEqual(stored.data.activeBgTaskIds, ["old"]);
});
