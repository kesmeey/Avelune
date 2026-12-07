import { createHash, randomUUID } from "node:crypto";
import type { AppDatabase } from "./database.ts";
import type { PolicyService, RunIdentity } from "./policy.ts";
import { withToolScope, toolError, currentToolSignal } from "./tool-http.ts";
import { abortable } from "./tool-http.ts";
import { Ajv, type ValidateFunction } from "ajv";
import { mkdirSync, writeFileSync, unlinkSync } from "node:fs";
import path from "node:path";
import { toolContracts, type ToolContract } from "./tool-contracts.ts";
import { ResourceScheduler } from "./resource-scheduler.ts";
import { needsFullResultArtifact, previewToolResult, toolPreviewBudget } from "./tool-output.ts";

interface ToolRequest {
  name: string;
  params: any;
  identity: RunIdentity;
  callId?: string;
  signal?: AbortSignal;
}
interface AttemptState {
  id: string;
  executed: boolean;
  delivery: "fresh" | "cached" | "joined";
}

/** One authority for transport retries, resource serialization and durable write receipts. */
export class ToolService {
  private readonly db: AppDatabase;
  private readonly policy: PolicyService;
  private readonly redact: (text: string) => string;
  private readonly locks = new Map<string, Promise<void>>();
  private readonly inFlight = new Map<string, Promise<any>>();
  private readonly validators = new Map<string, ValidateFunction>();
  private readonly results = new Map<string, ValidateFunction>();
  private readonly queries = new ResourceScheduler(4);
  private readonly artifactRoot?: string;
  private metricWriteFailures = 0;
  private experienceResolver?: (
    errorText: string,
    projectPath: string,
  ) => Array<{ id: string; body: string }>;
  constructor(
    db: AppDatabase,
    policy: PolicyService,
    redact = (text: string) => text,
    artifactRoot?: string,
  ) {
    this.db = db;
    this.policy = policy;
    this.redact = redact;
    this.artifactRoot = artifactRoot;
    const ajv = new Ajv({ strict: false, allErrors: true });
    for (const tool of toolContracts) {
      this.validators.set(tool.name, ajv.compile(tool.input));
      this.results.set(tool.name, ajv.compile(tool.result));
    }
    db.sql
      .exec(`CREATE TABLE IF NOT EXISTS tool_operations(run_id TEXT NOT NULL,call_id TEXT NOT NULL,name TEXT NOT NULL,fingerprint TEXT NOT NULL,status TEXT NOT NULL,
      result TEXT,error TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL,PRIMARY KEY(run_id,call_id));
      CREATE TABLE IF NOT EXISTS tool_observations(run_id TEXT NOT NULL,action_hash TEXT NOT NULL,result_hash TEXT NOT NULL,repeats INTEGER NOT NULL,blocked INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(run_id,action_hash));`);
    db.sql.exec(`CREATE TABLE IF NOT EXISTS tool_attempts(
      id TEXT PRIMARY KEY,run_id TEXT NOT NULL,name TEXT NOT NULL,call_id_hash TEXT NOT NULL,
      status TEXT NOT NULL,delivery TEXT NOT NULL,executed INTEGER NOT NULL DEFAULT 0,
      error_code TEXT,created_at TEXT NOT NULL,finished_at TEXT,duration_ms REAL);
      CREATE INDEX IF NOT EXISTS tool_attempt_run ON tool_attempts(run_id,created_at);
      UPDATE tool_attempts SET status='interrupted',finished_at=datetime('now') WHERE status='running';`);
    db.sql.exec(
      "UPDATE tool_operations SET status='unknown',error='service restarted before receipt' WHERE status='running'",
    );
    for (const row of db.sql
      .prepare("SELECT * FROM tool_operations WHERE status='unknown'")
      .all())
      this.recover(
        String(row.run_id),
        String(row.call_id),
        String(row.name),
        String(row.error),
      );
  }
  setExperienceResolver(
    resolver: (
      errorText: string,
      projectPath: string,
    ) => Array<{ id: string; body: string }>,
  ): void {
    this.experienceResolver = resolver;
  }
  list(role: string): ToolContract[] {
    return toolContracts.filter((tool) => tool.roles.includes(role));
  }
  async execute(
    input: ToolRequest,
    action: () => Promise<any>,
  ): Promise<any> {
    const request = { ...input, callId: input.callId ?? randomUUID() };
    const attempt: AttemptState = { id: randomUUID(), executed: false, delivery: "fresh" };
    const at = performance.now();
    this.writeMetric(() => this.db.sql.prepare("INSERT INTO tool_attempts VALUES(?,?,?,?, 'running','fresh',0,NULL,?,NULL,NULL)")
      .run(attempt.id, request.identity.runId, toolContracts.some(t => t.name === request.name) ? request.name : "unknown",
        createHash("sha256").update(request.callId).digest("hex"), new Date().toISOString()));
    let status = "completed", code: string | null = null;
    try {
      return await this.perform(request, action, attempt);
    } catch (error: any) {
      const details = error?.details;
      const errorCode = details?.code ?? error?.code;
      code = /^[A-Z][A-Z0-9_]{0,79}$/.test(errorCode ?? "") ? errorCode
        : error?.name === "PermissionError" ? "PERMISSION_DENIED"
        : error?.name === "AbortError" ? "CANCELLED" : "APPLICATION_ERROR";
      const operation = this.db.sql.prepare("SELECT status FROM tool_operations WHERE run_id=? AND call_id=?")
        .get(request.identity.runId, request.callId);
      status = operation?.status === "unknown" && (attempt.executed || attempt.delivery === "joined") ? "unknown"
        : details?.category === "cancelled" || error?.name === "AbortError" ? "cancelled"
        : attempt.executed ? operation?.status === "unknown" ? "unknown" : "failed"
        : attempt.delivery === "joined" ? "failed" : "rejected";
      if (
        this.experienceResolver &&
        status === "failed" &&
        code !== "PERMISSION_DENIED" &&
        code !== "CANCELLED"
      ) {
        try {
          const errText = [error?.message, details?.message, code].filter(Boolean).join(" ");
          const hints = this.experienceResolver(errText, request.identity.projectPath ?? "");
          if (hints?.length) {
            const experienceHints = hints.map((h) => h.body);
            if (error && typeof error === "object") {
              error.details = { ...(details ?? {}), experienceHints };
              error.experienceHints = experienceHints;
            }
          }
        } catch {
          // Experience lookup failure must never mask the primary tool error.
        }
      }
      throw error;
    } finally {
      this.writeMetric(() => this.db.sql.prepare("UPDATE tool_attempts SET status=?,delivery=?,executed=?,error_code=?,finished_at=?,duration_ms=? WHERE id=?")
        .run(status, attempt.delivery, attempt.executed ? 1 : 0, code, new Date().toISOString(), performance.now() - at, attempt.id));
    }
  }
  private writeMetric(action: () => unknown): void {
    try { action(); } catch { this.metricWriteFailures++; }
  }
  /** Metadata only: no parameters, user text, results, credential values or raw errors. */
  metrics(runId?: string): any {
    const where = runId ? " WHERE run_id=?" : "", args = runId ? [runId] : [];
    const rows = this.db.sql.prepare("SELECT name,status,delivery,executed,error_code,count(*) count FROM tool_attempts" + where + " GROUP BY name,status,delivery,executed,error_code").all(...args);
    const observed = this.db.sql.prepare("SELECT name,status,count(*) count FROM tool_invocations" + where + " GROUP BY name,status").all(...args);
    const runtime = [...observed.reduce((groups, row) => {
      const name = toolContracts.some(t => t.name === row.name) ? row.name : "unknown";
      const key = name + ":" + row.status;
      const old = groups.get(key);
      groups.set(key, { name, status: row.status, count: Number(row.count) + (old?.count ?? 0) });
      return groups;
    }, new Map<string, {name: unknown; status: unknown; count: number}>()).values()];
    return {
      scope: "ToolService entries; SDK observations are separate and must not be added to this denominator",
      ...(runId ? {} : { collectionWriteFailures: this.metricWriteFailures }),
      attempts: rows.reduce((n, r) => n + Number(r.count), 0),
      executions: rows.reduce((n, r) => n + (r.executed ? Number(r.count) : 0), 0), groups: rows,
      runtimeObservedCalls: runtime.reduce((n, r) => n + Number(r.count), 0), runtimeGroups: runtime,
    };
  }
  private async perform(input: ToolRequest, action: () => Promise<any>, attempt: AttemptState): Promise<any> {
    input.signal?.throwIfAborted();
    const definition = toolContracts.find((item) => item.name === input.name);
    if (!definition)
      throw toolError(
        "permission",
        "UNKNOWN_CAPABILITY",
        "当前运行未授予此工具能力",
      );
    const contract = { ...definition };
    if (
      (input.name === "task_manage" && input.params?.op === "list") ||
      (input.name === "model_manage" && !input.params?.alias)
    ) {
      contract.nature = "query";
      contract.action =
        input.name === "task_manage" ? "tasks:read" : "model:read";
      contract.retry = "safe";
    }
    this.policy.check(input.identity, contract.action);
    if (!contract.roles.includes(input.identity.role))
      throw toolError("permission", "ROLE_DENIED", "当前职责没有此工具");
    const candidate: unknown = input.params;
    if (!this.validators.get(input.name)!(candidate))
      throw toolError(
        "validation",
        "INVALID_ARGUMENT",
        "工具参数不符合声明的格式。",
      );
    const callId = input.callId ?? randomUUID(),
      key = input.identity.runId + ":" + callId;
    const canonical = (value: any): any =>
      Array.isArray(value)
        ? value.map(canonical)
        : value && typeof value === "object"
          ? Object.fromEntries(
              Object.keys(value)
                .sort()
                .map((key) => [key, canonical(value[key])]),
            )
          : value;
    const fingerprint = createHash("sha256")
      .update(JSON.stringify(canonical(input.params)))
      .digest("hex");
    const previous = this.db.sql
      .prepare("SELECT * FROM tool_operations WHERE run_id=? AND call_id=?")
      .get(input.identity.runId, callId);
    if (previous) {
      if (previous.fingerprint !== fingerprint || previous.name !== input.name)
        throw toolError(
          "validation",
          "CALL_ID_CONFLICT",
          "工具调用标识已用于其他参数",
        );
      if (previous.status === "completed") {
        attempt.delivery = "cached";
        return JSON.parse(String(previous.result));
      }
      if (this.inFlight.has(key)) {
        attempt.delivery = "joined";
        return this.inFlight.get(key);
      }
      if (contract.nature !== "query")
        throw toolError(
          "upstream",
          "OUTCOME_UNKNOWN",
          "写入回执未知，请先核对状态，不要直接重发。",
          { outcome: "unknown" },
        );
    }
    if (
      contract.nature !== "query" &&
      this.db.sql
        .prepare(
          "SELECT 1 FROM recovery_items k JOIN runs r ON r.id=k.run_id WHERE k.status='pending' AND k.kind='tool_outcome_unknown' AND json_extract(r.payload,'$.identity.grantId')=? LIMIT 1",
        )
        .get(input.identity.grantId)
    )
      throw toolError(
        "permission",
        "RECOVERY_REQUIRED",
        "同一任务存在待核对的写入结果，请先在运行详情记录核对结论。",
      );
    this.policy.check(input.identity, contract.action);
    const run = this.db.sql
        .prepare("SELECT payload FROM runs WHERE id=?")
        .get(input.identity.runId),
      limit = run ? JSON.parse(String(run.payload)).budget?.maxToolCalls : 100;
    if (
      limit > 0 &&
      Number(
        this.db.sql
          .prepare("SELECT count(*) AS n FROM tool_operations WHERE run_id=?")
          .get(input.identity.runId)?.n,
      ) >= limit
    )
      throw toolError("limit", "TOOL_BUDGET", "本轮工具次数预算已耗尽");
    const actionHash = createHash("sha256")
      .update(input.name + ":" + fingerprint)
      .digest("hex");
    if (
      this.db.sql
        .prepare(
          "SELECT blocked FROM tool_observations WHERE run_id=? AND action_hash=?",
        )
        .get(input.identity.runId, actionHash)?.blocked
    )
      throw toolError(
        "limit",
        "UNCHANGED_ACTION",
        "该动作多次没有进展，请调整参数或结束运行。",
      );
    const now = new Date().toISOString();
    this.db.sql
      .prepare(
        "INSERT INTO tool_operations VALUES(?,?,?,?,'running',NULL,NULL,?,?) ON CONFLICT(run_id,call_id) DO UPDATE SET status='running',updated_at=excluded.updated_at",
      )
      .run(input.identity.runId, callId, input.name, fingerprint, now, now);
    let started = false;
    const work = withToolScope(
      input.name,
      callId,
      input.signal,
      async () => {
        const resource =
          contract.resource === "none"
            ? undefined
            : contract.resource +
              ":" +
              (contract.resource === "project"
                ? input.identity.projectPath
                : (input.identity.owner ?? "owner"));
        return this.lock(resource, currentToolSignal(), async () => {
          currentToolSignal()?.throwIfAborted();
          this.policy.check(input.identity, contract.action);
          const release =
            contract.nature === "query"
              ? await this.queries.acquire(
                  input.identity.role === "maintenance" ? 2 : 0,
                  undefined,
                  currentToolSignal(),
                )
              : undefined;
          let result: any;
          try {
            started = true;
            attempt.executed = true;
            this.writeMetric(() => this.db.sql.prepare("UPDATE tool_attempts SET executed=1 WHERE id=?").run(attempt.id));
            result = await action();
          } finally {
            release?.();
          }
          currentToolSignal()?.throwIfAborted();
          if (!this.results.get(input.name)!(result))
            throw toolError(
              "protocol",
              "INVALID_TOOL_RESULT",
              "工具返回值不符合约定，请核对执行记录。",
              { outcome: contract.nature === "query" ? "failed" : "unknown" },
            );
          let safe = JSON.parse(
            JSON.stringify(result ?? null, (_key, value) =>
              typeof value === "string" ? this.redact(value) : value,
            ),
          );
          const full = JSON.stringify(safe);
          const previewBudget = toolPreviewBudget(input.name, contract.outputChars);
          if (needsFullResultArtifact(input.name, safe, previewBudget)) {
            // Sandbox already wrote the complete, redacted shell log. Retain that
            // reference instead of replacing it with an artifact of a prior preview.
            let artifactId = input.name === "bash" && typeof safe?.artifactId === "string"
              && this.db.sql.prepare("SELECT 1 FROM artifacts WHERE id=? AND run_id=?")
                .get(safe.artifactId, input.identity.runId) ? safe.artifactId : undefined;
            if (!artifactId && this.artifactRoot) {
              let createdFile: string | undefined;
              try {
                mkdirSync(this.artifactRoot, { recursive: true });
                artifactId = randomUUID();
                const file = path.join(this.artifactRoot, artifactId + ".json");
                writeFileSync(file, full, { mode: 0o600, flag: "wx" });
                createdFile = file;
                this.db.sql
                  .prepare("INSERT INTO artifacts VALUES(?,?,?,?,?,?,?,?)")
                  .run(
                    artifactId,
                    input.identity.runId,
                    input.identity.owner ?? "local",
                    file,
                    input.name + " 完整结果",
                    "json",
                    Buffer.byteLength(full),
                    new Date().toISOString(),
                  );
              } catch (error) {
                if (createdFile) try { unlinkSync(createdFile); } catch { /* Only our exclusive new file can be orphaned. */ }
                // Capturing a medium read for future history eviction is optional.
                // A failed capture must keep its current full page, not fail a read
                // that already fits the contract or provide an unusable reference.
                if (input.name !== "read" || full.length > previewBudget) throw error;
                artifactId = undefined;
              }
            }
            if (artifactId) safe = previewToolResult(input.name, safe, previewBudget, artifactId);
          }
          if (
            safe?.artifactId &&
            this.db.sql
              .prepare("SELECT 1 FROM artifacts WHERE id=?")
              .get(safe.artifactId)
          )
            this.db.sql
              .prepare(
                "INSERT OR REPLACE INTO artifact_relations VALUES(?,?,'[]')",
              )
              .run(safe.artifactId, callId);
          this.db.sql
            .prepare(
              "UPDATE tool_operations SET status='completed',result=?,error=NULL,updated_at=? WHERE run_id=? AND call_id=?",
            )
            .run(
              JSON.stringify(safe),
              new Date().toISOString(),
              input.identity.runId,
              callId,
            );
          if (
            contract.nature === "query" &&
            !["agent_status", "agent_read"].includes(input.name)
          ) {
            const stable = JSON.stringify(safe, (_key, value) =>
              [
                "timestamp",
                "updated_at",
                "created_at",
                "durationMs",
                "elapsedMs",
                "artifactId",
                "sourceArtifactId",
              ].includes(_key)
                ? undefined
                : value,
            );
            const resultHash = createHash("sha256")
              .update(stable)
              .digest("hex");
            const old = this.db.sql
                .prepare(
                  "SELECT * FROM tool_observations WHERE run_id=? AND action_hash=?",
                )
                .get(input.identity.runId, actionHash),
              repeats =
                old?.result_hash === resultHash ? Number(old.repeats) + 1 : 1;
            this.db.sql
              .prepare(
                "INSERT OR REPLACE INTO tool_observations VALUES(?,?,?,?,?)",
              )
              .run(
                input.identity.runId,
                actionHash,
                resultHash,
                repeats,
                repeats >= 8 ? 1 : 0,
              );
          }
          return safe;
        });
      },
      contract.timeoutMs,
    )
      .catch((error) => {
        const status =
          !started ||
          contract.nature === "query" ||
          ["validation", "permission"].includes(
            error.category ?? error.details?.category,
          )
            ? "failed"
            : "unknown";
        this.db.sql
          .prepare(
            "UPDATE tool_operations SET status=?,error=?,updated_at=? WHERE run_id=? AND call_id=?",
          )
          .run(
            status,
            this.redact(String(error?.message ?? error)).slice(0, 1500),
            new Date().toISOString(),
            input.identity.runId,
            callId,
          );
        if (status === "unknown")
          this.recover(
            input.identity.runId,
            callId,
            input.name,
            this.redact(String(error?.message ?? error)),
          );
        throw error;
      })
      .finally(() => this.inFlight.delete(key));
    this.inFlight.set(key, work);
    return work;
  }
  private recover(
    runId: string,
    callId: string,
    name: string,
    error: string,
  ): void {
    const id = "tool:" + runId + ":" + callId,
      now = new Date().toISOString();
    this.db.sql
      .prepare(
        "INSERT OR IGNORE INTO recovery_items VALUES(?,?,?,'pending','tool_outcome_unknown',?,NULL,?,?)",
      )
      .run(
        id,
        runId,
        callId,
        JSON.stringify({ name, callId, error: error.slice(0, 1000) }),
        now,
        now,
      );
  }
  private async lock<T>(
    key: string | undefined,
    signal: AbortSignal | undefined,
    action: () => Promise<T>,
  ): Promise<T> {
    if (!key) return action();
    const previous = this.locks.get(key) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.then(() => current);
    this.locks.set(key, tail);
    void tail.finally(() => {
      if (this.locks.get(key) === tail) this.locks.delete(key);
    });
    try {
      if (signal) await abortable(previous, signal);
      else await previous;
      signal?.throwIfAborted();
      return await action();
    } finally {
      release();
    }
  }
}
