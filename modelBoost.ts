// Moves the session to the stronger model the user named when a task keeps failing, and back once the work is over.
// Without a named model, or with the "economy" preference, nothing happens.

import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { TaskBoard, TaskItem } from "./taskBoard.ts";
import type { OrchestratorValues, Preference } from "./xhConfig.ts";

/** Failures of one task before switching. */
const FAILURES_NEEDED: Readonly<Record<Preference, number>> = { economy: Infinity, balanced: 2, fast: 1 };
/** Leaves room for the answer: a model whose window the conversation already fills cannot take over. */
const MAX_WINDOW_SHARE = 0.8;

export interface ModelBoost {
  onFailures(tasks: readonly TaskItem[], ctx: ExtensionContext): Promise<void>;
  /** Back to the user's model; keeps it when the user chose another one meanwhile. */
  restore(ctx: ExtensionContext): Promise<void>;
}

const currentModel = (ctx: ExtensionContext): string => (ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : "");

function findModel(ctx: ExtensionContext, name: string) {
  const slash = name.indexOf("/");
  return slash > 0 ? ctx.modelRegistry.find(name.slice(0, slash), name.slice(slash + 1)) : undefined;
}

export function createModelBoost(pi: ExtensionAPI, board: TaskBoard, settings: () => OrchestratorValues, log: (message: string) => void): ModelBoost {
  async function switchTo(ctx: ExtensionContext, name: string): Promise<boolean> {
    const model = findModel(ctx, name);
    try {
      return model !== undefined && (await pi.setModel(model));
    } catch (error) {
      log(`[pi-orchestrator] 换模型失败 ${name}：${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  }

  return {
    async onFailures(tasks, ctx) {
      const { preference, strongModel } = settings();
      const task = tasks.find((item) => (item.attempts ?? 0) >= FAILURES_NEEDED[preference]);
      const from = currentModel(ctx);
      if (task === undefined || strongModel === "" || from === "" || from === strongModel || board.state.modelBoost !== null) return;
      const window = findModel(ctx, strongModel)?.contextWindow ?? 0;
      if (window > 0 && (ctx.getContextUsage()?.tokens ?? 0) > window * MAX_WINDOW_SHARE) return;
      const thinking = pi.getThinkingLevel();
      if (!(await switchTo(ctx, strongModel))) {
        ctx.ui?.notify?.(`难题换用的模型 ${strongModel} 现在用不了，继续用原来的模型。`, "warning");
        return;
      }
      board.state.modelBoost = { from, to: strongModel, thinking };
      board.persist();
      ctx.ui?.notify?.(`任务「${task.title || task.id}」${task.attempts} 次没做成，临时换用 ${strongModel}，做完换回。`, "info");
    },
    async restore(ctx) {
      const boost = board.state.modelBoost;
      if (boost === null) return;
      if (currentModel(ctx) === boost.to) {
        // Still on the borrowed model and it cannot be left now: keep the record and try again later.
        if (!(await switchTo(ctx, boost.from))) return;
        if (boost.thinking !== "") pi.setThinkingLevel(boost.thinking as Parameters<ExtensionAPI["setThinkingLevel"]>[0]);
      }
      board.state.modelBoost = null;
      board.persist();
    },
  };
}
