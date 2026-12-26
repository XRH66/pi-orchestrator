// starter-slice1/extensions/pi-orchestrator/index.ts
// Keeps long runs on track, for @earendil-works/pi-coding-agent >= 1.10.0 (Win11 x64). This file wires Pi's events to:
//   taskBoard.ts         the task board; syncTasksTool.ts is the orch_sync_tasks tool, taskPlan.ts what can run now,
//                        taskProgress.ts how a task moves on
//   taskVerification.ts  checks tasks when they are marked done and before the run ends (commands in verify.ts)
//   settleGate.ts        unfinished or unverified work sends the model back (texts in settleReport.ts)
//   escalation.ts        what to do when a task keeps failing; modelBoost.ts borrows a stronger model for it
//   capacity.ts          how much may run side by side
//   repeatGuard.ts       blocks a call that keeps repeating with the same result
//   fileOwner.ts         keeps the main session off files that a background worker is changing
//   toolHints.ts         one-shot hints on tool results; contextBudget.ts says when the context is large
//   recentRuns.ts        checks the model just ran itself are not run again (commandLine.ts reads the commands)
//   runningWork.ts       what still runs in the background (bgTasks.ts, longLived.ts, subagentRuns.ts)
//   compactionNote.ts    keeps the user's own words and the task board in view after a compaction
//   sessionView.ts       how the last run ended

import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { idsInNotification, isTerminalStatus, queryBgTasks } from "./bgTasks.ts";
import { createCapacity } from "./capacity.ts";
import { compactionNote } from "./compactionNote.ts";
import { createSettingsStore, modelOptionsFromRegistry } from "./extensionSettings.ts";
import { fileOwnerBlock } from "./fileOwner.ts";
import { createModelBoost } from "./modelBoost.ts";
import { createRecentRuns } from "./recentRuns.ts";
import { createRepeatGuard } from "./repeatGuard.ts";
import { runningWork } from "./runningWork.ts";
import { registerSettleGate } from "./settleGate.ts";
import { completedRunId, startedRunId, SUBAGENT_COMPLETE_EVENT } from "./subagentRuns.ts";
import { registerSyncTasksTool } from "./syncTasksTool.ts";
import { createTaskBoard, type TaskItem } from "./taskBoard.ts";
import { boardView, startByFile } from "./taskProgress.ts";
import { createTaskVerifier } from "./taskVerification.ts";
import { createToolHints, NON_WORK_TOOLS } from "./toolHints.ts";
import { runCommandTree, type RunCommand } from "./verify.ts";
import { NO_SWITCH_OPTION, orchestratorSettings, type OrchestratorValues } from "./xhConfig.ts";

export interface OrchestratorDeps {
  /** Root that holds xh-config/. Defaults to ~/.pi/agent (tests always inject a temp root). */
  piAgentRoot?: string;
  env?: Record<string, string | undefined>;
  now?: () => number;
  debugLog?: (message: string) => void;
  /** Runs a verifyCmd (tests replace it). */
  runCommand?: RunCommand;
}

const text = (value: unknown): string => (typeof value === "string" ? value : "");

/** The names of the tools an assistant message calls. */
function calledTools(message: unknown): string[] {
  const content = (message as { content?: unknown } | null)?.content;
  return Array.isArray(content) ? content.filter((block) => block?.type === "toolCall").map((block) => text(block.name)) : [];
}

function hasText(message: unknown): boolean {
  const content = (message as { content?: unknown } | null)?.content;
  return Array.isArray(content) && content.some((block) => block?.type === "text" && text(block.text).trim() !== "");
}

export default function piOrchestrator(pi: ExtensionAPI, deps: OrchestratorDeps = {}) {
  const isNodeTestRunner = typeof process.env.NODE_TEST_CONTEXT === "string" && process.env.NODE_TEST_CONTEXT !== "";
  const configRoot = deps.piAgentRoot ?? (isNodeTestRunner ? null : path.join(os.homedir(), ".pi", "agent"));
  const now = deps.now ?? (() => Date.now());
  const env = deps.env ?? process.env;
  const debugLog = deps.debugLog ?? ((message: string) => { try { console.debug(message); } catch {} });
  function log(message: string): void {
    try {
      debugLog(message);
    } catch {
      // Logging must never escape into Pi's event bus.
    }
  }
  /** The models to choose from; known once a session has started. */
  let modelRegistry: unknown;
  const settings = createSettingsStore<OrchestratorValues>(
    () => orchestratorSettings(modelOptionsFromRegistry(modelRegistry, NO_SWITCH_OPTION)),
    { piAgentRoot: configRoot, env, log, now },
  );
  const board = createTaskBoard(pi);
  const repeats = createRepeatGuard();
  const recentRuns = createRecentRuns();
  const hints = createToolHints(board, configRoot, env.PI_SUBAGENT_CHILD !== "1");
  const capacity = createCapacity(configRoot, now);
  const boost = createModelBoost(pi, board, () => settings.values, log);
  const parallelLimit = (ctx: ExtensionContext | undefined) => capacity.limit(settings.values.preference, ctx?.model?.provider);
  /** Nothing works in the background that could change files. */
  const quiet = () => board.state.activeBgTaskIds.length + board.state.activeSubagentIds.length === 0;
  /** What goes behind the compaction summary. */
  let note = "";
  const readNote = (ctx: ExtensionContext) => {
    note = compactionNote(ctx.sessionManager.getBranch(), ctx.model?.contextWindow);
  };
  const onFailures = async (tasks: TaskItem[], ctx: ExtensionContext | undefined) => {
    if (ctx) await boost.onFailures(tasks, ctx);
  };

  pi.on("session_start", async (_ev, ctx) => {
    modelRegistry = ctx.modelRegistry;
    settings.load();
    repeats.reset();
    board.restore(ctx);
    readNote(ctx);
  });
  pi.on("session_tree", async (_ev, ctx) => {
    repeats.reset();
    board.restore(ctx);
    readNote(ctx);
  });

  pi.on("agent_settled", async (_ev, ctx) => {
    settings.refresh();
    const hadRepeats = repeats.reset();
    if (board.resetRunCounters() || hadRepeats) board.persist();
    // Background work belongs to the same difficult task; the stronger model stays until that has been dealt with.
    if (board.state.activeBgTaskIds.length === 0 && board.state.activeSubagentIds.length === 0) await boost.restore(ctx);
  });

  pi.on("before_agent_start", async (event, ctx) => {
    settings.refresh();
    if (event.messageType === "user") {
      gate.onUserRequest();
      hints.onUserRequest();
      syncTool.onUserRequest();
      recentRuns.onUserRequest();
      board.resetRunCounters();
      repeats.reset();
      board.persist();
      await boost.restore(ctx);
      return;
    }
    if (event.messageType !== "custom") return;
    // A message about ended jobs: they are not running any more.
    const message = event.message as { customType?: string; details?: { tasks?: Array<{ id?: unknown; status?: unknown }> } };
    if (message.customType === "xh_bg_wake" && Array.isArray(message.details?.tasks)) {
      for (const task of message.details.tasks) {
        if (typeof task?.id === "string" && isTerminalStatus(task.status)) board.clearBgTask(task.id);
      }
    }
    if (message.customType === "background-task-notification") {
      for (const id of idsInNotification(event.message.content, board.state.activeBgTaskIds)) board.clearBgTask(id);
    }
  });

  // Token usage starts over after a compaction, and so does the "context is getting large" hint.
  pi.on("session_compact", async (_ev, ctx) => {
    board.state.isolationWarnedAtTokens = 0;
    board.persist();
    readNote(ctx);
  });
  // Changed in place: with a new list, Pi would put all system messages into one and the cached prefix would be lost.
  pi.on("context", async (event) => {
    if (note === "") return;
    for (const message of event.messages) if (message.role === "compactionSummary") message.summary += `\n\n${note}`;
  });

  const unsubscribeTerminal = pi.events?.on?.("pi-background-tasks:terminal:v1", (payload: unknown) => {
    const p = payload as { taskId?: string; id?: string; task?: { id?: string; taskId?: string } } | null;
    board.clearBgTask(String(p?.task?.id ?? p?.task?.taskId ?? p?.taskId ?? p?.id ?? ""));
  });
  const unsubscribeSubagents = pi.events?.on?.(SUBAGENT_COMPLETE_EVENT, (payload: unknown) => board.clearSubagent(completedRunId(payload)));
  // The event bus outlives a reload of the extensions.
  pi.on("session_shutdown", async () => {
    unsubscribeTerminal?.();
    unsubscribeSubagents?.();
  });

  const verifier = createTaskVerifier({
    runCommand: deps.runCommand ?? runCommandTree,
    recentResult: (command, ctx) => recentRuns.lookup(command, ctx.cwd, () => queryBgTasks(pi)),
    onPassed: (command) => recentRuns.onPassed(command, quiet()),
  });
  const syncTool = registerSyncTasksTool(pi, board, {
    parallelLimit,
    onFailures,
    onSync: () => hints.onBoardSync(),
    verifier,
    othersDone: recentRuns.othersDone,
    now,
  });

  pi.on("message_end", async (event) => {
    const message = event.message as { role?: string; stopReason?: string; errorMessage?: unknown };
    if (message?.role !== "assistant") return;
    if (message.stopReason === "error") capacity.noteError(text(message.errorMessage));
    else hints.onReply(calledTools(message), hasText(message));
  });

  pi.on("tool_call", async (event, ctx) => {
    const { toolName, toolCallId, input } = event as { toolName?: unknown; toolCallId?: unknown; input?: unknown };
    const name = text(toolName);
    const reason =
      (await fileOwnerBlock(board, name, input, ctx, () => runningWork(pi, board, ctx, gate.requestStartedAt()))) ??
      repeats.check(name, input, text(toolCallId), settings.values.repeatCallLimit);
    if (reason !== undefined) return { block: true, reason };
    hints.onCall(name, input);
    recentRuns.onCall(name, text(toolCallId), input, quiet());
  });

  pi.on("tool_execution_end", async (event) => recentRuns.onEnd(event.toolCallId));

  pi.on("tool_result", async (event, ctx) => {
    repeats.record(text(event.toolName), event.content, text(event.toolCallId), settings.values.repeatCallLimit);
    if (!NON_WORK_TOOLS.has(event.toolName)) {
      syncTool.onWork();
      if (!event.isError) gate.onWorkDone();
    }
    if (event.toolName === "subagent" && !event.isError) board.addSubagent(startedRunId(event.details));
    const job = event.details as { taskId?: string; id?: string; task?: { id?: string } } | undefined;
    const jobId = event.toolName === "bg_run" && !event.isError ? String(job?.taskId ?? job?.id ?? job?.task?.id ?? "") : "";
    if (jobId !== "") board.addBgTask(jobId);
    recentRuns.onResult(text(event.toolName), text(event.toolCallId), event.isError, jobId);
    const started = !event.isError && startByFile(board, text(event.toolName), event.input, ctx.cwd, now());
    if (started) board.persist();
    const notes = hints.collect(event.toolName, ctx);
    if (notes.length === 0 && !started) return;
    return {
      ...(notes.length > 0 ? { content: [...event.content, { type: "text" as const, text: `\n\n${notes.join("\n")}` }] } : {}),
      ...(notes.length > 0 && event.structuredContent !== undefined ? { structuredContent: event.structuredContent } : {}),
      ...(started ? { details: { ...(event.details as object | undefined), ...boardView(board, now()) } } : {}),
    };
  });

  const gate = registerSettleGate(pi, board, {
    verifier,
    maxRetries: () => settings.values.maxSettleRetries,
    parallelLimit,
    onFailures,
    now,
  });
}
