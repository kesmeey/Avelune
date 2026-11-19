import { readFileSync } from "node:fs";
import type { ScheduledTask } from "./tasks.ts";
import type { ModelProvider } from "./model-gateway.ts";
import { resolveCredentialRefs } from "./credential-store.ts";
import nodePath from "node:path";
import { normalizeTelegramProxyUrl } from "./telegram-client.ts";

export const TELEGRAM_CREDENTIAL_REF = "credential:telegram:bot";

export type TelegramBridgeConfig =
  | { enabled: false; proxyUrl?: string }
  | {
      enabled: true;
      userId: string;
      projectPath: string;
      additionalProjectPaths?: string[];
      mode: "research" | "coding";
      credentialRef: typeof TELEGRAM_CREDENTIAL_REF;
      proxyUrl?: string;
    };

/** 本地单用户应用配置。凭据由主服务持有，执行器固定为 pi。 */
export interface AgentConfig {
  agent: {
    /** 使用者的记忆键与身份标识（记忆按它归档；扩展用它做校验） */
    userId: string;
    /** pi 的工作目录（相对仓库根；它能自由读写的范围，注意这不是沙箱） */
    workspace?: string;
    maxConcurrent?: number;
    /** PA 单轮时限，不包含后台 CA 的执行时间。 */
    timeoutMs?: number;
    /** 本轮额外背景的字符预算，不含用户原文及 pi 自己的历史。默认 12000。 */
    maxBackgroundChars?: number;
    /** 观察到的工具调用预算；默认 100，0 关闭。 */
    maxToolCalls?: number;
    /** 相同参数、相同结果的连续工具失败阈值；默认 5，0 关闭。 */
    maxRepeatedToolFailures?: number;
    maxModelCalls?: number;
    maxTokens?: number;
    maxCost?: number;
    maxOutputTokens?: number;
  };
  gui: {
    /** 监听地址；127.0.0.1=只本机。改成 0.0.0.0 必须同时设 token */
    host?: string;
    port?: number;
    /** 访问口令（留空=不校验；局域网访问时必填） */
    token?: string;
  };
  telegramBridge?: TelegramBridgeConfig;
  delegations?: {
    worker?: string;
    /** direct（默认）：CA 直接在原项目修改；worktree：隔离树 + 回写。 */
    mode?: "direct" | "worktree";
    timeoutMs?: number;
    maxTimeoutMs?: number;
    idleWarningMs?: number;
    pollIntervalMs?: number;
    startupTimeoutMs?: number;
    maxConcurrent?: number;
    reviewTimeoutMs?: number;
  };
  pi: {
    providers?: ModelProvider[];
    persistent?: boolean;
    idleMs?: number;
    transport?: "json" | "rpc";
    command: string;
    args: string[];
    thinking: string;
    tavilyKey?: string;
    aliyunKey?: string;
    aliyunBaseUrl?: string;
    defaultModel?: string;
    models?: Record<string, string>;
  };
  memory?: {
    windowMs?: number;
    summarizeMinBytes?: number;
    /** 上下文窗口 token 数（默认 128k；压缩判定是 文件字节÷3 的粗估） */
    contextWindow?: number;
    /** 会话累积到窗口的这个比例就归档压缩（默认 0.8） */
    compressAt?: number;
    /** 每轮注入长期记忆的字符上限（默认 800） */
    maxInjectChars?: number;
    /** 注入的相关度门槛：问题词组被记忆条目覆盖的比例（0-1，默认 0.2） */
    minRelevanceScore?: number;
    /** 记忆画像缓存有效期（秒，默认 300=5 分钟；TTL 内不发请求） */
    cacheTtlSeconds?: number;
  };
  files?: {
    maxTextChars?: number;
    maxTotalChars?: number;
    pdftotext?: string;
  };
  web?: {
    maxTextChars?: number;
  };
  video?: {
    enabled?: boolean;
    ytDlp?: string;
    proxy?: string;
    maxDurationSec?: number;
    maxTranscriptChars?: number;
    timeoutMs?: number;
    summaryTimeoutMs?: number;
    keepArtifacts?: boolean;
  };
  tasks?: ScheduledTask[];
}

function loadTelegramBridge(value: unknown): TelegramBridgeConfig | undefined {
  if (value === undefined) return undefined;
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("telegramBridge 必须为对象");
  const { enabled, userId, projectPath, additionalProjectPaths, mode, credentialRef, proxyUrl: rawProxy } = value as Record<string, unknown>;
  const proxyUrl = normalizeTelegramProxyUrl(rawProxy);
  if (enabled === false) return { enabled: false, ...(proxyUrl ? { proxyUrl } : {}) };
  if (enabled !== true) throw new Error("telegramBridge.enabled 必须为布尔值");
  const fields = new Set(["enabled", "userId", "projectPath", "additionalProjectPaths", "mode", "credentialRef", "proxyUrl"]);
  if (Object.keys(value).some((key) => !fields.has(key)))
    throw new Error("telegramBridge 包含未知字段。Bot Token 通过 telegram:setup 保存");
  if (
    typeof userId !== "string" ||
    !/^[1-9][0-9]{0,15}$/.test(userId) ||
    String(Number(userId)) !== userId ||
    Number(userId) >= 2 ** 52
  )
    throw new Error("telegramBridge.userId 必须为正整数形式的 Telegram 用户 ID 字符串");
  if (
    typeof projectPath !== "string" || !projectPath.trim() ||
    projectPath.length > 4096 || projectPath.includes("\0")
  )
    throw new Error("telegramBridge.projectPath 必须指定固定的项目目录");
  if (mode !== undefined && mode !== "research" && mode !== "coding")
    throw new Error("telegramBridge.mode 只能是 research 或 coding");
  if (additionalProjectPaths !== undefined && (!Array.isArray(additionalProjectPaths)
    || additionalProjectPaths.length > 15 || additionalProjectPaths.some(value => typeof value !== "string"
      || !value.trim() || value.length > 4096 || value.includes("\0"))))
    throw new Error("telegramBridge.additionalProjectPaths 必须为最多 15 个非空目录字符串");
  if (credentialRef !== undefined && credentialRef !== TELEGRAM_CREDENTIAL_REF)
    throw new Error("telegramBridge.credentialRef 必须为 credential:telegram:bot");
  return {
    enabled: true,
    userId,
    projectPath: projectPath.trim(),
    ...(additionalProjectPaths === undefined ? {} : { additionalProjectPaths: additionalProjectPaths.map(value => value.trim()) }),
    mode: mode ?? "research",
    credentialRef: TELEGRAM_CREDENTIAL_REF,
    ...(proxyUrl ? { proxyUrl } : {}),
  };
}

export function loadConfig(path: string): AgentConfig {
  const raw = JSON.parse(readFileSync(path, "utf8"));
  delete raw.telegram;
  delete raw.notion;
  const telegramBridge = loadTelegramBridge(raw.telegramBridge);
  if (telegramBridge) raw.telegramBridge = telegramBridge;
  if (raw.delegations) {
    raw.delegations.worker = "pi";
    delete raw.delegations.qqBridgeDir;
  }
  const cfg = resolveCredentialRefs(nodePath.dirname(path), raw) as AgentConfig;
  if (!cfg.agent?.userId)
    throw new Error(
      `config ${path}: agent.userId 缺失（用作记忆归档与身份校验的键）`,
    );
  if (!cfg.pi?.command)
    throw new Error(
      `config ${path}: pi.command 缺失（启动 pi 的命令，如 node）`,
    );
  if (!Array.isArray(cfg.pi?.args))
    throw new Error(`config ${path}: pi.args 缺失（pi CLI 的路径与参数）`);
  if (
    cfg.gui?.host &&
    cfg.gui.host !== "127.0.0.1" &&
    cfg.gui.host !== "localhost" &&
    !cfg.gui.token
  ) {
    throw new Error(
      `config ${path}: gui.host 不是本机地址（${cfg.gui.host}）却没有设 gui.token——那等于把有 shell 权限的 agent 开放给整个网段`,
    );
  }
  const positive = (name: string, value: number | undefined) => {
    if (value !== undefined && (!Number.isSafeInteger(value) || value <= 0))
      throw new Error(`config ${path}: ${name} 必须为正整数`);
  };
  positive("agent.timeoutMs", cfg.agent.timeoutMs);
  positive("agent.maxConcurrent", cfg.agent.maxConcurrent);
  for (const key of ["maxModelCalls", "maxTokens", "maxOutputTokens"] as const)
    if (
      cfg.agent[key] !== undefined &&
      (!Number.isSafeInteger(cfg.agent[key]) || cfg.agent[key]! < 0)
    )
      throw new Error(`config ${path}: ${key} 必须为非负整数`);
  if (
    cfg.agent.maxCost !== undefined &&
    (!Number.isFinite(cfg.agent.maxCost) || cfg.agent.maxCost < 0)
  )
    throw new Error(`config ${path}: maxCost 必须为非负数`);
  positive("agent.maxBackgroundChars", cfg.agent.maxBackgroundChars);
  if (
    cfg.agent.maxBackgroundChars !== undefined &&
    cfg.agent.maxBackgroundChars < 2
  )
    throw new Error(`config ${path}: agent.maxBackgroundChars 至少为 2`);
  for (const field of ["maxToolCalls", "maxRepeatedToolFailures"] as const) {
    const value = cfg.agent[field];
    if (value !== undefined && (!Number.isSafeInteger(value) || value < 0))
      throw new Error(`config ${path}: agent.${field} 必须是非负整数`);
  }
  positive("memory.cacheTtlSeconds", cfg.memory?.cacheTtlSeconds);
  for (const field of [
    "timeoutMs",
    "maxTimeoutMs",
    "idleWarningMs",
    "pollIntervalMs",
    "startupTimeoutMs",
    "maxConcurrent",
    "reviewTimeoutMs",
  ] as const) {
    positive(`delegations.${field}`, cfg.delegations?.[field]);
  }
  // 未显式设 timeoutMs 时不比较：默认 1h 由 DelegationManager 按 maxTimeoutMs 自动 clamp。
  if (
    cfg.delegations?.timeoutMs !== undefined &&
    cfg.delegations.timeoutMs > (cfg.delegations.maxTimeoutMs ?? 14_400_000)
  ) {
    throw new Error(
      `config ${path}: delegations.timeoutMs 不能大于 maxTimeoutMs`,
    );
  }
  if (
    cfg.delegations?.mode !== undefined &&
    !["direct", "worktree"].includes(cfg.delegations.mode)
  ) {
    throw new Error(
      `config ${path}: delegations.mode 只能是 direct 或 worktree`,
    );
  }
  return cfg;
}
