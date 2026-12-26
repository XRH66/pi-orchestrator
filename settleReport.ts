// starter-slice1/extensions/pi-orchestrator/settleReport.ts
// Texts of the settle gate: what still blocks the end of a run, for the user (Chinese) and for the model, and a
// signature that tells whether two attempts were blocked by the same thing.

import type { RunningItem } from "./runningWork.ts";
import type { TaskItem } from "./taskBoard.ts";

const SETTLE_NOTICE_MAX_CHARS = 200;

export interface SettleBlockers {
  openTasks: TaskItem[];
  failedVerifications: string[];
  /** Tool-call markup ended up in the reply text instead of being a call. */
  hasRawDsml: boolean;
}

export const isBlocked = (blockers: SettleBlockers): boolean =>
  blockers.hasRawDsml || blockers.openTasks.length > 0 || blockers.failedVerifications.length > 0;

export function buildSettleSignature({ openTasks, failedVerifications, hasRawDsml }: SettleBlockers): string {
  const open = openTasks
    .map((task) => `${task.id}:${task.status}`)
    .sort()
    .join(",");
  const verify = [...failedVerifications].sort().join("\n");
  return JSON.stringify({ open, verify, dsml: hasRawDsml });
}

const TASK_STATUS_ZH: Record<string, string> = {
  pending: "未开始",
  in_progress: "进行中",
};

function formatSettleStuckReason({ openTasks, failedVerifications, hasRawDsml }: SettleBlockers): string {
  const parts: string[] = [];
  if (openTasks.length > 0) {
    parts.push(`未完成任务 ${openTasks.length} 个：${openTasks.map((task) => `${task.title.trim() !== "" ? task.title.trim() : task.id}（${TASK_STATUS_ZH[task.status] ?? task.status}）`).join("、")}`);
  }
  if (failedVerifications.length > 0) {
    parts.push(`没通过检查 ${failedVerifications.length} 项`);
  }
  if (hasRawDsml) {
    parts.push("回复中混入了工具调用标记");
  }
  return parts.join("；");
}

/** One line for the user, at most 200 characters. */
export function formatSettleNotice(prefix: string, blockers: SettleBlockers): string {
  const reason = formatSettleStuckReason(blockers);
  const full = prefix + reason;
  if (full.length <= SETTLE_NOTICE_MAX_CHARS) return full;
  const budget = SETTLE_NOTICE_MAX_CHARS - prefix.length - 1;
  if (budget <= 0) return full.slice(0, SETTLE_NOTICE_MAX_CHARS);
  return prefix + reason.slice(0, budget) + "…";
}

/**
 * What the model is told when the gate sends it back to work. The web UI reads this text (displayParsers.ts): it shows the
 * task list and the failed checks, and leaves out lines that begin with "Next:".
 */
export function formatGateReasons({ openTasks, failedVerifications, hasRawDsml }: SettleBlockers, running: RunningItem[], advice: string[]): string {
  const reasons: string[] = [];
  if (hasRawDsml) {
    reasons.push("Raw DSML tool markup leaked in text output; reissue the tool call properly.");
  }
  if (openTasks.length > 0) {
    reasons.push(
      `Open tasks remain (${openTasks.length}): ${openTasks.map((t) => `${t.id}[${t.status}]`).join(", ")}. Complete them and update orch_sync_tasks before finishing.`,
    );
    if (running.length > 0) {
      reasons.push(`Still running in the background: ${running.map((item) => item.name).join(", ")}. If the open tasks are waiting for one of these, just end your turn; you will be woken when it ends.`);
    }
  }
  if (failedVerifications.length > 0) {
    reasons.push(`Deterministic verification failed:\n${failedVerifications.join("\n")}`);
  }
  return [...reasons, ...advice.map((line) => `Next: ${line}`)].join("\n");
}
