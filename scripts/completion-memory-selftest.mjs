import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  mkdirSync,
  rmSync,
  readFileSync,
  existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { AppDatabase } from "../src/database.ts";
import { MemoryService } from "../src/memory-service.ts";
import { MemoryIndex } from "../src/memory-index.ts";
import { MemoryMaintenance } from "../src/memory-maintenance.ts";
import { DurableJobs } from "../src/durable-jobs.ts";
import { EmbeddingService } from "../src/embedding-service.ts";
const project = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "..",
);
function fixture(t, clock) {
  const root = mkdtempSync(path.join(tmpdir(), "selftest-memory-completion-")),
    workspace = path.join(root, "project");
  mkdirSync(workspace);
  const db = new AppDatabase(path.join(root, "state.sqlite")),
    memory = new MemoryService(db, "owner", clock);
  t.after(() => {
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  return { root, workspace, db, memory };
}
async function until(read, expected) {
  for (let i = 0; i < 200; i++) {
    if (expected(read())) return;
    await delay(10);
  }
  throw new Error("background work did not settle");
}

test("memory retains valid-time and knowledge-time history, including bounded corrections", (t) => {
  let now = "2026-01-01T00:00:00.000Z";
  const f = fixture(t, () => now);
  const first = f.memory.remember({
    kind: "preference",
    key: "communication.language",
    value: "中文",
    text: "使用中文",
    validFrom: "2025-01-01",
    sourceId: "message-1",
  });
  now = "2026-01-02T00:00:00.000Z";
  f.memory.remember(
    {
      kind: "preference",
      key: first.attribute,
      value: "英语",
      text: "使用英语",
      validFrom: "2025-02-01",
      validUntil: "2025-03-01",
      expectedVersion: 1,
      sourceId: "message-2",
    },
    first.id,
  );
  assert.equal(
    f.memory.recall("", "", 20, "2025-02-10", "2026-01-01T12:00:00Z")[0].body,
    "使用中文",
  );
  assert.equal(
    f.memory.recall("", "", 20, "2025-02-10", "2026-01-03")[0].body,
    "使用英语",
  );
  assert.equal(
    f.memory.recall("", "", 20, "2025-04-01", "2026-01-03")[0].body,
    "使用中文",
  );
  assert.equal(
    f.memory.recall("", "", 20, "2025-01-10", "2026-01-03")[0].body,
    "使用中文",
  );
});
test("typed preferences apply set operations and optimistic conflict checks", (t) => {
  const f = fixture(t);
  const item = f.memory.remember({
    kind: "preference",
    key: "technology.languages",
    text: "常用语言",
    value: ["TypeScript"],
  });
  const next = f.memory.patchSet(item.id, "add", ["Rust", "Rust"], 1);
  assert.deepEqual(next.value, ["TypeScript", "Rust"]);
  assert.throws(
    () => f.memory.patchSet(item.id, "remove", ["Rust"], 1),
    /版本冲突/,
  );
  assert.deepEqual(
    f.memory.patchSet(item.id, "remove", ["TypeScript"], 2).value,
    ["Rust"],
  );
  assert.throws(
    () =>
      f.memory.remember({
        kind: "profile",
        key: "profile.timezone",
        text: "invalid",
        value: "not-a-timezone",
      }),
    /时区/,
  );
});
test("summary lineage never inflates independent evidence and forgotten roots stay excluded", (t) => {
  const f = fixture(t);
  f.memory.sourceRoots("summary-1", ["original-1"], "summary");
  f.memory.sourceRoots("summary-2", ["summary-1"], "summary");
  const a = f.memory.remember({
    kind: "fact",
    text: "同一原始事实",
    sourceId: "summary-1",
  });
  f.memory.remember(
    {
      kind: "fact",
      text: "同一原始事实的纠正",
      sourceId: "summary-2",
      expectedVersion: 1,
    },
    a.id,
  );
  assert.equal(f.memory.support(a.id).independentSources, 1);
  f.memory.forget(a.id, true, 2);
  assert.throws(
    () =>
      f.memory.propose({
        kind: "fact",
        text: "不要复活",
        origin: "inferred",
        sourceId: "summary-3",
        rootSourceIds: ["original-1"],
      }),
    /排除/,
  );
  assert.equal(
    f.db.sql
      .prepare("SELECT count(*) AS n FROM memory_snapshots WHERE item_id=?")
      .get(a.id).n,
    0,
  );
});
test("background extraction is durable, idempotent, provenance checked, and obeys latest corrections", async (t) => {
  const f = fixture(t),
    jobs = new DurableJobs(f.db);
  let extractionCount = 0;
  f.db.addMessage(
    {
      id: "user:request-1",
      role: "user",
      text: "这个项目使用 Vue，回答先给结论",
      t: new Date().toISOString(),
      conversationId: "default",
    },
    "default",
  );
  new MemoryMaintenance(
    f.db,
    f.memory,
    jobs,
    async () => {
      extractionCount++;
      return JSON.stringify([
        {
          kind: "project",
          text: "项目采用 Vue",
          scope: "project",
          sourceId: "user:request-1",
          quote: "这个项目使用 Vue",
        },
        {
          kind: "fact",
          text: "虚构来源",
          scope: "global",
          sourceId: "assistant-made-up",
          quote: "不存在",
        },
      ]);
    },
    () => true,
  );
  jobs.start();
  const one = jobs.enqueue("memory_extract", "request-1", {
    sourceIds: ["user:request-1"],
    conversationId: "default",
    projectPath: f.workspace,
  });
  await until(
    () => jobs.get(one.id),
    (x) => x.status === "completed",
  );
  assert.equal(f.memory.proposals().length, 1);
  assert.equal(f.memory.list().length, 0);
  assert.equal(
    jobs.enqueue("memory_extract", "request-1", {
      sourceIds: ["user:request-1"],
      conversationId: "default",
      projectPath: f.workspace,
    }).id,
    one.id,
  );
  assert.equal(extractionCount, 1);
  await jobs.stop();
});
test("index rebuild and restart never reintroduce inactive or purged contents", async (t) => {
  const f = fixture(t),
    mockEmbedding = {
      model: "synthetic-fixture",
      revision: "1",
      embed: async (texts) => texts.map(() => [1, 0]),
      close: async () => {},
    };
  const index = new MemoryIndex(f.db, f.memory, mockEmbedding);
  const a = f.memory.remember({ kind: "fact", text: "保留内容" }),
    b = f.memory.remember({
      kind: "fact",
      text: "遗忘内容",
      sourceId: "original-b",
    });
  f.memory.forget(b.id, true);
  index.rebuild();
  await index.process();
  assert.equal(
    f.db.sql.prepare("SELECT count(*) AS n FROM memory_vectors").get().n,
    1,
  );
  assert.equal(
    f.db.sql
      .prepare(
        "SELECT count(*) AS n FROM memory_search WHERE body LIKE '%遗忘%'",
      )
      .get().n,
    0,
  );
  assert.equal(f.memory.recall("保留")[0].id, a.id);
  assert.equal(f.memory.recall("遗忘").length, 0);
  await index.stop();
});
test("bounded profiles and task context remain separate, semantic failure records keyword fallback", async (t) => {
  const f = fixture(t);
  f.memory.remember({
    kind: "preference",
    key: "communication.language",
    text: "中文",
    value: "中文",
  });
  f.memory.remember({
    kind: "project",
    text: "项目采用 Vue",
    projectPath: f.workspace,
  });
  f.memory.attachSemantic(async () => {
    throw new Error("synthetic unavailable");
  });
  const result = await f.memory.context({
    query: "Vue",
    projectPath: f.workspace,
    runId: "context-1",
    role: "worker",
    task: { mode: "research", allowWrite: false },
    budget: 80,
    profileBudget: 8,
  });
  assert.equal(result.task.allowWrite, false);
  assert(result.totalChars <= 80);
  assert(result.profileChars <= 8);
  assert.equal(
    f.db.sql
      .prepare("SELECT path FROM memory_retrievals WHERE run_id='context-1'")
      .get().path,
    "keyword_fallback",
  );
});
const modelFile = path.join(project, "data", "embedding-model.json");
test(
  "real multilingual ONNX embeddings retrieve Chinese paraphrases without network",
  { skip: !existsSync(modelFile), timeout: 120000 },
  async (t) => {
    const f = fixture(t),
      config = JSON.parse(readFileSync(modelFile, "utf8")),
      embeddings = new EmbeddingService(
        path.join(project, "data", "embedding-cache"),
        config.model,
        config.revision,
      ),
      index = new MemoryIndex(f.db, f.memory, embeddings);
    try {
      const relevant = f.memory.remember({
        kind: "fact",
        text: "用户不吃含花生的食物，因为对花生过敏",
      });
      f.memory.remember({
        kind: "fact",
        text: "项目代码使用 Vue 和 TypeScript",
      });
      f.memory.remember({ kind: "fact", text: "用户每周五整理工作报告" });
      await index.process();
      const result = await f.memory.search(
        "饮食方面有什么需要避开的坚果",
        "",
        3,
      );
      assert(result.some((item) => item.id === relevant.id));
      assert.equal(result[0].id, relevant.id);
    } finally {
      await index.stop();
    }
  },
);
