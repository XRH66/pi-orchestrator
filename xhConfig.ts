// starter-slice1/extensions/pi-orchestrator/xhConfig.ts
// 本扩展的设置项。读取、校验、写 schema 都在共用的 extensionSettings.ts。

import type { SettingOption, SettingsDefinition } from "./extensionSettings.ts";

export type Preference = "economy" | "balanced" | "fast";

export interface OrchestratorValues {
  preference: Preference;
  strongModel: string;
  maxSettleRetries: number;
  repeatCallLimit: number;
}

export const NO_SWITCH_OPTION: SettingOption = { value: "", label: "不换" };

/** “难题换用的模型”的可选项跟着当前可用的模型变，所以每次现拼。 */
export function orchestratorSettings(modelOptions: SettingOption[]): SettingsDefinition {
  return {
    extension: "pi-orchestrator",
    title: "任务编排与收尾检查",
    description: "安排任务清单、同时做几件、失败了怎么办，并在收尾时检查有没有做完。",
    items: [
      {
        key: "preference",
        label: "调度偏好",
        help: "决定同时做几件，以及多早换用更强的模型。",
        type: "enum",
        options: [
          { value: "economy", label: "省钱" },
          { value: "balanced", label: "均衡" },
          { value: "fast", label: "求快" },
        ],
        default: "balanced",
        applies: "next_turn",
        env: "XH_ORCH_PREFERENCE",
      },
      {
        key: "strongModel",
        label: "难题换用的模型",
        help: "同一项任务反复失败时临时换用，做完换回。均衡在第 2 次失败后换，求快第 1 次就换，省钱不换。",
        type: "model",
        options: modelOptions,
        default: "",
        applies: "next_turn",
        env: "XH_ORCH_STRONG_MODEL",
      },
      {
        key: "maxSettleRetries",
        label: "收尾检查重试上限（次）",
        help: "还有任务没做完或校验没通过时，自动要求继续。连续这么多次没有进展就停下交给你；有进展会重新计数，总共最多 5 倍。",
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
}
