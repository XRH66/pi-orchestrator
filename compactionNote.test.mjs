// 压缩后接在摘要后面的话：用户原话和任务清单，只由会话记录算出来。
import { test } from "node:test";
import assert from "node:assert/strict";
import { compactionNote } from "./compactionNote.ts";

let nextId = 0;
const entry = (type, extra) => ({ type, id: `e${(nextId += 1)}`, ...extra });
const user = (content) => entry("message", { message: { role: "user", content } });
const reply = (text) => entry("message", { message: { role: "assistant", content: [{ type: "text", text }] } });
const board = (data) => entry("custom", { customType: "orch_task_state", data });
const task = (id, status, extra = {}) => ({ id, title: `标题${id}`, status, ...extra });
const compaction = (kept) => entry("compaction", { summary: "摘要", firstKeptEntryId: kept?.id });

test("没压缩过就没有内容", () => {
  assert.equal(compactionNote([]), "");
  assert.equal(compactionNote([user("你好"), reply("好")]), "");
});

test("只收被压缩掉的那段：原话按先后逐字保留，留下来的不重复", () => {
  const kept = user("留下来的话");
  const note = compactionNote([user("用 CSV，\n别用 Excel"), reply("好的"), user([{ type: "text", text: "看图" }, { type: "image", data: "xx" }]), kept, reply("在做"), compaction(kept), user("压缩之后说的")]);
  assert.match(note, /<user-words>\n用 CSV，\n别用 Excel\n---\n看图\n\[image\]\n<\/user-words>/);
  assert.doesNotMatch(note, /留下来的话|压缩之后说的|好的|<task-list>/);
});

test("再压缩一次，第一次压掉的原话还在", () => {
  const first = user("第二句");
  const second = user("第三句");
  const note = compactionNote([user("第一句"), first, compaction(first), second, compaction(second)]);
  assert.match(note, /第一句\n---\n第二句/);
  assert.doesNotMatch(note, /第三句/);
});

test("提问的回答也算用户原话，其它自动消息不算", () => {
  const kept = user("留下");
  const note = compactionNote([
    entry("custom_message", { customType: "pi-web.ask.answers", content: "格式？CSV" }),
    entry("custom_message", { customType: "background-task-notification", content: "任务完成" }),
    kept, compaction(kept),
  ]);
  assert.match(note, /格式？CSV/);
  assert.doesNotMatch(note, /任务完成/);
});

test("撤回的话不再出现，改过的用新的", () => {
  const [gone, changed, kept] = [user("撤回的"), user("旧说法"), user("留下")];
  const note = compactionNote([
    gone, changed, kept,
    entry("context_edit", { targetId: gone.id, replacement: null }), entry("context_edit", { targetId: changed.id, replacement: "新说法" }),
    compaction(kept),
  ]);
  assert.match(note, /<user-words>\n新说法\n<\/user-words>/);
  assert.doesNotMatch(note, /撤回的|旧说法/);
});

test("话太多时留第一句和最近的，太长的一句掐掉中间，表情不会被切坏", () => {
  const kept = user("留下");
  const many = Array.from({ length: 30 }, (_, i) => user(`第${i}条 ${"字".repeat(900)}`));
  const note = compactionNote([user("开头"), ...many, kept, compaction(kept)]);
  const left = [...note.matchAll(/第(\d+)条/g)].map((match) => Number(match[1]));
  assert.deepEqual(left, Array.from({ length: 13 }, (_, i) => i + 17));
  assert.ok(note.includes("开头\n---\n[… 17 messages in between left out …]\n---\n第17条"));
  assert.ok(compactionNote([user("开头"), ...many, kept, compaction(kept)], 64_000).length < 4_000, "上下文小的模型少带一些");

  const long = compactionNote([user("😀".repeat(3000)), kept, compaction(kept)]);
  assert.ok(long.includes("[… 1000 characters left out …]"));
  assert.ok(long.isWellFormed());
});

test("任务清单是压缩那一刻、被压掉那段结束时的样子", () => {
  const kept = user("留下");
  const bgRun = entry("message", { message: { role: "toolResult", toolName: "bg_run", content: [], details: { task: { id: "bg-1", name: "全量测试" } } } });
  const note = compactionNote([
    board({ tasks: [task("T1", "in_progress")] }),
    bgRun,
    board({
      tasks: [task("T1", "done"), task("T2", "in_progress", { after: ["T1"], files: ["a.ts"], runBy: "main", verifyCmd: "npm test", attempts: 1, note: "超时" }), task("T3", "pending")],
      activeBgTaskIds: ["bg-1", "bg-2"], activeSubagentIds: ["run-9"], assumptions: ["坏行跳过"],
    }),
    kept,
    board({ tasks: [task("T1", "done"), task("T2", "done"), task("T3", "in_progress")] }),
    compaction(kept),
  ]);
  assert.match(note, /- T2 \[in_progress\] 标题T2 \(after T1; files a\.ts; run by main; check: npm test; failed 1 times; note: 超时\)\n- T3 \[pending\] 标题T3\n- Closed: T1 \[done\] 标题T1\n/);
  assert.match(note, /- Choices made for the user so far: 坏行跳过\n- Running in the background: bg-1 \(全量测试\), bg-2, subagent run-9\n<\/task-list>/);
  assert.doesNotMatch(note, /<user-words>/);
});

test("一条都没留下的压缩，压缩点之前的全算", () => {
  const all = entry("compaction", { summary: "摘要" });
  all.firstKeptEntryId = all.id;
  assert.match(compactionNote([user("只有这句"), all]), /只有这句/);
});
