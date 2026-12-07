import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { AppDatabase } from "../src/database.ts";
import { MemoryService } from "../src/memory-service.ts";
import { parsePreferenceText } from "../src/preference-normalization.ts";

function fixture(t) {
  const parent = fs.realpathSync(os.tmpdir());
  const root = fs.mkdtempSync(path.join(parent, "pa-preference-conflicts-"));
  const project = path.join(root, "a"), other = path.join(root, "b");
  fs.mkdirSync(project); fs.mkdirSync(other);
  const db = new AppDatabase(path.join(root, "test.sqlite"));
  let tick = 0;
  const memory = new MemoryService(db, "owner", () => new Date(Date.UTC(2025, 0, 1, 0, 0, tick++)).toISOString());
  const pref = (text, extra = {}) => ({ kind: "preference", text, sourceId: `user:${tick}`, ...extra });
  const context = (runId = "next-chat", projectPath = project) => memory.context({ query: "回答语言", projectPath, runId, role: "assistant" });
  const legacy = (text, extra = {}) => {
    const item = memory.remember(pref("旧版本原始记录", extra));
    db.sql.prepare("UPDATE memory_items SET body=? WHERE id=?").run(text, item.id);
    db.sql.prepare("UPDATE memory_versions SET body=? WHERE item_id=?").run(text, item.id);
    memory.timeline.record(memory.get(item.id));
    return memory.get(item.id);
  };
  t.after(() => {
    db.close();
    const absolute = fs.realpathSync(root);
    assert.equal(path.dirname(absolute), parent);
    assert(path.basename(absolute).startsWith("pa-preference-conflicts-"));
    fs.rmSync(absolute, { recursive: true, force: true });
  });
  return { db, root, memory, project, other, pref, context, legacy };
}

test("plain Chinese and Japanese preferences share one attribute, version and history", async (t) => {
  const f = fixture(t);
  const first = f.memory.write(f.pref("以后用中文回答")).item;
  assert.equal(first.attribute, "communication.language");
  assert.equal(first.value, "中文");
  await f.context("request-ja");
  const updated = f.memory.write(f.pref("记住，以后用 日语回答"), undefined, "request-ja").item;
  assert.equal(updated.id, first.id);
  assert.equal(updated.version, 2);
  assert.equal(updated.value, "日语");
  assert.equal(f.memory.list().length, 1);
  assert.deepEqual(f.memory.explain(first.id).versions.map((item) => item.body), ["记住，以后用 日语回答", "以后用中文回答"]);
  assert.deepEqual((await f.context("brand-new-conversation", f.other)).items.map((item) => item.value), ["日语"]);
});

test("typed aliases, profile misclassification and natural text resolve the same setting", async (t) => {
  const f = fixture(t);
  const first = f.memory.write(f.pref("默认用中文回复", { kind: "profile", key: "reply.language", value: "Chinese" })).item;
  assert.equal(first.kind, "preference");
  const preview = f.memory.preview(f.pref("以后用日文回答"));
  assert.equal(preview.action, "update");
  assert.equal(preview.current.id, first.id);
  const corrected = f.memory.write(f.pref("以后用日文回答", { expectedVersion: first.version, origin: "correction" }), first.id).item;
  assert.equal(corrected.value, "日语");
  assert.equal(f.memory.list().length, 1);
});

test("write without an observed version queues a visible update instead of overwriting", (t) => {
  const f = fixture(t);
  const first = f.memory.write(f.pref("以后用中文回答")).item;
  const before = f.memory.list().length;
  const preview = f.memory.preview(f.pref("以后用日语回答"));
  assert.equal(preview.current.value, "中文");
  assert.equal(preview.input.value, "日语");
  assert.equal(f.memory.list().length, before, "preview is read-only");
  const { proposal } = f.memory.write(f.pref("以后用日语回答"));
  assert.equal(proposal.status, "pending");
  assert.equal(f.memory.get(first.id).value, "中文");
  const detail = f.memory.proposals()[0];
  assert.equal(detail.current.value, "中文");
  assert.equal(detail.input.value, "日语");
  const accepted = f.memory.resolveProposal(proposal.id, true);
  assert.equal(accepted.id, first.id);
  assert.equal(accepted.value, "日语");
});

test("concurrent edits cannot overwrite a newer preference using stale automatic context", async (t) => {
  const f = fixture(t);
  const first = f.memory.write(f.pref("以后用中文回答")).item;
  await f.context("older-request");
  f.memory.remember(f.pref("以后用英语回答", { origin: "correction", expectedVersion: 1 }), first.id);
  assert.throws(() => f.memory.write(f.pref("以后用日语回答"), undefined, "older-request"), /版本冲突/);
  assert.equal(f.memory.get(first.id).value, "英语");
  f.memory.observe("older-request", [f.memory.get(first.id)]);
  assert.equal(f.memory.write(f.pref("以后用日语回答"), undefined, "older-request").item.version, 3);
});

test("global and project overrides stay separate across project switches", async (t) => {
  const f = fixture(t);
  const global = f.memory.write(f.pref("以后用中文回答")).item;
  const scoped = f.memory.write(f.pref("以后用日语回答", { projectPath: f.project })).item;
  assert.notEqual(global.id, scoped.id);
  assert.deepEqual((await f.context("a")).items.map((item) => item.value), ["日语"]);
  assert.deepEqual((await f.context("b", f.other)).items.map((item) => item.value), ["中文"]);
  const foreign = new MemoryService(f.db, "another-user");
  assert.equal(foreign.list().length, 0);
  assert.throws(() => foreign.remember(f.pref("以后用英语回答", { expectedVersion: 1 }), global.id), /不存在/);
});

test("legacy keyless preferences are matched without a startup rewrite or lost evidence", async (t) => {
  const f = fixture(t);
  const old = f.legacy("以后用中文回答", { sourceId: "original-legacy" });
  assert.equal(old.attribute, "");
  assert.equal(f.memory.preview(f.pref("以后用日语回答")).current.id, old.id);
  assert.equal(f.memory.get(old.id).attribute, "", "read-only recognition must not rewrite existing data");
  await f.context("legacy-update");
  const current = f.memory.write(f.pref("以后用日语回答"), undefined, "legacy-update").item;
  assert.equal(current.id, old.id);
  assert.equal(current.attribute, "communication.language");
  assert.equal(f.memory.explain(old.id).evidence[0].source_id, "original-legacy");
  assert.equal(f.memory.explain(old.id).versions.length, 2);
});

test("multiple legacy conflicts require review and merge atomically while preserving history", async (t) => {
  const f = fixture(t);
  const one = f.legacy("以后用中文回答"), two = f.legacy("以后用英语回答");
  assert.deepEqual((await f.context("legacy-conflict")).items, [], "unresolved contradictory defaults must not enter a new conversation");
  const { proposal } = f.memory.write(f.pref("以后用日语回答"));
  assert.equal(f.memory.proposals()[0].input.conflicts.length, 2);
  const current = f.memory.resolveProposal(proposal.id, true);
  assert.equal(current.value, "日语");
  assert.equal(f.memory.list().length, 1);
  assert.deepEqual((await f.context("resolved-conflict")).items.map(item => item.value), ["日语"]);
  const retired = current.id === one.id ? two : one;
  assert.equal(f.memory.get(retired.id).status, "inactive");
  assert.equal(f.memory.explain(retired.id).versions.length, 1);
  assert.equal(f.memory.explain(retired.id).superseded.replacement_id, current.id);
  assert.equal(f.memory.excluded(f.memory.explain(retired.id).evidence[0].source_id), false, "merging must not exclude original user messages");
});

test("a changed conflict member rolls back the entire merge", (t) => {
  const f = fixture(t);
  const one = f.legacy("以后用中文回答"), two = f.legacy("以后用英语回答");
  const { proposal } = f.memory.write(f.pref("以后用日语回答"));
  f.db.sql.prepare("UPDATE memory_items SET version=version+1 WHERE id=?").run(one.id);
  assert.throws(() => f.memory.resolveProposal(proposal.id, true), /已变化/);
  assert.equal(f.memory.get(one.id).status, "active");
  assert.equal(f.memory.get(two.id).status, "active");
  assert.equal(f.db.sql.prepare("SELECT count(*) AS n FROM memory_supersessions").get().n, 0);
});

test("stale proposals show the current value and require an explicit fresh-version decision", (t) => {
  const f = fixture(t);
  const first = f.memory.write(f.pref("以后用中文回答")).item;
  const { proposal } = f.memory.write(f.pref("以后用日语回答"));
  f.memory.remember(f.pref("以后用英语回答", { expectedVersion: 1 }), first.id);
  assert.equal(f.memory.proposals()[0].stale, true);
  assert.equal(f.memory.proposals()[0].current.value, "英语");
  assert.throws(() => f.memory.resolveProposal(proposal.id, true), /已变化|版本冲突/);
  assert.equal(f.memory.resolveProposal(proposal.id, true, { targetId: first.id, expectedVersion: 2 }).value, "日语");
});

test("unstructured or conditional preferences stay pending with an explicit replace-or-add decision", (t) => {
  const f = fixture(t);
  const first = f.memory.write(f.pref("我希望解释时先展示思路")).proposal;
  assert.equal(f.memory.list().length, 0);
  assert.throws(() => f.memory.resolveProposal(first.id, true), /选择替换目标/);
  const old = f.memory.resolveProposal(first.id, true, { targetId: null });
  const next = f.memory.write(f.pref("解释时多举生活中的例子")).proposal;
  assert.equal(f.memory.proposals().find((item) => item.id === next.id).alternatives[0].id, old.id);
  const changed = f.memory.resolveProposal(next.id, true, { targetId: old.id, expectedVersion: 1 });
  assert.equal(changed.id, old.id);
  assert.equal(changed.version, 2);
  for (const text of ["这次用日语回答", "如果讨论日本项目，用日语回答", "比如以后用日语回答", "以后中文和日语轮流回答", "以后中文回答，先给结论"])
    assert.equal(f.memory.write(f.pref(text)).proposal.status, "pending", text);
  assert.equal(f.memory.list().length, 1);
});

test("uncertain proposals cannot target another scope or owner", (t) => {
  const f = fixture(t);
  const other = f.memory.remember(f.pref("项目专用格式", { projectPath: f.other }));
  const { proposal } = f.memory.write(f.pref("我希望用另一个格式"));
  assert.throws(() => f.memory.resolveProposal(proposal.id, true, { targetId: other.id, expectedVersion: 1 }), /作用域/);
  assert.equal(f.memory.get(other.id).version, 1);
});

test("background inference never overrides explicit preferences and rejection keeps defaults", (t) => {
  const f = fixture(t);
  const first = f.memory.write(f.pref("以后用中文回答")).item;
  const { proposal } = f.memory.write(f.pref("以后用日语回答", { origin: "inferred" }));
  assert.equal(f.memory.get(first.id).version, 1);
  f.memory.resolveProposal(proposal.id, false);
  assert.equal(f.memory.get(first.id).value, "中文");
});

test("forgotten roots cannot be reintroduced by accepting pending preference proposals", (t) => {
  const f = fixture(t);
  const { proposal } = f.memory.write(f.pref("我喜欢带例子的解释", { sourceId: "derived", rootSourceIds: ["root"] }));
  const fact = f.memory.remember({ kind: "fact", text: "原始来源", sourceId: "root" });
  f.memory.forget(fact.id, true, 1);
  assert.throws(() => f.memory.resolveProposal(proposal.id, true, { targetId: null }), /不存在|遗忘/);
  assert.equal(f.memory.list().length, 0);
});

test("normalization respects negation and does not interpret quotes or programming facts", (t) => {
  const f = fixture(t);
  assert.deepEqual(parsePreferenceText("以后回答简洁一些"), { key: "communication.concise", value: true });
  assert.deepEqual(parsePreferenceText("以后回答详细一些"), { key: "communication.concise", value: false });
  assert.deepEqual(parsePreferenceText("不要先给结论"), { key: "communication.conclusionFirst", value: false });
  assert.equal(parsePreferenceText("不要用中文回答"), undefined);
  assert.equal(parsePreferenceText('他说“以后用日语回答”'), undefined);
  const project = f.memory.write({ kind: "project", text: "以后用日语回答", projectPath: f.project }).item;
  assert.equal(project.attribute, "");
  assert.throws(() => f.memory.write(f.pref("以后用日语回答", { key: "communication.language", value: "中文" })), /不一致/);
  assert.equal(f.memory.write(f.pref("From now on reply in Japanese")).item.value, "日语");
});

test("an unparsed correction cannot silently retain the old structured value under new wording", (t) => {
  const f = fixture(t);
  const first = f.memory.write(f.pref("以后用中文回答")).item;
  const changed = f.memory.write(f.pref("回答时使用日本的语言来组织表达", { origin: "correction", expectedVersion: 1 }), first.id);
  assert.equal(changed.proposal.status, "pending");
  assert.equal(f.memory.get(first.id).value, "中文");
  assert.equal(f.memory.proposals()[0].input.value, undefined);
  assert.throws(() => f.memory.resolveProposal(changed.proposal.id, true), /缺少明确值/);
  assert.throws(() => f.memory.write(f.pref("以后用日语回答", { key: "communication.concise", value: true })), /所选属性不一致/);
});
