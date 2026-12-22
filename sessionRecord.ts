// sessionRecord.ts — shared by several extensions, one identical copy each (tools/gateway/sharedCopies.test.mjs checks).
// A mode set with a command belongs to the whole session. Pi keeps it as a custom entry on the current branch, so
// reading only the branch would silently undo it when the user goes back to an earlier message.

import fs from "node:fs";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

type RecordData = Record<string, unknown>;

function recordData(entry: unknown, customType: string): RecordData | null {
  const e = entry as { type?: unknown; customType?: unknown; data?: unknown } | null;
  if (!e || e.type !== "custom" || e.customType !== customType) return null;
  return e.data && typeof e.data === "object" && !Array.isArray(e.data) ? (e.data as RecordData) : null;
}

/** The newest valid record of this type anywhere in the session, whichever branch it sits on. */
export function lastSessionRecord<T>(
  ctx: Pick<ExtensionContext, "sessionManager">,
  customType: string,
  parse: (data: RecordData) => T | null,
): T | null {
  const entries = ctx.sessionManager.getEntries();
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const data = recordData(entries[i], customType);
    const value = data === null ? null : parse(data);
    if (value !== null) return value;
  }
  return null;
}

/**
 * A fork only copies the messages up to the chosen one, so a mode set later than that is missing from the new session.
 * Returns what the session it came from had, or null when this is not a fork or nothing was set.
 */
export function recordBeforeFork<T>(event: unknown, customType: string, parse: (data: RecordData) => T | null): T | null {
  const { reason, previousSessionFile } = (event ?? {}) as { reason?: unknown; previousSessionFile?: unknown };
  if (reason !== "fork" || typeof previousSessionFile !== "string") return null;
  let lines: string[];
  try {
    lines = fs.readFileSync(previousSessionFile, "utf8").split("\n");
  } catch {
    return null;
  }
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    if (!lines[i].includes(customType)) continue;
    try {
      const data = recordData(JSON.parse(lines[i]), customType);
      const value = data === null ? null : parse(data);
      if (value !== null) return value;
    } catch {
      // A half-written line; keep looking.
    }
  }
  return null;
}
