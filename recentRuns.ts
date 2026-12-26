// Commands the model ran itself in this request. A check that just passed, with nothing changed since, need not run
// again; one that still runs in the background is waited for instead of being started twice. When in doubt it runs.

import * as path from "node:path";
import type { BgTaskInfo } from "./bgTasks.ts";
import { onlyLooks } from "./commandLine.ts";

/** Tools that only look, or only talk about the work. Any other call may have changed something. */
const LOOKING_TOOLS: ReadonlySet<string> = new Set([
  "read", "grep", "find", "find_files", "ls",
  "orch_sync_tasks", "ask_user",
  "bg_status", "bg_logs", "bg_wait", "xh_bg_expect_quiet",
]);
/** Child sessions work on their own and may change files at any time. */
const DETACHED_TOOLS: ReadonlySet<string> = new Set(["spawn_subsession"]);

const WAIT_STEP_MS = 50;
const MAX_WAIT_MS = 120_000;

export type RecentResult = "passed" | "running" | null;

interface Run {
  command: string;
  /** The number of possible changes when it started. */
  changes: number;
}

export interface RecentRuns {
  onUserRequest(): void;
  /** `quiet`: no job and no subagent is working in the background. */
  onCall(toolName: string, toolCallId: string, input: unknown, quiet: boolean): void;
  onResult(toolName: string, toolCallId: string, isError: boolean, jobId: string): void;
  /** A call ended, also one that was blocked and never gave a result. */
  onEnd(toolCallId: string): void;
  /** This extension ran the command itself and it passed. */
  onPassed(command: string, quiet: boolean): void;
  /**
   * Waits for the other calls of the same reply that may change something, so that a check sees their work. False when
   * the user stopped the run or it takes too long.
   */
  othersDone(toolCallId: string, signal: AbortSignal | undefined): Promise<boolean>;
  lookup(command: string, cwd: string, jobs: () => Promise<BgTaskInfo[] | null>): Promise<RecentResult>;
}

const normalize = (command: string): string => command.trim().replace(/\s*2>&1$/, "");
const samePath = (a: string, b: string): boolean => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();

export function createRecentRuns(): RecentRuns {
  let changes = 0;
  let detached = false;
  const inFlight = new Set<string>();
  const started = new Map<string, Run>();
  /** Command to the number of changes it passed with. */
  const passed = new Map<string, number>();
  const jobRuns = new Map<string, Run>();

  return {
    onUserRequest() {
      detached = false;
      for (const known of [inFlight, started, passed, jobRuns]) known.clear();
    },
    onCall(toolName, toolCallId, input, quiet) {
      const command = (input as { command?: unknown } | null | undefined)?.command;
      if (LOOKING_TOOLS.has(toolName) || (toolName === "bash" && typeof command === "string" && onlyLooks(command))) return;
      changes += 1;
      if (DETACHED_TOOLS.has(toolName)) detached = true;
      const alone = quiet && !detached && inFlight.size === 0;
      if (alone && typeof command === "string" && (toolName === "bash" || toolName === "bg_run")) {
        started.set(toolCallId, { command: normalize(command), changes });
      }
      inFlight.add(toolCallId);
    },
    onResult(toolName, toolCallId, isError, jobId) {
      inFlight.delete(toolCallId);
      const run = started.get(toolCallId);
      started.delete(toolCallId);
      if (run === undefined || isError) return;
      if (toolName === "bg_run") {
        if (jobId !== "") jobRuns.set(jobId, run);
      } else passed.set(run.command, run.changes);
    },
    onEnd(toolCallId) {
      inFlight.delete(toolCallId);
    },
    onPassed(command, quiet) {
      if (quiet && !detached && inFlight.size === 0) passed.set(normalize(command), changes);
    },
    async othersDone(toolCallId, signal) {
      // A script that calls tools is itself a call, and it waits for this one: ids of nested calls start with its id.
      const busy = () => [...inFlight].some((id) => !toolCallId.startsWith(`${id}/`));
      const deadline = Date.now() + MAX_WAIT_MS;
      while (busy() && signal?.aborted !== true && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, WAIT_STEP_MS));
      return !busy() && signal?.aborted !== true;
    },
    async lookup(command, cwd, jobs) {
      const wanted = normalize(command);
      if (inFlight.size > 0) return null;
      if (passed.get(wanted) === changes) return "passed";
      const ids = [...jobRuns].filter(([, run]) => run.command === wanted && run.changes === changes).map(([id]) => id);
      if (ids.length === 0) return null;
      const job = (await jobs())?.find((item) => ids.includes(item.id) && (item.cwd === undefined || samePath(item.cwd, cwd)));
      if (job?.status === "running") return "running";
      return job?.status === "completed" && job.exitCode === 0 ? "passed" : null;
    },
  };
}
