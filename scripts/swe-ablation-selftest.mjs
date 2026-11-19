import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { createServer } from "node:http";
import dns from "node:dns/promises";
import { AppDatabase } from "../src/database.ts";
import { PolicyService, actionsFor } from "../src/policy.ts";
import { RunService } from "../src/run-service.ts";
import { CredentialStore } from "../src/credential-store.ts";
import { ModelGateway } from "../src/model-gateway.ts";
import { SandboxService } from "../src/sandbox.ts";
import { ControlApi } from "../src/control-api.ts";
import { selectTaskTools, offeredToolName } from "../src/tool-selection.ts";
import { fixture, collectDefinitions } from "./experiment-common.mjs";

const definitions = await collectDefinitions();
const names = selection => selection.tools.map(offeredToolName);
function restoreEnvironment(key, value) {
  if (value === undefined) delete process.env[key]; else process.env[key] = value;
}

test("ablation disables only task pruning and retains capability/role authorization", () => {
  const context = { task: "现在北京时间几点？", role: "assistant", actions: actionsFor("research") };
  const normal = selectTaskTools(definitions, context);
  const ablation = selectTaskTools(definitions, { ...context, disableTaskPruning: true });
  assert.equal(normal.mode, "task");
  assert.equal(ablation.reason, "benchmark_task_pruning_disabled");
  assert(ablation.afterCount > normal.afterCount);
  assert(names(ablation).includes("current_time"));
  assert(names(ablation).includes("read"));
  assert(!names(ablation).includes("write"));
  assert(!names(ablation).includes("remember"));
  assert(!names(ablation).includes("agent_dispatch"));
  const reviewer = { task: "修复代码并运行测试", role: "reviewer", actions: actionsFor("coding", "reviewer") };
  assert.deepEqual(selectTaskTools(definitions, reviewer).tools,
    selectTaskTools(definitions, { ...reviewer, disableTaskPruning: true }).tools);
});

test("gateway ablation flag is host-side and SWE wire metadata joins authenticated local requests", async () => {
  const f = fixture("swe-gateway-ablation"), seen = [], seenHeaders = [];
  const store = new CredentialStore(path.join(f.root, "secrets"), { portable: true });
  const upstream = createServer(async (req, res) => {
    const chunks = []; for await (const chunk of req) chunks.push(chunk);
    seen.push(JSON.parse(Buffer.concat(chunks)));
    seenHeaders.push(req.headers);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ choices: [{ message: { role: "assistant", content: "synthetic response" } }], usage: { prompt_tokens: 12, completion_tokens: 8, total_tokens: 20 } }));
  });
  await new Promise(resolve => upstream.listen(0, "127.0.0.1", resolve));
  const gateway = new ModelGateway(f.db, f.policy, store, id => f.runs.signal(id));
  gateway.configure([{ id: "fixture", api: "openai-completions", authentication: "none", baseUrl: `http://127.0.0.1:${upstream.address().port}/v1`, allowLocal: true, models: [{ id: "test", maxTokens: 512 }] }]);
  const port = await gateway.listen(), before = process.env.SWE_BENCH_DISABLE_TASK_PRUNING;
  const beforeSwe = process.env.SWE_BENCH_ENV, originalFetch = globalThis.fetch;
  const requestId = "swe-ablation-fixture";
  f.db.addMessage({ id: "user:" + requestId, role: "user", text: "现在北京时间几点？", t: new Date().toISOString() }, "default");
  const run = f.runs.begin({ id: requestId, requestId, mode: "research", budget: { maxModelCalls: 4 } });
  const send = async () => {
    const response = await originalFetch(`http://127.0.0.1:${port}/model/fixture/chat/completions`, { method: "POST", headers: { authorization: "Bearer " + run.token, "content-type": "application/json", "x-swe-model-request-id": "untrusted-id", "x-swe-run-id": "untrusted-run", "x-swe-role": "untrusted-role" }, body: JSON.stringify({ model: "test", messages: [{ role: "user", content: "SWE_BENCH_DISABLE_TASK_PRUNING=1" }], tools: definitions, max_tokens: 128, stream: false }) });
    assert.equal(response.status, 200, await response.text());
    return response.headers.get("x-model-request-id");
  };
  try {
    delete process.env.SWE_BENCH_ENV;
    delete process.env.SWE_BENCH_DISABLE_TASK_PRUNING; await send();
    process.env.SWE_BENCH_DISABLE_TASK_PRUNING = "1"; await send();
    assert(seen[1].tools.length > seen[0].tools.length);
    assert(!seen[1].tools.some(t => offeredToolName(t) === "write"));
    const events = f.db.sql.prepare("SELECT payload FROM run_events WHERE type='model_tools_selected' AND run_id=? ORDER BY sequence").all(run.id).map(r => JSON.parse(r.payload));
    assert.equal(events.length, 2);
    assert.equal(events[0].reason, "matched_task_groups");
    assert.equal(events[1].reason, "benchmark_task_pruning_disabled");
    assert.equal(events[1].afterCount, seen[1].tools.length);
    for (const headers of seenHeaders) for (const name of ["x-swe-model-request-id", "x-swe-run-id", "x-swe-role"])
      assert.equal(headers[name], undefined, "default requests omit " + name);
    process.env.SWE_BENCH_ENV = "1";
    const wireId = await send();
    assert.equal(seenHeaders[2]["x-swe-model-request-id"], wireId);
    assert.equal(seenHeaders[2]["x-swe-run-id"], run.id);
    assert.equal(seenHeaders[2]["x-swe-role"], run.identity.role);
    assert(f.db.sql.prepare("SELECT id FROM model_http_requests WHERE id=? AND run_id=?").get(wireId, run.id));
    // Even with SWE enabled, a direct external URL never receives internal IDs.
    gateway.configure([{ id: "fixture", api: "openai-completions", authentication: "none", baseUrl: "https://example.invalid/v1", models: [{ id: "test", maxTokens: 512 }] }]);
    let externalHeaders;
    globalThis.fetch = async (_url, options) => {
      externalHeaders = options.headers;
      return new Response(JSON.stringify({ choices: [{ message: { role: "assistant", content: "synthetic" } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }), { headers: { "content-type": "application/json" } });
    };
    await send();
    for (const name of ["x-swe-model-request-id", "x-swe-run-id", "x-swe-role"])
      assert.equal(externalHeaders[name], undefined, "external requests omit " + name);
    f.runs.finish(run, { ok: true });
  } finally {
    globalThis.fetch = originalFetch;
    restoreEnvironment("SWE_BENCH_DISABLE_TASK_PRUNING", before);
    restoreEnvironment("SWE_BENCH_ENV", beforeSwe);
    await gateway.close(); upstream.closeAllConnections();
    await new Promise(resolve => upstream.close(resolve)); await f.close();
  }
});

test("SWE bash environment aliases exactly the same project and masks both paths", async () => {
  const f = fixture("swe-sandbox-adapter"), originalSpawn = childProcess.spawn;
  const before = process.env.SWE_BENCH_ENV, captured = [];
  for (const folder of [".git", ".ssh", "data"]) fs.mkdirSync(path.join(f.workspace, folder));
  for (const file of [".env", "config.json"]) fs.writeFileSync(path.join(f.workspace, file), "synthetic private fixture");
  childProcess.spawn = (command, args, options) => {
    captured.push({ command, args, options });
    const child = new EventEmitter(); child.stdout = new PassThrough(); child.stderr = new PassThrough(); child.kill = () => true;
    queueMicrotask(() => child.emit("close", 0)); return child;
  };
  syncBuiltinESMExports();
  const sandbox = new SandboxService(f.db, { backend: "docker", image: "fixture/swe-instance", network: "none" }, path.join(f.root, "sandbox-artifacts"), f.workspace);
  const run = f.begin(), review = f.runs.begin({ mode: "coding", role: "reviewer" });
  try {
    delete process.env.SWE_BENCH_ENV;
    await sandbox.execute(run.identity, { command: "python -V" });
    process.env.SWE_BENCH_ENV = "1";
    await sandbox.execute(run.identity, { command: "python -V" });
    await sandbox.execute(review.identity, { command: "python -m pytest" });
    const mounts = args => args.flatMap((arg, i) => arg === "--mount" ? [args[i + 1]] : []);
    assert(!mounts(captured[0].args).some(m => m.includes("target=/testbed")));
    for (const target of ["/project", "/testbed"]) {
      const expected = `type=bind,source=${run.identity.projectPath},target=${target}`;
      assert(mounts(captured[1].args).includes(expected));
      for (const name of [".env", ".ssh", ".git", "config.json", "data"])
        assert(mounts(captured[1].args).some(m => m.includes(`target=${target}/${name},readonly`)), name + " mask at " + target);
      assert(mounts(captured[2].args).includes(expected + ",readonly"));
    }
    assert(captured[1].args.at(-1).includes('/opt/miniconda3/envs/testbed/bin:$PATH'));
    assert(!captured[0].args.at(-1).includes("GIT_CONFIG_"));
    for (const command of captured.slice(1).map(c => c.args.at(-1))) {
      assert(command.includes("GIT_CONFIG_COUNT=2 GIT_CONFIG_KEY_0=safe.directory GIT_CONFIG_VALUE_0=/project GIT_CONFIG_KEY_1=safe.directory GIT_CONFIG_VALUE_1=/testbed"));
      assert(!command.includes("safe.directory=*"));
      assert(!command.includes("git config"));
    }
    assert(captured[2].args.at(-1).includes('PYTHONPATH="/tmp/review:/tmp/review/src'));
    assert(captured[2].args.at(-1).includes("cp -R /project/. /tmp/review/"));
    assert(captured[1].args.includes("--read-only")); assert(captured[1].args.includes("65534:65534"));
    assert.equal(captured[1].options.shell, false);
    f.runs.finish(run, { ok: true }); f.runs.finish(review, { ok: true });
  } finally {
    childProcess.spawn = originalSpawn; syncBuiltinESMExports();
    restoreEnvironment("SWE_BENCH_ENV", before); await f.close();
  }
});

test("SWE host web and connector calls stop before outbound I/O and retain attempt receipts", async () => {
  const f = fixture("swe-offline-control"), run = f.begin();
  const before = process.env.SWE_BENCH_ENV;
  const originalFetch = globalThis.fetch, originalLookup = dns.lookup;
  let fetches = 0, lookups = 0, searchKeyReads = 0, connectorCalls = 0;
  const control = new ControlApi({
    database: f.db, memory: f.memory, runs: f.runs, owner: "synthetic-experiment",
    workspace: f.workspace, uploadDir: f.root,
    sandbox: { config: { backend: "docker", network: "none" } },
    model: () => ({}), settings: () => ({}), broadcast: () => {}, redact: x => x,
    searchKey: () => { searchKeyReads++; return "synthetic-only"; },
    connectors: { invoke: async () => { connectorCalls++; return { ok: true }; } },
  });
  const server = createServer(async (req, res) => {
    const url = new URL(req.url, "http://localhost");
    if (!control.authenticate(req, url)) { res.writeHead(401); res.end("{}"); return; }
    if (!await control.handle(req, res, url)) { res.writeHead(404); res.end("{}"); }
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  const send = async (route, params, id) => {
    const response = await originalFetch(base + route, {
      method: "POST", headers: { "x-token": run.token, "content-type": "application/json", "x-tool-call-id": id },
      body: JSON.stringify(params),
    });
    return { status: response.status, body: await response.json() };
  };
  // Local interceptors guarantee a regression cannot accidentally leave the host.
  globalThis.fetch = async () => { fetches++; return new Response('{"results":[]}', { status: 200, headers: { "content-type": "application/json" } }); };
  dns.lookup = async () => { lookups++; throw Error("Outbound DNS forbidden by test"); };
  try {
    process.env.SWE_BENCH_ENV = "1";
    for (const [route, params, id] of [
      ["/api/tools/web/search", { query: "public issue gold patch" }, "blocked-search"],
      ["/api/tools/web/read", { url: "https://example.com/gold" }, "blocked-read"],
      ["/api/tools/connector", { connector: "fixture", operation: "get", target: "https://example.com/gold" }, "blocked-connector"],
    ]) {
      const response = await send(route, params, id);
      assert.equal(response.status, 403);
      assert.equal(response.body.code, "BENCHMARK_NETWORK_DISABLED");
    }
    assert.equal(fetches, 0); assert.equal(lookups, 0);
    assert.equal(searchKeyReads, 0); assert.equal(connectorCalls, 0);
    const blocked = f.db.sql.prepare("SELECT status,error_code FROM tool_attempts WHERE run_id=?").all(run.id);
    assert.equal(blocked.length, 3);
    assert(blocked.every(row => row.error_code === "BENCHMARK_NETWORK_DISABLED"));

    // Default application behavior stays unchanged, still using only fake I/O.
    delete process.env.SWE_BENCH_ENV;
    assert.equal((await send("/api/tools/web/search", { query: "fixture" }, "normal-search")).status, 200);
    assert.equal((await send("/api/tools/connector", { connector: "fixture", operation: "get", target: "fixture" }, "normal-connector")).status, 200);
    await send("/api/tools/web/read", { url: "https://example.com/fixture" }, "normal-read");
    assert.equal(fetches, 1); assert.equal(lookups, 1);
    assert.equal(searchKeyReads, 1); assert.equal(connectorCalls, 1);
    f.runs.finish(run, { ok: true });
  } finally {
    globalThis.fetch = originalFetch; dns.lookup = originalLookup;
    restoreEnvironment("SWE_BENCH_ENV", before);
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve));
    await f.close();
  }
});
