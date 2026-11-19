import { Worker } from "node:worker_threads";
import { mkdirSync } from "node:fs";

export const EMBEDDING_MODEL = "Xenova/bge-small-zh-v1.5";
export class EmbeddingService {
  readonly cacheDir: string;
  readonly model: string;
  readonly revision: string;
  private worker?: Worker;
  private sequence = 0;
  private readonly pending = new Map<
    number,
    {
      resolve: (vectors: number[][]) => void;
      reject: (error: Error) => void;
      timer: ReturnType<typeof setTimeout>;
      cleanup: () => void;
    }
  >();
  constructor(cacheDir: string, model = EMBEDDING_MODEL, revision = "main") {
    this.cacheDir = cacheDir;
    this.model = model;
    this.revision = revision;
    mkdirSync(cacheDir, { recursive: true });
  }
  private spawn(download: boolean): Worker {
    const worker = new Worker(
      new URL("./embedding-worker.ts", import.meta.url),
      {
        workerData: {
          cacheDir: this.cacheDir,
          model: this.model,
          revision: this.revision,
          download,
        },
        env: {},
      },
    );
    worker.on("message", (message) => {
      const pending = this.pending.get(message.id);
      if (!pending) return;
      this.pending.delete(message.id);
      clearTimeout(pending.timer);
      pending.cleanup();
      if (message.error) pending.reject(new Error(String(message.error)));
      else pending.resolve(message.vectors);
    });
    const failed = (error: Error) => {
      if (this.worker === worker) this.worker = undefined;
      for (const item of this.pending.values()) {
        clearTimeout(item.timer);
        item.cleanup();
        item.reject(error);
      }
      this.pending.clear();
    };
    worker.on("error", failed);
    worker.on("exit", (code) => {
      if (this.worker === worker) {
        this.worker = undefined;
        if (this.pending.size) failed(new Error("向量工作进程退出 " + code));
      }
    });
    worker.unref();
    return worker;
  }
  async embed(
    texts: string[],
    signal?: AbortSignal,
    options: { download?: boolean; timeoutMs?: number } = {},
  ): Promise<number[][]> {
    signal?.throwIfAborted();
    if (
      !texts.length ||
      texts.length > 32 ||
      texts.some((text) => typeof text !== "string" || text.length > 20000)
    )
      throw new Error("向量批次无效");
    if (options.download && this.worker) await this.close();
    this.worker ??= this.spawn(options.download === true);
    const worker = this.worker,
      id = ++this.sequence;
    return new Promise((resolve, reject) => {
      const cancel = () => {
        this.pending.delete(id);
        clearTimeout(timer);
        signal?.removeEventListener("abort", cancel);
        reject(signal?.reason ?? new Error("向量计算已取消"));
        if (!this.pending.size) {
          this.worker = undefined;
          void worker.terminate();
        }
      };
      const timer = setTimeout(() => {
        this.pending.delete(id);
        signal?.removeEventListener("abort", cancel);
        reject(new Error("语义检索超时或本地模型尚未准备"));
        if (!this.pending.size) {
          this.worker = undefined;
          void worker.terminate();
        }
      }, options.timeoutMs ?? 5000);
      this.pending.set(id, {
        resolve,
        reject,
        timer,
        cleanup: () => signal?.removeEventListener("abort", cancel),
      });
      signal?.addEventListener("abort", cancel, { once: true });
      worker.postMessage({ id, texts });
    });
  }
  async close(): Promise<void> {
    const worker = this.worker;
    this.worker = undefined;
    if (worker) await worker.terminate();
    for (const item of this.pending.values()) {
      clearTimeout(item.timer);
      item.cleanup();
      item.reject(new Error("向量服务停止"));
    }
    this.pending.clear();
  }
}
export function cosine(a: number[], b: number[]): number {
  if (a.length !== b.length) return 0;
  let product = 0,
    aa = 0,
    bb = 0;
  for (let i = 0; i < a.length; i++) {
    product += a[i] * b[i];
    aa += a[i] * a[i];
    bb += b[i] * b[i];
  }
  return product / (Math.sqrt(aa * bb) || 1);
}
