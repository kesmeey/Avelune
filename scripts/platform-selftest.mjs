import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  existsSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "node:http";
import { AppDatabase } from "../src/database.ts";
import { MemoryService } from "../src/memory-service.ts";
import { PolicyService } from "../src/policy.ts";
import { RunService } from "../src/run-service.ts";
import { PiRunner } from "../src/runner.ts";
import { SessionService } from "../src/sessions.ts";
import { ConversationQueue } from "../src/requests.ts";
import { TaskService } from "../src/task-service.ts";
import { SandboxService } from "../src/sandbox.ts";
import { ControlApi } from "../src/control-api.ts";
import { GuiServer } from "../src/server.ts";

const project = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function fixture(t) {
  const root = mkdtempSync(path.join(tmpdir(), "pa-platform-"));
  const workspace = path.join(root, "project");
  mkdirSync(workspace);
  const database = new AppDatabase(path.join(root, "state.sqlite"));
  const memory = new MemoryService(database, "owner");
  const policy = new PolicyService(database);
  const runs = new RunService(database, policy, "owner", workspace);
  t.after(() => {
    database.close();
    rmSync(root, { recursive: true, force: true });
  });
  return { root, workspace, database, memory, policy, runs };
}

test("SQLite migrations validate records before committing and preserve source files", (t) => {
  const f = fixture(t);
  const source = path.join(f.root, "requests.json");
  writeFileSync(
    source,
    JSON.stringify({ version: 1, requests: [{ id: "bad", status: "queued" }] }),
  );
  assert.throws(
    () =>
      new ConversationQueue({
        file: source,
        storage: f.database.collection("requests", "requests", source),
        execute: async () => ({ reply: "" }),
      }),
  );
  assert.equal(
    f.database.sql.prepare("SELECT count(*) AS n FROM imports").get().n,
    0,
  );
  assert.equal(
    f.database.sql.prepare("SELECT count(*) AS n FROM requests").get().n,
    0,
  );
  const original = readFileSync(source, "utf8");
  f.database.transaction(() => f.database.setSetting("a", 1));
  assert.throws(() =>
    f.database.transaction(() => {
      f.database.setSetting("a", 2);
      throw new Error("rollback");
    }),
  );
  assert.equal(f.database.setting("a"), 1);
  assert.equal(readFileSync(source, "utf8"), original);
});

test("memory scopes, corrections, optimistic versions, proposal conflicts and forgetting", (t) => {
  const f = fixture(t);
  const other = path.join(f.root, "other");
  mkdirSync(other);
  const global = f.memory.remember({
    kind: "preference",
    text: "回答使用中文",
    key: "language",
    value: "zh",
    sourceId: "message-1",
  });
  f.memory.remember({
    kind: "project",
    projectPath: f.workspace,
    text: "这个项目采用 Vue",
    sourceId: "project-a",
  });
  f.memory.remember({
    kind: "project",
    projectPath: other,
    text: "其他项目采用 React",
    sourceId: "project-b",
  });
  assert.equal(f.memory.recall("Vue", f.workspace).length, 1);
  assert.equal(f.memory.recall("React", f.workspace).length, 0);
  assert.equal(f.memory.recall("中文").length, 1);
  const proposal = f.memory.propose(
    { kind: "preference", text: "回答使用英文", sourceId: "inference-1" },
    global.id,
  );
  const corrected = f.memory.remember(
    {
      kind: "preference",
      key: "language",
      text: "回答使用日文",
      value: "ja",
      expectedVersion: 1,
      origin: "correction",
    },
    global.id,
  );
  assert.equal(corrected.version, 2);
  assert.throws(() => f.memory.resolveProposal(proposal.id, true), /版本冲突/);
  assert.equal(f.memory.get(global.id).body, "回答使用日文");
  assert.equal(f.memory.explain(global.id).versions.length, 2);
  f.memory.buildContext("语言", f.workspace, "run-1");
  assert.equal(
    f.database.sql
      .prepare(
        "SELECT version FROM memory_usage WHERE run_id='run-1' AND item_id=?",
      )
      .get(global.id).version,
    2,
  );
  f.memory.forget(global.id, true, 2);
  assert.equal(f.memory.recall("日文").length, 0);
  assert.equal(f.memory.explain(global.id).versions.length, 0);
  assert.throws(
    () =>
      f.memory.propose({
        kind: "fact",
        text: "再次提取原始来源",
        sourceId: "message-1",
      }),
    /排除/,
  );
  assert.equal(f.memory.get(global.id).body, "");
});

test("scoped credentials survive parent-run completion and obey task revocation", (t) => {
  const f = fixture(t);
  const parent = f.policy.create({
    runId: "parent",
    owner: "owner",
    mode: "coding",
    projectPath: f.workspace,
    conversationId: "default",
  });
  const child = f.policy.create({
    runId: "child",
    owner: "owner",
    mode: "coding",
    projectPath: f.workspace,
    conversationId: "default",
    parent: parent.identity,
  });
  f.policy.revokeRun("parent");
  assert.equal(f.policy.authenticate(parent.token), undefined);
  assert.equal(f.policy.authenticate(child.token).runId, "child");
  const review = f.policy.create({
    runId: "review",
    owner: "owner",
    mode: "coding",
    role: "reviewer",
    projectPath: f.workspace,
    conversationId: "default",
    parent: child.identity,
  });
  assert.throws(() => f.policy.check(review.identity, "jobs:dispatch"), /权限/);
  assert.throws(
    () =>
      f.policy.check(
        child.identity,
        "files:write",
        path.join(f.root, "outside.txt"),
      ),
    /权限/,
  );
  f.policy.revokeGrant(child.identity.grantId);
  assert.equal(f.policy.authenticate(child.token), undefined);
  assert.equal(f.policy.authenticate(review.token), undefined);
});

test("session compression retains old context on failure and commits only a valid replacement", async (t) => {
  const f = fixture(t);
  const directory = path.join(f.root, "sessions");
  let fail = true;
  const summary = "保留用户明确的项目约束与未完成事项，后续继续验证所有结果。";
  const sessions = new SessionService(
    f.database,
    directory,
    async () => (fail ? "" : summary),
    1,
  );
  const first = await sessions.prepare("default");
  writeFileSync(
    first.file,
    JSON.stringify({ role: "user", text: "保留旧会话上下文" }) + "\n",
  );
  const failed = await sessions.prepare("default");
  assert.equal(failed.file, first.file);
  assert(existsSync(first.file));
  fail = false;
  const prepared = await sessions.prepare("default");
  assert.notEqual(prepared.file, first.file);
  assert.equal(sessions.commit(prepared), false);
  writeFileSync(
    prepared.file,
    JSON.stringify({ role: "user", text: summary }) + "\n",
  );
  assert.equal(sessions.commit(prepared), true);
  assert.equal(
    f.database.sql
      .prepare("SELECT file FROM sessions WHERE conversation_id='default'")
      .get().file,
    prepared.file,
  );
  assert(existsSync(first.file));
});

test("a cancelled runner queue entry never launches, and actual cwd reaches the process", async (t) => {
  const f = fixture(t);
  const worker = path.join(f.root, "worker.mjs");
  const log = path.join(f.root, "calls.jsonl");
  writeFileSync(
    worker,
    String.raw`import {appendFileSync} from 'node:fs';appendFileSync(${JSON.stringify(log)},JSON.stringify({cwd:process.cwd()})+'\n');setTimeout(()=>console.log(JSON.stringify({type:'agent_end',messages:[{role:'assistant',content:[{type:'text',text:'ok'}]}]})),150);`,
  );
  const runner = new PiRunner({
    command: process.execPath,
    args: [worker],
    thinking: "",
    cwd: f.workspace,
    maxConcurrent: 1,
    timeoutMs: 5000,
  });
  const first = runner.run("first", {});
  const abort = new AbortController();
  const queued = runner.run("second", { signal: abort.signal });
  abort.abort();
  assert.equal((await queued).ok, false);
  const finished = await first;
  assert.equal(finished.ok, true, finished.error);
  assert.equal(readFileSync(log, "utf8").trim().split("\n").length, 1);
  assert.equal(JSON.parse(readFileSync(log, "utf8").trim()).cwd, f.workspace);
});

test("HTTP tool permissions reject direct API bypass, forged upload paths and revoked tokens", async (t) => {
  const f = fixture(t);
  const uploadDir = path.join(f.workspace, "uploads");
  mkdirSync(uploadDir);
  const tasks = new TaskService(f.database, []);
  const sandbox = new SandboxService(
    f.database,
    { backend: "host" },
    path.join(f.root, "artifacts"),
  );
  const control = new ControlApi({
    ...f,
    memory: f.memory,
    owner: "owner",
    uploadDir,
    token: "owner-only",
    tasks,
    sandbox,
    model: () => ({}),
    settings: () => ({}),
    broadcast: () => {},
    redact: (value) => value,
  });
  const server = new GuiServer({
    workspace: f.workspace,
    uploadDir,
    publicDir: f.root,
    host: "127.0.0.1",
    port: 0,
    token: "owner-only",
    log: () => {},
    replayEvents: (after) => f.database.events(after),
    onMessage: () => {},
    onExternal: async () => "",
    onAbort: () => {},
    onReset: () => {},
    status: () => ({}),
    history: () => [],
    authenticate: (req, url) => control.authenticate(req, url),
    route: (req, res, url) => control.handle(req, res, url),
  });
  await server.listen();
  t.after(() => server.close());
  const port = server.port;
  const context = f.policy.create({
    runId: "research",
    owner: "owner",
    mode: "research",
    projectPath: f.workspace,
    conversationId: "default",
  });
  const request = (route, body, token = context.token) =>
    fetch(`http://127.0.0.1:${port}${route}`, {
      method: body ? "POST" : "GET",
      headers: { "x-token": token, "content-type": "application/json" },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
  assert.equal((await request("/api/status")).status, 200);
  assert.equal(
    (
      await request("/api/tools/memory/remember", {
        kind: "fact",
        text: "越权写入",
      })
    ).status,
    403,
  );
  assert.equal(
    (await request("/api/notifications?channel=telegram")).status,
    403,
  );
  assert.equal((await request("/api/settings")).status, 403);
  const outside = path.join(f.root, "private.txt");
  writeFileSync(outside, "synthetic-private-data");
  assert.throws(() => control.resolveUploads([], [outside]), /上传|附件/);
  assert.doesNotThrow(
    () => f.policy.check(context.identity, "shell:execute", f.workspace),
    "调研可申请由只读 Docker 后端约束的命令",
  );
  const artifactText = "中文日志🧪".repeat(70);
  const artifactFile = path.join(f.root, "synthetic-artifact.log");
  writeFileSync(artifactFile, artifactText);
  f.database.sql
    .prepare("INSERT INTO artifacts VALUES(?,?,?,?,?,?,?,?)")
    .run(
      "own-log",
      context.identity.runId,
      "local",
      artifactFile,
      "测试日志",
      "log",
      Buffer.byteLength(artifactText),
      new Date().toISOString(),
    );
  let offset = 0,
    fullLog = "";
  for (;;) {
    const response = await request("/api/tools/artifact/read", {
      id: "own-log",
      offset,
      limit: 257,
    });
    assert.equal(response.status, 200);
    const page = (await response.json()).result;
    fullLog += page.text;
    if (page.eof) break;
    assert(page.nextOffset > offset);
    offset = page.nextOffset;
  }
  assert.equal(fullLog, artifactText, "UTF-8 分段不能丢字或截断多字节字符");
  f.database.sql
    .prepare("UPDATE artifacts SET run_id='unrelated-run' WHERE id='own-log'")
    .run();
  assert.equal(
    (await request("/api/tools/artifact/read", { id: "own-log" })).status,
    403,
  );
  assert.equal(
    (await request("/api/runs/research/cancel", undefined, "owner-only"))
      .status,
    405,
  );
  const checkpoint = f.database.event("checkpoint", {});
  let lastSequence;
  for (let index = 0; index < 650; index++)
    lastSequence = f.database.event("user", { id: "replay-" + index });
  const replayAbort = new AbortController();
  const replay = await fetch(`http://127.0.0.1:${port}/api/events`, {
    headers: { "x-token": "owner-only", "last-event-id": String(checkpoint) },
    signal: replayAbort.signal,
  });
  const reader = replay.body.getReader();
  let replayText = "";
  while (!replayText.includes(`id: ${lastSequence}\n`)) {
    const chunk = await reader.read();
    if (chunk.done) break;
    replayText += new TextDecoder().decode(chunk.value);
  }
  replayAbort.abort();
  assert.equal(
    [...replayText.matchAll(/^id: \d+$/gm)].length,
    650,
    "断线补取需要跨过单次 500 条数据库分页",
  );
  f.policy.revokeRun("research");
  assert.equal((await request("/api/status")).status, 401);
});

test(
  "pinned pi RPC executes the real tool loop against a local synthetic model",
  { timeout: 60000 },
  async (t) => {
    const f = fixture(t);
    const cli = path.join(
      project,
      "node_modules",
      "@earendil-works",
      "pi-coding-agent",
      "dist",
      "bundle",
      "cli.js",
    );
    const localNode = path.join(
      project,
      "node_modules",
      "node",
      "bin",
      process.platform === "win32" ? "node.exe" : "node",
    );
    const apiCalls = [];
    let toolKey = "reply.language";
    let twoTools = false;
    const modelServer = createServer(async (req, res) => {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      apiCalls.push(JSON.parse(raw));
      res.writeHead(200, { "content-type": "text/event-stream" });
      const delta =
        apiCalls.length === 1
          ? {
              role: "assistant",
              tool_calls: [
                {
                  index: 0,
                  id: "remember-1",
                  type: "function",
                  function: {
                    name: "remember",
                    arguments: JSON.stringify({
                      kind: "preference",
                      scope: "global",
                      key: toolKey,
                      text: "回答使用中文",
                    }),
                  },
                },
              ],
            }
          : { role: "assistant", content: "记忆已保存，后续使用中文。" };
      if (twoTools && delta.tool_calls)
        delta.tool_calls.push({
          ...delta.tool_calls[0],
          index: 1,
          id: "remember-2",
          function: {
            name: "remember",
            arguments: JSON.stringify({
              kind: "fact",
              scope: "global",
              key: "budget.second",
              text: "第二项不应写入",
            }),
          },
        });
      res.write(
        "data: " +
          JSON.stringify({
            id: "response-" + apiCalls.length,
            object: "chat.completion.chunk",
            model: "test",
            choices: [{ index: 0, delta, finish_reason: null }],
          }) +
          "\n\n",
      );
      res.write(
        "data: " +
          JSON.stringify({
            id: "response-" + apiCalls.length,
            choices: [
              {
                index: 0,
                delta: {},
                finish_reason: apiCalls.length === 1 ? "tool_calls" : "stop",
              },
            ],
            usage: {
              prompt_tokens: 10,
              completion_tokens: 5,
              total_tokens: 15,
            },
          }) +
          "\n\n",
      );
      res.end("data: [DONE]\n\n");
    });
    await new Promise((resolve) => modelServer.listen(0, "127.0.0.1", resolve));
    t.after(() => new Promise((resolve) => modelServer.close(resolve)));
    const provider = path.join(f.root, "provider.mjs");
    writeFileSync(
      provider,
      `export default function(pi){pi.registerProvider('fixture',{baseUrl:'http://127.0.0.1:${modelServer.address().port}/v1',apiKey:'synthetic-only',api:'openai-completions',models:[{id:'test',name:'Test',reasoning:false,input:['text'],cost:{input:0,output:0,cacheRead:0,cacheWrite:0},contextWindow:32768,maxTokens:1024}]})}`,
    );
    const uploadDir = path.join(f.workspace, "uploads");
    mkdirSync(uploadDir);
    const tasks = new TaskService(f.database, []);
    const sandbox = new SandboxService(
      f.database,
      { backend: "host" },
      path.join(f.root, "artifacts"),
    );
    const control = new ControlApi({
      ...f,
      owner: "owner",
      uploadDir,
      tasks,
      sandbox,
      model: () => ({}),
      settings: () => ({}),
      broadcast: () => {},
      redact: (value) => value,
    });
    const server = new GuiServer({
      workspace: f.workspace,
      uploadDir,
      publicDir: f.root,
      host: "127.0.0.1",
      port: 0,
      log: () => {},
      onMessage: () => {},
      onExternal: async () => "",
      onAbort: () => {},
      onReset: () => {},
      status: () => ({}),
      history: () => [],
      authenticate: (req, url) => control.authenticate(req, url),
      route: (req, res, url) => control.handle(req, res, url),
    });
    await server.listen();
    t.after(() => server.close());
    const context = f.runs.begin({ mode: "assist", timeoutMs: 30000 });
    const runner = new PiRunner({
      command: localNode,
      args: [
        cli,
        "--no-extensions",
        "--no-skills",
        "--no-prompt-templates",
        "--extension",
        provider,
        "--extension",
        path.join(project, "workspace/.pi/extensions/runtime-tools.ts"),
      ],
      transport: "rpc",
      thinking: "",
      inheritEnv: false,
      env: {
        PI_CODING_AGENT_DIR: path.join(f.root, "pi-config"),
        PI_API_URL: `http://127.0.0.1:${server.port}`,
        PI_SANDBOX_BACKEND: "host",
      },
      cwd: f.workspace,
      maxConcurrent: 1,
      timeoutMs: 30000,
    });
    let supplement;
    const result = await f.runs.execute(context, runner, "请记住回答使用中文", {
      model: "fixture/test",
      userId: "owner",
      onEvent: (event) => {
        if (event.kind === "tool_start" && !supplement)
          supplement = f.runs.steer(
            context.id,
            "补充要求，回答保持简洁",
            "stable-input-id",
          );
      },
    });
    const acceptedInput = await supplement;
    assert.equal(acceptedInput.text, "补充要求，回答保持简洁");
    assert.deepEqual(
      await f.runs.steer(
        context.id,
        "补充要求，回答保持简洁",
        "stable-input-id",
      ),
      acceptedInput,
    );
    assert.match(JSON.stringify(apiCalls[1].messages), /补充要求/);
    f.runs.finish(context, result);
    assert.equal(result.ok, true, result.error);
    assert.match(result.text, /记忆已保存/);
    assert.equal(f.memory.recall("中文").length, 1);
    assert.equal(apiCalls.length, 2);
    assert.equal(result.metrics.toolCalls, 1);
    assert.equal(f.runs.detail(context.id).tools[0].status, "completed");

    apiCalls.length = 0;
    toolKey = "research.forbidden";
    const research = f.runs.begin({ mode: "research", timeoutMs: 30000 });
    const readOnly = await f.runs.execute(
      research,
      runner,
      "只调研，不允许保存记忆",
      { model: "fixture/test", userId: "owner" },
    );
    f.runs.finish(research, readOnly);
    assert.equal(
      f.memory.recall("").some((item) => item.attribute === toolKey),
      false,
    );
    assert.equal(f.memory.recall("").length, 1);
    assert.equal(f.runs.detail(research.id).tools[0].status, "failed");

    apiCalls.length = 0;
    toolKey = "budget.first";
    twoTools = true;
    const budgeted = f.runs.begin({ mode: "assist", timeoutMs: 30000 });
    const bounded = await f.runs.execute(
      budgeted,
      runner,
      "只允许一次工具调用",
      { model: "fixture/test", userId: "owner", maxToolCalls: 1 },
    );
    f.runs.finish(budgeted, bounded);
    assert.equal(
      f.memory.recall("").some((item) => item.attribute === "budget.second"),
      false,
    );
    assert.equal(
      f.memory.recall("").some((item) => item.attribute === "budget.first"),
      true,
    );
    assert.equal(bounded.ok, false);
  },
);
