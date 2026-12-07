import type { DailyBriefService, NewsCandidate } from "./daily-brief.ts";
import type { MemoryService } from "./memory-service.ts";
import type { MarkdownNotesConnector, RssFeedSource } from "./personal-connectors.ts";
import { fetchRssFeeds } from "./personal-connectors.ts";
import type { ProactiveWatchService } from "./proactive-watch.ts";
import type { ReplySource } from "./protocol.ts";

export interface FastPathCommand {
  kind: "note" | "ask" | "brief" | "watch";
  text: string;
  key: string;
}

export interface FastPathResult {
  handled: boolean;
  kind?: FastPathCommand["kind"];
  text: string;
  proposalId?: string;
  replyMarkup?: Record<string, unknown>;
}

export interface FastPathDeps {
  memory: MemoryService;
  proactiveWatch: ProactiveWatchService;
  dailyBrief: DailyBriefService;
  notesConnector?: MarkdownNotesConnector;
  getFeeds: () => RssFeedSource[];
  fetchFeeds?: (feeds: RssFeedSource[]) => Promise<NewsCandidate[]>;
}

/**
 * Parses natural-language or slash-command fast-path intents that can run locally
 * without spinning up a Docker sandbox.
 */
export function parseFastPathCommand(rawText: string, key = ""): FastPathCommand | undefined {
  const text = rawText.trim();
  if (!text) return undefined;
  const noteCmd =
    /^\/note\s+([\s\S]+)$/.exec(text) ??
    /^(?:记一下|备忘)[:：\s]\s*([\s\S]+)$/.exec(text);
  if (noteCmd) return { kind: "note", text: noteCmd[1].trim(), key };

  const askCmd = /^\/(?:ask|recall)\s+([\s\S]+)$/.exec(text);
  if (askCmd) return { kind: "ask", text: askCmd[1].trim(), key };

  const watchCmd =
    /^\/watch\s+([\s\S]+)$/.exec(text) ??
    /^(?:提醒我关注|我很想看|真想看)[:：\s]?\s*([\s\S]+)$/.exec(text);
  if (watchCmd) return { kind: "watch", text: watchCmd[1].trim(), key };

  if (/^\/brief(?:\s+[\s\S]*)?$/.test(text)) {
    return { kind: "brief", text: "", key };
  }
  return undefined;
}

/**
 * Executes a parsed fast-path command against local MemoryService, NotesConnector,
 * ProactiveWatchService, and DailyBriefService without Docker.
 */
export async function executeFastPathCommand(
  cmd: FastPathCommand,
  deps: FastPathDeps,
  options: {
    sourceType?: string;
    replySource?: ReplySource;
    queueBriefNotification?: boolean;
  } = {},
): Promise<FastPathResult> {
  if (cmd.kind === "note") {
    const looksLikePreference = /^(?:以后|默认|改用|偏好|喜欢)/.test(cmd.text);
    const saved = deps.memory.write({
      kind: looksLikePreference ? "preference" : "fact",
      text: cmd.text,
      origin: "explicit",
      sourceType: options.sourceType ?? "fast_path_note",
      sourceId: cmd.key || `note:${Date.now()}`,
    });
    if (saved.proposal) {
      const proposalId = String(saved.proposal.id);
      return {
        handled: true,
        kind: "note",
        proposalId,
        text: `检测到偏好冲突或待确认更新（${saved.reviewReason ?? "需要确认"}）：\n「${cmd.text}」\n请选择是否覆盖现有设置：`,
        replyMarkup: {
          inline_keyboard: [
            [
              { text: "✅ 覆盖更新", callback_data: `pref_resolve:${proposalId}:accept` },
              { text: "❌ 保持原样", callback_data: `pref_resolve:${proposalId}:reject` },
            ],
          ],
        },
      };
    }
    return {
      handled: true,
      kind: "note",
      text: `已记下：${cmd.text}`,
    };
  }

  if (cmd.kind === "ask") {
    const thread = deps.memory.recallThread(cmd.text, { limit: 3 });
    const memories = deps.memory.recall(cmd.text, "", 3);
    const notes = deps.notesConnector ? deps.notesConnector.search(cmd.text, 3) : [];
    const parts: string[] = [];
    if (thread.rollingSummary) parts.push(`【连续线索】\n${thread.rollingSummary}`);
    if (memories.length) {
      parts.push("【个人记忆】\n" + memories.map((m) => `- ${m.body}`).join("\n"));
    }
    if (notes.length) {
      parts.push("【本地笔记】\n" + notes.map((n) => `- [${n.file}#${n.heading}] ${n.excerpt}`).join("\n"));
    }
    return {
      handled: true,
      kind: "ask",
      text: parts.length ? parts.join("\n\n") : "暂未在个人记忆或本地笔记中找到相关记录。",
    };
  }

  if (cmd.kind === "watch") {
    const parts = cmd.text
      .split("|")
      .map((s) => s.trim())
      .filter(Boolean);
    const entity = parts[0] ?? cmd.text;
    const triggerCondition = parts[1] ?? "上映";
    const w = deps.proactiveWatch.addWatch({
      entity,
      triggerCondition,
      context: cmd.text,
      sourceId: cmd.key || `watch:${Date.now()}`,
    });
    return {
      handled: true,
      kind: "watch",
      text: `已加入主动关注：「${w.entity}」（触发条件：${w.triggerCondition}），后续有相关动态会主动提醒你。`,
    };
  }

  // cmd.kind === "brief"
  const feeds = deps.getFeeds();
  if (!feeds.length) {
    return {
      handled: true,
      kind: "brief",
      text: "尚未配置早报 RSS 源（可在设置页的「人设与主动早报」中添加，或配置 brief:feeds）。",
    };
  }
  const candidates = deps.fetchFeeds
    ? await deps.fetchFeeds(feeds)
    : await fetchRssFeeds(feeds);
  if (!candidates.length) {
    return {
      handled: true,
      kind: "brief",
      text: "暂未拉取到新的 RSS 资讯，请稍后再试或检查代理配置。",
    };
  }
  if (options.replySource) {
    await deps.proactiveWatch.checkAndNotify(candidates, { source: options.replySource });
  } else {
    await deps.proactiveWatch.checkAndNotify(candidates);
  }
  if (options.queueBriefNotification && options.replySource) {
    const brief = deps.dailyBrief.generateAndQueueBrief({
      candidates,
      source: options.replySource,
    });
    return { handled: true, kind: "brief", text: brief.text };
  }
  const brief = deps.dailyBrief.generateAndQueueBrief({
    candidates,
    source: { channel: "gui" },
  });
  return { handled: true, kind: "brief", text: brief.text };
}
