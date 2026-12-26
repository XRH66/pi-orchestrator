// 真的跑一次检查命令：结束整棵进程树、退出码、用哪个 PowerShell。运行：node --test verify.test.mjs
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as path from "node:path";
import { test } from "node:test";
import { newRoot } from "./testKit.mjs";
import { findPowerShell, runCommandTree, runVerifyCommand } from "./verify.ts";

test("停止和超时都会连子进程一起结束，输出和退出码照常", { timeout: 60_000 }, async () => {
  const cwd = newRoot();
  const mark = path.join(cwd, "late.txt");
  // 外层起一个 3 秒后写文件的孙进程；整棵树被结束就不会有这个文件。
  const inner = `setTimeout(()=>require("fs").writeFileSync(${JSON.stringify(mark)},"x"),3000)`;
  const outer = `require("child_process").spawnSync(process.execPath,["-e",${JSON.stringify(inner)}])`;
  const ok = await runVerifyCommand(runCommandTree, "node -e \"console.log('好');process.exit(4)\"", cwd);
  assert.notEqual(ok.code, 0);
  assert.match(ok.stdout, /好/);
  const [aborted, late, missing] = await Promise.all([
    runCommandTree(process.execPath, ["-e", outer], { cwd, timeout: 30_000, signal: AbortSignal.timeout(700) }),
    runCommandTree(process.execPath, ["-e", outer], { cwd, timeout: 700 }),
    runCommandTree("没有这个程序.exe", [], { cwd, timeout: 1000 }),
  ]);
  assert.deepEqual([aborted.code, late.code, missing.code], [130, 124, 1]);
  assert.match(late.stderr, /没有结束，已停止/);
  await new Promise((resolve) => setTimeout(resolve, 3200));
  assert.equal(fs.existsSync(mark), false);
});

test("没装 PowerShell 7 时用系统自带的 powershell.exe", () => {
  const dir = newRoot();
  assert.equal(findPowerShell(dir), "powershell.exe");
  fs.writeFileSync(path.join(dir, "pwsh.exe"), "");
  assert.equal(findPowerShell(`C:\\none${path.delimiter}"${dir}"`), "pwsh.exe");
});
