import { memoryToolSchemas } from "./memory-tool-schema.ts";

export type OperationNature = "query" | "write" | "external";
export interface ToolContract {
  name: string;
  action: string;
  input: Record<string, unknown>;
  result: Record<string, unknown>;
  nature: OperationNature;
  timeoutMs: number;
  outputChars: number;
  retry: "safe" | "never";
  resource: "none" | "project" | "memory" | "schedules";
  cancellable: boolean;
  roles: string[];
}
const string = { type: "string" },
  properties = { type: "object", additionalProperties: true };
const base = {
  result: properties,
  timeoutMs: 30000,
  outputChars: 18000,
  cancellable: true,
  roles: ["assistant", "worker", "reviewer", "maintenance"],
};
function contract(
  name: string,
  action: string,
  nature: OperationNature,
  resource: ToolContract["resource"],
  input: Record<string, unknown> = properties,
): ToolContract {
  return {
    ...base,
    name,
    action,
    nature,
    resource,
    input,
    retry: nature === "query" ? "safe" : "never",
  };
}
export const toolContracts: ToolContract[] = [
  contract("current_time", "status:read", "query", "none"),
  contract("agent_wait", "jobs:read", "query", "none"),
  contract("connector_call", "status:read", "external", "project", {
    type: "object",
    properties: {
      connector: { type: "string", maxLength: 80 },
      operation: { type: "string", maxLength: 80 },
      target: { type: "string", maxLength: 2000 },
      input: { type: "object" },
    },
    required: ["connector", "operation", "target"],
    additionalProperties: false,
  }),
  contract("recall", "memory:read", "query", "none", {
    type: "object",
    properties: {
      query: string,
      limit: { type: "integer", minimum: 1, maximum: 100 },
      at: string,
      knownAt: string,
    },
    additionalProperties: false,
  }),
  contract("memory_explain", "memory:read", "query", "none"),
  contract("remember", "memory:write", "write", "memory"),
  contract("memory_correct", "memory:write", "write", "memory"),
  contract("memory_propose", "memory:write", "write", "memory"),
  contract("forget", "memory:write", "write", "memory"),
  contract("task_manage", "tasks:write", "write", "schedules"),
  contract("model_manage", "model:write", "write", "none"),
  contract("web_read", "web:read", "query", "none", {
    type: "object",
    properties: { url: { type: "string", maxLength: 8000 } },
    required: ["url"],
    additionalProperties: false,
  }),
  contract("web_search", "web:read", "query", "none", {
    type: "object",
    properties: { query: { type: "string", minLength: 1, maxLength: 2000 } },
    required: ["query"],
    additionalProperties: false,
  }),
  {
    ...contract("bash", "shell:execute", "external", "project"),
    timeoutMs: 600000,
  },
  contract("read", "files:read", "query", "none"),
  contract("write", "files:write", "write", "project"),
  contract("edit", "files:write", "write", "project"),
  contract("artifact_read", "artifacts:read", "query", "none"),
  {
    ...contract("ask_user", "interaction:ask", "query", "none"),
    timeoutMs: 600000,
  },
  contract("agent_dispatch", "jobs:dispatch", "external", "project"),
  contract("agent_status", "jobs:read", "query", "none"),
  contract("agent_read", "jobs:read", "query", "none"),
  contract("agent_reply", "jobs:control", "external", "project"),
  contract("agent_keys", "jobs:control", "external", "project"),
  contract("agent_cancel", "jobs:control", "external", "project"),
  contract("agent_close", "jobs:control", "external", "project"),
  contract("agent_integrate", "jobs:control", "external", "project"),
];
const object = (fields: Record<string, unknown>, required: string[] = []) => ({
  type: "object",
  properties: fields,
  required,
  additionalProperties: false,
});
const bounded = { type: "string", minLength: 1, maxLength: 20000 },
  id = { type: "string", minLength: 1, maxLength: 300 },
  version = { type: "integer", minimum: 0 };
const schemas: Record<string, Record<string, unknown>> = {
  ...memoryToolSchemas,
  forget: object({ id, purge: { type: "boolean" }, expectedVersion: version }, [
    "id",
  ]),
  memory_explain: object({ id }, ["id"]),
  task_manage: object(
    {
      op: { enum: ["list", "add", "update", "delete", "enable", "disable"] },
      id,
      name: { type: "string", maxLength: 80 },
      prompt: bounded,
      time: { type: "string", pattern: "^([01][0-9]|2[0-3]):[0-5][0-9]$" },
      at: string,
      days: {
        type: "array",
        items: { type: "integer", minimum: 1, maximum: 7 },
        uniqueItems: true,
      },
    },
    ["op"],
  ),
  model_manage: object({ alias: { type: "string", maxLength: 200 } }),
  bash: object(
    {
      command: { type: "string", minLength: 1, maxLength: 50000 },
      cwd: string,
      timeoutMs: { type: "integer", minimum: 1000, maximum: 600000 },
    },
    ["command"],
  ),
  read: object(
    {
      path: bounded,
      offset: { type: "integer", minimum: 1 },
      limit: { type: "integer", minimum: 1, maximum: 5000 },
    },
    ["path"],
  ),
  write: object(
    {
      path: bounded,
      content: { type: "string", maxLength: 2000000 },
      expectedHash: string,
    },
    ["path", "content"],
  ),
  edit: object(
    {
      path: bounded,
      oldText: bounded,
      newText: { type: "string", maxLength: 2000000 },
      expectedHash: string,
    },
    ["path", "oldText", "newText"],
  ),
  artifact_read: object(
    {
      id,
      offset: { type: "integer", minimum: 0 },
      limit: { type: "integer", minimum: 256, maximum: 64000 },
    },
    ["id"],
  ),
  ask_user: object(
    { question: { type: "string", minLength: 1, maxLength: 10000 } },
    ["question"],
  ),
};
for (const tool of toolContracts)
  if (schemas[tool.name]) tool.input = schemas[tool.name];
for (const tool of toolContracts) {
  if (tool.name === "recall")
    tool.result = {
      type: "array",
      items: { type: "object", required: ["id", "body", "version"] },
    };
  else if (tool.name === "task_manage")
    tool.result = { anyOf: [properties, { type: "array", items: properties }] };
}
export function toolForRoute(route: string, input: any): string {
  const name = route.split("/").slice(3).join("/");
  const map: Record<string, string> = {
    "memory/recall": "recall",
    "memory/explain": "memory_explain",
    "memory/remember": "remember",
    "memory/correct": "memory_correct",
    "memory/propose": "memory_propose",
    "memory/forget": "forget",
    "web/read": "web_read",
    "web/search": "web_search",
    shell: "bash",
    tasks: "task_manage",
    model: "model_manage",
    "artifact/read": "artifact_read",
    "files/read": "read",
    "files/write": "write",
    "files/edit": "edit",
    ask: "ask_user",
  };
  return name === "connector" ? "connector_call" : (map[name] ?? name);
}
