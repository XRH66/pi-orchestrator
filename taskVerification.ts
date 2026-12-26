// starter-slice1/extensions/pi-orchestrator/taskVerification.ts
// Checks finished tasks: the artifact exists, and the verifyCmd exits with 0. A task is checked when it is marked done,
// and again before the run ends when something was changed since. The command was written by the model, so it needs the
// same permission as one the model runs itself.

import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { RecentResult } from "./recentRuns.ts";
import { lastSessionRecord } from "./sessionRecord.ts";
import { awaitsRecheck, type TaskItem } from "./taskBoard.ts";
import { effectiveTaskStatus } from "./taskStatus.ts";
import { resolveToolPath } from "./toolPath.ts";
import { artifactIsPresent, type CommandResult, DEFAULT_VERIFY_SECONDS, runVerifyCommand, type RunCommand } from "./verify.ts";

/** `reason` is what the model is told, `error` one line for the user. */
export type CheckResult = { id: string; result: "passed" | "skipped" } | { id: string; result: "failed"; reason: string; error: string };

export interface Verification {
  results: CheckResult[];
  /** Not checked yet (the authorization mode forbids it, or the same command still runs); a later settle does it. */
  commandsSkipped: boolean;
}

export interface CheckOptions {
  runCommand: RunCommand;
  /** What is known about a command the model just ran itself. */
  recentResult: (command: string, ctx: ExtensionContext) => Promise<RecentResult>;
  /** A command was run here and passed. */
  onPassed: (command: string) => void;
}

export interface TaskVerifier {
  /** The tasks that need not wait for the end of the run: their command asks for no permission and cannot take long. */
  checkableNow(tasks: readonly TaskItem[], ctx: ExtensionContext): TaskItem[];
  /** Checks tasks that were just marked done. One whose command still runs in the background is missing from the result. */
  checkNow(tasks: readonly TaskItem[], ctx: ExtensionContext, signal: AbortSignal | undefined): Promise<CheckResult[]>;
  /** Every finished task, before the run ends; null when the user stopped the run meanwhile. */
  checkAll(tasks: readonly TaskItem[], ctx: ExtensionContext): Promise<Verification | null>;
}

type Permission = "run" | "later" | "declined";

/** The line that says what went wrong; most tools print it somewhere in the middle. */
function errorLine(output: string, code: number): string {
  const lines = output.replace(/\x1b\[[0-9;]*m/g, "").split("\n").map((line) => line.trim()).filter((line) => line !== "");
  return lines.find((line) => /error|fail|not ok|✖|错误|失败/i.test(line)) ?? lines[0] ?? `退出码 ${code}`;
}

/** The mode permission-mode recorded in this session, or null. */
export const permissionMode = (ctx: ExtensionContext) =>
  lastSessionRecord(ctx, "xh_permission_mode", (data) => (typeof data.mode === "string" ? data.mode : null));

/**
 * verifyCmd is a shell command the model wrote, so it needs the same permission as one it runs itself (permission-mode's
 * record in this session): readonly never runs it, confirm asks first. "declined" means the user chose to skip it.
 */
async function verifyPermission(ctx: ExtensionContext, commands: string[]): Promise<Permission> {
  const mode = permissionMode(ctx);
  if (mode === "readonly") return "later";
  if (mode !== "confirm") return "run";
  if (!ctx.hasUI || typeof ctx.ui?.confirm !== "function") return "later";
  const approved = await ctx.ui.confirm(
    "确认执行：收尾检查命令",
    `当前授权模式为「标准确认」，任务都已标为完成，收尾前要运行下面的检查命令：\n\n${commands.join("\n")}\n\n是否允许运行？不允许则跳过这次检查。`,
    { blockedKind: "permission", ...(ctx.signal ? { signal: ctx.signal } : {}) },
  );
  return approved ? "run" : "declined";
}

export function createTaskVerifier({ runCommand, recentResult, onPassed }: CheckOptions): TaskVerifier {
  /** Commands the user was already told are not running, so each settle does not repeat the notice. */
  let skippedCommandsNotice = "";

  async function recentResults(tasks: readonly TaskItem[], ctx: ExtensionContext): Promise<Map<string, RecentResult>> {
    const recent = new Map<string, RecentResult>();
    for (const { verifyCmd } of tasks) if (verifyCmd && !recent.has(verifyCmd)) recent.set(verifyCmd, await recentResult(verifyCmd, ctx));
    return recent;
  }

  /** Tasks whose command cannot run now are missing from the result. A command that several tasks share runs once. */
  async function check(tasks: readonly TaskItem[], recent: Map<string, RecentResult>, permission: Permission, ctx: ExtensionContext, signal?: AbortSignal): Promise<CheckResult[] | null> {
    const results: CheckResult[] = [];
    const ran = new Map<string, CommandResult>();
    for (const task of tasks) {
      if (signal?.aborted) return null;
      const { id, artifactPath, verifyCmd } = task;
      if (!artifactPath && !verifyCmd) continue;
      const reasons: string[] = [];
      let error = "";
      let open: "later" | "declined" | null = null;
      if (artifactPath) {
        const artifact = resolveToolPath(artifactPath, ctx.cwd);
        if (!artifactIsPresent(artifact)) {
          reasons.push(`Task ${id} missing or empty artifact: ${artifact}`);
          error = `找不到 ${artifactPath}，或者它是空的`;
        }
      }
      if (verifyCmd && recent.get(verifyCmd) !== "passed") {
        if (recent.get(verifyCmd) === "running") open = "later";
        else if (permission !== "run") open = permission;
        else {
          const result = ran.get(verifyCmd) ?? (await runVerifyCommand(runCommand, verifyCmd, ctx.cwd, signal, task.verifyTimeoutSeconds));
          if (signal?.aborted) return null;
          ran.set(verifyCmd, result);
          if (result.code === 0) onPassed(verifyCmd);
          else {
            const output = (result.stderr || result.stdout || "").trim();
            error = errorLine(output, result.code);
            reasons.push(`Task ${id} verifyCmd failed (exit=${result.code}, cwd=${ctx.cwd}): ${verifyCmd}${output ? `\n${output.slice(0, 600)}` : ""}`);
          }
        }
      }
      if (reasons.length > 0) results.push({ id, result: "failed", reason: reasons.join("\n"), error });
      else if (open === null) results.push({ id, result: "passed" });
      else if (open === "declined") results.push({ id, result: "skipped" });
    }
    return results;
  }

  return {
    checkableNow(tasks, ctx) {
      const mode = permissionMode(ctx);
      const mayRun = mode !== "readonly" && mode !== "confirm";
      return tasks.filter((task) => !task.verifyCmd || (mayRun && (task.verifyTimeoutSeconds ?? 0) <= DEFAULT_VERIFY_SECONDS));
    },
    async checkNow(tasks, ctx, signal) {
      return (await check(tasks, await recentResults(tasks, ctx), "run", ctx, signal)) ?? [];
    },

    async checkAll(tasks, ctx) {
      const done = tasks.filter((task) => effectiveTaskStatus(task.status) === "done" || awaitsRecheck(task));
      const recent = await recentResults(done, ctx);
      const commands = [...recent].filter(([, result]) => result === null).map(([command]) => command);
      const permission = commands.length === 0 ? "run" : await verifyPermission(ctx, commands);
      if (permission === "later") {
        const key = commands.join("\n");
        if (skippedCommandsNotice !== key) {
          skippedCommandsNotice = key;
          ctx.ui?.notify?.(`按当前授权模式，${commands.length} 条收尾检查命令没有运行；切到「标准确认」或「完全访问」后，下次收尾时再检查。`, "warning");
        }
      }
      const results = await check(done, recent, permission, ctx, ctx.signal);
      return results && { results, commandsSkipped: permission === "later" || [...recent.values()].includes("running") };
    },
  };
}
