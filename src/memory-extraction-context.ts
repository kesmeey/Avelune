import { memoryLexicalEvidence } from "./memory-ranking.ts";

export const EXTRACTION_BASELINE_CHARS = 6000;
export const EXTRACTION_BATCH_JOBS = 4;
export const EXTRACTION_BATCH_SOURCES = 8;
export const EXTRACTION_BATCH_SOURCE_CHARS = 12000;

export interface ExtractionBaselineItem {
  id: string;
  version: number;
  kind: string;
  key: string;
  scope: string;
  body: string;
}

/** A bounded comparison aid, not an authoritative snapshot or a new evidence source. */
export function prepareExtractionBaseline(
  items: ExtractionBaselineItem[],
  sources: { text: string }[],
  budgetChars = EXTRACTION_BASELINE_CHARS,
): { baseline: ExtractionBaselineItem[]; baselineInfo: Record<string, unknown> } {
  if (!Number.isSafeInteger(budgetChars) || budgetChars < 256)
    throw new Error("记忆提取对照预算无效");
  const query = sources.map((source) => source.text).join("\n");
  let baseline: ExtractionBaselineItem[] = [];
  if (JSON.stringify(items).length <= budgetChars) baseline = items;
  else {
    const ranked = items.map((item, order) => {
      const evidence = memoryLexicalEvidence(query, item.body + " " + item.key);
      const exactKey = item.key && query.toLowerCase().includes(item.key.toLowerCase());
      const structured = ["profile", "preference"].includes(item.kind) && !!item.key;
      return { item, order, score: (exactKey ? 1000 : 0) + evidence.contentMatches * 10
        + evidence.identifierCoverage * 20 + (structured ? 1 : 0) };
    }).filter((entry) => entry.score > 0).sort((a, b) => b.score - a.score || a.order - b.order);
    for (const { item } of ranked) {
      // Large existing notes need only a labelled excerpt for duplicate/conflict comparison.
      const excerpt = item.body.length > 800
        ? { ...item, body: Array.from(item.body).slice(0, 760).join("") + " …[excerpt]" }
        : item;
      if (JSON.stringify([...baseline, excerpt]).length <= budgetChars) baseline.push(excerpt);
    }
  }
  const chars = JSON.stringify(baseline).length;
  return { baseline, baselineInfo: {
    mode: "comparison_only", totalItems: items.length, providedItems: baseline.length,
    omittedItems: items.length - baseline.length, budgetChars, chars,
    complete: baseline.length === items.length && baseline.every((item, index) => item.body === items[index]?.body),
  } };
}
