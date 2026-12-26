// What to do when the same task keeps failing: fix the cause, then change the approach, then get a second opinion, then
// ask the user. Repeating the same thing is what this prevents.

import type { TaskItem } from "./taskBoard.ts";

export function failureAdvice(task: TaskItem): string {
  const attempts = task.attempts ?? 0;
  if (attempts <= 1) return `${task.id} failed once: find the cause in its output and fix that; do not rerun it unchanged.`;
  if (attempts === 2) return `${task.id} failed twice: this approach probably does not work. Take a different one, and say in its note what you already tried.`;
  return `${task.id} failed ${attempts} times: let a read-only subagent that has not worked on it check the evidence. If that does not settle it, set needs_confirm and ask the user.`;
}
