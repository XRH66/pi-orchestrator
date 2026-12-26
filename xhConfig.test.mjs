// 本扩展自己的设置项。怎么读、怎么校验是共用的那份，在 xh-resilience 里测。运行：node --test xhConfig.test.mjs
import assert from "node:assert/strict";
import { test } from "node:test";
import { createHarness, open, readSchema, writeValues } from "./testKit.mjs";

test("加载时写出设置说明；默认值、范围和可选项都在里面", () => {
  const schema = readSchema(createHarness().root);
  assert.equal(schema.extension, "pi-orchestrator");
  assert.deepEqual(schema.items.map((item) => [item.key, item.default]), [["preference", "balanced"], ["strongModel", ""], ["maxSettleRetries", 3], ["repeatCallLimit", 3]]);
  assert.deepEqual(schema.items.slice(2).map((item) => [item.min, item.max]), [[1, 20], [0, 10]]);
  assert.deepEqual(schema.items[0].options.map((option) => option.label), ["省钱", "均衡", "求快"]);
  assert.equal(schema.items[1].options[0].label, "不换");
  for (const item of schema.items) {
    assert.ok(item.label && item.help, item.key);
    assert.deepEqual(schema.effective[item.key], { value: item.default, source: "default" });
  }
});

test("收尾检查的次数：用户没设时用环境变量，越界的不用", async () => {
  for (const [values, env, limit] of [[{}, { XH_ORCH_MAX_SETTLE_RETRIES: "4" }, 4], [{ maxSettleRetries: 20 }, {}, 20], [{ maxSettleRetries: 21 }, {}, 3], [{ maxSettleRetries: "3 次" }, {}, 3]]) {
    const h = createHarness({ values, env });
    await h.user();
    await h.sync([open("a")]);
    assert.ok((await h.gate()).startsWith(`[SETTLE_GATE 1/${limit}]`), JSON.stringify([values, env]));
  }
});

test("轮中改设置不影响这一轮，下一轮开始时生效", async () => {
  const h = createHarness();
  const limit = async () => {
    await h.sync([open("a")]);
    return (await h.gate()).slice(0, 17);
  };
  await h.user();
  writeValues(h.root, { maxSettleRetries: 2 });
  assert.equal(await limit(), "[SETTLE_GATE 1/3]");
  await h.user();
  assert.equal(await limit(), "[SETTLE_GATE 1/2]");
  writeValues(h.root, { maxSettleRetries: 5 });
  await h.settled();
  assert.equal(readSchema(h.root).effective.maxSettleRetries.value, 5, "一轮结束时也会看一眼");
});
