# pi-orchestrator

> 任务编排：进度上报、任务清单核验、收尾把关与重复调用拦截。
>
> Task orchestration for Pi: progress reporting, verified task lists, settle gate and repeat-call guard.

## 功能

- `emit_progress`：模型上报当前阶段与进度。
- `orch_sync_tasks`：同步任务清单；带 `artifactPath` / `verifyCmd` 的任务会在本机真实核验（路径按会话目录解析，命令用 PowerShell 执行）。
- 收尾把关：模型想结束但还有没完成的任务时提醒它继续，同一原因连续出现两次就停止，最多重试 `maxSettleRetries` 次（默认 3）；模型在等用户回答或在等子会话时不打扰。
- 重复调用拦截：连续多次完全相同的调用且结果也相同时拦下（`repeatCallLimit`，默认 3，设 0 关闭）。
- 跟踪 `pi-background-tasks` 的后台任务结束通知。
- 提示只在工具结果后一次性追加，不改写已有上下文，不破坏模型的前缀缓存。

## 安装

```bash
pi install git:github.com/XRH66/pi-orchestrator
```

需要 Pi（`@earendil-works/pi-coding-agent`）1.10 或更高版本。在 Windows 11 x64 上开发与测试。

## 配置

可选配置文件 `~/.pi/agent/xh-config/pi-orchestrator.json`（`maxSettleRetries` 1–20、`repeatCallLimit`）；本扩展会把有效值与来源写到同目录的 `pi-orchestrator.schema.json`。

## 开发与测试

用 Node.js 24 自带的测试运行器（直接运行 TypeScript，无需安装依赖）：

```bash
npm test
```

## 许可证

[MIT](LICENSE) © 2026 XRH66
