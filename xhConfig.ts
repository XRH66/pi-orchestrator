// starter-slice1/extensions/pi-orchestrator/xhConfig.ts
// 本扩展的设置项。读取、校验、写 schema 都在共用的 extensionSettings.ts。

import type { SettingsDefinition } from "./extensionSettings.ts";

export interface OrchestratorValues {
  maxSettleRetries: number;
  repeatCallLimit: number;
}

export const ORCHESTRATOR_SETTINGS: SettingsDefinition = {
  extension: "pi-orchestrator",
  title: "任务编排与收尾检查",
  description: "跟踪任务看板；模型准备收尾时检查未完成任务和验证结果，不通过会自动要求继续检查。",
  items: [
    {
      key: "maxSettleRetries",
      label: "收尾检查重试上限（次）",
      help: "模型准备收尾时，如果还有未完成任务、验证未通过或输出格式异常，会自动要求继续检查；达到这个次数，或连续两次原因相同，就停下交给你处理。",
      type: "number",
      default: 3,
      min: 1,
      max: 20,
      step: 1,
      applies: "next_turn",
      env: "XH_ORCH_MAX_SETTLE_RETRIES",
    },
    {
      key: "repeatCallLimit",
      label: "原地打转拦截阈值（次）",
      help: "同一轮用户消息内，同一工具、参数相同且结果没有变化时，第 N 次调用会被拦下并提示换个做法。默认 3；可填 0（关闭）或 2–10，填 1 时按 2 处理。",
      type: "number",
      default: 3,
      min: 0,
      max: 10,
      step: 1,
      applies: "next_turn",
      env: "XH_ORCH_REPEAT_CALL_LIMIT",
      normalize: (value) => (Math.floor(Number(value)) === 1 ? 2 : Math.floor(Number(value))),
    },
  ],
};
