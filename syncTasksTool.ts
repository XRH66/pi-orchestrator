// The orch_sync_tasks tool: the model lays out its tasks and keeps their state here, and learns what it can do next.

import type { AgentToolUpdateCallback, ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { failureAdvice } from "./escalation.ts";
import type { TaskBoard, TaskItem } from "./taskBoard.ts";
import { describePlan } from "./taskPlan.ts";
import { applyChange, applyChecks, type BoardView, boardView, needsCheckNow, startDelegated } from "./taskProgress.ts";
import { CLOSED_STATUSES, effectiveTaskStatus, isOpenStatus } from "./taskStatus.ts";
import type { CheckResult, TaskVerifier } from "./taskVerification.ts";
import { MAX_VERIFY_SECONDS, MIN_VERIFY_SECONDS } from "./verify.ts";

const COMPLETION_REMINDER =
  "[ORCH_HINT] The task board is fully complete; if you made a choice that changes the result and the user might have decided differently (how bad data was treated, scope, format), list it in the orch_sync_tasks assumptions parameter, in the same language you use with the user; do not list steps you simply carried out as asked or choices the user already made; pass an empty array if there are none.";

export interface SyncTasksOptions {
  /** How many tasks may run at the same time right now. */
  parallelLimit(ctx: ExtensionContext | undefined): number;
  /** Tasks that were just marked failed; their attempts are already counted. */
  onFailures(tasks: TaskItem[], ctx: ExtensionContext | undefined): Promise<void>;
  onSync(): void;
  verifier: TaskVerifier;
  /** Waits for the other calls of the same reply; false when a check would not see their work. */
  othersDone(toolCallId: string, signal: AbortSignal | undefined): Promise<boolean>;
  now(): number;
}

type OnUpdate = AgentToolUpdateCallback<BoardView & { assumptions: string[] }> | undefined;

/** Merge by id: tasks left out of a call are kept, so an unfinished one can never disappear just because it was omitted. */
function mergeTasks(current: readonly TaskItem[], incoming: ReadonlyArray<Partial<TaskItem> & { id: string; status: string }>, at: number): TaskItem[] {
  // An explicit empty array still clears the whole board.
  if (incoming.length === 0) return [];
  const merged = [...current];
  for (const { attempts: _a, check: _c, checkError: _e, startedAt: _s, endedAt: _t, ...change } of incoming) {
    const index = merged.findIndex((task) => task?.id === change.id);
    if (index >= 0) merged[index] = applyChange(merged[index], change, at);
    else merged.push(applyChange(undefined, change, at));
  }
  return merged;
}

const failedIds = (results: readonly CheckResult[]): string[] => results.filter((result) => result.result === "failed").map((result) => result.id);

function describeChecks(results: readonly CheckResult[]): string[] {
  const passed = results.filter((result) => result.result === "passed").map((result) => result.id);
  return [
    ...(passed.length > 0 ? [`Check passed: ${passed.join(", ")}.`] : []),
    ...results.flatMap((result) => (result.result === "failed" ? [`Check failed, so ${result.id} is in progress again.\n${result.reason}`] : [])),
  ];
}

export function registerSyncTasksTool(pi: ExtensionAPI, board: TaskBoard, options: SyncTasksOptions): { onWork(): void; onUserRequest(): void } {
  /** Whether a tool that does real work ran since a failure was last counted. */
  let workedSinceFailure = true;
  /** The user asked for something and no list was sent for it yet. */
  let newRequest = false;

  /**
   * Whether this call is a list of its own: the one from an earlier request is over, and every task sent has a title.
   * Without a title it changes a task that is already there. Merged, the old tasks would be shown and checked again.
   */
  const startsNewList = (incoming: ReadonlyArray<{ title?: string }>): boolean =>
    newRequest && incoming.length > 0 && board.state.tasks.length > 0 && board.openTasks().length === 0 && incoming.every((task) => task.title !== undefined);

  /**
   * The tasks of this call that failed once more. A model often leaves a task on "failed" while it keeps trying, so a
   * task that was already failed counts again when work was done meanwhile and the call is about it: its note changed,
   * or it is the only task sent. Sending the whole list again is no new failure.
   */
  function newFailures(incoming: ReadonlyArray<{ id: string; status: string; note?: string }>): string[] {
    const before = new Map(board.state.tasks.map((task) => [task?.id, task]));
    return incoming
      .filter((task) => {
        if (task.status !== "failed") return false;
        const known = before.get(task.id);
        if (known === undefined || effectiveTaskStatus(known.status) !== "failed") return true;
        return workedSinceFailure && (incoming.length === 1 || (task.note !== undefined && task.note !== known.note));
      })
      .map((task) => task.id);
  }

  /** Checks the tasks of this call that were marked done. The others wait for the end of the run. */
  async function checkFinished(ids: string[], toolCallId: string, signal: AbortSignal | undefined, onUpdate: OnUpdate, ctx: ExtensionContext | undefined): Promise<CheckResult[]> {
    if (ctx === undefined) return [];
    const due = () => options.verifier.checkableNow(board.state.tasks.filter((task) => ids.includes(task.id) && needsCheckNow(task)), ctx);
    if (due().length === 0 || !(await options.othersDone(toolCallId, signal))) return [];
    const names = due().map((task) => task.id);
    onUpdate?.({ content: [{ type: "text", text: `Checking ${names.join(", ")}` }], details: { ...boardView(board, options.now(), names), assumptions: [...board.state.assumptions] } });
    const results = await options.verifier.checkNow(due(), ctx, signal);
    // Another call may have changed a task meanwhile.
    const still = due().map((task) => task.id);
    return results.filter((result) => still.includes(result.id));
  }

  pi.registerTool({
    name: "orch_sync_tasks",
    label: "Sync Tasks",
    executionMode: "parallel",
    promptSnippet: "Keep the task list for work with several steps: what there is to do, what is done, what waits for what",
    description:
      "Create or update the task list the user sees. Tasks are merged by id: send only the tasks you add or change (id and status are enough for a change); an empty array clears the list. " +
      "A task turns in_progress by itself when you change one of its files. Marking it done runs its verifyCmd and artifactPath check at once; when that fails, the task is in progress again and you get the output. " +
      "Statuses: pending, in_progress, done, failed (tried, did not work), needs_confirm (the user has to decide), cancelled (no longer wanted); give the reason for the last three in note. " +
      "The result says what is ready, what can run side by side and what has to wait.",
    parameters: Type.Object({
      tasks: Type.Array(
        Type.Object({
          id: Type.String(),
          title: Type.Optional(Type.String({ description: "The result it leaves, short, in the language of the user; only needed for a new task" })),
          status: Type.Union([
            Type.Literal("pending"),
            Type.Literal("in_progress"),
            Type.Literal("done"),
            Type.Literal("failed"),
            Type.Literal("needs_confirm"),
            Type.Literal("cancelled"),
          ]),
          after: Type.Optional(Type.Array(Type.String(), { description: "Ids of tasks that must be finished first; leave out when independent" })),
          files: Type.Optional(Type.Array(Type.String(), { description: "Files or folders this task changes" })),
          runBy: Type.Optional(Type.String({ description: "Who works on it: main, or the id returned by bg_run, subagent or spawn_subsession" })),
          verifyCmd: Type.Optional(Type.String({ description: "PowerShell command (not bash) run in the session cwd when the task is marked done; exit code 0 passes" })),
          verifyTimeoutSeconds: Type.Optional(Type.Number({ minimum: MIN_VERIFY_SECONDS, maximum: MAX_VERIFY_SECONDS, description: "Time limit of verifyCmd, default 120; a command with a longer one runs when you finish" })),
          artifactPath: Type.Optional(Type.String({ description: "File or folder that must exist and not be empty" })),
          note: Type.Optional(Type.String({ description: "Reason for failed, needs_confirm or cancelled" })),
        }),
      ),
      assumptions: Type.Optional(
        Type.Array(Type.String(), {
          description:
            "Choices you made for the user that change the result and that they might have made differently (e.g. how bad data was treated), one sentence each, in the language of the user; not routine steps or choices the user made. An empty array confirms there are none; leave out to keep the previous ones.",
        }),
      ),
    }),
    async execute(toolCallId, params, signal, onUpdate, ctx) {
      options.onSync();
      if (startsNewList(params.tasks)) Object.assign(board.state, { tasks: [], assumptions: [], assumptionsPassed: false });
      newRequest = false;
      const reported = newFailures(params.tasks);
      const running = [...board.state.activeBgTaskIds, ...board.state.activeSubagentIds];
      board.state.tasks = startDelegated(mergeTasks(board.state.tasks, params.tasks, options.now()), running, options.now());
      board.state.tasksVerified = false;
      if (params.assumptions !== undefined) {
        board.state.assumptions = Array.isArray(params.assumptions) ? params.assumptions.map(String) : [];
        board.state.assumptionsPassed = true;
      }
      // Stored only after the checks: a task counts as finished once its check says so.
      const checks = await checkFinished(params.tasks.map((task) => task.id), toolCallId, signal, onUpdate, ctx);
      applyChecks(board, checks, options.now());
      const failed = [...reported, ...failedIds(checks)];
      if (failed.length > 0) workedSinceFailure = false;
      const justFailed = board.recordFailures(failed);
      const { tasks } = board.state;
      const open = tasks.filter((task) => isOpenStatus(task?.status)).length;
      const showCompletionReminder = tasks.length >= 3 && open === 0 && !board.state.assumptionsPassed && !board.state.completionReminderShown;
      if (showCompletionReminder) board.state.completionReminderShown = true;
      board.persist();

      const counts: Record<string, number> = { open, ...Object.fromEntries(CLOSED_STATUSES.map((status) => [status, 0])) };
      for (const task of tasks) if (!isOpenStatus(task?.status)) counts[effectiveTaskStatus(task?.status)] += 1;
      const parts = [`${open} open`, ...CLOSED_STATUSES.filter((status) => counts[status] > 0).map((status) => `${counts[status]} ${status}`)];
      const assumptions = board.state.assumptions.length;
      const lines = [
        `Synced ${tasks.length} tasks (${parts.join(", ")}).${assumptions > 0 ? ` (${assumptions} assumptions)` : ""}`,
        ...describeChecks(checks),
        ...describePlan(tasks, options.parallelLimit(ctx)),
        ...justFailed.map(failureAdvice),
      ];
      if (justFailed.length > 0) await options.onFailures(justFailed, ctx);
      const content: Array<{ type: "text"; text: string }> = [{ type: "text", text: lines.join("\n") }];
      if (showCompletionReminder) content.push({ type: "text", text: `\n\n${COMPLETION_REMINDER}` });
      return { content, details: { ...boardView(board, options.now()), assumptions: [...board.state.assumptions] } };
    },
  });

  return {
    onWork() {
      workedSinceFailure = true;
    },
    onUserRequest() {
      newRequest = true;
    },
  };
}
