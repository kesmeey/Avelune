import test from "node:test";
import assert from "node:assert/strict";
import { inspect } from "node:util";
import { createServer } from "node:http";
import { getGlobalDispatcher, ProxyAgent } from "undici";
import { TelegramApiError, TelegramBotClient, telegramBotId, normalizeTelegramProxyUrl } from "../src/telegram-client.ts";

const token = "123456:" + "aB_1-".repeat(7);
const signal = () => new AbortController().signal;

test("Telegram validates bot credentials without exposing them through diagnostics", () => {
  assert.equal(telegramBotId(token), "123456");
  for (const value of ["", "000001:" + token.split(":")[1], token + "\n", " " + token, token + "/x", "9:short", "9999999999999999:" + token.split(":")[1]]) {
    assert.throws(() => telegramBotId(value), { message: "Telegram Bot Token 格式无效" });
  }
  const client = new TelegramBotClient(token);
  assert(!inspect(client, { showHidden: true }).includes(token));
  assert(!JSON.stringify(client).includes(token));
});

test("Telegram proxy configuration only permits literal loopback HTTP endpoints and errors suppress input", () => {
  assert.equal(normalizeTelegramProxyUrl(undefined), undefined);
  for (const [input, expected] of [
    ["http://127.0.0.1:7890", "http://127.0.0.1:7890"],
    ["http://localhost:80/", "http://localhost:80"],
    ["http://[::1]:65535", "http://[::1]:65535"],
  ]) assert.equal(normalizeTelegramProxyUrl(input), expected);
  const sensitive = "proxy-password-123";
  for (const value of [
    null, {}, true, 7890, "", " http://127.0.0.1:7890", "http://127.0.0.1:7890\n",
    "https://127.0.0.1:7890", "socks5://127.0.0.1:7890", "http://127.0.0.1",
    "http://127.0.0.1:0", "http://127.0.0.1:65536", "http://127.1:7890",
    "http://2130706433:7890", "http://0x7f000001:7890", "http://192.168.1.1:7890",
    "http://example.com:7890", "http://localhost.example.com:7890",
    "http://[::ffff:127.0.0.1]:7890", "http://127.0.0.1:7890/a",
    "http://127.0.0.1:7890/../", "http://127.0.0.1:7890?secret=" + sensitive,
    "http://127.0.0.1:7890#" + sensitive,
    "http://user:" + sensitive + "@127.0.0.1:7890",
  ]) {
    assert.throws(() => normalizeTelegramProxyUrl(value), error => {
      assert.equal(error.message, "Telegram 代理必须是带有效端口的本机 HTTP 地址，不得包含凭据、路径或查询参数");
      assert(!inspect(error).includes(sensitive));
      return true;
    });
    assert.throws(() => new TelegramBotClient(token, fetch, value));
  }
});

test("a Telegram proxy dispatcher is scoped to its client and destroyed on close", async () => {
  const originalFetch = globalThis.fetch;
  const originalDispatcher = getGlobalDispatcher();
  let proxyDispatcher;
  const proxied = new TelegramBotClient(token, async (_target, options) => {
    assert(options.dispatcher instanceof ProxyAgent);
    if (proxyDispatcher) assert.equal(options.dispatcher, proxyDispatcher);
    proxyDispatcher = options.dispatcher;
    const isMessage = Object.hasOwn(JSON.parse(options.body), "chat_id");
    return Response.json({ ok: true, result: isMessage ? { message_id: 1, chat: { id: 42 } } : [] });
  }, "http://127.0.0.1:7890");
  try {
    await proxied.getUpdates(undefined, 0, signal());
    await proxied.sendMessage("42", "proxy check", signal());
    const direct = new TelegramBotClient(token, async (_target, options) => {
      assert(!Object.hasOwn(options, "dispatcher"));
      return Response.json({ ok: true, result: [] });
    });
    await direct.getUpdates(undefined, 0, signal());
    await direct.close();
    assert.equal(globalThis.fetch, originalFetch);
    assert.equal(getGlobalDispatcher(), originalDispatcher);
    assert(!inspect(proxied, { showHidden: true }).includes(token));
  } finally {
    await proxied.close();
  }
  assert.equal(proxyDispatcher.destroyed, true);
  await proxied.close();
});

test("the configured proxy reaches CONNECT using the matching undici fetch protocol", async () => {
  const hosts = [];
  const server = createServer();
  server.on("connect", (request, socket) => {
    hosts.push(request.url);
    socket.end("HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const client = new TelegramBotClient(token, undefined, `http://127.0.0.1:${server.address().port}`);
  try {
    await assert.rejects(client.getUpdates(undefined, 0, AbortSignal.timeout(2500)), error => {
      assert(error instanceof TelegramApiError);
      assert(!inspect(error).includes(token));
      return true;
    });
    assert.deepEqual(hosts, ["api.telegram.org:443"]);
  } finally {
    await client.close();
    await new Promise(resolve => server.close(resolve));
  }
});

test("polling uses only the fixed Telegram API, caps updates, and preserves an unset cursor", async () => {
  const calls = [];
  const updates = [{ update_id: 19, message: { text: "status" } }];
  const client = new TelegramBotClient(token, async (target, options) => {
    calls.push({ target, options, payload: JSON.parse(options.body) });
    return Response.json({ ok: true, result: updates });
  });
  assert.deepEqual(await client.getUpdates(undefined, 25, signal()), updates);
  assert.deepEqual(await client.getUpdates(20, 1, signal()), updates);
  assert.deepEqual(calls.map(x => x.payload), [
    { timeout: 25, allowed_updates: ["message", "callback_query"], limit: 20 },
    { offset: 20, timeout: 1, allowed_updates: ["message", "callback_query"], limit: 20 },
  ]);
  for (const { target, options } of calls) {
    assert.equal(target, `https://api.telegram.org/bot${token}/getUpdates`);
    assert.equal(options.method, "POST");
    assert.equal(options.headers["content-type"], "application/json");
    assert.equal(options.redirect, "error");
    assert(options.signal instanceof AbortSignal);
  }
  await assert.rejects(client.getUpdates(-1, 1, signal()), /偏移量/);
  await assert.rejects(client.getUpdates(20, 51, signal()), /时限/);
  assert.equal(calls.length, 2);
});

test("messages are sent as plain text with previews disabled and replies must identify the intended private chat", async () => {
  const text = "《测试通过》 🙂 [原始文本] https://example.com";
  let calls = 0;
  const client = new TelegramBotClient(token, async (target, options) => {
    calls++;
    assert.equal(target, `https://api.telegram.org/bot${token}/sendMessage`);
    assert.deepEqual(JSON.parse(options.body), {
      chat_id: "42", text,
      link_preview_options: { is_disabled: true },
    });
    return Response.json({ ok: true, result: { message_id: calls, chat: { id: calls === 1 ? 42 : 84 } } });
  });
  await client.sendMessage("42", text, signal());
  await assert.rejects(client.sendMessage("42", text, signal()), TelegramApiError);
  await assert.rejects(client.sendMessage("-42", text, signal()), /私聊/);
  await assert.rejects(client.sendMessage("42\n", text, signal()), /私聊/);
  await assert.rejects(client.sendMessage("42", " ".repeat(3), signal()), /长度/);
  await assert.rejects(client.sendMessage("42", "x".repeat(4097), signal()), /长度/);
  assert.equal(calls, 2);
});

test("Telegram distinguishes permanent denial, rate limits, and transient failures while suppressing remote error text", async () => {
  const rawDescription = "remote response echo: " + token;
  const scenarios = [
    [() => Response.json({ ok: false, error_code: 403, description: rawDescription }, { status: 403 }), { status: 403, permanent: true }],
    [() => new Response(rawDescription, { status: 401 }), { status: 401, permanent: true }],
    [() => Response.json({ ok: false, error_code: 409, description: rawDescription }), { status: 409, permanent: true }],
    [() => Response.json({ ok: false, error_code: 429, description: rawDescription, parameters: { retry_after: 5000 } }, { status: 429 }), { status: 429, permanent: false, retry: 300000 }],
    [() => new Response(rawDescription, { status: 429, headers: { "retry-after": "7" } }), { status: 429, permanent: false, retry: 7000 }],
    [() => Response.json({ ok: false, error_code: 503, description: rawDescription }, { status: 503 }), { status: 503, permanent: false }],
  ];
  for (const [reply, expected] of scenarios) {
    await assert.rejects(new TelegramBotClient(token, async () => reply()).getUpdates(20, 1, signal()), error => {
      assert(error instanceof TelegramApiError);
      assert.equal(error.operation, "getUpdates");
      assert.equal(error.statusCode, expected.status);
      assert.equal(error.permanent, expected.permanent);
      assert.equal(error.retryAfterMs, expected.retry);
      assert(!inspect(error).includes(token));
      assert(!inspect(error).includes("remote response echo"));
      assert.equal(error.cause, undefined);
      return true;
    });
  }
});

test("polling rejects malformed success envelopes and an unbounded list", async () => {
  for (const response of [
    () => new Response("not JSON"),
    () => Response.json({ result: [] }),
    () => Response.json({ ok: true }),
    () => Response.json({ ok: true, result: {} }),
    () => Response.json({ ok: true, result: Array.from({ length: 21 }, () => ({})) }),
  ]) {
    const client = new TelegramBotClient(token, async () => response());
    await assert.rejects(client.getUpdates(undefined, 1, signal()), error => error instanceof TelegramApiError && !error.permanent);
  }
});

test("oversized streamed response is cancelled even without a declared content length", async () => {
  let cancelled = false;
  const response = new Response(new ReadableStream({
    start(controller) { controller.enqueue(new Uint8Array(129 * 1024)); },
    cancel() { cancelled = true; },
  }));
  const client = new TelegramBotClient(token, async () => response);
  await assert.rejects(client.sendMessage("42", "status", signal()), TelegramApiError);
  assert.equal(cancelled, true);
});

test("outbound failures and caller cancellation do not retain the raw credential-bearing URL", async () => {
  const network = new TelegramBotClient(token, async url => { throw new TypeError(`failed at ${url}`); });
  await assert.rejects(network.getUpdates(12, 1, signal()), error => {
    assert(error instanceof TelegramApiError && !error.permanent);
    assert(!inspect(error).includes(token));
    assert.equal(error.cause, undefined);
    return true;
  });

  let cancelledBody = false;
  let bodyRead;
  const reading = new Promise(resolve => { bodyRead = resolve; });
  const client = new TelegramBotClient(token, async () => new Response(new ReadableStream({
    pull() { bodyRead(); },
    cancel() { cancelledBody = true; },
  }, { highWaterMark: 0 })));
  const controller = new AbortController();
  const update = client.getUpdates(undefined, 25, controller.signal);
  await reading;
  controller.abort(new Error(token));
  await assert.rejects(update, error => error.name === "AbortError" && !inspect(error).includes(token));
  assert(cancelledBody);
});
