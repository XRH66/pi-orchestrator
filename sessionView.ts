// starter-slice1/extensions/pi-orchestrator/sessionView.ts
// What the session history says about how the last run ended, and the text of tool results and replies.

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

interface WaitDetails {
  approved?: unknown;
  interventionRequired?: unknown;
  subsessions?: Array<{ status?: string }>;
  completions?: unknown[];
}

/** How permission-mode begins the reason of a step the user refused. */
const DECLINED_PREFIX = "用户拒绝了本次";

export function toolResultText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.filter((block) => block?.type === "text" && typeof block.text === "string").map((block) => block.text as string).join("\n");
}

// True when the run stopped on purpose to wait for something else. The last batch of tool results tells:
// - the user must answer (ask_user, request_human_intervention, request_private_input): details.interventionRequired, the marker pi-web uses
// - child sessions are working (yield_to_subsessions): no unread notices and at least one child still working
// - the user said no to the plan or to a step; the model may have replied with a closing text since
// Any later user message or tool call means the run has moved on.
export function endedWaitingForWakeup(ctx: ExtensionContext): boolean {
  const branch = ctx.sessionManager.getBranch();
  let replied = false;
  let inBatch = false;
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i] as {
      type?: string;
      message?: { role?: string; toolName?: string; isError?: boolean; details?: WaitDetails | null; content?: unknown };
    };
    if (entry.type !== "message") continue;
    if (entry.message?.role === "assistant" && !replied && !inBatch) {
      replied = true;
      continue;
    }
    if (entry.message?.role !== "toolResult") return false;
    inBatch = true;
    const { toolName, isError, details } = entry.message;
    if (toolName === "submit_plan" && details?.approved === false) return true;
    if (isError === true && toolResultText(entry.message.content).startsWith(DECLINED_PREFIX)) return true;
    if (isError !== false || replied) continue;
    if (details?.interventionRequired === true) return true;
    if (
      toolName === "yield_to_subsessions" &&
      details?.completions?.length === 0 &&
      details.subsessions?.some((child) => child.status === "working")
    ) {
      return true;
    }
  }
  return false;
}

export function extractLastAssistantText(ctx: ExtensionContext): string {
  const branch = ctx.sessionManager.getBranch();
  for (let i = branch.length - 1; i >= 0; i--) {
    const entry = branch[i] as {
      type?: string;
      message?: { role?: string; content?: Array<{ type?: string; text?: string }> };
    };
    if (entry.type === "message" && entry.message?.role === "assistant") {
      const blocks = Array.isArray(entry.message.content) ? entry.message.content : [];
      return blocks
        .filter((b) => b.type === "text" && typeof b.text === "string")
        .map((b) => b.text)
        .join("\n");
    }
  }
  return "";
}
