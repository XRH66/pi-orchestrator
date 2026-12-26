// What the task board allows right now: which tasks can start, which of them can run side by side, and which wait for
// another task or for a file that is being changed.

import type { TaskItem } from "./taskBoard.ts";
import { effectiveTaskStatus, isOpenStatus } from "./taskStatus.ts";
import { resolveToolPath } from "./toolPath.ts";

export interface TaskPlan {
  /** Not started and not waiting for anything. */
  ready: TaskItem[];
  /** The ready tasks to start now, side by side with what already runs. */
  startNow: TaskItem[];
  /** Ready, but another task is changing (or about to change) the same file. */
  queued: Array<{ task: TaskItem; behind: TaskItem; file: string }>;
  waiting: Array<{ task: TaskItem; on: string[] }>;
  /** Waiting for a task that failed. */
  stuck: Array<{ task: TaskItem; on: string[] }>;
  unknownRefs: Array<{ task: TaskItem; refs: string[] }>;
  cycle: string[];
}

const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((item): item is string => typeof item === "string" && item.trim() !== "") : []);
const isOpen = (task: TaskItem): boolean => isOpenStatus(task.status);
/** Nothing to wait for any more: needs_confirm leaves a usable result, and what was dropped holds up nobody. */
const isSettled = (task: TaskItem): boolean => ["done", "needs_confirm", "cancelled"].includes(effectiveTaskStatus(task.status));

/** A pattern such as `src/lib/*` or `test/*.test.js` stands for the folder it looks in; `*.js` alone names nothing. */
const withoutPattern = (file: string): string => file.trim().replace(/(^|[\\/])[^\\/]*\*.*$/, "");
const normalizePath = (file: string): string => withoutPattern(file).replaceAll("\\", "/").replace(/^\.\//, "").replace(/\/+$/, "").toLowerCase();

/** The same file, or a folder and something in it. */
export function pathsOverlap(a: string, b: string): boolean {
  const [left, right] = [normalizePath(a), normalizePath(b)];
  if (left === "" || right === "") return false;
  return left === right || left.startsWith(right + "/") || right.startsWith(left + "/");
}

/** Whether the task lists this file, or a folder it is in. */
export function ownsFile(task: TaskItem, file: string, cwd: string): boolean {
  return strings(task.files).map(withoutPattern).some((owned) => owned !== "" && pathsOverlap(resolveToolPath(owned, cwd), file));
}

export function sharedFile(a: TaskItem, b: TaskItem): string | undefined {
  return strings(a.files).find((file) => strings(b.files).some((other) => pathsOverlap(file, other)));
}

/** Tasks that wait for each other in a circle and so can never start. */
function findCycle(open: TaskItem[]): string[] {
  let left = open;
  for (;;) {
    const ids = new Set(left.map((task) => task.id));
    const next = left.filter((task) => strings(task.after).some((id) => ids.has(id)));
    if (next.length === left.length) break;
    left = next;
  }
  // What is left depends on a circle or is in one; keep those that others in the rest wait for.
  const wantedBy = new Set(left.flatMap((task) => strings(task.after)));
  return left.map((task) => task.id).filter((id) => wantedBy.has(id));
}

export function planTasks(tasks: readonly TaskItem[], limit: number): TaskPlan {
  const byId = new Map(tasks.map((task) => [task.id, task]));
  const open = tasks.filter(isOpen);
  const running = open.filter((task) => effectiveTaskStatus(task.status) === "in_progress");
  const plan: TaskPlan = { ready: [], startNow: [], queued: [], waiting: [], stuck: [], unknownRefs: [], cycle: findCycle(open) };
  for (const task of open) {
    const after = strings(task.after);
    const unknown = after.filter((id) => !byId.has(id));
    if (unknown.length > 0) plan.unknownRefs.push({ task, refs: unknown });
    const unmet = after.filter((id) => byId.has(id) && !isSettled(byId.get(id)!));
    const dead = unmet.filter((id) => !isOpen(byId.get(id)!));
    if (dead.length > 0) plan.stuck.push({ task, on: dead });
    else if (unmet.length > 0) plan.waiting.push({ task, on: unmet });
    else if (effectiveTaskStatus(task.status) === "pending") plan.ready.push(task);
  }
  const busy = [...running];
  for (const task of plan.ready) {
    const behind = busy.find((other) => sharedFile(task, other) !== undefined);
    if (behind) plan.queued.push({ task, behind, file: sharedFile(task, behind)! });
    else if (busy.length < limit) {
      plan.startNow.push(task);
      busy.push(task);
    }
  }
  return plan;
}

/** Two running tasks of different runners that change the same file. */
export function runningConflicts(tasks: readonly TaskItem[]): Array<{ a: TaskItem; b: TaskItem; file: string }> {
  const running = tasks.filter((task) => effectiveTaskStatus(task.status) === "in_progress");
  return running.flatMap((a, index) =>
    running.slice(index + 1).flatMap((b) => {
      const file = (a.runBy ?? "main") === (b.runBy ?? "main") ? undefined : sharedFile(a, b);
      return file === undefined ? [] : [{ a, b, file }];
    }),
  );
}

const ids = (tasks: TaskItem[]): string => tasks.map((task) => task.id).join(", ");

/** What to tell the model after a sync; empty when the board is too simple to need it. */
export function describePlan(tasks: readonly TaskItem[], limit: number): string[] {
  const plan = planTasks(tasks, limit);
  const lines: string[] = [];
  if (plan.unknownRefs.length > 0) lines.push(`Unknown ids in after: ${plan.unknownRefs.map(({ task, refs }) => `${task.id} → ${refs.join(", ")}`).join("; ")}.`);
  if (plan.cycle.length > 0) lines.push(`These tasks wait for each other and can never start: ${plan.cycle.join(", ")}. Fix after.`);
  if (plan.stuck.length > 0) lines.push(`Cannot start, because what they need did not succeed: ${plan.stuck.map(({ task, on }) => `${task.id} (${on.join(", ")})`).join("; ")}.`);
  for (const { a, b, file } of runningConflicts(tasks)) lines.push(`${a.id} and ${b.id} both change ${file} at the same time; stop one of them.`);
  // A board that says nothing about order or files proves nothing about independence either.
  if (tasks.some((task) => strings(task.after).length > 0 || strings(task.files).length > 0) && plan.startNow.length > 0) {
    lines.push(plan.startNow.length > 1 ? `Can run side by side now, at most ${limit} at once: ${ids(plan.startNow)}.` : `Ready now: ${ids(plan.startNow)}.`);
  }
  if (plan.queued.length > 0) lines.push(`One after another, same file: ${plan.queued.map(({ task, behind, file }) => `${task.id} after ${behind.id} (${file})`).join("; ")}.`);
  if (plan.waiting.length > 0) lines.push(`Waiting: ${plan.waiting.map(({ task, on }) => `${task.id} for ${on.join(", ")}`).join("; ")}.`);
  return lines;
}
