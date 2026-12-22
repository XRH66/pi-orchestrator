// Tests for starter-slice1/extensions/pi-orchestrator/index.ts (batch 2).
// Run: node --test starter-slice1/extensions/pi-orchestrator/orchestrator.test.mjs
import { test } from "node:test";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";

// Pi injects the real typebox at runtime; the workspace intentionally has no local install.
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

const ALL_STATUSES = ["pending", "in_progress", "done", "blocked", "failed", "needs_confirm", "needs_followup"];
const REMINDER_PATTERN = /task board is still empty/;

function resultText(result) {
  if (!result || !Array.isArray(result.content)) return "";
  return result.content.map((b) => (b && b.type === "text" ? b.text : "")).join("\n");
}

function createHarness(options = {}) {
  const handlers = new Map();
  const tools = new Map();
  let workSeq = 0;
  const entries = [...(options.branch ?? [])];
  const execCalls = [];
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
    async exec(command, args, execOptions) {
      execCalls.push({ command, args, execOptions });
      return execImpl(command, args, execOptions);
    },
  };
  piOrchestrator(pi, { runCommand: (...args) => pi.exec(...args) });
  const ctx = {
    cwd: options.cwd ?? process.cwd(),
    getContextUsage: () => ({ tokens: options.tokens ?? 0 }),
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
    await emit("tool_call", { toolName: name, ...extra });
  }
  async function toolResult(name, extra = {}) {
    return emit("tool_result", {
      toolName: name,
      isError: false,
      content: [{ type: "text", text: "ok" }],
      ...extra,
    });
  }
  async function work(name = "bash", extra = {}) {
    workSeq += 1;
    const callExtra = extra.input === undefined ? { ...extra, input: { _workSeq: workSeq } } : extra;
    await toolCall(name, callExtra);
    return toolResult(name, extra);
  }
  async function settle(extra = {}) {
    return emit("agent_before_settle", { outcome: "completed", entries: [], ...extra });
  }
  async function sync(tasks, extra = {}) {
    const tool = tools.get("orch_sync_tasks");
    assert.ok(tool, "orch_sync_tasks should be registered");
    return tool.execute("call-sync", { tasks, ...extra }, undefined, () => {});
  }
  function lastState() {
    for (let i = entries.length - 1; i >= 0; i--) {
      if (entries[i].customType === "orch_task_state") return entries[i].data;
    }
    return undefined;
  }
  return {
    pi, ctx, entries, tools, execCalls, notifications,
    emit, startUser, toolCall, toolResult, work, settle, sync, lastState,
  };
}

function assertGateContinues(result, pattern) {
  assert.ok(result && result.continue === true, "settle gate should force continue");
  assert.ok(Array.isArray(result.entries) && result.entries.length > 0);
  const gate = result.entries[result.entries.length - 1];
  assert.equal(gate.customType, "orch_settle_gate");
  assert.equal(gate.display, true);
  assert.match(gate.content, /\[SETTLE_GATE \d+\/3\]/);
  if (pattern) assert.match(gate.content, pattern);
  return gate;
}

function oldStateEntry(tasks, overrides = {}) {
  return {
    type: "custom",
    customType: "orch_task_state",
    data: {
      tasks,
      tasksVerified: false,
      settleRetries: 0,
      consecutiveFineGrainedOps: 0,
      activeBgTaskIds: [],
      isolationWarnedAtTokens: 0,
      ...overrides,
    },
  };
}

test("orch_sync_tasks schema exposes the new statuses, optional note, and explanatory text", () => {
  const h = createHarness();
  const def = h.tools.get("orch_sync_tasks");
  assert.ok(def);
  const item = def.parameters.properties.tasks.items;
  const literals = item.properties.status.anyOf.map((entry) => entry.value);
  assert.deepEqual(literals, ALL_STATUSES);
  assert.equal(item.properties.note.optional, true);
  assert.equal(item.properties.note.kind, "string");
  for (const status of ALL_STATUSES) {
    assert.match(def.description, new RegExp(status));
    assert.match(def.promptSnippet, new RegExp(status));
  }
  assert.match(def.description, /note/i);
  assert.match(def.promptSnippet, /note/i);
});

test("tool result reports counts per status and persists note", async () => {
  const h = createHarness();
  const result = await h.sync([
    { id: "a", title: "Pending", status: "pending" },
    { id: "b", title: "Working", status: "in_progress" },
    { id: "c", title: "Done", status: "done" },
    { id: "d", title: "Confirm", status: "needs_confirm", note: "Need the user to pick a store" },
    { id: "e", title: "Failed", status: "failed", note: "Gateway returned 500" },
  ]);
  assert.equal(resultText(result), "Synced 5 tasks (2 open, 1 done, 1 failed, 1 needs_confirm).");
  assert.equal(result.details.total, 5);
  assert.equal(result.details.open, 2);
  assert.equal(result.details.counts.open, 2);
  assert.equal(result.details.counts.done, 1);
  assert.equal(result.details.counts.needs_confirm, 1);
  assert.equal(result.details.counts.failed, 1);
  const saved = h.lastState();
  assert.equal(saved.tasks[3].note, "Need the user to pick a store");
  assert.equal(saved.tasks[4].note, "Gateway returned 500");

  const h2 = createHarness();
  const result2 = await h2.sync([
    { id: "a", title: "Blocked", status: "blocked", note: "Waiting on credentials" },
    { id: "b", title: "Followup", status: "needs_followup", note: "Docs still need cleanup" },
  ]);
  assert.equal(resultText(result2), "Synced 2 tasks (0 open, 1 blocked, 1 needs_followup).");
});

test("failed, needs_confirm, needs_followup and blocked do not block the settle gate", async () => {
  for (const status of ["blocked", "failed", "needs_confirm", "needs_followup"]) {
    const h = createHarness();
    await h.sync([{ id: "t1", title: "Task " + status, status, note: "reason" }]);
    const result = await h.settle();
    assert.equal(result, undefined, `${status} should allow settling`);
    assert.equal(h.execCalls.length, 0, `${status} should not trigger verifyCmd`);
    assert.equal(h.lastState().tasksVerified, true, `${status} should seal tasks as verified`);
  }
});

test("pending and in_progress still block the settle gate", async () => {
  for (const status of ["pending", "in_progress"]) {
    const h = createHarness();
    await h.startUser();
    await h.sync([
      { id: "open", title: "Still open", status },
      { id: "done", title: "Finished", status: "done" },
      { id: "fail", title: "Failed", status: "failed", note: "boom" },
    ]);
    const result = await h.settle();
    const gate = assertGateContinues(result, /Open tasks remain \(1\): open\[/);
    assert.ok(gate.content.includes("open[" + status + "]"), "gate should name the open task and status");
    assert.doesNotMatch(gate.content, /done\[|fail\[/);
    assert.equal(h.lastState().settleRetries, 1);
    assert.equal(h.lastState().tasksVerified, false);
  }
});

test("done tasks with verifyCmd keep the existing acceptance behavior", async () => {
  const passing = createHarness({ exec: async () => ({ code: 0, stdout: "ok", stderr: "" }) });
  await passing.sync([{ id: "d1", title: "Verify me", status: "done", verifyCmd: "node -e \"process.exit(0)\"" }]);
  assert.equal(await passing.settle(), undefined);
  assert.equal(passing.execCalls.length, 1);
  assert.match(passing.execCalls[0].command, /^pwsh\.exe$|^powershell\.exe$|^sh$/);
  assert.ok(passing.execCalls[0].args.includes("node -e \"process.exit(0)\""));
  assert.equal(passing.lastState().tasksVerified, true);

  const failing = createHarness({ exec: async () => ({ code: 3, stdout: "", stderr: "verification exploded" }) });
  await failing.startUser();
  await failing.sync([{ id: "d2", title: "Verify me too", status: "done", verifyCmd: "exit 3" }]);
  const gate = assertGateContinues(await failing.settle(), /Task d2 verifyCmd failed \(exit=3/);
  assert.match(gate.content, /verification exploded/);
  assert.equal(failing.execCalls.length, 1);
  assert.equal(failing.lastState().tasksVerified, false);
  assert.equal(failing.lastState().settleRetries, 1);
});

test("done tasks with artifactPath keep the existing artifact check", async () => {
  const h = createHarness();
  await h.sync([{ id: "a1", title: "Artifact", status: "done", artifactPath: "no-such-artifact-batch2.txt" }]);
  const gate = assertGateContinues(await h.settle(), /Task a1 missing or empty artifact/);
  assert.match(gate.content, /no-such-artifact-batch2\.txt/);
  assert.equal(h.lastState().tasksVerified, false);
});

test("old four-status sessions restore correctly without the new fields", async () => {
  const pendingEntry = oldStateEntry([
    { id: "p1", title: "Old pending", status: "pending" },
    { id: "p2", title: "Old working", status: "in_progress" },
    { id: "p3", title: "Old done", status: "done" },
    { id: "p4", title: "Old blocked", status: "blocked" },
  ]);
  const h = createHarness({ branch: [pendingEntry] });
  await h.emit("session_start", {}, h.ctx);
  const gate = assertGateContinues(await h.settle(), /Open tasks remain \(2\): p1\[pending\], p2\[in_progress\]/);
  assert.doesNotMatch(gate.content, /p3\[|p4\[/);

  const blockedOnly = createHarness({
    branch: [oldStateEntry([{ id: "old-blocked", title: "Needs input", status: "blocked" }])],
  });
  await blockedOnly.emit("session_start", {}, blockedOnly.ctx);
  assert.equal(await blockedOnly.settle(), undefined);

  const doneOnly = createHarness({
    branch: [oldStateEntry([{ id: "old-done", title: "Old verified", status: "done", verifyCmd: "echo old" }])],
    exec: async () => ({ code: 0, stdout: "old", stderr: "" }),
  });
  await doneOnly.emit("session_start", {}, doneOnly.ctx);
  assert.equal(await doneOnly.settle(), undefined);
  assert.equal(doneOnly.execCalls.length, 1);
  assert.ok(doneOnly.execCalls[0].args.includes("echo old"));
  assert.equal(doneOnly.lastState().tasksVerified, true);
});

test("unknown restored status behaves as blocked and keeps its original value", async () => {
  const h = createHarness({
    branch: [
      oldStateEntry([
        { id: "future", title: "From a newer build", status: "someday_maybe", note: "keep me", verifyCmd: "must-not-run" },
      ]),
    ],
  });
  await h.emit("session_start", {}, h.ctx);
  await h.startUser();
  const persisted = h.lastState();
  assert.equal(persisted.tasks[0].status, "someday_maybe");
  assert.equal(persisted.tasks[0].note, "keep me");
  assert.equal(h.execCalls.length, 0);
  const result = await h.settle();
  assert.equal(result, undefined, "unknown status should not block settling");
  assert.equal(h.execCalls.length, 0, "unknown status must not be treated as done");
  assert.equal(h.lastState().tasks[0].status, "someday_maybe");

  const nonString = createHarness({
    branch: [oldStateEntry([{ id: "odd", title: "Odd status", status: { custom: true } }])],
  });
  await nonString.emit("session_start", {}, nonString.ctx);
  assert.equal(await nonString.settle(), undefined);
  assert.deepEqual(nonString.lastState().tasks[0].status, { custom: true });
});

test("plan reminder is appended on the 5th real work tool result and excluded tools do not count", async () => {
  const h = createHarness();
  await h.startUser();
  for (let i = 0; i < 4; i++) {
    const result = await h.work("bash");
    assert.doesNotMatch(resultText(result), REMINDER_PATTERN, `call ${i + 1} should not remind yet`);
  }
  for (const excluded of ["emit_progress", "orch_sync_tasks", "ask_user"]) {
    const result = await h.work(excluded);
    assert.doesNotMatch(resultText(result), REMINDER_PATTERN, `${excluded} must not count as work`);
  }
  const fifth = await h.work("bash");
  assert.ok(fifth, "5th work tool_result should carry the reminder");
  assert.equal(fifth.content.length, 2);
  assert.equal(fifth.content[0].text, "ok", "original tool result content must stay in front");
  assert.ok(fifth.content[1].text.startsWith("\n\n"));
  const appended = fifth.content[1].text;
  assert.match(appended, /\[ORCH_HINT\]/);
  assert.match(appended, /5 real work tool calls/);
  assert.match(appended, /rule 13/i);
  assert.match(appended, /orch_sync_tasks/);
  assert.match(appended, /plan/i);
  assert.equal(appended.trim().split("\n").length, 1, "hint should be one English line");
  const stateAfter = h.lastState();
  assert.equal(stateAfter.planReminderShown, true, "appendEntry should record that the reminder fired");

  const sixth = await h.work("bash");
  assert.doesNotMatch(resultText(sixth), REMINDER_PATTERN, "only one reminder per session");
});

test("plan reminder fires at most once per session even after a new user turn and restore", async () => {
  const h = createHarness();
  await h.startUser();
  for (let i = 0; i < 5; i++) await h.work("bash");
  for (let i = 0; i < 3; i++) {
    assert.doesNotMatch(resultText(await h.work("bash")), REMINDER_PATTERN);
  }

  await h.startUser("next turn");
  for (let i = 0; i < 8; i++) {
    assert.doesNotMatch(resultText(await h.work("bash")), REMINDER_PATTERN, `turn 2 call ${i + 1} must not remind again`);
  }
  assert.ok(h.entries.some((e) => e.customType === "orch_task_state" && e.data.planReminderShown === true));

  const restored = createHarness({ branch: h.entries });
  await restored.emit("session_start", {}, restored.ctx);
  await restored.startUser("after restore");
  for (let i = 0; i < 7; i++) {
    assert.doesNotMatch(resultText(await restored.work("bash")), REMINDER_PATTERN, `restored call ${i + 1} must not remind again`);
  }
});

test("work call counter resets on a new user turn", async () => {
  const h = createHarness();
  await h.startUser("first");
  for (let i = 0; i < 4; i++) {
    assert.doesNotMatch(resultText(await h.work("read")), REMINDER_PATTERN);
  }
  await h.startUser("second");
  for (let i = 0; i < 4; i++) {
    assert.doesNotMatch(resultText(await h.work("read")), REMINDER_PATTERN, `new turn call ${i + 1} should not inherit old count`);
  }
  const fifth = await h.work("read");
  assert.match(resultText(fifth), REMINDER_PATTERN, "5th work call of the new turn should remind");
});

test("plan reminder does not appear while a task checklist exists", async () => {
  const h = createHarness();
  await h.startUser();
  await h.sync([{ id: "t1", title: "Listed work", status: "in_progress" }]);
  for (let i = 0; i < 8; i++) {
    assert.doesNotMatch(resultText(await h.work("bash")), REMINDER_PATTERN, `call ${i + 1} with a non-empty board should not remind`);
  }
  assert.equal(h.lastState().planReminderShown, false);

  // Once the model clears the board after 5+ work calls, the next real work result may remind once.
  await h.sync([]);
  const next = await h.work("bash");
  assert.match(resultText(next), REMINDER_PATTERN);
  assert.equal(h.lastState().planReminderShown, true);
});

test("non-work tools alone never trigger the plan reminder", async () => {
  const h = createHarness();
  await h.startUser();
  for (const excluded of ["emit_progress", "orch_sync_tasks", "ask_user"]) {
    for (let i = 0; i < 4; i++) {
      assert.doesNotMatch(resultText(await h.work(excluded)), REMINDER_PATTERN);
    }
  }
  assert.equal(h.lastState().planReminderShown, false);
  // The first real work call is still only the 1st, so no reminder yet.
  assert.doesNotMatch(resultText(await h.work("read")), REMINDER_PATTERN);
  for (let i = 0; i < 3; i++) {
    assert.doesNotMatch(resultText(await h.work("read")), REMINDER_PATTERN);
  }
  assert.match(resultText(await h.work("read")), REMINDER_PATTERN);
});

test("existing fine-grained hint still works alongside the plan reminder", async () => {
  const h = createHarness();
  await h.startUser();
  let result;
  for (let i = 0; i < 5; i++) result = await h.work("read");
  assert.doesNotMatch(resultText(result), /6 consecutive fine-grained read\/edit calls/, "fine-grained hint still waits for the 6th read/edit");
  assert.match(resultText(result), REMINDER_PATTERN, "plan reminder fires on the 5th work call");
  result = await h.work("read");
  assert.match(resultText(result), /6 consecutive fine-grained read\/edit calls/, "existing fine-grained hint still fires on the 6th read/edit");
  assert.doesNotMatch(resultText(result), REMINDER_PATTERN, "plan reminder stays one-shot");
});

test("non-completed settle outcome still stands down unchanged", async () => {
  const h = createHarness();
  await h.sync([{ id: "t", title: "Open", status: "pending" }]);
  assert.equal(await h.settle({ outcome: "aborted" }), undefined);
  assert.equal(await h.settle({ outcome: "error" }), undefined);
});

test("主控补测：运行中的后台任务不会被同窗口里无关的 failed 字样清掉（复测回归）", async () => {
  const h = createHarness();
  await h.startUser();
  await h.sync([{ id: "run", title: "run sync", status: "in_progress" }]);
  // Real branch shape: the orch_sync_tasks result carries counts {"failed":0}; the bg_run result carries the id.
  h.entries.push({ type: "message", message: { role: "toolResult", toolName: "orch_sync_tasks", content: [{ type: "text", text: "Synced 1 tasks (1 open)." }], details: { counts: { open: 1, done: 0, failed: 0, needs_confirm: 0 } } } });
  const bgDetails = { task: { id: "bb2e9512b", name: "Sync", status: "running" } };
  h.entries.push({ type: "message", message: { role: "toolResult", toolName: "bg_run", content: [{ type: "text", text: "Started background task Sync (bb2e9512b)\nStatus: running" }], details: bgDetails } });
  await h.toolResult("bg_run", { details: bgDetails });
  assert.deepEqual(h.lastState().activeBgTaskIds, ["bb2e9512b"]);
  h.entries.push({ type: "message", message: { role: "assistant", content: [{ type: "thinking", thinking: "bb2e9512b could be killed if it fails" }] } });
  assert.equal(await h.settle(), undefined, "settling allowed while the task runs");
  assert.deepEqual(h.lastState().activeBgTaskIds, ["bb2e9512b"]);

  // A bg_status that still says running does not clear it either.
  h.entries.push({ type: "message", message: { role: "toolResult", toolName: "bg_status", content: [{ type: "text", text: "▶ bb2e9512b running 2s" }] } });
  assert.equal(await h.settle(), undefined);

  // The real completion notification clears it, and then open tasks block again.
  h.entries.push({ type: "custom_message", customType: "background-task-notification", content: "<background-task-notification>bb2e9512b failed exit code 1</background-task-notification>" });
  assertGateContinues(await h.settle(), /Open tasks remain/);
});

test("assumptions schema and results: reported in details/text, kept when omitted, cleared by empty array", async () => {
  const h = createHarness();
  const def = h.tools.get("orch_sync_tasks");
  const assumptions = def.parameters.properties.assumptions;
  assert.equal(assumptions.optional, true);
  assert.equal(assumptions.kind, "array");
  assert.equal(assumptions.items.kind, "string");
  assert.match(assumptions.description, /result-changing choices/i);
  assert.match(assumptions.description, /one sentence each/i);
  assert.match(assumptions.description, /empty array/i);
  assert.match(def.description, /assumptions/i);
  assert.match(def.promptSnippet, /assumptions/i);

  const tasks = [
    { id: "a", title: "A", status: "pending" },
    { id: "b", title: "B", status: "in_progress" },
    { id: "c", title: "C", status: "pending" },
  ];
  const first = await h.sync(tasks, {
    assumptions: ["N/A price rows excluded from totals", "Missing store treated as all stores"],
  });
  assert.deepEqual(first.details.assumptions, [
    "N/A price rows excluded from totals",
    "Missing store treated as all stores",
  ]);
  assert.equal(resultText(first), "Synced 3 tasks (3 open). (2 assumptions)");
  assert.equal(resultText(first).split("\n").length, 1);
  assert.deepEqual(h.lastState().assumptions, first.details.assumptions);

  const omitted = await h.sync(tasks);
  assert.deepEqual(omitted.details.assumptions, first.details.assumptions);
  assert.equal(resultText(omitted), "Synced 3 tasks (3 open). (2 assumptions)");
  assert.equal(omitted.content.length, 1);

  const cleared = await h.sync(tasks, { assumptions: [] });
  assert.deepEqual(cleared.details.assumptions, []);
  assert.equal(resultText(cleared), "Synced 3 tasks (3 open).");
  assert.doesNotMatch(resultText(cleared), /assumptions/);

  const afterClear = await h.sync(tasks);
  assert.deepEqual(afterClear.details.assumptions, []);
  assert.deepEqual(h.lastState().assumptions, []);
});

test("completion reminder is attached once when a 3+ task board first reaches all terminal states", async () => {
  const h = createHarness();
  await h.startUser();
  const start = await h.sync([
    { id: "a", title: "A", status: "pending" },
    { id: "b", title: "B", status: "in_progress" },
    { id: "c", title: "C", status: "pending" },
  ]);
  assert.doesNotMatch(resultText(start), /\[ORCH_HINT\]/);
  assert.equal(h.lastState().completionReminderShown, false);

  const finished = await h.sync([
    { id: "a", title: "A", status: "done" },
    { id: "b", title: "B", status: "failed", note: "boom" },
    { id: "c", title: "C", status: "needs_confirm", note: "check this" },
  ]);
  assert.equal(finished.content.length, 2);
  assert.equal(finished.content[0].text, "Synced 3 tasks (0 open, 1 done, 1 failed, 1 needs_confirm).");
  assert.ok(finished.content[1].text.startsWith("\n\n[ORCH_HINT]"));
  const hint = finished.content[1].text.trim();
  assert.equal(hint.split("\n").length, 1, "reminder should be one English sentence");
  assert.match(hint, /task board is fully complete/i);
  assert.match(hint, /changes the result/i);
  assert.match(hint, /not list steps/i);
  assert.match(hint, /assumptions/);
  assert.match(hint, /empty array/i);
  assert.match(hint, /orch_sync_tasks/);
  assert.equal(resultText(finished).split("\n")[0], "Synced 3 tasks (0 open, 1 done, 1 failed, 1 needs_confirm).");
  assert.equal(h.lastState().completionReminderShown, true);

  const again = await h.sync([
    { id: "a", title: "A", status: "done" },
    { id: "b", title: "B", status: "failed", note: "boom" },
    { id: "c", title: "C", status: "needs_confirm", note: "check this" },
  ]);
  assert.equal(again.content.length, 1);
  assert.doesNotMatch(resultText(again), /\[ORCH_HINT\]/);

  // Non-open terminal states (blocked/needs_followup/unknown) also count as terminal.
  const mixed = createHarness();
  const mixedResult = await mixed.sync([
    { id: "a", title: "A", status: "done" },
    { id: "b", title: "B", status: "blocked", note: "waiting" },
    { id: "c", title: "C", status: "needs_followup", note: "polish" },
  ]);
  assert.match(resultText(mixedResult), /\[ORCH_HINT\]/);
  assert.equal(mixed.lastState().completionReminderShown, true);
});

test("completion reminder does not fire for a 2-task board", async () => {
  const h = createHarness();
  const result = await h.sync([
    { id: "a", title: "A", status: "done" },
    { id: "b", title: "B", status: "done" },
  ]);
  assert.equal(result.content.length, 1);
  assert.doesNotMatch(resultText(result), /\[ORCH_HINT\]/);
  assert.equal(h.lastState().completionReminderShown, false);
});

test("completion reminder does not fire once assumptions was passed, including an empty array", async () => {
  const open = [
    { id: "a", title: "A", status: "pending" },
    { id: "b", title: "B", status: "pending" },
    { id: "c", title: "C", status: "pending" },
  ];
  const done = open.map((task) => ({ ...task, status: "done" }));

  const h = createHarness();
  await h.sync(open, { assumptions: [] });
  const result = await h.sync(done);
  assert.equal(result.content.length, 1);
  assert.doesNotMatch(resultText(result), /\[ORCH_HINT\]/);
  assert.equal(h.lastState().completionReminderShown, false);

  const sameCall = createHarness();
  const sameResult = await sameCall.sync(done, { assumptions: [] });
  assert.doesNotMatch(resultText(sameResult), /\[ORCH_HINT\]/);
  assert.equal(sameCall.lastState().completionReminderShown, false);
});

test("gate clears xh_bg_wake listed terminal tasks but keeps unlisted running tasks", async () => {
  const h = createHarness();
  await h.startUser();
  for (const id of ["wake-done", "still-running"]) {
    const details = { task: { id, name: id, status: "running" } };
    h.entries.push({
      type: "message",
      message: {
        role: "toolResult",
        toolName: "bg_run",
        content: [{ type: "text", text: `Started background task ${id}` }],
        details,
      },
    });
    await h.toolResult("bg_run", { details });
  }
  assert.deepEqual(h.lastState().activeBgTaskIds, ["wake-done", "still-running"]);

  h.entries.push({
    type: "custom_message",
    customType: "xh_bg_wake",
    display: true,
    content: "[XH_BG_WAKE] 1 background tasks finished: wake-done (completed). See the notifications above.",
    details: {
      tasks: [{ id: "wake-done", name: "wake-done", status: "completed" }],
      coalescedMs: 0,
    },
  });
  assert.equal(await h.settle(), undefined, "settling stays allowed while the unlisted task runs");
  assert.deepEqual(h.lastState().activeBgTaskIds, ["still-running"]);
});

test("gate clears all three tasks when they finish together via 3 notifications plus one xh_bg_wake", async () => {
  const h = createHarness();
  await h.startUser();
  const finished = [
    { id: "build-a1", status: "completed" },
    { id: "test-b2", status: "failed" },
    { id: "lint-c3", status: "killed" },
  ];
  for (const task of finished) {
    const details = { task: { id: task.id, name: task.id, status: "running" } };
    h.entries.push({
      type: "message",
      message: {
        role: "toolResult",
        toolName: "bg_run",
        content: [{ type: "text", text: `Started background task ${task.id}` }],
        details,
      },
    });
    await h.toolResult("bg_run", { details });
  }
  await h.sync([{ id: "follow", title: "Remaining open task", status: "pending" }]);
  assert.deepEqual(h.lastState().activeBgTaskIds, ["build-a1", "test-b2", "lint-c3"]);

  for (const task of finished) {
    h.entries.push({
      type: "custom_message",
      customType: "background-task-notification",
      content: `<background-task-notification>${task.id} ${task.status}</background-task-notification>`,
      details: { task: { ...task, name: task.id } },
    });
  }
  h.entries.push({
    type: "custom_message",
    customType: "xh_bg_wake",
    display: true,
    content: "[XH_BG_WAKE] 3 background tasks finished: build-a1 (completed), test-b2 (failed), lint-c3 (killed). See the notifications above.",
    details: {
      tasks: finished.map((task) => ({ id: task.id, name: task.id, status: task.status })),
      coalescedMs: 5000,
    },
  });
  assertGateContinues(await h.settle(), /Open tasks remain \(1\): follow\[pending\]/);
  assert.deepEqual(h.lastState().activeBgTaskIds, []);
});

test("session restore keeps assumptions, including read-back from the latest orch_sync_tasks result", async () => {
  const h = createHarness();
  await h.sync([{ id: "a", title: "A", status: "pending" }], { assumptions: ["first kept"] });
  const restored = createHarness({ branch: h.entries });
  await restored.emit("session_start", {}, restored.ctx);
  const result = await restored.sync([{ id: "a", title: "A", status: "pending" }]);
  assert.deepEqual(result.details.assumptions, ["first kept"]);
  assert.match(resultText(result), /\(1 assumptions\)/);

  const legacy = createHarness({
    branch: [
      oldStateEntry([{ id: "a", title: "A", status: "pending" }], { assumptionsPassed: true }),
      {
        type: "message",
        message: {
          role: "toolResult",
          toolName: "orch_sync_tasks",
          content: [{ type: "text", text: "Synced 1 tasks (1 open). (1 assumptions)" }],
          details: { assumptions: ["older result"] },
        },
      },
      {
        type: "message",
        message: {
          role: "toolResult",
          toolName: "orch_sync_tasks",
          content: [{ type: "text", text: "Synced 1 tasks (1 open). (1 assumptions)" }],
          details: { assumptions: ["latest result"] },
        },
      },
    ],
  });
  await legacy.emit("session_start", {}, legacy.ctx);
  const legacyResult = await legacy.sync([{ id: "a", title: "A", status: "pending" }]);
  assert.deepEqual(legacyResult.details.assumptions, ["latest result"]);
  assert.match(resultText(legacyResult), /\(1 assumptions\)/);
});

test("session restore keeps the one-shot completion reminder state", async () => {
  const h = createHarness();
  await h.sync([
    { id: "a", title: "A", status: "pending" },
    { id: "b", title: "B", status: "pending" },
    { id: "c", title: "C", status: "pending" },
  ]);
  const doneTasks = ["a", "b", "c"].map((id) => ({ id, title: id.toUpperCase(), status: "done" }));
  const first = await h.sync(doneTasks);
  assert.match(resultText(first), /\[ORCH_HINT\]/);

  const restored = createHarness({ branch: h.entries });
  await restored.emit("session_start", {}, restored.ctx);
  assert.equal(restored.lastState().completionReminderShown, true);
  await restored.startUser("after restore");
  const again = await restored.sync(doneTasks);
  assert.equal(again.content.length, 1);
  assert.doesNotMatch(resultText(again), /\[ORCH_HINT\]/);
});

test("a restored state never changes the stored history entry", async () => {
  const stored = { type: "custom", customType: "orch_task_state", data: { tasks: [], activeBgTaskIds: ["old"], assumptions: [] } };
  const h = createHarness({ branch: [stored] });
  await h.emit("session_start", {}, h.ctx);
  await h.work("bg_run", { details: { task: { id: "new" } } });
  assert.deepEqual(h.lastState().activeBgTaskIds, ["old", "new"]);
  assert.deepEqual(stored.data.activeBgTaskIds, ["old"]);
});

test("a change may carry only id and status; a new task without a title shows its id", async () => {
  const h = createHarness();
  await h.sync([{ id: "a", title: "写文件", status: "in_progress" }]);
  await h.sync([{ id: "a", status: "done" }, { id: "b", status: "pending" }]);
  assert.deepEqual(h.lastState().tasks, [
    { id: "a", title: "写文件", status: "done" },
    { id: "b", title: "b", status: "pending" },
  ]);
});
