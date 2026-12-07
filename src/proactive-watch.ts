import { randomUUID } from "node:crypto";
import type { AppDatabase } from "./database.ts";
import type { NewsCandidate } from "./daily-brief.ts";
import type { NotificationStore } from "./notifications.ts";
import type { ReplySource } from "./protocol.ts";

export interface WatchRecord {
  id: string;
  owner: string;
  entity: string;
  aliases: string[];
  triggerCondition: string;
  context: string;
  sourceId: string;
  status: "watching" | "triggered" | "dismissed";
  triggeredAt?: string;
  triggeredUrl?: string;
  createdAt: string;
}

export type WatchTriggerJudge = (
  watch: WatchRecord,
  candidate: NewsCandidate,
) => Promise<boolean>;

export interface ProactiveWatchOptions {
  database: AppDatabase;
  owner: string;
  notifications?: NotificationStore;
  clock?: () => string;
}

const NOISE_WORDS = /(?:预告片|花絮|剧照|片场|传闻|爆料|概念图|海报|路透|trailer|rumor|leak)/iu;
const NEGATED_RELEASE = /(?:尚未|未曾|暂未|还未|还没|推迟|延期|延迟|取消)(?:正式|全国|今日)?(?:上映|公映|开播|发布|发售)/iu;
const ACTION_TRIGGERS: Record<string, RegExp> = {
  上映: /(?:今日上映|正式上映|公映|全国上映|影院上线|开画|now in theaters|released today)/iu,
  开播: /(?:今日开播|正式开播|上线播出|首播|aired today)/iu,
  发布: /(?:正式发布|今日发布|重磅发布|上线|开源|launched|released)/iu,
  发售: /(?:今日发售|正式发售|开售|开抢|on sale)/iu,
};

function defaultMatchCondition(watch: WatchRecord, candidate: NewsCandidate): boolean {
  const haystack = `${candidate.title} ${candidate.summary}`.toLowerCase();
  const names = [watch.entity, ...watch.aliases]
    .map((n) => n.trim().toLowerCase())
    .filter(Boolean);
  if (!names.some((name) => haystack.includes(name))) return false;
  if (NEGATED_RELEASE.test(haystack)) return false;
  if (NOISE_WORDS.test(haystack) && !/(?:正式上映|今日上映|正式发布|今日开播|今日发售)/iu.test(haystack)) {
    return false;
  }
  const cond = watch.triggerCondition.trim();
  const mappedRegex = Object.entries(ACTION_TRIGGERS).find(([key]) => cond.includes(key))?.[1];
  if (mappedRegex) return mappedRegex.test(haystack);
  return haystack.includes(cond.toLowerCase());
}

/**
 * Proactive event-driven watchlist: captures future user intents (e.g. "I want to watch Avengers 5")
 * and triggers an Outbox notification once external signals match the trigger condition.
 */
export class ProactiveWatchService {
  private readonly database: AppDatabase;
  private readonly owner: string;
  private readonly notifications?: NotificationStore;
  private readonly clock: () => string;
  private judge?: WatchTriggerJudge;

  constructor(options: ProactiveWatchOptions) {
    this.database = options.database;
    this.owner = options.owner;
    this.notifications = options.notifications;
    this.clock = options.clock ?? (() => new Date().toISOString());
    this.database.sql.exec(`
      CREATE TABLE IF NOT EXISTS memory_watches(
        id TEXT PRIMARY KEY, owner TEXT NOT NULL, entity TEXT NOT NULL,
        aliases_json TEXT NOT NULL DEFAULT '[]', trigger_condition TEXT NOT NULL,
        context TEXT NOT NULL, source_id TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'watching', triggered_at TEXT, triggered_url TEXT,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS memory_watches_active ON memory_watches(owner, status);
    `);
  }

  setTriggerJudge(judge: WatchTriggerJudge): void {
    this.judge = judge;
  }

  private mapRow(row: any): WatchRecord {
    return {
      id: String(row.id),
      owner: String(row.owner),
      entity: String(row.entity),
      aliases: JSON.parse(String(row.aliases_json ?? "[]")),
      triggerCondition: String(row.trigger_condition),
      context: String(row.context),
      sourceId: String(row.source_id ?? ""),
      status: row.status as WatchRecord["status"],
      ...(row.triggered_at ? { triggeredAt: String(row.triggered_at) } : {}),
      ...(row.triggered_url ? { triggeredUrl: String(row.triggered_url) } : {}),
      createdAt: String(row.created_at),
    };
  }

  addWatch(input: {
    entity: string;
    aliases?: string[];
    triggerCondition: string;
    context: string;
    sourceId?: string;
    createdAt?: string;
  }): WatchRecord {
    const entity = input.entity.trim();
    const triggerCondition = input.triggerCondition.trim();
    if (!entity || !triggerCondition) throw new Error("关注实体与触发条件不能为空");
    const existing = this.database.sql
      .prepare("SELECT * FROM memory_watches WHERE owner=? AND entity=? AND trigger_condition=? AND status='watching'")
      .get(this.owner, entity, triggerCondition);
    if (existing) return this.mapRow(existing);

    const id = randomUUID().slice(0, 12);
    const createdAt = input.createdAt ?? this.clock();
    const aliases = [...new Set((input.aliases ?? []).map((a) => a.trim()).filter(Boolean))];
    this.database.sql
      .prepare(
        "INSERT INTO memory_watches(id,owner,entity,aliases_json,trigger_condition,context,source_id,status,created_at) VALUES(?,?,?,?,?,?,?,'watching',?)",
      )
      .run(id, this.owner, entity, JSON.stringify(aliases), triggerCondition, input.context.trim(), input.sourceId ?? "", createdAt);
    return this.getWatch(id)!;
  }

  getWatch(id: string): WatchRecord | undefined {
    const row = this.database.sql
      .prepare("SELECT * FROM memory_watches WHERE owner=? AND id=?")
      .get(this.owner, id);
    return row ? this.mapRow(row) : undefined;
  }

  listWatches(status: WatchRecord["status"] = "watching"): WatchRecord[] {
    return this.database.sql
      .prepare("SELECT * FROM memory_watches WHERE owner=? AND status=? ORDER BY created_at DESC")
      .all(this.owner, status)
      .map((row) => this.mapRow(row));
  }

  async checkAndNotify(
    candidates: NewsCandidate[],
    options: { source?: ReplySource } = {},
  ): Promise<Array<{ watch: WatchRecord; candidate: NewsCandidate; notificationId?: string }>> {
    const active = this.listWatches("watching");
    if (!active.length || !candidates.length) return [];

    const triggeredResults: Array<{ watch: WatchRecord; candidate: NewsCandidate; notificationId?: string }> = [];
    for (const watch of active) {
      for (const candidate of candidates) {
        if (!defaultMatchCondition(watch, candidate)) continue;
        if (this.judge && !(await this.judge(watch, candidate))) continue;

        const now = this.clock();
        const updated = this.database.transaction(() => {
          const res = this.database.sql
            .prepare("UPDATE memory_watches SET status='triggered', triggered_at=?, triggered_url=? WHERE id=? AND owner=? AND status='watching'")
            .run(now, candidate.url, watch.id, this.owner);
          return Number(res.changes) > 0;
        });
        if (!updated) break;

        const latestWatch = this.getWatch(watch.id)!;
        let notificationId: string | undefined;
        if (options.source && this.notifications) {
          notificationId = `watch:${watch.id}`;
          const dateLabel = watch.createdAt.slice(0, 10);
          const text = [
            `🎬 主动提醒：你 ${dateLabel} 提到的「${watch.entity}」${watch.triggerCondition}了！`,
            `当时背景：${watch.context}`,
            `最新动态：${candidate.title}`,
            `链接：${candidate.url}`,
          ].join("\n");
          this.notifications.put({
            id: notificationId,
            source: options.source,
            kind: "attention",
            text,
            meta: {
              watchId: watch.id,
              replyMarkup: {
                inline_keyboard: [
                  [{ text: "✅ 知道了", callback_data: `watch:ack:${watch.id}` }],
                ],
              },
            },
          });
        }
        triggeredResults.push({ watch: latestWatch, candidate, notificationId });
        break;
      }
    }
    return triggeredResults;
  }

  dismissWatch(id: string): WatchRecord | undefined {
    const existing = this.getWatch(id);
    if (!existing) return undefined;
    if (existing.status === "watching") {
      this.database.sql
        .prepare("UPDATE memory_watches SET status='dismissed' WHERE id=? AND owner=?")
        .run(id, this.owner);
    }
    return this.getWatch(id);
  }

  handleWatchCallback(data: string): string {
    const match = /^watch:(ack|dismiss):([a-zA-Z0-9_-]{4,64})$/.exec(data.trim());
    if (!match) return "无法识别的提醒操作";
    const [, action, id] = match;
    const existing = this.getWatch(id);
    if (!existing) return "找不到对应的关注提醒";
    if (action === "dismiss" && existing.status === "watching") {
      this.database.sql
        .prepare("UPDATE memory_watches SET status='dismissed' WHERE id=? AND owner=?")
        .run(id, this.owner);
      return `已取消对「${existing.entity}」的关注提醒`;
    }
    return `已确认「${existing.entity}」的提醒`;
  }
}
