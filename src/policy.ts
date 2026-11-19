import { randomBytes, randomUUID, createHash } from "node:crypto";
import { existsSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import type { AppDatabase } from "./database.ts";
import { PermissionError, ConflictError } from "./application-errors.ts";
import { currentToolCallId } from "./tool-http.ts";

export type RunMode = "assist" | "research" | "coding";
export interface NetworkPolicy {
  network?: "none" | "restricted" | "bridge";
  allowedDomains?: string[];
}
export interface RunIdentity {
  runId: string;
  grantId: string;
  role: string;
  mode: RunMode;
  projectPath: string;
  conversationId: string;
  actions: string[];
  owner?: string;
  grantVersion?: number;
  authorizationRoot?: string;
  networkPolicy?: NetworkPolicy;
}

export function canonicalPath(input: string): string {
  let current = path.resolve(input);
  const tail: string[] = [];
  while (!existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) throw new Error("无法解析文件目录");
    tail.unshift(path.basename(current));
    current = parent;
  }
  return path.join(realpathSync.native(current), ...tail);
}

export function within(root: string, target: string): boolean {
  let base = canonicalPath(root),
    candidate = canonicalPath(target);
  if (process.platform === "win32") {
    base = base.toLowerCase();
    candidate = candidate.toLowerCase();
  }
  const relative = path.relative(base, candidate);
  return (
    relative === "" ||
    (relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative))
  );
}

export function actionsFor(mode: RunMode, role = "assistant"): string[] {
  let actions = [
    "status:read",
    "memory:read",
    "tasks:read",
    "model:read",
    "jobs:read",
    "files:read",
    "web:read",
    "artifacts:read",
    "shell:execute",
    "model:call",
    "interaction:ask",
  ];
  if (mode !== "research")
    actions.push("memory:write", "tasks:write", "model:write", "files:write");
  if (mode === "coding") actions.push("jobs:dispatch", "jobs:control");
  if (role === "reviewer")
    actions = [
      "status:read",
      "memory:read",
      "files:read",
      "shell:execute",
      "jobs:read",
      "artifacts:read",
      "model:call",
      "interaction:ask",
    ];
  if (role === "worker")
    actions = [
      "status:read",
      "memory:read",
      "files:read",
      "files:write",
      "shell:execute",
      "web:read",
      "artifacts:read",
      "model:call",
      "interaction:ask",
    ];
  if (role === "summary") actions = ["status:read", "model:call"];
  if (role === "maintenance")
    actions = ["status:read", "memory:read", "model:call"];
  if (mode === "research")
    actions = actions.filter(
      (action) =>
        !action.endsWith(":write") &&
        !["jobs:dispatch", "jobs:control"].includes(action),
    );
  return actions;
}

export class PolicyService {
  private readonly database: AppDatabase;
  constructor(database: AppDatabase) {
    this.database = database;
    database.sql.exec(`
      CREATE TABLE IF NOT EXISTS authorization_grants(
        id TEXT PRIMARY KEY, owner TEXT NOT NULL, version INTEGER NOT NULL, status TEXT NOT NULL,
        created_at TEXT NOT NULL, payload TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS run_credentials(
        digest TEXT PRIMARY KEY, run_id TEXT NOT NULL, grant_id TEXT NOT NULL, expires_at INTEGER NOT NULL,
        revoked INTEGER NOT NULL DEFAULT 0, payload TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS policy_decisions(
        id INTEGER PRIMARY KEY AUTOINCREMENT, run_id TEXT NOT NULL, action TEXT NOT NULL,
        resource TEXT NOT NULL, allowed INTEGER NOT NULL, reason TEXT NOT NULL, created_at TEXT NOT NULL
      );
    `);
    // A restarted process issues new attempt credentials, never revives old bearer tokens.
    database.sql.exec("UPDATE run_credentials SET revoked=1");
    const columns = database.sql
      .prepare("PRAGMA table_info(policy_decisions)")
      .all()
      .map((row) => row.name);
    for (const [name, type] of [
      ["grant_id", "TEXT"],
      ["grant_version", "INTEGER"],
      ["tool_call_id", "TEXT"],
    ])
      if (!columns.includes(name))
        database.sql.exec(
          `ALTER TABLE policy_decisions ADD COLUMN ${name} ${type}`,
        );
    database.sql.exec(
      "CREATE INDEX IF NOT EXISTS decisions_run ON policy_decisions(run_id,id)",
    );
    for (const row of database.sql
      .prepare("SELECT id,payload FROM authorization_grants")
      .all()) {
      const scope = JSON.parse(String(row.payload));
      if (!scope.actions)
        database.sql
          .prepare("UPDATE authorization_grants SET payload=? WHERE id=?")
          .run(
            JSON.stringify({
              ...scope,
              actions: actionsFor(scope.mode ?? "research"),
            }),
            row.id,
          );
    }
  }

  create(input: {
    runId: string;
    owner: string;
    mode: RunMode;
    projectPath: string;
    conversationId: string;
    role?: string;
    parent?: RunIdentity;
    issueCredential?: boolean;
    authorizationRoot?: string;
    networkPolicy?: NetworkPolicy;
    taskId?: string;
  }): { token: string; identity: RunIdentity } {
    if (!["assist", "research", "coding"].includes(input.mode))
      throw new Error("运行模式无效");
    const projectPath = canonicalPath(input.projectPath);
    if (!statSync(projectPath).isDirectory())
      throw new Error("项目路径必须是目录");
    const role = input.role ?? "assistant";
    if (
      !["assistant", "worker", "reviewer", "summary", "maintenance"].includes(
        role,
      )
    )
      throw new Error("运行职责无效");
    const mode = input.parent?.mode === "research" ? "research" : input.mode;
    let actions = actionsFor(mode, role);
    const grantId = input.parent?.grantId ?? randomUUID();
    if (input.parent) {
      if (
        this.database.sql
          .prepare("SELECT status FROM authorization_grants WHERE id=?")
          .get(input.parent.grantId)?.status !== "active"
      )
        throw new PermissionError("父任务授权已失效");
      if (
        !within(
          input.parent.projectPath,
          input.authorizationRoot ?? projectPath,
        )
      )
        throw new Error("子运行项目超出父任务授权");
      actions = actions.filter((action) =>
        input.parent!.actions.includes(action),
      );
    } else {
      this.database.sql
        .prepare("INSERT INTO authorization_grants VALUES(?,?,1,'active',?,?)")
        .run(
          grantId,
          input.owner,
          new Date().toISOString(),
          JSON.stringify({
            mode,
            projectPath,
            conversationId: input.conversationId,
            sourceRunId: input.runId,
            taskId: input.taskId,
            actions,
            networkPolicy: input.networkPolicy ?? { network: "none" },
          }),
        );
    }
    const identity: RunIdentity = {
      runId: input.runId,
      grantId,
      role,
      mode,
      projectPath,
      conversationId: input.conversationId,
      actions,
      owner: input.owner,
      networkPolicy: input.parent?.networkPolicy ??
        input.networkPolicy ?? { network: "none" },
      ...(input.authorizationRoot
        ? { authorizationRoot: canonicalPath(input.authorizationRoot) }
        : {}),
      grantVersion: Number(
        this.database.sql
          .prepare("SELECT version FROM authorization_grants WHERE id=?")
          .get(grantId)?.version ?? 1,
      ),
    };
    const token = "run_" + randomBytes(32).toString("base64url");
    if (input.issueCredential !== false)
      this.database.sql
        .prepare(
          "INSERT INTO run_credentials(digest,run_id,grant_id,expires_at,payload) VALUES(?,?,?,?,?)",
        )
        .run(
          this.digest(token),
          input.runId,
          grantId,
          Date.now() + 15 * 60_000,
          JSON.stringify(identity),
        );
    return { token, identity };
  }

  private digest(token: string): string {
    return createHash("sha256").update(token).digest("hex");
  }

  authenticate(token: string): RunIdentity | undefined {
    const row = this.database.sql
      .prepare(
        "SELECT c.payload,g.payload AS grant_payload,g.version FROM run_credentials c JOIN authorization_grants g ON g.id=c.grant_id WHERE c.digest=? AND c.revoked=0 AND c.expires_at>? AND g.status='active'",
      )
      .get(this.digest(token), Date.now());
    if (!row) return undefined;
    const identity: RunIdentity = JSON.parse(String(row.payload)),
      grant = JSON.parse(String(row.grant_payload));
    const run = this.database.sql
      .prepare("SELECT status,payload FROM runs WHERE id=?")
      .get(identity.runId);
    if (
      run &&
      (!["preparing", "queued", "running", "waiting_input"].includes(
        String(run.status),
      ) ||
        Number(JSON.parse(String(run.payload)).deadline ?? Infinity) <
          Date.now())
    )
      return undefined;
    if (grant.actions)
      identity.actions = identity.actions.filter((action) =>
        grant.actions.includes(action),
      );
    if (grant.projectPath && within(identity.projectPath, grant.projectPath))
      identity.projectPath = grant.projectPath;
    identity.grantVersion = Number(row.version);
    return identity;
  }

  check(identity: RunIdentity, action: string, resource = ""): void {
    const grant = this.database.sql
      .prepare("SELECT * FROM authorization_grants WHERE id=?")
      .get(identity.grantId);
    const scope = grant ? JSON.parse(String(grant.payload)) : {};
    let allowed =
      grant?.status === "active" &&
      identity.actions.includes(action) &&
      (!scope.actions || scope.actions.includes(action));
    if (
      allowed &&
      resource &&
      ["files:read", "files:write", "jobs:dispatch", "shell:execute"].includes(
        action,
      )
    ) {
      const authorized = identity.authorizationRoot
        ? path.join(
            identity.authorizationRoot,
            path.relative(identity.projectPath, canonicalPath(resource)),
          )
        : resource;
      allowed =
        within(identity.projectPath, resource) &&
        (!scope.projectPath || within(scope.projectPath, authorized));
    }
    if (allowed && action === "files:write")
      allowed = !/(^|[\\/])(?:\.git|\.pi|\.codex)(?:[\\/]|$)/i.test(resource);
    const reason = allowed ? "任务授权允许" : "当前运行权限不包含该操作或资源";
    this.database.sql
      .prepare(
        "INSERT INTO policy_decisions(run_id,action,resource,allowed,reason,created_at,grant_id,grant_version,tool_call_id) VALUES(?,?,?,?,?,?,?,?,?)",
      )
      .run(
        identity.runId,
        action,
        resource,
        allowed ? 1 : 0,
        reason,
        new Date().toISOString(),
        identity.grantId,
        grant?.version ?? null,
        currentToolCallId() ?? null,
      );
    if (!allowed) throw new PermissionError(reason);
  }

  revokeRun(runId: string): void {
    this.database.sql
      .prepare("UPDATE run_credentials SET revoked=1 WHERE run_id=?")
      .run(runId);
  }
  renewRun(runId: string, durationMs = 15 * 60000): number {
    if (durationMs < 1000 || durationMs > 60 * 60000)
      throw new Error("凭证续期时长无效");
    return Number(
      this.database.sql
        .prepare(
          "UPDATE run_credentials SET expires_at=? WHERE run_id=? AND revoked=0 AND expires_at>? AND grant_id IN (SELECT id FROM authorization_grants WHERE status='active')",
        )
        .run(Date.now() + durationMs, runId, Date.now()).changes,
    );
  }
  narrow(
    id: string,
    input: {
      expectedVersion: number;
      projectPath?: string;
      actions?: string[];
    },
  ): any {
    return this.database.transaction(() => {
      const row = this.database.sql
        .prepare(
          "SELECT * FROM authorization_grants WHERE id=? AND status='active'",
        )
        .get(id);
      if (!row || Number(row.version) !== input.expectedVersion)
        throw new ConflictError("授权版本冲突或已撤销");
      const scope = JSON.parse(String(row.payload));
      if (input.projectPath) {
        const target = canonicalPath(input.projectPath);
        if (!within(scope.projectPath, target))
          throw new Error("收窄操作不能扩大项目范围");
        scope.projectPath = target;
      }
      if (input.actions) {
        if (
          !Array.isArray(input.actions) ||
          input.actions.some((action) => !scope.actions?.includes(action))
        )
          throw new Error("收窄操作不能增加能力");
        scope.actions = input.actions;
      }
      this.database.sql
        .prepare(
          "UPDATE authorization_grants SET version=version+1,payload=? WHERE id=?",
        )
        .run(
          JSON.stringify({
            ...scope,
            changedBy: "owner",
            changedAt: new Date().toISOString(),
          }),
          id,
        );
      this.database.event("grant_changed", {
        id,
        version: Number(row.version) + 1,
        scope,
      });
      return { id, version: Number(row.version) + 1, scope };
    });
  }
  revokeGrant(id: string): void {
    this.database.transaction(() => {
      this.database.sql
        .prepare(
          "UPDATE authorization_grants SET status='revoked',version=version+1 WHERE id=?",
        )
        .run(id);
      this.database.event("grant_revoked", { id, changedBy: "owner" });
      this.database.sql
        .prepare("UPDATE run_credentials SET revoked=1 WHERE grant_id=?")
        .run(id);
    });
  }
  grants(): any[] {
    return this.database.sql
      .prepare(
        "SELECT * FROM authorization_grants ORDER BY created_at DESC LIMIT 100",
      )
      .all()
      .map((row) => ({ ...row, scope: JSON.parse(String(row.payload)) }));
  }
  decisions(runId: string): any[] {
    return this.database.sql
      .prepare(
        "SELECT * FROM policy_decisions WHERE run_id=? ORDER BY id DESC LIMIT 100",
      )
      .all(runId);
  }
}
