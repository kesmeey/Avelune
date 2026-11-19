import { randomUUID, createHash } from "node:crypto";
import type { AppDatabase } from "./database.ts";
import {
  PiRunner,
  type RunOptions,
  type PiResult,
  type PiEvent,
} from "./runner.ts";
import { PolicyService, type RunIdentity, type RunMode } from "./policy.ts";
import { TaskGraph } from "./task-graph.ts";
import { ResourceScheduler } from "./resource-scheduler.ts";
import type { NetworkPolicy } from "./policy.ts";
export interface RunBudget {
  maxToolCalls: number;
  maxModelCalls: number;
  maxTokens: number;
  maxCost: number;
  maxOutputTokens: number;
}

export interface RunContext {
  id: string;
  signal: AbortSignal;
  controller: AbortController;
  identity: RunIdentity;
  token: string;
  timer: ReturnType<typeof setTimeout>;
  deadline: number;
  taskId?: string;
  attemptId: string;
  budget: RunBudget;
  kind: string;
}

export class RunService {
  private readonly runners = new Map<string, PiRunner>();
  private readonly active = new Map<string, RunContext>();
  private readonly answers = new Map<string, (answer: string) => void>();
  private readonly renewal: ReturnType<typeof setInterval>;
  private readonly database: AppDatabase;
  readonly policy: PolicyService;
  readonly graph: TaskGraph;
  private readonly owner: string;
  private readonly workspace: string;
  private readonly redact: (text: string) => string;
  private readonly scheduler: ResourceScheduler;
  private readonly limits: RunBudget;
  private networkPolicy: NetworkPolicy = { network: "none" };
  constructor(
    database: AppDatabase,
    policy: PolicyService,
    owner: string,
    workspace: string,
    redact: (text: string) => string = (value) => value,
    limits: Partial<RunBudget> & { maxConcurrent?: number } = {},
  ) {
    this.database = database;
    this.policy = policy;
    this.owner = owner;
    this.workspace = workspace;
    this.redact = redact;
    this.graph = new TaskGraph(database);
    database.sql.exec(
      "CREATE TABLE IF NOT EXISTS request_authorizations(request_id TEXT PRIMARY KEY,parent_run_id TEXT NOT NULL,identity TEXT NOT NULL)",
    );
    for (const attempt of database.sql
      .prepare(
        "SELECT id,run_id,task_id FROM run_attempts WHERE finished_at IS NULL",
      )
      .all()) {
      this.graph.finishAttempt(String(attempt.id), "interrupted", {
        reason: "service_restart",
      });
      if (attempt.task_id)
        this.graph.state(String(attempt.task_id), "interrupted");
      this.graph.recover(String(attempt.run_id), "interrupted_attempt", {
        attemptId: attempt.id,
      });
    }
    database.sql.exec(
      "UPDATE model_calls SET status='unknown',error='service restarted before final receipt' WHERE status='running'; UPDATE run_inputs SET status='unknown' WHERE mode='steer' AND status IN ('pending','accepted')",
    );
    this.scheduler = new ResourceScheduler(limits.maxConcurrent ?? 2);
    this.limits = {
      maxToolCalls: limits.maxToolCalls ?? 100,
      maxModelCalls: limits.maxModelCalls ?? 30,
      maxTokens: limits.maxTokens ?? 0,
      maxCost: limits.maxCost ?? 0,
      maxOutputTokens: limits.maxOutputTokens ?? 8192,
    };
    this.renewal = setInterval(() => {
      for (const context of this.active.values())
        if (!context.signal.aborted) this.policy.renewRun(context.id);
    }, 5 * 60000);
    this.renewal.unref();
  }

  begin(input: {
    id?: string;
    conversationId?: string;
    requestId?: string;
    kind?: string;
    mode?: RunMode;
    projectPath?: string;
    timeoutMs?: number;
    parent?: RunIdentity;
    parentRunId?: string;
    taskId?: string;
    role?: string;
    backend?: string;
    budget?: Partial<RunBudget>;
    authorizationRoot?: string;
  }): RunContext {
    const id = input.id ?? randomUUID();
    if (
      this.active.has(id) ||
      this.database.sql.prepare("SELECT 1 FROM runs WHERE id=?").get(id)
    )
      throw new Error("运行标识已使用，恢复需要创建新的 attempt");
    let pendingTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      return this.database.transaction(() => {
        const now = new Date().toISOString();
        const deadline = Date.now() + (input.timeoutMs ?? 180000);
        const budget = { ...this.limits, ...input.budget };
        for (const [key, value] of Object.entries(budget))
          if (
            !Number.isFinite(value) ||
            value < 0 ||
            (key !== "maxCost" && !Number.isInteger(value))
          )
            throw new Error("运行预算无效");
        const taskId =
          input.taskId ??
          (input.requestId ? "task:" + input.requestId : undefined);
        let task;
        if (taskId) {
          const message = this.database.sql
            .prepare("SELECT text FROM messages WHERE id=?")
            .get("user:" + input.requestId);
          task = this.graph.ensure({
            id: taskId,
            owner: this.owner,
            title: String(message?.text ?? input.kind ?? "内部运行"),
            mode:
              input.parent?.mode === "research"
                ? "research"
                : (input.mode ?? "assist"),
            projectPath: input.projectPath ?? this.workspace,
            sourceRef: input.requestId
              ? "user:" + input.requestId
              : "run:" + id,
          });
        }
        const { token, identity } = this.policy.create({
          runId: id,
          owner: this.owner,
          mode: task?.constraints.mode ?? input.mode ?? "assist",
          projectPath: input.projectPath ?? this.workspace,
          conversationId: input.conversationId ?? "default",
          role:
            input.role ??
            (input.kind === "review"
              ? "reviewer"
              : input.kind === "memory_extract"
                ? "maintenance"
                : input.kind === "summary"
                  ? "summary"
                  : "assistant"),
          parent: input.parent,
          authorizationRoot: input.authorizationRoot,
          networkPolicy: this.networkPolicy,
          taskId,
        });
        const controller = new AbortController();
        const timer = setTimeout(
          () =>
            controller.abort(
              new DOMException("运行总时间预算已耗尽", "TimeoutError"),
            ),
          Math.max(1, deadline - Date.now()),
        );
        pendingTimer = timer;
        timer.unref();
        const context = {
          id,
          controller,
          signal: controller.signal,
          identity,
          token,
          timer,
          deadline,
          taskId,
          attemptId: this.graph.attempt(id, taskId, input.backend ?? "host", {
            kind: input.kind ?? "conversation",
            mode: identity.mode,
          }),
          budget,
          kind: input.kind ?? "conversation",
        };
        this.database.sql
          .prepare("INSERT INTO runs VALUES(?,?,?,?,?,'preparing',?,?,?)")
          .run(
            id,
            input.conversationId ?? "default",
            input.parentRunId ??
              (input.parent?.runId === id ? null : input.parent?.runId) ??
              null,
            input.requestId ?? null,
            input.kind ?? "conversation",
            now,
            now,
            JSON.stringify({
              identity,
              deadline,
              model: "",
              taskId,
              attemptId: context.attemptId,
              budget,
            }),
          );
        this.active.set(id, context);
        if (taskId) {
          this.graph.bindAttempt(taskId, id);
          this.graph.state(taskId, "running");
        }
        this.database.event(
          "run_started",
          { id, kind: input.kind ?? "conversation" },
          id,
        );
        return context;
      });
    } catch (error) {
      if (pendingTimer) clearTimeout(pendingTimer);
      this.active.delete(id);
      throw error;
    }
  }

  check(context: RunContext): void {
    context.signal.throwIfAborted();
    this.policy.check(context.identity, "status:read");
  }
  signal(id: string): AbortSignal | undefined {
    return this.active.get(id)?.signal;
  }
  setNetworkPolicy(policy: NetworkPolicy): void {
    this.networkPolicy = structuredClone({
      network: policy.network ?? "none",
      allowedDomains: policy.allowedDomains ?? [],
    });
  }
  schedulerStatus(): any {
    return this.scheduler.snapshot();
  }
  activeRuns(): any[] {
    return [...this.active.values()].map((context) => ({
      id: context.id,
      taskId: context.taskId,
      conversationId: context.identity.conversationId,
      grantId: context.identity.grantId,
    }));
  }
  narrowGrant(
    id: string,
    input: {
      expectedVersion: number;
      actions?: string[];
      projectPath?: string;
    },
  ): any {
    const result = this.policy.narrow(id, input),
      affected = [];
    for (const context of this.active.values())
      if (context.identity.grantId === id) {
        affected.push(context.id);
        this.cancel(context.id);
      }
    return { ...result, affectedRuns: affected };
  }
  async shutdown(): Promise<void> {
    clearInterval(this.renewal);
    for (const context of this.active.values()) this.cancel(context.id);
  }

  async execute(
    context: RunContext,
    runner: PiRunner,
    prompt: string,
    options: RunOptions,
  ): Promise<PiResult> {
    this.check(context);
    for (const key of [
      "maxToolCalls",
      "maxModelCalls",
      "maxTokens",
      "maxCost",
      "maxOutputTokens",
    ] as const) {
      const value = options[key];
      if (value !== undefined)
        context.budget[key] =
          context.budget[key] === 0
            ? value
            : value === 0
              ? context.budget[key]
              : Math.min(context.budget[key], value);
    }
    this.state(context.id, "queued", {
      model: options.model ?? "",
      budget: context.budget,
    });
    const priority =
      context.kind === "conversation"
        ? 0
        : context.kind === "review" ||
            context.kind === "worker" ||
            context.kind === "scheduled"
          ? 1
          : 2;
    const release = await this.scheduler.acquire(
      priority,
      options.sessionFile ? "session:" + options.sessionFile : undefined,
      context.signal,
    );
    this.runners.set(context.id, runner);
    try {
      return await runner.run(prompt, {
        ...options,
        ...context.budget,
        runId: context.id,
        cwd: options.cwd ?? context.identity.projectPath,
        signal: context.signal,
        timeoutMs: Math.min(
          options.timeoutMs ?? 180000,
          Math.max(1, context.deadline - Date.now()),
        ),
        env: {
          ...options.env,
          PI_LOCAL_SERVICES: "1",
          PI_RUN_ID: context.id,
          PI_GUI_TOKEN: context.token,
          PI_RUN_TOKEN: context.token,
          PI_RUN_MODE: context.identity.mode,
          PI_PROJECT_ROOT: context.identity.projectPath,
          PI_RUN_ROLE: context.identity.role,
          PI_RUN_ACTIONS: JSON.stringify(context.identity.actions),
        },
        onEvent: (event) => {
          this.observe(context.id, event);
          options.onEvent?.(event);
        },
      });
    } finally {
      release();
    }
  }

  finish(
    context: RunContext,
    result: { ok: boolean; error?: string; usage?: unknown; metrics?: unknown },
  ): void {
    clearTimeout(context.timer);
    this.database.transaction(() => {
      const status = context.signal.aborted
        ? context.signal.reason?.name === "TimeoutError"
          ? "timed_out"
          : "cancelled"
        : result.ok
          ? "completed"
          : "failed";
      this.state(context.id, status, result);
      this.graph.finishAttempt(context.attemptId, status, result);
      if (context.taskId)
        this.graph.state(
          context.taskId,
          status === "completed"
            ? context.kind === "worker"
              ? "awaiting_review"
              : this.graph.childrenStatus(context.taskId)
            : status,
        );
      this.policy.revokeRun(context.id);
      this.active.delete(context.id);
      this.runners.delete(context.id);
      const safeResult = JSON.parse(
        JSON.stringify(result, (_key, value) =>
          typeof value === "string" ? this.redact(value) : value,
        ),
      );
      this.database.event(
        "run_finished",
        { id: context.id, status, ...safeResult },
        context.id,
      );
    });
  }

  cancel(id: string): boolean {
    const context = this.active.get(id);
    if (!context) return false;
    this.state(id, "stopping");
    this.policy.revokeRun(id);
    context.controller.abort(new Error("用户已停止本次运行"));
    return true;
  }

  async ask(id: string, question: string, signal?: AbortSignal): Promise<any> {
    const context = this.active.get(id);
    if (!context) throw new Error("运行已结束");
    this.policy.check(context.identity, "interaction:ask");
    const interrupt = this.graph.interrupt(
      id,
      context.taskId,
      this.redact(question),
    );
    this.database.event(
      "question",
      { id: interrupt.id, runId: id, question: this.redact(question) },
      id,
    );
    this.state(id, "waiting_input");
    try {
      return await new Promise((resolve, reject) => {
        const abort = () => {
          this.answers.delete(interrupt.id);
          reject(signal?.reason ?? new Error("运行已停止，问题保留供后续恢复"));
        };
        if (signal?.aborted) {
          abort();
          return;
        }
        signal?.addEventListener("abort", abort, { once: true });
        this.answers.set(interrupt.id, (answer) => {
          signal?.removeEventListener("abort", abort);
          resolve({ answer });
        });
      });
    } finally {
      if (this.active.has(id) && !context.signal.aborted)
        this.state(id, "running");
    }
  }
  answer(id: string, answer: string): any {
    if (!answer.trim() || answer.length > 20000)
      throw new Error("回答需要 1 至 20000 字符");
    const row = this.database.sql
      .prepare(
        "SELECT * FROM runtime_interrupts WHERE id=? AND status='waiting'",
      )
      .get(id);
    if (!row) throw new Error("待回答问题不存在");
    const context = this.active.get(String(row.run_id));
    if (context) {
      this.check(context);
      this.policy.check(context.identity, "interaction:ask");
    }
    const active = !!context && !context.signal.aborted && this.answers.has(id);
    this.database.sql
      .prepare(
        "UPDATE runtime_interrupts SET answer=?,status=?,updated_at=? WHERE id=? AND status='waiting'",
      )
      .run(
        this.redact(answer),
        active ? "answered" : "needs_resume",
        new Date().toISOString(),
        id,
      );
    this.answers.get(id)?.(answer);
    this.answers.delete(id);
    this.database.event(
      "question_answered",
      { id, runId: row.run_id, active },
      String(row.run_id),
    );
    return { id, active, runId: row.run_id };
  }
  resolveRecovery(
    id: string,
    resolution: "confirmed_completed" | "confirmed_not_executed" | "abandoned",
    note: string,
  ): any {
    if (
      !["confirmed_completed", "confirmed_not_executed", "abandoned"].includes(
        resolution,
      ) ||
      !note?.trim()
    )
      throw new Error("需提供核对结论与依据");
    const row = this.database.sql
      .prepare("SELECT * FROM recovery_items WHERE id=? AND status='pending'")
      .get(id);
    if (!row) throw new Error("待核对记录不存在");
    this.database.sql
      .prepare(
        "UPDATE recovery_items SET status='resolved',resolution=?,updated_at=? WHERE id=?",
      )
      .run(
        JSON.stringify({ resolution, note: this.redact(note), by: "owner" }),
        new Date().toISOString(),
        id,
      );
    this.database.event(
      "recovery_resolved",
      { id, resolution },
      String(row.run_id),
    );
    return { id, resolution };
  }

  async steer(
    id: string,
    text: string,
    operationId = randomUUID(),
  ): Promise<any> {
    const key = "steer:" + id + ":" + operationId;
    const fingerprint = createHash("sha256").update(text).digest("hex");
    const existing = this.database.sql
      .prepare("SELECT * FROM operations WHERE id=?")
      .get(key);
    if (existing) {
      if (existing.fingerprint !== fingerprint)
        throw new Error("补充请求标识已用于其他内容");
      if (existing.status === "completed")
        return JSON.parse(String(existing.result));
      throw new Error("该补充请求正在处理或回执未知，请查看运行记录后核对");
    }
    const context = this.active.get(id);
    if (!context || !text.trim() || text.length > 20000)
      throw new Error("运行不存在或补充内容无效");
    this.check(context);
    const runner = this.runners.get(id);
    if (!runner) throw new Error("运行仍在准备阶段，请排队下一轮");
    if (
      this.database.sql.prepare("SELECT status FROM runs WHERE id=?").get(id)
        ?.status !== "running"
    )
      throw new Error("运行尚未开始，请排队下一轮");
    this.database.sql
      .prepare("INSERT INTO operations VALUES(?,'steer',?,'pending',NULL,?)")
      .run(key, fingerprint, new Date().toISOString());
    this.database.sql
      .prepare(
        "INSERT INTO run_inputs VALUES(?,?,?,NULL,'steer','pending',?,?,?,?)",
      )
      .run(
        key,
        context.identity.conversationId,
        id,
        this.redact(text),
        "user:" + key,
        new Date().toISOString(),
        new Date().toISOString(),
      );
    try {
      await runner.steer(id, text);
      const message = {
        id: "user:" + key,
        role: "user",
        text: this.redact(text),
        t: new Date().toISOString(),
        conversationId: context.identity.conversationId,
        meta: { requestId: id, delivery: "steer" },
      };
      this.database.transaction(() => {
        this.database.addMessage(message, context.identity.conversationId);
        this.database.sql
          .prepare(
            "UPDATE operations SET status='completed',result=? WHERE id=?",
          )
          .run(JSON.stringify(message), key);
        this.database.event(
          "input_accepted",
          { runId: id, messageId: message.id, mode: "steer" },
          id,
        );
        this.database.sql
          .prepare(
            "UPDATE run_inputs SET status='accepted',updated_at=? WHERE id=?",
          )
          .run(new Date().toISOString(), key);
      });
      return message;
    } catch (error) {
      this.database.sql
        .prepare("UPDATE operations SET status='unknown' WHERE id=?")
        .run(key);
      this.database.sql
        .prepare(
          "UPDATE run_inputs SET status='unknown',updated_at=? WHERE id=?",
        )
        .run(new Date().toISOString(), key);
      this.graph.recover(
        id,
        "input_receipt_unknown",
        { operationId: key },
        key,
      );
      throw new Error(
        "补充要求未确认接收，请查看运行记录后核对。" +
          (error instanceof Error ? error.message : ""),
      );
    }
  }

  revoke(grantId: string): { affectedRuns: string[] } {
    this.policy.revokeGrant(grantId);
    const affectedRuns: string[] = [];
    for (const context of this.active.values())
      if (context.identity.grantId === grantId) {
        affectedRuns.push(context.id);
        this.cancel(context.id);
      }
    return { affectedRuns };
  }

  private state(id: string, status: string, extra: unknown = {}): void {
    const row = this.database.sql
      .prepare("SELECT payload FROM runs WHERE id=?")
      .get(id);
    const payload = {
      ...JSON.parse(String(row?.payload ?? "{}")),
      ...JSON.parse(
        JSON.stringify(extra, (_key, value) =>
          typeof value === "string" ? this.redact(value) : value,
        ),
      ),
    };
    this.database.sql
      .prepare("UPDATE runs SET status=?,updated_at=?,payload=? WHERE id=?")
      .run(status, new Date().toISOString(), JSON.stringify(payload), id);
    this.database.sql
      .prepare(
        "UPDATE run_attempts SET status=? WHERE run_id=? AND finished_at IS NULL",
      )
      .run(status, id);
  }

  private observe(runId: string, event: PiEvent): void {
    event = JSON.parse(
      JSON.stringify(event, (_key, value) =>
        typeof value === "string" ? this.redact(value) : value,
      ),
    );
    const now = new Date().toISOString();
    if (event.kind === "model_start" || event.kind === "model_end") {
      const context = this.active.get(runId),
        id = runId + ":" + event.id;
      this.database.sql
        .prepare(
          "INSERT INTO model_calls VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET status=excluded.status,finished_at=excluded.finished_at,usage=excluded.usage,error=excluded.error",
        )
        .run(
          id,
          runId,
          context?.attemptId ?? null,
          event.number,
          event.kind === "model_start"
            ? "running"
            : event.error
              ? "failed"
              : "completed",
          event.provider ?? null,
          event.model ?? null,
          now,
          event.kind === "model_end" ? now : null,
          event.kind === "model_end"
            ? JSON.stringify(event.usage ?? null)
            : null,
          event.kind === "model_end" ? (event.error ?? null) : null,
        );
    }
    if (event.kind === "input_applied")
      this.database.sql
        .prepare(
          "UPDATE run_inputs SET status='applied',updated_at=? WHERE run_id=? AND text=? AND status='accepted'",
        )
        .run(now, runId, event.text);
    if (event.kind === "queue_cleared") {
      const waiting = this.database.sql
        .prepare(
          "SELECT id FROM run_inputs WHERE run_id=? AND status IN ('pending','accepted')",
        )
        .all(runId);
      this.database.sql
        .prepare(
          "UPDATE run_inputs SET status='cleared',updated_at=? WHERE run_id=? AND status IN ('pending','accepted')",
        )
        .run(now, runId);
      for (const input of waiting)
        this.graph.recover(
          runId,
          "cleared_input",
          { inputId: input.id },
          String(input.id),
        );
    }
    if (
      event.kind === "started" ||
      event.kind === "delta" ||
      event.kind === "tool_start"
    )
      this.state(runId, "running");
    if (event.kind === "tool_start")
      this.database.sql
        .prepare(
          "INSERT OR REPLACE INTO tool_invocations VALUES(?,?,?,'running',?,NULL,?)",
        )
        .run(runId, event.id, event.name, now, JSON.stringify(event));
    if (event.kind === "tool_end")
      this.database.sql
        .prepare(
          "UPDATE tool_invocations SET status=?,finished_at=?,payload=? WHERE run_id=? AND call_id=?",
        )
        .run(
          event.isError ? "failed" : "completed",
          now,
          JSON.stringify(event),
          runId,
          event.id,
        );
    if (event.kind !== "delta") this.database.event(event.kind, event, runId);
  }

  list(): any[] {
    return this.database.sql
      .prepare("SELECT * FROM runs ORDER BY created_at DESC LIMIT 100")
      .all()
      .map((row) => ({ ...row, detail: JSON.parse(String(row.payload)) }));
  }
  detail(id: string): any {
    const row = this.database.sql
      .prepare("SELECT * FROM runs WHERE id=?")
      .get(id);
    if (!row) throw new Error("运行不存在");
    const run = { ...row, detail: JSON.parse(String(row.payload)) };
    return {
      ...run,
      tools: this.database.sql
        .prepare(
          "SELECT * FROM tool_invocations WHERE run_id=? ORDER BY started_at",
        )
        .all(id)
        .map((row) => ({ ...row, detail: JSON.parse(String(row.payload)) })),
      decisions: this.policy.decisions(id),
      attempts: this.database.sql
        .prepare("SELECT * FROM run_attempts WHERE run_id=? ORDER BY number")
        .all(id)
        .map((row) => ({ ...row, metadata: JSON.parse(String(row.metadata)) })),
      modelCalls: this.database.sql
        .prepare("SELECT * FROM model_calls WHERE run_id=? ORDER BY number")
        .all(id),
      inputs: this.database.sql
        .prepare("SELECT * FROM run_inputs WHERE run_id=? ORDER BY created_at")
        .all(id),
      recovery: this.database.sql
        .prepare(
          "SELECT * FROM recovery_items WHERE run_id=? ORDER BY created_at",
        )
        .all(id),
      questions: this.database.sql
        .prepare(
          "SELECT id,run_id,question,status,answer,created_at FROM runtime_interrupts WHERE run_id=? ORDER BY created_at",
        )
        .all(id),
      retrieval: this.database.sql
        .prepare("SELECT * FROM memory_retrievals WHERE run_id=?")
        .get(id),
      nativeSession: this.database.sql
        .prepare(
          "SELECT 1 FROM sqlite_master WHERE type='table' AND name='run_native_sessions'",
        )
        .get()
        ? this.database.sql
            .prepare("SELECT * FROM run_native_sessions WHERE run_id=?")
            .get(id)
        : undefined,
      modelRequests: this.database.sql
        .prepare(
          "SELECT 1 FROM sqlite_master WHERE type='table' AND name='model_http_requests'",
        )
        .get()
        ? this.database.sql
            .prepare(
              "SELECT id,provider,model,status,usage,cost,started_at,finished_at,error FROM model_http_requests WHERE run_id=? ORDER BY started_at",
            )
            .all(id)
        : [],
      artifacts: this.database.sql
        .prepare(
          "SELECT id,name,kind,bytes,created_at FROM artifacts WHERE run_id=? ORDER BY created_at",
        )
        .all(id),
      memories: this.database.sql
        .prepare(
          "SELECT u.*,m.kind,m.body,m.status FROM memory_usage u LEFT JOIN memory_items m ON m.id=u.item_id WHERE u.run_id=?",
        )
        .all(id),
    };
  }
}
