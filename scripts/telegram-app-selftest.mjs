import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { createServer } from "node:http";
import os from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { CredentialStore } from "../src/credential-store.ts";

const project = path.resolve(import.meta.dirname, "..");
const token = "123456:" + "fixture".repeat(5);
const userId = 1234500001;
const allowedText = "核对这个项目的只读状态";

function listen(server) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve(server.address().port));
  });
}
const close = server => new Promise(resolve => server.close(resolve));
async function waitFor(read, errorMessage) {
  for (let attempt = 0; attempt < 140; attempt++) {
    const result = await read();
    if (result) return result;
    await delay(100);
  }
  throw new Error(errorMessage());
}

test("Telegram private chat queues a scoped main-service run and returns its reply", { timeout: 60000 }, async () => {
  const parent = fs.realpathSync(os.tmpdir());
  const root = fs.mkdtempSync(path.join(parent, "pa-tg-app-"));
  const workspace = path.join(root, "workspace"), other = path.join(root, "another-project"), blog = path.join(root, "blog-project");
  const events = [], sent = [], prompts = [], wireErrors = [];
  let polls = 0;
  const modelReply = "这是模拟 Agent 根据本轮任务返回的只读检查结果。";
  const upstream = createServer(async (req, res) => {
    try {
      assert.equal(req.method, "POST");
      const buffers = [];
      for await (const chunk of req) buffers.push(chunk);
      const body = JSON.parse(Buffer.concat(buffers));
      if (req.url === "/telegram/getUpdates") {
        polls++;
        assert(body.allowed_updates.includes("message"));
        const visible = events.filter(event => body.offset === undefined || event.update_id >= body.offset);
        if (!visible.length) await delay(100);
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ ok: true, result: visible }));
      } else if (req.url === "/telegram/sendMessage") {
        assert.equal(String(body.chat_id), String(userId));
        sent.push(body.text);
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ ok: true, result: { message_id: sent.length, chat: { id: userId } } }));
      } else {
        assert.equal(req.url, "/v1/chat/completions");
        const prompt = JSON.stringify(body.messages);
        prompts.push(prompt);
        const content = prompt.includes("从用户原始输入提取") ? "[]" : modelReply;
        const event = (delta, reason) => ({ id: "tg-model-" + prompts.length, model: "stub", choices: [{ index: 0, delta, finish_reason: reason }] });
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.write(`data: ${JSON.stringify(event({ role: "assistant", content }, null))}\n\n`);
        const finished = { ...event({}, "stop"), usage: { prompt_tokens: 20, completion_tokens: 8, total_tokens: 28 } };
        res.end(`data: ${JSON.stringify(finished)}\n\ndata: [DONE]\n\n`);
      }
    } catch (error) {
      wireErrors.push(error.message);
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: false }));
    }
  });
  let child, closed, api;
  let log = "";
  try {
    const upstreamPort = await listen(upstream);
    const socket = createServer();
    const guiPort = await listen(socket);
    await close(socket);
    fs.mkdirSync(other);
    fs.mkdirSync(blog);
    for (const name of ["src", "runtime", "workspace/.pi/extensions", "app/runtime.mjs"]) {
      fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
      fs.cpSync(path.join(project, name), path.join(root, name), { recursive: true });
    }
    fs.symlinkSync(fs.realpathSync(path.join(project, "node_modules")), path.join(root, "node_modules"), process.platform === "win32" ? "junction" : "dir");
    fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ type: "module" }));
    fs.mkdirSync(path.join(root, "public"));
    fs.writeFileSync(path.join(root, "public/index.html"), "<!doctype html><title>Telegram app fixture</title>");
    const entry = path.join(root, "src/main.ts");
    const code = fs.readFileSync(entry, "utf8"), launchPoint = "return dockerRuntime.prepare(launch, options);";
    assert.equal(code.split(launchPoint).length, 2);
    // The loopback provider only emits text. Run the real Pi RPC locally in this disposable fixture.
    fs.writeFileSync(entry, code.replace(launchPoint, `
      options.signal?.throwIfAborted();
      if (path.resolve(launch.command).toLowerCase() !== path.resolve(process.execPath).toLowerCase()
        || !launch.args.some(arg => path.resolve(arg).toLowerCase() === path.join(root, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "bundle", "cli.js").toLowerCase()))
        throw new Error("Unexpected executable in Telegram fixture");
      return launch;
    `));
    const preload = path.join(root, "loopback-fetch.mjs");
    fs.writeFileSync(preload, `
      const original = globalThis.fetch;
      globalThis.fetch = (input, options) => {
        const target = new URL(typeof input === 'string' || input instanceof URL ? input : input.url);
        if (target.origin === 'https://api.telegram.org') {
          const route = target.pathname.match(/^\\/bot[^/]+\\/(getUpdates|sendMessage)$/u)?.[1];
          if (!route) throw new Error('Unexpected Telegram route in fixture');
          return original('http://127.0.0.1:${upstreamPort}/telegram/' + route, options);
        }
        if (target.hostname !== '127.0.0.1') throw new Error('Only loopback network traffic is allowed in fixture');
        return original(input, options);
      };
    `);
    const guiToken = randomUUID();
    const config = {
      agent: { userId: "tg-fixture-owner", workspace, timeoutMs: 15000, maxModelCalls: 4 },
      gui: { host: "127.0.0.1", port: guiPort, token: guiToken },
      telegramBridge: { enabled: true, userId: String(userId), projectPath: workspace, additionalProjectPaths: [blog] },
      pi: {
        command: process.execPath,
        args: [path.join(root, "node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js"), "--approve"],
        thinking: "off", transport: "rpc", persistent: true,
        models: { fixture: "fixture/stub" }, defaultModel: "fixture",
        providers: [{ id: "fixture", api: "openai-completions", authentication: "none", allowLocal: true,
          baseUrl: `http://127.0.0.1:${upstreamPort}/v1`, models: [{ id: "stub", contextWindow: 128000, maxTokens: 1024 }] }],
      },
      sandbox: { backend: "docker", network: "none" },
    };
    new CredentialStore(path.join(root, "data", "secrets"), { portable: true }).put("telegram:bot", token);
    fs.writeFileSync(path.join(root, "config.json"), JSON.stringify(config));
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
      /^(path|systemroot|windir|systemdrive|comspec|pathext|temp|tmp|userprofile|localappdata|appdata|homedrive|homepath|home|lang|lc_all)$/i.test(name)));
    child = spawn(process.execPath, ["--import", pathToFileURL(preload).href, entry], { cwd: root, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    closed = new Promise(resolve => {
      child.once("close", resolve);
      child.once("error", error => { log += error.message; resolve(null); });
    });
    for (const stream of [child.stdout, child.stderr]) stream.on("data", chunk => { log = (log + chunk).slice(-12000); });
    api = async (route, body) => {
      const response = await fetch(`http://127.0.0.1:${guiPort}${route}`, {
        method: body === undefined ? "GET" : "POST", headers: { "x-token": guiToken, "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(2000), redirect: "error",
      });
      return { status: response.status, body: await response.json() };
    };
    await waitFor(async () => {
      if (child.exitCode !== null) throw new Error(log);
      try { return (await api("/api/status")).status === 200 && polls > 0; } catch { return false; }
    }, () => `Bridge did not start\n${log}\n${JSON.stringify(wireErrors)}`);

    const gui = await api("/api/conversations", { title: "Other active project", projectPath: other, mode: "coding" });
    assert.equal(gui.status, 200);
    const denied = await api("/api/requests", { text: "injected source", source: { channel: "telegram", chatId: String(userId) } });
    assert.equal(denied.status, 400);
    const privateEvent = (id, sender, text) => ({ update_id: id, message: {
      message_id: id, date: Math.floor(Date.now() / 1000), text,
      chat: { type: "private", id: sender }, from: { id: sender, is_bot: false },
    } });
    events.push(privateEvent(100, userId + 1, "unauthorized text request"));
    events.push(privateEvent(101, userId, allowedText));
    await waitFor(() => sent.includes(modelReply), () => `No completed reply\n${log}\n${JSON.stringify(wireErrors)}`);
    const receipt = sent.find(text => /[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/i.test(text));
    assert(receipt, "No request receipt");
    assert(sent.indexOf(receipt) < sent.indexOf(modelReply));
    const id = receipt.match(/[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/i)[0];
    const result = (await api("/api/requests/" + id)).body.request;
    assert.equal(result.status, "completed");
    assert.equal(result.text, allowedText);
    assert.equal(result.mode, "research");
    assert.equal(result.projectPath, fs.realpathSync.native(workspace));
    assert.equal(result.source.channel, "telegram");
    assert.equal(result.source.chatId, String(userId));
    assert(result.source.bindingId);
    assert.notEqual(result.conversationId, gui.body.conversation.id);
    events.push(privateEvent(102, userId, `/project 2`));
    events.push(privateEvent(103, userId, "核对第二个项目"));
    const receipts = () => sent.filter(text => text.startsWith("已接收任务 "));
    await waitFor(() => sent.filter(text => text === modelReply).length === 2, () => `Second project reply missing\n${log}`);
    const requestId = receipt => receipt.match(/[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}/i)[0];
    const second = (await api("/api/requests/" + requestId(receipts()[1]))).body.request;
    assert.equal(second.projectPath, fs.realpathSync.native(blog));
    assert.equal(second.mode, "research");
    assert.notEqual(second.conversationId, result.conversationId);
    assert.equal(second.source.bindingId, result.source.bindingId);
    events.push(privateEvent(104, userId, other + "\n拒绝的目录任务"));
    events.push(privateEvent(105, userId, "继续核对当前项目"));
    await waitFor(() => sent.filter(text => text === modelReply).length === 3, () => `Follow-up after rejected path missing\n${log}`);
    const third = (await api("/api/requests/" + requestId(receipts()[2]))).body.request;
    assert.equal(third.projectPath, second.projectPath);
    assert.equal(third.conversationId, second.conversationId);
    assert(!prompts.some(prompt => prompt.includes("拒绝的目录任务")));
    events.push(privateEvent(106, userId, `/project 1`));
    events.push(privateEvent(107, userId, "回到第一个项目"));
    await waitFor(() => sent.filter(text => text === modelReply).length === 4, () => `Original project reply missing\n${log}`);
    const fourth = (await api("/api/requests/" + requestId(receipts()[3]))).body.request;
    assert.equal(fourth.projectPath, result.projectPath);
    assert.equal(fourth.conversationId, result.conversationId);
    assert.equal(receipts().length, 4);
    assert(!prompts.some(prompt => prompt.includes("unauthorized text request")));
    assert(!prompts.some(prompt => prompt.includes(token)));
    assert(!log.includes(token));
    assert.deepEqual(wireErrors, []);
  } finally {
    if (child?.pid && child.exitCode === null) {
      try { await api?.("/api/shutdown", {}); } catch {}
      if (await Promise.race([closed, delay(8000, "timeout", { ref: false })]) === "timeout") {
        child.kill();
        await closed;
      }
    }
    if (upstream.listening) await close(upstream);
    assert.equal(path.dirname(fs.realpathSync(root)), parent);
    assert(path.basename(root).startsWith("pa-tg-app-"));
    fs.rmSync(root, { recursive: true, force: true });
  }
});
