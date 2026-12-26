// The states a task can be in.

export type TaskStatus = "pending" | "in_progress" | "done" | "failed" | "needs_confirm" | "cancelled";

export const CLOSED_STATUSES = ["done", "failed", "needs_confirm", "cancelled"] as const;
const KNOWN: ReadonlySet<string> = new Set<string>(["pending", "in_progress", ...CLOSED_STATUSES]);
/** Statuses of lists from older versions. */
const FORMER: Readonly<Record<string, TaskStatus>> = { blocked: "failed", needs_followup: "needs_confirm" };

/** Stored statuses from older or newer builds are never rewritten: unknown values behave as failed. */
export function effectiveTaskStatus(status: unknown): TaskStatus {
  if (typeof status !== "string") return "failed";
  return KNOWN.has(status) ? (status as TaskStatus) : (FORMER[status] ?? "failed");
}

export const isOpenStatus = (status: unknown): boolean => ["pending", "in_progress"].includes(effectiveTaskStatus(status));
