import test from "node:test";
import assert from "node:assert/strict";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  readFileSync,
  rmSync,
  existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { AppDatabase } from "../src/database.ts";
import { MemoryService } from "../src/memory-service.ts";
import { PolicyService } from "../src/policy.ts";
import { RunService } from "../src/run-service.ts";
import { FileService } from "../src/file-service.ts";

import { ConnectorService } from "../src/connector-service.ts";
import { SessionService } from "../src/sessions.ts";
function fixture() {
  const root = mkdtempSync(path.join(tmpdir(), "pa-completion-acceptance-")),
    project = path.join(root, "project"),
    other = path.join(root, "other");
  mkdirSync(project);
  mkdirSync(other);
  const db = new AppDatabase(path.join(root, "state.sqlite")),
    policy = new PolicyService(db),
    memory = new MemoryService(db, "owner"),
    runs = new RunService(db, policy, "owner", project);
  return {
    root,
    project,
    other,
    db,
    policy,
    memory,
    runs,
    async close() {
      await runs.shutdown();
      db.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}
test("file APIs enforce project boundaries, private-file denial, CAS and unique edits", async () => {
  const f = fixture();
  try {
    const run = f.runs.begin({ mode: "coding" }),
      files = new FileService(f.policy);
    writeFileSync(path.join(f.project, ".env"), "PRIVATE");
    writeFileSync(path.join(f.other, "secret"), "OUTSIDE");
    files.write(run.identity, {
      path: "/project/code.txt",
      content: "before\n",
    });
    const first = files.read(run.identity, { path: "code.txt" });
    files.write(
      run.identity,
      {
        path: "code.txt",
        oldText: "before",
        newText: "after",
        expectedHash: first.hash,
      },
      true,
    );
    assert.throws(
      () =>
        files.write(run.identity, {
          path: "code.txt",
          content: "stale",
          expectedHash: first.hash,
        }),
      /更新/,
    );
    assert.throws(() => files.read(run.identity, { path: ".env" }), /凭据/);
    assert.throws(
      () => files.read(run.identity, { path: path.join(f.other, "secret") }),
      /权限/,
    );
    const research = f.runs.begin({ mode: "research" });
    assert.throws(
      () =>
        files.write(research.identity, { path: "code.txt", content: "bad" }),
      /权限/,
    );
    assert.equal(
      readFileSync(path.join(f.project, "code.txt"), "utf8"),
      "after\n",
    );
    f.runs.finish(run, { ok: true });
    f.runs.finish(research, { ok: true });
  } finally {
    await f.close();
  }
});
test("trusted worktree aliases preserve the parent resource ceiling and research reaches workers", async () => {
  const f = fixture();
  try {
    const parent = f.runs.begin({ mode: "coding" }),
      worker = f.runs.begin({
        kind: "worker",
        role: "worker",
        mode: "coding",
        parent: parent.identity,
        projectPath: f.other,
        authorizationRoot: f.project,
      });
    f.policy.check(
      worker.identity,
      "files:write",
      path.join(f.other, "result"),
    );
    f.runs.finish(parent, { ok: true });
    assert(f.policy.authenticate(worker.token));
    f.policy.revokeGrant(worker.identity.grantId);
    assert.equal(f.policy.authenticate(worker.token), undefined);
    f.runs.finish(worker, { ok: false });
    const research = f.runs.begin({ mode: "research" }),
      child = f.runs.begin({
        kind: "worker",
        role: "worker",
        mode: "research",
        parent: research.identity,
      });
    assert(!child.identity.actions.includes("files:write"));
    assert.throws(
      () =>
        f.runs.begin({
          kind: "worker",
          parent: research.identity,
          projectPath: f.other,
        }),
      /超出/,
    );
    f.runs.finish(child, { ok: true });
    f.runs.finish(research, { ok: true });
  } finally {
    await f.close();
  }
});
test("questions are durable, answer the active run, and stopped questions require a new attempt", async () => {
  const f = fixture();
  try {
    const context = f.runs.begin({ mode: "research" }),
      waiting = f.runs.ask(context.id, "请明确项目范围", context.signal),
      question = f.db.sql.prepare("SELECT * FROM runtime_interrupts").get();
    assert.equal(f.runs.detail(context.id).status, "waiting_input");
    assert(f.runs.answer(question.id, "只看当前项目").active);
    assert.deepEqual(await waiting, { answer: "只看当前项目" });
    const stopped = f.runs.ask(context.id, "下次继续吗", context.signal);
    f.runs.cancel(context.id);
    await assert.rejects(stopped);
    f.runs.finish(context, { ok: false });
    const second = f.db.sql
      .prepare("SELECT * FROM runtime_interrupts WHERE status='waiting'")
      .get();
    assert.equal(f.runs.answer(second.id, "继续").active, false);
    assert.equal(
      f.db.sql
        .prepare("SELECT status FROM runtime_interrupts WHERE id=?")
        .get(second.id).status,
      "needs_resume",
    );
  } finally {
    await f.close();
  }
});
test("imports retain original IDs and metadata, report changes, and preserve user corrections", async () => {
  const f = fixture();
  try {
    const entry = {
      pageId: "notion-original-1",
      kind: "taste",
      text: "优先中文",
      date: "2025-01-01",
      key: "communication.language",
      value: "中文",
      metadata: { oldType: "taste" },
    };
    assert.equal(f.memory.importEntries([entry], "legacy"), 1);
    const item = f.memory.list()[0];
    f.memory.remember(
      {
        kind: "preference",
        text: "项目中用英文",
        key: item.attribute,
        value: "英文",
        origin: "correction",
        expectedVersion: item.version,
      },
      item.id,
    );
    assert.equal(
      f.memory.importEntries(
        [entry, { ...entry, text: "被外部修改" }],
        "legacy",
      ),
      0,
    );
    const report = JSON.parse(
      f.db.sql
        .prepare(
          "SELECT report FROM memory_import_batches ORDER BY rowid DESC LIMIT 1",
        )
        .get().report,
    );
    assert.equal(report.duplicates, 1);
    assert.equal(report.conflicts.length, 1);
    assert.equal(f.memory.get(item.id).value, "英语");
    assert.equal(f.memory.get(item.id).body, "项目中用英文", "canonical values must preserve the original user wording");
    assert.equal(
      f.memory.explain(item.id).imports[0].original.metadata.oldType,
      "taste",
    );
    f.memory.forget(item.id, true);
    assert.deepEqual(f.memory.explain(item.id).imports[0].original, {});
  } finally {
    await f.close();
  }
});
test("profile cache expiry and complete structured context budgets obey effective times", async () => {
  const f = fixture();
  try {
    const item = f.memory.remember({
      kind: "preference",
      key: "communication.language",
      value: "短期值",
      text: "临时偏好",
      validUntil: new Date(Date.now() + 160).toISOString(),
    });
    const before = await f.memory.context({
      query: "",
      projectPath: f.project,
      role: "assistant",
      runId: "before",
      budget: 1000,
    });
    assert(before.items.some((x) => x.id === item.id));
    assert(before.items[0].contextText.includes("短期值"));
    assert.equal(
      before.totalChars,
      before.items.reduce((n, x) => n + x.contextText.length + 1, 0),
    );
    await delay(180);
    const after = await f.memory.context({
      query: "",
      projectPath: f.project,
      role: "assistant",
      runId: "after",
      budget: 1000,
    });
    assert(!after.items.some((x) => x.id === item.id));
  } finally {
    await f.close();
  }
});
test("Chinese names, aliases, paths and numbers are recalled without leaking another project", async () => {
  const f = fixture();
  try {
    for (const [key, text] of [
      ["李雷", "李雷负责测试"],
      ["PA42", "PA42 项目使用 Vue"],
      ["src/main.ts", "入口位于 src/main.ts"],
      ["8787", "服务端口 8787"],
      ["向量检索", "使用本地向量检索"],
    ])
      f.memory.remember({ kind: "project", text, projectPath: f.project });
    f.memory.remember({
      kind: "project",
      text: "李雷的私有另一个项目",
      projectPath: f.other,
    });
    const start = performance.now();
    for (const query of ["李雷", "PA42", "src/main.ts", "8787", "向量检索"]) {
      const result = f.memory.recall(query, f.project);
      assert(result.length > 0, query);
      assert(!result.some((x) => x.scope === f.other));
    }
    assert(performance.now() - start < 300, "local lexical benchmark");
    const ownerResults = await f.memory.search("李雷", "", 100, {
      allProjects: true,
    });
    assert(ownerResults.some((item) => item.scope === f.other));
    const agentResults = await f.memory.search("李雷", f.project);
    assert(!agentResults.some((item) => item.scope === f.other));
  } finally {
    await f.close();
  }
});
test("connector adapters require declared capabilities, exact targets and readonly roles", async () => {
  const f = fixture();
  try {
    const connectors = new ConnectorService(f.db, f.policy);
    let calls = 0;
    connectors.register({
      id: "browser",
      operations: {
        read: {
          action: "web:read",
          targets: ["docs.example.com"],
          write: false,
        },
        send: {
          action: "memory:write",
          targets: ["fixed-channel"],
          write: true,
        },
      },
      invoke: async () => {
        calls++;
        return { ok: true };
      },
    });
    const context = f.runs.begin({ mode: "research" });
    await connectors.invoke(
      context.identity,
      "browser",
      "read",
      "docs.example.com",
      {},
    );
    await assert.rejects(
      () =>
        connectors.invoke(context.identity, "browser", "read", "127.0.0.1", {}),
      /范围/,
    );
    await assert.rejects(
      () =>
        connectors.invoke(
          context.identity,
          "browser",
          "send",
          "fixed-channel",
          {},
        ),
      /权限/,
    );
    assert.equal(calls, 1);
    f.runs.finish(context, { ok: true });
  } finally {
    await f.close();
  }
});
test("native session projections retain branch ancestry, compaction and the exact file hash", async () => {
  const f = fixture();
  try {
    const sessions = new SessionService(
        f.db,
        path.join(f.root, "sessions"),
        async () => "",
      ),
      file = path.join(f.root, "native.jsonl");
    writeFileSync(
      file,
      [
        { type: "session", id: "native-session" },
        { type: "message", id: "a", parentId: null },
        { type: "message", id: "b", parentId: "a" },
        { type: "compaction", id: "c", parentId: "a" },
      ]
        .map(JSON.stringify)
        .join("\n"),
    );
    sessions.record("projection", "default", file);
    const projection = f.db.sql
      .prepare("SELECT * FROM run_native_sessions")
      .get();
    assert.equal(projection.compactions, 1);
    assert.equal(projection.session_id, "native-session");
    assert.equal(
      f.db.sql
        .prepare(
          "SELECT parent_id FROM native_session_entries WHERE entry_id='c'",
        )
        .get().parent_id,
      "a",
    );
  } finally {
    await f.close();
  }
});
