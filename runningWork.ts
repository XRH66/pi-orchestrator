// Everything this session started that is still going on in the background: jobs and subagents.

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { endedInBranch, isTerminalStatus, mayBeAwaited, queryBgTasks } from "./bgTasks.ts";
import { queryActiveSubagents } from "./subagentRuns.ts";
import type { TaskBoard } from "./taskBoard.ts";

export interface RunningItem {
  id: string;
  name: string;
  /** Its end is worth waiting for; a development server never ends. */
  ends: boolean;
}

/**
 * Drops from the board what has ended (or is unknown here: another session's, or lost in a restart) and returns the rest.
 * Without an answer, jobs still count as running (their end is also recorded in the session); subagents do not.
 */
export async function runningWork(pi: ExtensionAPI, board: TaskBoard, ctx: ExtensionContext, requestStartedAt: number): Promise<RunningItem[]> {
  const { activeBgTaskIds: jobIds, activeSubagentIds: agentIds } = board.state;
  const [jobs, agents] = await Promise.all([
    jobIds.length > 0 ? queryBgTasks(pi) : null,
    agentIds.length > 0 ? queryActiveSubagents(pi) : null,
  ]);
  const ended = jobs === null ? endedInBranch(ctx, jobIds) : jobIds.filter((id) => !jobs.some((job) => job.id === id && !isTerminalStatus(job.status)));
  for (const id of ended) board.clearBgTask(id);
  if (agents !== null) for (const id of agentIds.filter((id) => !agents.includes(id))) board.clearSubagent(id);
  return [
    ...board.state.activeBgTaskIds.map((id): RunningItem => {
      const job = jobs?.find((item) => item.id === id);
      return { id, name: job?.name || id, ends: job === undefined || mayBeAwaited(job, requestStartedAt) };
    }),
    ...(agents ?? []).filter((id) => board.state.activeSubagentIds.includes(id)).map((id): RunningItem => ({ id, name: `subagent ${id}`, ends: true })),
  ];
}
