// How much may run side by side. The user's preference sets the start; a provider that throttled us lately, or a quota
// that is nearly used up, lowers it.

import * as path from "node:path";
import { isPlainRecord, readJsonFile } from "./extensionSettings.ts";
import type { Preference } from "./xhConfig.ts";

const BY_PREFERENCE: Readonly<Record<Preference, number>> = { economy: 2, balanced: 4, fast: 8 };
const THROTTLE_MEMORY_MS = 10 * 60_000;
const QUOTA_LOW_PERCENT = 75;
const QUOTA_NEARLY_GONE_PERCENT = 90;
const THROTTLED = /\b(?:429|529)\b|rate.?limit|too many requests|overloaded|at capacity|high demand/i;

export interface Capacity {
  /** Remember a model error; only throttling and overload count. */
  noteError(text: string): void;
  limit(preference: Preference, provider: string | undefined): number;
}

/** Highest used share of any of this provider's quota windows, as xh-quota recorded it; null when unknown. */
export function quotaUsedPercent(piAgentRoot: string | null, provider: string | undefined, now: number): number | null {
  if (piAgentRoot === null || !provider) return null;
  try {
    const snapshot = readJsonFile(path.join(piAgentRoot, "xh-quota", "usage.json"));
    const entry = isPlainRecord(snapshot) && isPlainRecord(snapshot.providers) ? snapshot.providers[provider] : undefined;
    if (!isPlainRecord(entry) || entry.ok !== true || !Array.isArray(entry.windows)) return null;
    const used = entry.windows
      .filter((window) => isPlainRecord(window) && Number.isFinite(window.percent) && !(typeof window.resetsAt === "number" && window.resetsAt <= now))
      .map((window) => window.percent as number);
    return used.length > 0 ? Math.max(...used) : null;
  } catch {
    return null;
  }
}

export function createCapacity(piAgentRoot: string | null, now: () => number): Capacity {
  let throttledAt = -Infinity;
  return {
    noteError(text) {
      if (THROTTLED.test(text)) throttledAt = now();
    },
    limit(preference, provider) {
      const used = quotaUsedPercent(piAgentRoot, provider, now()) ?? 0;
      if (used >= QUOTA_NEARLY_GONE_PERCENT) return 1;
      let limit = BY_PREFERENCE[preference];
      if (now() - throttledAt < THROTTLE_MEMORY_MS) limit /= 2;
      if (used >= QUOTA_LOW_PERCENT) limit /= 2;
      return Math.max(1, Math.floor(limit));
    },
  };
}
