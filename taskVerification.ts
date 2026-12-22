// starter-slice1/extensions/pi-orchestrator/taskVerification.ts
// Checks finished tasks before a run ends: the artifact exists, and the verifyCmd exits with 0. The command was written
// by the model, so it needs the same permission as one the model runs itself.

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import { lastSessionRecord } from "./sessionRecord.ts";
import { effectiveTaskStatus, type TaskItem } from "./taskBoard.ts";
import { resolveToolPath } from "./toolPath.ts";
import { artifactIsPresent, runVerifyCommand, type RunCommand } from "./verify.ts";

export interface Verification {
  failed: string[];
  /** The authorization mode kept the commands from running; they run at a later settle. */
  commandsSkipped: boolean;
}

/** The mode permission-mode recorded in this session, or null. */
export const permissionMode = (ctx: ExtensionContext) =>
  lastSessionRecord(ctx, "xh_permission_mode", (data) => (typeof data.mode === "string" ? data.mode : null));

/**
 * verifyCmd is a shell command the model wrote, so it needs the same permission as one it runs itself (permission-mode's
 * record in this session): readonly never runs it, confirm asks first. "declined" means the user chose to skip it.
 */
async function verifyPermission(ctx: ExtensionContext, commands: string[]): Promise<"run" | "later" | "declined"> {
  const mode = permissionMode(ctx);
  if (mode === "readonly") return "later";
  if (mode !== "confirm") return "run";
  if (!ctx.hasUI || typeof ctx.ui?.confirm !== "function") return "later";
  const approved = await ctx.ui.confirm(
    "确认执行：收尾校验命令",
    `当前授权模式为「标准确认」，任务都已标为完成，收尾前要运行下面的校验命令：\n\n${commands.join("\n")}\n\n是否允许运行？不允许则跳过这次命令校验。`,
    { blockedKind: "permission", ...(ctx.signal ? { signal: ctx.signal } : {}) },
  );
  return approved ? "run" : "declined";
}

/** Returns a function that checks every finished task; it gives null when the user stopped the run meanwhile. */
export function createTaskVerifier(runCommand: RunCommand) {
  /** Commands the user was already told are not running, so each settle does not repeat the notice. */
  let skippedCommandsNotice = "";

  return async function verifyTasks(tasks: readonly TaskItem[], ctx: ExtensionContext): Promise<Verification | null> {
    const signal = ctx.signal;
    const result: Verification = { failed: [], commandsSkipped: false };
    const done = tasks.filter((t) => effectiveTaskStatus(t.status) === "done");
    const commands = done.filter((t) => t.verifyCmd).map((t) => String(t.verifyCmd));
    const permission = commands.length === 0 ? "run" : await verifyPermission(ctx, commands);
    if (permission === "later") {
      result.commandsSkipped = true;
      const key = commands.join("\n");
      if (skippedCommandsNotice !== key) {
        skippedCommandsNotice = key;
        ctx.ui?.notify?.(`按当前授权模式，${commands.length} 条收尾校验命令没有运行；切到「标准确认」或「完全访问」后，下次收尾时再校验。`, "warning");
      }
    }
    for (const t of done) {
      if (signal?.aborted) return null;
      if (t.artifactPath) {
        const resolvedArtifact = resolveToolPath(t.artifactPath, ctx.cwd);
        if (!artifactIsPresent(resolvedArtifact)) result.failed.push(`Task ${t.id} missing or empty artifact: ${resolvedArtifact}`);
      }
      if (t.verifyCmd && permission === "run") {
        const res = await runVerifyCommand(runCommand, t.verifyCmd, ctx.cwd, signal);
        if (signal?.aborted) return null;
        if (res.code !== 0) {
          const out = (res.stderr || res.stdout || "").trim().slice(0, 600);
          result.failed.push(`Task ${t.id} verifyCmd failed (exit=${res.code}, cwd=${ctx.cwd}): ${t.verifyCmd}${out ? `\n${out}` : ""}`);
        }
      }
    }
    return result;
  };
}
