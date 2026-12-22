// starter-slice1/extensions/pi-orchestrator/settleGate.ts
// The settle gate: when a run ends normally, unfinished tasks, failed checks or leaked tool markup send the model back
// to work. It gives up after maxSettleRetries, or at once when the same reason repeats, and tells the user. It stands
// down when the run ended to wait for the user or for child sessions.

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { endedInBranch, isTerminalStatus, mayBeAwaited, queryBgTasks, type BgTaskInfo } from "./bgTasks.ts";
import { endedWaitingForWakeup, extractLastAssistantText } from "./sessionView.ts";
import { buildSettleSignature, formatGateReasons, formatSettleNotice, isBlocked, type SettleBlockers } from "./settleReport.ts";
import type { TaskBoard } from "./taskBoard.ts";
import { createTaskVerifier, permissionMode, type Verification } from "./taskVerification.ts";
import type { RunCommand } from "./verify.ts";

export interface SettleGateOptions {
  runCommand: RunCommand;
  maxRetries: () => number;
  now: () => number;
}

export interface SettleGate {
  /** A new user request begins. */
  onUserRequest(): void;
}

export function registerSettleGate(pi: ExtensionAPI, board: TaskBoard, options: SettleGateOptions): SettleGate {
  const verifyTasks = createTaskVerifier(options.runCommand);
  /** Result of the checks made when the current run ended, for the gate that follows. */
  let verification: Verification | null = null;
  let requestStartedAt = 0;
  /** Unfinished work the model was already told about while only long-lived jobs were running. */
  let mentionedWithJobs = "";

  const needsVerification = () => board.state.tasks.length > 0 && !board.state.tasksVerified && board.openTasks().length === 0;

  // The commands run here, while Pi still has an abort signal for the run, so the stop button ends them.
  pi.on("agent_end", async (event, ctx) => {
    verification = null;
    const last = event.messages?.at(-1) as { role?: string; stopReason?: string } | undefined;
    if (last?.role !== "assistant" || last.stopReason !== "stop" || ctx.hasPendingMessages?.() === true) return;
    if (!needsVerification() || endedWaitingForWakeup(ctx)) return;
    verification = await verifyTasks(board.state.tasks, ctx);
  });

  /**
   * Drops jobs that have ended (or are unknown here: another session's, or lost in a restart) and returns those still
   * running. Without an answer from the registry the ids are all we know.
   */
  async function runningBgTasks(ctx: ExtensionContext): Promise<{ tasks: BgTaskInfo[]; known: boolean }> {
    if (board.state.activeBgTaskIds.length === 0) return { tasks: [], known: true };
    const live = await queryBgTasks(pi);
    const ended = live === null ? endedInBranch(ctx, board.state.activeBgTaskIds) : board.state.activeBgTaskIds.filter((id) => !live.some((task) => task.id === id && !isTerminalStatus(task.status)));
    for (const id of ended) board.clearBgTask(id);
    return { tasks: board.state.activeBgTaskIds.map((id) => live?.find((task) => task.id === id) ?? { id, status: "running" }), known: live !== null };
  }

  /** Unfinished tasks may be waiting for a job, whose end starts a new turn; a development server never ends. */
  function mayWaitForJobs(background: { tasks: BgTaskInfo[]; known: boolean }): boolean {
    if (background.tasks.length === 0 || board.openTasks().length === 0) return false;
    if (!background.known || background.tasks.some((task) => mayBeAwaited(task, requestStartedAt))) return true;
    const key = JSON.stringify([board.openTasks().map((t) => [t.id, t.status]), background.tasks.map((task) => task.id)]);
    if (mentionedWithJobs === key) return true;
    mentionedWithJobs = key;
    return false;
  }

  function markPassed(commandsSkipped: boolean): void {
    const state = board.state;
    const verified = board.openTasks().length === 0 && state.tasks.length > 0 ? !commandsSkipped : state.tasksVerified;
    if (state.settleRetries === 0 && state.lastSettleSignature === null && state.tasksVerified === verified) return;
    state.settleRetries = 0;
    state.lastSettleSignature = null;
    state.tasksVerified = verified;
    board.persist();
  }

  pi.on("agent_before_settle", async (event, ctx) => {
    const checked = verification;
    verification = null;
    // Respect explicit user abort (Escape) or runtime error
    if (event.outcome !== "completed") return;
    // Waiting for the user's answer or a subsession notice: either one starts a new run, where the gate applies again.
    if (endedWaitingForWakeup(ctx)) return;
    // A finished board is checked even while jobs run.
    const background = await runningBgTasks(ctx);
    if (mayWaitForJobs(background)) return;

    const lastText = extractLastAssistantText(ctx);
    const verified = needsVerification() ? checked ?? (await verifyTasks(board.state.tasks, ctx)) : { failed: [], commandsSkipped: false };
    if (verified === null) return;
    const blockers: SettleBlockers = {
      // Read-only planning cannot finish tasks that change something, so unfinished ones are left for later.
      openTasks: permissionMode(ctx) === "readonly" ? [] : board.openTasks(),
      failedVerifications: verified.failed,
      hasRawDsml: lastText.includes("<｜DSML｜tool_calls") || lastText.includes("<|DSML|tool_calls"),
    };
    if (!isBlocked(blockers)) {
      markPassed(verified.commandsSkipped);
      return;
    }

    const maxRetries = options.maxRetries();
    const signature = buildSettleSignature(blockers);
    if (board.state.settleRetries >= maxRetries) {
      ctx.ui.notify(formatSettleNotice(`收尾检查自动重试 ${maxRetries} 次仍未通过，已暂停，等你处理：`, blockers), "warning");
      return;
    }
    if (board.state.lastSettleSignature === signature) {
      ctx.ui.notify(formatSettleNotice("收尾检查连续两次因同一原因未通过，已暂停，等你处理：", blockers), "warning");
      return;
    }
    board.state.settleRetries += 1;
    board.state.lastSettleSignature = signature;
    board.persist();

    return {
      entries: [
        ...(event.entries ?? []),
        {
          type: "custom_message",
          customType: "orch_settle_gate",
          content: `[SETTLE_GATE ${board.state.settleRetries}/${maxRetries}]\n${formatGateReasons(blockers, background.tasks)}`,
          display: true,
        },
      ],
      continue: true,
    };
  });

  return {
    onUserRequest() {
      requestStartedAt = options.now();
      mentionedWithJobs = "";
    },
  };
}
