import { randomUUID } from "node:crypto";
export class ResourceScheduler {
  private readonly capacity: number;
  private active = 0;
  private readonly keys = new Set<string>();
  private readonly queue: Array<{
    id: string;
    priority: number;
    at: number;
    key?: string;
    signal?: AbortSignal;
    accept: (release: () => void) => void;
    reject: (reason: unknown) => void;
    abort: () => void;
  }> = [];
  constructor(capacity = 2) {
    if (!Number.isInteger(capacity) || capacity < 1 || capacity > 32)
      throw new Error("执行并发额度无效");
    this.capacity = capacity;
  }
  acquire(
    priority: number,
    key?: string,
    signal?: AbortSignal,
  ): Promise<() => void> {
    signal?.throwIfAborted();
    return new Promise((accept, reject) => {
      const id = randomUUID(),
        abort = () => {
          const index = this.queue.findIndex((job) => job.id === id);
          if (index >= 0) {
            this.queue.splice(index, 1);
            reject(signal?.reason ?? new Error("排队已取消"));
          }
        };
      this.queue.push({
        id,
        priority,
        at: Date.now(),
        key,
        signal,
        accept,
        reject,
        abort,
      });
      signal?.addEventListener("abort", abort, { once: true });
      this.pump();
    });
  }
  private pump(): void {
    while (this.active < this.capacity) {
      this.queue.sort(
        (a, b) =>
          a.priority -
            Math.floor((Date.now() - a.at) / 30000) -
            (b.priority - Math.floor((Date.now() - b.at) / 30000)) ||
          a.at - b.at,
      );
      const index = this.queue.findIndex(
        (job) => !job.key || !this.keys.has(job.key),
      );
      if (index < 0) return;
      const job = this.queue.splice(index, 1)[0];
      job.signal?.removeEventListener("abort", job.abort);
      if (job.signal?.aborted) {
        job.reject(job.signal.reason);
        continue;
      }
      this.active++;
      if (job.key) this.keys.add(job.key);
      let released = false;
      job.accept(() => {
        if (released) return;
        released = true;
        this.active--;
        if (job.key) this.keys.delete(job.key);
        this.pump();
      });
    }
  }
  snapshot(): any {
    return {
      capacity: this.capacity,
      active: this.active,
      queued: this.queue.map(({ id, priority, key, at }) => ({
        id,
        priority,
        key,
        waitMs: Date.now() - at,
      })),
    };
  }
}
