// One writer per file: while a background job or a subagent works on a task, the files of that task are its own.

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { RunningItem } from "./runningWork.ts";
import type { TaskBoard } from "./taskBoard.ts";
import { ownsFile } from "./taskPlan.ts";
import { effectiveTaskStatus } from "./taskStatus.ts";
import { resolveToolPath } from "./toolPath.ts";

const FILE_TOOLS: ReadonlySet<string> = new Set(["edit", "write"]);

/** The reason to block this edit, or undefined. `running` is asked only when the board says that someone else owns the file. */
export async function fileOwnerBlock(
  board: TaskBoard,
  toolName: string,
  input: unknown,
  ctx: ExtensionContext,
  running: () => Promise<RunningItem[]>,
): Promise<string | undefined> {
  const args = input as { path?: unknown; file_path?: unknown } | null | undefined;
  const file = args?.path ?? args?.file_path;
  if (!FILE_TOOLS.has(toolName) || typeof file !== "string") return undefined;
  const { activeBgTaskIds, activeSubagentIds, tasks } = board.state;
  const active = new Set([...activeBgTaskIds, ...activeSubagentIds]);
  if (active.size === 0) return undefined;
  const target = resolveToolPath(file, ctx.cwd);
  const owner = tasks.find((task) => effectiveTaskStatus(task.status) === "in_progress" && active.has(task.runBy ?? "") && ownsFile(task, target, ctx.cwd));
  if (owner === undefined || !(await running()).some((item) => item.id === owner.runBy)) return undefined;
  return `Blocked: ${file} belongs to task ${owner.id}, which ${owner.runBy} is working on right now. Do other work, or wait until it ends.`;
}
