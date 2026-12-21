// starter-slice1/extensions/pi-orchestrator/xhConfig.ts
// Batch 7 section 7.2 shared xh-config convention for the pi-orchestrator extension.
//
// - Schema:   <piAgentRoot>/xh-config/pi-orchestrator.schema.json (written by this extension, atomic)
// - Values:   <piAgentRoot>/xh-config/pi-orchestrator.json        (written by the gateway, read-only here)
// - Precedence: user values file > environment variable (if any) > default.
// - Invalid item values are ignored (with a log line) and fall through to the next source.
// - Missing or corrupt files fall back silently to environment variables and defaults.

import * as fs from "node:fs";
import * as path from "node:path";

export const XH_CONFIG_DIR_NAME = "xh-config";
export const ORCHESTRATOR_EXTENSION = "pi-orchestrator";
export const ORCHESTRATOR_TITLE = "任务编排与收尾检查";
export const ORCHESTRATOR_DESCRIPTION = "跟踪任务看板；模型准备收尾时检查未完成任务和验证结果，不通过会自动要求继续检查。";
export const ORCHESTRATOR_SCHEMA_VERSION = 1;
export const ORCHESTRATOR_VALUES_FILE = "pi-orchestrator.json";
export const ORCHESTRATOR_SCHEMA_FILE = "pi-orchestrator.schema.json";
export const MAX_SETTLE_RETRIES_DEFAULT = 3;
export const MAX_SETTLE_RETRIES_MIN = 1;
export const MAX_SETTLE_RETRIES_MAX = 20;
export const REPEAT_CALL_LIMIT_DEFAULT = 3;
export const REPEAT_CALL_LIMIT_MIN = 0;
export const REPEAT_CALL_LIMIT_MAX = 10;

export type XhConfigSource = "file" | "env" | "default";
export type XhConfigValueType = "number" | "boolean" | "enum" | "model";
export type XhConfigApplies = "next_turn" | "restart";

export interface XhConfigOption {
  value: string;
  label: string;
}

export interface XhConfigItem {
  key: string;
  label: string;
  help: string;
  type: XhConfigValueType;
  default: number | boolean | string;
  min?: number;
  max?: number;
  step?: number;
  options?: XhConfigOption[];
  applies: XhConfigApplies;
}

export interface XhConfigEffectiveEntry {
  value: number | boolean | string;
  source: XhConfigSource;
}

export interface OrchestratorValues {
  maxSettleRetries: number;
  repeatCallLimit: number;
}

export type OrchestratorEffective = Record<keyof OrchestratorValues, XhConfigEffectiveEntry>;

export interface OrchestratorConfig {
  values: OrchestratorValues;
  effective: OrchestratorEffective;
  /** Raw values object read from the user values file. */
  userValues: Record<string, unknown>;
  mtimeMs: number | null;
}

export interface OrchestratorSchema {
  extension: string;
  title: string;
  description: string;
  version: number;
  items: XhConfigItem[];
  effective: OrchestratorEffective;
  writtenAt: number;
}

export const ORCHESTRATOR_DEFAULTS: OrchestratorValues = {
  maxSettleRetries: MAX_SETTLE_RETRIES_DEFAULT,
  repeatCallLimit: REPEAT_CALL_LIMIT_DEFAULT,
};

const ORCHESTRATOR_ENV_NAMES: Record<keyof OrchestratorValues, string> = {
  maxSettleRetries: "XH_ORCH_MAX_SETTLE_RETRIES",
  repeatCallLimit: "XH_ORCH_REPEAT_CALL_LIMIT",
};

export const ORCHESTRATOR_ITEMS: readonly XhConfigItem[] = [
  {
    key: "maxSettleRetries",
    label: "收尾检查重试上限（次）",
    help: "模型准备收尾时，如果还有未完成任务、验证未通过或输出格式异常，会自动要求继续检查；达到这个次数，或连续两次原因相同，就停下交给你处理。",
    type: "number",
    default: MAX_SETTLE_RETRIES_DEFAULT,
    min: MAX_SETTLE_RETRIES_MIN,
    max: MAX_SETTLE_RETRIES_MAX,
    step: 1,
    applies: "next_turn",
  },
  {
    key: "repeatCallLimit",
    label: "原地打转拦截阈值（次）",
    help: "同一轮用户消息内，同一工具、参数相同且结果没有变化时，第 N 次调用会被拦下并提示换个做法。默认 3；可填 0（关闭）或 2–10，填 1 时按 2 处理。",
    type: "number",
    default: REPEAT_CALL_LIMIT_DEFAULT,
    min: REPEAT_CALL_LIMIT_MIN,
    max: REPEAT_CALL_LIMIT_MAX,
    step: 1,
    applies: "next_turn",
  },
];

export interface OrchestratorConfigPaths {
  configDir: string;
  valuesPath: string;
  schemaPath: string;
}

export function orchestratorConfigPaths(piAgentRoot: string): OrchestratorConfigPaths {
  const configDir = path.join(piAgentRoot, XH_CONFIG_DIR_NAME);
  return {
    configDir,
    valuesPath: path.join(configDir, ORCHESTRATOR_VALUES_FILE),
    schemaPath: path.join(configDir, ORCHESTRATOR_SCHEMA_FILE),
  };
}

export function isPlainRecord(value: unknown): value is Record<string, any> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function safeLog(log: ((message: string) => void) | undefined, message: string): void {
  try {
    if (log) log(message);
  } catch {
    // Logging must never break config loading.
  }
}

function errorMessage(err: unknown): string {
  if (err instanceof Error && typeof err.message === "string") return err.message;
  try {
    return String(err);
  } catch {
    return "unknown error";
  }
}

function statMtimeMs(filePath: string): number | null {
  try {
    return fs.statSync(filePath).mtimeMs;
  } catch {
    return null;
  }
}

/** Return null when valid, or a short reason. */
export function validateOrchestratorItemValue(item: XhConfigItem, value: unknown): string | null {
  switch (item.type) {
    case "boolean":
      return typeof value === "boolean" ? null : "必须是 true 或 false";
    case "number": {
      if (typeof value !== "number" || !Number.isFinite(value)) return "必须是有限数字";
      if (typeof item.min === "number" && value < item.min) return "不能小于 " + item.min;
      if (typeof item.max === "number" && value > item.max) return "不能大于 " + item.max;
      return null;
    }
    case "enum": {
      if (typeof value !== "string") return "必须是字符串";
      const options = Array.isArray(item.options) ? item.options : [];
      return options.some((option) => option.value === value) ? null : "不在可选项里";
    }
    case "model": {
      if (typeof value !== "string") return "必须是字符串";
      if (value === "") return null;
      const slash = value.indexOf("/");
      if (slash <= 0 || slash === value.length - 1) return "格式应为 provider/modelId";
      return null;
    }
    default:
      return "未知的配置类型";
  }
}

function parseEnvNumber(item: XhConfigItem, raw: string): unknown {
  const trimmed = raw.trim();
  if (trimmed === "") return undefined;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) ? parsed : undefined;
}

export interface ResolveOrchestratorConfigOptions {
  piAgentRoot: string;
  env?: Record<string, string | undefined>;
  log?: (message: string) => void;
}

/** Treat 1 as 2; otherwise clamp to 0 (disabled) or 2-10. */
export function normalizeRepeatCallLimit(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value)) return REPEAT_CALL_LIMIT_DEFAULT;
  const whole = Math.floor(value);
  if (whole <= REPEAT_CALL_LIMIT_MIN) return REPEAT_CALL_LIMIT_MIN;
  if (whole === 1) return 2;
  return Math.min(whole, REPEAT_CALL_LIMIT_MAX);
}

/** Resolve every configurable item from user values file > env > default. */
export function resolveOrchestratorConfig(options: ResolveOrchestratorConfigOptions): OrchestratorConfig {
  const env = options.env ?? process.env;
  const log = options.log;
  const paths = orchestratorConfigPaths(options.piAgentRoot);
  const mtimeMs = statMtimeMs(paths.valuesPath);

  let userValues: Record<string, unknown> = {};
  try {
    if (fs.existsSync(paths.valuesPath)) {
      const parsed = JSON.parse(fs.readFileSync(paths.valuesPath, "utf8"));
      if (isPlainRecord(parsed) && isPlainRecord(parsed.values)) {
        userValues = parsed.values;
      } else {
        safeLog(log, "[pi-orchestrator] config file has an unexpected shape; using fallbacks");
      }
    }
  } catch (err) {
    safeLog(log, "[pi-orchestrator] config file is unreadable or corrupt; using fallbacks: " + errorMessage(err));
    userValues = {};
  }

  const values = { ...ORCHESTRATOR_DEFAULTS } as Record<string, number | boolean | string>;
  const effective = {} as Record<string, XhConfigEffectiveEntry>;
  for (const item of ORCHESTRATOR_ITEMS) {
    let resolved: { value: number | boolean | string; source: XhConfigSource } | null = null;
    if (Object.prototype.hasOwnProperty.call(userValues, item.key)) {
      const raw = userValues[item.key];
      const reason = validateOrchestratorItemValue(item, raw);
      if (reason === null) {
        resolved = { value: raw as number | boolean | string, source: "file" };
      } else {
        safeLog(log, '[pi-orchestrator] ignore invalid setting "' + item.key + '" from user config: ' + reason);
      }
    }
    const envName = ORCHESTRATOR_ENV_NAMES[item.key as keyof OrchestratorValues];
    if (resolved === null && envName !== undefined && typeof env[envName] === "string") {
      const parsedEnv = parseEnvNumber(item, env[envName] as string);
      if (parsedEnv === undefined) {
        safeLog(log, "[pi-orchestrator] ignore invalid environment value " + envName);
      } else {
        const reason = validateOrchestratorItemValue(item, parsedEnv);
        if (reason === null) {
          resolved = { value: parsedEnv as number, source: "env" };
        } else {
          safeLog(log, "[pi-orchestrator] ignore invalid environment value " + envName + ": " + reason);
        }
      }
    }
    if (resolved === null) resolved = { value: item.default, source: "default" };
    if (item.key === "repeatCallLimit") {
      resolved = { value: normalizeRepeatCallLimit(resolved.value), source: resolved.source };
    }
    values[item.key] = resolved.value;
    effective[item.key] = { value: resolved.value, source: resolved.source };
  }

  return {
    values: values as unknown as OrchestratorValues,
    effective: effective as unknown as OrchestratorEffective,
    userValues,
    mtimeMs,
  };
}

export function buildOrchestratorSchema(config: OrchestratorConfig, writtenAt: number): OrchestratorSchema {
  const effective = {} as Record<string, XhConfigEffectiveEntry>;
  for (const item of ORCHESTRATOR_ITEMS) {
    const entry = config.effective[item.key as keyof OrchestratorEffective];
    effective[item.key] = entry
      ? { value: entry.value, source: entry.source }
      : { value: item.default, source: "default" };
  }
  return {
    extension: ORCHESTRATOR_EXTENSION,
    title: ORCHESTRATOR_TITLE,
    description: ORCHESTRATOR_DESCRIPTION,
    version: ORCHESTRATOR_SCHEMA_VERSION,
    items: ORCHESTRATOR_ITEMS.map((item) => ({ ...item })),
    effective: effective as unknown as OrchestratorEffective,
    writtenAt,
  };
}

let tmpCounter = 0;

/** Atomic JSON write (same-directory temp file + rename). Never throws; returns false and logs on failure. */
export function writeJsonFileAtomic(
  filePath: string,
  data: unknown,
  log?: (message: string) => void,
  label = "pi-orchestrator",
): boolean {
  const dir = path.dirname(filePath);
  const tmp = filePath + "." + process.pid + "." + ++tmpCounter + ".tmp";
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", "utf8");
    fs.renameSync(tmp, filePath);
    return true;
  } catch (err) {
    try {
      fs.unlinkSync(tmp);
    } catch {
      // Best-effort cleanup of the temp file.
    }
    safeLog(log, "[" + label + "] failed to write " + filePath + ": " + errorMessage(err));
    return false;
  }
}

export function writeOrchestratorSchemaAtomic(
  schemaPath: string,
  schema: OrchestratorSchema,
  log?: (message: string) => void,
): boolean {
  return writeJsonFileAtomic(schemaPath, schema, log, "pi-orchestrator");
}

/** Stat a file's mtimeMs, or null when missing/unreadable. */
export function getFileMtimeMs(filePath: string): number | null {
  return statMtimeMs(filePath);
}
