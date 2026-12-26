// How a task moves on: by what the model reports, by the check that follows, and by the files that are changed. The
// model often forgets to say that it started a task; the files it edits tell.

import type { TaskBoard, TaskItem } from "./taskBoard.ts";
import { ownsFile, planTasks } from "./taskPlan.ts";
import { effectiveTaskStatus, isOpenStatus, type TaskStatus } from "./taskStatus.ts";
import type { CheckResult } from "./taskVerification.ts";
import { resolveToolPath } from "./toolPath.ts";

const FILE_TOOLS: ReadonlySet<string> = new Set(["edit", "write"]);
const CHECK_ERROR_MAX_CHARS = 200;

/** The task with another status, and the times that go with it. */
export function moveTo(task: TaskItem, status: TaskItem["status"], at: number): TaskItem {
  const { endedAt, ...rest } = task;
  if (!isOpenStatus(status)) return { ...rest, status, endedAt: isOpenStatus(task.status) ? at : (endedAt ?? at) };
  return { ...rest, status, ...(status === "in_progress" && rest.startedAt === undefined ? { startedAt: at } : {}) };
}

function withoutCheck({ check: _check, checkError: _error, ...task }: TaskItem): TaskItem {
  return task;
}

/** Takes over what the checks said about tasks that were marked done: one that failed is being worked on again. Does not persist. */
export function applyChecks(board: TaskBoard, results: readonly CheckResult[], at: number): void {
  const byId = new Map(results.map((result) => [result.id, result]));
  board.state.tasks = board.state.tasks.map((task) => {
    const result = byId.get(task.id);
    if (result === undefined) return task;
    const plain = withoutCheck(task);
    if (result.result === "skipped") return moveTo(plain, "done", at);
    if (result.result === "failed") return { ...moveTo(plain, "in_progress", at), check: "failed", checkError: result.error.slice(0, CHECK_ERROR_MAX_CHARS) };
    return { ...moveTo(plain, "done", at), check: "passed" };
  });
}

/** A change the model sent for a task that is already there, or a new task. */
export function applyChange(known: TaskItem | undefined, change: Partial<TaskItem> & { id: string; status: string }, at: number): TaskItem {
  if (known === undefined) return moveTo({ ...change, title: change.title ?? change.id, status: "pending" }, change.status, at);
  const status = effectiveTaskStatus(change.status);
  // A check that failed still counts while the task is being worked on; a check that passed belongs to "done".
  const keepsCheck = status === effectiveTaskStatus(known.status) && !changesCheck(known, change);
  return moveTo({ ...(keepsCheck ? known : withoutCheck(known)), ...change, status: known.status, title: change.title ?? known.title }, change.status, at);
}

const changesCheck = (known: TaskItem, change: Partial<TaskItem>): boolean =>
  (change.verifyCmd ?? known.verifyCmd) !== known.verifyCmd || (change.artifactPath ?? known.artifactPath) !== known.artifactPath;

/** Marked done, with something to check, and not checked yet. */
export const needsCheckNow = (task: TaskItem): boolean =>
  effectiveTaskStatus(task.status) === "done" && task.check === undefined && Boolean(task.verifyCmd || task.artifactPath);

/** A task handed to a job or subagent that is running has started. */
export function startDelegated(tasks: readonly TaskItem[], running: readonly string[], at: number): TaskItem[] {
  return tasks.map((task) => (task.status === "pending" && task.runBy !== undefined && running.includes(task.runBy) ? moveTo(task, "in_progress", at) : task));
}

/** After a file was changed: the task it belongs to has started, or is tried again after it failed. Returns whether one did; does not persist. */
export function startByFile(board: TaskBoard, toolName: string, input: unknown, cwd: string, at: number): boolean {
  const args = input as { path?: unknown; file_path?: unknown } | null | undefined;
  const file = args?.path ?? args?.file_path;
  if (!FILE_TOOLS.has(toolName) || typeof file !== "string") return false;
  const target = resolveToolPath(file, cwd);
  const owners = board.state.tasks.filter((task) => ownsFile(task, target, cwd));
  const having = (status: TaskStatus) => owners.filter((task) => effectiveTaskStatus(task.status) === status);
  if (having("in_progress").length > 0) return false;
  const { ready } = planTasks(board.state.tasks, Infinity);
  const pending = having("pending");
  const started = pending.find((task) => ready.includes(task)) ?? having("failed")[0] ?? pending[0];
  if (started === undefined) return false;
  board.state.tasks = board.state.tasks.map((task) => (task === started ? moveTo(task, "in_progress", at) : task));
  return true;
}

export interface BoardView {
  /** When this view was taken: calls of one reply run side by side, and their results are not stored in the order they finished. */
  orchAt: number;
  orchTasks: Array<TaskItem & { checking?: true }>;
}

/** The board as the web UI shows it. It travels in the details of tool results and gate messages, which the model never sees. */
export function boardView(board: TaskBoard, at: number, checking: readonly string[] = []): BoardView {
  return { orchAt: at, orchTasks: board.state.tasks.map((task) => ({ ...task, ...(checking.includes(task.id) ? { checking: true as const } : {}) })) };
}
