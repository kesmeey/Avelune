import { spawn, type ChildProcess } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { toolError, ToolHttpError } from "./tool-http.ts";

export interface JsonCommandOptions {
  command: string; args: string[]; cwd: string; env?: NodeJS.ProcessEnv; signal?: AbortSignal;
  timeoutMs?: number; maxStdoutBytes?: number; maxStderrBytes?: number;
}

/** Keep stdout a single JSON document. stderr is bounded diagnostic data and never becomes a model error. */
export function runJsonCommand<T extends object>(options: JsonCommandOptions): Promise<T> {
  if (options.signal?.aborted) return Promise.reject(toolError("cancelled", "CANCELLED", "工具命令已取消。"));
  return new Promise((resolve, reject) => {
    const child = spawn(options.command, options.args, { cwd: options.cwd, env: options.env, shell: false, windowsHide: true,
      detached: process.platform !== "win32", stdio: ["ignore", "pipe", "pipe"] });
    const decoder = new StringDecoder("utf8");
    let output = "";
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let reason: ToolHttpError | undefined;
    let stopping: Promise<boolean> | undefined;
    const stop = (error: ToolHttpError) => {
      if (reason) return;
      reason = error;
      stopping = stopCommand(child);
    };
    const cancel = () => stop(options.signal?.reason instanceof ToolHttpError ? options.signal.reason : toolError("cancelled", "CANCELLED", "工具命令已取消。"));
    const timer = setTimeout(() => stop(toolError("timeout", "CLI_TIMEOUT", "工具命令超过执行时间预算。")), options.timeoutMs ?? 180_000);
    options.signal?.addEventListener("abort", cancel, { once: true });
    if (options.signal?.aborted) cancel();
    child.stdout!.on("data", (chunk: Buffer) => {
      stdoutBytes += chunk.byteLength;
      if (stdoutBytes > (options.maxStdoutBytes ?? 5 * 1024 * 1024)) stop(toolError("limit", "STDOUT_LIMIT", "工具命令的标准输出超过大小上限。"));
      else if (!reason) output += decoder.write(chunk);
    });
    child.stderr!.on("data", (chunk: Buffer) => {
      stderrBytes += chunk.byteLength;
      if (stderrBytes > (options.maxStderrBytes ?? 20 * 1024)) stop(toolError("limit", "STDERR_LIMIT", "工具命令的诊断输出超过大小上限。"));
    });
    child.once("error", () => { reason ??= toolError("upstream", "CLI_SPAWN", "工具命令启动失败，请检查运行时安装和路径。"); });
    child.once("close", async (code) => {
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", cancel);
      const treeStopped = stopping ? await stopping : true;
      if (!treeStopped) return reject(toolError("upstream", "CLI_CLEANUP_UNCONFIRMED", "工具主进程已停止，但无法确认子进程树已全部清理。", { outcome: "unknown" }));
      if (reason) return reject(reason);
      output += decoder.end();
      let result: unknown;
      try { result = JSON.parse(output.trim()); }
      catch { return reject(toolError("protocol", "CLI_JSON", "工具命令没有返回完整的单个 JSON 结果。", { outcome: "failed" })); }
      if (!result || typeof result !== "object" || Array.isArray(result)) return reject(toolError("protocol", "CLI_RESULT", "工具命令返回的结果结构无效。", { outcome: "failed" }));
      if (typeof (result as { ok?: unknown }).ok !== "boolean") return reject(toolError("protocol", "CLI_RESULT", "工具命令结果缺少布尔型 ok 字段。", { outcome: "failed" }));
      if (code !== 0 && (result as { ok?: unknown }).ok !== false) return reject(toolError("upstream", "CLI_EXIT", "工具命令异常退出，不能确认成功。", { outcome: "failed" }));
      resolve(result as T);
    });
  });
}

function stopCommand(child: ChildProcess): Promise<boolean> {
  if (!child.pid) return Promise.resolve(true);
  if (child.exitCode !== null || child.signalCode !== null) {
    // Do not send a numeric PID kill after the owned process has exited: that PID may be reused.
    child.stdout?.destroy(); child.stderr?.destroy();
    return Promise.resolve(false);
  }
  if (process.platform !== "win32") {
    try { process.kill(-child.pid, "SIGKILL"); return Promise.resolve(true); }
    catch { try { child.kill("SIGKILL"); } catch { /* Already exited. */ } return Promise.resolve(false); }
  }
  return new Promise((resolve) => {
    let settled = false;
    const finish = (wholeTree: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (!wholeTree) {
        try { child.kill("SIGKILL"); } catch { /* Already exited. */ }
        child.stdout?.destroy(); child.stderr?.destroy();
      }
      resolve(wholeTree);
    };
    const killer = spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore" });
    const timer = setTimeout(() => { killer.kill(); finish(false); }, 2000);
    killer.once("error", () => finish(false));
    killer.once("close", (code) => finish(code === 0));
  });
}
