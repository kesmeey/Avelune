import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { tmpdir } from "node:os";
import { AppDatabase } from "../src/database.ts";
import { PolicyService } from "../src/policy.ts";
import { RunService } from "../src/run-service.ts";
import { FileService } from "../src/file-service.ts";
import { ToolService } from "../src/tool-service.ts";
import { previewToolResult, SHELL_PREVIEW_CHARS } from "../src/tool-output.ts";

const bytes = value => JSON.stringify(value).length;
function fixture(t) {
  const root = fs.mkdtempSync(path.join(tmpdir(), "pa-tool-output-"));
  const project = path.join(root, "project"), artifacts = path.join(root, "artifacts");
  fs.mkdirSync(project);
  const db = new AppDatabase(path.join(root, "state.sqlite"));
  const policy = new PolicyService(db), runs = new RunService(db, policy, "owner", project);
  const context = runs.begin({ mode: "coding", role: "worker", budget: { maxToolCalls: 100 } });
  const tools = new ToolService(db, policy, text => text.replaceAll("SYNTHETIC_SECRET", "[REDACTED]"), artifacts);
  t.after(async () => { await runs.shutdown(); db.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return { root, project, artifacts, db, context, tools, files: new FileService(policy) };
}

test("shell previews retain command status, diagnostic context and final summary inside JSON budget", () => {
  const output = "BEGIN COMMAND\n" + "setup progress\n".repeat(1000) + "Traceback: first failure location\n" + "test progress\n".repeat(2000) + "FAILED tests/test_example.py::test_bug\n1 failed, 72 passed\n";
  const value = previewToolResult("bash", { ok: false, exitCode: 1, output, backend: "docker", readOnly: true, artifactId: "full-log" }, SHELL_PREVIEW_CHARS, "full-log");
  assert(bytes(value) <= SHELL_PREVIEW_CHARS);
  assert.equal(value.ok, false);
  assert.equal(value.exitCode, 1);
  assert.equal(value.readOnly, true);
  assert.equal(value.artifactId, "full-log");
  assert.match(value.output, /BEGIN COMMAND/);
  assert.match(value.output, /Traceback: first failure location/);
  assert.match(value.output, /1 failed, 72 passed/);
  assert.equal(value.totalOutputChars, output.length);
});

test("escaped strings and Unicode remain valid within exact serialized budgets", () => {
  for (const unit of ['"\\\n\t\u0001', "中文🧪🙂\n", "\\".repeat(100)]) {
    for (const budget of [256, 1000, 6000, 18000]) {
      const original = unit.repeat(12000);
      const result = previewToolResult("bash", { ok: true, exitCode: 0, output: original, backend: "docker" }, budget, "full-log");
      assert(bytes(result) <= budget);
      const roundTrip = JSON.parse(JSON.stringify(result));
      assert.equal(roundTrip.ok, true);
      assert.equal(roundTrip.exitCode, 0);
      assert(!/[\uD800-\uDBFF]$/.test(roundTrip.output ?? ""));
      assert(!/^[\uDC00-\uDFFF]/.test(roundTrip.output ?? ""));
    }
  }
});

test("diagnostic snippets align their start and end to complete Unicode code points", () => {
  const source = "🧪".repeat(1000) + "x\nTraceback: fail\n" + "progress\n".repeat(5000) + "FINAL\n";
  const result = previewToolResult("bash", { ok: false, exitCode: 1, output: source }, 6000, "log");
  assert(bytes(result) <= 6000);
  assert.match(result.output, /Traceback: fail/);
  assert.match(result.output, /FINAL/);
  assert.doesNotMatch(result.output, /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
});

test("tiny preview budgets retain failed and unknown outcomes before descriptive metadata", () => {
  const raw = { ok: false, exitCode: 1, status: "s".repeat(190), outcome: "unknown", errorCode: "e".repeat(190), backend: "b".repeat(190), readOnly: true, hash: "h".repeat(190), output: "long\n".repeat(10000) };
  const result = previewToolResult("bash", raw, 256, "log");
  assert(bytes(result) <= 256);
  assert.equal(result.ok, false);
  assert.equal(result.exitCode, 1);
  assert.equal(result.outcome, "unknown");
  assert.equal(result.artifactId, "log");
  assert.equal(result.requiresArtifact, true);
  assert.equal(result.status, undefined);
});

test("ordinary read retains its full requested page and adds a recoverable redacted artifact", async t => {
  const f = fixture(t);
  const raw = { path: "source.py", hash: "a".repeat(64), offset: 1, totalLines: 80, nextOffset: 81, text: "SYNTHETIC_SECRET\n" + "source line ".repeat(600) };
  const request = { name: "read", params: { path: "source.py" }, identity: f.context.identity, callId: "same-read" };
  let executions = 0;
  const first = await f.tools.execute(request, async () => { executions++; return raw; });
  assert.equal(first.text, raw.text.replaceAll("SYNTHETIC_SECRET", "[REDACTED]"));
  assert.equal(first.nextOffset, raw.nextOffset);
  assert.equal(first.hash, raw.hash);
  assert.equal(first.truncated, undefined);
  const artifact = f.db.sql.prepare("SELECT * FROM artifacts WHERE id=?").get(first.artifactId);
  assert(artifact);
  const stored = fs.readFileSync(artifact.path, "utf8");
  assert(!stored.includes("SYNTHETIC_SECRET"));
  assert.deepEqual(JSON.parse(stored), { ...raw, text: first.text });
  const cached = await f.tools.execute(request, async () => { executions++; return {}; });
  assert.deepEqual(cached, first);
  assert.equal(executions, 1);
  assert.equal(f.db.sql.prepare("SELECT count(*) n FROM artifacts").get().n, 1);
  await assert.rejects(f.tools.execute({ ...request, params: { path: "other.py" } }, async () => { executions++; return {}; }), /标识/);
  assert.equal(executions, 1);
});

test("long read pages advance only over complete returned lines without skipping source", async t => {
  const f = fixture(t);
  const lines = Array.from({ length: 500 }, (_, i) => `${i + 1} ${'中文🧪"\\'.repeat(20)}`);
  fs.writeFileSync(path.join(f.project, "source.py"), lines.join("\n"));
  const gathered = [];
  let offset = 1, hash;
  for (let count = 0; offset <= lines.length && count < 20; count++) {
    const params = { path: "source.py", offset, limit: 400 };
    const page = await f.tools.execute({ name: "read", params, identity: f.context.identity, callId: "page-" + count }, async () => f.files.read(f.context.identity, params));
    assert(bytes(page) <= 18000);
    assert(!page.requiresArtifact);
    const returned = page.text.split("\n");
    assert.deepEqual(returned, lines.slice(offset - 1, page.nextOffset - 1));
    assert.equal(page.nextOffset, offset + returned.length);
    assert.equal(page.path, params.path);
    assert.equal(page.totalLines, lines.length);
    if (hash) assert.equal(page.hash, hash); else hash = page.hash;
    gathered.push(...returned);
    assert(page.nextOffset > offset);
    offset = page.nextOffset;
  }
  assert.deepEqual(gathered, lines);
});

test("an optional history-artifact failure keeps the complete current read page", async t => {
  const f = fixture(t);
  fs.writeFileSync(f.artifacts, "synthetic blocked artifact directory");
  const raw = { path: "source.py", hash: "same", offset: 1, totalLines: 1, nextOffset: 2, text: "source ".repeat(1000) };
  const result = await f.tools.execute({ name: "read", params: { path: "source.py" }, identity: f.context.identity }, async () => raw);
  assert.deepEqual(result, raw);
  assert.equal(f.db.sql.prepare("SELECT count(*) n FROM artifacts").get().n, 0);
});

test("an oversized single source line requires artifact reading and never skips the line", async t => {
  const f = fixture(t), text = '"\\🧪'.repeat(20000);
  fs.writeFileSync(path.join(f.project, "single.py"), text + "\nsecond line");
  const params = { path: "single.py", offset: 1, limit: 400 };
  const result = await f.tools.execute({ name: "read", params, identity: f.context.identity }, async () => f.files.read(f.context.identity, params));
  assert(bytes(result) <= 18000);
  assert.equal(result.text, "");
  assert.equal(result.nextOffset, 1);
  assert.equal(result.returnedLines, 0);
  assert.equal(result.requiresArtifact, true);
  const artifact = f.db.sql.prepare("SELECT path FROM artifacts WHERE id=?").get(result.artifactId);
  assert.equal(JSON.parse(fs.readFileSync(artifact.path, "utf8")).text, text + "\nsecond line");
});

test("artifact previews use returned UTF-8 bytes for their nextOffset", () => {
  const source = '中文🧪"\\\n'.repeat(8000), totalBytes = Buffer.byteLength(source);
  let offset = 0, gathered = "";
  for (let count = 0; offset < totalBytes && count < 100; count++) {
    const text = Buffer.from(source).subarray(offset).toString("utf8");
    const value = previewToolResult("artifact_read", { id: "source-log", offset, nextOffset: totalBytes, totalBytes, eof: true, text }, 6000, "full-page");
    assert(bytes(value) <= 6000);
    assert.equal(value.nextOffset, offset + Buffer.byteLength(value.text));
    assert(value.nextOffset > offset);
    assert.equal(value.eof, value.nextOffset === totalBytes);
    gathered += value.text;
    offset = value.nextOffset;
  }
  assert.equal(gathered, source);
});

test("shell output keeps its registered original log artifact and cached calls never rerun", async t => {
  const f = fixture(t);
  fs.mkdirSync(f.artifacts);
  const file = path.join(f.artifacts, "original.log"), output = "large output\n".repeat(4000) + "FINAL TEST SUMMARY\n";
  fs.writeFileSync(file, output);
  f.db.sql.prepare("INSERT INTO artifacts VALUES(?,?,?,?,?,?,?,?)").run("original-log", f.context.id, "owner", file, "full log", "log", Buffer.byteLength(output), new Date().toISOString());
  let executions = 0;
  const request = { name: "bash", params: { command: "synthetic test" }, identity: f.context.identity, callId: "shell" };
  const result = await f.tools.execute(request, async () => { executions++; return { ok: true, exitCode: 0, output, artifactId: "original-log", backend: "docker" }; });
  assert(bytes(result) <= SHELL_PREVIEW_CHARS);
  assert.equal(result.artifactId, "original-log");
  assert.match(result.output, /FINAL TEST SUMMARY/);
  assert.equal(f.db.sql.prepare("SELECT count(*) n FROM artifacts").get().n, 1);
  assert.deepEqual(await f.tools.execute(request, async () => { executions++; return {}; }), result);
  assert.equal(executions, 1);
});

test("transient artifact IDs do not hide repeated unchanged reads", async t => {
  const f = fixture(t), result = { path: "source.py", hash: "same", offset: 1, totalLines: 1, nextOffset: 2, text: "same source ".repeat(600) };
  for (let count = 0; count < 8; count++) await f.tools.execute({ name: "read", params: { path: "source.py" }, identity: f.context.identity, callId: "read-" + count }, async () => result);
  let executions = 0;
  await assert.rejects(f.tools.execute({ name: "read", params: { path: "source.py" }, identity: f.context.identity, callId: "read-9" }, async () => { executions++; return result; }), /没有进展/);
  assert.equal(executions, 0);
});

test("output previews preserve unknown external outcomes and never trigger write replay", async t => {
  const f = fixture(t);
  let effects = 0;
  const request = { name: "bash", params: { command: "synthetic external action" }, identity: f.context.identity, callId: "lost-receipt" };
  await assert.rejects(f.tools.execute(request, async () => { effects++; throw new Error("synthetic receipt loss"); }));
  assert.equal(f.db.sql.prepare("SELECT status FROM tool_operations WHERE call_id=?").get(request.callId).status, "unknown");
  await assert.rejects(f.tools.execute(request, async () => { effects++; return { ok: true }; }), /未知/);
  assert.equal(effects, 1);
});
