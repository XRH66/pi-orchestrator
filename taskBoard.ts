// starter-slice1/extensions/pi-orchestrator/taskBoard.ts
// The task board: the state this extension keeps in the session (orch_task_state entries; the web UI reads them too)
// and the orch_sync_tasks tool that changes it.

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

export interface TaskItem {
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
export function effectiveTaskStatus(status: unknown): TaskStatus {
  return typeof status === "string" && KNOWN_TASK_STATUSES.has(status) ? (status as TaskStatus) : "blocked";
}

export interface OrchestratorState {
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

const COMPLETION_REMINDER =
  "[ORCH_HINT] The task board is fully complete; if you made a choice that changes the result and the user might have decided differently (how bad data was treated, scope, format), list it in the orch_sync_tasks assumptions parameter, in the same language you use with the user; do not list steps you simply carried out as asked or choices the user already made; pass an empty array if there are none.";

function emptyState(): OrchestratorState {
  return {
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
}

const strings = (items: unknown[]): string[] => items.filter((item): item is string => typeof item === "string");

/** A stored entry over the state read so far; missing fields, or fields of the wrong type (older builds), keep it. */
function readState(data: Partial<OrchestratorState>, previous: OrchestratorState): OrchestratorState {
  const state = { ...previous, ...data };
  for (const key of ["tasksVerified", "planReminderShown", "assumptionsPassed", "completionReminderShown"] as const) {
    if (typeof state[key] !== "boolean") state[key] = previous[key];
  }
  for (const key of ["settleRetries", "consecutiveFineGrainedOps", "isolationWarnedAtTokens", "workToolCallsInRun"] as const) {
    if (typeof state[key] !== "number") state[key] = previous[key];
  }
  state.lastSettleSignature = typeof data.lastSettleSignature === "string" ? data.lastSettleSignature : null;
  // Copies: the entry in the branch must not change with the live state.
  state.tasks = [...(Array.isArray(data.tasks) ? data.tasks : previous.tasks)];
  state.activeBgTaskIds = [...(Array.isArray(data.activeBgTaskIds) ? data.activeBgTaskIds : previous.activeBgTaskIds)];
  state.assumptions = Array.isArray(data.assumptions) ? strings(data.assumptions) : previous.assumptions;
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
  openTasks(): TaskItem[];
}

export function createTaskBoard(pi: ExtensionAPI): TaskBoard {
  let state = emptyState();

  function persist(): void {
    pi.appendEntry("orch_task_state", {
      ...state,
      tasks: [...state.tasks],
      activeBgTaskIds: [...state.activeBgTaskIds],
      assumptions: [...state.assumptions],
    });
  }

  return {
    get state() {
      return state;
    },
    persist,
    restore(ctx) {
      state = emptyState();
      for (const entry of ctx.sessionManager.getBranch()) {
        if (entry.type === "custom" && entry.customType === "orch_task_state" && entry.data) {
          state = readState(entry.data as Partial<OrchestratorState>, state);
        }
        const message = (entry as any)?.type === "message" ? (entry as any).message : undefined;
        if (message?.role === "toolResult" && message.toolName === "orch_sync_tasks" && Array.isArray(message.details?.assumptions)) {
          state.assumptions = strings(message.details.assumptions);
        }
      }
    },
    resetRunCounters() {
      const changed =
        state.settleRetries !== 0 ||
        state.lastSettleSignature !== null ||
        state.consecutiveFineGrainedOps !== 0 ||
        state.workToolCallsInRun !== 0;
      state.settleRetries = 0;
      state.lastSettleSignature = null;
      state.consecutiveFineGrainedOps = 0;
      state.workToolCallsInRun = 0;
      return changed;
    },
    addBgTask(taskId) {
      if (taskId === "" || state.activeBgTaskIds.includes(taskId)) return;
      state.activeBgTaskIds.push(taskId);
      persist();
    },
    clearBgTask(taskId) {
      if (!state.activeBgTaskIds.includes(taskId)) return;
      state.activeBgTaskIds = state.activeBgTaskIds.filter((id) => id !== taskId);
      persist();
    },
    openTasks: () => state.tasks.filter((task) => OPEN_TASK_STATUSES.has(effectiveTaskStatus(task?.status))),
  };
}

export function registerSyncTasksTool(pi: ExtensionAPI, board: TaskBoard): void {
  pi.registerTool({
    name: "orch_sync_tasks",
    label: "Sync Tasks",
    executionMode: "parallel",
    promptSnippet:
      "Track structured task checklist: pending/in_progress are open; done is verified with optional verifyCmd/artifactPath; " +
      "blocked cannot proceed, failed did not succeed, needs_confirm awaits the user, needs_followup needs polish; put the reason in note; " +
      "put result-changing choices the user might decide differently in assumptions, one sentence each, not routine steps (empty array confirms none; omit to keep previous).",
    description:
      "Create or update the structured task checklist. Tasks are merged by id: send the tasks you add or change (id and status are enough for a change); tasks you leave out keep their current state (close a task that no longer applies with blocked/failed plus a note; an empty array clears the whole list). Statuses: pending (not started), in_progress (being worked on), " +
      "done (completed; optional deterministic verifyCmd run in session cwd and artifactPath), blocked (cannot proceed), " +
      "failed (attempted but did not succeed), needs_confirm (awaiting user confirmation), needs_followup (usable but still needs polish). " +
      "Set note to a short string giving the reason for blocked, failed, needs_confirm, or needs_followup. " +
      "Set assumptions to choices you made on behalf of the user that change the result and that the user might have decided differently (e.g. how bad data was treated), one sentence each in the same language you use with the user; do not list steps you simply carried out as asked or choices the user already made; " +
      "an empty array confirms there are none, and omitting it keeps the previous assumptions.",
    parameters: Type.Object({
      tasks: Type.Array(
        Type.Object({
          id: Type.String(),
          title: Type.Optional(Type.String({ description: "Required for a new task; omit to keep the current title" })),
          status: Type.Union([
            Type.Literal("pending"),
            Type.Literal("in_progress"),
            Type.Literal("done"),
            Type.Literal("blocked"),
            Type.Literal("failed"),
            Type.Literal("needs_confirm"),
            Type.Literal("needs_followup"),
          ]),
          verifyCmd: Type.Optional(Type.String({ description: "PowerShell command (not bash) run in the session cwd before the run ends; exit code 0 passes, limit 120 s" })),
          artifactPath: Type.Optional(Type.String({ description: "File or folder that must exist and not be empty" })),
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
      const merged = params.tasks.length === 0 ? [] : [...board.state.tasks];
      for (const incoming of params.tasks) {
        const index = merged.findIndex((task) => task?.id === incoming.id);
        if (index >= 0) merged[index] = { ...merged[index], ...incoming };
        else merged.push({ ...incoming, title: incoming.title ?? incoming.id });
      }
      board.state.tasks = merged;
      board.state.tasksVerified = false;
      if (params.assumptions !== undefined) {
        board.state.assumptions = Array.isArray(params.assumptions) ? params.assumptions.map(String) : [];
        board.state.assumptionsPassed = true;
      }
      const allClosed = board.state.tasks.length >= 3 && board.openTasks().length === 0;
      const showCompletionReminder = allClosed && !board.state.assumptionsPassed && !board.state.completionReminderShown;
      if (showCompletionReminder) {
        board.state.completionReminderShown = true;
      }
      board.persist();
      const counts: Record<string, number> = {
        open: 0,
        done: 0,
        blocked: 0,
        failed: 0,
        needs_confirm: 0,
        needs_followup: 0,
      };
      for (const task of board.state.tasks) {
        const status = effectiveTaskStatus(task?.status);
        if (OPEN_TASK_STATUSES.has(status)) counts.open += 1;
        else counts[status] += 1;
      }
      const parts = [`${counts.open} open`];
      for (const label of ["done", "blocked", "failed", "needs_confirm", "needs_followup"]) {
        if (counts[label] > 0) parts.push(`${counts[label]} ${label}`);
      }
      const assumptionsSuffix =
        board.state.assumptions.length > 0 ? ` (${board.state.assumptions.length} assumptions)` : "";
      const content: Array<{ type: "text"; text: string }> = [
        { type: "text", text: `Synced ${board.state.tasks.length} tasks (${parts.join(", ")}).${assumptionsSuffix}` },
      ];
      if (showCompletionReminder) {
        content.push({ type: "text", text: `\n\n${COMPLETION_REMINDER}` });
      }
      return {
        content,
        details: { total: board.state.tasks.length, open: counts.open, counts, assumptions: [...board.state.assumptions] },
      };
    },
  });
}
