import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { AppDatabase } from "../src/database.ts";
import { MemoryService } from "../src/memory-service.ts";
import { NotificationStore } from "../src/notifications.ts";
import { TelegramBridge } from "../src/telegram-bridge.ts";
import { DailyBriefService } from "../src/daily-brief.ts";
import { fetchRssFeeds, MarkdownNotesConnector, parseFeedXml } from "../src/personal-connectors.ts";
import { ProactiveWatchService } from "../src/proactive-watch.ts";
import { PolicyService } from "../src/policy.ts";
import { ToolService } from "../src/tool-service.ts";

function tempDir(prefix) {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("authority hierarchy prevents inferred overwrite and suppresses locked drift until threshold", () => {
  const dir = tempDir("pa-authority-");
  let db;
  try {
    db = new AppDatabase(path.join(dir, "test.sqlite"));
    const memory = new MemoryService(db, "owner-1");

    // 1. User sets explicit preference
    const explicitItem = memory.remember({
      kind: "preference",
      key: "communication.language",
      value: "中文",
      text: "以后默认使用中文回答",
      origin: "explicit",
      authority: "explicit",
    });
    assert.equal(explicitItem.authority, "explicit");

    // 2. Background inference cannot self-elevate authority and flags authorityConflict
    const proposal = memory.propose({
      kind: "preference",
      key: "communication.language",
      value: "日语",
      text: "用户好像想用日语回答",
      origin: "inferred",
      authority: "explicit_locked", // attempted self-elevation must be ignored
      sourceId: "msg-inferred-1",
    });
    assert.equal(proposal.status, "pending");
    assert.equal(proposal.authorityConflict, true);
    assert.equal(proposal.proposedAuthority, "inferred");
    assert.equal(proposal.currentAuthority, "explicit");

    // Effective context still uses explicit preference
    const ctx = memory.buildContext("怎么回答我", "", "run-1");
    const lang = ctx.find((i) => i.attribute === "communication.language");
    assert.equal(lang?.value, "中文");

    // 3. Lock the preference: first 2 counter-evidences are suppressed; 3rd raises drift proposal
    const locked = memory.lockPreference(explicitItem.id, true, explicitItem.version);
    assert.equal(locked.authority, "explicit_locked");

    const p1 = memory.propose({
      kind: "preference",
      key: "communication.language",
      value: "英语",
      text: "改用英语回答",
      origin: "inferred",
      sourceId: "msg-inferred-2",
    });
    assert.equal(p1.status, "suppressed");
    assert.equal(p1.counterEvidenceCount, 1);

    const p2 = memory.propose({
      kind: "preference",
      key: "communication.language",
      value: "英语",
      text: "再次尝试改用英语回答",
      origin: "inferred",
      sourceId: "msg-inferred-3",
    });
    assert.equal(p2.status, "suppressed");
    assert.equal(p2.counterEvidenceCount, 2);

    const p3 = memory.propose({
      kind: "preference",
      key: "communication.language",
      value: "英语",
      text: "第三次连续用英语提问",
      origin: "inferred",
      sourceId: "msg-inferred-4",
    });
    assert.equal(p3.status, "pending");
    assert.equal(p3.authorityDrift, true);
    assert.equal(p3.counterEvidenceCount, 3);
  } finally {
    db?.sql.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("daily brief threads cross-day events and Telegram inline feedback updates MemoryService", async () => {
  const dir = tempDir("pa-brief-");
  let db;
  try {
    db = new AppDatabase(path.join(dir, "test.sqlite"));
    const memory = new MemoryService(db, "owner-1");
    const notifications = new NotificationStore({ file: path.join(dir, "notifications.json") });
    const brief = new DailyBriefService({
      database: db,
      memory,
      notifications,
      clock: () => "2026-11-30T09:00:00.000Z",
    });

    // Day 1 (11.28): Event A recorded in memory & brief_deliveries
    const threadA = "thread-gpu-export-2026";
    memory.remember({
      kind: "fact",
      text: "星海芯片发布新一代推理卡，11月28日公布首批算力测试基准",
      threadId: threadA,
      validFrom: "2026-11-28T09:00:00.000Z",
      origin: "explicit",
      sourceType: "daily_brief",
      sourceId: "brief-1128-1",
    });

    const source = { channel: "telegram", chatId: "123456", bindingId: "binding_1234567890abcdef" };

    // Day 2 (11.30): Candidate B relates to Event A, plus 10+ candidates to test cap & URL grounding
    const candidates = [
      {
        title: "星海芯片开源驱动并回应11月28日算力测试争议",
        summary: "官方公布完整复现脚本，性能实测提升18%。",
        url: "https://example.com/news/b-followup",
        topic: "AI芯片",
        publishedAt: "2026-11-30T08:00:00.000Z",
      },
      {
        title: "星海芯片发布新一代推理卡，11月28日公布首批算力测试基准",
        summary: "同标题重复报道应被去重过滤。",
        url: "https://example.com/news/a-duplicate",
        topic: "AI芯片",
      },
      ...Array.from({ length: 11 }, (_, idx) => ({
        title: `行业快讯 ${idx + 1}`,
        summary: `这是第 ${idx + 1} 条资讯摘要。`,
        url: `https://example.com/news/item-${idx + 1}`,
        topic: idx % 2 === 0 ? "娱乐八卦" : "后端架构",
      })),
    ];

    const result = brief.generateAndQueueBrief({
      candidates,
      date: "2026-11-30",
      source,
      maxItems: 10,
    });

    assert.equal(result.items.length, 10);
    const followUp = result.items.find((i) => i.url === "https://example.com/news/b-followup");
    assert.ok(followUp);
    assert.equal(followUp.followUp, true);
    assert.equal(followUp.threadId, threadA);
    assert.match(followUp.previousSummary ?? "", /2026-11-28/);
    assert.ok(!result.items.some((i) => i.url === "https://example.com/news/a-duplicate"));

    // Simulate TelegramBridge delivering the brief with inline_keyboard and receiving callback_query
    const sentMessages = [];
    const answeredCallbacks = [];
    let polled = false;
    const mockClient = {
      async getUpdates() {
        if (polled) return [];
        polled = true;
        return [
          // Stranger callback must be ignored
          {
            update_id: 100,
            callback_query: {
              id: "cb-stranger",
              from: { id: 999999, is_bot: false },
              message: { chat: { id: 999999, type: "private" }, date: 2000000000 },
              data: `brief:like:${result.briefId}`,
            },
          },
          // Bound user clicks "👎 不感兴趣"
          {
            update_id: 101,
            callback_query: {
              id: "cb-owner-1",
              from: { id: 123456, is_bot: false },
              message: { chat: { id: 123456, type: "private" }, date: 2000000000 },
              data: `brief:dislike:${result.briefId}`,
            },
          },
        ];
      },
      async sendMessage(chatId, text, _signal, options) {
        sentMessages.push({ chatId, text, options });
      },
      async answerCallbackQuery(id, text) {
        answeredCallbacks.push({ id, text });
      },
    };

    const bridge = new TelegramBridge({
      database: db,
      notifications,
      client: mockClient,
      botId: "123456789",
      userId: "123456",
      bindingId: source.bindingId,
      submit: () => {
        throw new Error("should not submit");
      },
      status: () => undefined,
      onCallbackQuery: (data) => brief.handleFeedback(data),
    });

    bridge.start();
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline && (sentMessages.length === 0 || answeredCallbacks.length === 0)) {
      await new Promise((r) => setTimeout(r, 50));
    }
    await bridge.stop();

    assert.equal(sentMessages.length, 1);
    assert.ok(sentMessages[0].options?.replyMarkup?.inline_keyboard);
    assert.equal(answeredCallbacks.length, 1);
    assert.equal(answeredCallbacks[0].id, "cb-owner-1");
    assert.match(answeredCallbacks[0].text, /已记录/);

    const dislikedPref = memory
      .list({ kind: "preference" })
      .find((p) => p.attribute === "news.disliked_topics");
    assert.ok(dislikedPref);
    assert.ok(dislikedPref.value.includes("娱乐八卦"));
  } finally {
    db?.sql.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("RSS feed parser, Markdown notes connector, and Telegram Fast Path work without heavy sandbox", async () => {
  const dir = tempDir("pa-fastpath-");
  let db;
  try {
    writeFileSync(
      path.join(dir, "architecture.md"),
      "# 个人架构笔记\n\nSQLite WAL 配合 FTS5 适合单机个人助理。\n\n## 待办\n下周三下午3点核对 RSS 源。",
      "utf8",
    );
    const notes = new MarkdownNotesConnector([dir]);
    const hits = notes.search("SQLite 个人助理", 3);
    assert.ok(hits.length >= 1);
    assert.equal(hits[0].file, "architecture.md");

    const rssXml = `<?xml version="1.0" encoding="UTF-8"?>
      <rss version="2.0"><channel><title>Tech</title>
        <item>
          <title>本地 Agent 架构演进</title>
          <link>https://example.com/rss/1</link>
          <description><![CDATA[<p>采用 <b>SQLite</b> 与轻量快路径。</p>]]></description>
          <pubDate>Mon, 30 Nov 2026 08:00:00 GMT</pubDate>
        </item>
      </channel></rss>`;
    const parsed = parseFeedXml(rssXml, { topic: "AI架构" });
    assert.equal(parsed.length, 1);
    assert.equal(parsed[0].title, "本地 Agent 架构演进");
    assert.equal(parsed[0].summary, "采用 SQLite 与轻量快路径。");

    const fetched = await fetchRssFeeds(
      [
        { url: "https://example.com/feed.xml", topic: "AI架构" },
        { url: "http://127.0.0.1:8080/internal.xml", topic: "Blocked" },
      ],
      { readFeed: async () => rssXml },
    );
    // Private loopback URL must be blocked by publicWebUrl SSRF check
    assert.equal(fetched.length, 1);

    db = new AppDatabase(path.join(dir, "test.sqlite"));
    const memory = new MemoryService(db, "owner-1");
    const notifications = new NotificationStore({ file: path.join(dir, "notifications.json") });
    let heavySubmitCalled = 0;
    const sent = [];
    let polled = false;

    const bridge = new TelegramBridge({
      database: db,
      notifications,
      client: {
        async getUpdates() {
          if (polled) return [];
          polled = true;
          return [
            {
              update_id: 1,
              message: {
                chat: { id: 123456, type: "private" },
                from: { id: 123456, is_bot: false },
                date: 2000000001,
                text: "记一下：下周三下午3点看牙医",
              },
            },
            {
              update_id: 2,
              message: {
                chat: { id: 123456, type: "private" },
                from: { id: 123456, is_bot: false },
                date: 2000000002,
                text: "/ask 牙医",
              },
            },
          ];
        },
        async sendMessage(_chatId, text) {
          sent.push(text);
        },
      },
      botId: "123456789",
      userId: "123456",
      bindingId: "binding_1234567890abcdef",
      submit: () => {
        heavySubmitCalled += 1;
        throw new Error("Fast path must not trigger heavy submit");
      },
      status: () => undefined,
      onFastPath: (cmd) => {
        if (cmd.kind === "note") {
          memory.write({ kind: "fact", text: cmd.text, origin: "explicit", sourceId: cmd.key });
          return `已记下：${cmd.text}`;
        }
        if (cmd.kind === "ask") {
          const mems = memory.recall(cmd.text, "", 3).map((m) => m.body);
          const noteHits = notes.search(cmd.text, 2).map((n) => n.excerpt);
          return [...mems, ...noteHits].join("\n") || "无记录";
        }
      },
    });

    bridge.start();
    const deadline = Date.now() + 4000;
    while (Date.now() < deadline && sent.length < 2) {
      await new Promise((r) => setTimeout(r, 50));
    }
    await bridge.stop();

    assert.equal(heavySubmitCalled, 0);
    assert.equal(sent.length, 2);
    assert.match(sent[0], /已记下：下周三下午3点看牙医/);
    assert.match(sent[1], /下周三下午3点看牙医/);
  } finally {
    db?.sql.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("free-text semantic conflict detection catches polarity and NLI contradictions", async () => {
  const dir = tempDir("pa-semantic-conflict-");
  let db;
  try {
    db = new AppDatabase(path.join(dir, "test.sqlite"));
    const memory = new MemoryService(db, "owner-1");

    const existing = memory.remember({
      kind: "preference",
      text: "代码里多写详细注释",
      origin: "explicit",
    });
    assert.equal(existing.attribute, "");

    // Deterministic polarity check without external LLM
    const proposal = memory.propose({
      kind: "preference",
      text: "以后代码里不要写注释，保持极简",
      origin: "inferred",
      sourceId: "msg-free-1",
    });
    assert.equal(proposal.semanticConflict, true);
    assert.ok(proposal.semanticConflicts.some((c) => c.itemId === existing.id));

    // Pluggable NLI judge check for subtler phrasing
    memory.setConflictJudge(async (_text, items) =>
      items.map((item) => ({
        itemId: item.id,
        relation: item.body.includes("详细注释") ? "contradiction" : "neutral",
        reason: "NLI: 要求完全内联无注释风格与详细注释偏好矛盾",
      })),
    );
    const asyncRes = await memory.writeWithSemanticCheck({
      kind: "preference",
      text: "偏好完全自解释代码风格",
      origin: "inferred",
      sourceId: "msg-free-2",
    });
    assert.equal(asyncRes.proposal.semanticConflict, true);
    assert.equal(asyncRes.proposal.semanticConflicts[0].itemId, existing.id);
  } finally {
    db?.sql.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("proposals rank by confidence and filter low-confidence single mentions from active prompts", () => {
  const dir = tempDir("pa-confidence-rank-");
  let db;
  try {
    db = new AppDatabase(path.join(dir, "test.sqlite"));
    const memory = new MemoryService(db, "owner-1");
    const projectA = path.join(dir, "project-a");

    // 1. Single mention in project A -> confidence 0.57 ("low"), shouldPrompt = false
    memory.propose({
      kind: "preference",
      key: "technology.frameworks",
      value: ["Vue"],
      text: "在项目 A 以后都使用 Vue",
      projectPath: projectA,
      origin: "inferred",
      sourceId: "msg-vue-1",
    });

    // 2. High-confidence proposal with 4 independent sources -> confidence >= 0.70 ("high"), shouldPrompt = true
    memory.propose({
      kind: "preference",
      key: "communication.concise",
      value: true,
      text: "回答尽量简洁",
      origin: "inferred",
      sourceId: "msg-concise-1",
      rootSourceIds: ["r1", "r2", "r3", "r4"],
    });

    const all = memory.proposals();
    assert.equal(all.length, 2);
    assert.equal(all[0].input.key, "communication.concise");
    assert.equal(all[0].confidenceLevel, "high");
    assert.equal(all[0].shouldPrompt, true);

    assert.equal(all[1].input.key, "technology.frameworks");
    assert.equal(all[1].confidenceLevel, "low");
    assert.equal(all[1].shouldPrompt, false);

    const prompts = memory.promptableProposals();
    assert.equal(prompts.length, 1);
    assert.equal(prompts[0].input.key, "communication.concise");
  } finally {
    db?.sql.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("cross-project co-occurrence generates global promotion proposal after 3 projects without auto-escalating", () => {
  const dir = tempDir("pa-promotion-");
  let db;
  try {
    db = new AppDatabase(path.join(dir, "test.sqlite"));
    const memory = new MemoryService(db, "owner-1");

    // 2 projects -> below threshold (3), no promotion proposal
    for (const p of ["proj-a", "proj-b"]) {
      memory.remember({
        kind: "preference",
        key: "communication.concise",
        value: true,
        text: "回答尽量简洁",
        projectPath: path.join(dir, p),
        origin: "explicit",
      });
    }
    assert.equal(memory.detectCrossProjectPromotions().length, 0);

    // 3rd distinct project -> triggers promotion proposal for global scope, not auto-applied
    memory.remember({
      kind: "preference",
      key: "communication.concise",
      value: true,
      text: "回答尽量简洁",
      projectPath: path.join(dir, "proj-c"),
      origin: "explicit",
    });

    const promotions = memory.detectCrossProjectPromotions();
    assert.equal(promotions.length, 1);
    assert.equal(promotions[0].promotedFromScopes.length, 3);

    // Global scope must still not have the preference before user confirms
    const globalBefore = memory.list({ projectPath: "" }).filter((i) => i.scope === "" && i.attribute === "communication.concise");
    assert.equal(globalBefore.length, 0);

    const promptList = memory.promptableProposals();
    assert.equal(promptList.length, 1);
    assert.equal(promptList[0].input.crossProjectPromotion, true);

    // User accepts promotion -> now active globally
    memory.resolveProposal(promotions[0].id, true);
    const globalAfter = memory.list({ projectPath: "" }).filter((i) => i.scope === "" && i.attribute === "communication.concise");
    assert.equal(globalAfter.length, 1);
    assert.equal(globalAfter[0].value, true);
  } finally {
    db?.sql.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("proactive watch captures past intent, ignores trailers, and notifies once when released", async () => {
  const dir = tempDir("pa-watch-");
  let db;
  try {
    db = new AppDatabase(path.join(dir, "test.sqlite"));
    const notifications = new NotificationStore({ file: path.join(dir, "notifications.json") });
    const watch = new ProactiveWatchService({
      database: db,
      owner: "owner-1",
      notifications,
      clock: () => "2026-12-07T09:00:00.000Z",
    });

    // 1 month ago user expressed strong interest in Avengers 5
    const item = watch.addWatch({
      entity: "复仇者联盟5",
      aliases: ["Avengers 5"],
      triggerCondition: "上映",
      context: "用户一个月前聊天时表示真的很想看",
      createdAt: "2026-11-07T12:00:00.000Z",
    });
    assert.equal(item.status, "watching");

    const tgSource = { channel: "telegram", chatId: "123456", bindingId: "binding_1234567890abcdef" };

    // Noise news (trailer/rumor) must NOT trigger
    const noiseHits = await watch.checkAndNotify(
      [
        {
          title: "《复仇者联盟5》最新片场花絮与概念图曝光",
          summary: "导演透露部分角色造型，尚未正式上映。",
          url: "https://example.com/news/avengers-rumor",
        },
      ],
      { source: tgSource },
    );
    assert.equal(noiseHits.length, 0);
    assert.equal(watch.getWatch(item.id)?.status, "watching");

    // Actual release news triggers proactive Outbox notification
    const releaseHits = await watch.checkAndNotify(
      [
        {
          title: "《复仇者联盟5》今日正式上映，首日排片领先",
          summary: "影片于 12 月 7 日在全国影院公映。",
          url: "https://example.com/news/avengers-release",
        },
      ],
      { source: tgSource },
    );
    assert.equal(releaseHits.length, 1);
    assert.equal(watch.getWatch(item.id)?.status, "triggered");

    const pending = notifications.pending("telegram", 10);
    assert.equal(pending.length, 1);
    assert.match(pending[0].text, /2026-11-07/);
    assert.match(pending[0].text, /复仇者联盟5/);
    assert.ok(pending[0].meta?.replyMarkup);

    // Next day same news must NOT trigger again (idempotent)
    const duplicateHits = await watch.checkAndNotify(
      [
        {
          title: "《复仇者联盟5》今日正式上映，首日排片领先",
          summary: "影片于 12 月 7 日在全国影院公映。",
          url: "https://example.com/news/avengers-release",
        },
      ],
      { source: tgSource },
    );
    assert.equal(duplicateHits.length, 0);

    // Inline button callback ack
    const ackReply = watch.handleWatchCallback(`watch:ack:${item.id}`);
    assert.match(ackReply, /复仇者联盟5/);
  } finally {
    db?.sql.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("error-triggered recall skips successful tool calls and injects experience hints only on failure", async () => {
  const dir = tempDir("pa-err-recall-");
  let db;
  try {
    db = new AppDatabase(path.join(dir, "test.sqlite"));
    const memory = new MemoryService(db, "owner-1");
    const policy = new PolicyService(db);
    const tools = new ToolService(db, policy);

    memory.remember({
      kind: "experience",
      text: "在 Windows 下清理 SQLite 临时目录前必须先调用 db.sql.close()，否则报 EBUSY 文件锁错误",
      origin: "tool",
      sourceId: "tool-exp-ebusy",
    });

    // 1. Generic initial task query does not pull unrelated EBUSY experience into initial context
    const initialCtx = memory.buildContext("帮我整理一下项目里的日程", "", "run-generic");
    assert.ok(!initialCtx.some((i) => i.body.includes("EBUSY")));

    // 2. Wire error-triggered resolver with a call counter
    let resolverCalls = 0;
    tools.setExperienceResolver((errText, projectPath) => {
      resolverCalls += 1;
      return memory.recallExperienceOnError(errText, projectPath, 2);
    });

    const { identity } = policy.create({
      runId: "run-5-tools",
      owner: "owner-1",
      mode: "research",
      projectPath: dir,
      conversationId: "conv-1",
      role: "assistant",
    });

    const targetFile = path.join(dir, "sample.txt");
    writeFileSync(targetFile, "hello", "utf8");

    // Tool 1 & 2: succeed -> 0 experience lookups
    await tools.execute({ name: "current_time", params: {}, identity, callId: "c1" }, async () => ({ time: "2026-12-07" }));
    await tools.execute({ name: "current_time", params: {}, identity, callId: "c2" }, async () => ({ time: "2026-12-07" }));
    assert.equal(resolverCalls, 0);

    // Tool 3: fails with EBUSY -> triggers exactly 1 lookup and attaches experienceHints
    let caught;
    try {
      await tools.execute({ name: "current_time", params: {}, identity, callId: "c3" }, async () => {
        throw new Error("EBUSY: resource busy or locked, unlink test.sqlite");
      });
    } catch (err) {
      caught = err;
    }
    assert.equal(resolverCalls, 1);
    assert.ok(Array.isArray(caught?.experienceHints));
    assert.match(caught.experienceHints[0], /db\.sql\.close/);

    // Tool 4 & 5: succeed -> still 0 extra lookups
    await tools.execute({ name: "current_time", params: {}, identity, callId: "c4" }, async () => ({ time: "2026-12-07" }));
    await tools.execute({ name: "current_time", params: {}, identity, callId: "c5" }, async () => ({ time: "2026-12-07" }));
    assert.equal(resolverCalls, 1);
  } finally {
    db?.sql.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
