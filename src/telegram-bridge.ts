import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import type { AppDatabase } from "./database.ts";
import type { NotificationRecord, NotificationStore } from "./notifications.ts";
import type { ReplySource } from "./protocol.ts";
import type { ConversationRequest } from "./requests.ts";
import { TelegramApiError, type TelegramBotClient } from "./telegram-client.ts";
import { TelegramProjectError } from "./telegram-projects.ts";

export interface TelegramBridgeOptions {
  database: AppDatabase;
  notifications: NotificationStore;
  client: Pick<TelegramBotClient, "getUpdates" | "sendMessage"> & {
    answerCallbackQuery?: TelegramBotClient["answerCallbackQuery"];
    close?: () => Promise<void>;
  };
  botId: string;
  userId: string;
  bindingId: string;
  submit: (text: string, idempotencyKey: string) => ConversationRequest;
  status: (id: string) => ConversationRequest | undefined;
  projects?: () => Array<{ id: string; path: string; active: boolean }>;
  selectProject?: (key: string) => boolean;
  onFastPath?: (command: { kind: "note" | "ask" | "brief" | "watch"; text: string; key: string }) => Promise<string | { text?: string; replyMarkup?: Record<string, unknown> } | void> | string | { text?: string; replyMarkup?: Record<string, unknown> } | void;
  onCallbackQuery?: (data: string, callbackId: string) => Promise<string | void> | string | void;
  onError?: (message: string) => void;
}

type TelegramSource = Extract<ReplySource, { channel: "telegram" }>;
type Cursor = { offset: number; updatedAt: number };
type Update = { id: number; message?: Record<string, unknown>; callbackQuery?: Record<string, unknown> };

const pollTimeoutSeconds = 25;
const notificationPollMs = 400;
const maxMessageLength = 4096;
const maxPartLength = 3500;
const maxReplyLength = 12000;
// Telegram retains pending updates for at most 24 hours. Release the saved
// offset well before the next update ID can be randomized after a week idle.
const expireOffsetMs = 48 * 60 * 60 * 1000;
const help = "直接发送任务，或使用 /run <任务>。使用 /status <任务编号> 查询状态。\n/projects 查看已授权项目，/project <编号> 切换当前项目。\n个人助理快路径：/note <备忘>（或“记一下 …”）、/ask <问题>、/watch <关注内容>、/brief（今日早报）。";
const statusText: Record<ConversationRequest["status"], string> = {
  queued: "排队中",
  running: "执行中",
  completed: "已完成",
  failed: "失败",
  cancelled: "已取消",
};

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined;
}

function positiveId(value: string): boolean {
  return /^[1-9][0-9]{0,15}$/.test(value) &&
    Number(value) < 2 ** 52 && String(Number(value)) === value;
}

function update(value: unknown): Update | undefined {
  const item = record(value);
  const id = item?.update_id;
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 0 || id >= Number.MAX_SAFE_INTEGER)
    return undefined;
  return {
    id,
    message: record(item?.message),
    callbackQuery: record(item?.callback_query),
  };
}

function safeBoundary(text: string, proposed: number): number {
  const code = text.charCodeAt(proposed - 1);
  return proposed < text.length && code >= 0xd800 && code <= 0xdbff ? proposed - 1 : proposed;
}

function replyParts(text: string): string[] {
  const suffix = "\n\n（消息过长，完整结果请见本机工作台。）";
  const reply = text.length > maxReplyLength
    ? text.slice(0, safeBoundary(text, maxReplyLength - suffix.length)) + suffix
    : text;
  const parts = [];
  let begin = 0;
  while (begin < reply.length) {
    const end = safeBoundary(reply, Math.min(begin + maxPartLength, reply.length));
    const part = reply.slice(begin, end);
    // sendMessage requires nonblank text. Large fenced logs may contain a
    // full whitespace segment between useful chunks.
    if (part.trim()) parts.push(part);
    begin = end;
  }
  return parts;
}

function backoff(error: unknown, failures: number): number {
  if (error instanceof TelegramApiError) {
    if (error.retryAfterMs !== undefined) return error.retryAfterMs;
    if (error.permanent) return 30000;
  }
  return Math.min(30000, 1000 * 2 ** Math.min(failures - 1, 5));
}

async function pause(ms: number, signal: AbortSignal): Promise<void> {
  try {
    await sleep(ms, undefined, { signal, ref: false });
  } catch (error) {
    if (!signal.aborted) throw error;
  }
}

/**
 * Private Telegram ingress using the existing request queue and durable outbox.
 * The local owner binding is decided at startup, before any update is read.
 */
export class TelegramBridge {
  private readonly options: TelegramBridgeOptions;
  private readonly cursorKey: string;
  private readonly bindingKey: string;
  private readonly source: TelegramSource;
  private controller?: AbortController;
  private work?: Promise<void>;

  constructor(options: TelegramBridgeOptions) {
    if (!positiveId(options.botId) || !positiveId(options.userId) ||
      !/^[a-zA-Z0-9_-]{16,128}$/.test(options.bindingId))
      throw new Error("Telegram 私聊绑定配置无效");
    this.options = options;
    this.cursorKey = `telegram:cursor:${options.botId}`;
    this.bindingKey = `telegram:binding:${options.botId}`;
    this.source = { channel: "telegram", chatId: options.userId, bindingId: options.bindingId };
  }

  start(): void {
    if (this.work) return;
    const { database, bindingId } = this.options;
    const previous = record(database.setting<unknown>(this.bindingKey));
    let activatedAt: number;
    if (previous?.id === bindingId && typeof previous.activatedAt === "number" &&
      Number.isSafeInteger(previous.activatedAt) && previous.activatedAt > 0) {
      activatedAt = previous.activatedAt;
    } else {
      // Skip older messages when a bot is enabled or the owner binding changes.
      activatedAt = Math.floor(Date.now() / 1000);
      database.setSetting(this.bindingKey, { id: bindingId, activatedAt });
    }
    this.controller = new AbortController();
    const signal = this.controller.signal;
    this.work = Promise.all([this.poll(activatedAt, signal), this.deliver(signal)]).then(() => {});
  }

  async stop(): Promise<void> {
    this.controller?.abort();
    const work = this.work;
    try { await work; }
    finally {
      await this.options.client.close?.();
      if (this.work === work) {
        this.controller = undefined;
        this.work = undefined;
      }
    }
  }

  private owns(source: ReplySource): boolean {
    return source.channel === "telegram" && source.chatId === this.source.chatId &&
      source.bindingId === this.source.bindingId && source.threadId === undefined;
  }

  private info(text: string, id: string, meta?: Record<string, unknown>): void {
    this.options.notifications.put({ id, source: this.source, kind: "attention", text, ...(meta ? { meta } : {}) });
  }

  private async receiveCallback(item: Update, activatedAt: number, signal: AbortSignal): Promise<void> {
    const cb = item.callbackQuery;
    if (!cb) return;
    const cbId = typeof cb.id === "string" ? cb.id : "";
    const from = record(cb.from);
    const message = record(cb.message);
    const chat = record(message?.chat);
    const date = message?.date;
    const data = typeof cb.data === "string" ? cb.data.trim() : "";
    if (!cbId || !data || data.length > 256 ||
      chat?.type !== "private" || typeof chat.id !== "number" || String(chat.id) !== this.source.chatId ||
      typeof from?.id !== "number" || String(from.id) !== this.source.chatId || from.is_bot !== false ||
      (typeof date === "number" && Number.isSafeInteger(date) && date < activatedAt))
      return;
    const dedupeKey = `telegram:cb:${this.options.botId}:${item.id}`;
    if (this.options.database.setting<boolean>(dedupeKey)) return;
    let ackText = "已记录反馈";
    if (this.options.onCallbackQuery) {
      const reply = await this.options.onCallbackQuery(data, cbId);
      if (typeof reply === "string" && reply.trim()) ackText = reply.trim();
    }
    this.options.database.setSetting(dedupeKey, true);
    await this.options.client.answerCallbackQuery?.(cbId, ackText, signal);
  }

  private async receive(item: Update, activatedAt: number): Promise<void> {
    const message = item.message;
    const from = record(message?.from);
    const chat = record(message?.chat);
    const date = message?.date;
    if (chat?.type !== "private" || typeof chat.id !== "number" || String(chat.id) !== this.source.chatId ||
      typeof from?.id !== "number" || String(from.id) !== this.source.chatId || from.is_bot !== false ||
      typeof date !== "number" || !Number.isSafeInteger(date) || date < activatedAt ||
      typeof message?.text !== "string")
      return;
    const text = message.text.trim();
    const key = `telegram:${this.options.botId}:${date}:${item.id}`;
    const receipt = `${key}:receipt`;
    if (!text || text.length > maxMessageLength || text.includes("\0")) return;
    // A crash may replay the update after its receipt committed. In particular,
    // a later /status answer could differ and conflict with the stored receipt.
    if (this.options.notifications.get(receipt)) return;
    if (text === "/help" || text === "/start") {
      this.info(help, receipt);
      return;
    }
    if (this.options.onFastPath) {
      const noteCmd = /^\/note\s+([\s\S]+)$/.exec(text) ?? /^(?:记一下|备忘)[:：\s]\s*([\s\S]+)$/.exec(text);
      const askCmd = /^\/(?:ask|recall)\s+([\s\S]+)$/.exec(text);
      const watchCmd = /^\/watch\s+([\s\S]+)$/.exec(text) ?? /^(?:提醒我关注|我很想看|真想看)[:：\s]?\s*([\s\S]+)$/.exec(text);
      const briefCmd = /^\/brief(?:\s+[\s\S]*)?$/.test(text);
      if (noteCmd || askCmd || watchCmd || briefCmd) {
        const fastKey = `telegram:fast:${this.options.botId}:${date}:${item.id}`;
        if (this.options.database.setting<boolean>(fastKey)) return;
        const fast = noteCmd
          ? { kind: "note" as const, text: noteCmd[1].trim(), key }
          : askCmd
            ? { kind: "ask" as const, text: askCmd[1].trim(), key }
            : watchCmd
              ? { kind: "watch" as const, text: watchCmd[1].trim(), key }
              : { kind: "brief" as const, text: "", key };
        const reply = await this.options.onFastPath(fast);
        this.options.database.setSetting(fastKey, true);
        if (typeof reply === "string" && reply.trim()) {
          this.info(reply.trim(), receipt);
        } else if (reply && typeof reply === "object" && typeof reply.text === "string" && reply.text.trim()) {
          this.info(
            reply.text.trim(),
            receipt,
            reply.replyMarkup ? { replyMarkup: reply.replyMarkup } : undefined,
          );
        }
        return;
      }
    }
    if (text === "/projects") {
      const projects = this.options.projects?.() ?? [];
      this.info(projects.length
        ? "已授权项目\n" + projects.map(project => `${project.active ? "当前 → " : ""}${project.id}. ${project.path}`).join("\n") + "\n发送 /project <编号> 切换项目，也可在任务开头写已授权目录。"
        : "当前桥接尚未提供项目列表。", receipt);
      return;
    }
    const projectMatch = /^\/project\s+([^\r\n]+)$/.exec(text);
    if (projectMatch) {
      try {
        if (!this.options.selectProject?.(projectMatch[1].trim())) {
          this.info("找不到这个已授权项目。发送 /projects 查看目录与编号。", receipt);
          return;
        }
        const active = this.options.projects?.().find(project => project.active);
        this.info(`当前项目已切换为 ${active?.path ?? "已选项目"}。`, receipt);
      } catch (error) {
        if (!(error instanceof TelegramProjectError)) throw error;
        this.info(error.message, receipt);
      }
      return;
    }
    const statusMatch = /^\/status\s+([a-f0-9-]{36})$/i.exec(text);
    if (statusMatch) {
      const result = this.options.status(statusMatch[1].toLowerCase());
      this.info(result && this.owns(result.source)
        ? `任务 ${result.id}\n状态：${statusText[result.status]}`
        : "找不到这条 Telegram 会话的任务。", receipt);
      return;
    }
    const run = /^\/run\s+([\s\S]+)$/.exec(text);
    if (text.startsWith("/") && !run) {
      this.info(help, receipt);
      return;
    }
    const taskText = run ? run[1].trim() : text;
    if (this.options.projects && this.options.selectProject) {
      const projects = this.options.projects();
      const lower = taskText.toLowerCase();
      const matched = projects.filter((p) => {
        const base = p.path.split(/[/\\]/).filter(Boolean).pop()?.toLowerCase() ?? "";
        return base.length >= 3 && lower.includes(base);
      });
      if (matched.length === 1 && !matched[0].active) {
        try {
          this.options.selectProject(matched[0].id);
        } catch {
          // Ignore auto-route failure and let submit validate scope.
        }
      }
    }
    let request: ConversationRequest;
    try { request = this.options.submit(taskText, key); }
    catch (error) {
      if (!(error instanceof TelegramProjectError)) throw error;
      this.info(error.message, receipt);
      return;
    }
    if (!this.owns(request.source))
      throw new Error("Telegram 任务回执与当前绑定不一致");
    this.info(`已接收任务 ${request.id}${request.projectPath ? `\n项目：${request.projectPath}` : ""}\n使用 /status ${request.id} 查询进度。`, receipt);
  }

  private report(message: string): void {
    // Network errors may contain a credential-bearing URL. Log fixed text only.
    try { this.options.onError?.(message); } catch { /* Logging must not stop the bridge. */ }
  }

  private async poll(activatedAt: number, signal: AbortSignal): Promise<void> {
    const { database, client } = this.options;
    let failures = 0;
    while (!signal.aborted) {
      try {
        const cursor = database.setting<Cursor>(this.cursorKey);
        let offset = cursor && Date.now() - cursor.updatedAt < expireOffsetMs ? cursor.offset : undefined;
        const updates = (await client.getUpdates(offset, pollTimeoutSeconds, signal)).map(update)
          .filter((item): item is Update => item !== undefined)
          .sort((a, b) => a.id - b.id);
        let advanced = false;
        for (const item of updates) {
          signal.throwIfAborted();
          if (offset !== undefined && item.id < offset) continue;
          // Queue receipt creation is idempotent. Advance only after both the
          // request and its receipt are durable, even if the app stops mid-batch.
          if (item.callbackQuery) await this.receiveCallback(item, activatedAt, signal);
          if (item.message) await this.receive(item, activatedAt);
          offset = item.id + 1;
          database.setSetting(this.cursorKey, { offset, updatedAt: Date.now() });
          advanced = true;
        }
        failures = 0;
        if (!advanced) await pause(notificationPollMs, signal);
      } catch (error) {
        if (signal.aborted) break;
        const status = error instanceof TelegramApiError && error.statusCode ? `（${error.statusCode}）` : "";
        this.report(`Telegram 收消息遇到错误${status}，将重试。`);
        await pause(backoff(error, ++failures), signal);
      }
    }
  }

  private async send(notification: NotificationRecord, signal: AbortSignal): Promise<void> {
    const { database, client, notifications, bindingId } = this.options;
    const reply = replyParts(notification.text.trim() || "（本轮没有输出）");
    const id = createHash("sha256").update(notification.id).digest("hex");
    const progressKey = `telegram:delivery:${bindingId}:${id}`;
    const index = database.setting<number>(progressKey) ?? 0;
    for (let part = index; part < reply.length; part++) {
      signal.throwIfAborted();
      const isLast = part === reply.length - 1;
      const replyMarkup = isLast ? notification.meta?.replyMarkup : undefined;
      await client.sendMessage(
        this.source.chatId,
        reply[part],
        signal,
        replyMarkup !== undefined ? { replyMarkup } : undefined,
      );
      database.setSetting(progressKey, part + 1);
    }
    notifications.ack(notification.id);
    database.sql.prepare("DELETE FROM settings WHERE key=?").run(progressKey);
  }

  private async deliver(signal: AbortSignal): Promise<void> {
    const { notifications } = this.options;
    let failures = 0;
    while (!signal.aborted) {
      try {
        // Filter all candidates before taking a bounded batch: old channel rows
        // have no binding ID and must not block current deliveries.
        const pending = notifications.pending("telegram", Number.MAX_SAFE_INTEGER)
          .filter((notification) => this.owns(notification.source)).slice(0, 10);
        for (const notification of pending) await this.send(notification, signal);
        failures = 0;
        await pause(notificationPollMs, signal);
      } catch (error) {
        if (signal.aborted) break;
        const status = error instanceof TelegramApiError && error.statusCode ? `（${error.statusCode}）` : "";
        this.report(`Telegram 回复投递遇到错误${status}，已保留待发送记录。`);
        await pause(backoff(error, ++failures), signal);
      }
    }
  }
}
