import { randomUUID } from "node:crypto";
import type { AppDatabase } from "./database.ts";
import type { PolicyService, RunIdentity } from "./policy.ts";
import { PermissionError } from "./application-errors.ts";
export interface ConnectorCapability {
  id: string;
  operations: Record<
    string,
    { action: string; targets: string[]; write: boolean }
  >;
  invoke: (
    operation: string,
    target: string,
    input: unknown,
    signal?: AbortSignal,
  ) => Promise<unknown>;
}
/** Only trusted controller code registers adapters; no arbitrary browser eval, desktop shell or notification target passthrough. */
export class ConnectorService {
  private readonly db: AppDatabase;
  private readonly policy: PolicyService;
  private readonly adapters = new Map<string, ConnectorCapability>();
  constructor(db: AppDatabase, policy: PolicyService) {
    this.db = db;
    this.policy = policy;
    db.sql.exec(
      "CREATE TABLE IF NOT EXISTS connector_calls(id TEXT PRIMARY KEY,run_id TEXT NOT NULL,connector TEXT NOT NULL,operation TEXT NOT NULL,target TEXT NOT NULL,status TEXT NOT NULL,created_at TEXT NOT NULL,finished_at TEXT)",
    );
  }
  register(adapter: ConnectorCapability): void {
    if (this.adapters.has(adapter.id)) throw new Error("连接器重复注册");
    this.adapters.set(adapter.id, adapter);
  }
  list(): unknown[] {
    return [...this.adapters.values()].map((adapter) => ({
      id: adapter.id,
      operations: Object.keys(adapter.operations),
    }));
  }
  async invoke(
    identity: RunIdentity,
    id: string,
    operation: string,
    target: string,
    input: unknown,
    signal?: AbortSignal,
  ): Promise<unknown> {
    const adapter = this.adapters.get(id),
      capability = adapter?.operations[operation];
    if (!adapter || !capability)
      throw new PermissionError("该连接器能力未安装或未授权");
    this.policy.check(identity, capability.action);
    if (
      !capability.targets.includes(target) ||
      (capability.write &&
        (identity.mode === "research" || identity.role === "reviewer"))
    )
      throw new PermissionError("连接器操作或目标超出任务范围");
    signal?.throwIfAborted();
    const callId = randomUUID();
    this.db.sql
      .prepare("INSERT INTO connector_calls VALUES(?,?,?,?,?,'running',?,NULL)")
      .run(
        callId,
        identity.runId,
        id,
        operation,
        target,
        new Date().toISOString(),
      );
    try {
      const result = await adapter.invoke(operation, target, input, signal);
      this.db.sql
        .prepare(
          "UPDATE connector_calls SET status='completed',finished_at=? WHERE id=?",
        )
        .run(new Date().toISOString(), callId);
      return result;
    } catch (error) {
      this.db.sql
        .prepare("UPDATE connector_calls SET status=?,finished_at=? WHERE id=?")
        .run(
          capability.write ? "unknown" : "failed",
          new Date().toISOString(),
          callId,
        );
      throw error;
    }
  }
}
