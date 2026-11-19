import { AsyncLocalStorage } from "node:async_hooks";
import { performance } from "node:perf_hooks";

export interface ToolFailure {
  category:
    | "validation"
    | "permission"
    | "rate_limit"
    | "network"
    | "timeout"
    | "cancelled"
    | "upstream"
    | "protocol"
    | "limit";
  code: string;
  retryable: boolean;
  outcome: "not_started" | "failed" | "unknown";
  safe_message: string;
  attempts?: number;
  status?: number;
  retry_after_ms?: number;
  tool?: string;
  call_id?: string;
}

/** Only safe, fixed messages enter the model's error channel. Never include response bodies, URLs or causes. */
export class ToolHttpError extends Error {
  readonly details: ToolFailure;
  constructor(details: ToolFailure) {
    details = { ...details };
    if (details.outcome === "unknown" && !details.safe_message.includes("不要"))
      details.safe_message += "结果未知，请先查询现状，不要直接重发。";
    // pi already associates the exception with its tool_call_id. Keep failure text stable for loop detection.
    const { call_id: _callId, ...stable } = details;
    super(JSON.stringify({ ok: false, error: stable }));
    this.name = "ToolHttpError";
    this.details = details;
  }
}

interface Scope {
  signal: AbortSignal;
  deadline: number;
  tool: string;
  callId: string;
  confirmedWrites: number;
}
const scopes = new AsyncLocalStorage<Scope>();
export const currentToolSignal = (): AbortSignal | undefined =>
  scopes.getStore()?.signal;
export const currentToolCallId = (): string | undefined =>
  scopes.getStore()?.callId;
export function toolError(
  category: ToolFailure["category"],
  code: string,
  message: string,
  extra: Partial<ToolFailure> = {},
): ToolHttpError {
  const scope = scopes.getStore();
  return new ToolHttpError({
    category,
    code,
    retryable: false,
    outcome: "not_started",
    safe_message: message,
    ...(scope ? { tool: scope.tool, call_id: scope.callId } : {}),
    ...extra,
  });
}

export async function withToolScope<T>(
  tool: string,
  callId: string,
  signal: AbortSignal | undefined,
  action: () => Promise<T>,
  timeoutMs = 20_000,
): Promise<T> {
  const controller = new AbortController();
  const cancel = () =>
    controller.abort(
      signal?.reason instanceof ToolHttpError
        ? signal.reason
        : toolError("cancelled", "CANCELLED", "工具调用已取消。"),
    );
  if (signal?.aborted) cancel();
  else signal?.addEventListener("abort", cancel, { once: true });
  const timer = setTimeout(
    () =>
      controller.abort(
        toolError("timeout", "DEADLINE", "工具调用总时间预算已耗尽。"),
      ),
    timeoutMs,
  );
  const scope = {
    signal: controller.signal,
    deadline: performance.now() + timeoutMs,
    tool,
    callId,
    confirmedWrites: 0,
  };
  try {
    return await scopes.run(scope, async () => {
      scope.signal.throwIfAborted();
      try {
        return await action();
      } catch (error) {
        if (scope.confirmedWrites > 0) {
          const fields =
            error instanceof ToolHttpError
              ? error.details
              : { category: "upstream" as const, code: "PARTIAL_WRITE" };
          throw toolError(
            fields.category,
            fields.code,
            "部分写入已确认，但整个操作尚未确认完成；先查询现状，不要直接重发。",
            {
              ...fields,
              safe_message:
                "部分写入已确认，但整个操作尚未确认完成；先查询现状，不要直接重发。",
              outcome: "unknown",
              retryable: false,
            },
          );
        }
        throw error;
      }
    });
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", cancel);
    controller.abort();
  }
}

/** The third execute argument is pi's cancellation signal. Each parallel tool gets its own scope. */
export function scopedTool<
  T extends {
    name: string;
    execute: (
      id: string,
      params: Record<string, unknown>,
      signal?: AbortSignal,
    ) => Promise<any>;
  },
>(tool: T, timeoutMs = 20_000): T {
  return {
    ...tool,
    execute: (
      id: string,
      params: Record<string, unknown>,
      signal?: AbortSignal,
    ) =>
      withToolScope(
        tool.name,
        id,
        signal,
        () => tool.execute(id, params, signal),
        timeoutMs,
      ),
  };
}

export function abortable<T>(
  work: Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => {
      cleanup();
      reject(signal.reason);
    };
    const cleanup = () => signal.removeEventListener("abort", abort);
    work.then(
      (value) => {
        cleanup();
        resolve(value);
      },
      (error) => {
        cleanup();
        reject(error);
      },
    );
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
  });
}

export async function toolDelay(ms: number): Promise<void> {
  const signal = currentToolSignal();
  signal?.throwIfAborted();
  await new Promise<void>((resolve, reject) => {
    const done = () => {
      signal?.removeEventListener("abort", abort);
      resolve();
    };
    const timer = setTimeout(done, ms);
    const abort = () => {
      clearTimeout(timer);
      signal?.removeEventListener("abort", abort);
      reject(signal?.reason);
    };
    signal?.addEventListener("abort", abort, { once: true });
  });
}

export function retryAfterMs(
  value: string | null,
  now = Date.now(),
): number | undefined {
  if (!value?.trim()) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(value.trim())) {
    const ms = Number(value) * 1000;
    return Number.isFinite(ms) ? ms : undefined;
  }
  if (!/^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), /i.test(value.trim()))
    return undefined;
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - now) : undefined;
}

export interface JsonRequestOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: unknown;
  /** Explicitly mark POST searches/queries safe. Mutations must never use this option. */
  replay?: "safe" | "unsafe";
  maxBytes?: number;
  timeoutMs?: number;
  maxAttempts?: number;
}
const NETWORK_CODES = new Set([
  "ECONNRESET",
  "ECONNREFUSED",
  "ECONNABORTED",
  "EPIPE",
  "ETIMEDOUT",
  "ENETUNREACH",
  "EHOSTUNREACH",
  "ENOTFOUND",
  "EAI_AGAIN",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_SOCKET",
]);
function networkCode(error: unknown): string | undefined {
  let fallback: string | undefined;
  for (
    let depth = 0;
    error && typeof error === "object" && depth < 4;
    depth++
  ) {
    const value = error as { code?: string; cause?: unknown; message?: string };
    if (value.code && NETWORK_CODES.has(value.code)) return value.code;
    if (value.message === "fetch failed") fallback = "FETCH_FAILED";
    error = value.cause;
  }
  return fallback;
}

async function boundedBody(
  response: Response,
  signal: AbortSignal,
  maxBytes: number,
): Promise<string> {
  if (Number(response.headers.get("content-length")) > maxBytes) {
    void response.body?.cancel().catch(() => {});
    throw toolError("limit", "RESPONSE_TOO_LARGE", "服务响应超过大小上限。", {
      outcome: "failed",
    });
  }
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const chunk = await abortable(reader.read(), signal);
      if (chunk.done) return Buffer.concat(chunks, size).toString("utf8");
      size += chunk.value.byteLength;
      if (size > maxBytes)
        throw toolError(
          "limit",
          "RESPONSE_TOO_LARGE",
          "服务响应超过大小上限。",
          { outcome: "failed" },
        );
      chunks.push(chunk.value);
    }
  } finally {
    void reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

/** One retry owner, one total deadline including backoff and response reading. No write replay on uncertain outcomes. */
export async function requestToolJson<T>(
  url: string,
  options: JsonRequestOptions = {},
): Promise<T> {
  if (!scopes.getStore())
    return withToolScope(
      "http",
      "request",
      undefined,
      () => requestToolJson<T>(url, options),
      options.timeoutMs ?? 20_000,
    );
  const scope = scopes.getStore()!;
  const method = (options.method ?? "GET").toUpperCase();
  const safe =
    options.replay === "safe" ||
    (options.replay !== "unsafe" && ["GET", "HEAD"].includes(method));
  const maxAttempts = Math.min(4, Math.max(1, options.maxAttempts ?? 3));
  const body =
    options.body === undefined ? undefined : JSON.stringify(options.body);
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    scope.signal.throwIfAborted();
    let response: Response | undefined;
    let sent = false;
    let error: ToolHttpError;
    try {
      sent = true;
      const pending = fetch(url, {
        method,
        headers: options.headers,
        body,
        redirect: "error",
        signal: scope.signal,
      });
      // A custom transport that resolves after cancellation must not leave a response body open.
      void pending.then(
        (late) => {
          if (scope.signal.aborted) void late.body?.cancel().catch(() => {});
        },
        () => {},
      );
      response = await abortable(pending, scope.signal);
      const raw = await boundedBody(
        response,
        scope.signal,
        options.maxBytes ?? 3 * 1024 * 1024,
      );
      let data: unknown;
      try {
        data = JSON.parse(raw);
      } catch {
        if (response.ok)
          throw toolError(
            "protocol",
            "INVALID_JSON",
            "服务未返回有效 JSON，不能确认操作结果。",
            { outcome: safe ? "failed" : "unknown" },
          );
        data = {}; // HTTP error classification must also work for HTML proxy/server errors.
      }
      if (response.ok) {
        if (data === null || typeof data !== "object" || Array.isArray(data))
          throw toolError(
            "protocol",
            "INVALID_RESULT",
            "服务返回的结果结构无效。",
            { outcome: safe ? "failed" : "unknown" },
          );
        if (!safe) scope.confirmedWrites++;
        return data as T;
      }
      const status = response.status;
      const reason =
        data && typeof data === "object"
          ? (data as { additional_data?: { rate_limit_reason?: string } })
              .additional_data?.rate_limit_reason
          : undefined;
      const limited = status === 429 && reason !== "public_api_request_blocked";
      const transient = [500, 502, 503, 504, 529].includes(status);
      const category =
        status === 401 ||
        status === 403 ||
        reason === "public_api_request_blocked"
          ? "permission"
          : limited
            ? "rate_limit"
            : transient
              ? "upstream"
              : "validation";
      error = toolError(
        category,
        `HTTP_${status}`,
        limited ? "服务限流，请等待后再试。" : "外部服务拒绝或未完成本次请求。",
        {
          status,
          attempts: attempt,
          outcome: limited
            ? "not_started"
            : !safe && status >= 500
              ? "unknown"
              : "failed",
          retryable: limited || (safe && transient),
          retry_after_ms: retryAfterMs(response.headers.get("retry-after")),
        },
      );
    } catch (caught) {
      const cancelled = scope.signal.aborted;
      const reason = scope.signal.reason;
      const deadline =
        cancelled &&
        reason instanceof ToolHttpError &&
        reason.details.category === "timeout";
      const code = networkCode(caught);
      error = cancelled
        ? toolError(
            deadline ? "timeout" : "cancelled",
            deadline ? "DEADLINE" : "CANCELLED",
            deadline ? "工具调用总时间预算已耗尽。" : "工具调用已取消。",
            {
              retryable: false,
              outcome: !sent ? "not_started" : safe ? "failed" : "unknown",
              attempts: attempt,
            },
          )
        : caught instanceof ToolHttpError
          ? new ToolHttpError({
              ...caught.details,
              attempts: attempt,
              ...(!safe && sent ? { outcome: "unknown" as const } : {}),
            })
          : toolError(
              code ? "network" : "protocol",
              code ?? "INVALID_RESPONSE",
              code ? "网络错误，未能确认服务结果。" : "服务响应无法处理。",
              {
                retryable: safe && Boolean(code),
                outcome: safe ? "failed" : "unknown",
                attempts: attempt,
              },
            );
    }
    if (
      !error.details.retryable ||
      error.details.outcome === "unknown" ||
      attempt === maxAttempts
    )
      throw error;
    const backoff =
      (attempt === 1 ? 300 : 800 * 2 ** (attempt - 2)) *
      (1 + Math.random() * 0.2);
    const delay = Math.max(error.details.retry_after_ms ?? 0, backoff);
    if (performance.now() + delay + 1 >= scope.deadline) throw error;
    await toolDelay(delay);
  }
  throw toolError("upstream", "ATTEMPTS_EXHAUSTED", "服务请求尝试次数已耗尽。");
}
