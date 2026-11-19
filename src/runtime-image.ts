import { createHash } from "node:crypto";
import {
  mkdirSync,
  readFileSync,
  writeFileSync,
  readdirSync,
  copyFileSync,
  existsSync,
  constants,
} from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
const dockerfile = `FROM node:24-bookworm-slim
RUN apt-get update && apt-get install -y --no-install-recommends git ripgrep ca-certificates poppler-utils && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY package.json package-lock.json ./
RUN --mount=type=cache,target=/root/.npm npm ci --omit=dev --ignore-scripts --fetch-retries=2
COPY src ./src
COPY workspace/.pi/extensions ./workspace/.pi/extensions
USER 65534:65534
ENV HOME=/state/home TMPDIR=/tmp
`;
/** Freeze trusted control code before any project worker can edit the source repository. */
export class RuntimeImage {
  readonly context: string;
  readonly image: string;
  private readonly fingerprint: string;
  private work?: Promise<string>;
  constructor(root: string) {
    const files = [
      "runtime/package.json",
      "runtime/package-lock.json",
      ...walk(path.join(root, "src"), root),
      ...["runtime-tools.ts", "delegate-tools.ts", "time-tools.ts"].map(
        (name) => "workspace/.pi/extensions/" + name,
      ),
    ];
    const hash = createHash("sha256");
    hash.update(dockerfile);
    for (const file of files.sort())
      hash.update(file).update(readFileSync(path.join(root, file)));
    const fingerprint = hash.digest("hex").slice(0, 20);
    this.fingerprint = fingerprint;
    this.image = "personal-agent-runtime:" + fingerprint;
    this.context = path.join(root, "data", "runtime-images", fingerprint);
    mkdirSync(this.context, { recursive: true });
    for (const file of files) {
      const target = path.join(
        this.context,
        file.startsWith("runtime/") ? file.slice(8) : file,
      );
      mkdirSync(path.dirname(target), { recursive: true });
      if (!existsSync(target)) {
        try {
          copyFileSync(path.join(root, file), target, constants.COPYFILE_EXCL);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        }
      }
    }
    if (!existsSync(path.join(this.context, "Dockerfile"))) {
      try {
        writeFileSync(path.join(this.context, "Dockerfile"), dockerfile, {
          flag: "wx",
        });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      }
    }
  }
  ensure(signal?: AbortSignal): Promise<string> {
    return (this.work ??= this.build(signal).catch((error) => {
      this.work = undefined;
      throw error;
    }));
  }
  private async build(signal?: AbortSignal): Promise<string> {
    if (await this.inspect()) return this.image;
    signal?.throwIfAborted();
    await new Promise<void>((resolve, reject) => {
      const child = spawn(
        "docker",
        [
          "build",
          "--label",
          "pa.runtime=trusted",
          "--label",
          "pa.runtime.source=" + this.fingerprint,
          "-t",
          this.image,
          this.context,
        ],
        { windowsHide: true, stdio: ["ignore", "pipe", "pipe"] },
      );
      let errors = "";
      const abort = () => child.kill();
      signal?.addEventListener("abort", abort, { once: true });
      const timer = setTimeout(abort, 600000);
      child.stdout.on("data", () => {});
      child.stderr.on("data", (chunk) => {
        errors = (errors + chunk).slice(-3000);
      });
      child.on("error", reject);
      child.once("close", (code) => {
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        signal?.aborted
          ? reject(signal.reason)
          : code === 0
            ? resolve()
            : reject(new Error("隔离执行镜像尚未准备好。" + errors));
      });
    }).catch(async (error) => {
      // Concurrent controllers may finish the exact same content-addressed image first.
      signal?.throwIfAborted();
      if (!(await this.inspect())) throw error;
    });
    if (!(await this.inspect())) throw new Error("无法核验构建后的执行镜像");
    return this.image;
  }
  private inspect(): Promise<boolean> {
    return new Promise((resolve) => {
      const child = spawn(
        "docker",
        [
          "image",
          "inspect",
          "--format",
          '{{index .Config.Labels "pa.runtime.source"}}',
          this.image,
        ],
        {
          windowsHide: true,
          stdio: ["ignore", "pipe", "ignore"],
        },
      );
      let fingerprint = "";
      child.stdout!.on("data", (chunk) => {
        fingerprint = (fingerprint + chunk).slice(-200);
      });
      child.on("error", () => resolve(false));
      child.once("close", (code) =>
        resolve(code === 0 && fingerprint.trim() === this.fingerprint),
      );
    });
  }
}
function walk(directory: string, root: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const file = path.join(directory, entry.name);
    if (entry.isSymbolicLink()) throw new Error("控制代码快照不接受符号链接");
    return entry.isDirectory()
      ? walk(file, root)
      : [path.relative(root, file).split(path.sep).join("/")];
  });
}
