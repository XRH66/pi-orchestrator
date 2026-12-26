// starter-slice1/extensions/pi-orchestrator/taskBoard.ts
// The task board: the state this extension keeps in the session (orch_task_state entries; the web UI reads them too).
// The tool that changes it is in syncTasksTool.ts.

import type { ExtensionAPI, ExtensionContext, SessionEntry } from "@earendil-works/pi-coding-agent";
import { effectiveTaskStatus, isOpenStatus, type TaskStatus } from "./taskStatus.ts";

export interface TaskItem {
  id: string;
  title: string;
  status: TaskStatus | (string & {});
  verifyCmd?: string;
  verifyTimeoutSeconds?: number;
  artifactPath?: string;
  note?: string;
  /** Tasks that must be finished first. */
  after?: string[];
  /** Files or folders it changes. */
  files?: string[];
  /** Who works on it: "main", or the id of a background job, subagent or child session. */
  runBy?: string;
  // The rest is kept by this extension; the model cannot set it.
  /** How often it failed. */
  attempts?: number;
  /** What its verifyCmd and artifactPath said last. */
  check?: "passed" | "failed";
  /** Why the check failed. */
  checkError?: string;
  /** Milliseconds. */
  startedAt?: number;
  endedAt?: number;
}

/** The model called it done, but its check failed. It is checked again when the run ends, also when the model forgets to say so. */
export const awaitsRecheck = (task: TaskItem): boolean => effectiveTaskStatus(task?.status) === "in_progress" && task.check === "failed";

/** The model this session returns to once the difficult task is over. */
export interface ModelBoostRecord {
  from: string;
  to: string;
  thinking: string;
}

export interface OrchestratorState {
  tasks: TaskItem[];
  tasksVerified: boolean;
  /** Times in a row the gate sent the model back without progress. xh-resilience and xh-suggest read it. */
  settleRetries: number;
  /** All times the gate sent the model back in this run. */
  settleRounds: number;
  lastSettleSignature: string | null;
  activeBgTaskIds: string[];
  activeSubagentIds: string[];
  isolationWarnedAtTokens: number;
  assumptions: string[];
  assumptionsPassed: boolean;
  completionReminderShown: boolean;
  modelBoost: ModelBoostRecord | null;
}

function emptyState(): OrchestratorState {
  return {
    tasks: [],
    tasksVerified: false,
    settleRetries: 0,
    settleRounds: 0,
    lastSettleSignature: null,
    activeBgTaskIds: [],
    activeSubagentIds: [],
    isolationWarnedAtTokens: 0,
    assumptions: [],
    assumptionsPassed: false,
    completionReminderShown: false,
    modelBoost: null,
  };
}

const strings = (items: unknown[]): string[] => items.filter((item): item is string => typeof item === "string");

function readBoost(value: unknown): ModelBoostRecord | null {
  const boost = value as Partial<ModelBoostRecord> | null | undefined;
  return typeof boost?.from === "string" && typeof boost.to === "string" ? { from: boost.from, to: boost.to, thinking: String(boost.thinking ?? "") } : null;
}

/** A stored entry over the state read so far; missing fields, or fields of the wrong type (older builds), keep it. */
function readState(data: Record<string, unknown>, previous: OrchestratorState): OrchestratorState {
  const flag = (key: "tasksVerified" | "assumptionsPassed" | "completionReminderShown") => (typeof data[key] === "boolean" ? data[key] : previous[key]);
  const count = (key: "settleRetries" | "settleRounds" | "isolationWarnedAtTokens") => (typeof data[key] === "number" ? data[key] : previous[key]);
  // Copies: the entry in the branch must not change with the live state.
  return {
    tasks: Array.isArray(data.tasks) ? data.tasks.filter((task) => typeof task === "object" && task !== null) : [...previous.tasks],
    tasksVerified: flag("tasksVerified"),
    settleRetries: count("settleRetries"),
    settleRounds: count("settleRounds"),
    lastSettleSignature: typeof data.lastSettleSignature === "string" ? data.lastSettleSignature : null,
    activeBgTaskIds: Array.isArray(data.activeBgTaskIds) ? strings(data.activeBgTaskIds) : [...previous.activeBgTaskIds],
    activeSubagentIds: Array.isArray(data.activeSubagentIds) ? strings(data.activeSubagentIds) : [...previous.activeSubagentIds],
    isolationWarnedAtTokens: count("isolationWarnedAtTokens"),
    assumptions: Array.isArray(data.assumptions) ? strings(data.assumptions) : previous.assumptions,
    assumptionsPassed: flag("assumptionsPassed"),
    completionReminderShown: flag("completionReminderShown"),
    modelBoost: readBoost(data.modelBoost),
  };
}

/** The board as these entries leave it. */
export function readBoard(entries: readonly SessionEntry[]): OrchestratorState {
  let state = emptyState();
  for (const entry of entries) {
    if (entry.type === "custom" && entry.customType === "orch_task_state" && entry.data) {
      state = readState(entry.data as Record<string, unknown>, state);
    }
    const message = (entry as any)?.type === "message" ? (entry as any).message : undefined;
    if (message?.role === "toolResult" && message.toolName === "orch_sync_tasks" && Array.isArray(message.details?.assumptions)) {
      state.assumptions = strings(message.details.assumptions);
    }
  }
  return state;
}

export interface TaskBoard {
  readonly state: OrchestratorState;
  persist(): void;
  restore(ctx: ExtensionContext): void;
  /** Zero the counters that belong to one run. Returns whether any was set. */
  resetRunCounters(): boolean;
  addBgTask(taskId: string): void;
  clearBgTask(taskId: string): void;
  addSubagent(runId: string): void;
  clearSubagent(runId: string): void;
  /** Not finished, as far as the model says. */
  openTasks(): TaskItem[];
  /** Counts a failure of these tasks and returns them. Does not persist. */
  recordFailures(ids: readonly string[]): TaskItem[];
}

export function createTaskBoard(pi: ExtensionAPI): TaskBoard {
  let state = emptyState();

  function persist(): void {
    pi.appendEntry("orch_task_state", {
      ...state,
      tasks: [...state.tasks],
      activeBgTaskIds: [...state.activeBgTaskIds],
      activeSubagentIds: [...state.activeSubagentIds],
      assumptions: [...state.assumptions],
    });
  }

  function add(key: "activeBgTaskIds" | "activeSubagentIds", id: string): void {
    if (id === "" || state[key].includes(id)) return;
    state[key].push(id);
    persist();
  }
  function clear(key: "activeBgTaskIds" | "activeSubagentIds", id: string): void {
    if (!state[key].includes(id)) return;
    state[key] = state[key].filter((other) => other !== id);
    persist();
  }

  return {
    get state() {
      return state;
    },
    persist,
    restore(ctx) {
      state = readBoard(ctx.sessionManager.getBranch());
    },
    resetRunCounters() {
      const changed = state.settleRetries !== 0 || state.settleRounds !== 0 || state.lastSettleSignature !== null;
      state.settleRetries = 0;
      state.settleRounds = 0;
      state.lastSettleSignature = null;
      return changed;
    },
    addBgTask: (id) => add("activeBgTaskIds", id),
    clearBgTask: (id) => clear("activeBgTaskIds", id),
    addSubagent: (id) => add("activeSubagentIds", id),
    clearSubagent: (id) => clear("activeSubagentIds", id),
    openTasks: () => state.tasks.filter((task) => isOpenStatus(task?.status) && !awaitsRecheck(task)),
    recordFailures(ids) {
      // New objects: the ones in earlier session entries stay as they were.
      state.tasks = state.tasks.map((task) => (ids.includes(task.id) ? { ...task, attempts: (task.attempts ?? 0) + 1 } : task));
      return state.tasks.filter((task) => ids.includes(task.id));
    },
  };
}
