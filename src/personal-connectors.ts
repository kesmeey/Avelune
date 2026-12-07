import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import type { ConnectorCapability } from "./connector-service.ts";
import type { NewsCandidate } from "./daily-brief.ts";
import { canonicalPath } from "./policy.ts";
import { publicWebUrl, readPublicWeb } from "./public-web.ts";

export interface RssFeedSource {
  url: string;
  topic?: string;
  sourceName?: string;
}

export interface NoteSnippet {
  file: string;
  heading: string;
  excerpt: string;
  score: number;
}

function decodeXmlEntities(text: string): string {
  return text
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'");
}

function stripTags(text: string): string {
  return decodeXmlEntities(text)
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function extractTag(block: string, tag: string): string {
  const match = new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, "i").exec(block);
  return match ? stripTags(match[1]) : "";
}

function extractAtomLink(block: string): string {
  const hrefMatch = /<link\b[^>]*\bhref=["']([^"']+)["'][^>]*\/?>/i.exec(block);
  if (hrefMatch?.[1]) return decodeXmlEntities(hrefMatch[1]).trim();
  return extractTag(block, "link");
}

/** Parse RSS 2.0 (<item>) and Atom (<entry>) XML into bounded NewsCandidate items. */
export function parseFeedXml(
  xml: string,
  defaults: { topic?: string; sourceName?: string; maxPerFeed?: number } = {},
): NewsCandidate[] {
  const maxPerFeed = Math.max(1, Math.min(50, defaults.maxPerFeed ?? 15));
  const results: NewsCandidate[] = [];
  const itemMatches = xml.match(/<item\b[\s\S]*?<\/item>/gi) ?? [];
  const entryMatches = itemMatches.length ? [] : (xml.match(/<entry\b[\s\S]*?<\/entry>/gi) ?? []);

  for (const block of [...itemMatches, ...entryMatches]) {
    if (results.length >= maxPerFeed) break;
    const title = extractTag(block, "title");
    const url = itemMatches.length ? extractTag(block, "link") : extractAtomLink(block);
    const summaryRaw =
      extractTag(block, "description") ||
      extractTag(block, "summary") ||
      extractTag(block, "content");
    const summary = summaryRaw.slice(0, 300) || title;
    const publishedRaw =
      extractTag(block, "pubDate") ||
      extractTag(block, "published") ||
      extractTag(block, "updated");
    const parsedDate = publishedRaw ? Date.parse(publishedRaw) : NaN;
    const publishedAt = Number.isFinite(parsedDate) ? new Date(parsedDate).toISOString() : undefined;
    const category = extractTag(block, "category");
    if (!title || !url || !/^https?:\/\//i.test(url)) continue;
    results.push({
      title: title.slice(0, 200),
      summary,
      url,
      topic: defaults.topic ?? (category || "综合"),
      ...(publishedAt ? { publishedAt } : {}),
      ...(defaults.sourceName ? { sourceName: defaults.sourceName } : {}),
    });
  }
  return results;
}

export async function fetchRssFeeds(
  feeds: RssFeedSource[],
  options: {
    readFeed?: (url: string, signal?: AbortSignal) => Promise<string>;
    maxPerFeed?: number;
    signal?: AbortSignal;
  } = {},
): Promise<NewsCandidate[]> {
  const reader = options.readFeed ?? (async (url: string, signal?: AbortSignal) => {
    const safeUrl = publicWebUrl(url);
    const page = await readPublicWeb(safeUrl.toString(), { maxBytes: 512 * 1024, timeoutMs: 8000, signal });
    return page.body;
  });

  const collected: NewsCandidate[] = [];
  for (const feed of feeds) {
    if (!feed?.url?.trim()) continue;
    try {
      const safeUrl = publicWebUrl(feed.url).toString();
      const xml = await reader(safeUrl, options.signal);
      collected.push(
        ...parseFeedXml(xml, {
          topic: feed.topic,
          sourceName: feed.sourceName,
          maxPerFeed: options.maxPerFeed,
        }),
      );
    } catch {
      // One unreachable feed should not break the whole daily brief.
    }
  }
  return collected;
}

/** Read-only local Markdown notes connector for personal knowledge search. */
export class MarkdownNotesConnector {
  private readonly roots: string[];
  private readonly maxFiles: number;
  private readonly maxBytesPerFile: number;

  constructor(roots: string[], options: { maxFiles?: number; maxBytesPerFile?: number } = {}) {
    this.roots = roots
      .map((r) => r.trim())
      .filter(Boolean)
      .map((r) => canonicalPath(r));
    this.maxFiles = options.maxFiles ?? 200;
    this.maxBytesPerFile = options.maxBytesPerFile ?? 128 * 1024;
  }

  private collectFiles(): string[] {
    const files: string[] = [];
    const walk = (dir: string, depth: number) => {
      if (depth > 4 || files.length >= this.maxFiles || !existsSync(dir)) return;
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (files.length >= this.maxFiles) break;
        if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full, depth + 1);
        else if (entry.isFile() && /\.(md|markdown|txt)$/i.test(entry.name)) {
          try {
            if (statSync(full).size <= this.maxBytesPerFile) files.push(full);
          } catch {
            // Skip unreadable files.
          }
        }
      }
    };
    for (const root of this.roots) walk(root, 0);
    return files;
  }

  search(query: string, limit = 5): NoteSnippet[] {
    const trimmed = query.trim().toLowerCase();
    if (!trimmed || !this.roots.length) return [];
    const terms = [...new Set(trimmed.match(/[\p{L}\p{N}_-]+/gu) ?? [])];
    if (!terms.length) return [];

    const matches: NoteSnippet[] = [];
    for (const file of this.collectFiles()) {
      let content = "";
      try {
        content = readFileSync(file, "utf8");
      } catch {
        continue;
      }
      const sections = content.split(/(?=^#{1,3}\s+)/m);
      for (const section of sections) {
        const clean = section.trim();
        if (!clean) continue;
        const lower = clean.toLowerCase();
        let score = 0;
        for (const term of terms) {
          if (lower.includes(term)) score += 3;
          if (/[\p{Script=Han}]/u.test(term)) {
            for (let i = 0; i < term.length - 1; i++) {
              if (lower.includes(term.slice(i, i + 2))) score += 0.5;
            }
          }
        }
        if (score > 0) {
          const firstLine = clean.split(/\r?\n/, 1)[0].replace(/^#+\s*/, "").trim();
          matches.push({
            file: path.basename(file),
            heading: firstLine || path.basename(file),
            excerpt: clean.slice(0, 260).replace(/\s+/g, " "),
            score,
          });
        }
      }
    }
    return matches.sort((a, b) => b.score - a.score).slice(0, Math.max(1, Math.min(20, limit)));
  }

  asCapability(): ConnectorCapability {
    return {
      id: "markdown-notes",
      operations: {
        search: { action: "read_file", targets: ["notes"], write: false },
      },
      invoke: async (operation, target, input) => {
        if (operation !== "search" || target !== "notes")
          throw new Error("不支持的笔记连接器操作");
        const q = typeof (input as any)?.query === "string" ? (input as any).query : "";
        const limit = typeof (input as any)?.limit === "number" ? (input as any).limit : 5;
        return this.search(q, limit);
      },
    };
  }
}
