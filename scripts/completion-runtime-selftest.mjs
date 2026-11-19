import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  rmSync,
} from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { createServer } from "node:http";
import { setTimeout as delay } from "node:timers/promises";
import { AppDatabase } from "../src/database.ts";
import { MemoryService } from "../src/memory-service.ts";
import { PolicyService } from "../src/policy.ts";
import { RunService } from "../src/run-service.ts";
import { ConversationQueue } from "../src/requests.ts";
import { TaskService } from "../src/task-service.ts";
import { SandboxService } from "../src/sandbox.ts";
import { ControlApi } from "../src/control-api.ts";
import { GuiServer } from "../src/server.ts";
import { ManagedRunner } from "../src/rpc-pool.ts";
import { ToolService } from "../src/tool-service.ts";
const project = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
function fixture(t) {
  const root = mkdtempSync(path.join(tmpdir(), "selftest-runtime-completion-")),
    workspace = path.join(root, "project");
  mkdirSync(workspace);
  const database = new AppDatabase(path.join(root, "state.sqlite")),
    memory = new MemoryService(database, "owner"),
    policy = new PolicyService(database),
    runs = new RunService(database, policy, "owner", workspace);
  t.after(async () => {
    await runs.shutdown();
    database.close();
    rmSync(root, { recursive: true, force: true });
  });
  return { root, workspace, database, memory, policy, runs };
}
test("conversation inputs serialize per conversation and share bounded global concurrency", async (t) => {
  const f = fixture(t),
    started = [],
    released = new Map();
  let active = 0,
    max = 0;
  const queue = new ConversationQueue({
    file: path.join(f.root, "queue.json"),
    maxConcurrent: 2,
    execute: async (request) => {
      started.push(request.text);
      active++;
      max = Math.max(max, active);
      await new Promise((resolve) => released.set(request.text, resolve));
      active--;
      return { reply: request.text };
    },
  });
  const a = queue.submit({ text: "a1", conversationId: "a" }),
    b = queue.submit({ text: "a2", conversationId: "a" }),
    c = queue.submit({ text: "b1", conversationId: "b" });
  queue.start();
  await delay(20);
  assert.deepEqual(started, ["a1", "b1"]);
  released.get("a1")();
  await queue.wait(a.id);
  await delay(20);
  assert.deepEqual(started, ["a1", "b1", "a2"]);
  released.get("a2")();
  released.get("b1")();
  await Promise.all([queue.wait(b.id), queue.wait(c.id)]);
  queue.stop();
  assert.equal(max, 2);
});
test("authorization narrowing updates effective credentials and cancels only affected runs", async (t) => {
  const f = fixture(t),
    first = f.runs.begin({ mode: "coding" }),
    other = f.runs.begin({ mode: "assist" });
  const result = f.runs.narrowGrant(first.identity.grantId, {
    expectedVersion: 1,
    actions: ["status:read", "files:read", "model:call"],
  });
  assert.deepEqual(result.affectedRuns, [first.id]);
  assert.equal(first.signal.aborted, true);
  assert.equal(other.signal.aborted, false);
  assert.throws(
    () => f.policy.check(first.identity, "files:write", f.workspace),
    /权限/,
  );
  assert.equal(f.policy.authenticate(first.token), undefined);
  assert(
    !f.policy
      .grants()
      .find((grant) => grant.id === first.identity.grantId)
      .scope.actions.includes("files:write"),
  );
  assert.throws(
    () =>
      f.policy.narrow(first.identity.grantId, {
        expectedVersion: 1,
        actions: [],
      }),
    /冲突/,
  );
  f.runs.finish(first, { ok: false });
  f.runs.finish(other, { ok: true });
});
test("tool receipts dedupe writes, preserve nested parameter fingerprints, and never replay unknown effects", async (t) => {
  const f = fixture(t),
    identity = f.policy.create({
      runId: "tool-run",
      mode: "assist",
      owner: "owner",
      projectPath: f.workspace,
      conversationId: "default",
    }).identity,
    tools = new ToolService(
      f.database,
      f.policy,
      (x) => x,
      path.join(f.root, "artifacts"),
    );
  let count = 0;
  const request = {
    name: "remember",
    identity,
    params: { kind: "fact", scope: "global", text: "nested", value: { a: 1 } },
    callId: "same",
  };
  assert.deepEqual(
    await tools.execute(request, async () => ({ count: ++count })),
    { count: 1 },
  );
  assert.deepEqual(
    await tools.execute(request, async () => ({ count: ++count })),
    { count: 1 },
  );
  assert.equal(count, 1);
  await assert.rejects(
    tools.execute(
      { ...request, params: { ...request.params, value: { a: 2 } } },
      async () => {},
    ),
    /标识/,
  );
  await assert.rejects(
    tools.execute({ ...request, callId: "uncertain" }, async () => {
      throw new Error("synthetic receipt lost");
    }),
    /synthetic/,
  );
  await assert.rejects(
    tools.execute({ ...request, callId: "uncertain" }, async () => {
      count++;
    }),
    /未知/,
  );
  assert.equal(count, 1);
  const large = await tools.execute(
    {
      name: "web_read",
      identity,
      params: { url: "https://example.com" },
      callId: "large",
    },
    async () => ({ body: "大".repeat(40000) }),
  );
  assert(large.truncated);
  assert(large.preview.length < 18000);
  assert(
    f.database.sql
      .prepare("SELECT id FROM artifacts WHERE id=?")
      .get(large.artifactId),
  );
});
test("cancelling a resource waiter does not release another operation's lock", async (t) => {
  const f = fixture(t),
    identity = f.policy.create({
      runId: "locks",
      mode: "assist",
      owner: "owner",
      projectPath: f.workspace,
      conversationId: "default",
    }).identity,
    tools = new ToolService(f.database, f.policy);
  let release;
  let active = 0,
    max = 0;
  const params = { kind: "fact", scope: "global", text: "resource" };
  const first = tools.execute(
    { name: "remember", identity, params, callId: "1" },
    async () => {
      active++;
      max = Math.max(max, active);
      await new Promise((resolve) => (release = resolve));
      active--;
      return { value: 1 };
    },
  );
  await delay(5);
  const abort = new AbortController(),
    second = tools.execute(
      { name: "remember", identity, params, callId: "2", signal: abort.signal },
      async () => {
        throw new Error("cancelled work started");
      },
    );
  abort.abort();
  await assert.rejects(second);
  const third = tools.execute(
    { name: "remember", identity, params, callId: "3" },
    async () => {
      active++;
      max = Math.max(max, active);
      active--;
      return { value: 3 };
    },
  );
  await delay(10);
  assert.equal(active, 1);
  release();
  await Promise.all([first, third]);
  assert.equal(max, 1);
});
test(
  "persistent pi RPC reuses a process while rotating run authority and excluding control frames from history",
  { timeout: 60000 },
  async (t) => {
    const f = fixture(t),
      bodies = [];
    let call = 0;
    const modelServer = createServer(async (req, res) => {
      let raw = "";
      for await (const chunk of req) raw += chunk;
      bodies.push(raw);
      call++;
      const tool = call % 2 === 1;
      const delta = tool
        ? {
            role: "assistant",
            tool_calls: [
              {
                index: 0,
                id: "remember-" + call,
                type: "function",
                function: {
                  name: "remember",
                  arguments: JSON.stringify({
                    kind: "fact",
                    scope: "global",
                    text: "第 " + call + " 轮事实",
                    key: "round-" + call,
                  }),
                },
              },
            ],
          }
        : { role: "assistant", content: "完成第 " + call + " 次模型调用" };
      res.writeHead(200, { "content-type": "text/event-stream" });
      for (const value of [
        { id: "m" + call, choices: [{ index: 0, delta, finish_reason: null }] },
        {
          id: "m" + call,
          choices: [
            {
              index: 0,
              delta: {},
              finish_reason: tool ? "tool_calls" : "stop",
            },
          ],
          usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
        },
      ])
        res.write("data: " + JSON.stringify(value) + "\n\n");
      res.end("data: [DONE]\n\n");
    });
    await new Promise((resolve) => modelServer.listen(0, "127.0.0.1", resolve));
    t.after(() => new Promise((resolve) => modelServer.close(resolve)));
    const provider = path.join(f.root, "provider.mjs");
    writeFileSync(
      provider,
      `export default function(pi){pi.registerProvider('fixture',{baseUrl:'http://127.0.0.1:${modelServer.address().port}/v1',apiKey:'synthetic-only',api:'openai-completions',models:[{id:'test',name:'Test',reasoning:false,input:['text'],cost:{input:0,output:0,cacheRead:0,cacheWrite:0},contextWindow:32768,maxTokens:1024}]})}`,
    );
    const tasks = new TaskService(f.database, []),
      sandbox = new SandboxService(
        f.database,
        { backend: "host" },
        path.join(f.root, "artifacts"),
      ),
      control = new ControlApi({
        ...f,
        owner: "owner",
        uploadDir: f.workspace,
        tasks,
        sandbox,
        model: () => ({}),
        settings: () => ({}),
        broadcast: () => {},
        redact: (x) => x,
      });
    const server = new GuiServer({
      workspace: f.workspace,
      uploadDir: f.workspace,
      publicDir: f.root,
      host: "127.0.0.1",
      port: 0,
      log: () => {},
      onMessage: () => {},
      onExternal: async () => "",
      onAbort: () => {},
      onReset: () => {},
      history: () => [],
      status: () => ({}),
      authenticate: (req, url) => control.authenticate(req, url),
      route: (req, res, url) => control.handle(req, res, url),
    });
    await server.listen();
    t.after(() => server.close());
    const runner = new ManagedRunner({
      transport: "rpc",
      persistent: true,
      command: path.join(
        project,
        "node_modules/node/bin",
        process.platform === "win32" ? "node.exe" : "node",
      ),
      args: [
        path.join(
          project,
          "node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js",
        ),
        "--no-extensions",
        "--no-skills",
        "--no-prompt-templates",
        "--extension",
        provider,
        "--extension",
        path.join(project, "workspace/.pi/extensions/runtime-tools.ts"),
      ],
      thinking: "",
      inheritEnv: false,
      env: {
        PI_API_URL: `http://127.0.0.1:${server.port}`,
        PI_LOCAL_SERVICES: "1",
        PI_CODING_AGENT_DIR: path.join(f.root, "pi-config"),
        PI_SANDBOX_BACKEND: "host",
      },
      cwd: f.workspace,
      maxConcurrent: 1,
      timeoutMs: 15000,
    });
    try {
      const file = path.join(f.root, "session.jsonl"),
        tokens = [];
      let firstPid;
      for (let round = 0; round < 2; round++) {
        const context = f.runs.begin({ mode: "assist" });
        tokens.push(context.token);
        const result = await f.runs.execute(context, runner, "请记住这轮事实", {
          model: "fixture/test",
          sessionFile: file,
          userId: "owner",
        });
        assert(result.ok, result.error);
        f.runs.finish(context, result);
        const peer = runner.snapshot().processes[0];
        assert(peer);
        if (round === 0) firstPid = peer.pid;
        else assert.equal(peer.pid, firstPid);
      }
      assert.equal(f.memory.list().length, 2);
      assert.equal(
        f.database.sql
          .prepare("SELECT count(DISTINCT run_id) AS n FROM tool_operations")
          .get().n,
        2,
      );
      for (const token of tokens) {
        assert(!bodies.join("").includes(token));
        assert(!readFileSync(file, "utf8").includes(token));
        assert.equal(f.policy.authenticate(token), undefined);
      }
    } finally {
      await runner.close();
    }
  },
);
