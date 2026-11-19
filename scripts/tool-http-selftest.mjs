import assert from "node:assert/strict";
import test from "node:test";
import { createServer } from "node:http";
import { requestToolJson, retryAfterMs, ToolHttpError, withToolScope } from "../src/tool-http.ts";
import { ExecutionMonitor } from "../src/execution-monitor.ts";

const json = (status, body = {}, headers = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
const originalFetch = globalThis.fetch;
function mockFetch(t, implementation) {
  t.after(() => { globalThis.fetch = originalFetch; });
  let count = 0;
  globalThis.fetch = (...args) => { count++; return Promise.resolve().then(() => implementation(count, ...args)); };
  return () => count;
}
const transportError = () => Object.assign(new Error("PRIVATE_URL?token=sk-private-secret"), { cause: Object.assign(new Error("PRIVATE_CAUSE"), { code: "ECONNRESET" }) });

test("safe POST query retries transport failure and HTTP 503 within one attempt budget", async (t) => {
  const calls = mockFetch(t, (count) => { if (count === 1) throw transportError(); return count === 2 ? json(503) : json(200, { results: [] }); });
  const result = await requestToolJson("https://api.notion.com/v1/data_sources/test/query", { method: "POST", replay: "safe", body: {}, timeoutMs: 5000 });
  assert.deepEqual(result, { results: [] }); assert.equal(calls(), 3);
});

test("unsafe writes are never replayed after a transport failure, timeout, 503 or invalid success body", async (t) => {
  const cases = [() => { throw transportError(); }, () => json(503, { message: "PRIVATE_BODY" }), () => new Response("PRIVATE_JSON", { status: 200 })];
  for (const implementation of cases) {
    const calls = mockFetch(t, implementation);
    await assert.rejects(requestToolJson("https://api.notion.com/v1/pages", { method: "POST", body: { private: "PRIVATE_REQUEST" } }), (error) => {
      assert(error instanceof ToolHttpError); assert.equal(error.details.outcome, "unknown"); assert.equal(error.details.retryable, false);
      assert(!error.message.includes("PRIVATE_")); assert(!error.message.includes("sk-private-secret")); return true;
    });
    assert.equal(calls(), 1);
  }
});

test("429 honors Retry-After and only retries an explicitly rejected write", async (t) => {
  const started = performance.now();
  const calls = mockFetch(t, (count) => count === 1 ? json(429, {}, { "retry-after": "0.4" }) : json(200, { id: "page" }));
  const result = await requestToolJson("https://api.notion.com/v1/pages", { method: "POST", body: {}, timeoutMs: 3000 });
  assert.equal(calls(), 2); assert.equal(result.id, "page"); assert(performance.now() - started >= 390);
});

test("authentication, invalid JSON and blocked access do not retry or echo server secrets", async (t) => {
  for (const response of [json(401, { message: "PRIVATE_TOKEN" }), json(400), json(429, { additional_data: { rate_limit_reason: "public_api_request_blocked" } }), new Response("PRIVATE_HTML")]) {
    const calls = mockFetch(t, () => response);
    await assert.rejects(requestToolJson("https://service.test/api"), (error) => { assert(!error.message.includes("PRIVATE_")); return true; });
    assert.equal(calls(), 1);
  }
});

test("a long Retry-After cannot bypass the total deadline", async (t) => {
  const calls = mockFetch(t, () => json(429, {}, { "retry-after": "60" }));
  const started = performance.now();
  await assert.rejects(requestToolJson("https://service.test/api", { timeoutMs: 80 }), (error) => error.details.retry_after_ms === 60000);
  assert.equal(calls(), 1); assert(performance.now() - started < 1000);
});

test("HTML 503 responses still use read-only retry policy; successful non-objects are rejected", async (t) => {
  const calls = mockFetch(t, (count) => count === 1 ? new Response("PRIVATE_GATEWAY", { status: 503 }) : json(200, {}));
  await requestToolJson("https://service.test/api"); assert.equal(calls(), 2);
  mockFetch(t, () => json(200, []));
  await assert.rejects(requestToolJson("https://service.test/api"), (error) => error.details.code === "INVALID_RESULT");
});

test("cancellation before dispatch and during retry wait prevents the next attempt", async (t) => {
  const before = new AbortController(); before.abort();
  const calls = mockFetch(t, () => json(503));
  await assert.rejects(withToolScope("read", "before", before.signal, () => requestToolJson("https://service.test/api")), (error) => error.details.category === "cancelled");
  assert.equal(calls(), 0);
  const during = new AbortController(); setTimeout(() => during.abort(), 40);
  await assert.rejects(withToolScope("read", "during", during.signal, () => requestToolJson("https://service.test/api")), (error) => error.details.category === "cancelled");
  assert.equal(calls(), 1);
});

test("body streaming remains subject to deadline and releases an abandoned response", async (t) => {
  let cancelled = false;
  const calls = mockFetch(t, () => new Response(new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode('{"partial":')); }, cancel() { cancelled = true; } })));
  await assert.rejects(requestToolJson("https://service.test/api", { timeoutMs: 50 }), (error) => error.details.category === "timeout");
  assert.equal(calls(), 1); assert(cancelled);
});

test("streaming byte cap aborts before retaining the full body", async (t) => {
  let cancelled = false;
  mockFetch(t, () => new Response(new ReadableStream({ pull(controller) { controller.enqueue(new Uint8Array(32)); }, cancel() { cancelled = true; } })));
  await assert.rejects(requestToolJson("https://service.test/api", { maxBytes: 64 }), (error) => error.details.code === "RESPONSE_TOO_LARGE");
  assert(cancelled);
});

test("concurrent scopes keep deadlines, identities and cancellation separate", async (t) => {
  mockFetch(t, (_count, url, options) => new Promise((resolve, reject) => {
    const timer = setTimeout(() => resolve(json(200, { url })), 60);
    options.signal.addEventListener("abort", () => { clearTimeout(timer); reject(options.signal.reason); }, { once: true });
  }));
  const cancel = new AbortController(); setTimeout(() => cancel.abort(), 15);
  const [first, second] = await Promise.allSettled([
    withToolScope("first", "cancelled", cancel.signal, () => requestToolJson("https://service.test/a")),
    withToolScope("second", "kept", undefined, () => requestToolJson("https://service.test/b")),
  ]);
  assert.equal(first.status, "rejected"); assert.equal(first.reason.details.call_id, "cancelled");
  assert.equal(second.status, "fulfilled"); assert.equal(second.value.url, "https://service.test/b");
});

test("a confirmed write followed by a later failure reports a partial unknown outcome", async (t) => {
  mockFetch(t, (count) => count === 1 ? json(200, { id: "created" }) : json(403));
  await assert.rejects(withToolScope("remember", "partial", undefined, async () => {
    await requestToolJson("https://service.test/pages", { method: "POST", body: {} });
    await requestToolJson("https://service.test/blocks", { method: "PATCH", body: {} });
  }), (error) => error.details.outcome === "unknown" && error.details.safe_message.includes("部分写入"));
});

test("real local HTTP stalls after headers and cannot leak an Authorization header through redirect", async (t) => {
  const server = createServer((request, response) => {
    if (request.url === "/redirect") { response.writeHead(302, { Location: "/secret" }); response.end(); }
    else if (request.url === "/secret") { assert.fail("redirect must not be followed"); }
    else { response.writeHead(200, { "content-type": "application/json" }); response.write('{"pending":'); }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  const root = `http://127.0.0.1:${server.address().port}`;
  await assert.rejects(requestToolJson(root + "/stall", { timeoutMs: 80 }), (error) => error.details.category === "timeout");
  await assert.rejects(requestToolJson(root + "/redirect", { headers: { Authorization: "Bearer TEST_ONLY" }, maxAttempts: 1 }));
});

test("Retry-After supports seconds and HTTP dates without inventing waits for malformed values", () => {
  assert.equal(retryAfterMs("2"), 2000);
  assert.equal(retryAfterMs("Thu, 01 Jan 1970 00:00:02 GMT", 1000), 1000);
  assert.equal(retryAfterMs("nonsense"), undefined);
  assert.equal(retryAfterMs("-5"), undefined);
});

test("structured error correlation does not defeat existing repeated-failure guards", () => {
  const monitor = new ExecutionMonitor({ maxRepeatedToolFailures: 2 });
  for (const id of ["a", "b"]) {
    monitor.observe({ type: "tool_execution_start", toolCallId: id, toolName: "remember", args: { text: "same" } });
    const error = new ToolHttpError({ category: "network", code: "ECONNRESET", retryable: false, outcome: "unknown", safe_message: "结果未知，先查询。", call_id: id });
    const stop = monitor.observe({ type: "tool_execution_end", toolCallId: id, toolName: "remember", isError: true, result: { content: [{ type: "text", text: error.message }] } });
    assert.equal(stop, id === "b" ? "repeated_tool_failure" : undefined);
  }
});
