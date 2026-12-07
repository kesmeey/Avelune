import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";

const project = path.resolve(import.meta.dirname, "..");
const sourceRoot = process.env.PA_MEMORY_SMOKE_BASELINE;
const mainPath = sourceRoot ? path.resolve(sourceRoot, "src") : path.join(project, "src");
const isBaseline = Boolean(sourceRoot);
const terminal = new Set(["completed", "failed", "cancelled"]);
function listen(server) {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve(server.address().port));
  });
}
function close(server) {
  return new Promise(resolve => server.close(resolve));
}
function messageText(message) {
  return typeof message?.content === "string" ? message.content :
    (Array.isArray(message?.content) ? message.content.map(part => part.text ?? "").join("") : "");
}
function promptBackground(message) {
  const text = messageText(message);
  const start = text.lastIndexOf("[参考背景 JSON：");
  if (start === -1) throw new Error("The final user turn has no application background");
  return JSON.parse(text.slice(text.indexOf("\n", start) + 1));
}

test("main and managed Pi send one effective preference in the latest background across turns", { timeout: 90000 }, async () => {
  const parent = fs.realpathSync(os.tmpdir());
  const root = fs.mkdtempSync(path.join(parent, "pa-memory-app-"));
  const workspace = path.join(root, "workspace");
  const otherWorkspace = path.join(root, "other-workspace");
  const observed = [];
  let requests = 0;
  let child, closed, api, stdout = "", stubFailure;
  const stub = createServer(async (req, res) => {
    try {
      assert.equal(req.method, "POST");
      assert.equal(req.url, "/v1/chat/completions");
      if (++requests > 24) throw new Error("Synthetic request limit exceeded");
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const input = JSON.parse(Buffer.concat(chunks));
      const users = input.messages.filter(message => message.role === "user");
      const latest = users.at(-1);
      const text = messageText(latest);
      let content, toolCall;
      if (text.startsWith("从用户原始输入提取")) {
        content = "[]";
      } else if (text.includes("[记住全局日语]") || text.includes("[记住复杂偏好]")) {
        const uncertain = text.includes("[记住复杂偏好]");
        const last = input.messages.at(-1);
        if (last.role === "tool") {
          const receipt = messageText(last);
          assert.match(receipt, uncertain ? /pending/ : /日语/);
          content = uncertain ? "已提交待确认，尚未生效。" : "全局回答语言已更新为日语。";
        } else {
          assert(input.tools.some(tool => tool.function?.name === "remember"), "Managed Pi did not expose the application memory tool");
          toolCall = { index: 0, id: `remember-${requests}`, type: "function", function: {
            name: "remember", arguments: JSON.stringify({ kind: "preference", scope: "global", text: uncertain ? "解释时多举生活中的例子" : "以后用日语回答" }),
          } };
        }
      } else if (text.includes("[核对语言偏好]")) {
        // Deliberately fail closed if the application sends conflicting candidates.
        // The fixture reader sees no expected language, answer labels or database.
        const rows = promptBackground(latest).filter(row => row.source === "本地 SQLite 记忆");
        const values = rows.flatMap(row => {
          const match = /communication\.language=("(?:\\.|[^"\\])*")；/u.exec(row.text);
          return match ? [JSON.parse(match[1])] : [];
        });
        const distinct = [...new Set(values)];
        content = distinct.length === 1 ? `有效语言：${distinct[0]}` : distinct.length ? "存在冲突" : "资料不足";
        observed.push({ values, userMessages: users.length, answer: content });
      } else if (text.includes("[插入无关对话]")) {
        content = "收到，继续讨论当前话题。";
      } else {
        throw new Error("Unexpected auxiliary request in memory application fixture");
      }
      const id = `memory-app-${requests}`;
      const event = (delta, finishReason) => ({ id, model: "stub", choices: [{ index: 0, delta, finish_reason: finishReason }] });
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify(event({ role: "assistant", ...(toolCall ? { tool_calls: [toolCall] } : { content }) }, null))}\n\n`);
      const final = { ...event({}, toolCall ? "tool_calls" : "stop"), usage: { prompt_tokens: 20, completion_tokens: 8, total_tokens: 28 } };
      res.end(`data: ${JSON.stringify(final)}\n\ndata: [DONE]\n\n`);
    } catch (error) {
      stubFailure = error;
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ error: "Memory fixture provider rejected the request" }));
    }
  });
  try {
    const upstreamPort = await listen(stub);
    const candidate = createServer();
    const port = await listen(candidate);
    await close(candidate);
    fs.mkdirSync(otherWorkspace);
    for (const name of ["runtime", "workspace/.pi/extensions", "app/runtime.mjs"]) {
      fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
      fs.cpSync(path.join(project, name), path.join(root, name), { recursive: true });
    }
    fs.cpSync(mainPath, path.join(root, "src"), { recursive: true });
    // Only the disposable fixture replaces the process launcher. The model endpoint
    // below is loopback-only and speaks text responses, so no tools run on the host.
    const entry = path.join(root, "src/main.ts");
    const entrySource = fs.readFileSync(entry, "utf8");
    const launchPoint = "return dockerRuntime.prepare(launch, options);";
    assert.equal(entrySource.split(launchPoint).length, 2, "Fixture launcher insertion point changed");
    fs.writeFileSync(entry, entrySource.replace(launchPoint, `
    options.signal?.throwIfAborted();
    if (path.resolve(launch.command).toLowerCase() !== path.resolve(process.execPath).toLowerCase()
      || !launch.args.some(arg => path.resolve(arg).toLowerCase() === path.join(root, "node_modules", "@earendil-works", "pi-coding-agent", "dist", "bundle", "cli.js").toLowerCase()))
      throw new Error("Unexpected executable in memory fixture");
    return launch;
    `));
    fs.symlinkSync(fs.realpathSync(path.join(project, "node_modules")), path.join(root, "node_modules"), process.platform === "win32" ? "junction" : "dir");
    fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ type: "module" }));
    fs.mkdirSync(path.join(root, "public"));
    fs.writeFileSync(path.join(root, "public/index.html"), "<!doctype html><title>Memory conversation fixture</title>");
    const token = randomUUID();
    const config = {
      agent: { userId: "memory-fixture-owner", workspace, timeoutMs: 20000, maxModelCalls: 4 },
      gui: { host: "127.0.0.1", port, token },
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
    fs.writeFileSync(path.join(root, "config.json"), JSON.stringify(config));
    const env = Object.fromEntries(Object.entries(process.env).filter(([name]) =>
      /^(path|systemroot|windir|systemdrive|comspec|pathext|temp|tmp|userprofile|localappdata|appdata|homedrive|homepath|home|lang|lc_all)$/i.test(name)));
    child = spawn(process.execPath, [path.join(root, "src/main.ts")], { cwd: root, env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"] });
    closed = new Promise(resolve => {
      child.once("close", code => resolve(code));
      child.once("error", error => { stdout += error.message; resolve(null); });
    });
    for (const stream of [child.stdout, child.stderr]) stream.on("data", chunk => { stdout = (stdout + chunk).slice(-8000); });
    api = async (method, route, body, timeout = 2000) => {
      const response = await fetch(`http://127.0.0.1:${port}${route}`, {
        method, headers: { "x-token": token, "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body), redirect: "error", signal: AbortSignal.timeout(timeout),
      });
      const value = await response.json();
      if (!response.ok) throw new Error(`${route}: ${response.status} ${JSON.stringify(value)}`);
      return value;
    };
    let ready = false;
    for (let i = 0; i < 120; i++) {
      if (child.exitCode !== null) break;
      try { await api("GET", "/api/status"); ready = true; break; } catch { await delay(100); }
    }
    assert(ready, "Isolated application failed to start\n" + stdout);
    const newConversation = projectPath => api("POST", "/api/conversations", { title: "Memory fixture", projectPath, mode: "assist" });
    const { conversation } = await newConversation(workspace);
    const send = async (target, text) => {
      const { request } = await api("POST", "/api/requests", { text, conversationId: target.id, idempotencyKey: randomUUID() });
      const route = `/api/requests/${encodeURIComponent(request.id)}`;
      for (let i = 0; i < 160; i++) {
        const { request: state } = await api("GET", route);
        if (terminal.has(state.status)) {
          if (stubFailure) throw stubFailure;
          assert.equal(state.status, "completed", JSON.stringify(state) + "\n" + stdout);
          const log = await api("GET", `/api/conversations/${encodeURIComponent(target.id)}/messages`);
          return log.messages.find(message => message.id === `assistant:${request.id}`)?.text ??
            log.messages.filter(message => message.role === "assistant").at(-1)?.text;
        }
        await delay(100);
      }
      throw new Error("Memory fixture turn did not settle\n" + stdout);
    };
    const preference = (value, projectPath) => ({ kind: "preference", key: "communication.language", value,
      text: `communication.language 回答语言偏好是${value}`, ...(projectPath ? { projectPath } : {}) });
    const { item: global } = await api("POST", "/api/memories", isBaseline ? preference("中文") : { kind: "preference", text: "以后用中文回答" });
    const { item } = await api("POST", "/api/memories", preference("英语", workspace));
    const question = "[核对语言偏好] communication.language 回答语言偏好是什么？";
    assert.equal(await send(conversation, question), isBaseline ? "存在冲突" : "有效语言：英语");
    await send(conversation, "[插入无关对话] 讨论一下备份目录的命名。");
    await send(conversation, "[插入无关对话] 再讨论一下日志文件的命名。");
    const route = `/api/memories/${encodeURIComponent(item.id)}`;
    const { item: corrected } = await api("PATCH", route, { ...preference("日语", workspace), expectedVersion: 1 });
    assert.equal(corrected.version, 2);
    assert.equal(await send(conversation, question), isBaseline ? "存在冲突" : "有效语言：日语");
    const { conversation: other } = await newConversation(otherWorkspace);
    assert.equal(await send(other, question), "有效语言：中文");
    await api("DELETE", route + "?version=2");
    assert.equal(await send(conversation, question), "有效语言：中文");
    assert.deepEqual(observed.map(probe => [...new Set(probe.values)].sort()), isBaseline ?
      [["中文", "英语"].sort(), ["中文", "日语"].sort(), ["中文"], ["中文"]] : [["英语"], ["日语"], ["中文"], ["中文"]]);
    assert(observed[1].userMessages > observed[0].userMessages, "The follow-up did not reuse the Pi session");
    if (!isBaseline) {
      const preview = await api("POST", "/api/memory-preview", { kind: "preference", text: "以后用日语回答" });
      assert.equal(preview.current.id, global.id);
      assert.equal(preview.current.value, "中文");
      assert.equal(preview.input.value, "日语");
      assert.equal(await send(other, "[记住全局日语] 记住，以后所有项目用日语回答。"), "全局回答语言已更新为日语。");
      const detail = await api("GET", `/api/memories/${global.id}`);
      assert.equal(detail.item.version, 2);
      assert.equal(detail.item.value, "日语");
      assert.equal(detail.versions[1].body, "以后用中文回答");
      const { conversation: brandNew } = await newConversation(otherWorkspace);
      assert.equal(await send(brandNew, question), "有效语言：日语");
      assert.equal(await send(brandNew, "[记住复杂偏好] 记住，解释时多举生活中的例子。"), "已提交待确认，尚未生效。");
      const pending = (await api("GET", "/api/memories")).proposals.find(item => item.input.text === "解释时多举生活中的例子");
      assert.equal(pending.status, "pending");
      await api("POST", `/api/memory-proposals/${pending.id}`, { accept: true, targetId: null });
      const after = await api("GET", "/api/memories");
      assert.equal(after.items.filter(item => item.attribute === "communication.language" && !item.scope).length, 1);
      assert(after.items.some(item => item.body === "解释时多举生活中的例子"));
    }
    assert.equal(stubFailure, undefined);
    console.log(JSON.stringify({ fixture: "app-pi-loopback-test-launcher", baseline: isBaseline, paidRequests: 0, localRequests: requests, probes: observed }));
  } finally {
    if (child && child.exitCode === null && child.pid) {
      try { await api?.("POST", "/api/shutdown", {}); } catch {}
      const outcome = await Promise.race([closed, delay(8000, "timeout", { ref: false })]);
      if (outcome === "timeout") { child.kill(); await closed; }
    }
    if (stub.listening) await close(stub);
    assert.equal(path.dirname(fs.realpathSync(root)), parent);
    assert(path.basename(root).startsWith("pa-memory-app-"));
    fs.rmSync(root, { recursive: true, force: true });
  }
});
