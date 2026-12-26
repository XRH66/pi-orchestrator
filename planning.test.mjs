// 不碰 Pi 的纯判断：命令会不会自己结束、任务能不能同时做、上下文多大算大、能同时做几件。
import { test } from "node:test";
import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createCapacity } from "./capacity.ts";
import { contextBudget } from "./contextBudget.ts";
import { commandLifetime, logShowsServer } from "./longLived.ts";
import { describePlan, pathsOverlap, planTasks } from "./taskPlan.ts";

const LIFETIMES = {
  endless: [
    "npm run dev", "npm start", "pnpm dev", "yarn run storybook", "npm run dev:web", "npm --prefix web run dev", "npm run test:watch", "npx vite", "vite --port 3000", "vite preview",
    "next dev", "npm run build && npm start", "cd web; npm run dev", "python -m http.server 8000", "uv run --with flask python -m flask run",
    "python manage.py runserver", "uvicorn app:app --reload", "docker compose up", "docker logs -f web", "tail -f a.log", "Get-Content a.log -Wait",
    'pwsh -NoProfile -Command "npm run dev"', "cmd /c npm start", "tsc -w", "node --watch app.js", "NODE_ENV=dev nodemon app.js", "C:/tools/redis-server.exe",
  ],
  finite: [
    "npm run build:server", "npm run start-server-test", "vite build", "cargo build -p server", "npm test", "npm run build", "pytest tests/server", "docker build .",
    "tail -n 50 a.log", "tsc --noEmit", "git clone https://x/server.git", "npm ci && npm run build",
  ],
  unknown: ["node index.js", "python train.py --start-epoch 3", "docker compose up -d", "Start-Process notepad", "Start-Sleep 30", "node serve-report.mjs --out dist", ""],
};
for (const [expected, commands] of Object.entries(LIFETIMES)) {
  test(`命令判断：${expected}`, () => {
    for (const command of commands) assert.equal(commandLifetime(command), expected, command);
  });
}

test("日志开头说在监听某个地址，才算服务", () => {
  assert.equal(logShowsServer("booting\nServer listening on port 3000\n"), true);
  assert.equal(logShowsServer("  ➜  Local:   http://localhost:5173/\n"), true);
  assert.equal(logShowsServer("GET https://example.com 200\nepoch 1 started\n"), false);
  assert.equal(logShowsServer(""), false);
});

const task = (id, extra = {}) => ({ id, title: id, status: "pending", ...extra });
const ids = (list) => list.map((item) => (item.task ?? item).id);

test("依赖没做完的不能开始，做完或留有可用结果的可以", () => {
  const plan = planTasks([task("a", { status: "done" }), task("b", { after: ["a"] }), task("c", { after: ["b"] }), task("d", { status: "needs_confirm" }), task("e", { after: ["d"] })], 4);
  assert.deepEqual(ids(plan.startNow), ["b", "e"]);
  assert.deepEqual(ids(plan.waiting), ["c"]);
});

test("要改同一个文件的排队，包括文件夹和里面的文件", () => {
  const plan = planTasks([task("a", { files: ["src/ui"] }), task("b", { files: ["src\\UI\\Card.tsx"] }), task("c", { files: ["src/uikit.ts"] })], 4);
  assert.deepEqual(ids(plan.startNow), ["a", "c"]);
  assert.deepEqual(plan.queued.map(({ task: t, behind }) => [t.id, behind.id]), [["b", "a"]]);
  assert.equal(pathsOverlap("./a/b/", "A/B"), true);
  assert.equal(pathsOverlap("a/bc", "a/b"), false);
  assert.equal(pathsOverlap("", "a"), false);
});

test("同时做的数量算上已经在做的", () => {
  const plan = planTasks([task("a", { status: "in_progress" }), task("b"), task("c"), task("d")], 2);
  assert.deepEqual(ids(plan.startNow), ["b"]);
  assert.deepEqual(ids(plan.ready), ["b", "c", "d"]);
});

test("写错的依赖、互相等待、前面失败的，都直接指出", () => {
  const text = describePlan([task("a", { after: ["zz"] }), task("b", { after: ["c"] }), task("c", { after: ["b"] }), task("x", { status: "failed" }), task("y", { after: ["x"] }), task("s", { after: ["s"] })], 4).join("\n");
  assert.match(text, /Unknown ids in after: a → zz\./);
  assert.match(text, /can never start: b, c, s\./);
  assert.match(text, /did not succeed: y \(x\)/);
});

test("没写依赖也没写文件的清单，不下“可以同时做”的结论", () => {
  assert.deepEqual(describePlan([task("a"), task("b"), task("c")], 4), []);
  assert.match(describePlan([task("a", { files: ["a.ts"] }), task("b", { files: ["b.ts"] })], 4)[0], /^Can run side by side now, at most 4 at once: a, b\.$/);
});

test("两个不同的执行者正在改同一个文件，会指出来", () => {
  const running = (id, runBy) => task(id, { status: "in_progress", runBy, files: ["src/a.ts"] });
  assert.match(describePlan([running("a", "main"), running("b", "run-1")], 4)[0], /a and b both change src\/a\.ts at the same time/);
  assert.doesNotMatch(describePlan([running("a", "main"), running("b", "main")], 4).join(""), /same time/);
});

function tempRoot(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "xh-plan-"));
  for (const [name, data] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), JSON.stringify(data));
  }
  return root;
}

test("上下文提醒跟着压缩位置走，不是固定数字", () => {
  const root = tempRoot({ "settings.json": { compaction: { modelOverrides: { "deepseek/flash": { reserveTokens: 800_000 } } } } });
  const at = (contextWindow, id = "other") => contextBudget({ getContextUsage: () => ({ tokens: 1, contextWindow }), model: { provider: "deepseek", id } }, root);
  assert.deepEqual([at(1_000_000, "flash").compactAt, at(1_000_000, "flash").firstHint, at(1_000_000, "flash").repeatEvery], [200_000, 120_000, 30_000]);
  assert.equal(Math.round(at(128_000).firstHint), Math.round((128_000 - 16_384) * 0.6));
  assert.equal(at(1_000_000).firstHint, 200_000, "窗口再大也不拖到几十万才说");
  assert.equal(at(8_000).firstHint, 4_800, "窗口比保留量还小时按窗口算");
  fs.rmSync(root, { recursive: true, force: true });
});

test("同时做几件：按偏好起步，限流减半，额度快用完再降", () => {
  let now = 1_000_000;
  const usage = (percent, resetsAt = null) => ({ version: 1, providers: { p: { ok: true, windows: [{ id: "5h", percent, resetsAt }] } } });
  const root = tempRoot({ "xh-quota/usage.json": usage(80) });
  const capacity = createCapacity(root, () => now);
  assert.deepEqual(["economy", "balanced", "fast"].map((preference) => capacity.limit(preference, "none")), [2, 4, 8]);
  assert.equal(capacity.limit("balanced", "p"), 2);
  capacity.noteError("400 bad request");
  assert.equal(capacity.limit("fast", "none"), 8);
  capacity.noteError("429 Too Many Requests");
  assert.equal(capacity.limit("fast", "none"), 4);
  now += 11 * 60_000;
  assert.equal(capacity.limit("fast", "none"), 8);
  fs.writeFileSync(path.join(root, "xh-quota/usage.json"), JSON.stringify(usage(95)));
  assert.equal(capacity.limit("fast", "p"), 1);
  fs.writeFileSync(path.join(root, "xh-quota/usage.json"), JSON.stringify(usage(95, now - 1)));
  assert.equal(capacity.limit("fast", "p"), 8, "这个额度窗口已经重置");
  fs.rmSync(root, { recursive: true, force: true });
});
