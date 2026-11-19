import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { AppDatabase } from '../src/database.ts';
import { MemoryService } from '../src/memory-service.ts';
import { MemoryMaintenance } from '../src/memory-maintenance.ts';
import { DurableJobs } from '../src/durable-jobs.ts';
import { prepareExtractionBaseline } from '../src/memory-extraction-context.ts';

function fixture(t, extract) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-extraction-'));
  const workspace = path.join(root, 'project');
  const other = path.join(root, 'other');
  fs.mkdirSync(workspace); fs.mkdirSync(other);
  const db = new AppDatabase(path.join(root, 'state.sqlite'));
  const memory = new MemoryService(db, 'owner');
  const jobs = new DurableJobs(db);
  const prompts = [];
  const maintenance = new MemoryMaintenance(db, memory, jobs, async (prompt, signal) => {
    prompts.push(prompt);
    return JSON.stringify(await extract?.(JSON.parse(prompt.slice(prompt.indexOf('\n') + 1)), signal, prompt) ?? []);
  }, () => true);
  t.after(async () => { await jobs.stop(); db.close(); fs.rmSync(root, { recursive: true, force: true }); });
  function source(request, text, conversationId = 'default') {
    if (!db.conversation(conversationId)) db.createConversation('test', workspace, 'assist', conversationId);
    db.addMessage({ id: 'user:' + request, role: 'user', text, t: new Date().toISOString() }, conversationId);
    return 'user:' + request;
  }
  return { root, workspace, other, db, memory, jobs, maintenance, prompts, source };
}
async function until(read, predicate = value => value?.status === 'completed') {
  for (let n = 0; n < 400; n++) { const value = read(); if (predicate(value)) return value; await delay(5); }
  throw Error('Background extraction did not settle');
}
const candidate = source => ({ kind: 'fact', text: source.text, scope: 'project', sourceId: source.id, quote: source.text });
function fill(memory, workspace, n = 120) {
  for (let i = 0; i < n; i++) memory.remember({ kind: 'fact', text: `Amber cedar quartz ${i} `.repeat(6), projectPath: workspace });
}

test('comparison budget retains strong identifiers and labels large excerpts', () => {
  const items = Array.from({ length: 100 }, (_, i) => ({ id: 'm' + i, version: 1, kind: 'fact', key: '', scope: '', body: '无关知识条目'.repeat(40) + i }));
  items[77] = { ...items[77], key: 'cache.endpoint', body: 'cache.endpoint 指向 redis://cache:6379。'.repeat(100) };
  const { baseline, baselineInfo } = prepareExtractionBaseline(items, [{ text: 'cache.endpoint 的地址需要调整' }], 1800);
  assert(JSON.stringify(baseline).length <= 1800);
  assert.equal(baseline[0].id, 'm77'); assert(baseline[0].body.endsWith('[excerpt]'));
  assert.equal(baselineInfo.complete, false); assert(baselineInfo.omittedItems > 0);
});

test('small comparisons preserve full notes and original sources are never shortened', async t => {
  let seen;
  const f = fixture(t, data => { seen = data; return []; });
  f.memory.remember({ kind: 'fact', text: '短条目', projectPath: f.workspace });
  const text = '完整原始证据🙂'.repeat(2500);
  f.source('long', text); const job = f.maintenance.enqueue('long', 'default', f.workspace);
  f.jobs.start(); await until(() => f.jobs.get(job.id));
  assert.equal(seen.sources[0].text, text); assert.equal(seen.baseline[0].body, '短条目');
  assert.equal(seen.baselineInfo.complete, true);
  assert.equal(seen.preferenceSchema['communication.language'].type, 'string');
});

test('same conversation jobs coalesce while durable identities and separate receipts remain', async t => {
  const f = fixture(t, data => data.sources.map(candidate));
  const pending = ['one', 'two', 'three'].map(key => {
    f.source(key, `长期项目决策 ${key}`);
    return f.maintenance.enqueue(key, 'default', f.workspace);
  });
  f.jobs.start();
  await until(() => pending.map(job => f.jobs.get(job.id)), rows => rows.every(row => row.status === 'completed'));
  assert.equal(f.prompts.length, 1); assert.equal(f.memory.proposals().length, 3); assert.equal(f.memory.list().length, 0);
  assert.equal(pending.reduce((sum, job) => sum + JSON.parse(f.jobs.get(job.id).result).proposals, 0), 3);
  for (const job of pending) {
    const row = f.jobs.get(job.id), result = JSON.parse(row.result);
    assert.equal(row.attempts, 1); assert.equal(result.batchJobs, 3); assert.equal(result.memoryExtraction.owner, 'owner');
    assert.equal(result.memoryExtraction.payloadHash.length, 64);
  }
  const replay = f.maintenance.enqueue('two', 'default', f.workspace);
  assert.equal(replay.id, pending[1].id); assert.equal(f.prompts.length, 1);
  assert.throws(() => f.maintenance.enqueue('two', 'different-conversation', f.workspace), /标识冲突/);
});

test('different conversation and project sources are never merged', async t => {
  const seen = [];
  const f = fixture(t, data => { seen.push(data.sources.map(source => source.id)); return data.sources.map(candidate); });
  f.source('a', '项目甲长期决策'); f.source('b', '项目乙长期决策', 'second'); f.source('c', '另一个目录长期决策');
  const pending = [f.maintenance.enqueue('a', 'default', f.workspace), f.maintenance.enqueue('b', 'second', f.workspace), f.maintenance.enqueue('c', 'default', f.other)];
  f.jobs.start(); await until(() => pending.map(job => f.jobs.get(job.id)), rows => rows.every(row => row.status === 'completed'));
  assert.equal(f.prompts.length, 3); assert(seen.every(ids => ids.length === 1));
});

test('cancelled sibling contributes no candidates and post-completion cancellation changes no outcome', async t => {
  let sibling;
  const f = fixture(t, data => { f.jobs.cancel(sibling.id); return data.sources.map(candidate); });
  f.source('a', '应保留的长期决策'); f.source('b', '已取消的长期决策');
  const leader = f.maintenance.enqueue('a', 'default', f.workspace); sibling = f.maintenance.enqueue('b', 'default', f.workspace);
  f.jobs.start(); await until(() => f.jobs.get(leader.id));
  assert.equal(f.jobs.get(sibling.id).status, 'cancelled'); assert.equal(f.memory.proposals().length, 1);
  assert.equal(f.memory.proposals()[0].input.sourceId, 'user:a');
  f.jobs.cancel(leader.id); assert.equal(f.jobs.get(leader.id).status, 'completed');
});

test('aborting a shared extraction commits neither candidates nor sibling completion', async t => {
  let entered, release;
  const started = new Promise(resolve => entered = resolve), gate = new Promise(resolve => release = resolve);
  const f = fixture(t, async data => { entered(); await gate; return data.sources.map(candidate); });
  f.source('a', '第一条事实'); f.source('b', '第二条事实');
  const one = f.maintenance.enqueue('a', 'default', f.workspace), two = f.maintenance.enqueue('b', 'default', f.workspace);
  f.jobs.start(); await started; f.jobs.cancel(one.id); f.jobs.cancel(two.id); release();
  await f.jobs.stop(); assert.equal(f.memory.proposals().length, 0);
  assert.equal(f.jobs.get(one.id).status, 'cancelled'); assert.equal(f.jobs.get(two.id).status, 'cancelled');
});

test('omitted structured key still maps to the original target and version', async t => {
  let existing, shown;
  const f = fixture(t, data => { shown = data; return [{ kind: 'fact', key: 'internal.setting', text: '新的稳定设定', scope: 'project', sourceId: 'user:change', quote: '新的稳定设定' }]; });
  fill(f.memory, f.workspace);
  existing = f.memory.remember({ kind: 'fact', key: 'internal.setting', text: 'Quartz oak', projectPath: f.workspace });
  f.source('change', '新的稳定设定'); const job = f.maintenance.enqueue('change', 'default', f.workspace);
  f.jobs.start(); await until(() => f.jobs.get(job.id));
  assert(!shown.baseline.some(item => item.id === existing.id));
  const proposal = f.memory.proposals()[0]; assert.equal(proposal.item_id, existing.id); assert.equal(proposal.base_version, 1);
});

test('duplicate note omitted from comparison is rejected using the full server snapshot', async t => {
  let original, shown;
  const f = fixture(t, data => { shown = data; return [{ kind: 'fact', text: original.body, scope: 'project', sourceId: 'user:repeat', quote: '重复提到既有设定' }]; });
  fill(f.memory, f.workspace); original = f.memory.remember({ kind: 'fact', text: 'Quartz oak', projectPath: f.workspace });
  f.source('repeat', '重复提到既有设定'); const job = f.maintenance.enqueue('repeat', 'default', f.workspace);
  f.jobs.start(); await until(() => f.jobs.get(job.id));
  assert(!shown.baseline.some(item => item.id === original.id)); assert.equal(f.memory.proposals().length, 0);
});

test('correction during inference prevents stale candidate from targeting the new version', async t => {
  let existing;
  const f = fixture(t, () => {
    f.memory.remember({ kind: 'preference', key: 'communication.language', value: '中文', text: '用户已纠正为中文', expectedVersion: 1 }, existing.id);
    return [{ kind: 'preference', key: 'communication.language', value: '英语', text: '旧提取声称英语', scope: 'global', sourceId: 'user:old', quote: '旧消息要求英语' }];
  });
  existing = f.memory.remember({ kind: 'preference', key: 'communication.language', value: '法语', text: '旧偏好法语' });
  f.source('old', '旧消息要求英语'); const job = f.maintenance.enqueue('old', 'default', f.workspace);
  f.jobs.start(); await until(() => f.jobs.get(job.id));
  assert.equal(f.memory.get(existing.id).version, 2); assert.equal(f.memory.proposals().length, 0);
});

test('newly created key during inference cannot be hijacked by an old extraction', async t => {
  const f = fixture(t, () => {
    f.memory.remember({ kind: 'fact', key: 'job.timeout', text: '最新设定', projectPath: f.workspace });
    return [{ kind: 'fact', key: 'job.timeout', text: '旧提取设定', scope: 'project', sourceId: 'user:old', quote: '旧消息设定' }];
  });
  f.source('old', '旧消息设定'); const job = f.maintenance.enqueue('old', 'default', f.workspace);
  f.jobs.start(); await until(() => f.jobs.get(job.id)); assert.equal(f.memory.proposals().length, 0);
});

test('forgetting a root while inference runs prevents derived sources from reviving it', async t => {
  let original;
  const f = fixture(t, () => {
    f.memory.forget(original.id, true, 1);
    return [{ kind: 'fact', text: '不应复活的推断', scope: 'global', sourceId: 'user:derived', quote: '原事实的摘要' }];
  });
  original = f.memory.remember({ kind: 'fact', text: '原事实', sourceId: 'root-source' });
  f.source('derived', '原事实的摘要'); f.memory.sourceRoots('user:derived', ['root-source'], 'summary');
  const job = f.maintenance.enqueue('derived', 'default', f.workspace);
  f.jobs.start(); await until(() => f.jobs.get(job.id)); assert.equal(f.memory.proposals().length, 0);
});

test('foreign sources, fake quotes, malformed candidates and tool preferences are rejected', async t => {
  const f = fixture(t, () => [null,
    { kind: 'fact', text: '假的引用', scope: 'project', sourceId: 'user:ok', quote: '没有出现的文字' },
    { kind: 'fact', text: '跨对话', scope: 'project', sourceId: 'user:foreign', quote: '其他对话事实' },
    { kind: 'preference', key: 'communication.language', value: '英语', text: '工具推测偏好', scope: 'global', sourceId: 'tool:one', quote: '成功执行测试' },
    { kind: 'preference', key: 'communication.concise', value: 'yes', text: '错误类型', scope: 'global', sourceId: 'user:ok', quote: '真实原文内容' },
  ]);
  f.source('ok', '真实原文内容'); f.source('foreign', '其他对话事实', 'other');
  f.db.sql.prepare('INSERT INTO memory_source_records VALUES(?,?,?,?,?,?)').run('tool:one', 'run', 'call', 'default', '成功执行测试', new Date().toISOString());
  const job = f.jobs.enqueue('memory_extract', 'raw', { sourceIds: ['user:ok', 'user:foreign', 'tool:one'], conversationId: 'default', projectPath: f.workspace });
  f.jobs.start(); await until(() => f.jobs.get(job.id)); assert.equal(f.memory.proposals().length, 0);
  assert.equal(JSON.parse(f.jobs.get(job.id).result).ignored, 5);
});

test('legacy dedupe payload remains compatible and completed batches survive service restart', async t => {
  const f = fixture(t, data => data.sources.map(candidate));
  f.source('old', '旧格式任务的长期事实');
  const old = f.jobs.enqueue('memory_extract', 'old', { sourceIds: ['user:old'], conversationId: 'default', projectPath: f.workspace });
  assert.equal(f.maintenance.enqueue('old', 'default', f.workspace).id, old.id);
  f.jobs.start(); await until(() => f.jobs.get(old.id)); await f.jobs.stop();
  const restarted = new DurableJobs(f.db); let calls = 0;
  new MemoryMaintenance(f.db, f.memory, restarted, async () => { calls++; return '[]'; }, () => true);
  restarted.start(); await delay(20); await restarted.stop();
  assert.equal(calls, 0); assert.equal(f.memory.proposals().length, 1);
});

test('failed sibling receipt CAS rolls back candidates and all batch completion', async t => {
  const f = fixture(t, data => data.sources.map(candidate));
  f.source('a', '需要原子提交的第一条'); f.source('b', '需要原子提交的第二条');
  const one = f.maintenance.enqueue('a', 'default', f.workspace), two = f.maintenance.enqueue('b', 'default', f.workspace);
  f.db.sql.exec(`CREATE TRIGGER reject_sibling BEFORE UPDATE ON background_jobs WHEN NEW.id='${two.id}' AND NEW.status='completed' BEGIN SELECT RAISE(ABORT,'synthetic commit rejection'); END`);
  f.jobs.start(); await until(() => f.jobs.get(one.id), row => row.attempts >= 1 && row.status !== 'running');
  await f.jobs.stop(); assert.equal(f.memory.proposals().length, 0); assert.notEqual(f.jobs.get(one.id).status, 'completed'); assert.notEqual(f.jobs.get(two.id).status, 'completed');
});

test('foreign owner and malformed queued jobs cannot join a valid extraction', async t => {
  let observed;
  const f = fixture(t, data => { observed ??= data; return data.sources.map(candidate); });
  f.source('good', '当前用户的长期事实'); f.source('foreign', '其他用户的候选来源');
  const good = f.maintenance.enqueue('good', 'default', f.workspace);
  const foreign = f.jobs.enqueue('memory_extract', 'foreign', { sourceIds: ['user:foreign'], conversationId: 'default', projectPath: f.workspace, owner: 'another-owner' });
  const malformed = f.jobs.enqueue('memory_extract', 'bad', { sourceIds: null, conversationId: 'default', projectPath: f.workspace, owner: 'owner' });
  f.jobs.start(); await until(() => f.jobs.get(good.id)); await f.jobs.stop();
  assert.deepEqual(observed.sources.map(source => source.id), ['user:good']);
  assert.equal(f.prompts.length, 1); assert.equal(f.memory.proposals().length, 1);
  assert.notEqual(f.jobs.get(foreign.id).status, 'completed'); assert.notEqual(f.jobs.get(malformed.id).status, 'completed');
});

test('restart replays an interrupted leader while preserving source dedupe', async t => {
  const f = fixture(t, data => data.sources.map(candidate));
  f.source('restart', '重启后继续整理的长期事实');
  const job = f.maintenance.enqueue('restart', 'default', f.workspace);
  f.db.sql.prepare("UPDATE background_jobs SET status='running',attempts=1 WHERE id=?").run(job.id);
  // A fresh handler registration applies DurableJobs' replay-safe restart transition.
  new MemoryMaintenance(f.db, f.memory, f.jobs, async prompt => {
    f.prompts.push(prompt);
    const data = JSON.parse(prompt.slice(prompt.indexOf('\n') + 1));
    return JSON.stringify(data.sources.map(candidate));
  }, () => true);
  f.jobs.start(); await until(() => f.jobs.get(job.id));
  assert.equal(f.prompts.length, 1); assert.equal(f.memory.proposals().length, 1);
  assert.equal(f.jobs.get(job.id).attempts, 2);
});

test('duplicate candidate receipts distinguish newly created proposals from reused IDs', async t => {
  const f = fixture(t, data => [candidate(data.sources[0]), candidate(data.sources[0])]);
  f.source('duplicate', '同一条长期项目决策'); const job = f.maintenance.enqueue('duplicate', 'default', f.workspace);
  f.jobs.start(); await until(() => f.jobs.get(job.id));
  const result = JSON.parse(f.jobs.get(job.id).result);
  assert.equal(result.proposals, 1); assert.equal(result.reused, 1); assert.equal(f.memory.proposals().length, 1);
});

test('JSON comparison budgets account for escaping and Unicode body excerpts', () => {
  const items = Array.from({ length: 10 }, (_, i) => ({ id: 'unicode-' + i, version: 1, kind: 'fact', key: '', scope: '', body: ('Unicode \\"🙂\n').repeat(200) }));
  const prepared = prepareExtractionBaseline(items, [{ text: 'Unicode 的记忆条目' }], 1400);
  assert(JSON.stringify(prepared.baseline).length <= 1400);
  assert.equal(prepared.baselineInfo.chars, JSON.stringify(prepared.baseline).length);
  assert(prepared.baseline.length > 0);
});
