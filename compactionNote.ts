// What a compaction summary loses: what the user literally said, and the task board. Both go behind the summary in every
// request. The text is worked out from the session entries alone, up to the point where the kept messages begin, so it
// is the same in every request (the provider's prompt cache stays valid), it is still there when the session is opened
// again, and the kept messages after it tell what changed since.

import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { type OrchestratorState, readBoard, type TaskItem } from "./taskBoard.ts";
import { isOpenStatus } from "./taskStatus.ts";

/** Quotes take at most this many characters, or a twentieth of a small context window. */
const QUOTES_MAX_CHARS = 12_000;
const QUOTE_MAX_CHARS = 2_000;
const QUOTE_TAIL_CHARS = 500;
/** Answers to ask_user questions; pi-web stores them as a message of its own. */
const ANSWERS_TYPE = "pi-web.ask.answers";

type Loose = Record<string, any>;

function contentText(content: unknown): string {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  return content
    .map((block) => (block?.type === "text" ? String(block.text ?? "") : block?.type === "image" ? "[image]" : ""))
    .filter((part) => part !== "")
    .join("\n")
    .trim();
}

function shorten(text: string): string {
  const chars = [...text];
  if (chars.length <= QUOTE_MAX_CHARS) return text;
  const head = chars.slice(0, QUOTE_MAX_CHARS - QUOTE_TAIL_CHARS).join("");
  return `${head}\n[… ${chars.length - QUOTE_MAX_CHARS} characters left out …]\n${chars.slice(-QUOTE_TAIL_CHARS).join("")}`;
}

/** What the user said in these entries, as it still counts: withdrawn messages are gone, replaced ones have their new text. */
function userWords(entries: readonly SessionEntry[], branch: readonly SessionEntry[]): string[] {
  const edits = new Map<string, unknown>();
  for (const entry of branch as readonly Loose[]) if (entry.type === "context_edit") edits.set(entry.targetId, entry.replacement);
  return (entries as readonly Loose[]).flatMap((entry) => {
    const said = entry.type === "message" && entry.message?.role === "user" ? entry.message.content : entry.type === "custom_message" && entry.customType === ANSWERS_TYPE ? entry.content : undefined;
    const text = contentText(edits.has(entry.id) ? edits.get(entry.id) : said);
    return said === undefined || text === "" ? [] : [text];
  });
}

/** The first message (it usually says what this is all about) and as many of the latest as fit. */
function quotes(words: readonly string[], maxChars: number): string[] {
  const texts = words.map(shorten);
  let left = maxChars - (texts[0]?.length ?? 0);
  let from = texts.length;
  while (from > 1 && texts[from - 1].length <= left) left -= texts[--from].length;
  const skipped = from - 1;
  return [...texts.slice(0, 1), ...(skipped > 0 ? [`[… ${skipped} messages in between left out …]`] : []), ...texts.slice(Math.max(from, 1))];
}

function describeTask(task: TaskItem): string {
  const facts = [
    task.after?.length ? `after ${task.after.join(", ")}` : "",
    task.files?.length ? `files ${task.files.join(", ")}` : "",
    task.runBy ? `run by ${task.runBy}` : "",
    task.verifyCmd ? `check: ${task.verifyCmd}` : "",
    task.artifactPath ? `result: ${task.artifactPath}` : "",
    task.attempts ? `failed ${task.attempts} times` : "",
    task.checkError ? `last check: ${task.checkError}` : "",
    task.note ? `note: ${task.note}` : "",
  ].filter((fact) => fact !== "");
  return `- ${task.id} [${task.status}] ${task.title}${facts.length > 0 ? ` (${facts.join("; ")})` : ""}`;
}

/** The name a background job was started with. */
function jobName(entries: readonly SessionEntry[], id: string): string {
  for (const entry of entries as readonly Loose[]) {
    const task = entry.type === "message" && entry.message?.toolName === "bg_run" ? entry.message.details?.task : undefined;
    if (task?.id === id && typeof task.name === "string") return `${id} (${task.name})`;
  }
  return id;
}

function describeBoard(state: OrchestratorState, entries: readonly SessionEntry[]): string[] {
  const open = state.tasks.filter((task) => isOpenStatus(task?.status));
  const closed = state.tasks.filter((task) => !isOpenStatus(task?.status));
  const running = [...state.activeBgTaskIds.map((id) => jobName(entries, id)), ...state.activeSubagentIds.map((id) => `subagent ${id}`)];
  return [
    ...open.map(describeTask),
    ...(closed.length > 0 ? [`- Closed: ${closed.map((task) => `${task.id} [${task.status}] ${task.title}`).join("; ")}`] : []),
    ...(state.assumptions.length > 0 ? [`- Choices made for the user so far: ${state.assumptions.join("; ")}`] : []),
    ...(running.length > 0 ? [`- Running in the background: ${running.join(", ")}`] : []),
  ];
}

/** The text to put behind the latest compaction summary of this branch; empty without a compaction. */
export function compactionNote(branch: readonly SessionEntry[], contextWindow = Infinity): string {
  const at = branch.findLastIndex((entry) => entry.type === "compaction");
  if (at < 0) return "";
  const keptFrom = branch.findIndex((entry) => entry.id === (branch[at] as Loose).firstKeptEntryId);
  const summarized = branch.slice(0, keptFrom >= 0 && keptFrom < at ? keptFrom : at);
  const words = quotes(userWords(summarized, branch), Math.min(QUOTES_MAX_CHARS, contextWindow / 20));
  const board = describeBoard(readBoard(summarized), summarized);
  const parts: string[] = [];
  if (words.length > 0) {
    parts.push(`What the user said in the summarized part, word for word, oldest first. Where the summary says something else, this counts; a later message overrides an earlier one.\n<user-words>\n${words.join("\n---\n")}\n</user-words>`);
  }
  if (board.length > 0) {
    parts.push(`The task list (orch_sync_tasks) as it stood at the end of the summarized part; the messages below may have changed it since.\n<task-list>\n${board.join("\n")}\n</task-list>`);
  }
  return parts.join("\n\n");
}
