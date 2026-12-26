// starter-slice1/extensions/pi-orchestrator/testKit.mjs
// Shared by the tests of this extension: a fake Pi with one session, whose background jobs and subagents can be set.
// Every harness gets its own agent folder; the user's is never touched.

import { after, test } from "node:test";
import { EventEmitter } from "node:events";
import * as fs from "node:fs";
import { registerHooks } from "node:module";
import * as os from "node:os";
import * as path from "node:path";

// Pi brings typebox along at run time; it is not installed here.
const typeboxSource = "export const Type = new Proxy({}, { get: (_t, kind) => (...args) => ({ kind, args }) });";
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "typebox") return { shortCircuit: true, url: "data:text/javascript," + encodeURIComponent(typeboxSource) };
    return nextResolve(specifier, context);
  },
});
const { default: piOrchestrator } = await import("./index.ts");

const roots = [];
after(() => {
  for (const root of roots) fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
});

export function newRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "xh-orch-"));
  roots.push(root);
  return root;
}

let writes = 0;
/** Every write gets a new modification time: that is what the extension looks at before it reads again. */
export function writeValues(root, values) {
  const file = path.join(root, "xh-config", "pi-orchestrator.json");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ values }));
  const when = new Date(Date.now() + ++writes * 5000);
  fs.utimesSync(file, when, when);
}
export const readSchema = (root) => JSON.parse(fs.readFileSync(path.join(root, "xh-config", "pi-orchestrator.schema.json"), "utf8"));

const FLASH = { provider: "p", id: "flash", contextWindow: 200_000 };
export const STRONG = { provider: "p", id: "strong", contextWindow: 200_000 };

/** jobs and agents: what the background task and subagent extensions report right now. jobs null: no answer. */
export function createHarness({ jobs = [], agents = [], branch = [], values = {}, models = [FLASH, STRONG], tokens = 0, env = {}, mode, signal } = {}) {
  const root = newRoot();
  writeValues(root, values);
  const handlers = new Map();
  const tools = new Map();
  const entries = [...branch, ...(mode ? [{ type: "custom", customType: "xh_permission_mode", data: { mode } }] : [])];
  const bus = new EventEmitter();
  const h = { root, commands: [], updates: [], jobs, agents, entries, notices: [], tokens, exec: () => ({ code: 0 }), switches: [], thinking: "high", locked: false, model: FLASH, says: "接着做" };
  bus.on("pi-background-tasks:request:v1", (request) => {
    if (h.jobs) bus.emit("pi-background-tasks:response:v1", { request_id: request.request_id, ok: true, result: { tasks: h.jobs } });
  });
  bus.on("subagents:rpc:v1:request", (request) => bus.emit(`subagents:rpc:v1:reply:${request.requestId}`, { success: true, data: { asyncSnapshot: { runs: h.agents } } }));
  const pi = {
    on: (event, handler) => handlers.set(event, [...(handlers.get(event) ?? []), handler]),
    registerTool: (def) => tools.set(def.name, def),
    appendEntry: (customType, data) => entries.push({ type: "custom", customType, data: structuredClone(data) }),
    events: { emit: (channel, data) => bus.emit(channel, data), on: (channel, handler) => { bus.on(channel, handler); return () => bus.off(channel, handler); } },
    setModel: async (model) => { if (h.locked) return false; h.model = model; h.switches.push(model.id); return true; },
    getThinkingLevel: () => h.thinking,
    setThinkingLevel: (level) => { h.thinking = level; },
  };
  piOrchestrator(pi, { piAgentRoot: root, env, runCommand: async (_command, args, options) => { h.timeout = options.timeout; h.commands.push(args.at(-1)); return h.exec(args.at(-1), options); } });
  const ctx = {
    cwd: root, signal,
    get model() { return h.model; },
    modelRegistry: { getAvailable: () => models, find: (provider, id) => models.find((model) => model.provider === provider && model.id === id) },
    getContextUsage: () => ({ tokens: h.tokens, contextWindow: h.model.contextWindow }),
    sessionManager: { getBranch: () => entries, getEntries: () => entries, getSessionId: () => "s1" },
    ui: { notify: (message) => h.notices.push(message) },
  };
  const emit = async (event, payload = {}) => {
    let result;
    for (const handler of handlers.get(event) ?? []) result = (await handler(payload, ctx)) ?? result;
    return result;
  };
  let seq = 0;
  return Object.assign(h, {
    emit, bus,
    start: () => emit("session_start"),
    user: () => emit("before_agent_start", { messageType: "user", message: { content: "go" } }),
    syncResult: (tasks, { id = "c", signal, assumptions } = {}) => tools.get("orch_sync_tasks").execute(id, { tasks, assumptions }, signal, (update) => h.updates.push(update.details), ctx),
    sync: async (tasks, options) => (await h.syncResult(tasks, options)).content.map((block) => block.text).join(""),
    /** The model says h.says and makes these calls; returns the hints added to the results. */
    reply: async (...calls) => {
      await emit("message_end", { message: { role: "assistant", stopReason: "toolUse", content: [{ type: "text", text: h.says }, ...calls.map(([name, input]) => ({ type: "toolCall", name, arguments: input }))] } });
      const ids = [];
      let blocked = "";
      for (const [name, input = {}] of calls) {
        const id = `c${(seq += 1)}`;
        ids.push(id);
        blocked += (await emit("tool_call", { toolName: name, toolCallId: id, input: { ...input, n: name === "edit" || name === "write" ? undefined : seq } }))?.reason ?? "";
      }
      if (blocked !== "") return blocked;
      let hints = "";
      for (const [index, [name, input = {}, details]] of calls.entries()) {
        const result = await emit("tool_result", { toolName: name, toolCallId: ids[index], input, isError: false, content: [], details });
        hints += result?.content?.at(-1).text ?? "";
        h.shown = result?.details;
        await emit("tool_execution_end", { toolCallId: ids[index] });
      }
      return hints;
    },
    /** The run ends by itself, before the gate. */
    end: () => emit("agent_end", { messages: [{ role: "assistant", stopReason: "stop" }] }),
    gateMessage: async () => (await emit("agent_before_settle", { outcome: "completed", entries: [] }))?.entries.at(-1),
    gate: async () => (await h.gateMessage())?.content,
    settled: () => emit("agent_settled"),
    task: (id) => h.state().tasks.find((task) => task.id === id),
    state: () => entries.findLast((entry) => entry.customType === "orch_task_state")?.data,
    active: () => h.state()?.activeBgTaskIds ?? [],
    /** Written into the session without passing the extension. */
    assistant: (text) => entries.push({ type: "message", message: { role: "assistant", content: [{ type: "text", text }] } }),
    result: (toolName, extra = {}) => entries.push({ type: "message", message: { role: "toolResult", toolName, isError: false, content: [], ...extra } }),
    custom: (customType, details, content = "") => entries.push({ type: "custom_message", customType, content, display: true, details }),
  });
}

/** A test that begins with a user message in a fresh session. */
export const scenario = (name, options, run) => test(name, async () => {
  const h = createHarness(options);
  await h.start();
  await h.user();
  await run(h);
});

export const stateEntry = (data) => ({ type: "custom", customType: "orch_task_state", data });
export const open = (id, extra = {}) => ({ id, title: id, status: "pending", ...extra });
export const done = (id, extra = {}) => ({ id, title: id, status: "done", ...extra });
export const job = (id, extra = {}) => ({ id, name: id, command: "node build.mjs", status: "running", startTime: Date.now() + 1000, ...extra });
export const launchJob = (h, id) => h.reply(["bg_run", {}, { task: { id } }]);
export const launchAgent = (h, id) => h.reply(["subagent", {}, { asyncId: id }]);
