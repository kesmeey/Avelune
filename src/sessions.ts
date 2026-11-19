import { randomUUID, createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  statSync,
  constants,
} from "node:fs";
import path from "node:path";
import type { AppDatabase } from "./database.ts";

export interface PreparedSession {
  file: string;
  summary: string;
  conversationId: string;
  pending?: boolean;
}

/** Old session stays active until the replacement contains the summary and commits. */
export class SessionService {
  private readonly database: AppDatabase;
  private readonly directory: string;
  private readonly summarize: (
    file: string,
    signal?: AbortSignal,
  ) => Promise<string>;
  private readonly budget: number;
  constructor(
    database: AppDatabase,
    directory: string,
    summarize: (file: string, signal?: AbortSignal) => Promise<string>,
    budgetTokens = 100000,
  ) {
    this.database = database;
    this.directory = directory;
    this.summarize = summarize;
    this.budget = budgetTokens;
    mkdirSync(directory, { recursive: true });
    database.sql.exec(
      "CREATE TABLE IF NOT EXISTS sessions(conversation_id TEXT PRIMARY KEY,file TEXT NOT NULL,generation INTEGER NOT NULL DEFAULT 0,pending TEXT)",
    );
    database.sql.exec(
      "CREATE TABLE IF NOT EXISTS native_session_entries(session_file TEXT NOT NULL,entry_id TEXT NOT NULL,parent_id TEXT,type TEXT NOT NULL,payload_hash TEXT NOT NULL,PRIMARY KEY(session_file,entry_id)); CREATE TABLE IF NOT EXISTS run_native_sessions(run_id TEXT PRIMARY KEY,conversation_id TEXT NOT NULL,file TEXT NOT NULL,session_id TEXT,source_hash TEXT NOT NULL,entries INTEGER NOT NULL,compactions INTEGER NOT NULL,bytes INTEGER NOT NULL,recorded_at TEXT NOT NULL)",
    );
  }

  private hash(file: string): string {
    return createHash("sha256").update(readFileSync(file)).digest("hex");
  }

  async prepare(
    conversationId: string,
    signal?: AbortSignal,
    historyBudget = this.budget,
  ): Promise<PreparedSession> {
    if (!/^[\w-]{1,100}$/.test(conversationId)) throw new Error("会话标识无效");
    const sql = this.database.sql;
    sql
      .prepare(
        "INSERT OR IGNORE INTO sessions(conversation_id,file) VALUES(?,?)",
      )
      .run(
        conversationId,
        path.join(this.directory, `${conversationId}.jsonl`),
      );
    const session = sql
      .prepare("SELECT * FROM sessions WHERE conversation_id=?")
      .get(conversationId)!;
    if (session.pending) {
      const pending = JSON.parse(String(session.pending));
      if (
        this.commit({
          file: pending.file,
          summary: pending.summary,
          conversationId,
          pending: true,
        })
      )
        return this.prepare(conversationId, signal, historyBudget);
      if (
        existsSync(String(session.file)) &&
        this.hash(String(session.file)) === pending.sourceHash
      )
        return { ...pending, conversationId, pending: true };
      sql
        .prepare("UPDATE sessions SET pending=NULL WHERE conversation_id=?")
        .run(conversationId);
    }
    const file = String(session.file);
    if (
      !existsSync(file) ||
      statSync(file).size / 3 < Math.max(1, historyBudget)
    )
      return { file, summary: "", conversationId };
    signal?.throwIfAborted();
    const sourceHash = this.hash(file);
    const archive = path.join(
      this.directory,
      `archive-${conversationId}-${randomUUID()}.jsonl`,
    );
    copyFileSync(file, archive, constants.COPYFILE_EXCL);
    let summary = "";
    try {
      summary = (await this.summarize(archive, signal)).trim();
    } catch {
      return { file, summary: "", conversationId };
    }
    signal?.throwIfAborted();
    if (
      summary.length < 20 ||
      summary.length > 4000 ||
      this.hash(file) !== sourceHash
    )
      return { file, summary: "", conversationId };
    const target = path.join(
      this.directory,
      `${conversationId}-${Number(session.generation) + 1}-${randomUUID()}.jsonl`,
    );
    const pending = { file: target, summary, sourceHash, archive };
    sql
      .prepare("UPDATE sessions SET pending=? WHERE conversation_id=?")
      .run(JSON.stringify(pending), conversationId);
    return { ...pending, conversationId, pending: true };
  }

  commit(prepared: PreparedSession): boolean {
    if (
      !prepared.pending ||
      !existsSync(prepared.file) ||
      statSync(prepared.file).size === 0
    )
      return false;
    const content = readFileSync(prepared.file, "utf8");
    const encoded = JSON.stringify(prepared.summary).slice(1, -1);
    if (!content.includes(encoded)) return false;
    // A partially written native session must be recovered by pi before the switch.
    try {
      for (const line of content.split(/\r?\n/).filter(Boolean))
        JSON.parse(line);
    } catch {
      return false;
    }
    return this.database.transaction(() => {
      const row = this.database.sql
        .prepare("SELECT * FROM sessions WHERE conversation_id=?")
        .get(prepared.conversationId);
      if (!row?.pending) return false;
      const pending = JSON.parse(String(row.pending));
      if (
        pending.file !== prepared.file ||
        pending.summary !== prepared.summary ||
        !existsSync(String(row.file)) ||
        this.hash(String(row.file)) !== pending.sourceHash
      )
        return false;
      this.database.sql
        .prepare(
          "UPDATE sessions SET file=?,generation=generation+1,pending=NULL WHERE conversation_id=?",
        )
        .run(prepared.file, prepared.conversationId);
      return true;
    });
  }
  record(runId: string, conversationId: string, file: string): void {
    if (!existsSync(file)) return;
    const bytes = readFileSync(file);
    if (bytes.length > 64 * 1024 * 1024)
      throw new Error("原生会话超过索引预算");
    const entries = bytes
      .toString("utf8")
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    this.database.transaction(() => {
      for (const [index, entry] of entries.entries())
        this.database.sql
          .prepare(
            "INSERT OR REPLACE INTO native_session_entries VALUES(?,?,?,?,?)",
          )
          .run(
            file,
            String(entry.id ?? index),
            entry.parentId ?? null,
            entry.type ?? "legacy",
            createHash("sha256").update(JSON.stringify(entry)).digest("hex"),
          );
      this.database.sql
        .prepare(
          "INSERT OR REPLACE INTO run_native_sessions VALUES(?,?,?,?,?,?,?,?,?)",
        )
        .run(
          runId,
          conversationId,
          file,
          entries.find((entry) => entry.type === "session")?.id ?? null,
          createHash("sha256").update(bytes).digest("hex"),
          entries.length,
          entries.filter((entry) => entry.type === "compaction").length,
          bytes.length,
          new Date().toISOString(),
        );
    });
  }
}
