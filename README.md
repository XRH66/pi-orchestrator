# pi-orchestrator

> 任务编排：安排先后和并行、核验任务清单、处理失败、收尾把关、拦重复调用。
>
> Task orchestration for Pi: ordering and parallel work, verified task lists, failure handling, settle gate and repeat-call guard.

## 功能

- `orch_sync_tasks`：任务清单。每项是未开始、进行中、已完成、没做成、等你定、不做了之一；同一次请求里按编号合并，上一份已经了结、用户又提了新请求时从头列。
- 进度跟着实际动作走：改到某项名下的文件，或把它交给了正在跑的后台任务、子智能体，它就自动变成进行中，不用模型来报；标了没做成又去改它的文件，也回到进行中。
- 标完成当场检查：产物在不在、检查命令过不过，在本机真实核对（路径按会话目录解析，命令用 PowerShell 执行）。没过就退回进行中，报错回给模型。同一条命令几项共用只跑一次；模型刚跑过、之后没动过东西的认那次结果。时限超过 2 分钟的留到收尾。命令受 permission-mode 约束：只读规划不运行，标准确认留到收尾时问。
- 收尾时才通过的检查，补一条 `orch_board` 消息（`Check passed: …`），不会多跑一轮。
- 最新的整份清单放在工具结果和这些消息的 `details.orchTasks` 里给界面用，`orchAt` 是取这份清单的时间（同一步里几个调用同时跑，结果的排列不等于先后），不发给模型。
- 安排先后和并行：任务可以写明要先做完哪些（`after`）、会改哪些文件（`files`）、由谁做（`runBy`）。每次同步后告诉模型现在能做哪几项、哪几项能同时做、谁在等谁；写错的依赖直接指出。同时做几件看偏好、最近有没有被限流和额度还剩多少。
- 同一个文件只许一个在改：某项任务交给后台任务或子智能体后，它结束前主会话改不了它名下的文件。
- 失败处理：记下每项任务试过几次，按次数建议先看原因、换做法、找独立检查、问用户。可以指定一个更强的模型，反复失败时临时换用，做完换回。
- 收尾把关：还有任务没做完、或者检查过之后又改了东西而没过时，要求模型继续。有进展就重新计数；连续 `maxSettleRetries` 次没有进展、或模型根本没动手就停。模型在等用户回答、等子会话或等后台任务时不打扰。
- 重复调用拦截：连续多次完全相同的调用且结果也相同时拦下（`repeatCallLimit`，默认 3，设 0 关闭）。
- 跟踪 `pi-background-tasks` 的后台任务和 `pi-subagents` 的后台子智能体：收尾前查询真实状态。会自己结束的在跑时先等着；开发服务器这类一直运行的不算，靠命令和输出判断。
- 模型连着两次只调用工具、没给用户写一个字，就提醒它用一句话说说发现了什么、接下来做什么。子智能体里不提醒。
- 上下文提醒看当前模型的窗口和你的压缩设置，用到六成时提醒一次。
- 压缩后，把用户说过的原话（逐字，最多约 1.2 万字符）和当时的任务清单、在跑的后台任务接在摘要后面。只由会话记录算出来，每次请求都一样，重开会话也在。
- 用户不批准计划、拒绝某一步，或处于只读规划模式时，门禁不催着做完。校验中按停止会立即结束。
- 提示只追加在工具结果后，不改写已有上下文，不破坏模型的前缀缓存。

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
| `preference` | `balanced` | `economy` / `balanced` / `fast` | `XH_ORCH_PREFERENCE` | 调度偏好。决定同时做几件，以及多早换用更强的模型。 |
| `strongModel` | 空 | `provider/model` | `XH_ORCH_STRONG_MODEL` | 难题换用的模型。同一项任务反复失败时临时换用，做完换回。均衡在第 2 次失败后换，求快第 1 次就换，省钱不换。 |
| `maxSettleRetries` | `3` | 1–20 | `XH_ORCH_MAX_SETTLE_RETRIES` | 收尾检查重试上限（次）。还有任务没做完或校验没通过时，自动要求继续。连续这么多次没有进展就停下交给你；有进展会重新计数，总共最多 5 倍。 |
| `repeatCallLimit` | `3` | 0–10 | `XH_ORCH_REPEAT_CALL_LIMIT` | 原地打转拦截阈值（次）。同一轮用户消息内，同一工具、参数相同且结果没有变化时，第 N 次调用会被拦下并提示换个做法。默认 3；可填 0（关闭）或 2–10，填 1 时按 2 处理。 |

设置文件里写了的优先于环境变量。本扩展把有效值与来源写到同目录的 `pi-orchestrator.schema.json`。

## 代码结构

| 文件 | 内容 |
| :--- | :--- |
| `index.ts` | 接 Pi 的事件 |
| `taskBoard.ts`、`taskStatus.ts` | 任务清单和它在会话里的状态 |
| `taskProgress.ts` | 自动进行中、检查结果记到任务上、给界面的那一份 |
| `syncTasksTool.ts`、`taskPlan.ts` | `orch_sync_tasks`；谁能做、谁能同时做、谁在等 |
| `escalation.ts`、`modelBoost.ts` | 失败后的建议、临时换用更强的模型 |
| `capacity.ts` | 现在能同时做几件 |
| `fileOwner.ts` | 拦下对别人名下文件的修改 |
| `settleGate.ts`、`settleReport.ts` | 收尾把关与它的文字 |
| `taskVerification.ts`、`verify.ts` | 检查产物、运行检查命令 |
| `recentRuns.ts`、`commandLine.ts` | 还在进行的调用；模型刚跑过的命令不再跑一遍；认出只看不改的命令 |
| `repeatGuard.ts` | 重复调用拦截 |
| `toolHints.ts`、`contextBudget.ts` | 工具结果后的提示、上下文用到多少才提醒 |
| `compactionNote.ts` | 压缩后接在摘要后面的原话和任务清单 |
| `runningWork.ts`、`bgTasks.ts`、`subagentRuns.ts`、`longLived.ts` | 还有什么在跑、会不会自己结束 |
| `sessionView.ts`、`sessionRecord.ts` | 上一轮怎么结束的；读整个会话里记下的开关，回到前面的消息也不丢 |
| `toolPath.ts` | 按 Pi 的规则认出路径参数指的是哪个文件 |
| `xhConfig.ts`、`extensionSettings.ts` | 设置项定义、读取与校验 |
| `testKit.mjs` | 测试共用的搭场景代码 |

## 开发与测试

用 Node.js 24 自带的测试运行器（直接运行 TypeScript，无需安装依赖）：

```bash
npm test
```

## 许可证

[MIT](LICENSE) © 2026 XRH66
