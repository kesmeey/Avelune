import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { AppDatabase } from "../src/database.ts";
import { MemoryService } from "../src/memory-service.ts";
import { PolicyService } from "../src/policy.ts";
import { RunService } from "../src/run-service.ts";
import { ToolService } from "../src/tool-service.ts";
import { DurableJobs } from "../src/durable-jobs.ts";
import { MemoryMaintenance } from "../src/memory-maintenance.ts";
import { createPublicWebReader } from "../src/public-web.ts";
import { createServer } from "node:http";
import { CredentialStore } from "../src/credential-store.ts";
import { ModelGateway } from "../src/model-gateway.ts";
import { ConversationQueue } from "../src/requests.ts";
function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), "pa-resilience-")),
    workspace = path.join(root, "project");
  mkdirSync(workspace);
  const db = new AppDatabase(path.join(root, "state.sqlite")),
    policy = new PolicyService(db),
    memory = new MemoryService(db, "owner"),
    runs = new RunService(db, policy, "owner", workspace);
  return {
    root,
    workspace,
    db,
    policy,
    memory,
    runs,
    async close() {
      await runs.shutdown();
      db.close();
      assert(root.startsWith(path.resolve(tmpdir()) + path.sep));
      rmSync(root, { recursive: true, force: true });
    },
  };
}
async function until(read, predicate) {
  for (let i = 0; i < 200; i++) {
    const value = read();
    if (predicate(value)) return value;
    await delay(5);
  }
  throw new Error("local acceptance timed out");
}
test("new attempts reuse a task goal while credentials and run IDs remain distinct", async () => {
  const f = fixture();
  try {
    f.runs.graph.ensure({
      id: "stable-goal",
      owner: "owner",
      title: "保持同一目标",
      mode: "research",
      projectPath: f.workspace,
      sourceRef: "owner",
    });
    const first = f.runs.begin({ taskId: "stable-goal", mode: "research" });
    f.runs.finish(first, { ok: false });
    const retry = f.runs.begin({
      taskId: "stable-goal",
      parent: first.identity,
      mode: "research",
    });
    assert.notEqual(first.id, retry.id);
    assert.notEqual(first.token, retry.token);
    assert.equal(f.policy.authenticate(first.token), undefined);
    assert.equal(f.runs.detail(retry.id).attempts[0].number, 2);
    assert.equal(f.runs.detail(retry.id).parent_run_id, first.id);
    f.runs.finish(retry, { ok: true });
  } finally {
    await f.close();
  }
});
test("unknown writes require a durable owner resolution before further writes under that grant", async () => {
  const f = fixture();
  try {
    const context = f.runs.begin({ mode: "assist" }),
      tools = new ToolService(f.db, f.policy),
      params = { kind: "fact", scope: "global", text: "unknown receipt" };
    let mutations = 0;
    await assert.rejects(() =>
      tools.execute(
        {
          name: "remember",
          identity: context.identity,
          params,
          callId: "lost",
        },
        async () => {
          mutations++;
          throw new Error("receipt lost after effect");
        },
      ),
    );
    const recovery = f.runs.detail(context.id).recovery[0];
    assert.equal(recovery.kind, "tool_outcome_unknown");
    await assert.rejects(
      () =>
        tools.execute(
          {
            name: "remember",
            identity: context.identity,
            params,
            callId: "new",
          },
          async () => {
            mutations++;
            return { ok: true };
          },
        ),
      /核对/,
    );
    assert.equal(mutations, 1);
    f.runs.resolveRecovery(
      recovery.id,
      "confirmed_completed",
      "已检查实际状态，确认仅执行一次",
    );
    await tools.execute(
      {
        name: "remember",
        identity: context.identity,
        params: { ...params, text: "a new explicit action" },
        callId: "next",
      },
      async () => ({ ok: true }),
    );
    await assert.rejects(
      () =>
        tools.execute(
          {
            name: "remember",
            identity: context.identity,
            params,
            callId: "lost",
          },
          async () => {
            mutations++;
            return { ok: true };
          },
        ),
      /未知/,
    );
    assert.equal(mutations, 1);
    f.runs.finish(context, { ok: true });
  } finally {
    await f.close();
  }
});
test("independent queries run in parallel with a shared hard concurrency bound", async () => {
  const f = fixture();
  try {
    const context = f.runs.begin({ mode: "research" }),
      tools = new ToolService(f.db, f.policy);
    let active = 0,
      peak = 0;
    await Promise.all(
      Array.from({ length: 9 }, (_, i) =>
        tools.execute(
          {
            name: "web_read",
            identity: context.identity,
            params: { url: "https://example.com/" + i },
            callId: String(i),
          },
          async () => {
            active++;
            peak = Math.max(peak, active);
            await delay(20);
            active--;
            return { text: "response " + i };
          },
        ),
      ),
    );
    assert.equal(peak, 4);
    f.runs.finish(context, { ok: true });
  } finally {
    await f.close();
  }
});
test("domain allowlists are checked again before redirected connections", async () => {
  let calls = 0;
  const reader = createPublicWebReader({
    lookup: async () => [{ address: "8.8.8.8", family: 4 }],
    request: (_url, _options, receive) => {
      calls++;
      const request = new EventEmitter();
      request.destroy = () => request;
      request.end = () =>
        queueMicrotask(() => {
          const response = new PassThrough();
          response.statusCode = 302;
          response.headers = { location: "https://other.example.net/" };
          receive(response);
          response.end();
        });
      return request;
    },
  });
  await assert.rejects(
    () =>
      reader("https://docs.example.com/", {
        allowedDomains: ["docs.example.com"],
      }),
    (error) => error.details.code === "DOMAIN_DENIED",
  );
  assert.equal(calls, 1);
});
test("a correction made during background extraction wins even when the candidate omits targetId", async () => {
  const f = fixture(),
    jobs = new DurableJobs(f.db);
  try {
    const item = f.memory.remember({
      kind: "preference",
      key: "communication.language",
      value: "英文",
      text: "使用英文",
    });
    f.db.addMessage(
      {
        id: "user:stale",
        role: "user",
        text: "以后用英文",
        t: new Date().toISOString(),
      },
      "default",
    );
    let release, started;
    const began = new Promise((resolve) => (started = resolve));
    new MemoryMaintenance(
      f.db,
      f.memory,
      jobs,
      async () => {
        started();
        await new Promise((resolve) => (release = resolve));
        return JSON.stringify([
          {
            kind: "preference",
            key: "communication.language",
            value: "英文",
            text: "以后用英文",
            scope: "global",
            sourceId: "user:stale",
            quote: "用英文",
          },
        ]);
      },
      () => true,
    );
    jobs.start();
    const job = jobs.enqueue("memory_extract", "stale", {
      sourceIds: ["user:stale"],
      conversationId: "default",
      projectPath: f.workspace,
    });
    await began;
    f.memory.remember(
      {
        kind: "preference",
        text: "用户最新纠正为中文",
        value: "中文",
        key: item.attribute,
        expectedVersion: item.version,
        origin: "correction",
      },
      item.id,
    );
    release();
    await until(
      () => jobs.get(job.id),
      (row) => row.status === "completed",
    );
    assert.equal(f.memory.get(item.id).value, "中文");
    assert.equal(f.memory.proposals().length, 0);
  } finally {
    await jobs.stop();
    await f.close();
  }
});
test("verified tool receipts may suggest experiences but cannot manufacture user preferences", async () => {
  const f = fixture(),
    jobs = new DurableJobs(f.db);
  try {
    const context = f.runs.begin({
        kind: "worker",
        role: "worker",
        mode: "coding",
      }),
      tools = new ToolService(f.db, f.policy);
    await tools.execute(
      {
        name: "bash",
        identity: context.identity,
        params: { command: "synthetic execution receipt" },
        callId: "observation",
      },
      async () => ({ ok: false, exitCode: 1, output: "fixture failed" }),
    );
    f.runs.finish(context, { ok: false });
    const sourceId = "tool:" + context.id + ":observation";
    const maintenance = new MemoryMaintenance(
      f.db,
      f.memory,
      jobs,
      async () =>
        JSON.stringify([
          {
            kind: "preference",
            key: "communication.language",
            value: "中文",
            text: "虚构偏好",
            scope: "global",
            sourceId,
            quote: "fixture failed",
          },
          {
            kind: "experience",
            text: "执行检查失败，需要保留失败原因",
            scope: "project",
            sourceId,
            quote: "fixture failed",
          },
        ]),
      () => true,
    );
    jobs.start();
    const job = maintenance.enqueueOutcome(
      context.id,
      undefined,
      "default",
      f.workspace,
    );
    await until(
      () => jobs.get(job.id),
      (row) => row.status === "completed",
    );
    assert.equal(f.memory.proposals().length, 1);
    assert.equal(f.memory.proposals()[0].input.kind, "experience");
    assert.equal(f.memory.proposals()[0].input.independentSources, 1);
  } finally {
    await jobs.stop();
    await f.close();
  }
});
test("model proxy counts cached input correctly and rejects hosted tools and unrelated provider resources", async () => {
  const f = fixture();
  let calls = 0;
  const upstream = createServer(async (req, res) => {
    for await (const _ of req) {
    }
    calls++;
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        usage: req.url.endsWith("messages")
          ? {
              input_tokens: 10,
              output_tokens: 3,
              cache_read_input_tokens: 100,
              cache_creation_input_tokens: 20,
            }
          : {
              input_tokens: 130,
              output_tokens: 3,
              input_tokens_details: {
                cached_tokens: 100,
                cache_write_tokens: 20,
              },
            },
      }),
    );
  });
  await new Promise((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  const gateway = new ModelGateway(
    f.db,
    f.policy,
    new CredentialStore(path.join(f.root, "secrets"), { portable: true }),
    (id) => f.runs.signal(id),
  );
  gateway.configure(
    ["anthropic-messages", "openai-responses"].map((api, i) => ({
      id: "p" + i,
      api,
      allowLocal: true,
      baseUrl: `http://127.0.0.1:${upstream.address().port}/v1`,
      models: [
        {
          id: "test",
          cost: { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 2 },
        },
      ],
    })),
  );
  const port = await gateway.listen(),
    context = f.runs.begin({ mode: "research" });
  const request = (provider, route, extra = {}) =>
    fetch(`http://127.0.0.1:${port}/model/${provider}/${route}`, {
      method: "POST",
      headers: {
        authorization: "Bearer " + context.token,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: "test",
        messages: [],
        stream: false,
        ...extra,
      }),
    });
  try {
    for (const [provider, route] of [
      ["p0", "messages"],
      ["p1", "responses"],
    ]) {
      const response = await request(provider, route);
      assert.equal(response.status, 200);
      await response.json();
      await until(
        () =>
          f.db.sql
            .prepare(
              "SELECT count(*) AS n FROM model_http_requests WHERE status='completed'",
            )
            .get().n,
        (n) => n === calls,
      );
      const row = f.db.sql
          .prepare("SELECT * FROM model_http_requests WHERE provider=?")
          .get(provider),
        usage = JSON.parse(row.usage);
      assert.equal(usage.totalTokens, 133);
      assert.equal(usage.input, 130);
      assert(Math.abs(row.cost - 0.000075) < 1e-9);
    }
    const hosted = await request("p1", "responses", {
      tools: [{ type: "web_search" }],
    });
    assert.equal(hosted.status, 403);
    await hosted.json();
    const foreign = await request("p1", "responses", {
      previous_response_id: "other-conversation",
    });
    assert.equal(foreign.status, 403);
    await foreign.json();
    assert.equal(calls, 2);
    f.runs.finish(context, { ok: true });
  } finally {
    await gateway.close();
    upstream.closeAllConnections();
    await new Promise((resolve) => upstream.close(resolve));
    await f.close();
  }
});
test("dependency waits keep conversation order while other conversations can proceed", async () => {
  const f = fixture();
  let queue;
  try {
    let ready = false;
    const order = [];
    queue = new ConversationQueue({
      file: path.join(f.root, "queue.json"),
      maxConcurrent: 2,
      canExecute: (request) => request.text !== "blocked" || ready,
      execute: async (request) => {
        order.push(request.text);
        return { reply: "ok" };
      },
    });
    const first = queue.submit({ text: "blocked", conversationId: "a" }),
      later = queue.submit({ text: "later-a", conversationId: "a" }),
      other = queue.submit({ text: "other-b", conversationId: "b" });
    queue.start();
    await queue.wait(other.id);
    assert.deepEqual(order, ["other-b"]);
    ready = true;
    queue.wake();
    await Promise.all([queue.wait(first.id), queue.wait(later.id)]);
    assert.deepEqual(order, ["other-b", "blocked", "later-a"]);
  } finally {
    queue?.stop();
    await f.close();
  }
});
test("task completion waits for independent review and aggregates only the current parent attempt", async () => {
  const f = fixture();
  try {
    const goal = "root-goal";
    f.runs.graph.ensure({
      id: goal,
      owner: "owner",
      title: "完整交付",
      mode: "coding",
      projectPath: f.workspace,
      sourceRef: "owner",
    });
    const parent = f.runs.begin({ taskId: goal, mode: "coding" });
    f.runs.graph.ensure({
      id: "child-1",
      owner: "owner",
      title: "子步骤",
      mode: "coding",
      projectPath: f.workspace,
      sourceRef: "owner",
      parentId: goal,
      parentRunId: parent.id,
    });
    const child = f.runs.begin({
      kind: "worker",
      role: "worker",
      taskId: "child-1",
      mode: "coding",
      parent: parent.identity,
    });
    f.runs.finish(parent, { ok: true });
    assert.equal(f.runs.graph.get(goal).status, "awaiting_children");
    f.runs.finish(child, { ok: true });
    assert.equal(f.runs.graph.get("child-1").status, "awaiting_review");
    assert.equal(f.runs.graph.get(goal).status, "awaiting_children");
    f.runs.graph.state("child-1", "completed");
    assert.equal(f.runs.graph.get(goal).status, "completed");
    const retry = f.runs.begin({
      taskId: goal,
      mode: "coding",
      parent: parent.identity,
    });
    f.runs.graph.ensure({
      id: "child-2",
      owner: "owner",
      title: "本次重试的步骤",
      mode: "coding",
      projectPath: f.workspace,
      sourceRef: "owner",
      parentId: goal,
      parentRunId: retry.id,
    });
    f.runs.finish(retry, { ok: true });
    f.runs.graph.state("child-1", "failed");
    assert.equal(f.runs.graph.get(goal).status, "awaiting_children");
    f.runs.graph.state("child-2", "completed");
    assert.equal(f.runs.graph.get(goal).status, "completed");
  } finally {
    await f.close();
  }
});
test("research constraints survive a child requesting coding mode", async () => {
  const f = fixture();
  try {
    f.runs.graph.ensure({
      id: "research-goal",
      owner: "owner",
      title: "现在只是调研，先不要改造",
      mode: "coding",
      projectPath: f.workspace,
      sourceRef: "owner",
    });
    const parent = f.runs.begin({ taskId: "research-goal", mode: "coding" }),
      child = f.runs.begin({
        kind: "worker",
        role: "worker",
        mode: "coding",
        parent: parent.identity,
      });
    assert.equal(parent.identity.mode, "research");
    assert.equal(child.identity.mode, "research");
    assert(!child.identity.actions.includes("files:write"));
    f.runs.finish(child, { ok: true });
    f.runs.finish(parent, { ok: true });
  } finally {
    await f.close();
  }
});
