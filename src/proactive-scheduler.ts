import type { DailyBriefService, NewsCandidate, BriefResult } from "./daily-brief.ts";
import type { AppDatabase } from "./database.ts";
import { fetchRssFeeds, type RssFeedSource } from "./personal-connectors.ts";
import type { ProactiveWatchService, WatchRecord } from "./proactive-watch.ts";
import type { ReplySource } from "./protocol.ts";

export interface ProactiveSettings {
  proactiveEnabled: boolean;
  briefTime: string; // HH:MM local time, e.g. "08:30"
  watchIntervalMinutes: number;
  rssFeeds: RssFeedSource[];
}

export interface ProactiveSchedulerOptions {
  database: AppDatabase;
  dailyBrief: DailyBriefService;
  proactiveWatch: ProactiveWatchService;
  getSettings: () => ProactiveSettings;
  getReplySource: () => ReplySource;
  fetchFeeds?: (feeds: RssFeedSource[]) => Promise<NewsCandidate[]>;
  now?: () => Date;
  tickMs?: number;
  onLog?: (message: string) => void;
}

const LAST_BRIEF_DATE_KEY = "proactive:lastBriefDate";
const LAST_SCAN_AT_KEY = "proactive:lastWatchScanAt";

function localDateKey(d: Date): string {
  return [
    d.getFullYear(),
    String(d.getMonth() + 1).padStart(2, "0"),
    String(d.getDate()).padStart(2, "0"),
  ].join("-");
}

function localTimeHHMM(d: Date): string {
  return [
    String(d.getHours()).padStart(2, "0"),
    String(d.getMinutes()).padStart(2, "0"),
  ].join(":");
}

/**
 * Lightweight background scheduler for proactive Watchlist scanning and Daily Brief delivery.
 */
export class ProactiveScheduler {
  private readonly database: AppDatabase;
  private readonly dailyBrief: DailyBriefService;
  private readonly proactiveWatch: ProactiveWatchService;
  private readonly getSettings: () => ProactiveSettings;
  private readonly getReplySource: () => ReplySource;
  private readonly fetchFeeds: (feeds: RssFeedSource[]) => Promise<NewsCandidate[]>;
  private readonly now: () => Date;
  private readonly tickMs: number;
  private readonly onLog?: (message: string) => void;
  private timer?: ReturnType<typeof setInterval>;
  private running = false;

  constructor(options: ProactiveSchedulerOptions) {
    this.database = options.database;
    this.dailyBrief = options.dailyBrief;
    this.proactiveWatch = options.proactiveWatch;
    this.getSettings = options.getSettings;
    this.getReplySource = options.getReplySource;
    this.fetchFeeds = options.fetchFeeds ?? ((feeds) => fetchRssFeeds(feeds));
    this.now = options.now ?? (() => new Date());
    this.tickMs = Math.max(10_000, options.tickMs ?? 60_000);
    this.onLog = options.onLog;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => {
      void this.tick().catch((err) => {
        this.onLog?.(`[proactive] tick error: ${err instanceof Error ? err.message : String(err)}`);
      });
    }, this.tickMs);
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
  }

  async tick(): Promise<{ scanned: boolean; briefed: boolean; triggered: number }> {
    if (this.running) return { scanned: false, briefed: false, triggered: 0 };
    const settings = this.getSettings();
    if (!settings.proactiveEnabled || !settings.rssFeeds.length) {
      return { scanned: false, briefed: false, triggered: 0 };
    }
    this.running = true;
    try {
      const current = this.now();
      const dateStr = localDateKey(current);
      const timeStr = localTimeHHMM(current);
      const lastScanAt = this.database.setting<number>(LAST_SCAN_AT_KEY) ?? 0;
      const intervalMs = Math.max(5, settings.watchIntervalMinutes || 30) * 60_000;
      const shouldScan = current.getTime() - lastScanAt >= intervalMs;
      const lastBriefDate = this.database.setting<string>(LAST_BRIEF_DATE_KEY) ?? "";
      const targetBriefTime = /^\d{2}:\d{2}$/.test(settings.briefTime) ? settings.briefTime : "08:30";
      const shouldBrief = lastBriefDate !== dateStr && timeStr >= targetBriefTime;

      if (!shouldScan && !shouldBrief) {
        return { scanned: false, briefed: false, triggered: 0 };
      }

      const candidates = await this.fetchFeeds(settings.rssFeeds);
      let triggered = 0;
      let scanned = false;
      let briefed = false;
      const source = this.getReplySource();

      if (shouldScan) {
        this.database.setSetting(LAST_SCAN_AT_KEY, current.getTime());
        scanned = true;
        if (candidates.length) {
          const hits = await this.proactiveWatch.checkAndNotify(candidates, { source });
          triggered = hits.length;
        }
      }

      if (shouldBrief && candidates.length) {
        this.dailyBrief.generateAndQueueBrief({
          candidates,
          date: dateStr,
          source,
          notificationId: `proactive-brief:${dateStr}`,
        });
        this.database.setSetting(LAST_BRIEF_DATE_KEY, dateStr);
        briefed = true;
      }

      return { scanned, briefed, triggered };
    } finally {
      this.running = false;
    }
  }

  async runWatchScanNow(): Promise<{ candidates: number; triggered: WatchRecord[] }> {
    const settings = this.getSettings();
    if (!settings.rssFeeds.length) return { candidates: 0, triggered: [] };
    const candidates = await this.fetchFeeds(settings.rssFeeds);
    this.database.setSetting(LAST_SCAN_AT_KEY, this.now().getTime());
    const hits = candidates.length
      ? await this.proactiveWatch.checkAndNotify(candidates, { source: this.getReplySource() })
      : [];
    return { candidates: candidates.length, triggered: hits.map((h) => h.watch) };
  }

  async runBriefNow(): Promise<BriefResult | undefined> {
    const settings = this.getSettings();
    if (!settings.rssFeeds.length) return undefined;
    const candidates = await this.fetchFeeds(settings.rssFeeds);
    if (!candidates.length) return undefined;
    const dateStr = localDateKey(this.now());
    const source = this.getReplySource();
    await this.proactiveWatch.checkAndNotify(candidates, { source });
    const brief = this.dailyBrief.generateAndQueueBrief({
      candidates,
      date: dateStr,
      source,
    });
    this.database.setSetting(LAST_BRIEF_DATE_KEY, dateStr);
    return brief;
  }
}
