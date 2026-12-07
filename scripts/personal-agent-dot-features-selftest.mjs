import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { AppDatabase } from "../src/database.ts";
import { MemoryService } from "../src/memory-service.ts";
import { NotificationStore } from "../src/notifications.ts";
import { DailyBriefService } from "../src/daily-brief.ts";
import { ProactiveWatchService } from "../src/proactive-watch.ts";
import { collectHealthDiagnostics } from "../src/diagnostics.ts";
import { executeFastPathCommand, parseFastPathCommand } from "../src/fast-path.ts";
import { ProactiveScheduler } from "../src/proactive-scheduler.ts";
import {
  buildMemoryDigest,
  decryptPersonalBackup,
  exportPersonalBackup,
  readPersonaConfig,
  savePersonaConfig,
} from "../src/personal-features.ts";
import { TelegramBridge } from "../src/telegram-bridge.ts";

function tempDir(prefix) {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

test("collectHealthDiagnostics reports Docker offline and proxy unreachable hints", async () => {
  const report = await collectHealthDiagnostics({
    startedAtMs: Date.now() - 5000,
    proxyUrl: "http://127.0.0.1:7897",
    telegramEnabled: true,
    telegramMode: "research",
    telegramProjectCount: 2,
    embeddingReady: () => true,
    checkDocker: async () => ({
      ok: false,
      detail: "Docker 引擎未响应或未启动",
      hint: "请启动 Docker Desktop。",
    }),
    checkTcp: async () => false,
  });

  assert.equal(report.ok, false);
  assert.equal(report.checks.server.ok, true);
  assert.equal(report.checks.docker.ok, false);
  assert.equal(report.checks.proxy.ok, false);
  assert.equal(report.checks.telegram.ok, false);
  assert.equal(report.checks.embedding.ok, true);
  assert.ok(report.hints.some((h) => h.includes("Docker")));
  assert.ok(report.hints.some((h) => h.includes("7897")));
});

test("executeFastPathCommand returns inline keyboard on preference conflict and resolves via callback", async () => {
  const dir = tempDir("pa-dot-fast-");
  let db;
  try {
    db = new AppDatabase(path.join(dir, "test.sqlite"));
    const memory = new MemoryService(db, "owner-1");
    const notifications = new NotificationStore({ file: path.join(dir, "notifications.json") });
    const dailyBrief = new DailyBriefService({ database: db, memory, notifications });
    const proactiveWatch = new ProactiveWatchService({ database: db, owner: "owner-1", notifications });

    memory.remember({
      kind: "preference",
      key: "communication.language",
      value: "中文",
      text: "以后默认使用中文回答",
      origin: "explicit",
    });

    const cmd = parseFastPathCommand("/note 以后改用日语回答", "k1");
    assert.ok(cmd);
    const result = await executeFastPathCommand(cmd, {
      memory,
      proactiveWatch,
      dailyBrief,
      getFeeds: () => [],
    });

    assert.equal(result.handled, true);
    assert.ok(result.proposalId);
    assert.ok(result.replyMarkup);
    const rows = result.replyMarkup.inline_keyboard;
    assert.equal(rows[0][0].callback_data, `pref_resolve:${result.proposalId}:accept`);

    const resolved = memory.resolveProposal(result.proposalId, true);
    assert.equal(resolved.status, "active");
    assert.equal(resolved.value, "日语");
  } finally {
    db?.sql.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ProactiveScheduler runs watch scan and delivers daily brief once per day", async () => {
  const dir = tempDir("pa-dot-sched-");
  let db;
  try {
    db = new AppDatabase(path.join(dir, "test.sqlite"));
    const memory = new MemoryService(db, "owner-1");
    const notifications = new NotificationStore({ file: path.join(dir, "notifications.json") });
    const dailyBrief = new DailyBriefService({ database: db, memory, notifications });
    const proactiveWatch = new ProactiveWatchService({ database: db, owner: "owner-1", notifications });

    proactiveWatch.addWatch({
      entity: "DeepSeek V4",
      triggerCondition: "发布",
      context: "关注 DeepSeek V4 发布",
      sourceId: "w1",
    });

    const scheduler = new ProactiveScheduler({
      database: db,
      dailyBrief,
      proactiveWatch,
      getSettings: () => ({
        proactiveEnabled: true,
        briefTime: "08:30",
        watchIntervalMinutes: 30,
        rssFeeds: [{ url: "https://example.com/rss.xml", topic: "AI" }],
      }),
      getReplySource: () => ({ channel: "gui" }),
      now: () => new Date("2026-12-07T09:00:00"),
      fetchFeeds: async () => [
        {
          title: "DeepSeek V4 今日正式发布",
          summary: "支持多模态推理",
          url: "https://example.com/ds-v4",
          topic: "AI",
        },
      ],
    });

    const first = await scheduler.tick();
    assert.equal(first.scanned, true);
    assert.equal(first.briefed, true);
    assert.equal(first.triggered, 1);

    // Second tick on the same day should not re-deliver brief or re-scan before interval
    const second = await scheduler.tick();
    assert.equal(second.scanned, false);
    assert.equal(second.briefed, false);
  } finally {
    db?.sql.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("persona, memory digest, and encrypted backup export/decrypt round-trip", () => {
  const dir = tempDir("pa-dot-backup-");
  let db;
  try {
    db = new AppDatabase(path.join(dir, "test.sqlite"));
    const memory = new MemoryService(db, "owner-1");
    const notifications = new NotificationStore({ file: path.join(dir, "notifications.json") });
    const proactiveWatch = new ProactiveWatchService({ database: db, owner: "owner-1", notifications });

    const updated = savePersonaConfig(db, {
      name: "Nova",
      tone: "friendly_companion",
      proactiveEnabled: true,
      briefTime: "07:45",
      rssFeeds: [{ url: "https://example.com/feed.xml", topic: "Tech" }],
      notesDir: "D:\\Notes",
    });
    assert.equal(updated.name, "Nova");
    assert.equal(readPersonaConfig(db).briefTime, "07:45");

    memory.remember({
      kind: "preference",
      key: "technology.languages",
      value: ["TypeScript"],
      text: "常用 TypeScript",
      origin: "explicit",
    });

    const digest = buildMemoryDigest(memory, proactiveWatch, 7);
    assert.ok(digest.recentMemories.length >= 1);
    assert.ok(digest.spaces.some((s) => s.space === "技术偏好"));

    const encrypted = exportPersonalBackup(db, memory, proactiveWatch, "my-secret-pass");
    assert.equal(encrypted.encrypted, true);
    const decrypted = decryptPersonalBackup(encrypted, "my-secret-pass");
    assert.equal(decrypted.persona.name, "Nova");
    assert.ok(decrypted.memories.length >= 1);
  } finally {
    db?.sql.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("TelegramBridge auto-routes natural language project mentions", async () => {
  const dir = tempDir("pa-dot-tg-route-");
  let db;
  try {
    db = new AppDatabase(path.join(dir, "test.sqlite"));
    const notifications = new NotificationStore({ file: path.join(dir, "notifications.json") });
    let activeId = "1";
    const projects = [
      { id: "1", path: "D:\\work\\AlphaRepo", active: true },
      { id: "2", path: "D:\\work\\PersonalAgent", active: false },
    ];
    let submittedProject = "";
    let delivered = "";
    const bridge = new TelegramBridge({
      database: db,
      notifications,
      client: {
        getUpdates: async () => [
          {
            update_id: 10,
            message: {
              message_id: 1,
              date: Math.floor(Date.now() / 1000) + 10,
              chat: { id: 12345, type: "private" },
              from: { id: 12345, is_bot: false },
              text: "帮我看看 PersonalAgent 最近的测试日志",
            },
          },
        ],
        sendMessage: async (_chatId, text) => {
          delivered = text;
        },
      },
      botId: "123456",
      userId: "12345",
      bindingId: "11111111-1111-4111-8111-111111111111",
      projects: () => projects.map((p) => ({ ...p, active: p.id === activeId })),
      selectProject: (key) => {
        const hit = projects.find((p) => p.id === key);
        if (!hit) return false;
        activeId = hit.id;
        return true;
      },
      submit: (text) => {
        submittedProject = projects.find((p) => p.id === activeId)?.path ?? "";
        return {
          id: "11111111-1111-1111-1111-111111111111",
          text,
          status: "queued",
          conversationId: "c1",
          projectPath: submittedProject,
          source: { channel: "telegram", chatId: "12345", bindingId: "11111111-1111-4111-8111-111111111111" },
          createdAt: new Date().toISOString(),
        };
      },
      status: () => undefined,
    });

    // Trigger one poll cycle via private method isn't needed if we start & stop briefly
    bridge.start();
    await new Promise((r) => setTimeout(r, 550));
    await bridge.stop();

    assert.equal(activeId, "2");
    assert.equal(submittedProject, "D:\\work\\PersonalAgent");
    assert.ok(delivered.includes("PersonalAgent"));
  } finally {
    db?.sql.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
