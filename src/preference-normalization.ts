import { preferenceSchema } from "./preferences.ts";
import type { MemoryWrite } from "./memory-service.ts";

const keyAliases: Record<string, string> = Object.assign(Object.create(null), {
  "response.language": "communication.language",
  "reply.language": "communication.language",
  "回答语言": "communication.language",
  "回复语言": "communication.language",
  "回答简洁": "communication.concise",
  "先给结论": "communication.conclusionFirst",
});
const languageNames: Record<string, string> = Object.assign(Object.create(null), {
  中文: "中文", 汉语: "中文", 普通话: "中文", chinese: "中文", zh: "中文", "zh-cn": "简体中文",
  简体中文: "简体中文", 简体: "简体中文", "simplified chinese": "简体中文", "zh-hans": "简体中文",
  繁体中文: "繁体中文", 繁体: "繁体中文", "traditional chinese": "繁体中文", "zh-hant": "繁体中文", "zh-tw": "繁体中文",
  日语: "日语", 日文: "日语", 日本語: "日语", japanese: "日语", ja: "日语", "ja-jp": "日语",
  英语: "英语", 英文: "英语", english: "英语", en: "英语", "en-us": "英语", "en-gb": "英语",
  韩语: "韩语", 韩文: "韩语", korean: "韩语", ko: "韩语",
  法语: "法语", 法文: "法语", french: "法语", fr: "法语",
  德语: "德语", 德文: "德语", german: "德语", de: "德语",
  西班牙语: "西班牙语", spanish: "西班牙语", es: "西班牙语",
});
export function canonicalLanguage(value: string): string {
  return languageNames[value.normalize("NFKC").trim().toLowerCase()] ?? value.trim();
}

/** Deliberately bounded grammar. Quotes, conditions and compound preferences need review. */
export function parsePreferenceText(text: string): { key: string; value: unknown } | undefined {
  if (text.length > 300 || /[“”「」『』"`?？\n]|(?:如果|假如|例如|比如|这次|本次|今天|暂时|仅在|只在|when |if )/iu.test(text)) return;
  const sentence = text.normalize("NFKC").trim().replace(/[。.!！]+$/u, "")
    .replace(/^(?:(?:记住|请记住|用户要求|用户希望|用户偏好)[,:，：]?\s*)/u, "")
    .replace(/^(?:(?:以后|今后|从现在开始|默认|始终|一律|请)\s*)+/u, "");
  const compact = sentence.replace(/\s+/gu, "");
  const language = /^(?:用|使用|改用|改成|改为|优先使用)?(.+?)(?:来|进行)?(?:回答|回复|答复|交流|沟通)(?:我)?$/u.exec(compact)
    ?? /^(?:回答|回复|答复)(?:语言)?(?:默认)?(?:使用|用|改为|改成|设为|为|是|:)(.+)$/u.exec(compact);
  if (language && languageNames[language[1].toLowerCase()])
    return { key: "communication.language", value: canonicalLanguage(language[1]) };
  const english = /^(?:please\s+)?(?:(?:always|by default|from now on)\s+)?(?:answer|reply|respond|communicate)(?:\s+to me)?\s+in\s+(.+?)(?:\s+from now on|\s+by default)?$/iu.exec(sentence);
  if (english && languageNames[english[1].toLowerCase()])
    return { key: "communication.language", value: canonicalLanguage(english[1]) };
  if (/^(?:回答|回复|答复|解释)?(?:尽量|保持|要)?(?:简洁|简短|精简)(?:一点|一些|些)?(?:回答|回复|答复|解释)?$/u.test(compact))
    return { key: "communication.concise", value: true };
  if (/^(?:回答|回复|答复|解释)?(?:(?:尽量|保持|要)?(?:详细|详尽|展开)(?:一点|一些|些)?(?:回答|回复|答复|解释)?|(?:不要|不必|不用)(?:太|过于)?(?:简洁|简短|精简))$/u.test(compact))
    return { key: "communication.concise", value: false };
  if (/^(?:回答|回复|答复)?先(?:给|说|讲)?(?:出)?结论(?:[,，]?再(?:给|说|讲)?(?:原因|解释|过程|细节))?$/u.test(compact))
    return { key: "communication.conclusionFirst", value: true };
  if (/^(?:(?:回答|回复|答复)?(?:不要|不必|不用)先(?:给|说|讲)?结论|先(?:讲|说|解释)?(?:过程|原因|细节)[,，]?再(?:给|说|讲)?结论)$/u.test(compact))
    return { key: "communication.conclusionFirst", value: false };
  const timezone = /^(?:我的)?时区(?:是|为|设为|:)([A-Za-z_]+\/[A-Za-z_]+(?:\/[A-Za-z_]+)?)$/u.exec(compact);
  if (timezone) return { key: "profile.timezone", value: timezone[1] };
  const name = /^(?:叫我|称呼我为|我的称呼是)([^,，;；:：。.!！]{1,40})$/u.exec(compact);
  if (name) return { key: "profile.displayName", value: name[1] };
}

export function normalizePreference(input: MemoryWrite): MemoryWrite {
  if (!["profile", "preference"].includes(input.kind) || typeof input.text !== "string") return input;
  const key = input.key?.trim();
  const canonicalKey = keyAliases[key ?? ""] ?? key;
  const parsed = parsePreferenceText(input.text);
  const attribute = canonicalKey || parsed?.key;
  if (parsed && canonicalKey && preferenceSchema[canonicalKey] && canonicalKey !== parsed.key)
    throw new Error("偏好正文与所选属性不一致，请统一后保存");
  let value = input.value;
  if (attribute === "communication.language" && typeof value === "string") value = canonicalLanguage(value);
  if (parsed && attribute === parsed.key) {
    if (value === undefined) value = parsed.value;
    else if (JSON.stringify(value) !== JSON.stringify(parsed.value))
      throw new Error("偏好正文与结构化值不一致，请统一后保存");
  }
  return {
    ...input,
    ...(attribute !== undefined ? { key: attribute } : {}),
    ...(value !== undefined ? { value } : {}),
    kind: attribute && preferenceSchema[attribute]
      ? attribute.startsWith("profile.") ? "profile" : "preference"
      : input.kind,
  };
}

/** Normalize old keyless records for matching without rewriting their history. */
export function preferenceRecord(item: any): any {
  if (!["profile", "preference"].includes(item.kind)) return item;
  try {
    const normalized = normalizePreference({ kind: item.kind, text: item.body, key: item.attribute, value: item.value });
    return { ...item, kind: normalized.kind, attribute: normalized.key ?? "", value: normalized.value };
  } catch {
    return item;
  }
}
