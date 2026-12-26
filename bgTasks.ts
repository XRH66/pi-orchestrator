// What the settle gate needs to know about pi-background-tasks jobs: their real state from the live registry, or,
// when that extension does not answer, the structured status it left in the session branch.

import * as fs from "node:fs";
import * as path from "node:path";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { commandLifetime, logShowsServer } from "./longLived.ts";

const REQUEST_CHANNEL = "pi-background-tasks:request:v1";
const RESPONSE_CHANNEL = "pi-background-tasks:response:v1";
const QUERY_TIMEOUT_MS = 1000;
const TERMINAL_STATUSES: ReadonlySet<string> = new Set(["completed", "failed", "killed", "exited", "finished"]);
const TERMINAL_WORDS = [...TERMINAL_STATUSES].join("|");
const STATUS_TOOLS: ReadonlySet<string> = new Set(["bg_status", "bg_logs", "bg_wait", "bg_kill"]);
const LOG_HEAD_BYTES = 8 * 1024;

export interface BgTaskInfo {
  id: string;
  status: string;
  name?: string;
  command?: string;
  cwd?: string;
  outputPath?: string;
  startTime?: number;
  exitCode?: number | null;
}

export function isTerminalStatus(status: unknown): boolean {
  return typeof status === "string" && TERMINAL_STATUSES.has(status.toLowerCase());
}

/** Every job this session's registry knows, or null when nobody answers. */
export function queryBgTasks(pi: ExtensionAPI): Promise<BgTaskInfo[] | null> {
  return new Promise((resolve) => {
    if (typeof pi.events?.emit !== "function") return resolve(null);
    const requestId = `xh-orchestrator-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const finish = (tasks: BgTaskInfo[] | null) => {
      clearTimeout(timer);
      unsubscribe?.();
      resolve(tasks);
    };
    const timer = setTimeout(() => finish(null), QUERY_TIMEOUT_MS);
    const unsubscribe = pi.events.on(RESPONSE_CHANNEL, (data: unknown) => {
      const response = data as { request_id?: string; ok?: boolean; result?: { tasks?: BgTaskInfo[] } } | null;
      if (response?.request_id !== requestId) return;
      finish(response.ok === true && Array.isArray(response.result?.tasks) ? response.result.tasks : null);
    });
    pi.events.emit(REQUEST_CHANNEL, { schema_version: "pi-background-tasks.extension-request.v1", request_id: requestId, operation: "status", payload: {} });
  });
}

/** The first part of what the job printed; empty when it cannot be read. */
function logHead(task: BgTaskInfo): string {
  if (!task.outputPath) return "";
  let file: number | null = null;
  try {
    file = fs.openSync(path.resolve(task.cwd ?? ".", task.outputPath), "r");
    const buffer = Buffer.alloc(LOG_HEAD_BYTES);
    return buffer.toString("utf8", 0, fs.readSync(file, buffer, 0, LOG_HEAD_BYTES, 0));
  } catch {
    return "";
  } finally {
    if (file !== null) fs.closeSync(file);
  }
}

/** True when the model can reasonably be waiting for this job: it began in this run and will end by itself. */
export function mayBeAwaited(task: BgTaskInfo, runStartedAt: number): boolean {
  if ((task.startTime ?? Infinity) < runStartedAt) return false;
  const lifetime = commandLifetime(task.command ?? "");
  return lifetime === "finite" || (lifetime === "unknown" && !logShowsServer(logHead(task)));
}

/** Of `ids`, the jobs the branch reports as ended. Log text is never read as a status. */
export function endedInBranch(ctx: ExtensionContext, ids: string[]): string[] {
  const ended = new Set<string>();
  const wanted = new Set(ids);
  const note = (task: unknown) => {
    const item = task as { id?: unknown; status?: unknown } | null;
    if (typeof item?.id === "string" && wanted.has(item.id) && isTerminalStatus(item.status)) ended.add(item.id);
  };
  for (const entry of ctx.sessionManager.getBranch() as any[]) {
    const message = entry?.type === "message" ? entry.message : entry?.type === "custom_message" ? { ...entry, role: "custom" } : undefined;
    if (!message) continue;
    const isWake = message.role === "custom" && message.customType === "xh_bg_wake";
    const isNotification = message.role === "custom" && message.customType === "background-task-notification";
    const isStatusTool = message.role === "toolResult" && STATUS_TOOLS.has(String(message.toolName ?? ""));
    if (!isWake && !isNotification && !isStatusTool) continue;
    if (Array.isArray(message.details?.tasks)) message.details.tasks.forEach(note);
    note(message.details?.task);
    if (isNotification) for (const id of idsInNotification(message.content, ids)) ended.add(id);
  }
  return [...ended];
}

/** A notification reports one ended job in plain text. */
export function idsInNotification(content: unknown, ids: string[]): string[] {
  const text = typeof content === "string" ? content : JSON.stringify(content ?? "");
  return new RegExp(`\\b(?:${TERMINAL_WORDS})\\b`, "i").test(text) ? ids.filter((id) => text.includes(id)) : [];
}
