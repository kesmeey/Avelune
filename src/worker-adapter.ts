export interface WorkerSnapshot {
  name?: string;
  agent?: string;
  agent_status?: string;
  pane_id?: string;
  workspace_id?: string;
  terminal_id?: string | number;
  agent_session?: Record<string, unknown> | null;
  state_change_seq?: number;
  completion_seq?: number;
  launch_pending?: boolean;
  interactive_ready?: boolean;
}

/** Small, injectable boundary. None of these operations waits for a CA task to finish. */
export interface WorkerAdapter {
  ensureServer(): Promise<void>;
  createWorkspace(input: {
    cwd: string;
    label: string;
  }): Promise<{ workspaceId: string; paneId: string }>;
  startAgent(input: {
    name: string;
    worker: string;
    paneId: string;
    cwd?: string;
  }): Promise<void>;
  prompt(name: string, text: string): Promise<void>;
  listAgents(): Promise<WorkerSnapshot[]>;
  readPane(paneId: string, lines: number): Promise<string>;
  sendText(paneId: string, text: string): Promise<void>;
  sendKeys(paneId: string, keys: string[]): Promise<void>;
  closeWorkspace(workspaceId: string): Promise<void>;
}

const unavailable = async (): Promise<never> => {
  throw new Error("没有显式注册 pi 执行器，未启动任何外部 CLI");
};
export const unavailableWorkerAdapter: WorkerAdapter = {
  ensureServer: unavailable,
  createWorkspace: unavailable,
  startAgent: unavailable,
  prompt: unavailable,
  listAgents: unavailable,
  readPane: unavailable,
  sendText: unavailable,
  sendKeys: unavailable,
  closeWorkspace: unavailable,
};
