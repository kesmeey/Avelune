export interface PreferenceCandidateItem {
  id: string;
  version: number;
  body: string;
  attribute?: string;
  authority?: string;
}

export interface SemanticConflictMatch {
  itemId: string;
  version: number;
  body: string;
  authority?: string;
  reason: string;
}

export type SemanticConflictJudge = (
  candidateText: string,
  existingItems: PreferenceCandidateItem[],
) => Promise<
  Array<{
    itemId: string;
    relation: "contradiction" | "entailment" | "neutral";
    reason?: string;
  }>
>;

const POSITIVE_MARKERS =
  /(?:多写|多加|详细|展开|保留|开启|启用|自动|喜欢|偏好|优先|始终|总是|加上|使用|always|prefer|enable|detailed|verbose)/iu;
const NEGATIVE_MARKERS =
  /(?:少写|少加|不要|别写|别用|别加|无需|不用|禁止|禁用|关闭|去掉|移除|删除|讨厌|不喜欢|避免|手动|简短|极简|never|avoid|disable|remove|without|no\s+)/iu;

const STRIP_WORDS =
  /(?:多写|多加|少写|少加|不要|别写|别用|别加|无需|不用|禁止|禁用|关闭|开启|启用|保留|去掉|移除|删除|详细|展开|简短|极简|喜欢|讨厌|不喜欢|偏好|优先|始终|总是|自动|手动|避免|请|以后|尽量|保持|一直|回答|代码|里|中|的|了|吗|呢|always|prefer|enable|disable|never|avoid|without|please)/giu;

function topicUnits(text: string): Set<string> {
  const cleaned = text.normalize("NFKC").toLowerCase().replace(STRIP_WORDS, " ");
  const tokens = cleaned.match(/[\p{L}\p{N}_-]+/gu) ?? [];
  const units = new Set<string>();
  for (const token of tokens) {
    if (token.length >= 2) units.add(token);
    if (/[\p{Script=Han}]/u.test(token)) {
      for (let i = 0; i < token.length - 1; i++) {
        units.add(token.slice(i, i + 2));
      }
    }
  }
  return units;
}

function polarity(text: string): 1 | -1 | 0 {
  const neg = NEGATIVE_MARKERS.test(text);
  const pos = POSITIVE_MARKERS.test(text);
  if (neg && !pos) return -1;
  if (pos && !neg) return 1;
  return 0;
}

/**
 * Deterministic polarity + topic-overlap detector for free-text preferences without a standard schema key.
 */
export function detectFreeTextPolarityConflict(
  candidateText: string,
  existingItems: PreferenceCandidateItem[],
): SemanticConflictMatch[] {
  const candidatePolarity = polarity(candidateText);
  if (candidatePolarity === 0) return [];
  const candidateTopics = topicUnits(candidateText);
  if (!candidateTopics.size) return [];

  const conflicts: SemanticConflictMatch[] = [];
  for (const item of existingItems) {
    if (item.attribute) continue; // Structured keys are already handled by key matching.
    const itemPolarity = polarity(item.body);
    if (itemPolarity === 0 || itemPolarity === candidatePolarity) continue;
    const itemTopics = topicUnits(item.body);
    let overlap = 0;
    for (const unit of candidateTopics) {
      if (itemTopics.has(unit)) overlap += 1;
    }
    if (overlap > 0) {
      conflicts.push({
        itemId: item.id,
        version: item.version,
        body: item.body,
        authority: item.authority,
        reason: `自由文本偏好极性冲突：新内容与已有偏好「${item.body}」语义对立`,
      });
    }
  }
  return conflicts;
}
