// 原地打转：同样的调用得到同样的结果，到了次数就拦下。运行：node --test repeatGuard.test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";
import { createHarness, scenario } from "./testKit.mjs";

const REASON = "Blocked: this exact call already ran 2 times in a row with the same result. Try a different approach or ask the user with ask_user.";
let id = 0;
/** 调一次；没被拦就记下结果。返回拦下的理由。 */
async function call(h, toolName, input, text = "same") {
  const toolCallId = "t" + (id += 1);
  const blocked = await h.emit("tool_call", { toolName, toolCallId, input });
  if (blocked) return blocked.reason;
  await h.emit("tool_result", { toolName, toolCallId, isError: false, content: [{ type: "text", text }, { type: "image", data: toolCallId }] });
}
const LS = { command: "ls" };
const twice = async (h) => {
  assert.equal(await call(h, "bash", LS), undefined);
  assert.equal(await call(h, "bash", LS), undefined);
};

scenario("参数换了顺序或多了空格也算同样的调用，第 3 次拦下；别的调用不受影响", {}, async (h) => {
  await call(h, "bash", { command: "echo hi", path: " a " });
  await call(h, "bash", { path: "a", command: "  echo hi  " });
  assert.equal(await call(h, "bash", { command: "echo hi", path: "a" }), REASON);
  assert.equal(await call(h, "bash", { command: "other" }), undefined);
});

scenario("结果在变就不拦", {}, async (h) => {
  for (const text of ["1 行", "2 行", "3 行", "4 行"]) assert.equal(await call(h, "read", { path: "log.txt" }, text), undefined);
});

scenario("中间做了别的，就重新数；被拦下之后也一样", {}, async (h) => {
  await twice(h);
  await call(h, "edit", { path: "a.ts" });
  await twice(h);
  assert.equal(await call(h, "bash", LS), REASON);
  await call(h, "read", { path: "a.ts" });
  assert.equal(await call(h, "bash", LS), undefined);
});

scenario("同步清单、提问、声明安静时长从不拦，夹在中间也不算做了别的", {}, async (h) => {
  for (const tool of ["ask_user", "orch_sync_tasks", "xh_bg_expect_quiet"]) {
    for (let i = 0; i < 4; i += 1) assert.equal(await call(h, tool, { same: true }), undefined);
  }
  await call(h, "bash", LS);
  await call(h, "orch_sync_tasks", {});
  await call(h, "bash", LS);
  await call(h, "orch_sync_tasks", {});
  assert.equal(await call(h, "bash", LS), REASON);
});

scenario("用户发了新消息，或这一轮结束，就重新数", {}, async (h) => {
  for (const begin of [h.user, h.settled]) {
    await twice(h);
    assert.equal(await call(h, "bash", LS), REASON);
    await begin();
  }
  assert.equal(await call(h, "bash", LS), undefined);
});

test("次数设成 0 就不拦；设成 1 按 2 算", async () => {
  const off = createHarness({ values: { repeatCallLimit: 0 } });
  for (let i = 0; i < 5; i += 1) assert.equal(await call(off, "bash", LS), undefined);
  const one = createHarness({ values: { repeatCallLimit: 1 } });
  assert.equal(await call(one, "bash", LS), undefined);
  assert.equal(await call(one, "bash", LS), REASON.replace("2 times in a row", "once"));
});
