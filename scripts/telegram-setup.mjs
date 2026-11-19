import { randomBytes } from "node:crypto";
import path from "node:path";
import { createInterface } from "node:readline";
import { Writable } from "node:stream";
import { existsSync, readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { acquireInstance } from "../app/runtime.mjs";
import { TELEGRAM_CREDENTIAL_REF } from "../src/config.ts";
import { CredentialStore } from "../src/credential-store.ts";
import { TelegramApiError, TelegramBotClient, telegramBotId } from "../src/telegram-client.ts";

const root = path.resolve(import.meta.dirname, "..");

class SetupError extends Error {}

async function hiddenToken() {
  if (!process.stdin.isTTY || !process.stderr.isTTY)
    throw new SetupError("请在本机交互式终端中输入 BotFather 提供的 Token");
  // Keep terminal line editing and Ctrl+C support while discarding every redraw.
  const mutedOutput = new Writable({ write(_chunk, _encoding, done) { done(); } });
  const terminal = createInterface({ input: process.stdin, output: mutedOutput, terminal: true, historySize: 0 });
  process.stderr.write("请输入 Telegram Bot Token（输入隐藏）\n> ");
  try {
    return await new Promise((resolve, reject) => {
      terminal.once("close", () => reject(new SetupError("已取消录入")));
      terminal.once("SIGINT", () => terminal.close());
      terminal.question("", (value) => resolve(value.trim()));
    });
  } finally {
    terminal.close();
    process.stderr.write("\n");
  }
}

function privateSender(update, challenge) {
  const message = update?.message;
  if (
    message?.chat?.type !== "private" || message.from?.is_bot !== false ||
    typeof message.text !== "string" || message.text.trim() !== challenge
  )
    return undefined;
  const id = message.from.id;
  if (!Number.isSafeInteger(id) || id <= 0 || id >= 2 ** 52 || message.chat.id !== id) return undefined;
  return String(id);
}

async function identify() {
  // Both applications acquire the same local lock before calling getUpdates.
  const lease = await acquireInstance(root, "main");
  if (!lease) throw new SetupError("请先停止 Personal Agent，再运行 Telegram 用户识别");
  let client;
  try {
    const store = new CredentialStore(path.join(root, "data", "secrets"));
    if (!store.has(TELEGRAM_CREDENTIAL_REF)) throw new SetupError("请先保存 Telegram Bot Token");
    const configFile = path.join(root, "config.json");
    const proxyUrl = existsSync(configFile)
      ? JSON.parse(readFileSync(configFile, "utf8")).telegramBridge?.proxyUrl : undefined;
    client = new TelegramBotClient(store.get(TELEGRAM_CREDENTIAL_REF), undefined, proxyUrl);
    const challenge = "/bind " + randomBytes(16).toString("base64url");
    console.log("请在 90 秒内私聊你的 Bot，发送这条完整消息：\n" + challenge);
    const deadline = AbortSignal.timeout(90_000);
    let retryDelayMs = 500;
    let lastApiError;
    try {
      while (!deadline.aborted) {
        // No offset is sent. This probe does not acknowledge pending bot messages.
        let updates;
        try {
          updates = await client.getUpdates(undefined, 15, deadline);
          retryDelayMs = 500;
        } catch (error) {
          if (!(error instanceof TelegramApiError) || error.permanent) throw error;
          lastApiError = error;
          console.error(`${error.message}；将在 ${Math.ceil(retryDelayMs / 1000)} 秒后重试`);
          await delay(Math.min(error.retryAfterMs ?? retryDelayMs, 90_000), undefined, { signal: deadline });
          retryDelayMs = Math.min(retryDelayMs * 2, 5000);
          continue;
        }
        for (const update of updates) {
          const userId = privateSender(update, challenge);
          if (userId) {
            console.log(`Telegram userId 为 ${userId}。将它填入本机 config.json 的 telegramBridge.userId。`);
            return;
          }
        }
        await delay(750, undefined, { signal: deadline });
      }
    } catch (error) {
      if (!deadline.aborted) throw error;
    }
    throw new SetupError(`识别已超时。请确认验证码已发送到正确的私聊。${lastApiError ? `最后一次 Telegram 状态：${lastApiError.message}。` : ""}若旧 Bot 积压大量待处理消息，可使用新建的专用 Bot`);
  } finally {
    try { await client?.close(); }
    finally { await lease.release(); }
  }
}

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === "--help") {
    console.log("npm run telegram:setup 会隐藏录入并加密保存 Bot Token。加上 -- --identify 可取得私聊用户 ID。");
    return;
  }
  if (args.length === 1 && args[0] === "--identify") return identify();
  if (args.length) throw new SetupError("参数无效。请运行 npm run telegram:setup -- --help");
  const token = await hiddenToken();
  try { telegramBotId(token); } catch { throw new SetupError("Bot Token 格式无效，请检查 BotFather 提供的值"); }
  const store = new CredentialStore(path.join(root, "data", "secrets"));
  const reference = store.put(TELEGRAM_CREDENTIAL_REF.slice("credential:".length), token);
  console.log(`已保存加密凭据 ${reference}。`);
}

try {
  await main();
} catch (error) {
  console.error(error instanceof SetupError || error instanceof TelegramApiError ? error.message :
    "Telegram 设置未完成。请检查本机网络、代理或凭据后重试。");
  process.exitCode = 1;
}
