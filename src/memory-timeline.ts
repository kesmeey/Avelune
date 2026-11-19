import type { AppDatabase } from "./database.ts";

/** Valid time and knowledge time are separate. Superseded assertions remain queryable. */
export class MemoryTimeline {
  private readonly db: AppDatabase;
  constructor(db: AppDatabase) {
    this.db = db;
    db.sql
      .exec(`CREATE TABLE IF NOT EXISTS memory_snapshots(item_id TEXT NOT NULL,version INTEGER NOT NULL,snapshot TEXT NOT NULL,scope TEXT NOT NULL,PRIMARY KEY(item_id,version));
      CREATE TABLE IF NOT EXISTS memory_assertions(id INTEGER PRIMARY KEY,item_id TEXT NOT NULL,version INTEGER NOT NULL,valid_from TEXT NOT NULL,valid_until TEXT,recorded_from TEXT NOT NULL,recorded_until TEXT);
      CREATE INDEX IF NOT EXISTS memory_assertions_time ON memory_assertions(item_id,recorded_until,valid_from,valid_until);`);
    // Scope belongs to each historical version: an item's current scope may have
    // changed since an assertion was recorded. Materialize it once so ordinary
    // scoped reads do not deserialize every other project's snapshot first.
    if (!db.sql.prepare("PRAGMA table_info(memory_snapshots)").all()
      .some((column) => column.name === "scope")) {
      db.transaction(() => {
        const invalid = db.sql.prepare(`SELECT count(*) AS n FROM memory_snapshots
          WHERE CASE WHEN json_valid(snapshot) THEN json_type(snapshot,'$.scope') IS NOT 'text' ELSE 1 END`).get();
        if (Number(invalid?.n)) throw new Error("历史记忆快照的作用域无效，无法迁移");
        db.sql.exec("ALTER TABLE memory_snapshots ADD COLUMN scope TEXT NOT NULL DEFAULT ''");
        db.sql.exec("UPDATE memory_snapshots SET scope=json_extract(snapshot,'$.scope')");
      });
    }
    db.sql.exec("CREATE INDEX IF NOT EXISTS memory_snapshots_scope ON memory_snapshots(scope,item_id,version)");
    // Pre-timeline installations only have reliable metadata for the current version.
    for (const row of db.sql
      .prepare("SELECT * FROM memory_items WHERE status<>'deleted'")
      .all()) {
      if (
        !db.sql
          .prepare("SELECT 1 FROM memory_snapshots WHERE item_id=?")
          .get(row.id)
      )
        this.record(row, true);
    }
  }
  record(item: any, initial = false): void {
    if (typeof item.scope !== "string") throw new Error("记忆快照的作用域无效");
    const now = String(item.updated_at),
      start = String(item.valid_from),
      end = item.valid_until ? String(item.valid_until) : null;
    const previous = this.db.sql
      .prepare(
        "SELECT * FROM memory_assertions WHERE item_id=? AND recorded_until IS NULL",
      )
      .all(item.id);
    const insert = this.db.sql.prepare(
      "INSERT INTO memory_assertions(item_id,version,valid_from,valid_until,recorded_from) VALUES(?,?,?,?,?)",
    );
    this.db.sql
      .prepare(
        "UPDATE memory_assertions SET recorded_until=? WHERE item_id=? AND recorded_until IS NULL",
      )
      .run(now, item.id);
    for (const assertion of previous) {
      const oldStart = String(assertion.valid_from),
        oldEnd = assertion.valid_until ? String(assertion.valid_until) : null;
      if (oldStart < start) {
        const beforeEnd = oldEnd && oldEnd < start ? oldEnd : start;
        if (beforeEnd > oldStart)
          insert.run(item.id, assertion.version, oldStart, beforeEnd, now);
      }
      if (end && (!oldEnd || oldEnd > end)) {
        const afterStart = oldStart > end ? oldStart : end;
        if (!oldEnd || afterStart < oldEnd)
          insert.run(item.id, assertion.version, afterStart, oldEnd, now);
      }
    }
    this.db.sql
      .prepare("INSERT OR REPLACE INTO memory_snapshots(item_id,version,snapshot,scope) VALUES(?,?,?,?)")
      .run(item.id, item.version, JSON.stringify(item), item.scope);
    insert.run(item.id, item.version, start, end, now);
  }
  at(
    owner: string,
    validAt: string,
    knownAt = new Date().toISOString(),
    scope?: string,
  ): any[] {
    if (scope !== undefined && typeof scope !== "string") throw new Error("记忆查询的作用域无效");
    for (const date of [validAt, knownAt])
      if (!Number.isFinite(Date.parse(date)))
        throw new Error("时间查询参数无效");
    return this.db.sql
      .prepare(
        `SELECT s.snapshot,a.valid_from AS assertion_from,a.valid_until AS assertion_until FROM memory_assertions a
      JOIN memory_snapshots s ON s.item_id=a.item_id AND s.version=a.version
      JOIN memory_items m ON m.id=a.item_id
      WHERE m.owner=? AND m.status='active' AND a.valid_from<=? AND (a.valid_until IS NULL OR a.valid_until>?)
      AND a.recorded_from<=? AND (a.recorded_until IS NULL OR a.recorded_until>?)
      ${scope === undefined ? "" : "AND s.scope IN ('',?)"} ORDER BY a.recorded_from DESC`,
      )
      .all(owner, validAt, validAt, knownAt, knownAt, ...(scope === undefined ? [] : [scope]))
      .map((row) => ({
        ...JSON.parse(String(row.snapshot)),
        valid_from: row.assertion_from,
        valid_until: row.assertion_until,
      }));
  }
  purge(id: string): void {
    this.db.sql
      .prepare("DELETE FROM memory_assertions WHERE item_id=?")
      .run(id);
    this.db.sql.prepare("DELETE FROM memory_snapshots WHERE item_id=?").run(id);
  }
}
