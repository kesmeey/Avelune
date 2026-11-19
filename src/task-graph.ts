import { randomUUID } from "node:crypto";
import type { AppDatabase } from "./database.ts";
import type { RunMode } from "./policy.ts";

export interface TaskConstraints {
  mode: RunMode;
  projectPath: string;
  allowWrite: boolean;
  allowDelegation: boolean;
  allowPublish: boolean;
  allowExternalSend: boolean;
  denials: string[];
}
export function taskConstraints(
  mode: RunMode,
  projectPath: string,
  text = "",
): TaskConstraints {
  // Only trusted user input can narrow the selected mode. Text never silently grants more authority.
  const readOnly =
    mode === "research" ||
    /(?:仅|只|先)(?:是|做|进行)?调研|(?:不要|禁止|不允许|不得)(?:改动|修改|写入|改代码|改造)/u.test(
      text,
    );
  return {
    mode: readOnly ? "research" : mode,
    projectPath,
    allowWrite: !readOnly,
    allowDelegation: !readOnly && mode === "coding",
    allowPublish: false,
    allowExternalSend: false,
    denials: readOnly ? ["项目与业务修改", "派发编码任务"] : [],
  };
}
export class TaskGraph {
  private readonly db: AppDatabase;
  constructor(db: AppDatabase) {
    this.db = db;
    db.sql.exec(`
    CREATE TABLE IF NOT EXISTS task_goals(id TEXT PRIMARY KEY,owner TEXT NOT NULL,title TEXT NOT NULL,status TEXT NOT NULL,
      mode TEXT NOT NULL,project_path TEXT NOT NULL,constraints TEXT NOT NULL,source_ref TEXT NOT NULL,parent_id TEXT,
      created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS task_dependencies(task_id TEXT NOT NULL REFERENCES task_goals(id),depends_on TEXT NOT NULL REFERENCES task_goals(id),PRIMARY KEY(task_id,depends_on),CHECK(task_id<>depends_on));
    CREATE TABLE IF NOT EXISTS run_attempts(id TEXT PRIMARY KEY,run_id TEXT NOT NULL,task_id TEXT REFERENCES task_goals(id),number INTEGER NOT NULL,
      backend TEXT NOT NULL,status TEXT NOT NULL,input_json TEXT NOT NULL,started_at TEXT NOT NULL,finished_at TEXT,exit_code INTEGER,metadata TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS model_calls(id TEXT PRIMARY KEY,run_id TEXT NOT NULL,attempt_id TEXT,number INTEGER NOT NULL,status TEXT NOT NULL,
      provider TEXT,model TEXT,started_at TEXT NOT NULL,finished_at TEXT,usage TEXT,error TEXT);
    CREATE TABLE IF NOT EXISTS run_inputs(id TEXT PRIMARY KEY,conversation_id TEXT NOT NULL,run_id TEXT,request_id TEXT,
      mode TEXT NOT NULL,status TEXT NOT NULL,text TEXT NOT NULL,source_ref TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS runtime_interrupts(id TEXT PRIMARY KEY,run_id TEXT NOT NULL,task_id TEXT,question TEXT NOT NULL,
      status TEXT NOT NULL,resume_token TEXT NOT NULL,answer TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS recovery_items(id TEXT PRIMARY KEY,run_id TEXT,operation_id TEXT,status TEXT NOT NULL,kind TEXT NOT NULL,
      evidence TEXT NOT NULL,resolution TEXT,created_at TEXT NOT NULL,updated_at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS attempts_run ON run_attempts(run_id,number);
    CREATE INDEX IF NOT EXISTS calls_run ON model_calls(run_id,number);
    CREATE INDEX IF NOT EXISTS inputs_conversation ON run_inputs(conversation_id,status,created_at);
    CREATE INDEX IF NOT EXISTS goals_parent ON task_goals(parent_id,status);`);
    const columns = db.sql
      .prepare("PRAGMA table_info(task_goals)")
      .all()
      .map((row) => row.name);
    for (const name of ["current_run_id", "parent_run_id"])
      if (!columns.includes(name))
        db.sql.exec(`ALTER TABLE task_goals ADD COLUMN ${name} TEXT`);
  }
  ensure(input: {
    id: string;
    owner: string;
    title: string;
    mode: RunMode;
    projectPath: string;
    sourceRef: string;
    parentId?: string;
    parentRunId?: string;
  }): any {
    const existing = this.get(input.id);
    if (existing) return existing;
    const constraints = taskConstraints(
        input.mode,
        input.projectPath,
        input.title,
      ),
      now = new Date().toISOString();
    this.db.sql
      .prepare(
        "INSERT INTO task_goals(id,owner,title,status,mode,project_path,constraints,source_ref,parent_id,created_at,updated_at) VALUES(?,?,?,'queued',?,?,?,?,?,?,?)",
      )
      .run(
        input.id,
        input.owner,
        input.title,
        constraints.mode,
        input.projectPath,
        JSON.stringify(constraints),
        input.sourceRef,
        input.parentId ?? null,
        now,
        now,
      );
    if (input.parentRunId)
      this.db.sql
        .prepare("UPDATE task_goals SET parent_run_id=? WHERE id=?")
        .run(input.parentRunId, input.id);
    return this.get(input.id);
  }
  get(id: string): any {
    const row = this.db.sql
      .prepare("SELECT * FROM task_goals WHERE id=?")
      .get(id);
    return row
      ? { ...row, constraints: JSON.parse(String(row.constraints)) }
      : undefined;
  }
  list(): any[] {
    return this.db.sql
      .prepare("SELECT id FROM task_goals ORDER BY created_at DESC LIMIT 200")
      .all()
      .map((row) => this.get(String(row.id)));
  }
  state(id: string, status: string): void {
    this.db.sql
      .prepare("UPDATE task_goals SET status=?,updated_at=? WHERE id=?")
      .run(status, new Date().toISOString(), id);
    const task = this.get(id),
      parent = task?.parent_id ? this.get(task.parent_id) : undefined;
    if (
      parent &&
      ["awaiting_children", "needs_attention"].includes(parent.status)
    )
      this.state(parent.id, this.childrenStatus(parent.id));
  }
  bindAttempt(id: string, runId: string): void {
    this.db.sql
      .prepare("UPDATE task_goals SET current_run_id=? WHERE id=?")
      .run(runId, id);
  }
  childrenStatus(id: string): string {
    const parent = this.get(id),
      children = this.db.sql
        .prepare(
          "SELECT status FROM task_goals WHERE parent_id=? AND status<>'merged' AND (parent_run_id IS NULL OR parent_run_id=?)",
        )
        .all(id, parent?.current_run_id ?? null)
        .map((row) => String(row.status));
    if (
      children.some((status) =>
        ["queued", "running", "awaiting_review", "awaiting_children"].includes(
          status,
        ),
      )
    )
      return "awaiting_children";
    return children.some((status) => status !== "completed")
      ? "needs_attention"
      : "completed";
  }
  depend(id: string, on: string): void {
    if (!this.get(id) || !this.get(on) || id === on)
      throw new Error("任务依赖无效");
    if (
      ["running", "completed", "awaiting_review", "awaiting_children"].includes(
        this.get(id).status,
      )
    )
      throw new Error("任务已开始，不能修改本次依赖");
    const cycle = this.db.sql
      .prepare(
        "WITH RECURSIVE upstream(id) AS (SELECT depends_on FROM task_dependencies WHERE task_id=? UNION SELECT d.depends_on FROM task_dependencies d JOIN upstream u ON d.task_id=u.id) SELECT 1 FROM upstream WHERE id=? LIMIT 1",
      )
      .get(on, id);
    if (cycle) throw new Error("任务依赖形成循环");
    this.db.sql
      .prepare("INSERT OR IGNORE INTO task_dependencies VALUES(?,?)")
      .run(id, on);
  }
  ready(id: string): boolean {
    return !this.db.sql
      .prepare(
        "SELECT 1 FROM task_dependencies d JOIN task_goals t ON d.depends_on=t.id WHERE d.task_id=? AND t.status<>'completed'",
      )
      .get(id);
  }
  attempt(
    runId: string,
    taskId: string | undefined,
    backend: string,
    input: unknown,
  ): string {
    if (taskId && !this.ready(taskId)) throw new Error("前置任务尚未完成");
    const id = randomUUID(),
      number =
        Number(
          (taskId
            ? this.db.sql
                .prepare(
                  "SELECT count(*) AS n FROM run_attempts WHERE task_id=?",
                )
                .get(taskId)
            : this.db.sql
                .prepare(
                  "SELECT count(*) AS n FROM run_attempts WHERE run_id=?",
                )
                .get(runId)
          )?.n ?? 0,
        ) + 1;
    this.db.sql
      .prepare(
        "INSERT INTO run_attempts VALUES(?,?,?,?,?,'preparing',?,?,NULL,NULL,'{}')",
      )
      .run(
        id,
        runId,
        taskId ?? null,
        number,
        backend,
        JSON.stringify(input),
        new Date().toISOString(),
      );
    return id;
  }
  finishAttempt(
    id: string,
    status: string,
    metadata: unknown,
    exitCode?: number,
  ): void {
    this.db.sql
      .prepare(
        "UPDATE run_attempts SET status=?,metadata=?,exit_code=?,finished_at=? WHERE id=?",
      )
      .run(
        status,
        JSON.stringify(metadata),
        exitCode ?? null,
        new Date().toISOString(),
        id,
      );
  }
  recover(
    runId: string | undefined,
    kind: string,
    evidence: unknown,
    operationId?: string,
  ): string {
    const id = randomUUID(),
      now = new Date().toISOString();
    this.db.sql
      .prepare(
        "INSERT INTO recovery_items VALUES(?,?,?,'pending',?,?,NULL,?,?)",
      )
      .run(
        id,
        runId ?? null,
        operationId ?? null,
        kind,
        JSON.stringify(evidence),
        now,
        now,
      );
    return id;
  }
  interrupt(runId: string, taskId: string | undefined, question: string): any {
    if (!question.trim() || question.length > 10000)
      throw new Error("待回答问题无效");
    const id = randomUUID(),
      resumeToken = randomUUID(),
      now = new Date().toISOString();
    this.db.sql
      .prepare(
        "INSERT INTO runtime_interrupts VALUES(?,?,?,?,'waiting',?,NULL,?,?)",
      )
      .run(id, runId, taskId ?? null, question, resumeToken, now, now);
    return { id, resumeToken };
  }
}
