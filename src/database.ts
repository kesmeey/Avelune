import { DatabaseSync } from "node:sqlite";
import { existsSync, mkdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

const TABLES = new Set([
  "requests",
  "notifications",
  "delegations",
  "deliveries",
  "schedules",
]);

export interface RecordStorage {
  read(): unknown;
  write(value: unknown): void;
  commitImport?(): void;
}

/** One connection owned by the application. Network work never runs inside transaction(). */
export class AppDatabase {
  readonly sql: DatabaseSync;
  private depth = 0;

  constructor(file: string) {
    if (file !== ":memory:") mkdirSync(path.dirname(file), { recursive: true });
    this.sql = new DatabaseSync(file);
    this.sql.exec(
      "PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL;",
    );
    this.migrate();
  }

  transaction<T>(action: () => T): T {
    const name = `nested_${this.depth++}`;
    this.sql.exec(this.depth === 1 ? "BEGIN IMMEDIATE" : `SAVEPOINT ${name}`);
    try {
      const result = action();
      if (result instanceof Promise) throw new Error("数据库事务必须同步完成");
      this.sql.exec(this.depth === 1 ? "COMMIT" : `RELEASE SAVEPOINT ${name}`);
      return result;
    } catch (error) {
      this.sql.exec(
        this.depth === 1
          ? "ROLLBACK"
          : `ROLLBACK TO SAVEPOINT ${name}; RELEASE SAVEPOINT ${name}`,
      );
      throw error;
    } finally {
      this.depth--;
    }
  }

  private migrate(): void {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS schema_migrations(version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS settings(key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS imports(source TEXT PRIMARY KEY, imported_at TEXT NOT NULL, count INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS conversations(
        id TEXT PRIMARY KEY, title TEXT NOT NULL, project_path TEXT NOT NULL DEFAULT '',
        mode TEXT NOT NULL DEFAULT 'assist', created_at TEXT NOT NULL, updated_at TEXT NOT NULL, archived_at TEXT
      );
      CREATE TABLE IF NOT EXISTS messages(
        id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES conversations(id),
        role TEXT NOT NULL CHECK(role IN ('user','assistant','system')), text TEXT NOT NULL,
        created_at TEXT NOT NULL, payload TEXT NOT NULL CHECK(json_valid(payload))
      );
      CREATE INDEX IF NOT EXISTS messages_conversation ON messages(conversation_id, created_at);
      CREATE TABLE IF NOT EXISTS runs(
        id TEXT PRIMARY KEY, conversation_id TEXT, parent_run_id TEXT, request_id TEXT,
        kind TEXT NOT NULL, status TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL,
        payload TEXT NOT NULL CHECK(json_valid(payload))
      );
      CREATE INDEX IF NOT EXISTS runs_request ON runs(request_id);
      CREATE INDEX IF NOT EXISTS runs_parent ON runs(parent_run_id,status);
      CREATE TABLE IF NOT EXISTS run_events(
        sequence INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT, type TEXT NOT NULL,
        created_at TEXT NOT NULL, payload TEXT NOT NULL CHECK(json_valid(payload))
      );
      CREATE INDEX IF NOT EXISTS run_events_run ON run_events(run_id, sequence);
      CREATE TABLE IF NOT EXISTS tool_invocations(
        run_id TEXT NOT NULL, call_id TEXT NOT NULL, name TEXT NOT NULL, status TEXT NOT NULL,
        started_at TEXT NOT NULL, finished_at TEXT, payload TEXT NOT NULL CHECK(json_valid(payload)),
        PRIMARY KEY(run_id,call_id)
      );
      CREATE TABLE IF NOT EXISTS artifacts(
        id TEXT PRIMARY KEY, run_id TEXT, owner TEXT NOT NULL, path TEXT NOT NULL,
        name TEXT NOT NULL, kind TEXT NOT NULL, bytes INTEGER NOT NULL, created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS artifact_relations(artifact_id TEXT PRIMARY KEY REFERENCES artifacts(id),tool_call_id TEXT,upload_ids TEXT NOT NULL DEFAULT '[]');
      CREATE TABLE IF NOT EXISTS uploads(
        id TEXT PRIMARY KEY, owner TEXT NOT NULL, path TEXT NOT NULL, name TEXT NOT NULL,
        bytes INTEGER NOT NULL, created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS schedule_occurrences(
        schedule_id TEXT NOT NULL, scheduled_at TEXT NOT NULL, request_id TEXT NOT NULL,
        created_at TEXT NOT NULL, PRIMARY KEY(schedule_id,scheduled_at)
      );
      CREATE TABLE IF NOT EXISTS operations(
        id TEXT PRIMARY KEY, kind TEXT NOT NULL, fingerprint TEXT NOT NULL,
        status TEXT NOT NULL, result TEXT, created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS recovery_items(id TEXT PRIMARY KEY,run_id TEXT,operation_id TEXT,status TEXT NOT NULL,kind TEXT NOT NULL,evidence TEXT NOT NULL,resolution TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS reviews(
        id TEXT PRIMARY KEY, payload TEXT NOT NULL CHECK(json_valid(payload)), updated_at TEXT NOT NULL
      );
    `);
    for (const table of TABLES)
      this.sql.exec(`
      CREATE TABLE IF NOT EXISTS ${table}(
        id TEXT PRIMARY KEY, payload TEXT NOT NULL CHECK(json_valid(payload)),
        status TEXT GENERATED ALWAYS AS (json_extract(payload,'$.status')) VIRTUAL,
        created_at TEXT GENERATED ALWAYS AS (json_extract(payload,'$.createdAt')) VIRTUAL
      ); CREATE INDEX IF NOT EXISTS ${table}_status ON ${table}(status,created_at);`);
    this.sql
      .prepare("INSERT OR IGNORE INTO schema_migrations VALUES(1,?)")
      .run(new Date().toISOString());
    this.sql
      .prepare("INSERT OR IGNORE INTO schema_migrations VALUES(2,?)")
      .run(new Date().toISOString());
    if (!this.setting("activeConversation")) {
      const conversation = this.createConversation(
        "新对话",
        "",
        "assist",
        "default",
      );
      this.setSetting("activeConversation", conversation.id);
    }
    this.sql
      .prepare(
        "UPDATE runs SET status='interrupted', updated_at=? WHERE status IN ('preparing','queued','running','stopping','waiting_input')",
      )
      .run(new Date().toISOString());
  }

  setting<T = string>(key: string): T | undefined {
    const row = this.sql
      .prepare("SELECT value FROM settings WHERE key=?")
      .get(key);
    return row ? (JSON.parse(String(row.value)) as T) : undefined;
  }

  setSetting(key: string, value: unknown): void {
    this.sql
      .prepare(
        "INSERT INTO settings VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
      )
      .run(key, JSON.stringify(value));
  }

  collection(
    table: string,
    field: string,
    legacyFile?: string,
    onWrite?: (records: any[]) => void,
  ): RecordStorage {
    if (!TABLES.has(table)) throw new Error("未知数据集合");
    let pending: any;
    if (
      legacyFile &&
      !this.sql.prepare("SELECT 1 FROM imports WHERE source=?").get(legacyFile)
    ) {
      pending = existsSync(legacyFile)
        ? JSON.parse(readFileSync(legacyFile, "utf8"))
        : { version: 1, [field]: [] };
      if (pending.version !== 1 || !Array.isArray(pending[field]))
        throw new Error(`旧数据格式无效 ${legacyFile}`);
    }
    const commitImport = () => {
      if (!pending || !legacyFile) return;
      this.transaction(() => {
        const data = pending;
        if (
          !this.sql
            .prepare("SELECT 1 FROM imports WHERE source=?")
            .get(legacyFile)
        ) {
          const insert = this.sql.prepare(
            `INSERT OR IGNORE INTO ${table}(id,payload) VALUES(?,?)`,
          );
          for (const record of data[field]) {
            if (!record.id) throw new Error(`旧数据缺少 id ${legacyFile}`);
            insert.run(record.id, JSON.stringify(record));
          }
          onWrite?.(data[field]);
          this.sql
            .prepare("INSERT INTO imports VALUES(?,?,?)")
            .run(legacyFile, new Date().toISOString(), data[field].length);
        }
      });
      pending = undefined;
    };
    return {
      read: () =>
        pending
          ? structuredClone(pending)
          : {
              version: 1,
              [field]: this.sql
                .prepare(`SELECT payload FROM ${table} ORDER BY rowid`)
                .all()
                .map((row) => JSON.parse(String(row.payload))),
            },
      commitImport,
      write: (value: any) =>
        this.transaction(() => {
          commitImport();
          const records = value[field];
          if (!Array.isArray(records)) throw new Error("数据库集合内容无效");
          const keep = new Set(records.map((record) => record.id));
          for (const row of this.sql.prepare(`SELECT id FROM ${table}`).all())
            if (!keep.has(row.id))
              this.sql.prepare(`DELETE FROM ${table} WHERE id=?`).run(row.id);
          const previous = new Map(
            this.sql
              .prepare(`SELECT id,payload FROM ${table}`)
              .all()
              .map((row) => [row.id, row.payload]),
          );
          const put = this.sql.prepare(
            `INSERT INTO ${table}(id,payload) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload`,
          );
          const changed = [];
          for (const record of records) {
            const payload = JSON.stringify(record);
            if (previous.get(record.id) !== payload) {
              put.run(record.id, payload);
              changed.push(record);
            }
          }
          onWrite?.(changed);
        }),
    };
  }

  createConversation(
    title = "新对话",
    projectPath = "",
    mode = "assist",
    id: string = randomUUID(),
  ): any {
    const now = new Date().toISOString();
    this.sql
      .prepare(
        "INSERT INTO conversations(id,title,project_path,mode,created_at,updated_at) VALUES(?,?,?,?,?,?)",
      )
      .run(
        id,
        title.trim().slice(0, 120) || "新对话",
        projectPath,
        mode,
        now,
        now,
      );
    return this.conversation(id);
  }

  conversation(id: string): any {
    return this.sql.prepare("SELECT * FROM conversations WHERE id=?").get(id);
  }
  conversations(): any[] {
    return this.sql
      .prepare(
        "SELECT * FROM conversations WHERE archived_at IS NULL ORDER BY updated_at DESC",
      )
      .all();
  }

  addMessage(
    message: any,
    conversationId = this.setting<string>("activeConversation")!,
  ): boolean {
    const result = this.sql
      .prepare("INSERT OR IGNORE INTO messages VALUES(?,?,?,?,?,?)")
      .run(
        message.id,
        conversationId,
        message.role,
        message.text,
        message.t,
        JSON.stringify(message),
      );
    if (result.changes)
      this.sql
        .prepare("UPDATE conversations SET updated_at=? WHERE id=?")
        .run(message.t, conversationId);
    return Boolean(result.changes);
  }

  messages(conversationId: string, limit = 300): any[] {
    return this.sql
      .prepare(
        "SELECT payload FROM (SELECT rowid,payload FROM messages WHERE conversation_id=? ORDER BY rowid DESC LIMIT ?) ORDER BY rowid",
      )
      .all(conversationId, Math.min(10000, Math.max(1, limit)))
      .map((row) => JSON.parse(String(row.payload)));
  }

  event(type: string, payload: unknown, runId?: string): number {
    return Number(
      this.sql
        .prepare(
          "INSERT INTO run_events(run_id,type,created_at,payload) VALUES(?,?,?,?)",
        )
        .run(
          runId ?? null,
          type,
          new Date().toISOString(),
          JSON.stringify(payload),
        ).lastInsertRowid,
    );
  }

  events(after: number, runId?: string): any[] {
    const rows = runId
      ? this.sql
          .prepare(
            "SELECT * FROM run_events WHERE sequence>? AND run_id=? ORDER BY sequence LIMIT 500",
          )
          .all(after, runId)
      : this.sql
          .prepare(
            "SELECT * FROM run_events WHERE sequence>? ORDER BY sequence LIMIT 500",
          )
          .all(after);
    return rows.map((row) => ({
      ...row,
      payload: JSON.parse(String(row.payload)),
    }));
  }

  close(): void {
    this.sql.close();
  }
}
