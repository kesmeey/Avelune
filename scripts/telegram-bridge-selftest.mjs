import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { AppDatabase } from "../src/database.ts";
import { NotificationStore } from "../src/notifications.ts";
import { ConversationQueue } from "../src/requests.ts";
import { TelegramBridge } from "../src/telegram-bridge.ts";
import { TelegramProjectError } from "../src/telegram-projects.ts";

const botId = "1234567";
const userId = "7654321";
const bindingId = "test-owner-binding-20261118";
const source = { channel: "telegram", chatId: userId, bindingId };
const now = () => Math.floor(Date.now() / 1000);
const message = (id, text, overrides = {}) => ({
  update_id: id,
  message: { text, date: now(), from: { id: Number(userId), is_bot: false },
    chat: { id: Number(userId), type: "private" }, ...overrides },
});

async function waitFor(description, check) {
  const deadline = Date.now() + 4500;
  while (Date.now() < deadline) {
    if (check()) return;
    await sleep(15);
  }
  assert.fail(`Timed out waiting for ${description}`);
}

function fakeTelegram(batches = [], { onSend, onPoll } = {}) {
  const sent = [];
  const offsets = [];
  let pollsInFlight = 0;
  const client = {
    getUpdates: async (offset, timeout, signal) => {
      assert.equal(timeout, 25);
      assert.equal(pollsInFlight++, 0, "Telegram long polls must not overlap");
      offsets.push(offset);
      try {
        if (onPoll) await onPoll(offset, signal);
        if (batches.length) return batches.shift();
        await sleep(2500, undefined, { signal });
        return [];
      } finally {
        pollsInFlight--;
      }
    },
    sendMessage: async (chatId, text, signal) => {
      signal.throwIfAborted();
      assert.equal(chatId, userId);
      await onSend?.(text);
      sent.push(text);
    },
  };
  return { client, sent, offsets, inFlight: () => pollsInFlight };
}

async function fixture(t) {
  const parent = await fs.realpath(os.tmpdir());
  const root = await fs.mkdtemp(path.join(parent, "pa-telegram-"));
  const db = new AppDatabase(path.join(root, "test.sqlite"));
  const notifications = new NotificationStore({
    file: path.join(root, "notifications.json"), storage: db.collection("notifications", "notifications"),
  });
  const executions = [];
  const errors = [];
  const bridges = [];
  const queues = [];
  function makeQueue(start = true) {
    const value = new ConversationQueue({
      file: path.join(root, "requests.json"), storage: db.collection("requests", "requests"),
      defaults: { conversationId: "telegram-conversation", projectPath: root, mode: "research" },
      execute: async (request) => {
        executions.push(request);
        return { reply: `完成：${request.text}` };
      },
      onSettled: (request) => notifications.put({
        id: `reply:${request.id}`, source: request.source, kind: "reply", text: request.reply,
      }),
    });
    queues.push(value);
    if (start) value.start();
    return value;
  }
  function makeBridge(client, queue, options = {}) {
    const value = new TelegramBridge({
      database: db, notifications, client, botId, userId, bindingId,
      submit: (text, idempotencyKey) => queue.submit({ text, idempotencyKey, source }),
      status: (id) => queue.get(id), onError: (text) => errors.push(text), ...options,
    });
    bridges.push(value);
    value.start();
    return value;
  }
  t.after(async () => {
    for (const bridge of bridges) await bridge.stop();
    for (const q of queues) q.stop();
    db.close();
    const resolved = await fs.realpath(root);
    assert.equal(path.dirname(resolved), parent);
    assert(path.basename(resolved).startsWith("pa-telegram-"));
    await fs.rm(resolved, { recursive: true, force: true });
  });
  return { db, notifications, executions, errors, makeQueue, makeBridge };
}

test("project commands stay outside the model and a rejected path does not block later tasks", async (t) => {
  const f = await fixture(t), queue = f.makeQueue();
  let active = "1", selections = 0;
  const paths = ["D:\\workspace", "D:\\blog"];
  const telegram = fakeTelegram([[
    message(400, "/projects"), message(401, "/project 2"), message(402, "/project 99"),
    message(403, "拒绝的目录"), message(404, "正常任务"), message(401, "/project 2"),
  ]]);
  f.makeBridge(telegram.client, queue, {
    projects: () => paths.map((p, i) => ({ id: String(i + 1), path: p, active: active === String(i + 1) })),
    selectProject: key => { selections++; if (!["1", "2"].includes(key)) return false; active = key; return true; },
    submit: (text, idempotencyKey) => {
      if (text === "拒绝的目录") throw new TelegramProjectError("该目录未授权。请使用 /projects 查看已授权目录。");
      return queue.submit({ text, idempotencyKey, source });
    },
  });
  await waitFor("commands, denial and successful task", () => telegram.sent.length === 6);
  assert.equal(active, "2"); assert.equal(selections, 2);
  assert.equal(f.executions.length, 1); assert.equal(f.executions[0].text, "正常任务");
  assert(telegram.sent.some(x => x.includes("1. D:\\workspace") && x.includes("2. D:\\blog")));
  assert(telegram.sent.some(x => x.includes("当前项目已切换为 D:\\blog")));
  assert(telegram.sent.some(x => x.includes("找不到这个已授权项目")));
  assert(telegram.sent.some(x => x.includes("该目录未授权")));
  assert.deepEqual(f.errors, []);
  assert(f.db.setting(`telegram:cursor:${botId}`).offset >= 405);
});

test("only fresh private text from the bound sender enqueues one task and returns its result", async (t) => {
  const f = await fixture(t);
  const queue = f.makeQueue();
  const accepted = message(108, "/run 检查配置");
  const telegram = fakeTelegram([[
    accepted,
    message(100, "stale", { date: now() - 300 }),
    message(101, "group", { chat: { id: Number(userId), type: "group" } }),
    message(102, "sender mismatch", { from: { id: 7654322, is_bot: false } }),
    message(103, "chat mismatch", { chat: { id: 7654322, type: "private" } }),
    message(104, "bot", { from: { id: Number(userId), is_bot: true } }),
    { update_id: 105, edited_message: message(105, "edit").message },
    message(106, undefined, { document: { file_id: "fixture" } }),
    message(107, "x".repeat(4097)),
    accepted,
  ]]);
  const bridge = f.makeBridge(telegram.client, queue);
  await waitFor("receipt and result", () => telegram.sent.length === 2);
  await waitFor("acknowledged offset", () => telegram.offsets.includes(109));
  const [request] = queue.list();
  assert.equal(f.executions.length, 1);
  assert.equal(request.text, "检查配置");
  assert.equal(request.idempotencyKey, `telegram:${botId}:${accepted.message.date}:108`);
  assert.deepEqual(request.source, source);
  assert.match(telegram.sent[0], new RegExp(`^已接收任务 ${request.id}`));
  assert.equal(telegram.sent[1], "完成：检查配置");
  assert.equal(f.notifications.pending("telegram").length, 0);
  await bridge.stop();
  assert.equal(telegram.inFlight(), 0, "Stopping the bridge aborts in-flight long polling");
});

test("a restart between durable enqueue and cursor advancement never executes the update again", async (t) => {
  const f = await fixture(t);
  let queue = f.makeQueue();
  const requestUpdate = message(23, "运行一次");
  const original = f.notifications.put.bind(f.notifications);
  let injected = false;
  f.notifications.put = (input) => {
    if (!injected && input.id.endsWith(":receipt")) {
      injected = true;
      throw new Error("fixture secret error text");
    }
    return original(input);
  };
  const before = fakeTelegram([[requestUpdate]]);
  const bridge = f.makeBridge(before.client, queue);
  await waitFor("request settled and poll receipt recovery required", () =>
    queue.list()[0]?.settledAt && f.errors.length > 0);
  assert.equal(f.db.setting(`telegram:cursor:${botId}`), undefined);
  await bridge.stop();
  queue.stop();
  assert(f.errors.every(text => !text.includes("fixture secret error text")));
  queue = f.makeQueue();
  const replay = fakeTelegram([[requestUpdate]]);
  f.makeBridge(replay.client, queue);
  await waitFor("cursor restored", () => replay.offsets.includes(24));
  await waitFor("replayed receipt delivered", () => replay.sent.some(text => text.startsWith("已接收任务")));
  assert.equal(queue.list().length, 1);
  assert.equal(f.executions.length, 1);
});

test("status queries and notifications remain scoped to this binding, including after replay", async (t) => {
  const f = await fixture(t);
  const queue = f.makeQueue(false);
  const mine = queue.submit({ text: "mine", source });
  const gui = queue.submit({ text: "desktop only", source: { channel: "gui" } });
  const old = queue.submit({ text: "previous binding", source: { ...source, bindingId: "test-previous-binding" } });
  const requests = [
    message(10, `/status ${mine.id}`),
    message(11, `/status ${gui.id}`),
    message(12, `/status ${old.id}`),
    message(13, "/help"),
  ];
  const initial = fakeTelegram([requests]);
  const bridge = f.makeBridge(initial.client, queue);
  await waitFor("status responses", () => initial.sent.length === 4);
  assert.equal(initial.sent[0], `任务 ${mine.id}\n状态：排队中`);
  assert.deepEqual(initial.sent.slice(1, 3), Array(2).fill("找不到这条 Telegram 会话的任务。"));
  assert.match(initial.sent[3], /使用 \/status/);
  await bridge.stop();
  // Recover a replayed status update after the status changed. The stored
  // receipt must remain authoritative and the cursor must still advance.
  f.db.sql.prepare("DELETE FROM settings WHERE key=?").run(`telegram:cursor:${botId}`);
  queue.start();
  await waitFor("completed request", () => queue.get(mine.id)?.settledAt);
  const replay = fakeTelegram([requests]);
  f.makeBridge(replay.client, queue);
  await waitFor("replayed status acknowledged", () => replay.offsets.includes(14));
  await waitFor("current binding reply", () => replay.sent.length === 1);
  assert.deepEqual(replay.sent, ["完成：mine"]);
  assert.equal(f.notifications.get(`telegram:${botId}:${requests[0].message.date}:10:receipt`).text, initial.sent[0]);
  assert.equal(f.notifications.get(`reply:${old.id}`).ackedAt, undefined);
});

test("delivery resumes at the saved chunk, preserves Unicode and skips old-channel outbox rows", async (t) => {
  const f = await fixture(t);
  const queue = f.makeQueue(false);
  for (let i = 0; i < 25; i++) f.notifications.put({
    id: `legacy-${i}`, kind: "job", text: "old text", source: { channel: "telegram", chatId: userId },
  });
  f.notifications.put({ id: "foreign", kind: "job", text: "foreign text",
    source: { ...source, chatId: "999", bindingId: "other-owner-binding" } });
  const original = "x".repeat(3499) + "😀" + "y".repeat(3800);
  f.notifications.put({ id: "job:unicode", kind: "job", text: original, source });
  let attempts = 0;
  const before = fakeTelegram([], { onSend: () => {
    if (++attempts === 2) throw new Error("secret example transport failure");
  } });
  const bridge = f.makeBridge(before.client, queue);
  await waitFor("partially delivered reply", () => f.errors.length > 0);
  assert.equal(before.sent.length, 1);
  assert.equal(before.sent[0], "x".repeat(3499));
  assert.equal(f.notifications.get("job:unicode").ackedAt, undefined);
  await bridge.stop();
  const restarted = fakeTelegram();
  f.makeBridge(restarted.client, queue);
  await waitFor("resume after first acknowledged chunk", () => f.notifications.get("job:unicode").ackedAt);
  assert.equal(before.sent.concat(restarted.sent).join(""), original);
  assert(restarted.sent[0].startsWith("😀"));
  assert(restarted.sent.every(part => part.length <= 3500));
  assert.equal(f.notifications.pending("telegram", 50).length, 26);
  assert(f.errors.every(text => !text.includes("secret example")));
});

test("a stale offset does not acknowledge a new lower update ID after a long idle period", async (t) => {
  const f = await fixture(t);
  const queue = f.makeQueue(false);
  f.db.setSetting(`telegram:cursor:${botId}`, { offset: 9000, updatedAt: Date.now() - 7 * 24 * 3600 * 1000 });
  const telegram = fakeTelegram([[message(25, "新任务")]]);
  f.makeBridge(telegram.client, queue);
  await waitFor("lower update id processed", () => telegram.offsets.includes(26));
  assert.equal(telegram.offsets[0], undefined);
  assert.equal(queue.list()[0].text, "新任务");
});

test("whitespace-only chunks are skipped so later outbox records can be delivered", async (t) => {
  const f = await fixture(t);
  const queue = f.makeQueue(false);
  const content = "开头" + "\n".repeat(10000) + "结尾";
  f.notifications.put({ id: "job:whitespace", kind: "job", text: content, source });
  f.notifications.put({ id: "job:later", kind: "job", text: "下一个结果", source });
  const telegram = fakeTelegram([], {
    onSend(text) { assert(text.trim(), "Telegram rejects all-whitespace messages"); },
  });
  f.makeBridge(telegram.client, queue);
  await waitFor("both notifications acknowledged", () => f.notifications.get("job:later").ackedAt);
  assert.deepEqual(telegram.sent.map(text => text.trim()), ["开头", "结尾", "下一个结果"]);
  assert.equal(f.errors.length, 0);
});
