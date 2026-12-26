// Checks behind "done": the declared artifact exists and the declared command succeeds.

import { execFile, spawn, type ChildProcess } from "node:child_process";
import * as fs from "node:fs";
import * as path from "node:path";

export const DEFAULT_VERIFY_SECONDS = 120;
export const MIN_VERIFY_SECONDS = 5;
export const MAX_VERIFY_SECONDS = 1800;
const MAX_OUTPUT_CHARS = 64 * 1024;
const TASKKILL_MS = 3_000;

export interface CommandResult {
  code: number;
  stdout?: string;
  stderr?: string;
}
export type RunCommand = (command: string, args: string[], options: { cwd: string; timeout: number; signal?: AbortSignal }) => Promise<CommandResult>;

/** A folder counts when it holds something, a file when it is not empty. */
export function artifactIsPresent(file: string): boolean {
  try {
    const stat = fs.statSync(file);
    return stat.isDirectory() ? fs.readdirSync(file).length > 0 : stat.size > 0;
  } catch {
    return false;
  }
}

/** PowerShell 7 when it is installed, otherwise the Windows PowerShell every machine has. */
export function findPowerShell(searchPath = process.env.PATH ?? process.env.Path ?? ""): string {
  const installed = searchPath.split(path.delimiter).some((dir) => {
    try {
      // lstat: the Microsoft Store version is a link that stat cannot follow.
      return dir !== "" && Boolean(fs.lstatSync(path.join(dir.replace(/^"|"$/g, ""), "pwsh.exe")));
    } catch {
      return false;
    }
  });
  return installed ? "pwsh.exe" : "powershell.exe";
}

/** Ends the command and what it started. taskkill needs Windows' WMI service; when that hangs, only the command itself ends. */
function killTree(child: ChildProcess): void {
  if (child.pid === undefined) return;
  if (process.platform === "win32") {
    execFile("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, timeout: TASKKILL_MS }, () => child.kill());
    return;
  }
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    // Already gone.
  }
}

/** Runs a command; a timeout or an abort ends everything it started. */
export const runCommandTree: RunCommand = (command, args, { cwd, timeout, signal }) =>
  new Promise((resolve) => {
    if (signal?.aborted) return resolve({ code: 130, stderr: "已停止" });
    const child = spawn(command, args, { cwd, stdio: ["ignore", "pipe", "pipe"], windowsHide: true, detached: process.platform !== "win32" });
    const output = { stdout: "", stderr: "" };
    let ended: string | null = null;
    for (const name of ["stdout", "stderr"] as const) {
      child[name].setEncoding("utf8");
      child[name].on("data", (text: string) => {
        if (output[name].length < MAX_OUTPUT_CHARS) output[name] += text;
      });
    }
    const finish = (code: number, note?: string) => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve({ code, stdout: output.stdout, stderr: note ? `${note}\n${output.stderr}`.trim() : output.stderr });
    };
    const stop = (note: string, code: number) => {
      if (ended !== null) return;
      ended = note;
      killTree(child);
      child.stdout.destroy();
      child.stderr.destroy();
      finish(code, note);
    };
    const onAbort = () => stop("已停止", 130);
    const timer = setTimeout(() => stop(`超过 ${timeout / 1000} 秒没有结束，已停止`, 124), timeout);
    signal?.addEventListener("abort", onAbort, { once: true });
    child.on("error", (error) => {
      if (ended !== null) return;
      ended = "error";
      finish(1, error.message);
    });
    // "exit", not "close": something the command left running may hold its output open.
    child.on("exit", (code) => {
      if (ended !== null) return;
      ended = "exit";
      setTimeout(() => finish(code ?? 1), 50);
    });
  });

export function runVerifyCommand(run: RunCommand, command: string, cwd: string, signal?: AbortSignal, timeoutSeconds?: number): Promise<CommandResult> {
  const seconds = Number.isFinite(timeoutSeconds) ? Math.min(Math.max(Number(timeoutSeconds), MIN_VERIFY_SECONDS), MAX_VERIFY_SECONDS) : DEFAULT_VERIFY_SECONDS;
  const options = { cwd, timeout: seconds * 1000, ...(signal ? { signal } : {}) };
  if (process.platform !== "win32") return run("sh", ["-c", command], options);
  return run(findPowerShell(), ["-NoProfile", "-NonInteractive", "-Command", command], options);
}
