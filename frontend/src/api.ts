export class ApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export async function api<T = any>(
  path: string,
  options: RequestInit = {},
  expectedStatus?: number,
): Promise<T> {
  const response = await fetch(path, {
    credentials: "same-origin",
    ...options,
    headers: {
      ...(options.body ? { "content-type": "application/json" } : {}),
      ...options.headers,
    },
  });
  if (!response.ok) {
    const text = await response.text();
    let message = text;
    try {
      message = JSON.parse(text).error ?? text;
    } catch {
      /* Plain-text authentication responses. */
    }
    throw new ApiError(response.status, message);
  }
  if (expectedStatus !== undefined && response.status !== expectedStatus)
    throw new ApiError(
      response.status,
      `服务回执应为 ${expectedStatus}，实际为 ${response.status}`,
    );
  return response.json();
}

export function post<T = any>(
  path: string,
  body: unknown = {},
  expectedStatus?: number,
): Promise<T> {
  return api(
    path,
    { method: "POST", body: JSON.stringify(body) },
    expectedStatus,
  );
}
export const date = (value?: string) =>
  value
    ? new Date(value).toLocaleString("zh-CN", {
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
      })
    : "—";
export const duration = (value?: number) =>
  value === undefined
    ? "—"
    : value < 1000
      ? Math.round(value) + " ms"
      : (value / 1000).toFixed(1) + " s";
export const labels: Record<string, string> = {
  queued: "排队中",
  preparing: "准备中",
  starting: "启动中",
  running: "执行中",
  waiting_input: "等待回答",
  awaiting_children: "等待后台验收",
  awaiting_review: "等待独立验收",
  stopping: "正在停止",
  needs_attention: "需要处理",
  completed: "已完成",
  failed: "失败",
  timed_out: "超时",
  cancelled: "已取消",
  interrupted: "已中断",
  passed: "验收通过",
  unverified: "待核实",
  pending: "待处理",
  active: "有效",
  inactive: "已停用",
  deleted: "已遗忘",
  research: "调研",
  coding: "编码",
  assist: "助理",
  host: "宿主执行",
  docker: "Docker 隔离",
};
