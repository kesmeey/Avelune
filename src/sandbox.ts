import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync, existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { AppDatabase } from "./database.ts";
import type { RunIdentity } from "./policy.ts";
import { within } from "./policy.ts";
import { previewToolResult, SHELL_PREVIEW_CHARS } from "./tool-output.ts";

export interface SandboxConfig {
  backend?: "host" | "docker";
  image?: string;
  network?: "none" | "restricted" | "bridge";
  allowedDomains?: string[];
  memory?: string;
  cpus?: number;
}

export class SandboxService {
  private readonly database: AppDatabase;
  readonly config: SandboxConfig;
  private readonly artifacts: string;
  private readonly controlRoot?: string;
  private readonly redact: (text: string) => string;
  constructor(
    database: AppDatabase,
    config: SandboxConfig,
    artifacts: string,
    controlRoot?: string,
    redact: (text: string) => string = (text) => text,
  ) {
    this.database = database;
    this.config = config;
    this.artifacts = artifacts;
    this.controlRoot = controlRoot;
    this.redact = redact;
    mkdirSync(artifacts, { recursive: true });
    database.sql.exec(
      "CREATE TABLE IF NOT EXISTS sandbox_instances(id TEXT PRIMARY KEY,run_id TEXT NOT NULL,backend TEXT NOT NULL,status TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,payload TEXT NOT NULL)",
    );
  }

  async execute(
    identity: RunIdentity,
    input: { command: string; cwd?: string; timeoutMs?: number },
    signal?: AbortSignal,
  ): Promise<any> {
    if (
      typeof input.command !== "string" ||
      !input.command.trim() ||
      input.command.length > 50000
    )
      throw new Error("命令无效");
    const cwd = input.cwd ?? identity.projectPath;
    if (!within(identity.projectPath, cwd))
      throw new Error("命令目录超出任务授权");
    if (this.config.backend !== "docker")
      throw new Error(
        "受限命令执行需要配置 Docker 后端，当前运行环境为宿主模式",
      );
    const id = randomUUID();
    const container = `pa-${id}`;
    const relative = path
      .relative(identity.projectPath, cwd)
      .replaceAll("\\", "/");
    const readOnly =
      identity.mode === "research" || identity.role === "reviewer";
    const args = [
      "run",
      "--rm",
      "--name",
      container,
      "--init",
      "--read-only",
      "--cap-drop=ALL",
      "--security-opt=no-new-privileges",
      "--pids-limit=128",
      "--memory",
      this.config.memory ?? "1g",
      "--cpus",
      String(this.config.cpus ?? 2),
      "--network",
      (identity.networkPolicy?.network ?? this.config.network) === "bridge"
        ? "bridge"
        : "none",
      "--user",
      "65534:65534",
      "--tmpfs",
      "/tmp:rw,nosuid,nodev,size=256m",
      "--mount",
      `type=bind,source=${identity.projectPath},target=/project${readOnly ? ",readonly" : ""}`,
      "--workdir",
      `/project${relative ? "/" + relative : ""}`,
      this.config.image ?? "node:24-bookworm-slim",
      "sh",
      "-lc",
      identity.role === "reviewer"
        ? `mkdir -p /tmp/review && cp -R /project/. /tmp/review/ && cd /tmp/review${relative ? "/" + relative : ""} && ${input.command}`
        : input.command,
    ];
    const emptyFile = path.join(this.artifacts, ".masked-file");
    const emptyDirectory = path.join(this.artifacts, ".masked-directory");
    if (!existsSync(emptyFile)) writeFileSync(emptyFile, "", { mode: 0o644 });
    mkdirSync(emptyDirectory, { recursive: true });
    const extraMounts: string[] = [];
    let visited = 0;
    const inspect = (directory: string) => {
      for (const entry of readdirSync(directory, { withFileTypes: true })) {
        if (++visited > 30000)
          throw new Error("项目文件数量超过隔离预检预算，请缩小任务目录");
        const source = path.join(directory, entry.name);
        const target =
          "/project/" +
          path.relative(identity.projectPath, source).replaceAll("\\", "/");
        const sensitive =
          /^\.env(?:\..*)?$|^auth\.json$|^credentials(?:\.json)?$/i.test(
            entry.name,
          ) || [".ssh", ".aws", ".pi", ".codex"].includes(entry.name);
        const control =
          this.controlRoot &&
          path.resolve(identity.projectPath) ===
            path.resolve(this.controlRoot) &&
          directory === identity.projectPath &&
          ["config.json", "data", "memory"].includes(entry.name);
        if (sensitive || control)
          extraMounts.push(
            "--mount",
            `type=bind,source=${entry.isDirectory() ? emptyDirectory : emptyFile},target=${target},readonly`,
          );
        else if (entry.name === ".git")
          extraMounts.push(
            "--mount",
            `type=bind,source=${source},target=${target},readonly`,
          );
        else if (
          entry.isDirectory() &&
          !["node_modules", "vendor", "dist", "build", ".cache"].includes(
            entry.name,
          )
        )
          inspect(source);
        if (extraMounts.length > 128)
          throw new Error("项目敏感资源数量超过隔离挂载预算，请缩小任务目录");
      }
    };
    inspect(identity.projectPath);
    args.splice(args.length - 4, 0, ...extraMounts);
    signal?.throwIfAborted();
    const limit = Math.min(600000, Math.max(1000, input.timeoutMs ?? 120000));
    const now = new Date().toISOString();
    this.database.sql
      .prepare(
        "INSERT INTO sandbox_instances VALUES(?,?,'docker','starting',?,?,?)",
      )
      .run(
        container,
        identity.runId,
        now,
        now,
        JSON.stringify({
          project: identity.projectPath,
          readOnly,
          network: this.config.network ?? "none",
        }),
      );
    return new Promise((resolve, reject) => {
      signal?.throwIfAborted();
      const child = spawn("docker", args, {
        windowsHide: true,
        shell: false,
        stdio: ["ignore", "pipe", "pipe"],
      });
      const stdoutDecoder = new StringDecoder("utf8");
      const stderrDecoder = new StringDecoder("utf8");
      let text = "",
        bytes = 0,
        error: Error | undefined;
      let stopping = false;
      let cleanupWork: Promise<boolean> | undefined;
      const stop = () => {
        if (stopping) return;
        stopping = true;
        error ??=
          signal?.reason instanceof Error
            ? signal.reason
            : new Error("命令执行已停止");
        cleanupWork = this.cleanup(container);
        child.kill();
      };
      const timer = setTimeout(() => {
        error = new Error("命令执行超时");
        stop();
      }, limit);
      signal?.addEventListener("abort", stop, { once: true });
      const receive = (chunk: Buffer, decoder: StringDecoder) => {
        bytes += chunk.byteLength;
        if (bytes <= 5 * 1024 * 1024) text += decoder.write(chunk);
        else {
          error = new Error("命令输出超过 5 MiB");
          stop();
        }
      };
      child.stdout.on("data", (chunk) => receive(chunk, stdoutDecoder));
      child.stderr.on("data", (chunk) => receive(chunk, stderrDecoder));
      child.on("error", (value) => {
        error = value;
      });
      child.once("close", async (code) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", stop);
        text += stdoutDecoder.end() + stderrDecoder.end();
        try {
          let cleaned = true;
          if (stopping) {
            if (cleanupWork) await cleanupWork;
            cleaned = await this.cleanup(container);
          }
          const status = cleaned
            ? error
              ? signal?.aborted
                ? "cancelled"
                : "failed"
              : code === 0
                ? "completed"
                : "failed"
            : "cleanup_unknown";
          this.database.sql
            .prepare(
              "UPDATE sandbox_instances SET status=?,updated_at=? WHERE id=?",
            )
            .run(status, new Date().toISOString(), container);
          text = this.redact(text);
          const file = path.join(this.artifacts, id + ".log");
          writeFileSync(file, text, { mode: 0o600 });
          this.database.sql
            .prepare("INSERT INTO artifacts VALUES(?,?,?,?,?,?,?,?)")
            .run(
              id,
              identity.runId,
              "local",
              file,
              "命令执行日志",
              "log",
              Buffer.byteLength(text),
              new Date().toISOString(),
            );
          if (error)
            reject(
              new Error(
                `${error.message}。日志 ${id}${cleaned ? "" : "，容器清理状态待核对"}`,
              ),
            );
          else
            resolve(previewToolResult("bash", {
              ok: code === 0,
              exitCode: code,
              output: text,
              totalOutputChars: text.length,
              truncated: false,
              artifactId: id,
              backend: "docker",
              readOnly,
            }, SHELL_PREVIEW_CHARS, id));
        } catch (failure) {
          reject(failure);
        }
      });
    });
  }

  private cleanup(name: string): Promise<boolean> {
    return new Promise((resolve) => {
      const child = spawn("docker", ["rm", "-f", name], {
        windowsHide: true,
        stdio: ["ignore", "ignore", "pipe"],
      });
      let error = "";
      const timer = setTimeout(() => {
        child.kill();
        resolve(false);
      }, 5000);
      child.stderr.on("data", (chunk) => {
        error = (error + chunk.toString()).slice(-2000);
      });
      child.on("error", () => {});
      child.once("close", (code) => {
        clearTimeout(timer);
        resolve(code === 0 || /No such container/i.test(error));
      });
    });
  }
}
