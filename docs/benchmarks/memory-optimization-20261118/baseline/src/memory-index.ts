import type { AppDatabase } from "./database.ts";
import type { MemoryService } from "./memory-service.ts";
import { EmbeddingService, cosine } from "./embedding-service.ts";
export const MEMORY_BGE_MINIMUM = 0.45;
export class MemoryIndex {
  private readonly db: AppDatabase;
  private readonly memory: MemoryService;
  readonly embeddings: EmbeddingService;
  private busy = false;
  private controller?: AbortController;
  private timer?: ReturnType<typeof setInterval>;
  private work?: Promise<void>;
  constructor(
    db: AppDatabase,
    memory: MemoryService,
    embeddings: EmbeddingService,
  ) {
    this.db = db;
    this.memory = memory;
    this.embeddings = embeddings;
    memory.attachSemantic((query, candidates, signal) =>
      this.search(query, candidates, signal),
    );
  }
  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.process();
    }, 3000);
    this.timer.unref();
    this.db.sql
      .prepare(
        "UPDATE memory_index_jobs SET status='queued' WHERE status='running'",
      )
      .run();
    void this.process();
  }
  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    this.controller?.abort();
    await this.work;
    await this.embeddings.close();
  }
  rebuild(): void {
    this.db.transaction(() => {
      this.db.sql.exec(
        "DELETE FROM memory_search;DELETE FROM memory_vectors;DELETE FROM memory_index_jobs;",
      );
      const add = this.db.sql.prepare(
          "INSERT INTO memory_search(item_id,body) VALUES(?,?)",
        ),
        job = this.db.sql.prepare(
          "INSERT INTO memory_index_jobs(item_id,version,status,updated_at) VALUES(?,?,'queued',?)",
        );
      for (const item of this.memory.list()) {
        add.run(item.id, item.body);
        job.run(item.id, item.version, new Date().toISOString());
      }
    });
    void this.process();
  }
  status(): any {
    return {
      model: this.embeddings.model,
      revision: this.embeddings.revision,
      jobs: this.db.sql
        .prepare(
          "SELECT status,count(*) AS count FROM memory_index_jobs GROUP BY status",
        )
        .all(),
      vectors: this.db.sql
        .prepare("SELECT count(*) AS count FROM memory_vectors")
        .get()?.count,
    };
  }
  process(): Promise<void> {
    if (this.busy) return this.work ?? Promise.resolve();
    this.busy = true;
    this.controller = new AbortController();
    this.work = this.processBatch(this.controller.signal).finally(() => {
      this.busy = false;
    });
    return this.work;
  }
  private async processBatch(signal: AbortSignal): Promise<void> {
    for (const job of this.db.sql
      .prepare(
        "SELECT * FROM memory_index_jobs WHERE status='queued' AND attempts<3 ORDER BY updated_at LIMIT 16",
      )
      .all()) {
      if (signal.aborted) return;
      const item = this.memory.get(String(job.item_id));
      if (!item || item.status !== "active") {
        this.db.sql
          .prepare("DELETE FROM memory_index_jobs WHERE item_id=?")
          .run(job.item_id);
        continue;
      }
      this.db.sql
        .prepare(
          "UPDATE memory_index_jobs SET status='running',attempts=attempts+1 WHERE item_id=? AND version=?",
        )
        .run(item.id, item.version);
      try {
        const [vector] = await this.embeddings.embed([item.body], signal, {
          timeoutMs: 15000,
        });
        signal.throwIfAborted();
        this.db.transaction(() => {
          const current = this.memory.get(item.id);
          if (current?.status !== "active" || current.version !== item.version)
            return;
          this.db.sql
            .prepare("INSERT OR REPLACE INTO memory_vectors VALUES(?,?,?,?)")
            .run(
              item.id,
              item.version,
              this.embeddings.model + "@" + this.embeddings.revision,
              JSON.stringify(vector),
            );
          this.db.sql
            .prepare(
              "UPDATE memory_index_jobs SET status='completed',error=NULL WHERE item_id=? AND version=?",
            )
            .run(item.id, item.version);
        });
      } catch (error) {
        this.db.sql
          .prepare(
            "UPDATE memory_index_jobs SET status=?,error=? WHERE item_id=? AND version=?",
          )
          .run(
            signal.aborted ? "queued" : "unavailable",
            String(error instanceof Error ? error.message : error).slice(
              0,
              1000,
            ),
            item.id,
            item.version,
          );
      }
    }
  }
  async search(
    query: string,
    candidates: any[],
    signal?: AbortSignal,
  ): Promise<any[]> {
    // These are short personal facts, rather than long articles. Calibration on
    // disjoint fixtures favours the raw query over the article-search instruction.
    const [queryVector] = await this.embeddings.embed([query], signal);
    const scored = [];
    for (const item of candidates) {
      const row = this.db.sql
        .prepare(
          "SELECT vector FROM memory_vectors WHERE item_id=? AND version=? AND model=?",
        )
        .get(
          item.id,
          item.version,
          this.embeddings.model + "@" + this.embeddings.revision,
        );
      if (row) {
        const score = cosine(queryVector, JSON.parse(String(row.vector)));
        const minimum = this.embeddings.model.includes("bge-") ? MEMORY_BGE_MINIMUM : 0.35;
        if (score >= minimum) scored.push({ ...item, semanticScore: score });
      }
    }
    return scored
      .sort((a, b) => b.semanticScore - a.semanticScore)
      .slice(0, 30);
  }
}
