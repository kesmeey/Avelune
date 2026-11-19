import assert from "node:assert/strict";
import test from "node:test";
import { compactWorkerContext } from "../src/worker-context.ts";
import runtimeTools from "../workspace/.pi/extensions/runtime-tools.ts";

const text = (body) => [{ type: "text", text: body }];
const pair = (id, name, data, isError = false) => [
  { role: "assistant", content: [{ type: "text", text: "task reasoning" }, { type: "toolCall", id, name, arguments: { path: data.path ?? "src/a.ts", command: "fixture" } }], timestamp: 1 },
  { role: "toolResult", toolCallId: id, toolName: name, content: text(JSON.stringify(data)), details: data, isError, timestamp: 2 },
];
const read = (hash, body, extra = {}) => ({ path: "src/a.ts", hash, offset: 1, nextOffset: 51, totalLines: 50, text: body, ...extra });
const bash = (body, extra = {}) => ({ ok: true, exitCode: 0, output: body, artifactId: "artifact-log", ...extra });
const frozen = (value) => { if (value && typeof value === "object") { Object.freeze(value); for (const child of Object.values(value)) frozen(child); } return value; };
const compactAll = { role: "worker", triggerChars: 1000, targetChars: 500, minimumResultChars: 1000, keepRecentTurns: 1 };
const receipt = (message) => JSON.parse(message.content[0].text).contextReceipt;
const find = (messages, id) => messages.find(message => message.role === "toolResult" && message.toolCallId === id);

function fixture() {
  return [
    { role: "system", content: "固定权限约束：不得越界，不得扩大授权。" },
    { role: "user", content: "修复指定问题，不修改现有测试。" },
    ...pair("old-read", "read", read("version1", "old source\n".repeat(700), { artifactId: "archive-old-read" })),
    ...pair("old-log", "bash", bash("progress line\n".repeat(800))),
    ...pair("middle-read", "read", read("version2", "middle source\n".repeat(600), { artifactId: "archive-middle-read" })),
    ...pair("write", "edit", { hash: "version3", output: "write evidence".repeat(500) }),
    ...pair("error", "bash", { ok: false, exitCode: 1, output: "FAILED: exact failure must survive\n".repeat(300), artifactId: "archive-error" }, true),
    ...pair("latest-read", "read", read("version3", "current source\n".repeat(650), { artifactId: "archive-latest-read" })),
    ...pair("recent-log", "bash", bash("recent progress\n".repeat(600), { artifactId: "archive-recent" })),
    { role: "assistant", content: text("Continue from the current source and unresolved failure.") },
  ];
}

test("worker projection preserves original sessions, protocol pairs, constraints, writes, failures and current code", () => {
  const original = frozen(fixture()), before = JSON.stringify(original);
  const result = compactWorkerContext(original, { role: "worker" });
  assert.equal(JSON.stringify(original), before);
  assert(result.stats.beforeChars > 32000);
  assert(result.stats.afterChars < result.stats.beforeChars);
  assert.equal(result.stats.replacedResults, 3);
  assert.equal(result.stats.artifactReceipts, 3);
  assert(result.stats.overTarget, "The target is soft: never discard protected evidence to fit it");
  assert.deepEqual(result.messages.map(message => [message.role, message.toolCallId]), original.map(message => [message.role, message.toolCallId]));
  for (const message of original) {
    if (["system", "user", "assistant"].includes(message.role)) assert(result.messages.includes(message));
  }
  for (const id of ["write", "error", "latest-read", "recent-log"]) assert.equal(find(result.messages, id), find(original, id));
  for (const id of ["old-read", "old-log", "middle-read"]) {
    const saved = receipt(find(result.messages, id));
    assert.equal(saved.toolCallId, id);
    assert.equal(saved.reference.tool, "artifact_read");
    assert.equal(saved.reference.offset, 0);
    assert.match(saved.contentSha256, /^[a-f0-9]{64}$/);
    assert.equal(find(result.messages, id).details, find(original, id).details, "SDK details remain available locally");
  }
  const again = compactWorkerContext(original, { role: "worker" });
  assert.deepEqual(again, result, "Projection is deterministic for a stable raw session");
  assert.equal(compactWorkerContext(result.messages, { role: "worker" }).stats.replacedResults, 0);
});

test("unarchived reads deduplicate only exact path/version/range/body and retain the referenced body", () => {
  const original = [
    ...pair("r1", "read", read("v1", "same body".repeat(700))),
    ...pair("r2", "read", read("v1", "same body".repeat(700))),
    ...pair("r3", "read", read("v2", "new body".repeat(800))),
    ...pair("other-range", "read", read("v1", "same body".repeat(700), { offset: 51, nextOffset: 101 })),
    ...pair("other-body", "read", read("v1", "different body".repeat(700))),
    { role: "assistant", content: text("finish") },
  ];
  const result = compactWorkerContext(frozen(original), compactAll);
  assert.equal(result.stats.replacedResults, 1);
  assert.equal(result.stats.duplicateReadReceipts, 1);
  assert.deepEqual(receipt(find(result.messages, "r1")).reference, { type: "retained_tool_result", toolCallId: "r2" });
  for (const id of ["r2", "r3", "other-range", "other-body"]) assert.equal(find(result.messages, id), find(original, id));
});

test("missing archives, nonzero/unknown results and visible failure evidence are never elided", () => {
  const original = [
    ...pair("unarchived", "bash", bash("ok lines".repeat(1000), { artifactId: undefined })),
    ...pair("nonzero", "bash", bash("failure".repeat(1000), { exitCode: 2 })),
    ...pair("unknown", "bash", bash("outcome unknown".repeat(1000))),
    ...pair("failed-test", "bash", bash("FAILED test_safety\n".repeat(800))),
    ...pair("read-error", "read", { ok: false, error: "denied".repeat(1000), artifactId: "error" }),
    ...pair("latest", "read", read("v1", "source".repeat(1000), { artifactId: "latest" })),
    { role: "assistant", content: text("end") },
  ];
  const result = compactWorkerContext(frozen(original), compactAll);
  assert.deepEqual(result.messages, original);
  assert.equal(result.stats.replacedResults, 0);
  assert.equal(result.stats.keptErrorResults, 4);
});

test("character accounting includes escaping and never claims token or hard-budget compliance", () => {
  const original = [
    ...pair("escaped", "bash", bash('quoted "text"\\path\n'.repeat(900))),
    ...pair("recent", "bash", bash("recent".repeat(800))),
  ];
  const measure = messages => messages.reduce((sum, message) => sum
    + (typeof message.content === "string" ? message.content.length : JSON.stringify(message.content ?? []).length)
    + String(message.role ?? "").length + String(message.toolName ?? "").length + String(message.toolCallId ?? "").length, 0);
  const result = compactWorkerContext(frozen(original), compactAll);
  assert.equal(result.stats.beforeChars, measure(original));
  assert.equal(result.stats.afterChars, measure(result.messages));
  assert.equal(result.stats.replacedResults, 1);
});

test("ambiguous or incomplete tool-call identities cannot authorize history substitution", () => {
  const orphan = pair("orphan", "bash", bash("large output".repeat(1000)))[1];
  const duplicateCalls = [...pair("duplicate", "bash", bash("large output".repeat(1000))), ...pair("duplicate", "bash", bash("large output".repeat(1000)))];
  const repeatedResult = pair("twice", "bash", bash("large output".repeat(1000)));
  const mixed = [...pair("mismatch", "bash", bash("large output".repeat(1000)))]; mixed[1].toolName = "read";
  const original = [orphan, ...duplicateCalls, ...repeatedResult, repeatedResult[1], ...mixed, { role: "assistant", content: text("end") }];
  assert.deepEqual(compactWorkerContext(frozen(original), compactAll).messages, original);
});

test("other roles, disabled projection and short histories retain their complete input", () => {
  const original = frozen(fixture());
  for (const role of ["assistant", "reviewer", "maintenance", undefined]) {
    assert.deepEqual(compactWorkerContext(original, { role }).messages, original);
  }
  assert.deepEqual(compactWorkerContext(original, { role: "worker", enabled: false }).messages, original);
  assert.deepEqual(compactWorkerContext(original, { role: "worker", triggerChars: 1e8 }).messages, original);
  assert.throws(() => compactWorkerContext(original, { role: "worker", keepRecentTurns: 0 }), /budget/);
  assert.throws(() => compactWorkerContext(original, { role: "worker", targetChars: 33000 }), /target/);
});

test("SDK context hook applies only to workers and records counts in non-model custom entries", () => {
  const keys = ["PI_LOCAL_SERVICES", "PI_RUN_ROLE", "PI_DISABLE_WORKER_CONTEXT_PROJECTION", "PI_CONNECTORS"];
  const previous = Object.fromEntries(keys.map(key => [key, process.env[key]]));
  try {
    Object.assign(process.env, { PI_LOCAL_SERVICES: "1", PI_RUN_ROLE: "worker", PI_CONNECTORS: "[]" });
    delete process.env.PI_DISABLE_WORKER_CONTEXT_PROJECTION;
    const handlers = new Map(), entries = [];
    runtimeTools({ on: (event, handler) => handlers.set(event, handler), registerTool() {}, registerCommand() {}, setActiveTools() {}, appendEntry: (type, data) => entries.push({ type, data }) });
    const original = frozen(fixture());
    const projected = handlers.get("context")({ messages: original });
    assert(projected.messages.length === original.length);
    assert.equal(entries.length, 1);
    assert.equal(entries[0].type, "worker_context_projection");
    assert(Object.values(entries[0].data).every(value => typeof value === "number" || typeof value === "boolean"));
    assert(!JSON.stringify(entries).includes("source"));
    process.env.PI_DISABLE_WORKER_CONTEXT_PROJECTION = "1";
    assert.equal(handlers.get("context")({ messages: original }), undefined);
    process.env.PI_RUN_ROLE = "reviewer";
    const reviewHandlers = new Map(); delete process.env.PI_DISABLE_WORKER_CONTEXT_PROJECTION;
    runtimeTools({ on: (event, handler) => reviewHandlers.set(event, handler), registerTool() {}, registerCommand() {}, setActiveTools() {}, appendEntry() { throw Error("should not append"); } });
    assert.equal(reviewHandlers.get("context")({ messages: original }), undefined);
  } finally {
    for (const key of keys) { if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key]; }
  }
});
