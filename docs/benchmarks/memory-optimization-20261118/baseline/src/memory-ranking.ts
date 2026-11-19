export const MEMORY_IDENTIFIER_BOOST = 0.035;
// Generic fragments express a question, not evidence that a memory can answer it.
const generic = new Set([
    "用户", "项目", "系统", "使用", "如何", "什么", "哪个", "哪些", "怎样",
    "这个", "那个", "现在", "当前", "需要", "已经", "进行", "通过", "负责",
    "避免", "有关", "信息", "功能", "可以", "是否", "应该", "能够", "我们",
]);
const englishQuestionWords = new Set([
    "what", "which", "where", "when", "how", "why", "the", "is", "are", "does",
    "can", "could", "would", "should", "please", "tell", "about", "with", "from",
    "this", "that", "our", "your", "and", "for", "file", "project", "system",
]);
export function memoryLexicalEvidence(query: string, body: string): {
    contentMatches: number;
    identifierCoverage: number;
} {
    const text = body.toLowerCase();
    const identifiers = [...new Set(query.toLowerCase().match(/[a-z0-9][a-z0-9_./-]*/g) ?? [])]
        .filter((part) => part.length > 1 && !englishQuestionWords.has(part));
    const identifierMatches = identifiers.filter((part) => {
        const literal = part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
        return new RegExp(`(?:^|[^a-z0-9_])${literal}(?=$|[^a-z0-9_])`, "i").test(text);
    }).length;
    const fragments = new Set<string>();
    for (const part of query.match(/[\p{Script=Han}]+/gu) ?? []) {
        for (let i = 0; i < part.length - 1; i++) {
            const fragment = part.slice(i, i + 2);
            if (!generic.has(fragment) && text.includes(fragment))
                fragments.add(fragment);
        }
    }
    return {
        contentMatches: identifierMatches + fragments.size,
        identifierCoverage: identifiers.length ? identifierMatches / identifiers.length : 0,
    };
}
