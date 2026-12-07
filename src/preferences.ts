export const preferenceSchema: Record<
  string,
  {
    type: "string" | "boolean" | "set";
    scope: "global" | "either";
    description: string;
  }
> = Object.assign(Object.create(null), {
  "profile.displayName": {
    type: "string",
    scope: "global",
    description: "称呼",
  },
  "profile.timezone": {
    type: "string",
    scope: "global",
    description: "IANA 时区",
  },
  "communication.language": {
    type: "string",
    scope: "either",
    description: "回答语言",
  },
  "communication.concise": {
    type: "boolean",
    scope: "either",
    description: "偏好简洁回答",
  },
  "communication.conclusionFirst": {
    type: "boolean",
    scope: "either",
    description: "先给结论",
  },
  "technology.languages": {
    type: "set",
    scope: "either",
    description: "常用编程语言集合",
  },
  "technology.frameworks": {
    type: "set",
    scope: "either",
    description: "常用框架集合",
  },
});
export function validatePreference(
  key: string | undefined,
  value: unknown,
  scope: string,
): void {
  const rule = key ? preferenceSchema[key] : undefined;
  if (!rule || value === undefined) return;
  if (rule.scope === "global" && scope)
    throw new Error("该档案属性使用用户全局范围");
  if (
    rule.type === "set"
      ? !Array.isArray(value) ||
        value.some((x) => typeof x !== "string" || !x.trim())
      : typeof value !== rule.type
  )
    throw new Error("偏好属性值类型无效");
  if (key === "profile.timezone")
    try {
      new Intl.DateTimeFormat("en", { timeZone: String(value) }).format();
    } catch {
      throw new Error("时区无效");
    }
}
export function updateSet(
  old: unknown,
  op: "replace" | "add" | "remove",
  values: string[],
): string[] {
  if (
    !Array.isArray(values) ||
    values.some((x) => typeof x !== "string" || !x.trim())
  )
    throw new Error("集合成员无效");
  const current = Array.isArray(old)
    ? old.filter((x) => typeof x === "string")
    : [];
  if (op === "replace") return [...new Set(values.map((x) => x.trim()))];
  if (op === "add")
    return [...new Set([...current, ...values.map((x) => x.trim())])];
  if (op === "remove") return current.filter((x) => !values.includes(x));
  throw new Error("集合更新操作无效");
}
