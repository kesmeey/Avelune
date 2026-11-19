import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { AppDatabase } from "../src/database.ts";
import { MemoryService } from "../src/memory-service.ts";

function fixture(t) {
  const temp = fs.realpathSync(os.tmpdir());
  const root = fs.mkdtempSync(path.join(temp, "memory-conversation-context-"));
  const project = path.join(root, "project-a");
  const other = path.join(root, "project-b");
  fs.mkdirSync(project);
  fs.mkdirSync(other);
  const db = new AppDatabase(path.join(root, "state.sqlite"));
  let now = "2025-01-01T00:00:00.000Z";
  const memory = new MemoryService(db, "conversation-owner", () => now);
  t.after(() => {
    db.close();
    const realRoot = fs.realpathSync(root);
    assert.equal(path.dirname(realRoot), temp);
    assert.ok(path.basename(realRoot).startsWith("memory-conversation-context-"));
    fs.rmSync(realRoot, { recursive: true, force: true });
  });
  const context = (query, options = {}) => memory.context({
    query,
    projectPath: project,
    runId: "context-test",
    role: "assistant",
    ...options,
  });
  const preference = (text, { key = "test.report-layout", projectPath, kind = "preference" } = {}) =>
    memory.remember({ kind, key, text, value: text, projectPath });
  return { db, project, other, memory, context, preference, setClock: (value) => { now = value; } };
}

test("automatic context keeps the project preference and keeps independent matching memories", async (t) => {
  const f = fixture(t);
  const global = f.preference("Report layout defaults to columns");
  const project = f.preference("Report layout uses sequential paragraphs", { projectPath: f.project });
  const language = f.preference("Report layout labels are in Chinese", { key: "test.report-language" });
  const keyless = f.preference("Report layout includes page numbers", { key: "" });
  const fact = f.memory.remember({ kind: "fact", key: "test.report-layout", text: "Report layout template path is docs/report.md" });

  const result = await f.context("Report layout");
  assert.deepEqual(new Set(result.items.map((item) => item.id)), new Set([project.id, language.id, keyless.id, fact.id]));
  assert.equal(result.items.find((item) => item.id === project.id).selectionReason, "当前有效画像");
  const usage = f.db.sql.prepare("SELECT item_id FROM memory_usage WHERE run_id=?").all("context-test");
  assert.ok(!usage.some((item) => item.item_id === global.id));

  for (const results of [await f.memory.search("Report layout", f.project), f.memory.recall("Report layout", f.project)]) {
    assert.ok(results.some((item) => item.id === global.id), "explicit recall still exposes matching scoped records");
    assert.ok(results.some((item) => item.id === project.id));
  }
});

test("a lower priority preference stays excluded when the winning profile exceeds its budget", async (t) => {
  const f = fixture(t);
  f.preference("Global layout columns", { kind: "profile" });
  const project = f.preference("Sequential report paragraphs", { kind: "profile", projectPath: f.project });

  const oldOnly = await f.context("columns", { profileBudget: 0 });
  assert.equal(oldOnly.profileChars, 0);
  assert.deepEqual(oldOnly.items, []);

  const relevantWinner = await f.context("Sequential report paragraphs", { profileBudget: 0 });
  assert.equal(relevantWinner.profileChars, 0);
  assert.deepEqual(relevantWinner.items.map((item) => item.id), [project.id]);
});

test("the global default applies again after project switch or forgetting the override", async (t) => {
  const f = fixture(t);
  const global = f.preference("Report layout defaults to columns");
  const project = f.preference("Report layout uses sequential paragraphs", { projectPath: f.project });
  const foreign = f.preference("Report layout uses an outline", { projectPath: f.other });

  assert.deepEqual((await f.context("Report layout")).items.map((item) => item.id), [project.id]);
  assert.deepEqual((await f.context("Report layout", { projectPath: f.other })).items.map((item) => item.id), [foreign.id]);
  assert.deepEqual((await f.context("Report layout", { projectPath: "" })).items.map((item) => item.id), [global.id]);
  f.memory.forget(project.id);
  assert.deepEqual((await f.context("Report layout")).items.map((item) => item.id), [global.id]);
  assert.deepEqual((await f.context("Report layout", { projectPath: f.other })).items.map((item) => item.id), [foreign.id]);
});

test("a preference corrected during retrieval uses the new version and keeps historical recall usable", async (t) => {
  const f = fixture(t);
  const old = f.preference("Report layout defaults to columns");
  const { promise: started, resolve: start } = Promise.withResolvers();
  const { promise: finished, resolve: finish } = Promise.withResolvers();
  f.memory.attachSemantic(async (_query, candidates) => {
    start();
    await finished;
    return candidates.map((item) => ({ ...item, semanticScore: 0.9 }));
  });

  const context = f.context("Report layout");
  await started;
  try {
    f.setClock("2025-01-03T00:00:00.000Z");
    f.memory.remember({ kind: "preference", text: "Report layout now uses paragraphs", value: "paragraphs", expectedVersion: 1, origin: "correction" }, old.id);
  } finally {
    finish();
  }
  const current = (await context).items;
  assert.deepEqual(current.map((item) => [item.id, item.version, item.value]), [[old.id, 2, "paragraphs"]]);
  const historical = f.memory.recall("Report layout", f.project, 10, "2025-01-02", "2025-01-04");
  assert.deepEqual(historical.map((item) => [item.id, item.version, item.value]), [[old.id, 1, old.value]]);
});
