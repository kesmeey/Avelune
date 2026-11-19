import { mkdirSync, writeFileSync, rmSync } from "node:fs";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { RuntimeImage } from "./runtime-image.ts";
import { dockerCommand } from "./execution-backend.ts";
import type { ConvertResult } from "./docparse.ts";
/** Untrusted ZIP/XML/PDF parsers never receive the controller's filesystem, environment or network. */
export class DocumentSandbox {
  private readonly root: string;
  private readonly image: RuntimeImage;
  constructor(root: string) {
    this.root = path.resolve(root);
    this.image = new RuntimeImage(root);
  }
  async convert(
    buffer: Buffer,
    ext: string,
    maxChars: number,
    signal?: AbortSignal,
  ): Promise<ConvertResult> {
    if (buffer.length > 20 * 1024 * 1024) throw new Error("附件超过 20 MiB");
    signal?.throwIfAborted();
    const image = await this.image.ensure(signal),
      id = "pa-doc-" + randomUUID(),
      directory = path.join(this.root, "data", "document-inputs", id);
    mkdirSync(directory, { recursive: true });
    writeFileSync(path.join(directory, "document"), buffer);
    writeFileSync(
      path.join(directory, "request.json"),
      JSON.stringify({ ext, maxChars }),
    );
    try {
      return await new Promise((resolve, reject) => {
        const child = spawn(
          "docker",
          [
            "run",
            "--rm",
            "--name",
            id,
            "--network",
            "none",
            "--read-only",
            "--cap-drop",
            "ALL",
            "--security-opt",
            "no-new-privileges",
            "--user",
            "65534:65534",
            "--pids-limit",
            "32",
            "--memory",
            "256m",
            "--cpus",
            "1",
            "--tmpfs",
            "/tmp:rw,nosuid,nodev,size=64m",
            "--mount",
            `type=bind,source=${directory},target=/input,readonly`,
            image,
            "node",
            "--max-old-space-size=96",
            "/app/src/document-worker.mjs",
          ],
          { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] },
        );
        let output = "",
          failed = false;
        const decoder = new StringDecoder("utf8");
        const stop = () => {
          failed = true;
          void dockerCommand(["rm", "-f", id]).catch(() => {});
          child.kill();
        };
        signal?.addEventListener("abort", stop, { once: true });
        const timer = setTimeout(stop, 30000);
        child.stdout.on("data", (chunk) => {
          output += decoder.write(chunk);
          if (output.length > 400000) stop();
        });
        child.stderr.on("data", () => {});
        child.once("error", reject);
        child.once("close", () => {
          clearTimeout(timer);
          output += decoder.end();
          signal?.removeEventListener("abort", stop);
          if (signal?.aborted) reject(signal.reason);
          else if (failed)
            resolve({ ok: false, reason: "文档解析超过资源或时间上限" });
          else
            try {
              const result = JSON.parse(output);
              if (
                typeof result.ok !== "boolean" ||
                (result.ok &&
                  (typeof result.text !== "string" ||
                    result.text.length > maxChars))
              )
                throw new Error();
              resolve(result);
            } catch {
              resolve({ ok: false, reason: "隔离解析未返回有效结果" });
            }
        });
      });
    } finally {
      const removed = await dockerCommand(["rm", "-f", id]).catch(
        () => undefined,
      );
      if (removed?.code !== 0) {
        const remaining = await dockerCommand(["inspect", id]).catch(
          () => undefined,
        );
        if (remaining?.code === 0) throw new Error("解析容器清理未确认");
      }
      const resolved = path.resolve(directory);
      if (
        !resolved.startsWith(
          path.join(this.root, "data", "document-inputs") + path.sep,
        )
      )
        throw new Error("临时目录范围无效");
      rmSync(resolved, { recursive: true, force: true });
    }
  }
}
