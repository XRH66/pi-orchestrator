// starter-slice1/extensions/pi-orchestrator/index.ts
// Keeps long runs on track, for @earendil-works/pi-coding-agent >= 1.10.0 (Win11 x64). This file wires Pi's events to:
//   taskBoard.ts         the task board and the orch_sync_tasks tool
//   settleGate.ts        unfinished or unverified work sends the model back (checks in taskVerification.ts and
//                        verify.ts, texts in settleReport.ts)
//   repeatGuard.ts       blocks a call that keeps repeating with the same result
//   toolHints.ts         one-shot hints on tool results
//   bgTasks.ts           which background jobs still run
//   sessionView.ts       how the last run ended

import * as os from "node:os";
import * as path from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { idsInNotification, isTerminalStatus } from "./bgTasks.ts";
import { createSettingsStore } from "./extensionSettings.ts";
import { createRepeatGuard } from "./repeatGuard.ts";
import { registerSettleGate } from "./settleGate.ts";
import { createTaskBoard, registerSyncTasksTool } from "./taskBoard.ts";
import { createToolHints } from "./toolHints.ts";
import { runCommandTree, type RunCommand } from "./verify.ts";
import { ORCHESTRATOR_SETTINGS, type OrchestratorValues } from "./xhConfig.ts";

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
  const settings = createSettingsStore<OrchestratorValues>(ORCHESTRATOR_SETTINGS, { piAgentRoot: configRoot, env, log, now });
  const board = createTaskBoard(pi);
  const repeats = createRepeatGuard();
  const hints = createToolHints(board);

  pi.on("session_start", async (_ev, ctx) => {
    settings.load();
    repeats.reset();
    board.restore(ctx);
  });
  pi.on("session_tree", async (_ev, ctx) => {
    repeats.reset();
    board.restore(ctx);
  });

  pi.on("agent_settled", async () => {
    settings.refresh();
    const hadRepeats = repeats.reset();
    if (board.resetRunCounters() || hadRepeats) board.persist();
  });

  pi.on("before_agent_start", async (event) => {
    settings.refresh();
    if (event.messageType === "user") {
      gate.onUserRequest();
      hints.onUserRequest();
      board.resetRunCounters();
      repeats.reset();
      board.persist();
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
  pi.on("session_compact", async () => {
    board.state.isolationWarnedAtTokens = 0;
    board.persist();
  });

  const unsubscribeTerminal = pi.events?.on?.("pi-background-tasks:terminal:v1", (payload: unknown) => {
    const p = payload as { taskId?: string; id?: string; task?: { id?: string; taskId?: string } } | null;
    board.clearBgTask(String(p?.task?.id ?? p?.task?.taskId ?? p?.taskId ?? p?.id ?? ""));
  });
  // The event bus outlives a reload of the extensions.
  pi.on("session_shutdown", async () => unsubscribeTerminal?.());

  pi.registerTool({
    name: "emit_progress",
    label: "Progress",
    executionMode: "parallel",
    promptSnippet: "Emit non-blocking stage progress IN PARALLEL with real work tools",
    description:
      "Emit a non-blocking stage progress update IN PARALLEL with real work tools. " +
      "Never stop a turn solely to narrate progress; always call this alongside bash/powershell/read/edit.",
    parameters: Type.Object({
      phase: Type.String({ description: "Current phase name" }),
      percent: Type.Number({ minimum: 0, maximum: 100 }),
      summary: Type.String({ maxLength: 160 }),
      next_step: Type.Optional(Type.String({ maxLength: 120 })),
    }),
    async execute(_toolCallId, params, _signal, onUpdate) {
      onUpdate?.({
        content: [{ type: "text", text: `[${params.percent}%] ${params.phase}: ${params.summary}` }],
        details: params,
      });
      pi.appendEntry("orch_progress", { ...params, ts: Date.now() });
      return { content: [{ type: "text", text: "OK" }], details: params };
    },
  });
  registerSyncTasksTool(pi, board);

  pi.on("tool_call", async (event) => {
    const { toolName, toolCallId, input } = event as { toolName?: unknown; toolCallId?: unknown; input?: unknown };
    const reason = repeats.check(text(toolName), input, text(toolCallId), settings.values.repeatCallLimit);
    if (reason !== undefined) return { block: true, reason };
    hints.countCall(toolName);
  });

  pi.on("tool_result", async (event, ctx) => {
    repeats.record(text(event.toolName), event.content, text(event.toolCallId), settings.values.repeatCallLimit);
    if (event.toolName === "bg_run" && !event.isError) {
      const details = event.details as { taskId?: string; id?: string; task?: { id?: string } } | undefined;
      board.addBgTask(String(details?.taskId ?? details?.id ?? details?.task?.id ?? ""));
    }
    const notes = hints.collect(event.toolName, ctx);
    if (notes.length === 0) return;
    return {
      content: [...event.content, { type: "text", text: `\n\n${notes.join("\n")}` }],
      ...(event.structuredContent !== undefined ? { structuredContent: event.structuredContent } : {}),
    };
  });

  const gate = registerSettleGate(pi, board, {
    runCommand: deps.runCommand ?? runCommandTree,
    maxRetries: () => settings.values.maxSettleRetries,
    now,
  });
}
