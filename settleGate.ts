// starter-slice1/extensions/pi-orchestrator/settleGate.ts
// The settle gate: when a run ends normally, unfinished tasks, failed checks or leaked tool markup send the model back
// to work. It goes on as long as there is progress; it gives up after maxSettleRetries rounds without any, or at once
// when the model did nothing since the last time, and tells the user. It stands down when the run ended to wait for the
// user, for child sessions, or for background work.

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { failureAdvice } from "./escalation.ts";
import { runningWork, type RunningItem } from "./runningWork.ts";
import { endedWaitingForWakeup, extractLastAssistantText } from "./sessionView.ts";
import { buildSettleSignature, formatGateReasons, formatSettleNotice, isBlocked, type SettleBlockers } from "./settleReport.ts";
import type { TaskBoard, TaskItem } from "./taskBoard.ts";
import { planTasks } from "./taskPlan.ts";
import { applyChecks, boardView } from "./taskProgress.ts";
import { permissionMode, type TaskVerifier, type Verification } from "./taskVerification.ts";

/** Progress starts the count over, so a second limit keeps a run from going on forever. */
const MAX_ROUNDS_FACTOR = 5;

export interface SettleGateOptions {
  verifier: TaskVerifier;
  maxRetries: () => number;
  parallelLimit: (ctx: ExtensionContext) => number;
  /** Tasks whose check failed; their attempts are already counted. */
  onFailures: (tasks: TaskItem[], ctx: ExtensionContext) => Promise<void>;
  now: () => number;
}

export interface SettleGate {
  /** A new user request begins. */
  onUserRequest(): void;
  /** A tool that does real work succeeded. */
  onWorkDone(): void;
  requestStartedAt(): number;
}

export function registerSettleGate(pi: ExtensionAPI, board: TaskBoard, options: SettleGateOptions): SettleGate {
  /** Result of the checks made when the current run ended, for the gate that follows. */
  let verification: Verification | null = null;
  let requestStartedAt = 0;
  /** Unfinished work the model was already told about while something was running. */
  let mentioned = "";
  let workedSinceGate = false;
  /** Where things stood when the gate last sent the model back. */
  let lastRound: { closed: number; failedChecks: number } | null = null;

  const needsVerification = () => board.state.tasks.length > 0 && !board.state.tasksVerified && board.openTasks().length === 0;

  // The commands run here, while Pi still has an abort signal for the run, so the stop button ends them.
  pi.on("agent_end", async (event, ctx) => {
    verification = null;
    const last = event.messages?.at(-1) as { role?: string; stopReason?: string } | undefined;
    if (last?.role !== "assistant" || last.stopReason !== "stop" || ctx.hasPendingMessages?.() === true) return;
    if (!needsVerification() || endedWaitingForWakeup(ctx)) return;
    verification = await options.verifier.checkAll(board.state.tasks, ctx);
  });

  /**
   * Unfinished tasks that the model should go on with although something is running; none when it may wait. What it
   * waits for ends with a new turn. Tasks that do not depend on it are pointed out once.
   */
  function dueDespiteRunning(running: RunningItem[], ctx: ExtensionContext): TaskItem[] {
    const open = board.openTasks();
    if (running.length === 0 || open.length === 0) return open;
    const linked = new Set(running.filter((item) => open.some((task) => task.runBy === item.id)).map((item) => item.id));
    const waiting = linked.size > 0 || running.some((item) => item.ends);
    // Without a link nobody can tell which tasks wait, so all of them may.
    if (waiting && linked.size === 0) return [];
    const due = waiting ? planTasks(board.state.tasks, options.parallelLimit(ctx)).startNow : open;
    const key = JSON.stringify([due.map((task) => [task.id, task.status]), running.map((item) => item.id)]);
    if (mentioned === key) return [];
    mentioned = key;
    return due;
  }

  /** `checked`: the checks changed the board. */
  function markPassed(commandsSkipped: boolean, checked: boolean): void {
    const state = board.state;
    const verified = board.openTasks().length === 0 && state.tasks.length > 0 ? !commandsSkipped : state.tasksVerified;
    lastRound = null;
    if (state.settleRetries === 0 && state.lastSettleSignature === null && state.tasksVerified === verified && !checked) return;
    state.settleRetries = 0;
    state.lastSettleSignature = null;
    state.tasksVerified = verified;
    board.persist();
  }

  /** The reason to stop here and hand over to the user, or null to send the model back once more. */
  function reasonToStop(signature: string, maxRetries: number): string | null {
    const { settleRetries, settleRounds, lastSettleSignature } = board.state;
    if (settleRounds >= maxRetries * MAX_ROUNDS_FACTOR) return `收尾检查已自动继续 ${settleRounds} 次还没做完，已暂停，等你处理：`;
    if (settleRetries >= maxRetries) return `收尾检查自动重试 ${maxRetries} 次仍未通过，已暂停，等你处理：`;
    if (lastSettleSignature === signature && !workedSinceGate) return "收尾检查连续两次因同一原因未通过，已暂停，等你处理：";
    return null;
  }

  pi.on("agent_before_settle", async (event, ctx) => {
    const checked = verification;
    verification = null;
    // Respect explicit user abort (Escape) or runtime error
    if (event.outcome !== "completed") return;
    // Waiting for the user's answer or a subsession notice: either one starts a new run, where the gate applies again.
    if (endedWaitingForWakeup(ctx)) return;
    const running = await runningWork(pi, board, ctx, requestStartedAt);
    // Read-only planning cannot finish tasks that change something, so unfinished ones are left for later.
    const openTasks = permissionMode(ctx) === "readonly" ? [] : dueDespiteRunning(running, ctx);
    const lastText = extractLastAssistantText(ctx);
    // A finished board is checked even while jobs run.
    const verified = needsVerification() ? checked ?? (await options.verifier.checkAll(board.state.tasks, ctx)) : { results: [], commandsSkipped: false };
    if (verified === null) return;
    const failures = verified.results.filter((result) => result.result === "failed");
    const news = verified.results.filter(({ id, result }) => result === "passed" && board.state.tasks.some((task) => task.id === id && task.check !== "passed")).map(({ id }) => id);
    applyChecks(board, verified.results, options.now());
    const blockers: SettleBlockers = {
      openTasks,
      failedVerifications: failures.map((result) => result.reason),
      hasRawDsml: lastText.includes("<｜DSML｜tool_calls") || lastText.includes("<|DSML|tool_calls"),
    };
    if (!isBlocked(blockers)) {
      if (board.openTasks().length === 0 || running.length === 0) markPassed(verified.commandsSkipped, verified.results.length > 0);
      // Checks that pass only now reach the web UI with this message; the run still ends here.
      if (news.length === 0) return;
      return { entries: [...(event.entries ?? []), { type: "custom_message", customType: "orch_board", content: `Check passed: ${news.join(", ")}.`, display: true, details: boardView(board, options.now()) }] };
    }

    const state = board.state;
    const failedTasks = board.recordFailures(failures.map((result) => result.id));
    const round = { closed: state.tasks.length - board.openTasks().length, failedChecks: failures.length };
    const progressed = lastRound !== null && (round.closed > lastRound.closed || (round.closed === lastRound.closed && round.failedChecks < lastRound.failedChecks));
    if (progressed) state.settleRetries = 0;
    lastRound = round;
    const maxRetries = options.maxRetries();
    const signature = buildSettleSignature(blockers);
    const stop = reasonToStop(signature, maxRetries);
    if (stop !== null) {
      // xh-resilience and xh-suggest read 0 as "passed", and progress has just set it to 0.
      state.settleRetries = Math.max(state.settleRetries, 1);
      if (failedTasks.length > 0) board.persist();
      ctx.ui.notify(formatSettleNotice(stop, blockers), "warning");
      return;
    }
    state.settleRetries += 1;
    state.settleRounds += 1;
    state.lastSettleSignature = signature;
    workedSinceGate = false;
    board.persist();
    if (failedTasks.length > 0) await options.onFailures(failedTasks, ctx);

    return {
      entries: [
        ...(event.entries ?? []),
        {
          type: "custom_message",
          customType: "orch_settle_gate",
          content: `[SETTLE_GATE ${state.settleRetries}/${maxRetries}]\n${formatGateReasons(blockers, running, failedTasks.map(failureAdvice))}`,
          display: true,
          details: boardView(board, options.now()),
        },
      ],
      continue: true,
    };
  });

  return {
    onUserRequest() {
      requestStartedAt = options.now();
      mentioned = "";
      workedSinceGate = false;
      lastRound = null;
    },
    onWorkDone() {
      workedSinceGate = true;
    },
    requestStartedAt: () => requestStartedAt,
  };
}
