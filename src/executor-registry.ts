import { randomUUID } from "node:crypto";
import type { AppDatabase } from "./database.ts";
import type { WorkerAdapter, WorkerSnapshot } from "./worker-adapter.ts";
import type { DelegationJob } from "./delegations.ts";
import { appendWorkerFinalOutput } from "./review-context.ts";

export interface ExecutorDefinition {
  id: string;
  backend: string;
  description: string;
  adapter: WorkerAdapter;
}
/** One explicit registry: an unavailable isolated worker never falls back to a host CLI. */
export class ExecutorRegistry implements WorkerAdapter {
  private readonly definitions = new Map<string, ExecutorDefinition>();
  private readonly panes = new Map<string, WorkerAdapter>();
  private readonly names = new Map<string, WorkerAdapter>();
  register(definition: ExecutorDefinition): void {
    if (this.definitions.has(definition.id)) throw new Error("执行器重复注册");
    this.definitions.set(definition.id, definition);
  }
  list(): any[] {
    return [...this.definitions.values()].map(
      ({ adapter, ...definition }) => definition,
    );
  }
  private readonly selected = new Map<string, WorkerAdapter>();
  select(id: string, requiredBackend: string, jobId: string): void {
    const definition = this.definitions.get(id);
    if (
      !definition ||
      (definition.backend !== requiredBackend &&
        !(
          definition.backend === "managed" &&
          ["host", "docker"].includes(requiredBackend)
        ))
    )
      throw new Error(
        `执行器 ${id} 没有 ${requiredBackend} 适配，未回退到宿主`,
      );
    this.selected.set(jobId, definition.adapter);
  }
  async ensureServer(): Promise<void> {}
  async createWorkspace(input: { cwd: string; label: string }) {
    const jobId = /^CA (\S+) /.exec(input.label)?.[1],
      adapter = jobId ? this.selected.get(jobId) : undefined;
    if (!adapter) throw new Error("执行器未选择");
    await adapter.ensureServer();
    const result = await adapter.createWorkspace(input);
    this.panes.set(result.workspaceId, adapter);
    this.panes.set(result.paneId, adapter);
    return result;
  }
  async startAgent(input: {
    name: string;
    worker: string;
    paneId: string;
    cwd?: string;
  }) {
    const adapter = this.panes.get(input.paneId);
    if (!adapter) throw new Error("工作区不属于执行器");
    await adapter.startAgent(input);
    this.names.set(input.name, adapter);
  }
  async prompt(name: string, text: string) {
    const adapter = this.names.get(name);
    if (!adapter) throw new Error("执行器身份待恢复核对");
    await adapter.prompt(name, text);
  }
  async listAgents() {
    const results = await Promise.all(
      [...new Set([...this.definitions.values()].map((x) => x.adapter))].map(
        (adapter) => adapter.listAgents().catch(() => []),
      ),
    );
    return results.flat();
  }
  async readPane(id: string, lines: number) {
    const adapter = this.panes.get(id);
    if (!adapter) throw new Error("工作区身份待核对");
    return adapter.readPane(id, lines);
  }
  async sendText(id: string, text: string) {
    const adapter = this.panes.get(id);
    if (!adapter) throw new Error("工作区身份待核对");
    await adapter.sendText(id, text);
  }
  async sendKeys(id: string, keys: string[]) {
    const adapter = this.panes.get(id);
    if (!adapter) throw new Error("工作区身份待核对");
    await adapter.sendKeys(id, keys);
  }
  async closeWorkspace(id: string) {
    const adapter = this.panes.get(id);
    if (!adapter) throw new Error("缺少可核验的执行器资源身份");
    await adapter.closeWorkspace(id);
  }
}

interface ManagedWorkspace {
  id: string;
  cwd: string;
  jobId: string;
  name?: string;
  status: string;
  output: string;
  completion: number;
  controller: AbortController;
  work?: Promise<void>;
}
/** RPC workers share application policy and model gateways; receipts and interrupted attempts remain in SQLite. */
export class ManagedExecutorAdapter implements WorkerAdapter {
  private readonly db: AppDatabase;
  private readonly find: (name: string) => DelegationJob | undefined;
  private readonly execute: (
    job: DelegationJob,
    signal: AbortSignal,
    output: (text: string) => void,
  ) => Promise<string>;
  private readonly steer: (runId: string, text: string) => Promise<unknown>;
  private readonly workspaces = new Map<string, ManagedWorkspace>();
  constructor(
    db: AppDatabase,
    find: (name: string) => DelegationJob | undefined,
    execute: ManagedExecutorAdapter["execute"],
    steer: ManagedExecutorAdapter["steer"],
  ) {
    this.db = db;
    this.find = find;
    this.execute = execute;
    this.steer = steer;
    db.sql.exec(
      "CREATE TABLE IF NOT EXISTS executor_workspaces(id TEXT PRIMARY KEY,job_id TEXT NOT NULL,status TEXT NOT NULL,payload TEXT NOT NULL,updated_at TEXT NOT NULL)",
    );
    db.sql.exec(
      "UPDATE executor_workspaces SET status='interrupted' WHERE status IN ('running','idle','starting')",
    );
  }
  private save(workspace: ManagedWorkspace) {
    this.db.sql
      .prepare(
        "INSERT INTO executor_workspaces VALUES(?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET status=excluded.status,payload=excluded.payload,updated_at=excluded.updated_at",
      )
      .run(
        workspace.id,
        workspace.jobId,
        workspace.status,
        JSON.stringify({
          cwd: workspace.cwd,
          name: workspace.name,
          output: workspace.output.slice(-32000),
          completion: workspace.completion,
        }),
        new Date().toISOString(),
      );
  }
  async ensureServer() {}
  async createWorkspace(input: { cwd: string; label: string }) {
    const match = /^CA (\S+) /.exec(input.label);
    if (!match) throw new Error("缺少受管任务身份");
    const id = "managed-" + randomUUID(),
      workspace = {
        id,
        cwd: input.cwd,
        jobId: match[1],
        status: "starting",
        output: "",
        completion: 0,
        controller: new AbortController(),
      };
    this.workspaces.set(id, workspace);
    this.save(workspace);
    return { workspaceId: id, paneId: id };
  }
  async startAgent(input: {
    name: string;
    worker: string;
    paneId: string;
    cwd?: string;
  }) {
    const workspace = this.workspaces.get(input.paneId);
    if (!workspace || workspace.cwd !== input.cwd)
      throw new Error("执行目录与工作区不一致");
    workspace.name = input.name;
    workspace.status = "idle";
    this.save(workspace);
  }
  async prompt(name: string, _text: string) {
    const workspace = [...this.workspaces.values()].find(
        (x) => x.name === name,
      ),
      job = this.find(name);
    if (!workspace || !job || workspace.jobId !== job.id)
      throw new Error("后台任务身份不一致");
    if (workspace.work) {
      await this.steer(job.id, _text);
      return;
    }
    workspace.status = "running";
    this.save(workspace);
    workspace.work = this.execute(job, workspace.controller.signal, (text) => {
      workspace.output = (workspace.output + text).slice(-32000);
      this.save(workspace);
    })
      .then(
        (text) => {
          workspace.output = appendWorkerFinalOutput(workspace.output, text);
          workspace.status = "completed";
          workspace.completion++;
        },
        (error) => {
          workspace.output += "\n" + String(error.message ?? error);
          workspace.status = "failed";
        },
      )
      .finally(() => this.save(workspace));
  }
  async listAgents(): Promise<WorkerSnapshot[]> {
    return [...this.workspaces.values()].map((x) => ({
      name: x.name,
      pane_id: x.id,
      workspace_id: x.id,
      terminal_id: x.id,
      agent_session: { session_id: x.id },
      agent_status: x.status,
      interactive_ready: true,
      launch_pending: false,
      completion_seq: x.completion,
    }));
  }
  async readPane(id: string, lines: number) {
    const workspace = this.workspaces.get(id);
    if (!workspace) throw new Error("运行已中断或工作区不存在");
    return workspace.output
      .split(/\r?\n/)
      .slice(-Math.min(1000, lines))
      .join("\n");
  }
  async sendText(id: string, text: string) {
    const workspace = this.workspaces.get(id);
    if (!workspace?.name) throw new Error("工作区不存在");
    await this.prompt(workspace.name, text);
  }
  async sendKeys(id: string, keys: string[]) {
    if (keys.some((key) => !["Ctrl-C", "C-c", "ctrl+c"].includes(key)))
      throw new Error("RPC 执行器仅支持文本补充和停止，不接受任意终端按键");
    const workspace = this.workspaces.get(id);
    workspace?.controller.abort(new Error("用户停止后台任务"));
  }
  async closeWorkspace(id: string) {
    const workspace = this.workspaces.get(id);
    if (!workspace) throw new Error("运行已中断，需核对持久记录后清理");
    workspace.controller.abort();
    await workspace.work;
    workspace.status = "closed";
    this.save(workspace);
    this.workspaces.delete(id);
  }
  async close() {
    await Promise.all(
      [...this.workspaces.keys()].map((id) => this.closeWorkspace(id)),
    );
  }
}
