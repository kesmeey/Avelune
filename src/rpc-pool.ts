import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { randomBytes, createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import path from "node:path";
import {
  PiRunner,
  type RunOptions,
  type RunnerOptions,
  type PiEvent,
  type PiResult,
  type ProcessLaunch,
  type ProcessLauncher,
} from "./runner.ts";
import { ExecutionMonitor, type StopReason } from "./execution-monitor.ts";

const runtimeKeys = [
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
];
function textOf(content: any): string {
  return typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content
          .filter((x) => x?.type === "text")
          .map((x) => x.text ?? "")
          .join("\n")
      : "";
}
function detail(args: any): string {
  return String(
    args?.command ??
      args?.path ??
      args?.query ??
      args?.url ??
      args?.text ??
      JSON.stringify(args ?? {}),
  )
    .replace(/\s+/g, " ")
    .slice(0, 300);
}
class RpcPeer {
  readonly child: ChildProcessWithoutNullStreams;
  readonly nonce: string;
  readonly key: string;
  readonly launch: ProcessLaunch;
  busy = false;
  lastUsed = Date.now();
  dead = false;
  onEvent?: (event: any) => void;
  private sequence = 0;
  private stderr = "";
  private readonly commands = new Map<
    string,
    {
      resolve: (value: any) => void;
      reject: (error: Error) => void;
      timer: ReturnType<typeof setTimeout>;
    }
  >();
  private readonly closed: Promise<void>;
  private closeWork?: Promise<void>;
  constructor(key: string, nonce: string, launch: ProcessLaunch) {
    this.key = key;
    this.nonce = nonce;
    this.launch = launch;
    this.child = spawn(launch.command, launch.args, {
      cwd: launch.cwd,
      env: launch.env,
      windowsHide: true,
      detached: process.platform !== "win32",
      stdio: ["pipe", "pipe", "pipe"],
    });
    const decoder = new StringDecoder("utf8");
    let buffer = "";
    this.child.stdin.on("error", () => {});
    const parse = (line: string) => {
      if (!line.trim()) return;
      let event: any;
      try {
        event = JSON.parse(line);
      } catch {
        return;
      }
      if (event.type === "response") {
        const command = this.commands.get(String(event.id));
        if (command) {
          clearTimeout(command.timer);
          this.commands.delete(String(event.id));
          event.success
            ? command.resolve(event.data)
            : command.reject(new Error(String(event.error ?? "RPC 请求失败")));
        }
      } else this.onEvent?.(event);
    };
    this.child.stdout.on("data", (chunk: Buffer) => {
      buffer += decoder.write(chunk);
      let index;
      while ((index = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, index);
        buffer = buffer.slice(index + 1);
        parse(line);
      }
      if (buffer.length > 6000000) {
        this.onEvent?.({
          type: "transport_error",
          error: "RPC 事件超过输出预算",
        });
        void this.close(true);
      }
    });
    this.child.stderr.setEncoding("utf8");
    this.child.stderr.on("data", (chunk) => {
      this.stderr = (this.stderr + chunk).slice(-8000);
    });
    this.child.on("error", (error) => {
      this.onEvent?.({ type: "transport_error", error: error.message });
    });
    this.closed = new Promise((resolve) =>
      this.child.once("close", (code) => {
        buffer += decoder.end();
        parse(buffer);
        this.dead = true;
        for (const command of this.commands.values()) {
          clearTimeout(command.timer);
          command.reject(
            new Error(
              "RPC 进程结束，退出码 " + code + " " + this.stderr.slice(-4000),
            ),
          );
        }
        this.commands.clear();
        this.onEvent?.({ type: "transport_closed", code, error: this.stderr });
        resolve();
      }),
    );
  }
  command(
    type: string,
    payload: Record<string, unknown> = {},
    timeoutMs = 10000,
  ): Promise<any> {
    if (this.dead) return Promise.reject(new Error("RPC 进程已关闭"));
    const id = "command-" + ++this.sequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.commands.delete(id);
        reject(new Error("RPC " + type + " 回执超时"));
      }, timeoutMs);
      this.commands.set(id, { resolve, reject, timer });
      this.child.stdin.write(JSON.stringify({ id, type, ...payload }) + "\n");
    });
  }
  close(force = false): Promise<void> {
    if (this.closeWork) return this.closeWork;
    this.closeWork = (async () => {
      if (!this.dead) {
        this.child.stdin.end();
        const timer = setTimeout(
          () => {
            if (!this.dead) {
              if (this.launch.stop) void this.launch.stop();
              else if (process.platform === "win32")
                spawn(
                  "taskkill",
                  ["/pid", String(this.child.pid), "/T", "/F"],
                  { windowsHide: true, stdio: "ignore" },
                ).on("error", () => this.child.kill());
              else
                try {
                  process.kill(-this.child.pid!, "SIGKILL");
                } catch {
                  this.child.kill("SIGKILL");
                }
            }
          },
          force ? 1 : 1000,
        );
        timer.unref();
        await this.closed;
        clearTimeout(timer);
      }
      await this.launch.cleanup?.();
    })();
    return this.closeWork;
  }
}
type QueueJob = {
  prompt: string;
  options: RunOptions;
  resolve: (result: PiResult) => void;
  enqueuedAt: number;
  key: string;
};

/** Bounded, per-conversation RPC peers. Context commands never enter model history. */
export class ManagedRunner extends PiRunner {
  private readonly runtime: RunnerOptions;
  private readonly launcher?: ProcessLauncher;
  private readonly peers = new Map<string, RpcPeer>();
  private readonly queued: QueueJob[] = [];
  private readonly activeKeys = new Set<string>();
  private readonly activeJobs = new Map<
    string,
    {
      peer: RpcPeer;
      stop: (reason: StopReason, message: string) => Promise<void>;
    }
  >();
  private revision = 0;
  private readonly reaper: ReturnType<typeof setInterval>;
  private closing = false;
  constructor(options: RunnerOptions, launcher?: ProcessLauncher) {
    super({ ...options, launcher });
    this.runtime = { ...options };
    this.launcher = launcher;
    this.reaper = setInterval(() => {
      for (const [key, peer] of this.peers)
        if (
          !peer.busy &&
          Date.now() - peer.lastUsed > (this.runtime.idleMs ?? 60000)
        ) {
          this.peers.delete(key);
          void peer.close();
        }
    }, 5000);
    this.reaper.unref();
  }
  override configure(
    options: Partial<
      Pick<RunnerOptions, "command" | "args" | "thinking" | "transport">
    >,
  ): void {
    super.configure(options);
    Object.assign(this.runtime, options);
    this.revision++;
    for (const [key, peer] of this.peers)
      if (!peer.busy) {
        this.peers.delete(key);
        void peer.close();
      }
  }
  override get busy(): number {
    return this.runtime.transport === "rpc" ? this.activeKeys.size : super.busy;
  }
  override steer(id: string, text: string): Promise<void> {
    const running = this.activeJobs.get(id);
    return running
      ? running.peer.command("steer", { message: text }).then((data) => {
          if (data?.disposition !== "queued")
            throw new Error("补充要求未进入运行队列");
        })
      : super.steer(id, text);
  }
  override abortAll(): number {
    let count = super.abortAll();
    for (const job of this.activeJobs.values()) {
      count++;
      void job.stop("cancelled", "运行已停止");
    }
    return count;
  }
  override run(prompt: string, options: RunOptions): Promise<PiResult> {
    if (this.runtime.transport !== "rpc") return super.run(prompt, options);
    if (this.closing)
      return Promise.resolve({
        ok: false,
        text: "",
        durationMs: 0,
        error: "运行服务正在关闭",
      });
    const key = createHash("sha256")
      .update(
        JSON.stringify([
          this.revision,
          options.userId,
          options.sessionFile ?? options.runId ?? "one-off",
          options.cwd ?? this.runtime.cwd,
          options.model,
          options.extraArgs,
          options.noTools,
          options.env?.PI_RUN_ROLE,
          options.env?.PI_RUN_MODE,
          options.env?.PI_RUN_ACTIONS,
        ]),
      )
      .digest("hex");
    return new Promise((resolve) => {
      const job: QueueJob = {
        prompt,
        options,
        key,
        enqueuedAt: performance.now(),
        resolve: (result) => {
          options.signal?.removeEventListener("abort", cancel);
          resolve(result);
        },
      };
      const cancel = () => {
        const index = this.queued.indexOf(job);
        if (index >= 0) {
          this.queued.splice(index, 1);
          job.resolve({
            ok: false,
            text: "",
            durationMs: 0,
            error: "运行在排队期间已取消",
          });
        }
      };
      if (options.signal?.aborted) {
        job.resolve({
          ok: false,
          text: "",
          durationMs: 0,
          error: "运行已取消",
        });
        return;
      }
      options.signal?.addEventListener("abort", cancel, { once: true });
      this.queued.push(job);
      this.pumpPool();
    });
  }
  private pumpPool(): void {
    while (!this.closing && this.activeKeys.size < this.runtime.maxConcurrent) {
      const candidates = this.queued.filter(
        (job) => !this.activeKeys.has(job.key),
      );
      const job =
        candidates.find((job) => performance.now() - job.enqueuedAt > 30000) ??
        candidates.find((job) => job.options.priority !== "scheduled") ??
        candidates[0];
      if (!job) return;
      this.queued.splice(this.queued.indexOf(job), 1);
      this.activeKeys.add(job.key);
      void this.executeRpc(job)
        .catch((error) => ({
          ok: false,
          text: "",
          durationMs: 0,
          error: error instanceof Error ? error.message : String(error),
        }))
        .then((result) => {
          this.activeKeys.delete(job.key);
          job.resolve(result);
          this.pumpPool();
        });
    }
  }
  private async peer(job: QueueJob): Promise<RpcPeer> {
    const old = this.peers.get(job.key);
    if (old && !old.dead) {
      if (!old.launch.validate || (await old.launch.validate())) return old;
      this.peers.delete(job.key);
      await old.close();
    }
    for (const [key, peer] of this.peers) if (peer.dead) this.peers.delete(key);
    if (this.peers.size >= this.runtime.maxConcurrent) {
      const idle = [...this.peers.values()]
        .filter((peer) => !peer.busy)
        .sort((a, b) => a.lastUsed - b.lastUsed)[0];
      if (idle) {
        this.peers.delete(idle.key);
        await idle.close();
      }
    }
    const nonce = randomBytes(32).toString("base64url"),
      args = [...this.runtime.args, ...(job.options.extraArgs ?? [])];
    if (!args.includes("--mode")) args.push("--mode", "rpc");
    if (this.runtime.thinking) args.push("--thinking", this.runtime.thinking);
    if (job.options.model) args.push("--model", job.options.model);
    if (job.options.sessionFile)
      args.push("--session", job.options.sessionFile);
    else if (!args.includes("--fork")) args.push("--no-session");
    const env = {
      ...(this.runtime.inheritEnv === false
        ? Object.fromEntries(
            runtimeKeys
              .filter((key) => process.env[key] !== undefined)
              .map((key) => [key, process.env[key]!]),
          )
        : process.env),
      ...this.runtime.env,
      ...job.options.env,
      PI_CONTROL_NONCE: nonce,
      PI_USER_ID: job.options.userId ?? "",
    } as Record<string, string>;
    let launch: ProcessLaunch = {
      command: this.runtime.command,
      args,
      env,
      cwd: job.options.cwd ?? this.runtime.cwd,
    };
    if (this.launcher) launch = await this.launcher(launch, job.options);
    if (job.options.signal?.aborted) {
      await launch.cleanup?.();
      job.options.signal.throwIfAborted();
    }
    const peer = new RpcPeer(job.key, nonce, launch);
    this.peers.set(job.key, peer);
    return peer;
  }
  private async executeRpc(job: QueueJob): Promise<PiResult> {
    const { options } = job,
      started = performance.now(),
      queueMs = started - job.enqueuedAt;
    options.signal?.throwIfAborted();
    // Attachment failures are resolved before acquiring a persistent process.
    let message = job.prompt;
    const images = [];
    for (const file of options.attachPaths ?? []) {
      const ext = path.extname(file).toLowerCase();
      if ([".png", ".jpg", ".jpeg", ".gif", ".webp"].includes(ext))
        images.push({
          type: "image",
          data: readFileSync(file).toString("base64"),
          mimeType:
            ext === ".jpg" || ext === ".jpeg"
              ? "image/jpeg"
              : "image/" + ext.slice(1),
        });
      else
        message +=
          "\n[附件 " + path.basename(file) + "]\n" + readFileSync(file, "utf8");
    }
    const peer = await this.peer(job);
    peer.busy = true;
    const monitor = new ExecutionMonitor({
      maxToolCalls: options.maxToolCalls ?? this.runtime.maxToolCalls,
      maxRepeatedToolFailures:
        options.maxRepeatedToolFailures ?? this.runtime.maxRepeatedToolFailures,
    });
    const emit = (event: PiEvent) => {
      try {
        options.onEvent?.(event);
      } catch {}
    };
    let finalText = "",
      error: string | undefined,
      reason: StopReason = "completed",
      modelSequence = 0,
      modelId: string | undefined,
      settled = false,
      finishing = false;
    let settle!: () => void;
    const finished = new Promise<void>((resolve) => {
      settle = resolve;
    });
    const complete = () => {
      if (finishing) return;
      finishing = true;
      settle();
    };
    let stopWork: Promise<void> | undefined;
    const stop = (why: StopReason, message: string): Promise<void> => {
      if (stopWork) return stopWork;
      reason = why;
      error = message;
      stopWork = (async () => {
        try {
          const cleared = await peer.command("clear_queue", {}, 1500);
          emit({
            kind: "queue_cleared",
            texts: [...(cleared?.steering ?? []), ...(cleared?.followUp ?? [])],
          });
          await peer.command("abort", {}, 2000);
        } catch {
        } finally {
          await peer.close(true);
          complete();
        }
      })();
      return stopWork;
    };
    const cancel = () => {
      void stop(
        "cancelled",
        options.signal?.reason instanceof Error
          ? options.signal.reason.message
          : "运行已取消",
      );
    };
    const timer = setTimeout(() => {
      void stop("timed_out", "本轮运行时间预算已耗尽");
    }, options.timeoutMs ?? this.runtime.timeoutMs);
    options.signal?.addEventListener("abort", cancel, { once: true });
    peer.onEvent = (event) => {
      if (
        event.type === "transport_error" ||
        event.type === "transport_closed"
      ) {
        if (!stopWork) {
          error = String(event.error || "RPC 进程异常结束");
          reason = "failed";
        }
        complete();
        return;
      }
      const guard = monitor.observe(event);
      if (
        event.type === "message_start" &&
        event.message?.role === "assistant"
      ) {
        modelId = "model-" + ++modelSequence;
        emit({
          kind: "model_start",
          id: modelId,
          number: modelSequence,
          provider: event.message.provider,
          model: event.message.model,
        });
      }
      if (
        event.type === "message_update" &&
        event.assistantMessageEvent?.type === "text_delta"
      )
        emit({
          kind: "delta",
          text: String(event.assistantMessageEvent.delta ?? ""),
        });
      if (event.type === "tool_execution_start")
        emit({
          kind: "tool_start",
          id: String(event.toolCallId),
          name: String(event.toolName),
          detail: detail(event.args),
        });
      if (event.type === "tool_execution_end")
        emit({
          kind: "tool_end",
          id: String(event.toolCallId),
          name: String(event.toolName),
          isError: event.isError === true,
          detail: textOf(event.result?.content)
            .replace(/\s+/g, " ")
            .slice(0, 300),
        });
      if (event.type === "message_end" && event.message?.role === "user")
        emit({ kind: "input_applied", text: textOf(event.message.content) });
      if (event.type === "message_end" && event.message?.role === "assistant") {
        finalText = textOf(event.message.content) || finalText;
        if (["error", "aborted"].includes(event.message.stopReason)) {
          error = String(event.message.errorMessage ?? "模型请求未正常结束");
          reason = "failed";
        }
        modelId ??= "model-" + ++modelSequence;
        emit({
          kind: "model_end",
          id: modelId,
          number: modelSequence,
          provider: event.message.provider,
          model: event.message.model,
          usage: event.message.usage,
          error,
        });
        modelId = undefined;
        const usage = monitor.usage();
        if (usage)
          emit({ kind: "usage", tokens: usage.tokens, cost: usage.cost });
      }
      if (guard)
        void stop(
          guard,
          guard === "tool_budget"
            ? "工具调用预算已耗尽"
            : "相同工具连续失败，已停止本轮",
        );
      if (event.type === "agent_settled") {
        settled = true;
        if (!stopWork) complete();
      }
    };
    if (options.runId) this.activeJobs.set(options.runId, { peer, stop });
    try {
      const env = {
        ...options.env,
        PI_TOOL_LIMIT: String(
          options.maxToolCalls ?? this.runtime.maxToolCalls ?? 100,
        ),
        PI_MAX_MODEL_CALLS: String(
          options.maxModelCalls ?? this.runtime.maxModelCalls ?? 30,
        ),
        PI_MAX_TOKENS: String(options.maxTokens ?? this.runtime.maxTokens ?? 0),
        PI_MAX_COST: String(options.maxCost ?? this.runtime.maxCost ?? 0),
        PI_MAX_OUTPUT_TOKENS: String(
          options.maxOutputTokens ?? this.runtime.maxOutputTokens ?? 8192,
        ),
        ...(options.noTools ? { PI_DISABLE_TOOLS: "1" } : {}),
      };
      const actualEnv = peer.launch.mapEnv?.(env) ?? env;
      const updated = await peer.command("prompt", {
        message:
          "/pa-context " +
          Buffer.from(
            JSON.stringify({ nonce: peer.nonce, env: actualEnv }),
          ).toString("base64url"),
      });
      if (updated?.disposition !== "handled")
        throw new Error("pi 运行上下文更新未被扩展确认");
      options.signal?.throwIfAborted();
      emit({ kind: "started" });
      const accepted = await peer.command("prompt", {
        message,
        ...(images.length ? { images } : {}),
      });
      if (accepted?.disposition === "handled") complete();
      else await finished;
      if (stopWork) await stopWork;
      await peer.launch.commit?.();
    } catch (failure) {
      error = failure instanceof Error ? failure.message : String(failure);
      reason = options.signal?.aborted ? "cancelled" : "failed";
      await peer.close(true);
    } finally {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", cancel);
      peer.onEvent = undefined;
      peer.busy = false;
      peer.lastUsed = Date.now();
      if (options.runId) this.activeJobs.delete(options.runId);
      if (
        peer.dead ||
        !settled ||
        this.runtime.persistent === false ||
        !options.sessionFile ||
        options.noTools
      ) {
        this.peers.delete(job.key);
        await peer.close();
      }
    }
    const result: PiResult = {
      ok: !error,
      text: finalText,
      durationMs: performance.now() - started,
      usage: monitor.usage(),
      metrics: monitor.metrics(queueMs, reason),
      error,
    };
    emit({ kind: "done", ...result });
    return result;
  }
  async close(): Promise<void> {
    this.closing = true;
    clearInterval(this.reaper);
    for (const job of this.queued.splice(0))
      job.resolve({
        ok: false,
        text: "",
        durationMs: 0,
        error: "运行服务停止",
      });
    for (const job of this.activeJobs.values())
      await job.stop("cancelled", "运行服务停止");
    await Promise.all([...this.peers.values()].map((peer) => peer.close(true)));
    this.peers.clear();
  }
  snapshot(): any {
    return {
      active: this.activeKeys.size,
      queued: this.queued.length,
      processes: [...this.peers.values()].map((peer) => ({
        pid: peer.child.pid,
        busy: peer.busy,
        lastUsed: peer.lastUsed,
        backend: peer.launch.backend ?? "host",
      })),
    };
  }
}
