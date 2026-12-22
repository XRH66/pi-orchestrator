// starter-slice1/extensions/pi-orchestrator/toolHints.ts
// One-shot hints appended to tool results: batch small edits, lay out a plan, hand broad searches to a subagent. Each is
// added once to the result it follows, never to earlier messages, so the prompt prefix cache stays valid.

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { TaskBoard } from "./taskBoard.ts";

const SUBAGENT_ISOLATION_TOKENS = 120_000;
const ISOLATION_REPEAT_TOKENS = 30_000;
const FINE_GRAINED_STREAK = 6;
const PLAN_REMINDER_WORK_TOOL_CALLS = 5;
const NON_WORK_TOOL_NAMES: ReadonlySet<string> = new Set(["emit_progress", "orch_sync_tasks", "ask_user"]);

function isWorkToolName(toolName: unknown): boolean {
  return typeof toolName === "string" && !NON_WORK_TOOL_NAMES.has(toolName);
}

export interface ToolHints {
  onUserRequest(): void;
  countCall(toolName: unknown): void;
  /** Hints due after this result. */
  collect(toolName: unknown, ctx: ExtensionContext): string[];
}

export function createToolHints(board: TaskBoard): ToolHints {
  let fineGrainedHintShown = false;
  return {
    onUserRequest() {
      fineGrainedHintShown = false;
    },
    countCall(toolName) {
      if (toolName === "read" || toolName === "edit") {
        board.state.consecutiveFineGrainedOps += 1;
      } else if (toolName !== "emit_progress" && toolName !== "orch_sync_tasks") {
        board.state.consecutiveFineGrainedOps = 0;
        fineGrainedHintShown = false;
      }
      if (isWorkToolName(toolName)) board.state.workToolCallsInRun += 1;
    },
    collect(toolName, ctx) {
      const notes: string[] = [];
      if (board.state.consecutiveFineGrainedOps >= FINE_GRAINED_STREAK && !fineGrainedHintShown) {
        fineGrainedHintShown = true;
        notes.push(
          `[ORCH_HINT] ${board.state.consecutiveFineGrainedOps} consecutive fine-grained read/edit calls detected; prefer batching remaining edits via a single Python/Node script (CodeAct).`,
        );
      }
      if (
        !board.state.planReminderShown &&
        board.state.workToolCallsInRun >= PLAN_REMINDER_WORK_TOOL_CALLS &&
        board.state.tasks.length === 0 &&
        isWorkToolName(toolName)
      ) {
        board.state.planReminderShown = true;
        board.persist();
        notes.push(
          `[ORCH_HINT] ${board.state.workToolCallsInRun} real work tool calls in this run but the task board is still empty; per rule 13, call orch_sync_tasks to lay out your plan.`,
        );
      }

      const usedTokens = ctx.getContextUsage()?.tokens ?? 0;
      if (
        usedTokens >= SUBAGENT_ISOLATION_TOKENS &&
        usedTokens - board.state.isolationWarnedAtTokens >= ISOLATION_REPEAT_TOKENS
      ) {
        board.state.isolationWarnedAtTokens = usedTokens;
        board.persist();
        notes.push(
          `[ORCH_HINT] Main context at ${usedTokens} tokens (approaching 200K sweet-spot cap); delegate broad search/log inspection to subagent.`,
        );
      }
      return notes;
    },
  };
}
