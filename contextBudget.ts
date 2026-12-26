// When to say that the context is getting large: relative to where this model's context is compacted, which depends on
// its window and on the user's compaction settings.

import * as path from "node:path";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { isPlainRecord, readJsonFile } from "./extensionSettings.ts";

const FALLBACK_COMPACTION_TOKENS = 200_000;
const DEFAULT_RESERVE_TOKENS = 16_384;
const FIRST_HINT_SHARE = 0.6;
const REPEAT_SHARE = 0.15;
/** Even a model with a huge window gets slower and more expensive past this. */
const FIRST_HINT_MAX_TOKENS = 200_000;

export interface ContextBudget {
  /** Tokens at which Pi compacts. */
  compactAt: number;
  firstHint: number;
  repeatEvery: number;
}

function reserveTokens(piAgentRoot: string | null, model: string): number {
  if (piAgentRoot === null) return DEFAULT_RESERVE_TOKENS;
  try {
    const settings = readJsonFile(path.join(piAgentRoot, "settings.json"));
    const compaction = isPlainRecord(settings) && isPlainRecord(settings.compaction) ? settings.compaction : {};
    const override = isPlainRecord(compaction.modelOverrides) ? compaction.modelOverrides[model] : undefined;
    const value = (isPlainRecord(override) ? override.reserveTokens : undefined) ?? compaction.reserveTokens;
    return Number.isSafeInteger(value) && value >= 0 ? value : DEFAULT_RESERVE_TOKENS;
  } catch {
    return DEFAULT_RESERVE_TOKENS;
  }
}

export function contextBudget(ctx: ExtensionContext, piAgentRoot: string | null): ContextBudget {
  const window = ctx.getContextUsage()?.contextWindow ?? 0;
  const left = window - reserveTokens(piAgentRoot, `${ctx.model?.provider}/${ctx.model?.id}`);
  // A reserve larger than the window leaves nothing sensible to measure against.
  const compactAt = window <= 0 ? FALLBACK_COMPACTION_TOKENS : left > window * 0.1 ? left : window;
  const firstHint = Math.min(compactAt * FIRST_HINT_SHARE, FIRST_HINT_MAX_TOKENS);
  return { compactAt, firstHint, repeatEvery: (firstHint * REPEAT_SHARE) / FIRST_HINT_SHARE };
}
