// Which background subagents (pi-subagents) still work, asked over that extension's event interface.

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const REQUEST_EVENT = "subagents:rpc:v1:request";
const REPLY_EVENT_PREFIX = "subagents:rpc:v1:reply:";
export const SUBAGENT_COMPLETE_EVENT = "subagent:async-complete";
const QUERY_TIMEOUT_MS = 1000;
const ACTIVE_STATES: ReadonlySet<string> = new Set(["queued", "running"]);

interface StatusReply {
  success?: boolean;
  data?: { asyncSnapshot?: { runs?: Array<{ id?: unknown; state?: unknown }> } };
}

/** Ids of the runs still working, or null when nobody answers. */
export function queryActiveSubagents(pi: ExtensionAPI): Promise<string[] | null> {
  return new Promise((resolve) => {
    if (typeof pi.events?.emit !== "function") return resolve(null);
    const requestId = `xh-orchestrator-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    const finish = (ids: string[] | null) => {
      clearTimeout(timer);
      unsubscribe?.();
      resolve(ids);
    };
    const timer = setTimeout(() => finish(null), QUERY_TIMEOUT_MS);
    const unsubscribe = pi.events.on(REPLY_EVENT_PREFIX + requestId, (data: unknown) => {
      const reply = data as StatusReply | null;
      const runs = reply?.success === true ? reply.data?.asyncSnapshot?.runs : undefined;
      finish(Array.isArray(runs) ? runs.filter((run) => ACTIVE_STATES.has(String(run?.state))).map((run) => String(run.id)) : null);
    });
    pi.events.emit(REQUEST_EVENT, { version: 1, requestId, method: "status", source: { extension: "pi-orchestrator" } });
  });
}

/** The id of the run a `subagent` call started in the background, or "" when it already finished. */
export function startedRunId(details: unknown): string {
  const id = (details as { asyncId?: unknown } | null | undefined)?.asyncId;
  return typeof id === "string" ? id : "";
}

export function completedRunId(payload: unknown): string {
  const event = payload as { runId?: unknown; id?: unknown } | null;
  return typeof event?.runId === "string" ? event.runId : typeof event?.id === "string" ? event.id : "";
}
