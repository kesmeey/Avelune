import { fetch as proxyFetch, ProxyAgent } from "undici";

const BOT_API = "https://api.telegram.org";
const UPDATE_LIMIT = 20;
const MAX_UPDATE_BYTES = 2 * 1024 * 1024;
const MAX_REPLY_BYTES = 128 * 1024;
const REQUEST_TIMEOUT_MS = 15_000;

type Operation = "getUpdates" | "sendMessage" | "answerCallbackQuery";
type Failure = "network" | "timeout" | "response" | "rejected";

function privateTelegramId(value: string): boolean {
  const number = Number(value);
  return Number.isSafeInteger(number) && number > 0 && number < 2 ** 52 && String(number) === value;
}

/** Validate without including any part of the token in a diagnostic. */
export function telegramBotId(token: string): string {
  const match = typeof token === "string"
    ? /^([1-9]\d{0,15}):[A-Za-z0-9_-]{25,128}$/.exec(token)
    : null;
  if (!match || match[0] !== token || !privateTelegramId(match[1]))
    throw new Error("Telegram Bot Token 格式无效");
  return match[1];
}

/** Only a local HTTP/Mixed proxy is supported. Never include rejected input in errors. */
export function normalizeTelegramProxyUrl(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  const match = typeof value === "string"
    ? /^http:\/\/(127\.0\.0\.1|localhost|\[::1\]):([1-9]\d{0,4})\/?$/.exec(value)
    : null;
  if (!match || match[0] !== value || Number(match[2]) > 65535)
    throw new Error("Telegram 代理必须是带有效端口的本机 HTTP 地址，不得包含凭据、路径或查询参数");
  return `http://${match[1]}:${match[2]}`;
}

export class TelegramApiError extends Error {
  readonly operation: Operation;
  readonly statusCode?: number;
  readonly retryAfterMs?: number;
  readonly permanent: boolean;

  constructor(operation: Operation, failure: Failure, statusCode?: number, retryAfterSeconds?: number) {
    const label: Record<Failure, string> = {
      network: "网络请求失败",
      timeout: "请求超时",
      response: "返回格式无效",
      rejected: "请求被拒绝",
    };
    super(`Telegram ${operation} ${label[failure]}${statusCode ? `（${statusCode}）` : ""}`);
    this.name = "TelegramApiError";
    this.operation = operation;
    this.statusCode = statusCode;
    this.permanent = statusCode !== undefined && statusCode >= 400 && statusCode < 500
      && ![408, 425, 429].includes(statusCode);
    if (statusCode === 429 && retryAfterSeconds !== undefined && Number.isFinite(retryAfterSeconds) && retryAfterSeconds >= 0)
      this.retryAfterMs = Math.max(1, Math.min(300, retryAfterSeconds)) * 1000;
  }
}

function object(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function httpErrorCode(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 400 && value < 600 ? value : undefined;
}

function retryAfter(response: Response, payload?: Record<string, unknown>): number | undefined {
  const seconds = object(payload?.parameters)?.retry_after;
  if (typeof seconds === "number" && Number.isSafeInteger(seconds) && seconds >= 0) return seconds;
  const header = response.headers.get("retry-after");
  return header && /^\d+$/.test(header) ? Number(header) : undefined;
}

async function readJson(response: Response, limit: number, signal: AbortSignal): Promise<unknown> {
  if (!response.body) throw new Error("Missing body");
  const reader = response.body.getReader();
  const cancel = () => { void reader.cancel().catch(() => {}); };
  signal.addEventListener("abort", cancel, { once: true });
  try {
    signal.throwIfAborted();
    if (Number(response.headers.get("content-length")) > limit) throw new Error("Response too large");
    const decoder = new TextDecoder("utf-8", { fatal: true });
    let text = "";
    let bytes = 0;
    while (true) {
      const { value, done } = await reader.read();
      signal.throwIfAborted();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > limit) throw new Error("Response too large");
      text += decoder.decode(value, { stream: true });
    }
    return JSON.parse(text + decoder.decode());
  } catch (error) {
    cancel();
    throw error;
  } finally {
    signal.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
}

export class TelegramBotClient {
  readonly #token: string;
  readonly #fetch: typeof fetch;
  readonly #proxy?: ProxyAgent;

  constructor(token: string, fetchImpl = fetch, proxyUrl?: string) {
    telegramBotId(token);
    this.#token = token;
    const normalizedProxy = normalizeTelegramProxyUrl(proxyUrl);
    // The packaged dispatcher and fetch must use the same undici handler protocol.
    this.#fetch = normalizedProxy && fetchImpl === globalThis.fetch
      ? proxyFetch as unknown as typeof fetch
      : fetchImpl;
    if (normalizedProxy) {
      try { this.#proxy = new ProxyAgent(normalizedProxy); }
      catch { throw new Error("Telegram 本机代理初始化失败"); }
    }
  }

  async close(): Promise<void> {
    await this.#proxy?.destroy();
  }

  async getUpdates(offset: number | undefined, timeoutSeconds: number, signal: AbortSignal): Promise<unknown[]> {
    if (offset !== undefined && (!Number.isSafeInteger(offset) || offset < 0))
      throw new Error("Telegram 更新偏移量无效");
    if (!Number.isSafeInteger(timeoutSeconds) || timeoutSeconds < 0 || timeoutSeconds > 50)
      throw new Error("Telegram 长轮询时限无效");
    const result = await this.call("getUpdates", {
      offset, timeout: timeoutSeconds, allowed_updates: ["message", "callback_query"], limit: UPDATE_LIMIT,
    }, REQUEST_TIMEOUT_MS + timeoutSeconds * 1000, MAX_UPDATE_BYTES, signal);
    if (!Array.isArray(result) || result.length > UPDATE_LIMIT)
      throw new TelegramApiError("getUpdates", "response");
    return result;
  }

  async sendMessage(
    chatId: string,
    text: string,
    signal: AbortSignal,
    options?: { replyMarkup?: unknown },
  ): Promise<void> {
    if (typeof chatId !== "string" || !privateTelegramId(chatId))
      throw new Error("Telegram 私聊 ID 无效");
    if (typeof text !== "string" || !text.trim() || text.length > 4096)
      throw new Error("Telegram 消息长度无效");
    const message = object(await this.call("sendMessage", {
      chat_id: chatId,
      text,
      link_preview_options: { is_disabled: true },
      ...(options?.replyMarkup !== undefined ? { reply_markup: options.replyMarkup } : {}),
    }, REQUEST_TIMEOUT_MS, MAX_REPLY_BYTES, signal));
    const id = message?.message_id;
    const deliveredChatId = object(message?.chat)?.id;
    if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 0
      || typeof deliveredChatId !== "number" || !Number.isSafeInteger(deliveredChatId)
      || String(deliveredChatId) !== chatId)
      throw new TelegramApiError("sendMessage", "response");
  }

  async answerCallbackQuery(callbackQueryId: string, text?: string, signal?: AbortSignal): Promise<void> {
    if (typeof callbackQueryId !== "string" || !callbackQueryId.trim())
      throw new Error("Telegram callback_query_id 无效");
    await this.call("answerCallbackQuery", {
      callback_query_id: callbackQueryId,
      ...(text ? { text: text.slice(0, 200) } : {}),
    }, REQUEST_TIMEOUT_MS, MAX_REPLY_BYTES, signal ?? new AbortController().signal);
  }

  private async call(
    operation: Operation, payload: object, timeoutMs: number, responseLimit: number, signal: AbortSignal,
  ): Promise<unknown> {
    const deadline = AbortSignal.timeout(timeoutMs);
    const effectiveSignal = AbortSignal.any([signal, deadline]);
    let response: Response | undefined;
    try {
      effectiveSignal.throwIfAborted();
      response = await this.#fetch(`${BOT_API}/bot${this.#token}/${operation}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
        redirect: "error",
        signal: effectiveSignal,
        ...(this.#proxy ? { dispatcher: this.#proxy } : {}),
      });
      const result = object(await readJson(response, responseLimit, effectiveSignal));
      if (!response.ok || result?.ok === false) {
        const code = response.ok ? httpErrorCode(result?.error_code) : httpErrorCode(response.status);
        throw new TelegramApiError(operation, "rejected", code, retryAfter(response, result));
      }
      if (result?.ok !== true || !Object.hasOwn(result, "result"))
        throw new TelegramApiError(operation, "response");
      return result.result;
    } catch (error) {
      // A network failure or response can echo the authenticated request URL.
      // Only pass on errors with locally constructed metadata.
      if (signal.aborted) throw new DOMException("Telegram 操作已取消", "AbortError");
      if (deadline.aborted) throw new TelegramApiError(operation, "timeout");
      if (error instanceof TelegramApiError) throw error;
      if (!response) throw new TelegramApiError(operation, "network");
      const code = response.ok ? undefined : httpErrorCode(response.status);
      throw new TelegramApiError(operation, "response", code, retryAfter(response));
    }
  }
}
