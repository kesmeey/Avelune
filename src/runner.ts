import { spawn, type ChildProcess } from "node:child_process";
import { performance } from "node:perf_hooks";
import { StringDecoder } from "node:string_decoder";
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  ExecutionMonitor,
  type ExecutionLimits,
  type PiUsage,
  type RunMetrics,
  type StopReason,
} from "./execution-monitor.ts";

/**
 * pi 执行器：每条消息 spawn 一个 `pi --mode json` 子进程，按行解析事件流，
 * 边跑边把"在干什么、说了什么"推给 GUI。
 *
 * 单套工具：不再按模式给不同工具集，本地读写/命令（read/bash/edit/write）
 * 与联网、记忆、时间、任务、模型等扩展工具全部可用。
 *
 * 身份注入：使用者标识经环境变量 PI_USER_ID 传给扩展，由系统写死，
 * 不经过模型，也不作为工具参数让模型填——模型填的那个字段是骗得过的。
 */

export interface PiResult {
  ok: boolean;
  /** 最终答复（助手最后一条消息的正文） */
  text: string;
  durationMs: number;
  /** 本次运行的 token 用量与费用（可用则给出） */
  usage?: PiUsage;
  metrics?: RunMetrics;
  /** 失败原因（超时、启动失败、pi 异常退出） */
  error?: string;
}

export type PiEvent =
  | { kind: "started" }
  | { kind: "delta"; text: string }
  | { kind: "tool_start"; id: string; name: string; detail: string }
  | {
      kind: "tool_end";
      id: string;
      name: string;
      isError: boolean;
      detail: string;
    }
  | { kind: "usage"; tokens: number; cost: number }
  | {
      kind: "model_start";
      id: string;
      number: number;
      model?: string;
      provider?: string;
    }
  | {
      kind: "model_end";
      id: string;
      number: number;
      model?: string;
      provider?: string;
      usage?: unknown;
      error?: string;
    }
  | { kind: "input_applied"; text: string }
  | { kind: "queue_cleared"; texts: string[] }
  | {
      kind: "done";
      ok: boolean;
      text: string;
      durationMs: number;
      error?: string;
    };

export interface RunOptions extends ExecutionLimits {
  maxModelCalls?: number;
  maxTokens?: number;
  maxCost?: number;
  maxOutputTokens?: number;
  runId?: string;
  signal?: AbortSignal;
  cwd?: string;
  extraArgs?: string[];
  model?: string;
  sessionFile?: string;
  /** 以 @路径 传给 pi 的附件（图片 / 取文后的文本） */
  attachPaths?: string[];
  /** 使用者的记忆键，经 PI_USER_ID 注入扩展 */
  userId?: string;
  priority?: "interactive" | "scheduled";
  onEvent?: (e: PiEvent) => void;
  /** 内部使用：给运行实例打标（GUI 用来关联中止操作） */
  label?: string;
  /** 只做材料分析，不允许调用工具 */
  noTools?: boolean;
  /** 覆盖本次运行的超时时间 */
  timeoutMs?: number;
  /** 单轮系统上下文，不由模型参数提供。 */
  env?: Record<string, string>;
  tools?: string[];
}

export interface ProcessLaunch {
  command: string;
  args: string[];
  env: Record<string, string>;
  cwd: string;
  cleanup?: () => Promise<void>;
  stop?: () => Promise<void>;
  backend?: string;
  mapEnv?: (env: Record<string, string>) => Record<string, string>;
  validate?: () => Promise<boolean>;
  commit?: () => Promise<void>;
}
export type ProcessLauncher = (
  launch: ProcessLaunch,
  options: RunOptions,
) => Promise<ProcessLaunch>;
export interface RunnerOptions extends ExecutionLimits {
  launcher?: ProcessLauncher;
  persistent?: boolean;
  idleMs?: number;
  maxModelCalls?: number;
  maxTokens?: number;
  maxCost?: number;
  maxOutputTokens?: number;
  transport?: "json" | "rpc";
  inheritEnv?: boolean;
  command: string;
  args: string[];
  thinking: string;
  env?: Record<string, string>;
  /** pi 的工作目录（它能自由读写的范围；注意这不是沙箱） */
  cwd: string;
  maxConcurrent: number;
  timeoutMs: number;
}

interface Job extends RunOptions {
  enqueuedAt: number;
  prompt: string;
  resolve: (r: PiResult) => void;
}

const MAX_CAPTURE = 2_000_000; // 单条 JSON 事件的字符上限

export class PiRunner {
  private readonly controls = new Map<
    string,
    (text: string) => Promise<void>
  >();
  private readonly opts: RunnerOptions;
  private readonly queues: Record<"interactive" | "scheduled", Job[]> = {
    interactive: [],
    scheduled: [],
  };
  private readonly running = new Set<ChildProcess>();
  private readonly aborters = new WeakMap<ChildProcess, () => boolean>();
  private active = 0;

  constructor(opts: RunnerOptions) {
    this.opts = opts;
  }

  configure(
    options: Partial<
      Pick<RunnerOptions, "command" | "args" | "thinking" | "transport">
    >,
  ): void {
    Object.assign(this.opts, options);
  }

  steer(runId: string, text: string): Promise<void> {
    const control = this.controls.get(runId);
    if (!control)
      return Promise.reject(new Error("当前运行没有可用的双向 RPC 会话"));
    return control(text);
  }

  run(prompt: string, options: RunOptions): Promise<PiResult> {
    return new Promise((resolve) => {
      const priority = options.priority ?? "interactive";
      const cancelled = () => ({
        ok: false,
        text: "",
        durationMs: 0,
        error: "运行在排队期间已取消",
      });
      if (options.signal?.aborted) {
        resolve(cancelled());
        return;
      }
      const job: Job = {
        ...options,
        prompt,
        enqueuedAt: performance.now(),
        resolve: (result) => {
          options.signal?.removeEventListener("abort", abort);
          resolve(result);
        },
      };
      const abort = () => {
        const index = this.queues[priority].indexOf(job);
        if (index >= 0) {
          this.queues[priority].splice(index, 1);
          job.resolve(cancelled());
        }
      };
      options.signal?.addEventListener("abort", abort, { once: true });
      this.queues[priority].push(job);
      this.pump();
    });
  }

  /** 中止所有正在运行的 pi 进程（GUI 的"停止"按钮）。 */
  abortAll(): number {
    let n = 0;
    for (const child of this.running) if (this.aborters.get(child)?.()) n++;
    return n;
  }

  get busy(): number {
    return this.active;
  }

  private pump(): void {
    while (this.active < this.opts.maxConcurrent) {
      // 交互任务优先：只有没有交互任务排队时，才轮到定时任务
      const job =
        this.queues.interactive.shift() ?? this.queues.scheduled.shift();
      if (!job) return;
      this.active++;
      this.execute(job)
        .catch((err) => ({
          ok: false,
          text: "",
          durationMs: 0,
          error: `执行异常: ${err instanceof Error ? err.message : String(err)}`,
        }))
        .then((result) => {
          this.active--;
          job.resolve(result);
          this.pump();
        });
    }
  }

  private async execute(job: Job): Promise<PiResult> {
    if (job.signal?.aborted)
      return { ok: false, text: "", durationMs: 0, error: "运行已取消" };
    const started = performance.now();
    const queueMs = Math.max(0, started - job.enqueuedAt);
    const monitor = new ExecutionMonitor(
      {
        maxToolCalls: job.maxToolCalls ?? this.opts.maxToolCalls,
        maxRepeatedToolFailures:
          job.maxRepeatedToolFailures ?? this.opts.maxRepeatedToolFailures,
      },
      started,
    );
    const emit = (event: PiEvent) => {
      try {
        job.onEvent?.(event);
      } catch {
        /* UI 回调不影响执行状态。 */
      }
    };
    const args = [...this.opts.args, ...(job.extraArgs ?? [])];
    const rpc = this.opts.transport === "rpc";
    if (!args.includes("--mode")) args.push("--mode", rpc ? "rpc" : "json");
    if (job.noTools && !args.includes("--no-tools")) args.push("--no-tools");
    if (!job.noTools && job.tools?.length)
      args.push("--tools", job.tools.join(","));
    if (this.opts.thinking) args.push("--thinking", this.opts.thinking);
    if (job.model) args.push("--model", job.model);
    if (job.sessionFile) args.push("--session", job.sessionFile);
    else if (!args.includes("--fork")) args.push("--no-session");
    if (!rpc) {
      for (const file of job.attachPaths ?? []) args.push("@" + file);
      args.push(job.prompt);
    }

    // Read attachments before spawning so a missing file cannot orphan a child process.
    let rpcMessage = job.prompt;
    const rpcImages: Array<{ type: string; data: string; mimeType: string }> =
      [];
    if (rpc)
      for (const file of job.attachPaths ?? []) {
        const extension = path.extname(file).toLowerCase();
        if ([".png", ".jpg", ".jpeg", ".webp", ".gif"].includes(extension))
          rpcImages.push({
            type: "image",
            data: readFileSync(file).toString("base64"),
            mimeType:
              extension === ".jpg" || extension === ".jpeg"
                ? "image/jpeg"
                : "image/" + extension.slice(1),
          });
        else
          rpcMessage +=
            "\n[附件 " +
            path.basename(file) +
            "]\n" +
            readFileSync(file, "utf8");
      }
    let launch: ProcessLaunch = {
      command: this.opts.command,
      args,
      cwd: job.cwd ?? this.opts.cwd,
      env: {
        ...(this.opts.inheritEnv === false
          ? Object.fromEntries(
              [
                "PATH",
                "Path",
                "PATHEXT",
                "SystemRoot",
                "WINDIR",
                "COMSPEC",
                "TEMP",
                "TMP",
                "HOME",
                "USERPROFILE",
                "APPDATA",
                "LOCALAPPDATA",
                "HTTP_PROXY",
                "HTTPS_PROXY",
                "NO_PROXY",
              ]
                .filter((key) => process.env[key] !== undefined)
                .map((key) => [key, process.env[key]]),
            )
          : process.env),
        ...(this.opts.env ?? {}),
        ...(job.env ?? {}),
        PI_USER_ID: job.userId ?? "",
        PI_TOOL_LIMIT: String(
          job.maxToolCalls ?? this.opts.maxToolCalls ?? 100,
        ),
        PI_MAX_MODEL_CALLS: String(
          job.maxModelCalls ?? this.opts.maxModelCalls ?? 30,
        ),
        PI_MAX_TOKENS: String(job.maxTokens ?? this.opts.maxTokens ?? 0),
        PI_MAX_COST: String(job.maxCost ?? this.opts.maxCost ?? 0),
        PI_MAX_OUTPUT_TOKENS: String(
          job.maxOutputTokens ?? this.opts.maxOutputTokens ?? 8192,
        ),
        ...(job.noTools ? { PI_DISABLE_TOOLS: "1" } : {}),
      } as Record<string, string>,
    };
    if (this.opts.launcher) launch = await this.opts.launcher(launch, job);
    if (job.signal?.aborted) {
      await launch.cleanup?.();
      job.signal.throwIfAborted();
    }
    const child = spawn(launch.command, launch.args, {
      cwd: launch.cwd,
      env: launch.env,
      windowsHide: true,
      detached: process.platform !== "win32",
      stdio: [rpc ? "pipe" : "ignore", "pipe", "pipe"],
    });
    this.running.add(child);
    emit({ kind: "started" });
    let stopped: { reason: StopReason; error: string } | undefined;
    let finished = false;
    let fallback: ReturnType<typeof setTimeout> | undefined;
    let buffer = "",
      finalText = "",
      lastText = "",
      stderr = "";
    let spawnError: string | undefined;
    let modelSequence = 0,
      currentModelId: string | undefined;
    const commands = new Map<
      string,
      {
        resolve: () => void;
        reject: (error: Error) => void;
        timer: ReturnType<typeof setTimeout>;
      }
    >();
    let commandSequence = 0;
    let lastActivityAt = performance.now();
    const pendingTools = new Map<
      string,
      { name: string; detail: string; at: number }
    >();
    const decoder = new StringDecoder("utf8");
    const stop = (reason: StopReason, error: string): boolean => {
      if (finished || stopped) return false;
      stopped = { reason, error };
      if (child.exitCode === null && child.signalCode === null) {
        if (launch.stop) void launch.stop();
        else killTree(child.pid);
      }
      // taskkill 在受限环境可能失败；仍须终止本轮主进程，不能永远占着队列。
      fallback = setTimeout(() => {
        if (!finished) {
          try {
            child.kill("SIGKILL");
          } catch {
            /* 等待真实 close，绝不提前释放执行锁。 */
          }
        }
      }, 1000);
      fallback.unref();
      return true;
    };
    this.aborters.set(child, () =>
      stop("cancelled", "PA 本轮已取消；已派发后台任务独立运行"),
    );
    const abort = () =>
      stop(
        "cancelled",
        job.signal?.reason instanceof Error
          ? job.signal.reason.message
          : "运行已取消",
      );
    job.signal?.addEventListener("abort", abort, { once: true });
    if (job.signal?.aborted) abort();
    const timeoutMs = job.timeoutMs ?? this.opts.timeoutMs;
    const timer = setTimeout(() => {
      const tool = [...pendingTools.values()].at(-1);
      const detail = tool
        ? "卡在 " +
          tool.name +
          (tool.detail ? "「" + tool.detail.slice(0, 60) + "」" : "") +
          " 已 " +
          Math.round((performance.now() - tool.at) / 1000) +
          " 秒"
        : "最近 " +
          Math.round((performance.now() - lastActivityAt) / 1000) +
          " 秒无新活动";
      stop(
        "timed_out",
        "pi 处理超时（>" +
          Math.round(timeoutMs / 1000) +
          " 秒），" +
          detail +
          "，本轮 " +
          monitor.metrics(queueMs, "timed_out").toolCalls +
          " 次工具调用",
      );
    }, timeoutMs);

    const handle = (event: Record<string, any>): void => {
      if (event.type === "response") {
        const command = commands.get(String(event.id));
        if (command) {
          clearTimeout(command.timer);
          commands.delete(String(event.id));
          if (event.success) command.resolve();
          else
            command.reject(new Error(String(event.error ?? "RPC 输入被拒绝")));
        }
        if (
          event.command === "prompt" &&
          (!event.success || event.data?.disposition === "handled")
        ) {
          if (!event.success)
            spawnError = String(event.error ?? "RPC 请求被拒绝");
          child.stdin?.end();
        }
        return;
      }
      const guard = monitor.observe(event);
      const type = event.type;
      if (type === "message_start" && event.message?.role === "assistant") {
        currentModelId = "model-" + ++modelSequence;
        emit({
          kind: "model_start",
          id: currentModelId,
          number: modelSequence,
          model: event.message.model,
          provider: event.message.provider,
        });
      } else if (type === "message_end" && event.message?.role === "user") {
        emit({ kind: "input_applied", text: textOf(event.message.content) });
      } else if (type === "message_update") {
        const update = event.assistantMessageEvent;
        if (
          update?.type === "text_delta" &&
          typeof update.delta === "string" &&
          update.delta
        ) {
          lastActivityAt = performance.now();
          emit({ kind: "delta", text: update.delta });
        }
      } else if (type === "tool_execution_start") {
        const name = String(event.toolName ?? "tool"),
          id = String(event.toolCallId ?? "");
        const detail = describeTool(event.toolName, event.args);
        pendingTools.set(id, { name, detail, at: performance.now() });
        lastActivityAt = performance.now();
        emit({ kind: "tool_start", id, name, detail });
      } else if (type === "tool_execution_end") {
        const id = String(event.toolCallId ?? "");
        pendingTools.delete(id);
        lastActivityAt = performance.now();
        emit({
          kind: "tool_end",
          id,
          name: String(event.toolName ?? "tool"),
          isError: event.isError === true,
          detail: previewResult(event.result),
        });
      } else if (
        type === "message_end" &&
        event.message?.role === "assistant"
      ) {
        currentModelId ??= "model-" + ++modelSequence;
        const failed = ["error", "aborted"].includes(event.message.stopReason);
        if (failed)
          spawnError = String(
            event.message.errorMessage ?? "模型调用未正常结束",
          );
        emit({
          kind: "model_end",
          id: currentModelId,
          number: modelSequence,
          model: event.message.model,
          provider: event.message.provider,
          usage: event.message.usage,
          error: failed ? spawnError : undefined,
        });
        currentModelId = undefined;
        const text = textOf(event.message.content);
        if (text) lastText = text;
        const usage = monitor.usage();
        if (usage)
          emit({ kind: "usage", tokens: usage.tokens, cost: usage.cost });
      } else if (type === "agent_settled" || type === "agent_end") {
        if (Array.isArray(event.messages)) {
          const texts = event.messages
            .filter((message: any) => message?.role === "assistant")
            .map((message: any) => textOf(message.content))
            .filter(Boolean);
          if (texts.length) finalText = texts.join("\n\n");
        }
        if (rpc && type === "agent_settled") child.stdin?.end();
      }
      if (guard === "tool_budget")
        stop(
          guard,
          "PA 本轮工具调用预算已耗尽，已停止继续执行；已产生的外部操作需要核实，未自动重试。",
        );
      if (guard === "repeated_tool_failure")
        stop(
          guard,
          "同一工具以相同参数连续返回相同失败，PA 本轮已停止；请调整条件后继续，未自动重试工具。",
        );
    };
    const parse = (line: string) => {
      if (!line.trim() || stopped) return;
      if (line.length > MAX_CAPTURE) {
        stop("output_limit", "pi 单条输出事件过大，本轮已停止，结果未确认");
        return;
      }
      let event: unknown;
      try {
        event = JSON.parse(line);
      } catch {
        return;
      }
      if (event && typeof event === "object" && !Array.isArray(event))
        handle(event as Record<string, unknown>);
    };

    return new Promise((resolve) => {
      if (rpc) {
        child.stdin!.on("error", () => {});
        if (job.runId)
          this.controls.set(
            job.runId,
            (text) =>
              new Promise<void>((accepted, rejected) => {
                const id = "input-" + ++commandSequence;
                const timer = setTimeout(() => {
                  commands.delete(id);
                  rejected(new Error("运行中补充要求未收到接收回执"));
                }, 10000);
                commands.set(id, {
                  resolve: accepted,
                  reject: rejected,
                  timer,
                });
                child.stdin!.write(
                  JSON.stringify({ id, type: "steer", message: text }) + "\n",
                );
              }),
          );
        child.stdin!.write(
          JSON.stringify({
            id: "initial",
            type: "prompt",
            message: rpcMessage,
            ...(rpcImages.length ? { images: rpcImages } : {}),
          }) + "\n",
        );
      }
      child.stdout!.on("data", (chunk: Buffer) => {
        if (stopped) return;
        buffer += decoder.write(chunk);
        let newline: number;
        while (!stopped && (newline = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, newline);
          buffer = buffer.slice(newline + 1);
          parse(line);
        }
        if (buffer.length > MAX_CAPTURE) {
          buffer = "";
          stop("output_limit", "pi 单条输出事件过大，本轮已停止，结果未确认");
        }
      });
      child.stderr!.setEncoding("utf8");
      child.stderr!.on("data", (chunk: string) => {
        if (stderr.length < 8000) stderr = (stderr + chunk).slice(0, 8000);
      });
      child.on("error", (error) => {
        spawnError = "无法启动 pi: " + error.message;
      });
      // close 在 stdout/stderr 结束后触发；exit 可能早于最后一个 JSON 事件。
      child.once("close", async (code) => {
        if (finished) return;
        buffer += decoder.end();
        if (!stopped) parse(buffer); // 兼容最后一行没有换行。
        finished = true;
        clearTimeout(timer);
        job.signal?.removeEventListener("abort", abort);
        if (fallback) clearTimeout(fallback);
        this.running.delete(child);
        this.aborters.delete(child);
        if (job.runId) this.controls.delete(job.runId);
        for (const command of commands.values()) {
          clearTimeout(command.timer);
          command.reject(new Error("运行已结束"));
        }
        try {
          await launch.commit?.();
          await launch.cleanup?.();
        } catch (error) {
          spawnError =
            error instanceof Error ? error.message : "隔离资源清理未确认";
          await launch.cleanup?.().catch(() => {});
        }
        finalText ||= lastText;
        const ok = !stopped && !spawnError && code === 0;
        const error =
          stopped?.error ??
          spawnError ??
          (ok
            ? undefined
            : "pi 执行失败: " +
              (stderr.trim() || "退出码 " + code).slice(-1000));
        const reason = stopped?.reason ?? (ok ? "completed" : "failed");
        const result: PiResult = {
          ok,
          text: finalText,
          durationMs: Math.max(0, performance.now() - started),
          usage: monitor.usage(),
          metrics: monitor.metrics(queueMs, reason),
          error,
        };
        emit({
          kind: "done",
          ok,
          text: finalText,
          durationMs: result.durationMs,
          error,
        });
        resolve(result);
      });
    });
  }
}

/** 取消息里的正文（content 可能是字符串或分段数组）。 */
function textOf(content: unknown): string {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const seg of content as Array<{ type?: string; text?: string }>) {
    if (seg?.type === "text" && typeof seg.text === "string")
      parts.push(seg.text);
  }
  return parts.join("\n").trim();
}

/** 给工具调用挑一个能一眼看懂的目标（命令、路径、查询词…）。 */
function describeTool(name: unknown, rawArgs: unknown): string {
  const args = (rawArgs ?? {}) as Record<string, unknown>;
  const str = (k: string): string =>
    typeof args[k] === "string" ? String(args[k]) : "";
  const detail =
    str("command") ||
    str("cmd") ||
    str("path") ||
    str("file_path") ||
    str("query") ||
    str("url") ||
    str("target") ||
    str("text") ||
    str("name") ||
    str("prompt") ||
    (() => {
      try {
        const j = JSON.stringify(args);
        return j === "{}" || j === "[]" ? "" : j; // 无参数工具就别显示一对空括号
      } catch {
        return "";
      }
    })();
  const one = detail.replace(/\s+/g, " ").trim();
  return one.length > 160 ? one.slice(0, 160) + "…" : one;
}

/** 工具结果预览（只取一小段，用于 GUI 里折叠显示）。 */
function previewResult(raw: unknown): string {
  const r = raw as
    | { content?: Array<{ type?: string; text?: string }> }
    | undefined;
  const text = Array.isArray(r?.content)
    ? r!.content
        .map((c) =>
          c?.type === "text" ? String(c.text ?? "") : `[${c?.type ?? "?"}]`,
        )
        .join(" ")
    : typeof raw === "string"
      ? raw
      : "";
  const one = text.replace(/\s+/g, " ").trim();
  return one.length > 300 ? one.slice(0, 300) + "…" : one;
}

/** 结束整个进程树（Windows 下 pi 会再拉 bash 子进程）。 */
function killTree(pid: number | undefined): void {
  if (!pid) return;
  if (process.platform === "win32") {
    spawn("taskkill", ["/pid", String(pid), "/T", "/F"], {
      windowsHide: true,
    }).on("error", () => {});
  } else {
    try {
      process.kill(-pid, "SIGKILL");
    } catch {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        /* 已退出 */
      }
    }
  }
}
