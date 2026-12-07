import path from "node:path";
import { canonicalPath, within, actionsFor } from "../../../src/policy.ts";
import { toolContracts } from "../../../src/tool-contracts.ts";
import { requestToolJson, scopedTool } from "../../../src/tool-http.ts";
import { currentToolCallId } from "../../../src/tool-http.ts";
import { compactWorkerContext } from "../../../src/worker-context.ts";

const object = (
  properties: Record<string, unknown>,
  required: string[] = [],
) => ({ type: "object", properties, required, additionalProperties: false });
const string = (description: string) => ({ type: "string", description });
const enumeration = (values: string[], description: string) => ({
  type: "string",
  enum: values,
  description,
});

export default function runtimeTools(pi: any): void {
  if (process.env.PI_LOCAL_SERVICES !== "1") return;
  let root = process.env.PI_PROJECT_ROOT ?? process.cwd();
  let mode = process.env.PI_RUN_MODE ?? "research";
  let role = process.env.PI_RUN_ROLE ?? "assistant";
  let limit = Number(process.env.PI_TOOL_LIMIT ?? 100);
  let calls = 0;
  let modelCalls = 0,
    tokens = 0,
    cost = 0;
  const activate = () => {
    const declared = process.env.PI_RUN_ACTIONS
      ? JSON.parse(process.env.PI_RUN_ACTIONS)
      : undefined;
    const actions = actionsFor(mode as any, role).filter(
      (action) => !declared || declared.includes(action),
    );
    const names = toolContracts
      .filter(
        (tool) =>
          actions.includes(tool.action) ||
          (tool.name === "task_manage" && actions.includes("tasks:read")) ||
          (tool.name === "model_manage" && actions.includes("model:read")),
      )
      .map((tool) => tool.name);
    if (actions.includes("status:read")) names.push("current_time");
    if (actions.includes("jobs:read")) names.push("agent_wait");
    pi.setActiveTools(
      process.env.PI_DISABLE_TOOLS === "1"
        ? []
        : [...new Set(names)].filter((name) => tools.has(name)),
    );
  };
  pi.on("before_agent_start", activate);
  // Pi's documented context hook projects a deep copy before each model call.
  // The original session, tool calls, permissions and persisted receipts survive.
  pi.on("context", (event: any) => {
    const projected = compactWorkerContext(event.messages, {
      role,
      enabled: process.env.PI_DISABLE_WORKER_CONTEXT_PROJECTION !== "1",
    });
    if (!projected.stats.replacedResults) return;
    // appendEntry custom data is persisted for auditing, never sent to the model.
    // Metrics contain counts only; avoid stdout because this extension runs over RPC.
    try { pi.appendEntry?.("worker_context_projection", projected.stats); } catch { /* Metrics cannot stop the task. */ }
    return { messages: projected.messages };
  });
  pi.registerCommand("pa-context", {
    description: "由应用运行适配器更新本轮上下文",
    handler: async (args: string, ctx: any) => {
      const frame = JSON.parse(Buffer.from(args, "base64url").toString("utf8"));
      if (
        !process.env.PI_CONTROL_NONCE ||
        frame.nonce !== process.env.PI_CONTROL_NONCE
      )
        throw new Error("运行控制身份无效");
      await ctx.waitForIdle();
      const keys = [
        "PI_RUN_ID",
        "PI_RUN_TOKEN",
        "PI_GUI_TOKEN",
        "PI_REQUEST_ID",
        "PI_REQUEST_TEXT",
        "PI_RUN_MODE",
        "PI_RUN_ROLE",
        "PI_RUN_ACTIONS",
        "PI_PROJECT_ROOT",
        "PI_TOOL_LIMIT",
        "PI_DISABLE_TOOLS",
        "PI_REVIEW_JOB_ID",
        "PI_MAX_MODEL_CALLS",
        "PI_MAX_TOKENS",
        "PI_MAX_COST",
        "PI_MAX_OUTPUT_TOKENS",
        "PI_DISABLE_WORKER_CONTEXT_PROJECTION",
      ];
      for (const key of keys)
        if (frame.env[key] === undefined) delete process.env[key];
        else process.env[key] = String(frame.env[key]);
      root = process.env.PI_PROJECT_ROOT ?? process.cwd();
      mode = process.env.PI_RUN_MODE ?? "research";
      role = process.env.PI_RUN_ROLE ?? "assistant";
      limit = Number(process.env.PI_TOOL_LIMIT ?? 100);
      calls = 0;
      modelCalls = 0;
      tokens = 0;
      cost = 0;
      activate();
    },
  });
  pi.on("before_provider_request", (event: any) => {
    const modelLimit = Number(process.env.PI_MAX_MODEL_CALLS ?? 30),
      tokenLimit = Number(process.env.PI_MAX_TOKENS ?? 0),
      costLimit = Number(process.env.PI_MAX_COST ?? 0);
    if (modelLimit > 0 && modelCalls >= modelLimit)
      throw new Error("模型调用次数预算已耗尽");
    const estimate = Math.ceil(JSON.stringify(event.payload).length / 3);
    if (tokenLimit > 0 && tokens + estimate >= tokenLimit)
      throw new Error("模型 token 预算不足，已停止下一次请求");
    if (costLimit > 0 && cost >= costLimit)
      throw new Error("模型费用预算已耗尽");
    modelCalls++;
  });
  pi.on("message_end", (event: any) => {
    if (event.message?.role === "assistant") {
      const usage = event.message.usage;
      tokens += Number(usage?.totalTokens ?? 0);
      cost += Number(usage?.cost?.total ?? 0);
    }
  });
  const tools = new Set([
    "read",
    "write",
    "edit",
    "bash",
    "current_time",
    "recall",
    "remember",
    "forget",
    "memory_correct",
    "memory_propose",
    "task_manage",
    "model_manage",
    "web_read",
    "web_search",
    "agent_dispatch",
    "agent_status",
    "agent_read",
    "agent_wait",
    "agent_integrate",
    "agent_reply",
    "agent_keys",
    "agent_cancel",
    "agent_close",
    "artifact_read",
    "memory_explain",
    "ask_user",
  ]);

  pi.on("tool_call", (event: any) => {
    if (process.env.PI_DISABLE_TOOLS === "1")
      return { block: true, reason: "当前运行只生成文本摘要" };
    if (limit > 0 && calls >= limit)
      return { block: true, terminate: true, reason: "工具调用预算已耗尽" };
    calls++;
    const name = event.toolName;
    const input = event.input ?? event.args ?? {};
    if (!tools.has(name))
      return { block: true, reason: "当前运行未授予此工具能力" };
    if (
      (mode === "research" || role === "reviewer") &&
      [
        "write",
        "edit",
        "remember",
        "forget",
        "memory_correct",
        "memory_propose",
        "agent_dispatch",
        "agent_integrate",
        "agent_reply",
        "agent_keys",
        "agent_cancel",
        "agent_close",
      ].includes(name)
    )
      return { block: true, reason: "当前运行的项目与业务权限为只读" };
    if (
      (mode === "research" || role === "reviewer") &&
      name === "bash" &&
      process.env.PI_SANDBOX_BACKEND !== "docker"
    )
      return { block: true, reason: "只读运行的命令需要配置受限执行后端" };
    if (["read", "write", "edit"].includes(name)) {
      const file = input.path ?? input.file_path;
      if (typeof file !== "string")
        return { block: true, reason: "文件路径无效" };
      try {
        const target = canonicalPath(path.resolve(process.cwd(), file));
        if (!within(root, target))
          return { block: true, reason: "文件超出当前任务项目范围" };
        const controlRoot = process.env.PI_CONTROL_ROOT;
        const controlFile =
          controlRoot &&
          ["config.json", "data", "memory"].some((relative) =>
            within(path.join(controlRoot, relative), target),
          );
        if (
          controlFile ||
          /(^|[\\/])(?:\.env(?:\.[^\\/]*)?|\.ssh|\.aws|\.codex|auth\.json)(?:[\\/]|$)/i.test(
            target,
          )
        )
          return { block: true, reason: "此文件属于凭据或控制配置" };
        if (
          name !== "read" &&
          /(^|[\\/])(?:\.git|\.pi)(?:[\\/]|$)/i.test(target)
        )
          return { block: true, reason: "当前工具无法修改控制配置" };
      } catch {
        return { block: true, reason: "文件路径无法安全解析" };
      }
    }
  });

  async function call(
    route: string,
    params: unknown,
    signal?: AbortSignal,
  ): Promise<any> {
    const base = process.env.PI_API_URL;
    const token = process.env.PI_RUN_TOKEN;
    if (!base || !token) throw new Error("运行身份未初始化");
    const response = await requestToolJson<{ ok: boolean; result: unknown }>(
      base + "/api/tools/" + route,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-token": token,
          "x-tool-call-id": currentToolCallId() ?? "",
        },
        body: params,
        replay:
          route.endsWith("recall") ||
          route.endsWith("read") ||
          route.endsWith("search")
            ? "safe"
            : "unsafe",
        maxAttempts: 1,
        maxBytes: 1024 * 1024,
      },
    );
    signal?.throwIfAborted();
    return {
      content: [{ type: "text", text: JSON.stringify(response.result) }],
      details: response.result,
      isError: (response.result as any)?.ok === false,
    };
  }

  function register(
    name: string,
    description: string,
    parameters: unknown,
    route: string,
  ): void {
    pi.registerTool(
      scopedTool(
        {
          name,
          label: name,
          description,
          parameters,
          execute: (
            _id: string,
            params: Record<string, unknown>,
            signal?: AbortSignal,
          ) => call(route, params, signal),
        },
        name === "bash" || name === "ask_user" ? 600000 : 30000,
      ),
    );
  }

  for (const name of ["read", "write", "edit"]) {
    const contract = toolContracts.find((tool) => tool.name === name)!;
    register(
      name,
      name === "read"
        ? "读取授权项目的文本文件，返回内容哈希供后续条件编辑。"
        : "修改授权项目文件，可携带 expectedHash 防止覆盖并发修改。",
      contract.input,
      "files/" + name,
    );
  }
  register(
    "ask_user",
    "当范围或关键要求无法确定时向用户提问，回答持久保存，权限仍由任务授权决定。",
    object({ question: string("需要用户补充的具体问题") }, ["question"]),
    "ask",
  );
  register(
    "memory_explain",
    "读取记忆原始证据、版本历史与上下文使用原因。",
    object({ id: string("记忆条目 ID") }, ["id"]),
    "memory/explain",
  );
  if (JSON.parse(process.env.PI_CONNECTORS ?? "[]").length) {
    tools.add("connector_call");
    register(
      "connector_call",
      "调用已配置连接器的固定目标能力。服务端再次检查具体操作及任务权限。",
      toolContracts.find((tool) => tool.name === "connector_call")!.input,
      "connector",
    );
  }

  register(
    "recall",
    "查询本地长期记忆。返回条目 ID、作用域、当前版本与来源类型。",
    object({
      query: string("查询词，空字符串返回当前有效记忆"),
      limit: { type: "integer", minimum: 1, maximum: 100 },
      at: string("可选的事实有效时间，ISO 格式"),
      knownAt: string("可选的历史知识时间，ISO 格式"),
    }),
    "memory/recall",
  );
  register(
    "remember",
    '保存用户明确要求长期记住的内容。全局与项目范围必须明确。回答语言使用 communication.language，简洁程度用 communication.concise，先给结论用 communication.conclusionFirst；同一属性的修改更新已有记录。已有准确 ID 和版本时使用 memory_correct，否则先 recall。常见纯文本会由服务端归一化；语义不明确时返回 pending 候选，尚未生效，不能报告为已记住。推断使用 memory_propose；临时、条件性要求不能直接写成永久默认。',
    toolContracts.find((tool) => tool.name === "remember")!.input,
    "memory/remember",
  );
  register(
    "memory_correct",
    "纠正已有记忆，需要 ID 与 expectedVersion；缺失时先 recall 查询，已有准确 ID 和版本时直接纠正。text 写完整内容，key/value 遵守已知属性类型。",
    toolContracts.find((tool) => tool.name === "memory_correct")!.input,
    "memory/correct",
  );
  register(
    "memory_propose",
    "提交带来源的推断候选，等待用户或整理流程确认。",
    toolContracts.find((tool) => tool.name === "memory_propose")!.input,
    "memory/propose",
  );
  register(
    "forget",
    "停用或彻底遗忘记忆。先 recall 确认目标。",
    object(
      {
        id: string("记忆 ID"),
        purge: { type: "boolean", description: "彻底删除内容和修订历史" },
        expectedVersion: { type: "integer" },
      },
      ["id"],
    ),
    "memory/forget",
  );
  register(
    "task_manage",
    "管理本地数据库中的定时任务。时间按用户所在系统时区解释。",
    object(
      {
        op: enumeration(
          mode === "research" || role === "reviewer"
            ? ["list"]
            : ["add", "update", "list", "delete", "enable", "disable"],
          "操作",
        ),
        name: string("任务名称"),
        id: string("任务 ID"),
        prompt: string("执行内容"),
        time: string("循环任务 HH:MM"),
        at: string("一次性任务 YYYY-MM-DD HH:MM"),
        days: {
          type: "array",
          items: { type: "integer", minimum: 1, maximum: 7 },
        },
      },
      ["op"],
    ),
    "tasks",
  );
  register(
    "model_manage",
    "读取模型列表或设置默认模型别名。",
    object(
      mode === "research" || role === "reviewer"
        ? {}
        : { alias: string("省略时查询列表，提供时切换模型") },
    ),
    "model",
  );
  register(
    "web_search",
    "搜索公开网页，返回标题、链接和摘要。",
    object({ query: string("搜索关键词") }, ["query"]),
    "web/search",
  );
  register(
    "web_read",
    "读取公开 HTTP(S) 网页正文，使用服务端公网地址校验。",
    object({ url: string("完整网页 URL") }, ["url"]),
    "web/read",
  );
  if (process.env.PI_SANDBOX_BACKEND === "docker")
    register(
      "bash",
      "在受限 Docker 环境执行命令。项目挂载与网络遵守本轮权限，长输出可通过产物读取。",
      object(
        {
          command: string("命令"),
          cwd: string("项目内工作目录"),
          timeoutMs: { type: "integer", minimum: 1000, maximum: 600000 },
        },
        ["command"],
      ),
      "shell",
    );
  register(
    "artifact_read",
    "分段读取当前会话和项目的完整命令日志。offset 使用上次 nextOffset，直到 eof。",
    object(
      {
        id: string("工具返回的 artifactId"),
        offset: { type: "integer", minimum: 0 },
        limit: { type: "integer", minimum: 256, maximum: 64000 },
      },
      ["id"],
    ),
    "artifact/read",
  );
}
