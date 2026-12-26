// starter-slice1/extensions/pi-orchestrator/repeatGuard.ts
// Stops a model that keeps making the same call: consecutive identical calls with identical results are blocked once
// the limit is reached. Counting starts over with every user request and when the run settles.

import { createHash } from "node:crypto";
import { toolResultText } from "./sessionView.ts";

const REPEAT_CALL_EXEMPT_TOOLS: ReadonlySet<string> = new Set([
  "ask_user",
  "orch_sync_tasks",
  "xh_bg_expect_quiet",
]);
/** Tools that ask how background work is doing; its end starts a new turn by itself, so asking again gains nothing. */
const STATUS_TOOLS: ReadonlySet<string> = new Set(["bg_status", "bg_logs", "bg_wait", "subagent", "check_subsession"]);

function blockReason(toolName: string, times: number): string {
  const ran = `Blocked: this exact call already ran ${times === 1 ? "once" : `${times} times in a row`} with the same result.`;
  return STATUS_TOOLS.has(toolName)
    ? `${ran} Do not poll: do other work, or end your turn; you are woken when it ends.`
    : `${ran} Try a different approach or ask the user with ask_user.`;
}

interface RepeatCallProgress {
  lastHash: string | null;
  sameHashCount: number;
}

interface PendingRepeatCall {
  key: string;
  toolName: string;
}

function normalizeRepeatArguments(value: unknown): unknown {
  if (typeof value === "string") return value.trim();
  if (Array.isArray(value)) return value.map((item) => normalizeRepeatArguments(item));
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const normalized: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) {
      const entry = record[key];
      if (entry === undefined) continue;
      normalized[key] = normalizeRepeatArguments(entry);
    }
    return normalized;
  }
  return value;
}

function repeatCallKey(toolName: string, input: unknown): string {
  let canonical = "";
  try {
    const serialized = JSON.stringify(normalizeRepeatArguments(input ?? {}));
    canonical = typeof serialized === "string" ? serialized : "";
  } catch {
    canonical = "";
  }
  return toolName + "\u0000" + canonical;
}

function hashToolResultText(content: unknown): string {
  return createHash("sha256").update(toolResultText(content), "utf8").digest("hex");
}

export interface RepeatGuard {
  /** tool_call: returns the block reason when this call has already repeated itself up to the limit (0 = never). */
  check(toolName: string, input: unknown, callId: string, limit: number): string | undefined;
  /** tool_result: remember what the call returned. */
  record(toolName: string, content: unknown, callId: string, limit: number): void;
  /** Returns whether there was anything to forget. */
  reset(): boolean;
}

export function createRepeatGuard(): RepeatGuard {
  const progress = new Map<string, RepeatCallProgress>();
  const pendingById = new Map<string, PendingRepeatCall>();
  /** Calls without an id are matched to their result by tool name, oldest first. */
  const pendingNoId: PendingRepeatCall[] = [];

  function takePending(toolName: string, callId: string): PendingRepeatCall | undefined {
    const byId = pendingById.get(callId);
    if (byId) {
      pendingById.delete(callId);
      return byId;
    }
    const index = pendingNoId.findIndex((item) => item.toolName === toolName);
    if (index >= 0) return pendingNoId.splice(index, 1)[0];
    for (const [id, item] of pendingById) {
      if (item.toolName !== toolName) continue;
      pendingById.delete(id);
      return item;
    }
    return undefined;
  }

  return {
    check(toolName, input, callId, limit) {
      if (toolName === "" || limit <= 0 || REPEAT_CALL_EXEMPT_TOOLS.has(toolName)) return undefined;
      const key = repeatCallKey(toolName, input ?? {});
      const seen = progress.get(key);
      if (seen && seen.lastHash !== null && seen.sameHashCount >= limit - 1) return blockReason(toolName, seen.sameHashCount);
      // Only consecutive identical calls count: any other non-exempt call in between (edit, write,
      // a different command) may have changed the world, so rerunning afterwards is not a loop.
      for (const other of [...progress.keys()]) {
        if (other !== key) progress.delete(other);
      }
      if (callId !== "") pendingById.set(callId, { key, toolName });
      else pendingNoId.push({ key, toolName });
      return undefined;
    },
    record(toolName, content, callId, limit) {
      if (toolName === "" || REPEAT_CALL_EXEMPT_TOOLS.has(toolName)) return;
      const pending = takePending(toolName, callId);
      if (!pending || limit <= 0) return;
      const hash = hashToolResultText(content);
      const previous = progress.get(pending.key);
      if (previous && previous.lastHash === hash) previous.sameHashCount += 1;
      else progress.set(pending.key, { lastHash: hash, sameHashCount: 1 });
    },
    reset() {
      const had = progress.size > 0 || pendingById.size > 0 || pendingNoId.length > 0;
      progress.clear();
      pendingById.clear();
      pendingNoId.length = 0;
      return had;
    },
  };
}
