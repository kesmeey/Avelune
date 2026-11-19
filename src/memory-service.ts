import { randomUUID, createHash } from "node:crypto";
import type { AppDatabase } from "./database.ts";
import { canonicalPath } from "./policy.ts";
import { MemoryTimeline } from "./memory-timeline.ts";
import {
  validatePreference,
  updateSet,
  preferenceSchema,
} from "./preferences.ts";
import { ConflictError } from "./application-errors.ts";
import { memoryLexicalEvidence, MEMORY_IDENTIFIER_BOOST } from "./memory-ranking.ts";

export type MemoryKind =
  | "profile"
  | "preference"
  | "project"
  | "experience"
  | "fact";
export type MemoryOrigin =
  | "explicit"
  | "correction"
  | "inferred"
  | "tool"
  | "import";
export interface MemoryWrite {
  kind: MemoryKind;
  text: string;
  key?: string;
  value?: unknown;
  projectPath?: string;
  origin?: MemoryOrigin;
  sourceId?: string;
  sourceType?: string;
  validFrom?: string;
  validUntil?: string;
  expectedVersion?: number;
  rootSourceIds?: string[];
  reason?: string;
}

export class MemoryService {
  private readonly database: AppDatabase;
  readonly owner: string;
  readonly timeline: MemoryTimeline;
  private readonly clock: () => string;
  private semantic?: (
    query: string,
    candidates: any[],
    signal?: AbortSignal,
  ) => Promise<any[]>;
  private readonly profileCache = new Map<
    string,
    { generation: number; expires: number; items: Map<string, any> }
  >();
  constructor(
    database: AppDatabase,
    owner: string,
    clock = () => new Date().toISOString(),
  ) {
    this.database = database;
    this.owner = owner;
    this.clock = clock;
    database.sql.exec(`
      CREATE TABLE IF NOT EXISTS memory_items(
        id TEXT PRIMARY KEY, owner TEXT NOT NULL, kind TEXT NOT NULL, scope TEXT NOT NULL,
        attribute TEXT NOT NULL, version INTEGER NOT NULL, status TEXT NOT NULL,
        origin TEXT NOT NULL, body TEXT NOT NULL, value_json TEXT, valid_from TEXT NOT NULL,
        valid_until TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS memory_attribute ON memory_items(owner,scope,kind,attribute)
        WHERE attribute<>'' AND status='active';
      CREATE INDEX IF NOT EXISTS memory_scope_status ON memory_items(owner,status,scope,kind);
      CREATE TABLE IF NOT EXISTS memory_versions(
        item_id TEXT NOT NULL REFERENCES memory_items(id), version INTEGER NOT NULL,
        body TEXT NOT NULL, value_json TEXT, origin TEXT NOT NULL, created_at TEXT NOT NULL,
        valid_from TEXT NOT NULL, valid_until TEXT, reason TEXT,
        PRIMARY KEY(item_id,version)
      );
      CREATE TABLE IF NOT EXISTS memory_evidence(
        id TEXT PRIMARY KEY, item_id TEXT NOT NULL REFERENCES memory_items(id), version INTEGER NOT NULL,
        source_type TEXT NOT NULL, source_id TEXT NOT NULL, created_at TEXT NOT NULL,
        UNIQUE(item_id,version,source_type,source_id)
      );
      CREATE TABLE IF NOT EXISTS memory_proposals(
        id TEXT PRIMARY KEY, owner TEXT NOT NULL, item_id TEXT, base_version INTEGER,
        status TEXT NOT NULL, payload TEXT NOT NULL, created_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS memory_usage(
        run_id TEXT NOT NULL, item_id TEXT NOT NULL, version INTEGER NOT NULL, reason TEXT NOT NULL,
        PRIMARY KEY(run_id,item_id)
      );
      CREATE TABLE IF NOT EXISTS memory_source_exclusions(owner TEXT NOT NULL, source_hash TEXT NOT NULL, PRIMARY KEY(owner,source_hash));
      CREATE VIRTUAL TABLE IF NOT EXISTS memory_search USING fts5(item_id UNINDEXED, body, tokenize='unicode61');
      CREATE TABLE IF NOT EXISTS memory_sources(id TEXT PRIMARY KEY,source_type TEXT NOT NULL,root_ids TEXT NOT NULL,created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS memory_source_records(id TEXT PRIMARY KEY,run_id TEXT NOT NULL,call_id TEXT NOT NULL,conversation_id TEXT NOT NULL,body TEXT NOT NULL,created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS memory_evidence_roots(item_id TEXT NOT NULL,version INTEGER NOT NULL,source_id TEXT NOT NULL,root_id TEXT NOT NULL,PRIMARY KEY(item_id,version,source_id,root_id));
      CREATE TABLE IF NOT EXISTS memory_index_jobs(item_id TEXT PRIMARY KEY,version INTEGER NOT NULL,status TEXT NOT NULL,attempts INTEGER NOT NULL DEFAULT 0,error TEXT,updated_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS memory_vectors(item_id TEXT NOT NULL,version INTEGER NOT NULL,model TEXT NOT NULL,vector TEXT NOT NULL,PRIMARY KEY(item_id,version,model));
      CREATE TABLE IF NOT EXISTS memory_retrievals(run_id TEXT PRIMARY KEY,path TEXT NOT NULL,elapsed_ms REAL NOT NULL,detail TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS memory_import_batches(id TEXT PRIMARY KEY,source TEXT NOT NULL,created_at TEXT NOT NULL,report TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS memory_import_records(source_id TEXT PRIMARY KEY,item_id TEXT NOT NULL,fingerprint TEXT NOT NULL,original TEXT NOT NULL,imported_at TEXT NOT NULL);
    `);
    this.timeline = new MemoryTimeline(database);
  }

  private hash(source: string): string {
    return createHash("sha256").update(source).digest("hex");
  }

  private validate(input: MemoryWrite): MemoryWrite {
    if (
      !input ||
      !["profile", "preference", "project", "experience", "fact"].includes(
        input.kind,
      )
    )
      throw new Error("记忆类型无效");
    if (
      typeof input.text !== "string" ||
      !input.text.trim() ||
      input.text.length > 20000
    )
      throw new Error("记忆内容需要 1 至 20000 字符");
    if (input.key && (input.key.length > 200 || input.key.includes("\0")))
      throw new Error("偏好属性键无效");
    for (const date of [input.validFrom, input.validUntil])
      if (date && !Number.isFinite(Date.parse(date)))
        throw new Error("记忆有效时间无效");
    if (
      input.validUntil &&
      Date.parse(input.validUntil) <=
        Date.parse(input.validFrom ?? new Date().toISOString())
    )
      throw new Error("记忆有效结束时间需晚于开始时间");
    if (
      input.kind === "project" &&
      !input.projectPath &&
      input.origin !== "import"
    )
      throw new Error("项目记忆需要项目作用域");
    validatePreference(input.key, input.value, input.projectPath ?? "");
    return {
      ...input,
      text: input.text.trim(),
      key: input.key?.trim(),
      projectPath: input.projectPath ? canonicalPath(input.projectPath) : "",
      origin: input.origin ?? "explicit",
      validFrom: input.validFrom
        ? new Date(input.validFrom).toISOString()
        : undefined,
      validUntil: input.validUntil
        ? new Date(input.validUntil).toISOString()
        : undefined,
    };
  }

  remember(raw: MemoryWrite, targetId?: string): any {
    const previous = targetId ? this.get(targetId) : undefined;
    const input = this.validate({
      ...(previous
        ? {
            key: previous.attribute,
            value: previous.value,
            projectPath: previous.scope,
          }
        : {}),
      ...raw,
    });
    if (input.origin === "inferred") return this.propose(input, targetId);
    return this.save(input, targetId);
  }

  private save(input: MemoryWrite, targetId?: string): any {
    return this.database.transaction(() => {
      const sql = this.database.sql;
      const existing = targetId
        ? this.get(targetId)
        : input.key
          ? sql
              .prepare(
                "SELECT * FROM memory_items WHERE owner=? AND scope=? AND kind=? AND attribute=? AND status='active'",
              )
              .get(this.owner, input.projectPath ?? "", input.kind, input.key)
          : undefined;
      if (targetId && !existing) throw new Error("记忆不存在");
      if (existing && input.expectedVersion === undefined)
        throw new ConflictError("更新已有属性需要提供当前版本，请先读取后纠正");
      if (existing?.status === "deleted") throw new Error("该记忆已被遗忘");
      if (
        input.expectedVersion !== undefined &&
        Number(existing?.version ?? 0) !== input.expectedVersion
      )
        throw new ConflictError("记忆版本冲突，请重新读取后修改");
      const id = (existing?.id as string) ?? randomUUID();
      const version = Number(existing?.version ?? 0) + 1;
      const now = this.clock();
      const validFrom = input.validFrom ?? now;
      const value =
        input.value === undefined
          ? (existing?.value_json ?? null)
          : JSON.stringify(input.value);
      sql
        .prepare(
          `INSERT INTO memory_items VALUES(?,?,?,?,?,?,'active',?,?,?,?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET kind=excluded.kind,scope=excluded.scope,attribute=excluded.attribute,
        version=excluded.version,status='active',origin=excluded.origin,body=excluded.body,value_json=excluded.value_json,
        valid_from=excluded.valid_from,valid_until=excluded.valid_until,updated_at=excluded.updated_at`,
        )
        .run(
          id,
          this.owner,
          input.kind,
          input.projectPath ?? "",
          input.key ?? existing?.attribute ?? "",
          version,
          input.origin ?? "explicit",
          input.text,
          value,
          validFrom,
          input.validUntil ?? null,
          (existing?.created_at as string) ?? now,
          now,
        );
      sql
        .prepare("INSERT INTO memory_versions VALUES(?,?,?,?,?,?,?,?,?)")
        .run(
          id,
          version,
          input.text,
          value,
          input.origin ?? "explicit",
          now,
          validFrom,
          input.validUntil ?? null,
          input.reason ?? (existing ? "更新或纠正" : "新增"),
        );
      if (input.sourceId)
        sql
          .prepare("INSERT INTO memory_evidence VALUES(?,?,?,?,?,?)")
          .run(
            randomUUID(),
            id,
            version,
            input.sourceType ?? "message",
            input.sourceId,
            now,
          );
      if (input.sourceId) {
        const roots = this.sourceRoots(
          input.sourceId,
          input.rootSourceIds,
          input.sourceType ?? "message",
        );
        for (const root of roots)
          sql
            .prepare(
              "INSERT OR IGNORE INTO memory_evidence_roots VALUES(?,?,?,?)",
            )
            .run(id, version, input.sourceId, root);
      }
      sql.prepare("DELETE FROM memory_search WHERE item_id=?").run(id);
      sql
        .prepare("INSERT INTO memory_search(item_id,body) VALUES(?,?)")
        .run(id, input.text);
      const item = this.get(id);
      this.timeline.record(item);
      this.changed(id, version);
      return item;
    });
  }

  get(id: string): any {
    const row = this.database.sql
      .prepare("SELECT * FROM memory_items WHERE owner=? AND id=?")
      .get(this.owner, id);
    return row
      ? {
          ...row,
          value: row.value_json
            ? JSON.parse(String(row.value_json))
            : undefined,
        }
      : undefined;
  }

  list(
    options: { projectPath?: string; status?: string; kind?: string } = {},
  ): any[] {
    const sql = this.database.sql,
      params = [this.owner, options.status ?? "active"];
    if (options.kind) params.push(options.kind);
    if (options.projectPath !== undefined) params.push(options.projectPath);
    return sql
      .prepare(
        `SELECT * FROM memory_items WHERE owner=? AND status=?
        ${options.kind ? "AND kind=?" : ""}
        ${options.projectPath === undefined ? "" : "AND scope IN ('',?)"}
        ORDER BY updated_at DESC`,
      )
      .all(...params)
      .map((row) => ({
        ...row,
        value: row.value_json ? JSON.parse(String(row.value_json)) : undefined,
      }));
  }

  recall(
    query: string,
    projectPath = "",
    limit = 20,
    at = new Date().toISOString(),
    knownAt = new Date().toISOString(),
    allProjects = false,
  ): any[] {
    return this.rankLexical(query, this.candidates(projectPath, at, knownAt, allProjects), limit);
  }

  private candidates(projectPath: string, at: string, knownAt: string, allProjects = false): any[] {
    return this.timeline.at(
      this.owner,
      new Date(at).toISOString(),
      new Date(knownAt).toISOString(),
      allProjects ? undefined : projectPath ? canonicalPath(projectPath) : "",
    );
  }

  private rankLexical(query: string, candidates: any[], limit: number): any[] {
    if (!query.trim()) return candidates.slice(0, Math.min(100000, limit));
    const terms = [
      ...new Set(query.toLowerCase().match(/[\p{L}\p{N}_./\\-]+/gu) ?? []),
    ].slice(0, 30);
    const fullText = new Map<string, number>();
    if (terms.length) {
      const expression = terms
        .map((term) => '"' + term.replace(/"/g, '""') + '"')
        .join(" OR ");
      for (const row of this.database.sql
        .prepare(
          "SELECT item_id,bm25(memory_search) AS rank FROM memory_search WHERE memory_search MATCH ? LIMIT 100",
        )
        .all(expression))
        fullText.set(String(row.item_id), -Number(row.rank));
    }
    return candidates
      .map((row) => {
        const text = (
          String(row.body) +
          " " +
          String(row.attribute ?? "") +
          " " +
          JSON.stringify(row.value ?? "")
        ).toLowerCase();
        let score = fullText.get(row.id) ?? 0;
        for (const term of terms) {
          if (text.includes(term)) score += 3;
          // Chinese names and short queries are also matched without a tokenizer dependency.
          if (/[\p{Script=Han}]/u.test(term))
            for (let i = 0; i < term.length - 1; i++)
              if (text.includes(term.slice(i, i + 2))) score += 0.5;
        }
        return { ...row, score };
      })
      .filter((row) => row.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, Math.min(100, Math.max(1, limit)));
  }

  buildContext(
    query: string,
    projectPath: string,
    runId: string,
    budget = 1800,
  ): any[] {
    const current = this.recall("", projectPath, 100);
    const preferences = new Map<string, any>();
    for (const item of current
      .filter((item) => ["profile", "preference"].includes(item.kind))
      .reverse()) {
      const key = `${item.kind}:${item.attribute || item.id}`;
      const old = preferences.get(key);
      if (!old || (item.scope === projectPath && old.scope !== projectPath))
        preferences.set(key, item);
    }
    const selected = new Map<string, any>();
    let chars = 0;
    for (const item of [
      ...preferences.values(),
      ...this.recall(query, projectPath, 30),
    ]) {
      if (selected.has(item.id) || chars + item.body.length > budget) continue;
      selected.set(item.id, item);
      chars += item.body.length;
      this.database.sql
        .prepare("INSERT OR REPLACE INTO memory_usage VALUES(?,?,?,?)")
        .run(
          runId,
          item.id,
          item.version,
          ["profile", "preference"].includes(item.kind)
            ? "当前有效偏好"
            : "相关内容检索",
        );
    }
    return [...selected.values()];
  }

  explain(id: string): any {
    const item = this.get(id);
    if (!item) throw new Error("记忆不存在");
    return {
      item,
      support: this.support(id),
      imports: this.database.sql
        .prepare(
          "SELECT source_id,original,imported_at FROM memory_import_records WHERE item_id=?",
        )
        .all(id)
        .map((row) => ({ ...row, original: JSON.parse(String(row.original)) })),
      versions: this.database.sql
        .prepare(
          "SELECT * FROM memory_versions WHERE item_id=? ORDER BY version DESC",
        )
        .all(id),
      evidence: this.database.sql
        .prepare(
          "SELECT * FROM memory_evidence WHERE item_id=? ORDER BY created_at",
        )
        .all(id)
        .map((evidence) => ({
          ...evidence,
          roots: this.database.sql
            .prepare(
              "SELECT root_id FROM memory_evidence_roots WHERE item_id=? AND version=? AND source_id=?",
            )
            .all(id, evidence.version, evidence.source_id)
            .map(
              (root) =>
                this.database.sql
                  .prepare(
                    "SELECT id,conversation_id,text,created_at FROM messages WHERE id=?",
                  )
                  .get(String(root.root_id)) ??
                this.database.sql
                  .prepare(
                    "SELECT id,run_id,call_id,body AS text,created_at FROM memory_source_records WHERE id=?",
                  )
                  .get(String(root.root_id)) ?? { id: root.root_id },
            ),
        })),
      usage: this.database.sql
        .prepare("SELECT * FROM memory_usage WHERE item_id=?")
        .all(id),
    };
  }

  forget(id: string, purge = false, expectedVersion?: number): void {
    this.database.transaction(() => {
      const item = this.get(id);
      if (!item) throw new Error("记忆不存在");
      if (expectedVersion !== undefined && item.version !== expectedVersion)
        throw new ConflictError("记忆版本冲突");
      const sql = this.database.sql;
      for (const row of sql
        .prepare("SELECT source_id FROM memory_evidence WHERE item_id=?")
        .all(id))
        sql
          .prepare("INSERT OR IGNORE INTO memory_source_exclusions VALUES(?,?)")
          .run(this.owner, this.hash(String(row.source_id)));
      for (const row of sql
        .prepare("SELECT root_id FROM memory_evidence_roots WHERE item_id=?")
        .all(id))
        sql
          .prepare("INSERT OR IGNORE INTO memory_source_exclusions VALUES(?,?)")
          .run(this.owner, this.hash(String(row.root_id)));
      sql
        .prepare("UPDATE memory_items SET status=?,updated_at=? WHERE id=?")
        .run(purge ? "deleted" : "inactive", new Date().toISOString(), id);
      sql.prepare("DELETE FROM memory_search WHERE item_id=?").run(id);
      sql.prepare("DELETE FROM memory_proposals WHERE item_id=?").run(id);
      for (const proposal of this.proposals())
        if (
          (proposal.input.rootSourceIds ?? []).some((root: string) =>
            this.excluded(root),
          ) ||
          this.excluded(proposal.input.sourceId)
        )
          sql
            .prepare("DELETE FROM memory_proposals WHERE id=?")
            .run(proposal.id);
      sql.prepare("DELETE FROM memory_vectors WHERE item_id=?").run(id);
      sql.prepare("DELETE FROM memory_index_jobs WHERE item_id=?").run(id);
      this.changed(id, Number(item.version), false);
      if (purge) {
        sql
          .prepare(
            "UPDATE memory_items SET body='',value_json=NULL,attribute='' WHERE id=?",
          )
          .run(id);
        sql.prepare("DELETE FROM memory_versions WHERE item_id=?").run(id);
        sql.prepare("DELETE FROM memory_evidence WHERE item_id=?").run(id);
        sql
          .prepare("DELETE FROM memory_evidence_roots WHERE item_id=?")
          .run(id);
        sql
          .prepare(
            "UPDATE memory_import_records SET original='{}' WHERE item_id=?",
          )
          .run(id);
        for (const batch of sql
          .prepare("SELECT id,report FROM memory_import_batches")
          .all()) {
          const report = JSON.parse(String(batch.report));
          report.conflicts = (report.conflicts ?? []).filter(
            (conflict: any) => conflict.itemId !== id,
          );
          sql
            .prepare("UPDATE memory_import_batches SET report=? WHERE id=?")
            .run(JSON.stringify(report), batch.id);
        }
        this.timeline.purge(id);
      }
    });
  }

  propose(raw: MemoryWrite, targetId?: string): any {
    const previous = targetId ? this.get(targetId) : undefined;
    const input = this.validate({
      ...(previous
        ? {
            key: previous.attribute,
            value: previous.value,
            projectPath: previous.scope,
          }
        : {}),
      ...raw,
    });
    if (!input.sourceId) throw new Error("推断候选需要原始来源");
    const roots = this.sourceRoots(
      input.sourceId,
      input.rootSourceIds,
      input.sourceType ?? "message",
    );
    if (
      this.database.sql
        .prepare(
          "SELECT 1 FROM memory_source_exclusions WHERE owner=? AND source_hash=?",
        )
        .get(this.owner, this.hash(input.sourceId)) ||
      roots.some((root) => this.excluded(root))
    )
      throw new Error("该来源已排除重新提取");
    const existing = targetId
      ? this.get(targetId)
      : input.key
        ? this.list({ projectPath: input.projectPath }).find(
            (row) =>
              row.scope === input.projectPath &&
              row.kind === input.kind &&
              row.attribute === input.key,
          )
        : undefined;
    targetId = targetId ?? existing?.id;
    if (targetId && !existing) throw new Error("目标记忆不存在");
    const id = createHash("sha256")
      .update(
        JSON.stringify([
          this.owner,
          targetId ?? "",
          existing?.version ?? 0,
          input.kind,
          input.key,
          input.text,
          input.projectPath,
          roots.sort(),
        ]),
      )
      .digest("hex");
    const previousProposal = this.database.sql
      .prepare("SELECT id,status FROM memory_proposals WHERE id=?")
      .get(id);
    if (previousProposal) return previousProposal;
    this.database.sql
      .prepare("INSERT INTO memory_proposals VALUES(?,?,?,?,'pending',?,?)")
      .run(
        id,
        this.owner,
        targetId ?? null,
        existing?.version ?? null,
        JSON.stringify({
          ...input,
          rootSourceIds: roots,
          independentSources: roots.length,
          confidence: Math.min(0.89, 0.45 + Math.log2(roots.length + 1) * 0.12),
        }),
        new Date().toISOString(),
      );
    return { id, status: "pending", baseVersion: existing?.version };
  }

  proposals(): any[] {
    return this.database.sql
      .prepare(
        "SELECT * FROM memory_proposals WHERE owner=? ORDER BY created_at DESC",
      )
      .all(this.owner)
      .map((row) => ({ ...row, input: JSON.parse(String(row.payload)) }));
  }

  resolveProposal(id: string, accept: boolean): any {
    return this.database.transaction(() => {
      const proposal = this.database.sql
        .prepare(
          "SELECT * FROM memory_proposals WHERE id=? AND owner=? AND status='pending'",
        )
        .get(id, this.owner);
      if (!proposal) throw new Error("待处理候选不存在");
      const input = JSON.parse(String(proposal.payload));
      let item;
      if (accept) {
        if (
          this.database.sql
            .prepare(
              "SELECT 1 FROM memory_source_exclusions WHERE owner=? AND source_hash=?",
            )
            .get(this.owner, this.hash(input.sourceId))
        )
          throw new Error("该来源已被遗忘");
        item = this.save(
          {
            ...input,
            origin: "correction",
            reason: "用户确认推断候选",
            expectedVersion: proposal.base_version ?? undefined,
          },
          (proposal.item_id as string | undefined) ?? undefined,
        );
      }
      this.database.sql
        .prepare("UPDATE memory_proposals SET status=? WHERE id=?")
        .run(accept ? "accepted" : "rejected", id);
      return item ?? { id, status: "rejected" };
    });
  }

  importEntries(entries: any[], source: string): number {
    return this.database.transaction(() => {
      let count = 0;
      const report = {
        total: entries.length,
        imported: 0,
        duplicates: 0,
        invalid: 0,
        excluded: 0,
        unscoped: 0,
        conflicts: [] as any[],
        errors: [] as any[],
      };
      for (const entry of entries) {
        const sourceId = `${source}:${entry.pageId ?? entry.id ?? this.hash(JSON.stringify(entry))}`;
        const fingerprint = this.hash(JSON.stringify(entry));
        const original = this.database.sql
          .prepare("SELECT * FROM memory_import_records WHERE source_id=?")
          .get(sourceId);
        if (original) {
          if (original.fingerprint === fingerprint) report.duplicates++;
          else
            report.conflicts.push({
              sourceId,
              itemId: original.item_id,
              reason: "原条目发生变化，保留当前用户版本，需人工核对",
              incoming: entry,
            });
          continue;
        }
        if (
          this.database.sql
            .prepare("SELECT 1 FROM memory_evidence WHERE source_id=?")
            .get(sourceId)
        ) {
          report.duplicates++;
          continue;
        }
        if (
          this.database.sql
            .prepare(
              "SELECT 1 FROM memory_source_exclusions WHERE owner=? AND source_hash=?",
            )
            .get(this.owner, this.hash(sourceId))
        ) {
          report.excluded++;
          continue;
        }
        const text = entry.text ?? entry.body;
        if (typeof text !== "string" || !text.trim()) {
          report.invalid++;
          continue;
        }
        try {
          const kind: MemoryKind =
            entry.kind === "profile"
              ? "profile"
              : entry.kind === "taste"
                ? "preference"
                : entry.kind === "project"
                  ? "project"
                  : "fact";
          const scope = entry.projectPath
              ? canonicalPath(entry.projectPath)
              : "",
            existing = entry.key
              ? this.list({ projectPath: scope }).find(
                  (item) =>
                    item.kind === kind &&
                    item.attribute === entry.key &&
                    item.scope === scope,
                )
              : undefined;
          if (existing) {
            report.conflicts.push({
              sourceId,
              itemId: existing.id,
              reason: "属性已存在，导入不得覆盖当前版本",
              incoming: entry,
            });
            continue;
          }
          const imported = this.remember({
            kind,
            text,
            origin: "import",
            sourceId,
            sourceType: source,
            projectPath:
              entry.projectPath && typeof entry.projectPath === "string"
                ? entry.projectPath
                : undefined,
            key: entry.key,
            value: entry.value,
            validFrom:
              (entry.date || entry.t) &&
              Number.isFinite(Date.parse(entry.date || entry.t))
                ? new Date(entry.date || entry.t).toISOString()
                : undefined,
          });
          this.database.sql
            .prepare("INSERT INTO memory_import_records VALUES(?,?,?,?,?)")
            .run(
              sourceId,
              imported.id,
              fingerprint,
              JSON.stringify(entry),
              this.clock(),
            );
          if (
            (kind === "project" && !entry.projectPath) ||
            (["profile", "preference"].includes(kind) &&
              !entry.key &&
              !entry.projectPath &&
              entry.scopeType !== "global")
          ) {
            report.unscoped++;
            this.database.sql
              .prepare("UPDATE memory_items SET status='inactive' WHERE id=?")
              .run(imported.id);
            this.database.sql
              .prepare("DELETE FROM memory_search WHERE item_id=?")
              .run(imported.id);
            this.database.sql
              .prepare(
                "UPDATE memory_versions SET reason='导入项目作用域待核对' WHERE item_id=?",
              )
              .run(imported.id);
          }
          count++;
        } catch (error) {
          report.invalid++;
          report.errors.push({
            sourceId,
            error: error instanceof Error ? error.message : "条目校验失败",
          });
        }
      }
      report.imported = count;
      this.database.sql
        .prepare("INSERT INTO memory_import_batches VALUES(?,?,?,?)")
        .run(
          randomUUID(),
          source,
          new Date().toISOString(),
          JSON.stringify(report),
        );
      return count;
    });
  }

  private changed(id: string, version: number, index = true): void {
    this.profileCache.clear();
    const generation =
      Number(this.database.setting("memoryGeneration:" + this.owner) ?? 0) + 1;
    this.database.setSetting("memoryGeneration:" + this.owner, generation);
    if (index)
      this.database.sql
        .prepare(
          "INSERT INTO memory_index_jobs(item_id,version,status,updated_at) VALUES(?,?,'queued',?) ON CONFLICT(item_id) DO UPDATE SET version=excluded.version,status='queued',attempts=0,error=NULL,updated_at=excluded.updated_at",
        )
        .run(id, version, new Date().toISOString());
    this.database.event("memory_changed", {
      id,
      version,
      status: this.get(id)?.status,
    });
  }
  excluded(sourceId: string): boolean {
    return !!this.database.sql
      .prepare(
        "SELECT 1 FROM memory_source_exclusions WHERE owner=? AND source_hash=?",
      )
      .get(this.owner, this.hash(sourceId));
  }
  sourceRoots(
    sourceId: string,
    inherited?: string[],
    sourceType = "message",
  ): string[] {
    const known = this.database.sql
      .prepare("SELECT root_ids FROM memory_sources WHERE id=?")
      .get(sourceId);
    if (known) return JSON.parse(String(known.root_ids));
    const roots = [
      ...new Set(
        (inherited?.length ? inherited : [sourceId]).flatMap((root) => {
          const row = this.database.sql
            .prepare("SELECT root_ids FROM memory_sources WHERE id=?")
            .get(root);
          return row ? JSON.parse(String(row.root_ids)) : [root];
        }),
      ),
    ].sort() as string[];
    if (!roots.length || roots.length > 100) throw new Error("来源链无效");
    this.database.sql
      .prepare("INSERT INTO memory_sources VALUES(?,?,?,?)")
      .run(
        sourceId,
        sourceType,
        JSON.stringify(roots),
        new Date().toISOString(),
      );
    return roots;
  }
  support(id: string): any {
    const roots = this.database.sql
      .prepare(
        "SELECT DISTINCT root_id FROM memory_evidence_roots WHERE item_id=? AND version=(SELECT version FROM memory_items WHERE id=?) ORDER BY root_id",
      )
      .all(id, id)
      .map((row) => String(row.root_id));
    return {
      rootSourceIds: roots,
      independentSources: roots.length,
      confidence: Math.min(0.89, 0.45 + Math.log2(roots.length + 1) * 0.12),
    };
  }
  patchSet(
    id: string,
    op: "replace" | "add" | "remove",
    values: string[],
    expectedVersion: number,
  ): any {
    const item = this.get(id);
    if (!item) throw new Error("记忆不存在");
    const rule = preferenceSchema[item.attribute];
    if (rule?.type !== "set") throw new Error("该属性不是集合偏好");
    const value = updateSet(item.value, op, values);
    return this.remember(
      {
        kind: item.kind,
        text: rule.description + "：" + value.join("、"),
        key: item.attribute,
        projectPath: item.scope,
        value,
        expectedVersion,
        origin: "correction",
        sourceId: "ui:" + randomUUID(),
      },
      id,
    );
  }
  schema(): unknown {
    return preferenceSchema;
  }
  attachSemantic(
    search: (
      query: string,
      candidates: any[],
      signal?: AbortSignal,
    ) => Promise<any[]>,
  ): void {
    this.semantic = search;
  }
  async search(
    query: string,
    projectPath = "",
    limit = 20,
    options: {
      at?: string;
      knownAt?: string;
      signal?: AbortSignal;
      runId?: string;
      allProjects?: boolean;
    } = {},
  ): Promise<any[]> {
    const started = performance.now(),
      at = options.at ?? new Date().toISOString();
    // Both paths must rank the same time/scope snapshot. Reading it once also
    // avoids parsing the full timeline a second time for semantic candidates.
    const candidates = this.candidates(
      projectPath,
      at,
      options.knownAt ?? new Date().toISOString(),
      options.allProjects,
    );
    const lexical = this.rankLexical(query, candidates, 100);
    let results = lexical,
      path = "keyword",
      error = "";
    try {
      options.signal?.throwIfAborted();
      if (this.semantic && query.trim()) {
        const all = candidates.slice(0, 100000);
        const semantic = await this.semantic(query, all, options.signal);
        const byId = new Map<string, any>();
        for (const [rank, item] of lexical.entries()) {
          const evidence = memoryLexicalEvidence(query, item.body);
          if (!evidence.contentMatches) continue;
          byId.set(item.id, {
            ...item,
            score: 0.35 / (40 + rank) + evidence.identifierCoverage * MEMORY_IDENTIFIER_BOOST,
            retrieval: "keyword",
          });
        }
        for (const [rank, item] of semantic.entries()) {
          const old = byId.get(item.id);
          byId.set(item.id, {
            ...item,
            // Weak Chinese fragment overlap must not outweigh a substantially closer vector match.
            score:
              (old?.score ?? 0) +
              1 / (40 + rank) +
              Math.max(0, item.semanticScore ?? 0) / 20 +
              (old ? 0 : memoryLexicalEvidence(query, item.body).identifierCoverage * MEMORY_IDENTIFIER_BOOST),
            retrieval: old ? "hybrid" : "semantic",
          });
        }
        results = [...byId.values()].sort((a, b) => b.score - a.score);
        path = "hybrid";
      }
    } catch (failure) {
      options.signal?.throwIfAborted();
      error =
        failure instanceof Error ? failure.message : "semantic unavailable";
      path = "keyword_fallback";
    }
    if (options.runId)
      this.database.sql
        .prepare("INSERT OR REPLACE INTO memory_retrievals VALUES(?,?,?,?)")
        .run(
          options.runId,
          path,
          performance.now() - started,
          JSON.stringify({ error, matched: results.length }),
        );
    return results.slice(0, Math.min(100, Math.max(1, limit)));
  }
  async context(input: {
    query: string;
    projectPath: string;
    runId: string;
    role: string;
    task?: unknown;
    budget?: number;
    profileBudget?: number;
    signal?: AbortSignal;
  }): Promise<any> {
    input.signal?.throwIfAborted();
    const matches = await this.search(input.query, input.projectPath, 30, {
      signal: input.signal,
      runId: input.runId,
    });
    input.signal?.throwIfAborted();
    // Resolve the effective profile after asynchronous search so a correction or
    // forget during embedding can invalidate an earlier preference candidate.
    const budget = input.budget ?? 1800,
      profileBudget = Math.min(input.profileBudget ?? 600, budget),
      generation = Number(
        this.database.setting("memoryGeneration:" + this.owner) ?? 0,
      );
    const profileKey = (item: { kind: MemoryKind; attribute?: string; id: string }): string | undefined => {
      if (item.kind !== "profile" && item.kind !== "preference") return undefined;
      return item.attribute ? `${item.kind}:attribute:${item.attribute}` : `${item.kind}:item:${item.id}`;
    };
    const key = input.projectPath + ":" + input.role;
    let cached = this.profileCache.get(key);
    if (
      !cached ||
      cached.generation !== generation ||
      cached.expires <= Date.now()
    ) {
      const preferences = new Map<string, any>();
      for (const item of this.recall("", input.projectPath, 100000)) {
        const id = profileKey(item);
        if (id === undefined) continue;
        const old = preferences.get(id);
        if (
          !old ||
          (!!item.scope && !old.scope) ||
          (item.scope === old.scope &&
            ["explicit", "correction"].includes(item.origin) &&
            !["explicit", "correction"].includes(old.origin))
        )
          preferences.set(id, item);
      }
      const boundary = this.database.sql
        .prepare(
          "SELECT min(t) AS t FROM (SELECT valid_from AS t FROM memory_items WHERE owner=? AND status='active' UNION ALL SELECT valid_until FROM memory_items WHERE owner=? AND status='active') WHERE t>?",
        )
        .get(this.owner, this.owner, new Date().toISOString());
      cached = {
        generation,
        expires: boundary?.t
          ? Date.parse(String(boundary.t))
          : Date.now() + 60000,
        items: preferences,
      };
      this.profileCache.set(key, cached);
      if (this.profileCache.size > 100)
        this.profileCache.delete(this.profileCache.keys().next().value!);
    }
    const selected = new Map<string, any>();
    let used = 0,
      profileChars = 0;
    const format = (item: any) =>
      `[${item.kind};${item.id}@v${item.version};${item.valid_from}${item.valid_until ? " 至 " + item.valid_until : ""}] ${item.attribute ? item.attribute + "=" + JSON.stringify(item.value) + "；" : ""}${item.body}`;
    for (const item of cached.items.values()) {
      const contextText = format(item);
      if (profileChars + contextText.length + 1 <= profileBudget) {
        selected.set(item.id, {
          ...item,
          contextText,
          selectionReason: "当前有效画像",
        });
        used += contextText.length + 1;
        profileChars += contextText.length + 1;
      }
    }
    for (const item of matches) {
      if (selected.has(item.id)) continue;
      const id = profileKey(item);
      if (id !== undefined) {
        // Precedence applies to the effective profile, even when a winner did
        // not fit the reserved profile budget.
        const effective = cached.items.get(id);
        if (!effective || effective.id !== item.id || effective.version !== item.version) continue;
      }
      const contextText = format(item);
      if (used + contextText.length + 1 <= budget) {
        selected.set(item.id, {
          ...item,
          contextText,
          selectionReason: "相关项目与经验",
        });
        used += contextText.length + 1;
      }
    }
    for (const item of selected.values())
      this.database.sql
        .prepare("INSERT OR REPLACE INTO memory_usage VALUES(?,?,?,?)")
        .run(input.runId, item.id, item.version, item.selectionReason);
    return {
      items: [...selected.values()],
      task: input.task,
      role: input.role,
      profileChars,
      totalChars: used,
      budget,
    };
  }
}
