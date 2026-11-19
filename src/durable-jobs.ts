import { createHash, randomUUID } from "node:crypto";
import type { AppDatabase } from "./database.ts";

export interface JobHandler {
  execute(payload: any, signal: AbortSignal, id: string): Promise<unknown>;
  replaySafe: boolean;
  concurrency?: number;
  timeoutMs?: number;
  maxAttempts?: number;
}
export class JobDeferred extends Error {}

/** Persistent background work. A timed-out handler retains its slot until it really stops. */
export class DurableJobs {
  private readonly database: AppDatabase;
  private readonly handlers = new Map<string, JobHandler>();
  private readonly running = new Map<
    string,
    { kind: string; controller: AbortController; work: Promise<void> }
  >();
  private timer?: ReturnType<typeof setInterval>;
  private enabled = false;
  private readonly redact: (text: string) => string;
  constructor(database: AppDatabase, redact = (text: string) => text) {
    this.database = database;
    this.redact = redact;
    database.sql.exec(`CREATE TABLE IF NOT EXISTS background_jobs(
      id TEXT PRIMARY KEY,kind TEXT NOT NULL,dedupe_key TEXT NOT NULL UNIQUE,
      status TEXT NOT NULL,attempts INTEGER NOT NULL DEFAULT 0,available_at INTEGER NOT NULL,
      payload TEXT NOT NULL,result TEXT,error TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS background_jobs_due ON background_jobs(status,available_at);`);
  }
  register(kind: string, handler: JobHandler): void {
    this.handlers.set(kind, handler);
    this.database.sql
      .prepare(
        "UPDATE background_jobs SET status=?,error='service restarted',updated_at=? WHERE kind=? AND status='running'",
      )
      .run(
        handler.replaySafe ? "queued" : "unknown",
        new Date().toISOString(),
        kind,
      );
  }
  enqueue(kind: string, key: string, payload: unknown): any {
    const id = randomUUID(),
      now = new Date().toISOString();
    const encoded = JSON.stringify(payload);
    const fingerprint = createHash("sha256").update(encoded).digest("hex");
    const dedupe = kind + ":" + key;
    const existing = this.database.sql
      .prepare("SELECT * FROM background_jobs WHERE dedupe_key=?")
      .get(dedupe);
    if (existing) {
      if (
        createHash("sha256").update(String(existing.payload)).digest("hex") !==
        fingerprint
      )
        throw new Error("后台操作标识冲突");
      return existing;
    }
    this.database.sql
      .prepare(
        "INSERT INTO background_jobs VALUES(?,?,?,'queued',0,?,?,NULL,NULL,?,?)",
      )
      .run(id, kind, dedupe, Date.now(), encoded, now, now);
    queueMicrotask(() => this.pump());
    return this.get(id);
  }
  get(id: string): any {
    return this.database.sql
      .prepare("SELECT * FROM background_jobs WHERE id=?")
      .get(id);
  }
  list(kind?: string): any[] {
    return (
      kind
        ? this.database.sql
            .prepare(
              "SELECT * FROM background_jobs WHERE kind=? ORDER BY created_at DESC LIMIT 100",
            )
            .all(kind)
        : this.database.sql
            .prepare(
              "SELECT * FROM background_jobs ORDER BY created_at DESC LIMIT 100",
            )
            .all()
    ).map((row) => ({
      ...row,
      payload: JSON.parse(String(row.payload)),
      result: row.result ? JSON.parse(String(row.result)) : undefined,
    }));
  }
  start(): void {
    if (this.enabled) return;
    this.enabled = true;
    this.timer = setInterval(() => this.pump(), 1000);
    this.timer.unref();
    this.pump();
  }
  async stop(): Promise<void> {
    this.enabled = false;
    if (this.timer) clearInterval(this.timer);
    for (const item of this.running.values())
      item.controller.abort(new Error("后台服务停止"));
    await Promise.allSettled(
      [...this.running.values()].map((item) => item.work),
    );
  }
  cancel(id: string): void {
    this.database.sql
      .prepare(
        "UPDATE background_jobs SET status='cancelled',updated_at=? WHERE id=? AND status IN ('queued','running')",
      )
      .run(new Date().toISOString(), id);
    this.running.get(id)?.controller.abort(new Error("后台任务已取消"));
  }
  retry(id: string): void {
    const row = this.get(id),
      handler = row && this.handlers.get(row.kind);
    if (
      !row ||
      !handler ||
      !handler.replaySafe ||
      !["failed", "cancelled", "waiting_configuration"].includes(row.status)
    )
      throw new Error("该后台操作需要先核对实际结果");
    this.database.sql
      .prepare(
        "UPDATE background_jobs SET status='queued',attempts=0,available_at=?,error=NULL WHERE id=?",
      )
      .run(Date.now(), id);
    this.pump();
  }
  private pump(): void {
    if (!this.enabled) return;
    for (const row of this.database.sql
      .prepare(
        "SELECT * FROM background_jobs WHERE status='queued' AND available_at<=? ORDER BY available_at LIMIT 100",
      )
      .all(Date.now())) {
      if (this.running.size >= 4) break;
      const kind = String(row.kind),
        handler = this.handlers.get(kind);
      if (
        !handler ||
        [...this.running.values()].filter((x) => x.kind === kind).length >=
          (handler.concurrency ?? 1)
      )
        continue;
      const id = String(row.id),
        controller = new AbortController();
      this.database.sql
        .prepare(
          "UPDATE background_jobs SET status='running',attempts=attempts+1,updated_at=? WHERE id=? AND status='queued'",
        )
        .run(new Date().toISOString(), id);
      const timer = setTimeout(
        () =>
          controller.abort(new DOMException("后台任务超时", "TimeoutError")),
        handler.timeoutMs ?? 120000,
      );
      const work = Promise.resolve()
        .then(() =>
          handler.execute(
            JSON.parse(String(row.payload)),
            controller.signal,
            id,
          ),
        )
        .then((result) => {
          controller.signal.throwIfAborted();
          this.database.sql
            .prepare(
              "UPDATE background_jobs SET status='completed',result=?,error=NULL,updated_at=? WHERE id=? AND status='running'",
            )
            .run(JSON.stringify(result ?? null), new Date().toISOString(), id);
        })
        .catch((error) => {
          const retry =
            handler.replaySafe &&
            !controller.signal.aborted &&
            Number(row.attempts) + 1 < (handler.maxAttempts ?? 3);
          this.database.sql
            .prepare(
              "UPDATE background_jobs SET status=?,available_at=?,error=?,updated_at=? WHERE id=? AND status='running'",
            )
            .run(
              error instanceof JobDeferred
                ? "waiting_configuration"
                : retry
                  ? "queued"
                  : controller.signal.aborted
                    ? "cancelled"
                    : "failed",
              Date.now() + Math.min(60000, 1000 * 2 ** Number(row.attempts)),
              this.redact(String(error?.message ?? error)).slice(0, 2000),
              new Date().toISOString(),
              id,
            );
        })
        .finally(() => {
          clearTimeout(timer);
          this.running.delete(id);
          this.pump();
        });
      this.running.set(id, { kind, controller, work });
    }
  }
}
