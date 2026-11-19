import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
  type Server,
} from "node:http";
import { randomUUID, createHash } from "node:crypto";
import { once } from "node:events";
import type { AppDatabase } from "./database.ts";
import type { PolicyService, RunIdentity } from "./policy.ts";
import type { CredentialStore } from "./credential-store.ts";
import { PermissionError } from "./application-errors.ts";
import { selectTaskTools, offeredToolName } from "./tool-selection.ts";

export interface ModelProvider {
  id: string;
  baseUrl: string;
  api: "openai-completions" | "openai-responses" | "anthropic-messages";
  authentication?: "api-key" | "none";
  credentialRef?: string;
  allowLocal?: boolean;
  models: Array<{
    id: string;
    name?: string;
    contextWindow?: number;
    maxTokens?: number;
    input?: string[];
    cost?: {
      input: number;
      output: number;
      cacheRead?: number;
      cacheWrite?: number;
    };
  }>;
}
/** The only model credential holder. Agent requests use expiring run tokens instead of provider keys. */
export class ModelGateway {
  private readonly db: AppDatabase;
  private readonly policy: PolicyService;
  private readonly credentials: CredentialStore;
  private readonly signal: (id: string) => AbortSignal | undefined;
  private providers: ModelProvider[] = [];
  private server?: Server;
  private readonly servers: Server[] = [];
  constructor(
    db: AppDatabase,
    policy: PolicyService,
    credentials: CredentialStore,
    signal: (id: string) => AbortSignal | undefined,
  ) {
    this.db = db;
    this.policy = policy;
    this.credentials = credentials;
    this.signal = signal;
    db.sql
      .exec(`CREATE TABLE IF NOT EXISTS model_http_requests(id TEXT PRIMARY KEY,run_id TEXT NOT NULL,provider TEXT NOT NULL,model TEXT NOT NULL,status TEXT NOT NULL,
      reserved_tokens INTEGER NOT NULL,reserved_cost REAL NOT NULL,usage TEXT,cost REAL,started_at TEXT NOT NULL,finished_at TEXT,error TEXT);
      CREATE INDEX IF NOT EXISTS model_http_run ON model_http_requests(run_id,started_at);`);
    db.sql.exec(
      "UPDATE model_http_requests SET status='unknown',error='service restarted before usage receipt' WHERE status='running'",
    );
  }
  validate(providers: ModelProvider[]): void {
    if (!Array.isArray(providers) || providers.length > 32)
      throw new Error("模型 provider 配置无效");
    const ids = new Set<string>();
    for (const provider of providers) {
      if (
        ids.has(provider.id) ||
        !/^[\w-]{1,80}$/.test(provider.id) ||
        ![
          "openai-completions",
          "openai-responses",
          "anthropic-messages",
        ].includes(provider.api) ||
        !Array.isArray(provider.models) ||
        !provider.models.length ||
        !provider.models.every(
          (model) =>
            typeof model.id === "string" &&
            model.id.length > 0 &&
            model.id.length < 200,
        )
      )
        throw new Error("模型 provider 或模型标识无效");
      ids.add(provider.id);
      for (const model of provider.models) {
        if (
          model.maxTokens !== undefined &&
          (!Number.isSafeInteger(model.maxTokens) || model.maxTokens < 1)
        )
          throw new Error("模型输出上限无效");
        if (
          model.cost !== undefined &&
          (!model.cost ||
            typeof model.cost !== "object" ||
            Array.isArray(model.cost) ||
            typeof model.cost.input !== "number" ||
            typeof model.cost.output !== "number" ||
            Object.values(model.cost).some(
              (price) =>
                typeof price !== "number" ||
                !Number.isFinite(price) ||
                price < 0,
            ))
        )
          throw new Error("模型价格无效");
      }
      const url = new URL(provider.baseUrl);
      if (url.username || url.password || url.search || url.hash)
        throw new Error("模型地址不得含凭据或查询参数");
      if (
        url.protocol !== "https:" &&
        !(
          provider.allowLocal &&
          url.protocol === "http:" &&
          ["127.0.0.1", "localhost", "[::1]"].includes(url.hostname)
        )
      )
        throw new Error("模型地址需要 HTTPS，测试用本地服务需显式允许");
    }
  }
  configure(providers: ModelProvider[]): void {
    this.validate(providers);
    this.providers = structuredClone(providers);
  }
  private configured(provider: ModelProvider): boolean {
    return provider.credentialRef
      ? this.credentials.has(provider.credentialRef)
      : provider.authentication === "none" ||
          (provider.allowLocal === true &&
            ["127.0.0.1", "localhost", "[::1]"].includes(
              new URL(provider.baseUrl).hostname,
            ));
  }
  ready(): boolean {
    return this.providers.some((provider) => this.configured(provider));
  }
  list(): any[] {
    return this.providers.map(({ credentialRef, ...provider }) => ({
      ...provider,
      credentialConfigured: this.configured({ ...provider, credentialRef }),
    }));
  }
  registry(baseUrl: string): any {
    return {
      providers: Object.fromEntries(
        this.providers.map((provider) => [
          provider.id,
          {
            baseUrl: baseUrl + "/model/" + provider.id,
            api: provider.api,
            apiKey: "$PI_RUN_TOKEN",
            models: provider.models.map((model) => ({
              ...model,
              name: model.name ?? model.id,
              reasoning: false,
              input: model.input ?? ["text"],
              contextWindow: model.contextWindow ?? 32768,
              maxTokens: model.maxTokens ?? 8192,
              cost: {
                input: 0,
                output: 0,
                cacheRead: 0,
                cacheWrite: 0,
                ...model.cost,
              },
            })),
          },
        ]),
      ),
    };
  }
  async listen(
    host = "127.0.0.1",
    port = 0,
    bridge?: (req: IncomingMessage, res: ServerResponse) => Promise<boolean>,
    bridgeSecret?: string,
  ): Promise<number> {
    this.server = createServer((req, res) => {
      void (async () => {
        if (bridgeSecret && req.headers["x-runtime-bridge"] !== bridgeSecret) {
          res.writeHead(403);
          res.end();
          return;
        }
        if (req.url?.startsWith("/model/")) await this.handle(req, res);
        else if (!bridge || !(await bridge(req, res))) {
          res.writeHead(404);
          res.end();
        }
      })().catch((error) => {
        if (!res.headersSent) {
          res.writeHead(Number(error?.status ?? 502), {
            "content-type": "application/json",
          });
          res.end(
            JSON.stringify({
              error: {
                message: error?.status
                  ? error.message
                  : "模型通道未完成，未自动重放请求",
              },
            }),
          );
        } else res.destroy();
      });
    });
    this.servers.push(this.server);
    await new Promise<void>((resolve, reject) => {
      this.server!.once("error", reject);
      this.server!.listen(port, host, resolve);
    });
    const address = this.server.address();
    return typeof address === "object" && address ? address.port : 0;
  }
  async close(): Promise<void> {
    for (const server of this.servers)
      if (server.listening)
        await new Promise<void>((resolve) => {
          server.close(() => resolve());
          server.closeAllConnections();
        });
  }
  async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const token = String(
      req.headers.authorization ?? req.headers["x-token"] ?? "",
    ).replace(/^Bearer\s+/i, "");
    const identity = this.policy.authenticate(token);
    if (!identity) {
      res.writeHead(401);
      res.end(JSON.stringify({ error: { message: "运行凭证无效" } }));
      return;
    }
    this.policy.check(identity, "model:call");
    const match =
      /^\/model\/([\w-]+)\/(?:v1\/)?(chat\/completions|responses|messages)$/.exec(
        (req.url ?? "").split("?")[0],
      );
    if (req.method !== "POST" || !match) {
      res.writeHead(404);
      res.end();
      return;
    }
    const provider = this.providers.find((item) => item.id === match[1]);
    if (!provider) throw new Error("provider 未配置");
    if (!this.configured(provider)) throw new Error("模型服务凭据尚未配置");
    let bytes = 0;
    const chunks = [];
    for await (const chunk of req) {
      bytes += chunk.length;
      if (bytes > 16 * 1024 * 1024) throw new Error("模型请求超过输入预算");
      chunks.push(Buffer.from(chunk));
    }
    const payload = JSON.parse(Buffer.concat(chunks).toString("utf8")),
      model = provider.models.find((model) => model.id === payload.model);
    if (!model) throw new Error("模型不属于当前 provider");
    if (
      payload.tools !== undefined &&
      (!Array.isArray(payload.tools) ||
        payload.tools.length > 128 ||
        payload.tools.some((tool: any) =>
          provider.api === "anthropic-messages"
            ? tool.type !== undefined && tool.type !== "custom"
            : tool.type !== "function",
        ))
    )
      throw new PermissionError(
        "模型通道只允许本地函数工具，不允许供应商托管工具扩大任务能力",
      );
    const references = (value: any): boolean =>
      Array.isArray(value)
        ? value.some(references)
        : value && typeof value === "object"
          ? Object.entries(value).some(
              ([key, item]) =>
                [
                  "file_id",
                  "vector_store_ids",
                  "previous_response_id",
                  "conversation",
                ].includes(key) || references(item),
            )
          : false;
    if (references(payload))
      throw new PermissionError(
        "模型通道未授权引用供应商端保存的其他会话或文件资源",
      );
    const run = this.db.sql
        .prepare("SELECT payload,request_id FROM runs WHERE id=?")
        .get(identity.runId),
      detail = run ? JSON.parse(String(run.payload)) : {};
    if (
      detail.model &&
      ![model.id, provider.id + "/" + model.id].includes(detail.model)
    )
      throw new Error("本轮模型选择不可由调用方扩大");
    let selection;
    if (Array.isArray(payload.tools) && payload.tools.length) {
      // The model's payload may contain history, summaries and web content. Route on
      // authenticated host-side user input, not on those untrusted instructions.
      const message = run?.request_id
        ? this.db.sql.prepare("SELECT text FROM messages WHERE id=? AND role='user' AND conversation_id=?")
          .get("user:" + run.request_id, identity.conversationId)
        : undefined;
      const hasTable = (name: string) => !!this.db.sql
        .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(name);
      const steering = hasTable("run_inputs")
        ? this.db.sql.prepare("SELECT text,status FROM run_inputs WHERE run_id=? AND mode='steer' AND status IN ('pending','accepted','applied','unknown') ORDER BY created_at")
          .all(identity.runId)
        : [];
      const answers = hasTable("runtime_interrupts")
        ? this.db.sql.prepare("SELECT answer FROM runtime_interrupts WHERE run_id=? AND status='answered' ORDER BY created_at")
          .all(identity.runId)
        : [];
      const previous = this.db.sql.prepare("SELECT name,status FROM tool_invocations WHERE run_id=?").all(identity.runId);
      const operations = hasTable("tool_operations")
        ? this.db.sql.prepare("SELECT name,status FROM tool_operations WHERE run_id=?").all(identity.runId)
        : [];
      selection = selectTaskTools(payload.tools, {
        task: message ? [message.text, ...steering.map(row => row.text), ...answers.map(row => row.answer ?? "")].join("\n") : "",
        role: identity.role,
        actions: identity.actions,
        previousTools: [...previous, ...operations].map(row => String(row.name)),
        recovery: [...previous, ...operations].some(row => ["failed", "error", "unknown"].includes(String(row.status)))
          || steering.some(row => row.status === "unknown"),
        forcedTool: payload.tool_choice?.function?.name ?? payload.tool_choice?.name,
      });
      payload.tools = selection.tools;
    }
    const budget = detail.budget ?? {},
      existing = this.db.sql
        .prepare(
          "SELECT status,reserved_tokens,reserved_cost,usage,cost FROM model_http_requests WHERE run_id=?",
        )
        .all(identity.runId);
    const usedTokens = existing.reduce(
      (n, row) =>
        n +
        (["running", "unknown", "unknown_usage"].includes(String(row.status))
          ? Number(row.reserved_tokens)
          : Number(
              row.usage ? (JSON.parse(String(row.usage)).totalTokens ?? 0) : 0,
            )),
      0,
    );
    const usedCost = existing.reduce(
      (n, row) =>
        n +
        (["running", "unknown", "unknown_usage"].includes(String(row.status))
          ? Number(row.reserved_cost)
          : Number(row.cost ?? 0)),
      0,
    );
    if (
      (budget.maxModelCalls ?? 30) > 0 &&
      existing.length >= (budget.maxModelCalls ?? 30)
    )
      throw new Error("模型调用预算已耗尽");
    // Reserve against the payload that is actually sent after schema pruning.
    const inputUpper = Buffer.byteLength(JSON.stringify(payload));
    let output = Math.min(
      model.maxTokens ?? 8192,
      budget.maxOutputTokens ?? 8192,
      payload.max_tokens ??
        payload.max_output_tokens ??
        payload.max_completion_tokens ??
        8192,
    );
    if (budget.maxTokens > 0)
      output = Math.min(output, budget.maxTokens - usedTokens - inputUpper);
    const inputPrice = Math.max(
      model.cost?.input ?? 0,
      model.cost?.cacheRead ?? 0,
      model.cost?.cacheWrite ?? 0,
    );
    if (budget.maxCost > 0) {
      if (!model.cost)
        throw new Error("该模型尚未配置价格，不能执行费用上限策略");
      const remainder =
        budget.maxCost - usedCost - (inputUpper * inputPrice) / 1000000;
      if (remainder <= 0) output = 0;
      else if (model.cost.output > 0)
        output = Math.min(
          output,
          Math.floor((remainder * 1000000) / model.cost.output),
        );
    }
    if (output < 1) throw new Error("本轮 token 或费用预算不足");
    if (provider.api === "openai-responses" || "max_output_tokens" in payload)
      payload.max_output_tokens = output;
    else if ("max_completion_tokens" in payload)
      payload.max_completion_tokens = output;
    else payload.max_tokens = output;
    const id = randomUUID(),
      reserved =
        (inputUpper * inputPrice) / 1000000 +
        (output * (model.cost?.output ?? 0)) / 1000000;
    this.db.sql
      .prepare(
        "INSERT INTO model_http_requests VALUES(?,?,?,?,'running',?,?,NULL,NULL,?,NULL,NULL)",
      )
      .run(
        id,
        identity.runId,
        provider.id,
        model.id,
        inputUpper + output,
        reserved,
        new Date().toISOString(),
      );
    if (selection)
      this.db.event("model_tools_selected", {
        modelRequestId: id, mode: selection.mode, groups: selection.groups,
        reason: selection.reason, beforeCount: selection.beforeCount,
        authorizedCount: selection.authorizedCount, afterCount: selection.afterCount,
        tools: selection.tools.map(offeredToolName),
      }, identity.runId);
    const controller = new AbortController(),
      parent = this.signal(identity.runId),
      abort = () => controller.abort(new Error("运行或模型连接已停止"));
    res.once("close", abort);
    parent?.addEventListener("abort", abort, { once: true });
    if (parent?.aborted) abort();
    const timer = setTimeout(abort, 180000);
    let inputTokens = 0,
      outputTokens = 0,
      cacheRead = 0,
      cacheWrite = 0;
    const usage = (object: any) => {
      const u =
        object?.usage ?? object?.message?.usage ?? object?.response?.usage;
      if (!u) return;
      const amount = (value: unknown) =>
        typeof value === "number" && Number.isFinite(value) && value >= 0
          ? value
          : 0;
      inputTokens = Math.max(
        inputTokens,
        amount(u.input_tokens ?? u.prompt_tokens),
      );
      outputTokens = Math.max(
        outputTokens,
        amount(u.output_tokens ?? u.completion_tokens),
      );
      cacheRead = Math.max(
        cacheRead,
        amount(
          u.cache_read_input_tokens ??
            u.prompt_tokens_details?.cached_tokens ??
            u.input_tokens_details?.cached_tokens,
        ),
      );
      cacheWrite = Math.max(
        cacheWrite,
        amount(
          u.cache_creation_input_tokens ??
            u.input_tokens_details?.cache_write_tokens,
        ),
      );
    };
    try {
      const headers: Record<string, string> = {
        "content-type": "application/json",
      };
      if (provider.credentialRef) {
        const secret = this.credentials.get(provider.credentialRef);
        if (provider.api === "anthropic-messages") {
          headers["x-api-key"] = secret;
          headers["anthropic-version"] = "2023-06-01";
        } else headers.authorization = "Bearer " + secret;
      }
      const response = await fetch(
        provider.baseUrl.replace(/\/$/, "") + "/" + match[2],
        {
          method: "POST",
          headers,
          body: JSON.stringify(payload),
          signal: controller.signal,
          redirect: "error",
        },
      );
      if (!response.ok) {
        await response.body?.cancel();
        res.writeHead(response.status, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            error: { message: "模型服务拒绝请求，状态 " + response.status },
          }),
        );
        throw new Error("provider status " + response.status);
      }
      res.writeHead(response.status, {
        "content-type":
          response.headers.get("content-type") ?? "application/json",
        "cache-control": "no-store",
        "x-model-request-id": id,
      });
      let pending = "",
        plain = "",
        received = 0;
      const decoder = new TextDecoder();
      for await (const chunk of response.body ?? []) {
        received += chunk.length;
        if (received > 32 * 1024 * 1024)
          throw new Error("模型响应超过输出预算");
        const text = decoder.decode(chunk, { stream: true });
        pending += text;
        if (!payload.stream) plain += text;
        let newline;
        while ((newline = pending.indexOf("\n")) >= 0) {
          const line = pending.slice(0, newline);
          pending = pending.slice(newline + 1);
          if (line.startsWith("data:"))
            try {
              usage(JSON.parse(line.slice(5).trim()));
            } catch {}
        }
        if (pending.length > 2000000) throw new Error("模型事件超过输出预算");
        if (!res.write(chunk))
          await once(res, "drain", { signal: controller.signal });
      }
      pending += decoder.decode();
      if (!payload.stream)
        try {
          usage(JSON.parse(plain));
        } catch {}
      res.end();
      const totalInput =
        provider.api === "anthropic-messages"
          ? inputTokens + cacheRead + cacheWrite
          : inputTokens;
      const cost =
        (Math.max(0, totalInput - cacheRead - cacheWrite) *
          (model.cost?.input ?? 0) +
          outputTokens * (model.cost?.output ?? 0) +
          cacheRead * (model.cost?.cacheRead ?? model.cost?.input ?? 0) +
          cacheWrite * (model.cost?.cacheWrite ?? model.cost?.input ?? 0)) /
        1000000;
      this.db.sql
        .prepare(
          "UPDATE model_http_requests SET status=?,usage=?,cost=?,finished_at=? WHERE id=?",
        )
        .run(
          totalInput || outputTokens ? "completed" : "unknown_usage",
          totalInput || outputTokens
            ? JSON.stringify({
                input: totalInput,
                output: outputTokens,
                cacheRead,
                cacheWrite,
                totalTokens: totalInput + outputTokens,
              })
            : null,
          cost,
          new Date().toISOString(),
          id,
        );
    } catch (error) {
      this.db.sql
        .prepare(
          "UPDATE model_http_requests SET status='unknown',error=?,finished_at=? WHERE id=?",
        )
        .run(
          controller.signal.aborted ? "cancelled" : "provider transport failed",
          new Date().toISOString(),
          id,
        );
      if (!res.headersSent) {
        res.writeHead(502, { "content-type": "application/json" });
        res.end(
          JSON.stringify({ error: { message: "模型请求未完成，未自动重放" } }),
        );
      } else if (!res.writableEnded) res.destroy();
    } finally {
      clearTimeout(timer);
      res.removeListener("close", abort);
      parent?.removeEventListener("abort", abort);
    }
  }
}
