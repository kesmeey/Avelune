import type { AppDatabase } from "./database.ts";
import type { MemoryService } from "./memory-service.ts";
import { EmbeddingService, cosine } from "./embedding-service.ts";
export const MEMORY_BGE_MINIMUM = 0.45;
const VECTOR_BATCH_SIZE = 256;
const PARSED_VECTOR_CACHE_ENTRIES = 1024;
const PARSED_VECTOR_CACHE_BYTES = 32 * 1024 * 1024;
export class MemoryIndex {
  private readonly db: AppDatabase;
  private readonly memory: MemoryService;
  readonly embeddings: EmbeddingService;
  private busy = false;
  private controller?: AbortController;
  private timer?: ReturnType<typeof setInterval>;
  private work?: Promise<void>;
  private readonly parsedVectors = new Map<string, { source: string; vector: number[]; bytes: number }>();
  private parsedVectorBytes = 0;
  private vectorGeneration?: number;
  private vectorModel?: string;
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
        "UPDATE memory_index_jobs SET status='queued' WHERE status='running' AND item_id IN (SELECT id FROM memory_items WHERE owner=?)",
      )
      .run(this.memory.owner);
    void this.process();
  }
  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    this.controller?.abort();
    await this.work;
    await this.embeddings.close();
    this.clearVectorCache();
  }
  rebuild(): void {
    this.clearVectorCache();
    this.db.transaction(() => {
      // All owners share the tables, while each indexer owns only its service's
      // records. Rebuilding one owner's derived data must leave the others live.
      for (const table of ["memory_search", "memory_vectors", "memory_index_jobs"])
        this.db.sql.prepare(
          `DELETE FROM ${table} WHERE item_id IN (SELECT id FROM memory_items WHERE owner=?)`,
        ).run(this.memory.owner);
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
  private clearVectorCache(): void {
    this.parsedVectors.clear();
    this.parsedVectorBytes = 0;
  }
  private parseVector(key: string, source: string): number[] {
    const cached = this.parsedVectors.get(key);
    if (cached) {
      this.parsedVectors.delete(key);
      this.parsedVectorBytes -= cached.bytes;
      if (cached.source === source) {
        this.parsedVectors.set(key, cached);
        this.parsedVectorBytes += cached.bytes;
        return cached.vector;
      }
    }
    const vector: number[] = JSON.parse(source);
    // Bound both entry count and payload size; an unusually large vector can be
    // scored without retaining it in the cache. This is not a result cache.
    const bytes = Buffer.byteLength(source) + vector.length * 8;
    if (bytes <= PARSED_VECTOR_CACHE_BYTES) {
      this.parsedVectors.set(key, { source, vector, bytes });
      this.parsedVectorBytes += bytes;
      while (this.parsedVectors.size > PARSED_VECTOR_CACHE_ENTRIES || this.parsedVectorBytes > PARSED_VECTOR_CACHE_BYTES) {
        const oldest = this.parsedVectors.keys().next().value!;
        this.parsedVectorBytes -= this.parsedVectors.get(oldest)!.bytes;
        this.parsedVectors.delete(oldest);
      }
    }
    return vector;
  }
  status(): any {
    return {
      model: this.embeddings.model,
      revision: this.embeddings.revision,
      jobs: this.db.sql
        .prepare(
          "SELECT j.status,count(*) AS count FROM memory_index_jobs j JOIN memory_items m ON m.id=j.item_id WHERE m.owner=? GROUP BY j.status",
        )
        .all(this.memory.owner),
      vectors: this.db.sql
        .prepare("SELECT count(*) AS count FROM memory_vectors v JOIN memory_items m ON m.id=v.item_id WHERE m.owner=?")
        .get(this.memory.owner)?.count,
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
        "SELECT j.* FROM memory_index_jobs j JOIN memory_items m ON m.id=j.item_id WHERE m.owner=? AND j.status='queued' AND j.attempts<3 ORDER BY j.updated_at LIMIT 16",
      )
      .all(this.memory.owner)) {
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
    signal?.throwIfAborted();
    const model = this.embeddings.model + "@" + this.embeddings.revision;
    const generation = Number(this.db.setting("memoryGeneration:" + this.memory.owner) ?? 0);
    if (generation !== this.vectorGeneration || model !== this.vectorModel) {
      this.clearVectorCache();
      this.vectorGeneration = generation;
      this.vectorModel = model;
    }
    const vectors = new Map<string, string>();
    for (let offset = 0; offset < candidates.length; offset += VECTOR_BATCH_SIZE) {
      signal?.throwIfAborted();
      const requested = candidates.slice(offset, offset + VECTOR_BATCH_SIZE)
        .map((item) => [item.id, item.version]);
      // Query exact (id, version, model) rows, including historical versions.
      // Read the stored body even on a cache hit: deletes/rebuilds and a replaced
      // vector at the same version must take effect immediately.
      for (const row of this.db.sql.prepare(
        `SELECT v.item_id,v.version,v.vector FROM json_each(?) requested
        JOIN memory_vectors v ON v.item_id=json_extract(requested.value,'$[0]')
        AND v.version=json_extract(requested.value,'$[1]') AND v.model=?`,
      ).all(JSON.stringify(requested), model)) {
        vectors.set(JSON.stringify([row.item_id, Number(row.version), model]), String(row.vector));
      }
    }
    const scored = [];
    for (const item of candidates) {
      const key = JSON.stringify([item.id, Number(item.version), model]);
      const source = vectors.get(key);
      if (source !== undefined) {
        const score = cosine(queryVector, this.parseVector(key, source));
        const minimum = this.embeddings.model.includes("bge-") ? MEMORY_BGE_MINIMUM : 0.35;
        if (score >= minimum) scored.push({ ...item, semanticScore: score });
      }
    }
    return scored
      .sort((a, b) => b.semanticScore - a.semanticScore)
      .slice(0, 30);
  }
}
