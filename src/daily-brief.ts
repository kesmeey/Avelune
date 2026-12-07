import { createHash, randomUUID } from "node:crypto";
import type { AppDatabase } from "./database.ts";
import type { MemoryService } from "./memory-service.ts";
import type { NotificationStore } from "./notifications.ts";
import type { ReplySource } from "./protocol.ts";

export interface NewsCandidate {
  title: string;
  summary: string;
  url: string;
  topic?: string;
  publishedAt?: string;
  sourceName?: string;
}

export interface BriefItem extends NewsCandidate {
  threadId: string;
  followUp: boolean;
  previousSummary?: string;
  score: number;
}

export interface BriefResult {
  briefId: string;
  date: string;
  items: BriefItem[];
  text: string;
  notificationId?: string;
}

export interface DailyBriefOptions {
  database: AppDatabase;
  memory: MemoryService;
  notifications?: NotificationStore;
  clock?: () => string;
}

function urlHash(url: string): string {
  return createHash("sha256").update(url.trim()).digest("hex");
}

function topicTokens(text: string): Set<string> {
  const tokens = text.toLowerCase().match(/[\p{L}\p{N}_-]+/gu) ?? [];
  const result = new Set<string>();
  for (const token of tokens) {
    result.add(token);
    if (/[\p{Script=Han}]/u.test(token)) {
      for (let i = 0; i < token.length - 1; i++) {
        result.add(token.slice(i, i + 2));
      }
    }
  }
  return result;
}

function tokenOverlap(a: string, b: string): number {
  const setA = topicTokens(a);
  const setB = topicTokens(b);
  if (!setA.size || !setB.size) return 0;
  let hits = 0;
  for (const token of setA) {
    if (setB.has(token)) hits += 1;
  }
  return hits / Math.min(setA.size, setB.size);
}

/**
 * Generates personalized daily briefs with cross-day event threading (thread_id)
 * and processes Telegram inline-keyboard feedback back into MemoryService.
 */
export class DailyBriefService {
  private readonly database: AppDatabase;
  private readonly memory: MemoryService;
  private readonly notifications?: NotificationStore;
  private readonly clock: () => string;

  constructor(options: DailyBriefOptions) {
    this.database = options.database;
    this.memory = options.memory;
    this.notifications = options.notifications;
    this.clock = options.clock ?? (() => new Date().toISOString());
    this.database.sql.exec(`
      CREATE TABLE IF NOT EXISTS brief_deliveries(
        url_hash TEXT PRIMARY KEY, owner TEXT NOT NULL, url TEXT NOT NULL,
        title TEXT NOT NULL, thread_id TEXT NOT NULL, topic TEXT NOT NULL, delivered_at TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS brief_batches(
        brief_id TEXT PRIMARY KEY, owner TEXT NOT NULL, date TEXT NOT NULL,
        items_json TEXT NOT NULL, created_at TEXT NOT NULL
      );
    `);
  }

  private readTopicSet(attribute: "news.liked_topics" | "news.disliked_topics"): {
    item?: any;
    topics: string[];
  } {
    const item = this.memory
      .list({ kind: "preference", projectPath: "" })
      .find((row) => row.attribute === attribute);
    const topics = Array.isArray(item?.value)
      ? item.value.filter((v: unknown): v is string => typeof v === "string" && !!v.trim())
      : [];
    return { item, topics };
  }

  private upsertTopicPreference(
    attribute: "news.liked_topics" | "news.disliked_topics",
    topicsToAdd: string[],
    sourceId: string,
  ): void {
    const uniqueNew = [...new Set(topicsToAdd.map((t) => t.trim()).filter(Boolean))];
    if (!uniqueNew.length) return;
    const { item, topics } = this.readTopicSet(attribute);
    const merged = [...new Set([...topics, ...uniqueNew])].slice(-30);
    const label = attribute === "news.liked_topics" ? "关注资讯话题" : "屏蔽资讯话题";
    this.memory.remember(
      {
        kind: "preference",
        key: attribute,
        value: merged,
        text: `${label}：${merged.join("、")}`,
        origin: "explicit",
        authority: "explicit",
        sourceType: "telegram_feedback",
        sourceId,
        ...(item ? { expectedVersion: Number(item.version) } : {}),
      },
      item?.id,
    );
  }

  generateAndQueueBrief(options: {
    candidates: NewsCandidate[];
    date?: string;
    source?: ReplySource;
    maxItems?: number;
    notificationId?: string;
  }): BriefResult {
    const now = this.clock();
    const date = options.date ?? now.slice(0, 10);
    const maxItems = Math.max(1, Math.min(20, options.maxItems ?? 10));
    const liked = new Set(this.readTopicSet("news.liked_topics").topics.map((t) => t.toLowerCase()));
    const disliked = new Set(this.readTopicSet("news.disliked_topics").topics.map((t) => t.toLowerCase()));

    const prefs = this.memory.list({ kind: "preference", projectPath: "" });
    const concise = prefs.find((p) => p.attribute === "communication.concise")?.value === true;
    const conclusionFirst = prefs.find((p) => p.attribute === "communication.conclusionFirst")?.value === true;

    const seenUrls = new Set<string>();
    const scored: BriefItem[] = [];

    for (const candidate of options.candidates) {
      if (!candidate.url?.trim() || !candidate.title?.trim()) continue;
      const hash = urlHash(candidate.url);
      if (seenUrls.has(hash)) continue;
      seenUrls.add(hash);

      const alreadySent = this.database.sql
        .prepare("SELECT 1 FROM brief_deliveries WHERE owner=? AND url_hash=?")
        .get(this.memory.owner, hash);
      if (alreadySent) continue;

      const topic = (candidate.topic ?? "综合").trim();
      const topicLower = topic.toLowerCase();
      let score = 1;
      if (liked.has(topicLower)) score += 3;
      if (disliked.has(topicLower)) score -= 5;

      const matched = this.memory.recallThread(`${candidate.title} ${candidate.summary}`, {
        windowDays: 14,
        limit: 3,
      });
      let threadId: string = randomUUID();
      let followUp = false;
      let previousSummary: string | undefined;

      if (matched.events.length > 0 && matched.threadId) {
        const latest = matched.events[matched.events.length - 1];
        const overlap = tokenOverlap(candidate.title, String(latest.body ?? ""));
        if (overlap >= 0.85) {
          // Near-identical title within window: treat as duplicate coverage.
          continue;
        }
        if (overlap >= 0.25) {
          threadId = matched.threadId;
          followUp = true;
          previousSummary = matched.rollingSummary;
          score += 2; // Prioritize continuing stories with context.
        }
      }

      scored.push({
        ...candidate,
        topic,
        threadId,
        followUp,
        ...(previousSummary ? { previousSummary } : {}),
        score,
      });
    }

    const selected = scored
      .sort((a, b) => b.score - a.score)
      .slice(0, maxItems);

    const briefId = randomUUID().slice(0, 12);
    this.database.transaction(() => {
      for (const item of selected) {
        this.database.sql
          .prepare(
            "INSERT OR IGNORE INTO brief_deliveries(url_hash,owner,url,title,thread_id,topic,delivered_at) VALUES(?,?,?,?,?,?,?)",
          )
          .run(
            urlHash(item.url),
            this.memory.owner,
            item.url,
            item.title,
            item.threadId,
            item.topic ?? "综合",
            now,
          );
        this.memory.remember({
          kind: "fact",
          text: `${item.title}：${item.summary}`,
          threadId: item.threadId,
          validFrom: item.publishedAt ?? now,
          origin: "explicit",
          sourceType: "daily_brief",
          sourceId: `brief:${briefId}:${urlHash(item.url).slice(0, 12)}`,
        });
      }
      this.database.sql
        .prepare("INSERT INTO brief_batches(brief_id,owner,date,items_json,created_at) VALUES(?,?,?,?,?)")
        .run(briefId, this.memory.owner, date, JSON.stringify(selected), now);
    });

    const header = conclusionFirst
      ? `📰 ${date} 今日早报（共 ${selected.length} 条，含 ${selected.filter((i) => i.followUp).length} 条跨天追踪）`
      : `📰 ${date} 个人早报`;
    const lines = selected.map((item, idx) => {
      const tag = item.followUp ? `【后续追踪·${item.topic}】` : `【${item.topic}】`;
      const summary = concise ? item.summary.slice(0, 80) : item.summary;
      const contextLine = item.followUp && item.previousSummary
        ? `\n   前情：${item.previousSummary}`
        : "";
      return `${idx + 1}. ${tag}${item.title}\n   ${summary}${contextLine}\n   链接：${item.url}`;
    });
    const text = selected.length
      ? `${header}\n\n${lines.join("\n\n")}`
      : `${header}\n\n今日暂无符合偏好的新资讯。`;

    let notificationId: string | undefined;
    if (options.source && this.notifications) {
      notificationId = options.notificationId ?? `brief:${date}:${briefId}`;
      this.notifications.put({
        id: notificationId,
        source: options.source,
        kind: "job",
        text,
        meta: {
          briefId,
          replyMarkup: {
            inline_keyboard: [
              [
                { text: "👍 有用", callback_data: `brief:like:${briefId}` },
                { text: "👎 不感兴趣", callback_data: `brief:dislike:${briefId}` },
              ],
            ],
          },
        },
      });
    }

    return { briefId, date, items: selected, text, notificationId };
  }

  handleFeedback(data: string): string {
    const match = /^brief:(like|dislike):([a-zA-Z0-9_-]{4,64})$/.exec(data.trim());
    if (!match) return "无法识别的早报反馈指令";
    const action = match[1];
    const briefId = match[2];
    const row = this.database.sql
      .prepare("SELECT items_json FROM brief_batches WHERE brief_id=? AND owner=?")
      .get(briefId, this.memory.owner) as { items_json: string } | undefined;
    if (!row) return "找不到对应的早报记录";
    const items = JSON.parse(row.items_json) as BriefItem[];
    const topics = items.map((i) => i.topic ?? "综合").filter(Boolean);
    const targetAttr = action === "like" ? "news.liked_topics" : "news.disliked_topics";
    this.upsertTopicPreference(targetAttr, topics, `brief-feedback:${briefId}:${action}`);
    return action === "like"
      ? `已记录 👍 偏好（${[...new Set(topics)].join("、")}），后续将优先推送`
      : `已记录 👎 反馈（${[...new Set(topics)].join("、")}），后续将减少同类推送`;
  }
}
