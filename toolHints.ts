// Hints appended to tool results: tell the user what is going on, batch small steps, lay out a plan, hand further reading to
// a subagent. Each is added to the result it follows, never to earlier messages, so the prompt prefix cache stays valid.

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { contextBudget, type ContextBudget } from "./contextBudget.ts";
import type { TaskBoard } from "./taskBoard.ts";

const SINGLE_STEP_STREAK = 6;
const SILENT_REPLIES = 2;
const SPEAK_HINT =
  "[The user has seen nothing from you for a while. Begin your next message with one short sentence in the user's language: what you found, and what you do next. Then go on with your tool calls in that same message.]";
const PLAN_CHANGED_FILES = 3;
const PLAN_REPLIES_SINCE_CHANGE = 8;
/** Tools that talk about the work instead of doing it. */
export const NON_WORK_TOOLS: ReadonlySet<string> = new Set(["orch_sync_tasks", "ask_user"]);
const FILE_TOOLS: ReadonlySet<string> = new Set(["edit", "write"]);

export interface ToolHints {
  onUserRequest(): void;
  /** The tools one reply of the model calls, and whether it also wrote something for the user. */
  onReply(toolNames: string[], spoke: boolean): void;
  onCall(toolName: string, input: unknown): void;
  onBoardSync(): void;
  /** Hints due after this result. */
  collect(toolName: string, ctx: ExtensionContext): string[];
}

/** `watched`: someone reads what the model writes; not so in a subagent. */
export function createToolHints(board: TaskBoard, piAgentRoot: string | null, watched = true): ToolHints {
  /** Replies in a row that called tools without a word to the user. */
  let silentReplies = 0;
  /** Replies in a row that made one lone read or edit. */
  let singleSteps = 0;
  let singleStepHintShown = false;
  // Evidence that this request takes several steps.
  let changedFiles = new Set<string>();
  let backgroundJobs = 0;
  /** Replies with work since the first change; reading up beforehand is no sign of many steps. */
  let repliesSinceChange = 0;
  let planSettled = false;
  let budget: { model: string; value: ContextBudget } | null = null;

  function needsPlan(): boolean {
    if (planSettled || board.openTasks().length > 0) return false;
    if (changedFiles.size >= PLAN_CHANGED_FILES || backgroundJobs >= 2) return true;
    return (backgroundJobs > 0 && changedFiles.size > 0) || repliesSinceChange >= PLAN_REPLIES_SINCE_CHANGE;
  }

  function contextHint(ctx: ExtensionContext): string | null {
    const used = ctx.getContextUsage()?.tokens ?? 0;
    if (used === 0) return null;
    const model = `${ctx.model?.provider}/${ctx.model?.id}`;
    if (budget?.model !== model) budget = { model, value: contextBudget(ctx, piAgentRoot) };
    const { compactAt, firstHint, repeatEvery } = budget.value;
    if (used < firstHint || used - board.state.isolationWarnedAtTokens < repeatEvery) return null;
    board.state.isolationWarnedAtTokens = used;
    board.persist();
    return `[ORCH_HINT] Main context at ${used} tokens, compacted at ${Math.round(compactAt)}; if a lot of reading is still ahead, hand it to a read-only subagent and keep only its conclusions.`;
  }

  return {
    onUserRequest() {
      silentReplies = 0;
      singleSteps = 0;
      singleStepHintShown = false;
      changedFiles = new Set();
      backgroundJobs = 0;
      repliesSinceChange = 0;
      planSettled = false;
      budget = null;
    },
    onReply(toolNames, spoke) {
      if (spoke) silentReplies = 0;
      else if (toolNames.length > 0) silentReplies += 1;
      const work = toolNames.filter((name) => !NON_WORK_TOOLS.has(name));
      if (work.length === 0) return;
      if (changedFiles.size + backgroundJobs > 0) repliesSinceChange += 1;
      if (work.length === 1 && (work[0] === "read" || work[0] === "edit")) singleSteps += 1;
      else {
        singleSteps = 0;
        singleStepHintShown = false;
      }
    },
    onCall(toolName, input) {
      const args = input as { path?: unknown; file_path?: unknown } | null | undefined;
      const file = args?.path ?? args?.file_path;
      if (FILE_TOOLS.has(toolName) && typeof file === "string") changedFiles.add(file.replaceAll("\\", "/").toLowerCase());
      if (toolName === "bg_run") backgroundJobs += 1;
    },
    onBoardSync() {
      planSettled = true;
    },
    collect(toolName, ctx) {
      if (NON_WORK_TOOLS.has(toolName)) return [];
      const notes: string[] = [];
      if (watched && silentReplies >= SILENT_REPLIES) {
        silentReplies = 0;
        notes.push(SPEAK_HINT);
      }
      if (singleSteps >= SINGLE_STEP_STREAK && !singleStepHintShown) {
        singleStepHintShown = true;
        notes.push(`[ORCH_HINT] ${singleSteps} replies in a row made one lone read or edit; send independent calls together in one reply, or do repetitive edits with one script.`);
      }
      if (needsPlan()) {
        planSettled = true;
        notes.push("[ORCH_HINT] This request has grown into several steps without a task board; call orch_sync_tasks to lay out what is done and what is left.");
      }
      const context = contextHint(ctx);
      if (context !== null) notes.push(context);
      return notes;
    },
  };
}
