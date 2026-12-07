import type { IncomingMessage, ServerResponse } from "node:http";
import { randomUUID } from "node:crypto";
import {
  openSync,
  fstatSync,
  closeSync,
  realpathSync,
  createReadStream,
  statSync,
  readSync,
  mkdirSync,
  writeFileSync,
} from "node:fs";
import path from "node:path";
import type { AppDatabase } from "./database.ts";
import type { MemoryService, MemoryWrite } from "./memory-service.ts";
import type { RunService } from "./run-service.ts";
import { canonicalPath, within, type RunIdentity } from "./policy.ts";
import type { TaskService } from "./task-service.ts";
import type { SandboxService } from "./sandbox.ts";
import { readPublicWeb } from "./public-web.ts";
import { requestToolJson } from "./tool-http.ts";
import type { MemoryIndex } from "./memory-index.ts";
import type { DurableJobs } from "./durable-jobs.ts";
import { ToolService } from "./tool-service.ts";
import { toolForRoute } from "./tool-contracts.ts";
import { currentToolSignal, currentToolCallId } from "./tool-http.ts";
import { FileService } from "./file-service.ts";
import { PermissionError } from "./application-errors.ts";
import type { ConnectorService } from "./connector-service.ts";

interface ControlDeps {
  database: AppDatabase;
  memory: MemoryService;
  runs: RunService;
  tasks: TaskService;
  sandbox: SandboxService;
  owner: string;
  workspace: string;
  uploadDir: string;
  token?: string;
  model: (alias?: string) => unknown;
  settings: (input?: any) => unknown;
  broadcast: (type: string, value: unknown) => void;
  redact: (text: string) => string;
  searchKey?: () => string;
  revokeDelegations?: (grantId: string) => Promise<void>;
  memoryIndex?: MemoryIndex;
  jobs?: DurableJobs;
  artifactRoot?: string;
  controlRoot?: string;
  runtimeInfo?: () => Promise<unknown>;
  cancelChildren?: (runId: string) => Promise<string[]>;
  resume?: (runId: string, text: string, taskId?: string) => unknown;
  memoryIndexReady?: () => boolean;
  connectors?: ConnectorService;
  delegation?: (
    identity: RunIdentity,
    target: string,
    action: string,
    input: any,
  ) => Promise<any>;
  shutdown?: () => void;
  cancelQueued?: (id: string) => boolean;
  files?: (identity: RunIdentity, action: string, input: any) => Promise<any>;
  healthDiagnostics?: () => Promise<unknown>;
  fastPath?: (text: string, conversationId?: string) => Promise<unknown>;
  watches?: {
    list: () => unknown;
    add: (input: any) => unknown;
    dismiss: (id: string) => unknown;
    scan?: () => Promise<unknown>;
  };
  briefs?: {
    list: () => unknown;
    run: () => Promise<unknown>;
  };
  persona?: (patch?: any) => unknown;
  memoryDigest?: (days?: number) => unknown;
  backupExport?: (passphrase?: string) => unknown;
}

export class ControlApi {
  readonly tools: ToolService;
  private readonly deps: ControlDeps;
  private readonly identities = new WeakMap<IncomingMessage, RunIdentity>();
  constructor(deps: ControlDeps) {
    this.deps = deps;
    this.tools = new ToolService(
      deps.database,
      deps.runs.policy,
      deps.redact,
      deps.artifactRoot,
    );
    this.tools.setExperienceResolver((errorText, projectPath) =>
      deps.memory.recallExperienceOnError(errorText, projectPath, 2),
    );
    deps.database.sql.exec(
      "CREATE TABLE IF NOT EXISTS upload_resources(upload_id TEXT PRIMARY KEY REFERENCES uploads(id),conversation_id TEXT NOT NULL,mime_type TEXT NOT NULL,expires_at TEXT NOT NULL,source_hash TEXT,artifact_id TEXT)",
    );
  }
  identity(req: IncomingMessage): RunIdentity | undefined {
    return this.identities.get(req);
  }

  authenticate(req: IncomingMessage, url: URL): boolean {
    const token =
      String(req.headers.authorization ?? "").replace(/^Bearer\s+/i, "") ||
      String(req.headers["x-token"] ?? "") ||
      url.searchParams.get("token") ||
      "";
    if (token.startsWith("run_")) {
      const identity = this.deps.runs.policy.authenticate(token);
      if (!identity) return false;
      this.identities.set(req, identity);
      return true;
    }
    const cookie = String(req.headers.cookie ?? "")
      .split(";")
      .map((item) => item.trim())
      .find((item) => item.startsWith("pa_session="));
    const session = cookie
      ? decodeURIComponent(cookie.slice("pa_session=".length))
      : "";
    return this.deps.token
      ? token === this.deps.token || session === this.deps.token
      : true;
  }

  registerUpload(
    file: string,
    name: string,
    bytes: number,
    conversationId?: string,
  ): string {
    const conversation =
      conversationId ??
      this.deps.database.setting<string>("activeConversation")!;
    if (!this.deps.database.conversation(conversation))
      throw new Error("附件会话不存在");
    const id = randomUUID();
    this.deps.database.sql
      .prepare("INSERT INTO uploads VALUES(?,?,?,?,?,?)")
      .run(
        id,
        this.deps.owner,
        realpathSync.native(file),
        name,
        bytes,
        new Date().toISOString(),
      );
    this.deps.database.sql
      .prepare(
        "INSERT INTO upload_resources VALUES(?,?,'application/octet-stream',?,NULL,NULL)",
      )
      .run(id, conversation, new Date(Date.now() + 24 * 3600000).toISOString());
    return id;
  }

  resolveUploads(
    ids: string[] = [],
    legacyPaths: string[] = [],
    conversationId?: string,
  ): string[] {
    if (ids.length + legacyPaths.length > 64)
      throw new Error("每次最多附加 64 个文件");
    const result = ids.map((id) => {
      const row = this.deps.database.sql
        .prepare(
          "SELECT u.path,r.conversation_id,r.expires_at FROM uploads u LEFT JOIN upload_resources r ON r.upload_id=u.id WHERE u.id=? AND u.owner=?",
        )
        .get(id, this.deps.owner);
      if (!row) throw new Error("附件不存在或不属于当前用户");
      if (
        row.conversation_id &&
        row.conversation_id !==
          (conversationId ?? this.deps.database.setting("activeConversation"))
      )
        throw new PermissionError("附件不属于当前会话");
      if (row.expires_at && Date.parse(String(row.expires_at)) < Date.now())
        throw new Error("附件已过期，请重新导入");
      return String(row.path);
    });
    for (const file of legacyPaths) {
      if (!within(this.deps.uploadDir, file))
        throw new Error("附件路径需要先通过上传或文件导入注册");
      const row = this.deps.database.sql
        .prepare("SELECT id FROM uploads WHERE path=? AND owner=?")
        .get(canonicalPath(file), this.deps.owner);
      if (!row) throw new Error("附件尚未注册");
      result.push(...this.resolveUploads([String(row.id)], [], conversationId));
    }
    for (const file of result)
      if (!within(this.deps.uploadDir, file) || !statSync(file).isFile())
        throw new Error("附件真实路径无效");
    return result;
  }

  private json(res: ServerResponse, value: unknown, status = 200): void {
    res.writeHead(status, {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    });
    res.end(
      JSON.stringify(value, (_key, item) =>
        typeof item === "string" ? this.deps.redact(item) : item,
      ),
    );
  }

  private async body(req: IncomingMessage): Promise<any> {
    let bytes = 0;
    const chunks = [];
    for await (const chunk of req) {
      bytes += chunk.length;
      if (
        bytes >
        (req.url?.startsWith("/api/tools/files/")
          ? 8 * 1024 * 1024
          : 256 * 1024)
      )
        throw new Error("请求内容过大");
      chunks.push(chunk);
    }
    const value = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
    if (!value || typeof value !== "object" || Array.isArray(value))
      throw new Error("请求需要对象");
    return value;
  }

  async handle(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
  ): Promise<boolean> {
    const identity = this.identities.get(req);
    const p = url.pathname;
    const method = req.method ?? "GET";
    const db = this.deps.database;
    try {
      if (identity) {
        if (p === "/api/status" || p === "/api/tool-metrics")
          this.deps.runs.policy.check(identity, "status:read");
        else if (p.startsWith("/api/delegations")) {
          const action =
            method === "GET"
              ? "jobs:read"
              : p === "/api/delegations"
                ? "jobs:dispatch"
                : "jobs:control";
          this.deps.runs.policy.check(identity, action);
          // The legacy delegation handler consumes its body later. Bind checks to its parsed input.
          if (method !== "GET") (req as any).runIdentity = identity;
        } else if (!p.startsWith("/api/tools/"))
          throw new PermissionError("运行凭证无法访问此接口");
      }
      if (p === "/api/tool-metrics" && method === "GET") {
        const requestedRun = url.searchParams.get("runId") ?? undefined;
        if (identity && requestedRun && requestedRun !== identity.runId)
          throw new PermissionError("运行凭证只能查看本轮工具统计");
        this.json(res, { ok: true, metrics: this.tools.metrics(identity?.runId ?? requestedRun) });
        return true;
      }
      if (
        identity &&
        p.startsWith("/api/delegations") &&
        this.deps.delegation
      ) {
        const parts = p.split("/").filter(Boolean),
          target = decodeURIComponent(parts[2] ?? ""),
          operation =
            method === "GET"
              ? parts[3] === "output"
                ? "read"
                : "status"
              : (parts[3] ?? "dispatch");
        const input =
            method === "GET"
              ? { lines: Number(url.searchParams.get("lines") ?? 80) }
              : await this.body(req),
          name = "agent_" + operation;
        const result = await this.tools.execute(
          {
            name,
            identity,
            params: { ...input, target },
            callId: String(
              req.headers["x-tool-call-id"] ??
                input.operationId ??
                randomUUID(),
            ),
            signal: this.deps.runs.signal(identity.runId),
          },
          () => this.deps.delegation!(identity, target, operation, input),
        );
        this.json(
          res,
          { ok: true, ...result },
          operation === "dispatch" || operation === "integrate" ? 202 : 200,
        );
        return true;
      }
      if (p.startsWith("/api/tools/")) {
        if (!identity) throw new Error("业务工具接口需要运行凭证");
        const input = await this.body(req);
        const action = p.split("/").at(-1);
        const execute = async () => {
          let result: unknown;
          if (p.startsWith("/api/tools/files/")) {
            const files = new FileService(
              this.deps.runs.policy,
              this.deps.controlRoot,
            );
            result = this.deps.files
              ? await this.deps.files(identity, action!, input)
              : action === "read"
                ? files.read(identity, input)
                : files.write(identity, input, action === "edit");
          } else if (p === "/api/tools/connector") {
            if (!this.deps.connectors)
              throw new PermissionError("连接器未配置");
            result = {
              connector: input.connector,
              result: await this.deps.connectors.invoke(
                identity,
                input.connector,
                input.operation,
                input.target,
                input.input ?? {},
                currentToolSignal(),
              ),
            };
          } else if (p === "/api/tools/ask")
            result = await this.deps.runs.ask(
              identity.runId,
              String(input.question),
              currentToolSignal(),
            );
          else if (p.includes("/memory/")) {
            this.deps.runs.policy.check(
              identity,
              ["recall", "explain"].includes(action!)
                ? "memory:read"
                : "memory:write",
            );
            const projectPath =
              identity.authorizationRoot ?? identity.projectPath;
            if (input.id) {
              const item = this.deps.memory.get(String(input.id));
              if (!item || (item.scope && item.scope !== projectPath))
                throw new PermissionError("记忆超出运行作用域");
            }
            if (action === "recall") {
              const recalled = await this.deps.memory.search(
                String(input.query ?? ""),
                projectPath,
                Number(input.limit ?? 20),
                {
                  at: input.at,
                  knownAt: input.knownAt,
                  runId: identity.runId,
                  signal: currentToolSignal(),
                },
              );
              result = recalled;
              this.deps.memory.observe(identity.runId, recalled);
            } else if (action === "explain") {
              const detail = this.deps.memory.explain(String(input.id));
              result = {
                ...detail,
                evidence: detail.evidence.map((evidence: any) => ({
                  ...evidence,
                  roots: evidence.roots.map((root: any) =>
                    root.conversation_id &&
                    root.conversation_id !== identity.conversationId
                      ? { id: root.id, restricted: true }
                      : root,
                  ),
                })),
              };
            } else if (action === "forget") {
              this.deps.memory.forget(
                String(input.id),
                Boolean(input.purge),
                input.expectedVersion,
              );
              result = { forgotten: true };
            } else if (
              action === "remember" ||
              action === "propose" ||
              action === "correct"
            ) {
              const memoryInput: MemoryWrite = {
                ...input,
                kind: input.kind ?? "fact",
                projectPath:
                  input.scope === undefined && input.id
                    ? this.deps.memory.get(input.id).scope
                    : input.scope === "global"
                      ? ""
                      : projectPath,
                origin:
                  action === "propose"
                    ? "inferred"
                    : action === "correct"
                      ? "correction"
                      : "explicit",
                sourceId:
                  identity.runId + ":" + (currentToolCallId() ?? "direct"),
                sourceType: "run",
                rootSourceIds: this.deps.memory.sourceRoots(identity.runId),
              };
              if (action === "propose") result = this.deps.memory.propose(memoryInput, input.id);
              else {
                const saved = this.deps.memory.write(memoryInput, input.id, identity.runId);
                result = saved.item ?? { ...saved.proposal, reviewReason: saved.reviewReason, message: "已提交待确认候选，尚未生效，不要报告为已更新偏好" };
              }
            } else throw new Error("记忆操作无效");
          } else if (p === "/api/tools/tasks") {
            this.deps.runs.policy.check(
              identity,
              input.op === "list" ? "tasks:read" : "tasks:write",
            );
            result = this.deps.tasks.manage({
              ...input,
              mode: identity.mode,
              projectPath: identity.projectPath,
            });
          } else if (p === "/api/tools/model") {
            this.deps.runs.policy.check(
              identity,
              input.alias ? "model:write" : "model:read",
            );
            result = this.deps.model(input.alias);
          } else if (p.startsWith("/api/tools/web/")) {
            this.deps.runs.policy.check(identity, "web:read");
            if (action === "read") {
              const network =
                identity.networkPolicy ?? this.deps.sandbox.config;
              const page = await readPublicWeb(String(input.url), {
                allowedDomains:
                  network.network === "restricted"
                    ? (network.allowedDomains ?? [])
                    : undefined,
              });
              result = {
                url: page.url,
                text: page.body
                  .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, "")
                  .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, "")
                  .replace(/<[^>]+>/g, " ")
                  .replace(/[ \t]+/g, " "),
              };
            } else {
              const key = this.deps.searchKey?.();
              if (!key) throw new Error("搜索服务尚未配置 Tavily key");
              result = await requestToolJson("https://api.tavily.com/search", {
                method: "POST",
                body: {
                  api_key: key,
                  query: String(input.query).slice(0, 2000),
                  max_results: 5,
                },
                replay: "safe",
                maxAttempts: 2,
              });
            }
          } else if (p === "/api/tools/artifact/read") {
            this.deps.runs.policy.check(identity, "artifacts:read");
            const row = db.sql
              .prepare("SELECT * FROM artifacts WHERE id=?")
              .get(String(input.id));
            if (!row || !["log", "json", "text"].includes(String(row.kind)))
              throw new Error("文本产物不存在");
            const sourceRun = db.sql
              .prepare("SELECT conversation_id,payload FROM runs WHERE id=?")
              .get(String(row.run_id));
            if (
              row.run_id !== identity.runId &&
              (!sourceRun ||
                sourceRun.conversation_id !== identity.conversationId ||
                (JSON.parse(String(sourceRun.payload)).identity
                  ?.authorizationRoot ??
                  JSON.parse(String(sourceRun.payload)).identity
                    ?.projectPath) !==
                  (identity.authorizationRoot ?? identity.projectPath))
            )
              throw new PermissionError("产物不属于当前会话和项目范围");
            const offset = Number(input.offset ?? 0),
              limit = Number(input.limit ?? 16000);
            if (
              !Number.isSafeInteger(offset) ||
              offset < 0 ||
              !Number.isSafeInteger(limit) ||
              limit < 256 ||
              limit > 64000
            )
              throw new Error("产物读取范围无效");
            const fd = openSync(String(row.path), "r");
            try {
              const file = fstatSync(fd);
              if (!file.isFile()) throw new Error("产物文件无效");
              const buffer = Buffer.alloc(limit + 4);
              const bytes = readSync(
                fd,
                buffer,
                0,
                buffer.length,
                Math.min(offset, file.size),
              );
              let begin = 0,
                end = Math.min(limit, bytes);
              while (begin < end && (buffer[begin] & 0xc0) === 0x80) begin++;
              while (
                end > begin &&
                end < bytes &&
                (buffer[end] & 0xc0) === 0x80
              )
                end--;
              result = {
                id: row.id,
                offset: Math.min(offset, file.size) + begin,
                nextOffset: Math.min(offset + end, file.size),
                totalBytes: file.size,
                eof: offset + end >= file.size,
                text: buffer.subarray(begin, end).toString("utf8"),
              };
            } finally {
              closeSync(fd);
            }
          } else if (p === "/api/tools/shell") {
            if (input.cwd === "/project") input.cwd = identity.projectPath;
            else if (input.cwd?.startsWith("/project/"))
              input.cwd = path.join(identity.projectPath, input.cwd.slice(9));
            this.deps.runs.policy.check(
              identity,
              "shell:execute",
              input.cwd ?? identity.projectPath,
            );
            const controller = new AbortController();
            const abort = () => controller.abort(new Error("工具请求已断开"));
            res.once("close", abort);
            const parentSignal = currentToolSignal();
            parentSignal?.addEventListener("abort", abort, { once: true });
            if (parentSignal?.aborted) abort();
            try {
              result = await this.deps.sandbox.execute(
                identity,
                input,
                controller.signal,
              );
            } finally {
              res.removeListener("close", abort);
              parentSignal?.removeEventListener("abort", abort);
            }
          } else throw new Error("未知工具接口");
          return result;
        };
        const result = await this.tools.execute(
          {
            name: toolForRoute(p, input),
            params: input,
            identity,
            callId:
              typeof req.headers["x-tool-call-id"] === "string"
                ? req.headers["x-tool-call-id"]
                : undefined,
            signal: this.deps.runs.signal(identity.runId),
          },
          execute,
        );
        this.json(res, {
          ok: true,
          status: "completed",
          retryable: false,
          outcome: "confirmed",
          callId: req.headers["x-tool-call-id"] ?? null,
          result,
        });
        return true;
      }
      if (p === "/api/conversations") {
        if (method === "POST") {
          const input = await this.body(req);
          const mode = input.mode ?? "assist";
          if (!["assist", "research", "coding"].includes(mode))
            throw new Error("运行模式无效");
          const project = input.projectPath
            ? canonicalPath(input.projectPath)
            : "";
          if (project && !statSync(project).isDirectory())
            throw new Error("项目目录无效");
          const conversation = db.createConversation(
            input.title,
            project,
            mode,
          );
          db.setSetting("activeConversation", conversation.id);
          this.json(res, { ok: true, conversation });
        } else
          this.json(res, {
            activeId: db.setting("activeConversation"),
            conversations: url.searchParams.has("archived")
              ? db.sql
                  .prepare(
                    "SELECT * FROM conversations WHERE archived_at IS NOT NULL ORDER BY updated_at DESC",
                  )
                  .all()
              : db.conversations(),
          });
        return true;
      }
      if (p === "/api/shutdown" && method === "POST") {
        res.once("finish", () => setImmediate(() => this.deps.shutdown?.()));
        this.json(res, { ok: true, status: "stopping" });
        return true;
      }
      const conversation =
        /^\/api\/conversations\/([^/]+)(?:\/(messages|select))?$/.exec(p);
      if (conversation) {
        const id = decodeURIComponent(conversation[1]);
        if (!db.conversation(id)) throw new Error("会话不存在");
        if (conversation[2] === "select" && method === "POST")
          db.setSetting("activeConversation", id);
        if (method === "PATCH") {
          const input = await this.body(req);
          const item = db.conversation(id);
          const mode = input.mode ?? item.mode;
          if (!["assist", "research", "coding"].includes(mode))
            throw new Error("运行模式无效");
          const project =
            input.projectPath === undefined
              ? item.project_path
              : input.projectPath
                ? canonicalPath(input.projectPath)
                : "";
          db.sql
            .prepare(
              "UPDATE conversations SET title=?,project_path=?,mode=?,updated_at=? WHERE id=?",
            )
            .run(
              String(input.title ?? item.title).slice(0, 120),
              project,
              mode,
              new Date().toISOString(),
              id,
            );
          if (input.archived !== undefined)
            db.sql
              .prepare("UPDATE conversations SET archived_at=? WHERE id=?")
              .run(input.archived ? new Date().toISOString() : null, id);
        }
        this.json(res, {
          ok: true,
          conversation: db.conversation(id),
          messages: db.messages(id),
        });
        return true;
      }
      if (p === "/api/memory-schema") {
        this.json(res, this.deps.memory.schema());
        return true;
      }
      if (p === "/api/connectors") {
        this.json(res, { connectors: this.deps.connectors?.list() ?? [] });
        return true;
      }
      if (p === "/api/memory-index") {
        if (method === "POST") this.deps.memoryIndex?.rebuild();
        this.json(res, {
          ...this.deps.memoryIndex?.status(),
          available: this.deps.memoryIndexReady?.() ?? false,
        });
        return true;
      }
      if (p === "/api/background-jobs") {
        this.json(res, { jobs: this.deps.jobs?.list() ?? [] });
        return true;
      }
      const backgroundJob =
        /^\/api\/background-jobs\/([^/]+)\/(retry|cancel)$/.exec(p);
      if (backgroundJob && method === "POST") {
        if (backgroundJob[2] === "retry")
          this.deps.jobs?.retry(backgroundJob[1]);
        else this.deps.jobs?.cancel(backgroundJob[1]);
        this.json(res, { ok: true });
        return true;
      }
      if (p === "/api/memory-preview" && method === "POST") {
        const input = await this.body(req);
        this.json(res, this.deps.memory.preview(input, input.id));
        return true;
      }
      if (p === "/api/memories") {
        if (method === "POST") {
          const input = await this.body(req);
          const saved = this.deps.memory.write({
            ...input,
            origin: "explicit",
            sourceType: "user",
            sourceId: "ui:" + randomUUID(),
          });
          this.json(res, { ok: true, ...saved });
        } else {
          const query = url.searchParams.get("q");
          this.json(res, {
            items:
              url.searchParams.get("status") === "inactive"
                ? this.deps.memory
                    .list({
                      status: "inactive",
                      projectPath: url.searchParams.has("project")
                        ? url.searchParams.get("project")!
                        : undefined,
                      kind: url.searchParams.get("kind") ?? undefined,
                    })
                    .filter(
                      (item) =>
                        !query ||
                        (
                          item.body +
                          " " +
                          (item.attribute ?? "") +
                          " " +
                          JSON.stringify(item.value ?? "")
                        )
                          .toLowerCase()
                          .includes(query.toLowerCase()),
                    )
                : query ||
                    url.searchParams.has("at") ||
                    url.searchParams.has("knownAt")
                  ? await this.deps.memory.search(
                      query ?? "",
                      url.searchParams.get("project") ?? "",
                      100,
                      {
                        at: url.searchParams.get("at") ?? undefined,
                        knownAt: url.searchParams.get("knownAt") ?? undefined,
                        allProjects: !url.searchParams.has("project"),
                      },
                    )
                  : this.deps.memory.list({
                      status: url.searchParams.get("status") ?? "active",
                      projectPath: url.searchParams.has("project")
                        ? url.searchParams.get("project")!
                        : undefined,
                      kind: url.searchParams.get("kind") ?? undefined,
                    }),
            proposals: this.deps.memory.proposals(),
            imports: db.sql
              .prepare(
                "SELECT * FROM memory_import_batches ORDER BY created_at DESC LIMIT 10",
              )
              .all()
              .map((row) => ({
                ...row,
                report: JSON.parse(String(row.report)),
              })),
          });
        }
        return true;
      }
      const memory = /^\/api\/memories\/([^/]+)$/.exec(p);
      if (memory) {
        const id = decodeURIComponent(memory[1]);
        if (method === "PATCH") {
          const input = await this.body(req);
          const old = this.deps.memory.get(id);
          if (!old) throw new Error("记忆不存在");
          if (input.setOperation) {
            this.json(res, {
              ok: true,
              item: this.deps.memory.patchSet(
                id,
                input.setOperation,
                input.values,
                input.expectedVersion,
              ),
            });
            return true;
          }
          this.json(res, {
            ok: true,
            ...this.deps.memory.write(
              {
                kind: old.kind,
                text: old.body,
                key: old.attribute,
                projectPath: old.scope,
                ...input,
                origin: "correction",
                sourceId: "ui:" + randomUUID(),
                sourceType: "user",
              },
              id,
            ),
          });
        } else if (method === "DELETE") {
          this.deps.memory.forget(
            id,
            url.searchParams.get("purge") === "true",
            url.searchParams.has("version")
              ? Number(url.searchParams.get("version"))
              : undefined,
          );
          this.json(res, { ok: true });
        } else this.json(res, this.deps.memory.explain(id));
        return true;
      }
      const proposal = /^\/api\/memory-proposals\/([^/]+)$/.exec(p);
      if (proposal && method === "POST") {
        const input = await this.body(req);
        this.json(res, {
          ok: true,
          result: this.deps.memory.resolveProposal(
            proposal[1],
            Boolean(input.accept),
            Object.hasOwn(input, "targetId") ? { targetId: input.targetId, expectedVersion: input.expectedVersion } : undefined,
          ),
        });
        return true;
      }
      if (p === "/api/tasks") {
        this.json(
          res,
          method === "GET"
            ? { tasks: this.deps.tasks.list() }
            : {
                ok: true,
                result: this.deps.tasks.manage(await this.body(req)),
              },
        );
        return true;
      }
      if (p === "/api/models") {
        this.json(
          res,
          this.deps.model(
            method === "POST" ? (await this.body(req)).alias : undefined,
          ),
        );
        return true;
      }
      if (p === "/api/settings") {
        this.json(
          res,
          this.deps.settings(
            method === "PATCH" ? await this.body(req) : undefined,
          ),
        );
        return true;
      }
      if (p === "/api/runs") {
        this.json(res, { runs: this.deps.runs.list() });
        return true;
      }
      if (p === "/api/task-goals") {
        this.json(res, {
          tasks: this.deps.runs.graph.list(),
          dependencies: db.sql.prepare("SELECT * FROM task_dependencies").all(),
        });
        return true;
      }
      if (p === "/api/task-dependencies" && method === "POST") {
        const input = await this.body(req);
        this.deps.runs.graph.depend(input.taskId, input.dependsOn);
        this.json(res, { ok: true });
        return true;
      }
      if (p === "/api/runtime") {
        this.json(
          res,
          (await this.deps.runtimeInfo?.()) ?? {
            scheduler: this.deps.runs.schedulerStatus(),
          },
        );
        return true;
      }
      if (p === "/api/health-diagnostics") {
        this.json(
          res,
          (await this.deps.healthDiagnostics?.()) ?? { ok: true, checks: {}, hints: [] },
        );
        return true;
      }
      if (p === "/api/fast-path" && method === "POST") {
        const input = await this.body(req);
        const result = (await this.deps.fastPath?.(
          String(input.text ?? ""),
          typeof input.conversationId === "string" ? input.conversationId : undefined,
        )) ?? { handled: false };
        this.json(res, result);
        return true;
      }
      if (p === "/api/watches") {
        if (method === "GET") {
          this.json(res, { watches: this.deps.watches?.list() ?? [] });
        } else if (method === "POST") {
          const input = await this.body(req);
          this.json(res, { ok: true, watch: this.deps.watches?.add(input) });
        }
        return true;
      }
      if (p === "/api/watches/scan" && method === "POST") {
        this.json(res, { ok: true, result: await this.deps.watches?.scan?.() });
        return true;
      }
      const watchDismiss = /^\/api\/watches\/([^/]+)\/dismiss$/.exec(p);
      if (watchDismiss && method === "POST") {
        this.json(res, { ok: true, watch: this.deps.watches?.dismiss(watchDismiss[1]) });
        return true;
      }
      if (p === "/api/briefs") {
        this.json(res, { briefs: this.deps.briefs?.list() ?? [] });
        return true;
      }
      if (p === "/api/briefs/run" && method === "POST") {
        const brief = await this.deps.briefs?.run();
        this.json(res, { ok: Boolean(brief), brief: brief ?? null });
        return true;
      }
      if (p === "/api/persona") {
        this.json(
          res,
          this.deps.persona?.(method === "PATCH" ? await this.body(req) : undefined) ?? {},
        );
        return true;
      }
      if (p === "/api/memory-digest") {
        const days = Number(url.searchParams.get("days") ?? 7);
        this.json(
          res,
          this.deps.memoryDigest?.(Number.isFinite(days) && days > 0 ? days : 7) ?? {},
        );
        return true;
      }
      if (p === "/api/backup/export" && method === "POST") {
        const input = await this.body(req);
        const bundle = this.deps.backupExport?.(
          typeof input.passphrase === "string" ? input.passphrase : undefined,
        );
        this.json(res, { ok: true, bundle });
        return true;
      }
      if (p === "/api/inputs") {
        this.json(res, {
          inputs: db.sql
            .prepare(
              "SELECT * FROM run_inputs WHERE conversation_id=? ORDER BY created_at DESC LIMIT 100",
            )
            .all(
              url.searchParams.get("conversationId") ??
                db.setting<string>("activeConversation")!,
            ),
        });
        return true;
      }
      const queuedCancel = /^\/api\/run-inputs\/([^/]+)\/cancel$/.exec(p);
      if (queuedCancel && method === "POST") {
        this.json(res, {
          ok:
            this.deps.cancelQueued?.(decodeURIComponent(queuedCancel[1])) ??
            false,
        });
        return true;
      }
      if (p === "/api/uploads/import" && method === "POST") {
        const input = await this.body(req),
          source = canonicalPath(String(input.path)),
          fd = openSync(source, "r");
        try {
          const info = fstatSync(fd);
          if (!info.isFile() || info.size > 20 * 1024 * 1024)
            throw new Error("导入文件需要是 20 MiB 内普通文件");
          const bytes = Buffer.alloc(info.size + 1);
          let length = 0;
          while (length < bytes.length) {
            const count = readSync(
              fd,
              bytes,
              length,
              bytes.length - length,
              null,
            );
            if (!count) break;
            length += count;
          }
          if (length !== info.size) throw new Error("导入期间文件大小发生变化");
          mkdirSync(this.deps.uploadDir, { recursive: true });
          const name = path.basename(source),
            target = path.join(this.deps.uploadDir, randomUUID() + "-" + name);
          writeFileSync(target, bytes.subarray(0, length), {
            flag: "wx",
            mode: 0o600,
          });
          const uploadId = this.registerUpload(
            target,
            name,
            length,
            input.conversationId,
          );
          this.json(res, { ok: true, uploadId, name });
        } finally {
          closeSync(fd);
        }
        return true;
      }
      if (p === "/api/questions") {
        this.json(res, {
          questions: db.sql
            .prepare(
              "SELECT id,run_id,question,status,answer,created_at FROM runtime_interrupts WHERE status IN ('waiting','needs_resume') ORDER BY created_at",
            )
            .all(),
        });
        return true;
      }
      const question = /^\/api\/questions\/([^/]+)\/answer$/.exec(p);
      if (question && method === "POST") {
        const input = await this.body(req),
          result = this.deps.runs.answer(
            question[1],
            String(input.answer ?? ""),
          );
        if (!result.active) {
          const resumed = this.deps.resume?.(
            String(result.runId),
            String(input.answer),
          );
          this.json(res, { ok: true, ...result, resumed });
        } else this.json(res, { ok: true, ...result });
        return true;
      }
      const recovery = /^\/api\/recovery\/([^/]+)$/.exec(p);
      if (recovery && method === "POST") {
        const input = await this.body(req);
        this.json(
          res,
          this.deps.runs.resolveRecovery(
            recovery[1],
            input.resolution,
            input.note,
          ),
        );
        return true;
      }
      const inputRestore = /^\/api\/run-inputs\/([^/]+)\/restore$/.exec(p);
      if (inputRestore && method === "POST") {
        const row = db.sql
          .prepare(
            "SELECT * FROM run_inputs WHERE id=? AND status IN ('cleared','unknown')",
          )
          .get(decodeURIComponent(inputRestore[1]));
        if (!row) throw new Error("该输入不处于可恢复状态");
        const resumed = this.deps.resume?.(
          String(row.run_id),
          String(row.text),
        );
        if (!resumed) throw new Error("恢复入口尚未配置");
        db.sql
          .prepare(
            "UPDATE run_inputs SET status='restored',updated_at=? WHERE id=?",
          )
          .run(new Date().toISOString(), row.id);
        this.json(res, { ok: true, resumed });
        return true;
      }
      const run = /^\/api\/runs\/([^/]+)(?:\/(cancel|input|retry))?$/.exec(p);
      if (run) {
        if (run[2] && method !== "POST") {
          this.json(res, { ok: false, error: "运行操作需要 POST" }, 405);
          return true;
        }
        if (run[2] === "input" && method === "POST") {
          const input = await this.body(req);
          const message = await this.deps.runs.steer(
            run[1],
            String(input.text ?? ""),
            typeof input.operationId === "string"
              ? input.operationId
              : undefined,
          );
          this.deps.broadcast("user", message);
          this.json(res, { ok: true, message });
          return true;
        }
        if (run[2] === "cancel") {
          const input = await this.body(req),
            cancelled =
              this.deps.runs.cancel(run[1]) ||
              this.deps.cancelQueued?.(run[1]) ||
              false,
            affected = input.cascade
              ? ((await this.deps.cancelChildren?.(run[1])) ?? [])
              : [];
          this.json(res, { ok: cancelled, affected });
          return true;
        }
        if (run[2] === "retry") {
          const detail = this.deps.runs.detail(run[1]);
          if (
            !["failed", "interrupted", "cancelled", "timed_out"].includes(
              detail.status,
            )
          )
            throw new Error("当前运行不处于可恢复状态");
          const input = await this.body(req);
          this.json(res, {
            ok: true,
            request: this.deps.resume?.(
              run[1],
              String(input.text ?? ""),
              detail.detail.taskId,
            ),
          });
          return true;
        }
        this.json(
          res,
          run[2]
            ? { ok: this.deps.runs.cancel(run[1]) }
            : this.deps.runs.detail(run[1]),
        );
        return true;
      }
      if (p === "/api/run-events") {
        this.json(res, {
          events: db.events(
            Math.max(0, Number(url.searchParams.get("after") ?? 0)),
            url.searchParams.get("runId") ?? undefined,
          ),
        });
        return true;
      }
      if (p === "/api/permissions") {
        this.json(res, {
          grants: this.deps.runs.policy.grants(),
          sandbox: this.deps.sandbox.config,
        });
        return true;
      }
      const narrow = /^\/api\/permissions\/([^/]+)\/narrow$/.exec(p);
      if (narrow && method === "POST") {
        const result = this.deps.runs.narrowGrant(
          narrow[1],
          await this.body(req),
        );
        await this.deps.revokeDelegations?.(narrow[1]);
        this.json(res, { ok: true, ...result });
        return true;
      }
      const grant = /^\/api\/permissions\/([^/]+)\/revoke$/.exec(p);
      if (grant && method === "POST") {
        const result = this.deps.runs.revoke(grant[1]);
        await this.deps.revokeDelegations?.(grant[1]);
        this.json(res, { ok: true, ...result });
        return true;
      }
      const artifact = /^\/api\/artifacts\/([^/]+)$/.exec(p);
      if (artifact) {
        const row = db.sql
          .prepare("SELECT * FROM artifacts WHERE id=?")
          .get(artifact[1]);
        if (!row) throw new Error("产物不存在");
        const fd = openSync(String(row.path), "r");
        if (!fstatSync(fd).isFile()) {
          closeSync(fd);
          throw new Error("产物无效");
        }
        res.writeHead(200, {
          "content-type": "text/plain; charset=utf-8",
          "x-content-type-options": "nosniff",
          "content-security-policy": "sandbox",
          "cache-control": "no-store",
        });
        const stream = createReadStream(String(row.path), {
          fd,
          autoClose: true,
        });
        stream.on("error", () => res.destroy());
        res.on("close", () => stream.destroy());
        stream.pipe(res);
        return true;
      }
      return false;
    } catch (error) {
      this.json(
        res,
        {
          ok: false,
          error: error instanceof Error ? error.message : "操作失败",
          status:
            (error as any)?.details?.outcome === "unknown"
              ? "unknown"
              : (error as any)?.details?.category === "cancelled"
                ? "cancelled"
                : "failed",
          ...((error as any)?.details ?? {
            code: (error as any)?.code ?? "APPLICATION_ERROR",
            retryable: false,
            outcome: "not_started",
          }),
        },
        Number(
          (error as any)?.status ??
            ((error as any)?.details?.category === "permission"
              ? 403
              : (error as any)?.details?.category === "limit"
                ? 429
                : 400),
        ),
      );
      return true;
    }
  }
}
