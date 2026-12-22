# pi-orchestrator

> 任务编排：进度上报、任务清单核验、收尾把关与重复调用拦截。
>
> Task orchestration for Pi: progress reporting, verified task lists, settle gate and repeat-call guard.

## 功能

- `emit_progress`：模型上报当前阶段与进度。
- `orch_sync_tasks`：同步任务清单；带 `artifactPath` / `verifyCmd` 的任务会在本机真实核验（路径按会话目录解析，命令用 PowerShell 执行）。命令受 permission-mode 约束：只读规划不运行，标准确认先问。
- 收尾把关：模型想结束但还有没完成的任务时提醒它继续，同一原因连续出现两次就停止，最多重试 `maxSettleRetries` 次（默认 3）；模型在等用户回答或在等子会话时不打扰。
- 重复调用拦截：连续多次完全相同的调用且结果也相同时拦下（`repeatCallLimit`，默认 3，设 0 关闭）。
- 跟踪 `pi-background-tasks` 的后台任务：收尾前查询真实状态。有本轮启动、会自己结束的任务在跑时，不催未完成任务；开发服务器这类一直运行的不算。
- 用户不批准计划、拒绝某一步，或处于只读规划模式时，门禁不催着做完。校验中按停止会立即结束。
- 提示只在工具结果后一次性追加，不改写已有上下文，不破坏模型的前缀缓存。

## 安装

```bash
pi install git:github.com/XRH66/pi-orchestrator
```

更新：`pi update git:github.com/XRH66/pi-orchestrator`。改动见 [CHANGELOG.md](CHANGELOG.md)。

需要 Pi（`@earendil-works/pi-coding-agent`）1.10 或更高版本。在 Windows 11 x64 上开发与测试。

## 配置

设置写在 `~/.pi/agent/xh-config/pi-orchestrator.json`，下一轮对话生效，没写的用默认值：

```json
{ "values": { "maxSettleRetries": 3 } }
```

| 键 | 默认 | 取值 | 环境变量 | 说明 |
| :--- | :--- | :--- | :--- | :--- |
| `maxSettleRetries` | `3` | 1–20 | `XH_ORCH_MAX_SETTLE_RETRIES` | 收尾检查重试上限（次）。模型准备收尾时，如果还有未完成任务、验证未通过或输出格式异常，会自动要求继续检查；达到这个次数，或连续两次原因相同，就停下交给你处理。 |
| `repeatCallLimit` | `3` | 0–10 | `XH_ORCH_REPEAT_CALL_LIMIT` | 原地打转拦截阈值（次）。同一轮用户消息内，同一工具、参数相同且结果没有变化时，第 N 次调用会被拦下并提示换个做法。默认 3；可填 0（关闭）或 2–10，填 1 时按 2 处理。 |

设置文件里写了的优先于环境变量。本扩展把有效值与来源写到同目录的 `pi-orchestrator.schema.json`。

## 代码结构

| 文件 | 内容 |
| :--- | :--- |
| `index.ts` | 接 Pi 的事件，注册 `emit_progress` |
| `taskBoard.ts` | 任务清单、会话里的状态、`orch_sync_tasks` |
| `settleGate.ts`、`settleReport.ts` | 收尾把关与它的文字 |
| `taskVerification.ts`、`verify.ts` | 核验产物、运行校验命令 |
| `repeatGuard.ts` | 重复调用拦截 |
| `toolHints.ts` | 工具结果后的一次性提示 |
| `bgTasks.ts`、`sessionView.ts` | 后台任务真实状态、上一轮怎么结束的 |

## 开发与测试

用 Node.js 24 自带的测试运行器（直接运行 TypeScript，无需安装依赖）：

```bash
npm test
```

## 许可证

[MIT](LICENSE) © 2026 XRH66
