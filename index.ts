// starter-slice1/extensions/pi-orchestrator/index.ts
// Calibrated for @earendil-works/pi-coding-agent >= 1.10.0 (Win11 x64 + DeepSeek-V4.1-Flash-1214):
// - Uses "typebox" (TypeBox v1 used by Pi 1.10+) instead of "@sinclair/typebox"
// - Strictly append-only prefix preservation: emits one-shot threshold hints on tool_result instead of mutating context tail every turn
// - Resets settleRetries on new user runs (before_agent_start) so circuit breaker never deadlocks future turns
// - Resolves artifactPath & verifyCmd against ctx.cwd using PowerShell on Win11
// - Tracks pi-background-tasks terminal payloads ({ task: { id } }) + notification wakeup cleanup
// - Settle gate stands down when the run ended by asking the user (details.interventionRequired) or by yielding to
//   working pi-web subsessions, so it never talks over an open question or a pending wakeup
// - Batch 7: maxSettleRetries comes from xhConfig.ts (xh-config convention, range 1-20);
//   user values file mtime is checked at turn start (before_agent_start) and turn end (agent_settled).
// - Batch 8: maxSettleRetries defaults to 3 and stops early when the same gate reason repeats twice;
//   repeatCallLimit (default 3, 0 disables, 1 treated as 2) blocks consecutive identical calls with identical results;
//   per-request counters/signatures and repeat tracking are cleared on agent_settled (including aborted).

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createHash } from "node:crypto";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import {
  ORCHESTRATOR_DEFAULTS,
  buildOrchestratorSchema,
  getFileMtimeMs,
  orchestratorConfigPaths,
  resolveOrchestratorConfig,
  writeOrchestratorSchemaAtomic,
  type OrchestratorConfig,
  type OrchestratorConfigPaths,
} from "./xhConfig.ts";

interface TaskItem {
  id: string;
  title: string;
  status: TaskStatus | (string & {});
  verifyCmd?: string;
  artifactPath?: string;
  note?: string;
}

type TaskStatus =
  | "pending"
  | "in_progress"
  | "done"
  | "blocked"
  | "failed"
  | "needs_confirm"
  | "needs_followup";

const TASK_STATUSES: readonly TaskStatus[] = [
  "pending",
  "in_progress",
  "done",
  "blocked",
  "failed",
  "needs_confirm",
  "needs_followup",
];
const KNOWN_TASK_STATUSES: ReadonlySet<string> = new Set(TASK_STATUSES);
const OPEN_TASK_STATUSES: ReadonlySet<string> = new Set(["pending", "in_progress"]);

// Stored statuses from older or newer builds are never rewritten: unknown values behave as blocked.
function effectiveTaskStatus(status: unknown): TaskStatus {
  return typeof status === "string" && KNOWN_TASK_STATUSES.has(status) ? (status as TaskStatus) : "blocked";
}

interface OrchestratorState {
  tasks: TaskItem[];
  tasksVerified: boolean;
  settleRetries: number;
  lastSettleSignature: string | null;
  consecutiveFineGrainedOps: number;
  activeBgTaskIds: string[];
  isolationWarnedAtTokens: number;
  workToolCallsInRun: number;
  planReminderShown: boolean;
  assumptions: string[];
  assumptionsPassed: boolean;
  completionReminderShown: boolean;
}

interface WaitDetails {
  interventionRequired?: unknown;
  subsessions?: Array<{ status?: string }>;
  completions?: unknown[];
}

const SUBAGENT_ISOLATION_TOKENS = 120_000;
const VERIFY_TIMEOUT_MS = 120_000;
const PLAN_REMINDER_WORK_TOOL_CALLS = 5;
const NON_WORK_TOOL_NAMES: ReadonlySet<string> = new Set(["emit_progress", "orch_sync_tasks", "ask_user"]);
const BG_STATUS_WINDOW = 8;
const BG_TERMINAL_STATUSES: ReadonlySet<string> = new Set(["completed", "failed", "killed", "exited", "finished"]);
const COMPLETION_REMINDER =
  "[ORCH_HINT] The task board is fully complete; if you made a choice that changes the result and the user might have decided differently (how bad data was treated, scope, format), list it in the orch_sync_tasks assumptions parameter, in the same language you use with the user; do not list steps you simply carried out as asked or choices the user already made; pass an empty array if there are none.";

function isWorkToolName(toolName: unknown): boolean {
  return typeof toolName === "string" && !NON_WORK_TOOL_NAMES.has(toolName);
}

const REPEAT_CALL_EXEMPT_TOOLS: ReadonlySet<string> = new Set([
  "ask_user",
  "orch_sync_tasks",
  "emit_progress",
  "xh_bg_expect_quiet",
]);
const REPEAT_CALL_BLOCK_REASON =
  "Blocked: the same call with identical arguments already ran twice with identical results. Try a different approach or ask the user with ask_user.";
const SETTLE_NOTICE_MAX_CHARS = 200;

interface RepeatCallProgress {
  lastHash: string | null;
  sameHashCount: number;
}

interface PendingRepeatCall {
  key: string;
  toolName: string;
}

function normalizeRepeatArguments(value: unknown): unknown {
  if (typeof value === "string") return value.trim();
  if (Array.isArray(value)) return value.map((item) => normalizeRepeatArguments(item));
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const normalized: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      const entry = record[key];
      if (entry === undefined) continue;
      normalized[key] = normalizeRepeatArguments(entry);
    }
    return normalized;
  }
  return value;
}

function repeatCallKey(toolName: string, input: unknown): string {
  let canonical = "";
  try {
    const serialized = JSON.stringify(normalizeRepeatArguments(input ?? {}));
    canonical = typeof serialized === "string" ? serialized : "";
  } catch {
    canonical = "";
  }
  return toolName + "\u0000" + canonical;
}

function hashToolResultText(content: unknown): string {
  let text = "";
  if (typeof content === "string") {
    text = content;
  } else if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const block of content) {
      if (
        block !== null &&
        typeof block === "object" &&
        (block as { type?: unknown }).type === "text" &&
        typeof (block as { text?: unknown }).text === "string"
      ) {
        parts.push((block as { text: string }).text);
      }
    }
    text = parts.join("\n");
  }
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function buildSettleSignature(
  openTasks: TaskItem[],
  failedVerifications: string[],
  hasRawDsml: boolean,
): string {
  const open = openTasks
    .map((task) => `${task.id}:${task.status}`)
    .sort()
    .join(",");
  const verify = [...failedVerifications].sort().join("\n");
  return JSON.stringify({ open, verify, dsml: hasRawDsml });
}

const TASK_STATUS_ZH: Record<string, string> = {
  pending: "未开始",
  in_progress: "进行中",
  done: "已完成",
  blocked: "受阻",
  failed: "失败",
  needs_confirm: "待确认",
  needs_followup: "待跟进",
};

function formatSettleStuckReason(
  openTasks: TaskItem[],
  failedVerifications: string[],
  hasRawDsml: boolean,
): string {
  const parts: string[] = [];
  if (openTasks.length > 0) {
    parts.push(`未完成任务 ${openTasks.length} 个：${openTasks.map((task) => `${task.title.trim() !== "" ? task.title.trim() : task.id}（${TASK_STATUS_ZH[task.status] ?? task.status}）`).join("、")}`);
  }
  if (failedVerifications.length > 0) {
    parts.push(`校验失败 ${failedVerifications.length} 项`);
  }
  if (hasRawDsml) {
    parts.push("回复中混入了工具调用标记");
  }
  return parts.join("；");
}

function formatSettleNotice(prefix: string, reason: string): string {
  const full = prefix + reason;
  if (full.length <= SETTLE_NOTICE_MAX_CHARS) return full;
  const budget = SETTLE_NOTICE_MAX_CHARS - prefix.length - 1;
  if (budget <= 0) return full.slice(0, SETTLE_NOTICE_MAX_CHARS);
  return prefix + reason.slice(0, budget) + "…";
}

export interface OrchestratorDeps {
  /** Root that holds xh-config/. Defaults to ~/.pi/agent (tests always inject a temp root). */
  piAgentRoot?: string;
  env?: Record<string, string | undefined>;
  now?: () => number;
  debugLog?: (message: string) => void;
}

function defaultOrchestratorConfig(): OrchestratorConfig {
  return {
    values: { ...ORCHESTRATOR_DEFAULTS },
    effective: {
      maxSettleRetries: { value: ORCHESTRATOR_DEFAULTS.maxSettleRetries, source: "default" },
      repeatCallLimit: { value: ORCHESTRATOR_DEFAULTS.repeatCallLimit, source: "default" },
    },
    userValues: {},
    mtimeMs: null,
  };
}

export default function piOrchestrator(pi: ExtensionAPI, deps: OrchestratorDeps = {}) {
  const isNodeTestRunner = typeof process.env.NODE_TEST_CONTEXT === "string" && process.env.NODE_TEST_CONTEXT !== "";
  const configRoot = deps.piAgentRoot ?? (isNodeTestRunner ? null : path.join(os.homedir(), ".pi", "agent"));
  const now = deps.now ?? (() => Date.now());
  const env = deps.env ?? process.env;
  const debugLog = deps.debugLog ?? ((message: string) => { try { console.debug(message); } catch {} });
  function log(message: string): void {
    try {
      debugLog(message);
    } catch {
      // Logging must never escape into Pi's event bus.
    }
  }
  const configPaths: OrchestratorConfigPaths | null = configRoot === null ? null : orchestratorConfigPaths(configRoot);
  let config: OrchestratorConfig = defaultOrchestratorConfig();
  let lastConfigMtime: number | null = null;

  function loadConfig(): void {
    if (configPaths === null || configRoot === null) {
      config = defaultOrchestratorConfig();
      lastConfigMtime = null;
      return;
    }
    config = resolveOrchestratorConfig({ piAgentRoot: configRoot, env, log });
    lastConfigMtime = config.mtimeMs;
    try {
      writeOrchestratorSchemaAtomic(configPaths.schemaPath, buildOrchestratorSchema(config, now()), log);
    } catch (err) {
      log("[pi-orchestrator] failed to write schema: " + (err instanceof Error ? err.message : String(err)));
    }
  }

  /** Turn start / turn end: re-read only when the user values file mtime changed. */
  function refreshConfig(force = false): void {
    if (configPaths === null) return;
    const mtime = getFileMtimeMs(configPaths.valuesPath);
    if (!force && mtime === lastConfigMtime) return;
    loadConfig();
  }

  // Load at extension load time (writes the schema under <piAgentRoot>/xh-config/).
  loadConfig();

  let state: OrchestratorState = {
    tasks: [],
    tasksVerified: false,
    settleRetries: 0,
    lastSettleSignature: null,
    consecutiveFineGrainedOps: 0,
    activeBgTaskIds: [],
    isolationWarnedAtTokens: 0,
    workToolCallsInRun: 0,
    planReminderShown: false,
    assumptions: [],
    assumptionsPassed: false,
    completionReminderShown: false,
  };

  let repeatProgress = new Map<string, RepeatCallProgress>();
  let pendingRepeatById = new Map<string, PendingRepeatCall>();
  let pendingRepeatNoId: PendingRepeatCall[] = [];

  function resetRepeatTracking(): boolean {
    const hadTracking =
      repeatProgress.size > 0 || pendingRepeatById.size > 0 || pendingRepeatNoId.length > 0;
    repeatProgress = new Map();
    pendingRepeatById = new Map();
    pendingRepeatNoId = [];
    return hadTracking;
  }

  function persistState() {
    pi.appendEntry("orch_task_state", {
      ...state,
      tasks: [...state.tasks],
      activeBgTaskIds: [...state.activeBgTaskIds],
      assumptions: [...state.assumptions],
    });
  }

  function restoreState(ctx: ExtensionContext) {
    resetRepeatTracking();
    state = {
      tasks: [],
      tasksVerified: false,
      settleRetries: 0,
      lastSettleSignature: null,
      consecutiveFineGrainedOps: 0,
      activeBgTaskIds: [],
      isolationWarnedAtTokens: 0,
      workToolCallsInRun: 0,
      planReminderShown: false,
      assumptions: [],
      assumptionsPassed: false,
      completionReminderShown: false,
    };
    for (const entry of ctx.sessionManager.getBranch()) {
      if (entry.type === "custom" && entry.customType === "orch_task_state" && entry.data) {
        const data = entry.data as Partial<OrchestratorState>;
        state = {
          ...state,
          ...data,
          tasks: Array.isArray(data.tasks) ? data.tasks : state.tasks,
          tasksVerified: typeof data.tasksVerified === "boolean" ? data.tasksVerified : state.tasksVerified,
          lastSettleSignature:
            typeof data.lastSettleSignature === "string" ? data.lastSettleSignature : null,
          activeBgTaskIds: Array.isArray(data.activeBgTaskIds) ? data.activeBgTaskIds : state.activeBgTaskIds,
          workToolCallsInRun:
            typeof data.workToolCallsInRun === "number" ? data.workToolCallsInRun : state.workToolCallsInRun,
          planReminderShown:
            typeof data.planReminderShown === "boolean" ? data.planReminderShown : state.planReminderShown,
          assumptions: Array.isArray(data.assumptions)
            ? data.assumptions.filter((item): item is string => typeof item === "string")
            : state.assumptions,
          assumptionsPassed:
            typeof data.assumptionsPassed === "boolean" ? data.assumptionsPassed : state.assumptionsPassed,
          completionReminderShown:
            typeof data.completionReminderShown === "boolean"
              ? data.completionReminderShown
              : state.completionReminderShown,
        };
      }
      const message = (entry as any)?.type === "message" ? (entry as any).message : undefined;
      if (message?.role === "toolResult" && message?.toolName === "orch_sync_tasks") {
        const details = message.details;
        if (details && Array.isArray(details.assumptions)) {
          state.assumptions = details.assumptions.filter((item: unknown): item is string => typeof item === "string");
        }
      }
    }
  }

  function clearBgTask(taskId: string) {
    if (!taskId) return;
    const before = state.activeBgTaskIds.length;
    state.activeBgTaskIds = state.activeBgTaskIds.filter((id) => id !== taskId);
    if (state.activeBgTaskIds.length !== before) {
      persistState();
    }
  }

  pi.on("session_start", async (_ev, ctx) => {
    refreshConfig(true);
    restoreState(ctx);
  });
  pi.on("session_tree", async (_ev, ctx) => restoreState(ctx));
  pi.on("agent_settled", async () => {
    refreshConfig(false);
    const hadRepeatTracking = resetRepeatTracking();
    const changed =
      hadRepeatTracking ||
      state.settleRetries !== 0 ||
      state.lastSettleSignature !== null ||
      state.consecutiveFineGrainedOps !== 0 ||
      state.workToolCallsInRun !== 0;
    state.settleRetries = 0;
    state.lastSettleSignature = null;
    state.consecutiveFineGrainedOps = 0;
    state.workToolCallsInRun = 0;
    if (changed) persistState();
  });

  // Reset circuit breaker & fine-grained counter on fresh user prompt; also clean up bg task IDs on wakeup messages
  pi.on("before_agent_start", async (event) => {
    refreshConfig(false);
    if (event.messageType === "user") {
      state.settleRetries = 0;
      state.lastSettleSignature = null;
      state.consecutiveFineGrainedOps = 0;
      state.workToolCallsInRun = 0;
      resetRepeatTracking();
      persistState();
      return;
    }
    if (event.messageType === "custom" && state.activeBgTaskIds.length > 0) {
      const customMessage = event.message as {
        customType?: string;
        details?: { tasks?: Array<{ id?: unknown; status?: unknown }> };
      };
      if (customMessage.customType === "xh_bg_wake" && Array.isArray(customMessage.details?.tasks)) {
        for (const task of customMessage.details.tasks) {
          if (typeof task?.id === "string" && isTerminalBgStatus(task?.status)) clearBgTask(task.id);
        }
      }
      const raw =
        typeof event.message.content === "string"
          ? event.message.content
          : JSON.stringify(event.message.content ?? "");
      if (raw.includes("background-task-notification") || /(completed|failed|killed|exited)/i.test(raw)) {
        for (const id of [...state.activeBgTaskIds]) {
          if (raw.includes(id)) clearBgTask(id);
        }
      }
    }
  });

  // Subscribe to pi-background-tasks terminal completion events ({ schema_version, task: { id, ... } })
  pi.events?.on?.("pi-background-tasks:terminal:v1", (payload: unknown) => {
    const p = payload as {
      taskId?: string;
      id?: string;
      task?: { id?: string; taskId?: string };
    } | null;
    const id = String(p?.task?.id ?? p?.task?.taskId ?? p?.taskId ?? p?.id ?? "");
    if (id) clearBgTask(id);
  });

  // 1. Non-blocking parallel progress tool (0ms return, zero reasoning/tool truncation)
  pi.registerTool({
    name: "emit_progress",
    label: "Progress",
    executionMode: "parallel",
    promptSnippet: "Emit non-blocking stage progress IN PARALLEL with real work tools",
    description:
      "Emit a non-blocking stage progress update IN PARALLEL with real work tools. " +
      "Never stop a turn solely to narrate progress; always call this alongside bash/powershell/read/edit.",
    parameters: Type.Object({
      phase: Type.String({ description: "Current phase name" }),
      percent: Type.Number({ minimum: 0, maximum: 100 }),
      summary: Type.String({ maxLength: 160 }),
      next_step: Type.Optional(Type.String({ maxLength: 120 })),
    }),
    async execute(_toolCallId, params, _signal, onUpdate) {
      onUpdate?.({
        content: [{ type: "text", text: `[${params.percent}%] ${params.phase}: ${params.summary}` }],
        details: params,
      });
      pi.appendEntry("orch_progress", { ...params, ts: Date.now() });
      return { content: [{ type: "text", text: "OK" }], details: params };
    },
  });

  // 2. External structured task state machine
  pi.registerTool({
    name: "orch_sync_tasks",
    label: "Sync Tasks",
    executionMode: "parallel",
    promptSnippet:
      "Track structured task checklist: pending/in_progress are open; done is verified with optional verifyCmd/artifactPath; " +
      "blocked cannot proceed, failed did not succeed, needs_confirm awaits the user, needs_followup needs polish; put the reason in note; " +
      "put result-changing choices the user might decide differently in assumptions, one sentence each, not routine steps (empty array confirms none; omit to keep previous).",
    description:
      "Create or update the structured task checklist. Tasks are merged by id: send the tasks you add or change; tasks you leave out keep their current state (close a task that no longer applies with blocked/failed plus a note; an empty array clears the whole list). Statuses: pending (not started), in_progress (being worked on), " +
      "done (completed; optional deterministic verifyCmd run in session cwd and artifactPath), blocked (cannot proceed), " +
      "failed (attempted but did not succeed), needs_confirm (awaiting user confirmation), needs_followup (usable but still needs polish). " +
      "Set note to a short string giving the reason for blocked, failed, needs_confirm, or needs_followup. " +
      "Set assumptions to choices you made on behalf of the user that change the result and that the user might have decided differently (e.g. how bad data was treated), one sentence each in the same language you use with the user; do not list steps you simply carried out as asked or choices the user already made; " +
      "an empty array confirms there are none, and omitting it keeps the previous assumptions.",
    parameters: Type.Object({
      tasks: Type.Array(
        Type.Object({
          id: Type.String(),
          title: Type.String(),
          status: Type.Union([
            Type.Literal("pending"),
            Type.Literal("in_progress"),
            Type.Literal("done"),
            Type.Literal("blocked"),
            Type.Literal("failed"),
            Type.Literal("needs_confirm"),
            Type.Literal("needs_followup"),
          ]),
          verifyCmd: Type.Optional(Type.String()),
          artifactPath: Type.Optional(Type.String()),
          note: Type.Optional(Type.String({ description: "Reason for blocked/failed/needs_confirm/needs_followup" })),
        }),
      ),
      assumptions: Type.Optional(
        Type.Array(Type.String(), {
          description:
            "Result-changing choices you made on behalf of the user that they might have decided differently, one sentence each, written in the same language you use with the user; not routine steps or choices the user already made. Pass an empty array to confirm there are none; omit to keep the previous assumptions.",
        }),
      ),
    }),
    async execute(_id, params) {
      // Merge by id: tasks left out of a call are kept as they were, so an unfinished task can never
      // disappear from the board (and slip past the settle gate) just because the model omitted it.
      // An explicit empty array still clears the whole board.
      const merged = params.tasks.length === 0 ? [] : [...state.tasks];
      for (const incoming of params.tasks) {
        const index = merged.findIndex((task) => task?.id === incoming.id);
        if (index >= 0) merged[index] = { ...merged[index], ...incoming };
        else merged.push(incoming);
      }
      state.tasks = merged;
      state.tasksVerified = false;
      if (params.assumptions !== undefined) {
        state.assumptions = Array.isArray(params.assumptions) ? params.assumptions.map(String) : [];
        state.assumptionsPassed = true;
      }
      const allTerminal =
        state.tasks.length >= 3 &&
        state.tasks.every((task) => !OPEN_TASK_STATUSES.has(effectiveTaskStatus(task?.status)));
      const showCompletionReminder =
        allTerminal && !state.assumptionsPassed && !state.completionReminderShown;
      if (showCompletionReminder) {
        state.completionReminderShown = true;
      }
      persistState();
      const counts: Record<string, number> = {
        open: 0,
        done: 0,
        blocked: 0,
        failed: 0,
        needs_confirm: 0,
        needs_followup: 0,
      };
      for (const task of state.tasks) {
        const status = effectiveTaskStatus(task?.status);
        if (OPEN_TASK_STATUSES.has(status)) counts.open += 1;
        else counts[status] += 1;
      }
      const parts = [`${counts.open} open`];
      for (const label of ["done", "blocked", "failed", "needs_confirm", "needs_followup"]) {
        if (counts[label] > 0) parts.push(`${counts[label]} ${label}`);
      }
      const assumptionsSuffix =
        state.assumptions.length > 0 ? ` (${state.assumptions.length} assumptions)` : "";
      const content: Array<{ type: "text"; text: string }> = [
        { type: "text", text: `Synced ${state.tasks.length} tasks (${parts.join(", ")}).${assumptionsSuffix}` },
      ];
      if (showCompletionReminder) {
        content.push({ type: "text", text: `\n\n${COMPLETION_REMINDER}` });
      }
      return {
        content,
        details: { total: state.tasks.length, open: counts.open, counts, assumptions: [...state.assumptions] },
      };
    },
  });

  // 3. Track fine-grained file op streaks
  pi.on("tool_call", async (event) => {
    const toolName = typeof event.toolName === "string" ? event.toolName : "";
    const repeatLimit = config.values.repeatCallLimit;
    if (toolName !== "" && repeatLimit > 0 && !REPEAT_CALL_EXEMPT_TOOLS.has(toolName)) {
      const key = repeatCallKey(toolName, (event as { input?: unknown }).input ?? {});
      const progress = repeatProgress.get(key);
      if (progress && progress.lastHash !== null && progress.sameHashCount >= repeatLimit - 1) {
        return { block: true, reason: REPEAT_CALL_BLOCK_REASON };
      }
      // Only consecutive identical calls count: any other non-exempt call in between (edit, write,
      // a different command) may have changed the world, so rerunning afterwards is not a loop.
      for (const existingKey of [...repeatProgress.keys()]) {
        if (existingKey !== key) repeatProgress.delete(existingKey);
      }
      const pending: PendingRepeatCall = { key, toolName };
      const rawCallId = (event as { toolCallId?: unknown }).toolCallId;
      const callId = typeof rawCallId === "string" ? rawCallId : "";
      if (callId !== "") pendingRepeatById.set(callId, pending);
      else pendingRepeatNoId.push(pending);
    }
    if (event.toolName === "read" || event.toolName === "edit") {
      state.consecutiveFineGrainedOps += 1;
    } else if (event.toolName !== "emit_progress" && event.toolName !== "orch_sync_tasks") {
      state.consecutiveFineGrainedOps = 0;
    }
    if (isWorkToolName(event.toolName)) {
      state.workToolCallsInRun += 1;
    }
  });

  // 4. Track bg_run launches + append immutable one-shot hints onto tool_result (100% prefix-cache safe)
  pi.on("tool_result", async (event, ctx) => {
    {
      const toolName = typeof event.toolName === "string" ? event.toolName : "";
      const repeatLimit = config.values.repeatCallLimit;
      if (toolName !== "" && !REPEAT_CALL_EXEMPT_TOOLS.has(toolName)) {
        const rawCallId = (event as { toolCallId?: unknown }).toolCallId;
        const callId = typeof rawCallId === "string" ? rawCallId : "";
        let pending: PendingRepeatCall | undefined;
        if (callId !== "") {
          pending = pendingRepeatById.get(callId);
          if (pending) pendingRepeatById.delete(callId);
        }
        if (!pending) {
          const index = pendingRepeatNoId.findIndex((item) => item.toolName === toolName);
          if (index >= 0) pending = pendingRepeatNoId.splice(index, 1)[0];
        }
        if (!pending) {
          for (const [id, item] of pendingRepeatById) {
            if (item.toolName === toolName) {
              pending = item;
              pendingRepeatById.delete(id);
              break;
            }
          }
        }
        if (pending && repeatLimit > 0) {
          const hash = hashToolResultText((event as { content?: unknown }).content);
          const previous = repeatProgress.get(pending.key);
          if (previous && previous.lastHash === hash) {
            previous.sameHashCount += 1;
          } else {
            repeatProgress.set(pending.key, { lastHash: hash, sameHashCount: 1 });
          }
        }
      }
    }
    if (event.toolName === "bg_run" && !event.isError) {
      const details = event.details as { taskId?: string; id?: string; task?: { id?: string } } | undefined;
      const taskId = String(details?.taskId ?? details?.id ?? details?.task?.id ?? "");
      if (taskId && !state.activeBgTaskIds.includes(taskId)) {
        state.activeBgTaskIds.push(taskId);
        persistState();
      }
    }

    const notes: string[] = [];
    if (state.consecutiveFineGrainedOps === 6) {
      notes.push(
        "[ORCH_HINT] 6 consecutive fine-grained read/edit calls detected; prefer batching remaining edits via a single Python/Node script (CodeAct).",
      );
    }
    if (
      !state.planReminderShown &&
      state.workToolCallsInRun >= PLAN_REMINDER_WORK_TOOL_CALLS &&
      state.tasks.length === 0 &&
      isWorkToolName(event.toolName)
    ) {
      state.planReminderShown = true;
      persistState();
      notes.push(
        `[ORCH_HINT] ${state.workToolCallsInRun} real work tool calls in this run but the task board is still empty; per rule 13, call orch_sync_tasks to lay out your plan.`,
      );
    }

    const usedTokens = ctx.getContextUsage()?.tokens ?? 0;
    if (
      usedTokens >= SUBAGENT_ISOLATION_TOKENS &&
      usedTokens - state.isolationWarnedAtTokens >= 30_000
    ) {
      state.isolationWarnedAtTokens = usedTokens;
      persistState();
      notes.push(
        `[ORCH_HINT] Main context at ${usedTokens} tokens (approaching 200K sweet-spot cap); delegate broad search/log inspection to subagent.`,
      );
    }

    if (notes.length === 0) return;

    return {
      content: [...event.content, { type: "text", text: `\n\n${notes.join("\n")}` }],
      ...(event.structuredContent !== undefined ? { structuredContent: event.structuredContent } : {}),
    };
  });

  // 5. Deterministic settle gate + DSML leak guard + 6-retry circuit breaker
  pi.on("agent_before_settle", async (event, ctx) => {
    // Respect explicit user abort (Escape) or runtime error
    if (event.outcome !== "completed") return;

    // The run ended to wait for the user's answer or a subsession notice. Either one starts a new run, where the gate applies again
    if (endedWaitingForWakeup(ctx)) return;

    // Allow settling while background tasks are running; bg_run will trigger a new turn upon completion
    if (state.activeBgTaskIds.length > 0) {
      // Only entries that report background-task status count, and the id and the terminal word must sit in the
      // same entry. Scanning the whole window let unrelated text (e.g. orch_sync_tasks counts {"failed":0}) clear a
      // still-running task and push the model into foreground polling.
      const statusEntries = extractRecentBgStatusEntries(
        ctx,
        Math.max(BG_STATUS_WINDOW, state.activeBgTaskIds.length + 1),
      );
      for (const id of [...state.activeBgTaskIds]) {
        if (statusEntries.some((text) => text.includes(id) && BG_TERMINAL_WORDS.test(text))) {
          clearBgTask(id);
        }
      }
      if (state.activeBgTaskIds.length > 0) return;
    }

    const lastText = extractLastAssistantText(ctx);
    const hasRawDsml = lastText.includes("<｜DSML｜tool_calls") || lastText.includes("<|DSML|tool_calls");
    const openTasks = state.tasks.filter((t) => OPEN_TASK_STATUSES.has(effectiveTaskStatus(t.status)));

    const failedVerifications: string[] = [];
    if (openTasks.length === 0 && state.tasks.length > 0 && !state.tasksVerified) {
      for (const t of state.tasks) {
        if (effectiveTaskStatus(t.status) !== "done") continue;

        if (t.artifactPath) {
          const resolvedArtifact = path.resolve(ctx.cwd, t.artifactPath);
          if (!fs.existsSync(resolvedArtifact) || fs.statSync(resolvedArtifact).size === 0) {
            failedVerifications.push(`Task ${t.id} missing or empty artifact: ${resolvedArtifact}`);
          }
        }

        if (t.verifyCmd) {
          let res: { code: number; stdout?: string; stderr?: string };
          if (process.platform === "win32") {
            try {
              res = await pi.exec(
                "pwsh.exe",
                ["-NoProfile", "-NonInteractive", "-Command", t.verifyCmd],
                { cwd: ctx.cwd, timeout: VERIFY_TIMEOUT_MS },
              );
            } catch {
              res = await pi.exec(
                "powershell.exe",
                ["-NoProfile", "-NonInteractive", "-Command", t.verifyCmd],
                { cwd: ctx.cwd, timeout: VERIFY_TIMEOUT_MS },
              );
            }
          } else {
            res = await pi.exec("sh", ["-c", t.verifyCmd], { cwd: ctx.cwd, timeout: VERIFY_TIMEOUT_MS });
          }

          if (res.code !== 0) {
            const out = (res.stderr || res.stdout || "").trim().slice(0, 600);
            failedVerifications.push(
              `Task ${t.id} verifyCmd failed (exit=${res.code}, cwd=${ctx.cwd}): ${t.verifyCmd}${out ? `\n${out}` : ""}`,
            );
          }
        }
      }
    }

    const needsContinue = hasRawDsml || openTasks.length > 0 || failedVerifications.length > 0;
    if (!needsContinue) {
      const nextVerified = openTasks.length === 0 && state.tasks.length > 0 ? true : state.tasksVerified;
      if (
        state.settleRetries !== 0 ||
        state.lastSettleSignature !== null ||
        state.tasksVerified !== nextVerified
      ) {
        state.settleRetries = 0;
        state.lastSettleSignature = null;
        state.tasksVerified = nextVerified;
        persistState();
      }
      return;
    }

    const signature = buildSettleSignature(openTasks, failedVerifications, hasRawDsml);
    const stuckReason = formatSettleStuckReason(openTasks, failedVerifications, hasRawDsml);
    const maxSettleRetries = config.values.maxSettleRetries;
    if (state.settleRetries >= maxSettleRetries) {
      ctx.ui.notify(
        formatSettleNotice(`收尾检查自动重试 ${maxSettleRetries} 次仍未通过，已暂停，等你处理：`, stuckReason),
        "warning",
      );
      return;
    }
    if (state.lastSettleSignature !== null && state.lastSettleSignature === signature) {
      ctx.ui.notify(
        formatSettleNotice("收尾检查连续两次因同一原因未通过，已暂停，等你处理：", stuckReason),
        "warning",
      );
      return;
    }

    state.settleRetries += 1;
    state.lastSettleSignature = signature;
    persistState();

    const reasons: string[] = [];
    if (hasRawDsml) {
      reasons.push("Raw DSML tool markup leaked in text output; reissue the tool call properly.");
    }
    if (openTasks.length > 0) {
      reasons.push(
        `Open tasks remain (${openTasks.length}): ${openTasks.map((t) => `${t.id}[${t.status}]`).join(", ")}. Complete them and update orch_sync_tasks before finishing.`,
      );
    }
    if (failedVerifications.length > 0) {
      reasons.push(`Deterministic verification failed:\n${failedVerifications.join("\n")}`);
    }

    return {
      entries: [
        ...(event.entries ?? []),
        {
          type: "custom_message",
          customType: "orch_settle_gate",
          content: `[SETTLE_GATE ${state.settleRetries}/${maxSettleRetries}]\n${reasons.join("\n")}`,
          display: true,
        },
      ],
      continue: true,
    };
  });
}

// True when the branch ends with a tool-result batch that deliberately stopped the run to wait for something else:
// - the user (ask_user, request_human_intervention, request_private_input): details.interventionRequired, the marker pi-web uses
// - child sessions (yield_to_subsessions): no unread notices and at least one child still working
// Any later user/assistant message means the run has moved on.
function endedWaitingForWakeup(ctx: ExtensionContext): boolean {
  const branch = ctx.sessionManager.getBranch();
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i] as {
      type?: string;
      message?: { role?: string; toolName?: string; isError?: boolean; details?: WaitDetails | null };
    };
    if (entry.type !== "message") continue;
    if (entry.message?.role !== "toolResult") return false;
    if (entry.message.isError !== false) continue;
    const details = entry.message.details;
    if (details?.interventionRequired === true) return true;
    if (
      entry.message.toolName === "yield_to_subsessions" &&
      details?.completions?.length === 0 &&
      details.subsessions?.some((child) => child.status === "working")
    ) {
      return true;
    }
  }
  return false;
}

function extractLastAssistantText(ctx: ExtensionContext): string {
  const branch = ctx.sessionManager.getBranch();
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i] as {
      type?: string;
      message?: { role?: string; content?: Array<{ type?: string; text?: string }> };
    };
    if (entry.type === "message" && entry.message?.role === "assistant") {
      const blocks = Array.isArray(entry.message.content) ? entry.message.content : [];
      return blocks
        .filter((b) => b.type === "text" && typeof b.text === "string")
        .map((b) => b.text)
        .join("\n");
    }
  }
  return "";
}

const BG_TERMINAL_WORDS = /(completed|exited|finished|failed|killed|exit code)/i;
const BG_STATUS_TOOLS = new Set(["bg_status", "bg_logs", "bg_wait", "bg_kill"]);

function isTerminalBgStatus(status: unknown): boolean {
  return typeof status === "string" && BG_TERMINAL_STATUSES.has(status.toLowerCase());
}

/** Recent entries that report background-task status: completion notifications, xh_bg_wake merged wakes, and bg_* status tool results. */
function extractRecentBgStatusEntries(ctx: ExtensionContext, n: number): string[] {
  const branch = ctx.sessionManager.getBranch();
  const out: string[] = [];
  for (const entry of branch.slice(-n)) {
    const e = entry as any;
    const message = e?.type === "message" ? e.message : undefined;
    const isBgWake =
      (e?.type === "custom_message" && e?.customType === "xh_bg_wake") ||
      (message?.role === "custom" && message?.customType === "xh_bg_wake");
    if (isBgWake) {
      const wakeDetails = e?.details ?? message?.details ?? e?.message?.details;
      const tasks = Array.isArray(wakeDetails?.tasks) ? wakeDetails.tasks : [];
      for (const task of tasks) {
        const id = typeof task?.id === "string" ? task.id : "";
        if (id && isTerminalBgStatus(task?.status)) {
          out.push(JSON.stringify({ id, status: task.status }));
        }
      }
      continue;
    }
    const isNotification =
      (e?.type === "custom_message" && e?.customType === "background-task-notification") ||
      (message?.role === "custom" && message?.customType === "background-task-notification");
    const isStatusTool = message?.role === "toolResult" && BG_STATUS_TOOLS.has(String(message?.toolName ?? ""));
    if (isNotification || isStatusTool) out.push(JSON.stringify(entry));
  }
  return out;
}
