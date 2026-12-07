import { preferenceSchema } from "./preferences.ts";

// Keep the model-facing declaration and the authoritative validator identical.
// Custom attributes remain valid JSON; known attributes use their service types.
const jsonTypes = ["string", "number", "boolean", "object", "array", "null"];
const jsonValue = {
  description:
    "可选的 JSON 属性值。字符串必须使用双引号，例如 value: \"中文\"；布尔值使用 true/false。仅保存自然语言事实时省略 key 和 value。",
  anyOf: [
    { type: "string" },
    { type: "boolean" },
    { type: "number" },
    { type: "array", items: { type: jsonTypes } },
    { type: "object", additionalProperties: { type: jsonTypes } },
    { type: "null" },
  ],
};

const typedAttributes: Record<string, unknown>[] = ["string", "boolean", "set"].map((type) => ({
  if: {
    required: ["key"],
    properties: {
      key: {
        enum: Object.entries(preferenceSchema)
          .filter(([, rule]) => rule.type === type)
          .map(([key]) => key),
      },
    },
  },
  then: {
    properties: {
      value:
        type === "set"
          ? { type: "array", items: { type: "string", pattern: "\\S" } }
          : { type },
    },
  },
}));
typedAttributes.push({
  if: {
    required: ["key", "value"],
    properties: {
      key: {
        enum: Object.entries(preferenceSchema)
          .filter(([, rule]) => rule.scope === "global")
          .map(([key]) => key),
      },
    },
  },
  then: { properties: { scope: { const: "global" } } },
});

const fields = {
  id: { type: "string", minLength: 1, maxLength: 300, description: "已有记忆 ID" },
  text: {
    type: "string",
    minLength: 1,
    maxLength: 20000,
    pattern: "\\S",
    description: "完整事实或偏好内容，不能只填写 key/value",
  },
  kind: {
    type: "string",
    enum: ["profile", "preference", "project", "experience", "fact"],
  },
  key: {
    type: "string",
    maxLength: 200,
    description:
      "可选的稳定属性键。同一含义必须复用已有 key。优先使用 profile.displayName/profile.timezone/communication.language（字符串），communication.concise/communication.conclusionFirst（布尔值），technology.languages/technology.frameworks（字符串数组）；无法匹配时仅填写 text，不猜测属性键，服务端可能返回待确认候选。",
  },
  value: jsonValue,
  scope: {
    type: "string",
    enum: ["global", "project"],
    description: "长期用户偏好为 global；当前项目事实为 project；profile 属性只用 global",
  },
  expectedVersion: { type: "integer", minimum: 0 },
  validFrom: { type: "string", description: "可选的事实有效开始时间，ISO 日期或时间" },
  validUntil: { type: "string", description: "可选的事实有效结束时间，必须晚于开始时间" },
};

function schema(required: string[]): Record<string, unknown> {
  return {
    type: "object",
    properties: fields,
    required,
    additionalProperties: false,
    allOf: typedAttributes,
  };
}

export const memoryToolSchemas: Record<string, Record<string, unknown>> = {
  remember: schema(["text", "kind", "scope"]),
  memory_correct: schema(["id", "text", "kind", "expectedVersion"]),
  memory_propose: schema(["text", "kind"]),
};
