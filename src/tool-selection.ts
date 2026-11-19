import { toolContracts } from "./tool-contracts.ts";

export interface TaskToolContext {
  /** Original, authenticated user task. Never infer this from a model's system prompt. */
  task: string;
  role?: string;
  actions?: readonly string[];
  previousTools?: readonly string[];
  recovery?: boolean;
  forcedTool?: string;
}

export interface TaskToolSelection<T> {
  tools: T[];
  mode: "task" | "fallback" | "role";
  groups: string[];
  reason: string;
  beforeCount: number;
  authorizedCount: number;
  afterCount: number;
}

const groups: Record<string, readonly string[]> = {
  time: ["current_time"],
  memory_read: ["recall", "memory_explain"],
  memory_write: ["remember", "recall", "memory_explain"],
  memory_correct: ["memory_correct", "recall", "memory_explain"],
  memory_forget: ["forget", "recall", "memory_explain"],
  files_read: ["read"],
  files_write: ["read", "write", "edit"],
  shell: ["bash", "read"],
  coding: ["read", "write", "edit", "bash"],
  web: ["web_search", "web_read"],
  schedules: ["task_manage", "current_time"],
  models: ["model_manage"],
  delegation: [
    "agent_dispatch", "agent_status", "agent_read", "agent_wait",
    "agent_reply", "agent_keys", "agent_cancel", "agent_close", "agent_integrate",
  ],
  connectors: ["connector_call"],
};

const fileReference = /文件|目录|文件夹|路径|\bfiles?\b|\bfolder\b|\bdirectory\b|\b[a-z]:[\\/]|\/project\/|[\w.-]+\.(?:txt|md|json|[cm]?js|tsx?|py|rs|go|css|html|ya?ml|toml|csv)\b/iu;
const fileWriteIntent = /写|新建|创建|保存|修改|替换|追加|改为|改成|更新|更改|改动|生成|覆盖|复制|拷贝|格式化|删除|移动|重命名|\b(?:write|create|save|edit|replace|append|update|modify|change|format|copy|delete|remove|move|rename)\b/iu;
const fileReadIntent = /读取|阅读|查看|显示|列出|检查|查询|核实|告诉.*内容|输出.*内容|\b(?:read|view|show|list|inspect|cat|head|tail|extract)\b/iu;
const codingIntent = /代码|编程|程序|重构|修复|\bbug\b|代码库|编译|构建|测试|\b(?:repository|code|implement|refactor|tests?|npm|git|build|compile)\b/iu;
const shellIntent = /运行|执行|命令|\b(?:shell|terminal|bash|command|run|execute)\b|node -|python /iu;

/** OpenAI Chat, Responses and Anthropic all carry local function names differently. */
export function offeredToolName(tool: unknown): string | undefined {
  if (!tool || typeof tool !== "object") return;
  const value = tool as { name?: unknown; function?: { name?: unknown } };
  const name = value.function?.name ?? value.name;
  return typeof name === "string" && name ? name : undefined;
}

/**
 * Reduce descriptions presented to the model, never grant a capability or execute it.
 * Unrecognised requests keep the complete already-offered set. Role and action checks
 * remain authoritative in PolicyService/ToolService; this is a routing optimisation.
 */
export function selectTaskTools<T>(
  offered: readonly T[],
  context: TaskToolContext,
): TaskToolSelection<T> {
  const role = context.role ?? "assistant";
  const authorized = offered.filter((tool) => {
    const contract = toolContracts.find((item) => item.name === offeredToolName(tool));
    // Extensions not managed by this catalog must not disappear just because the router
    // has no profile for them. They also make narrowing fall back below.
    if (!contract) return true;
    if (!contract.roles.includes(role)) return false;
    if (!context.actions) return true;
    return context.actions.includes(contract.action)
      || (contract.name === "task_manage" && context.actions.includes("tasks:read"))
      || (contract.name === "model_manage" && context.actions.includes("model:read"));
  });
  const result = (
    tools: T[], mode: TaskToolSelection<T>["mode"], selected: string[], reason: string,
  ): TaskToolSelection<T> => ({
    tools, mode, groups: selected, reason, beforeCount: offered.length,
    authorizedCount: authorized.length, afterCount: tools.length,
  });
  // Worker/reviewer prompts contain an execution plan and validation requirements,
  // which a small user-task classifier cannot safely replace.
  if (role !== "assistant") return result(authorized, "role", [], "specialist_role");
  if (context.recovery) return result(authorized, "fallback", [], "tool_recovery");
  if (authorized.some((tool) => !toolContracts.some((item) => item.name === offeredToolName(tool))))
    return result(authorized, "fallback", [], "unprofiled_extension");
  const task = context.task.trim();
  if (!task || task.length > 6000)
    return result(authorized, "fallback", [], task ? "long_task" : "no_trusted_task");
  if (/那个|那些|看着办|自己决定|其他事情|另外的事|还有别的|that thing|whatever|you decide|something else/iu.test(task))
    return result(authorized, "fallback", [], "ambiguous_task");

  const selected = new Set<string>();
  const add = (name: string) => selected.add(name);
  if (/现在|今天|明天|后天|昨天|几点|几号|周几|星期|时区|北京时间|多久之后|current (?:time|date)|what time|today|tomorrow|timezone|time zone/iu.test(task)) add("time");
  const memory = /记忆|记住|偏好|以前.*告诉|曾经.*告诉|remember\b|recall\b|memor(?:y|ize)|preference|forget\b/iu.test(task);
  if (memory) {
    if (/纠正|更正|修正|改成|改为|correct|update.*(?:memory|preference)|memory_correct/iu.test(task)) add("memory_correct");
    else if (/忘记|遗忘|删除.*记忆|记忆.*删除|forget\b/iu.test(task)) add("memory_forget");
    else if (/记住|记下|保存|长期|remember\b|memorize\b|store|save/iu.test(task)) add("memory_write");
    else add("memory_read");
  }
  const file = fileReference.test(task);
  if (file) {
    // Recognising a path is not recognising an operation. In particular, do not
    // interpret a novel verb such as "转移" or "transmogrify" as a read request.
    // Check clauses independently so a familiar memory/time/read clause cannot
    // hide a second, unknown file operation in a compound request.
    const clauses = task.split(/[，,。；;&\n]|然后|再|并(?!发)|同时|以及|\b(?:then|and)\b/iu);
    const unknownFileAction = clauses.some(clause =>
      fileReference.test(clause)
      && !fileWriteIntent.test(clause) && !fileReadIntent.test(clause)
      && !codingIntent.test(clause) && !shellIntent.test(clause));
    // A continuation may refer to the preceding file using a pronoun instead of
    // repeating its path, e.g. "read a.txt, then transmogrify it".
    let fileSeen = false;
    const unknownContinuation = clauses.some(clause => {
      if (fileReference.test(clause)) { fileSeen = true; return false; }
      return fileSeen && /\b(?:it|them)\b|它|其|这些文件/iu.test(clause)
        && !fileWriteIntent.test(clause) && !fileReadIntent.test(clause)
        && !codingIntent.test(clause) && !shellIntent.test(clause);
    });
    if (unknownFileAction || unknownContinuation)
      return result(authorized, "fallback", [...selected], "unrecognised_file_action");
    if (fileWriteIntent.test(task)) add("files_write");
    else if (fileReadIntent.test(task)) add("files_read");
    else if (!codingIntent.test(task) && !shellIntent.test(task))
      return result(authorized, "fallback", [...selected], "unrecognised_file_action");
    if (/删除|移动|重命名|\b(?:delete|remove|move|rename)\b/iu.test(task)) add("shell");
  }
  if (codingIntent.test(task)) add("coding");
  if (shellIntent.test(task)) add("shell");
  if (/https?:\/\/|网页|网站|联网|搜索引擎|上网|网络搜索|网上查|search the web|\bbrowse\b|\bwebsite\b|web page|\burl\b/iu.test(task)) add("web");
  if (/定时|提醒|闹钟|日程|\b(?:schedule|scheduled|scheduling|remind|reminder)s?\b/iu.test(task)) add("schedules");
  if (/模型|\bmodels?\b/iu.test(task)) add("models");
  if (/后台任务|子任务|派发|委派|委托|\b(?:dispatch|delegate|delegation|worker)\b|agent_/iu.test(task)) add("delegation");
  if (/连接器|\b(?:connector|slack|notion)\b/iu.test(task)) add("connectors");
  if (!selected.size) return result(authorized, "fallback", [], "unrecognised_task");

  const names = new Set<string>(["ask_user", "artifact_read"]);
  for (const name of selected) for (const tool of groups[name]) names.add(tool);
  for (const name of context.previousTools ?? []) {
    names.add(name);
    // A dispatch receipt starts a lifecycle that must retain query/control tools.
    if (name.startsWith("agent_")) for (const tool of groups.delegation) names.add(tool);
    if (["write", "edit"].includes(name)) for (const tool of groups.files_write) names.add(tool);
  }
  if (context.forcedTool) names.add(context.forcedTool);
  const tools = authorized.filter((tool) => names.has(offeredToolName(tool) ?? ""));
  return tools.length
    ? result(tools, "task", [...selected], "matched_task_groups")
    : result(authorized, "fallback", [...selected], "no_matching_offered_tools");
}
