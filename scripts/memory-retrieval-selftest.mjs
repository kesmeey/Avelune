import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AppDatabase } from '../src/database.ts';
import { MemoryService } from '../src/memory-service.ts';
import { MemoryIndex } from '../src/memory-index.ts';

function fixture(t, clock) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-retrieval-'));
  const workspace = path.join(root, 'project-a'), other = path.join(root, 'project-b');
  fs.mkdirSync(workspace); fs.mkdirSync(other);
  const db = new AppDatabase(path.join(root, 'state.sqlite'));
  const memory = new MemoryService(db, 'owner-a', clock);
  t.after(() => { db.close(); fs.rmSync(root, { recursive: true, force: true }); });
  return { root, workspace, other, db, memory };
}
const at = '2026-06-01T00:00:00.000Z';
function embeddings() {
  return { model: 'synthetic', revision: 'r1', embed: async () => [[1, 0]], close: async () => {} };
}
function vector(f, item, value, model = 'synthetic@r1') {
  f.db.sql.prepare('INSERT OR REPLACE INTO memory_vectors VALUES(?,?,?,?)')
    .run(item.id, item.version, model, JSON.stringify(value));
}
function traceSql(db) {
  const statements = [], prepare = db.sql.prepare.bind(db.sql);
  db.sql.prepare = sql => { statements.push(sql); return prepare(sql); };
  return statements;
}

test('scoped timeline filters before decoding unrelated snapshots, including another owner', t => {
  const f = fixture(t, () => '2026-01-01T00:00:00.000Z');
  const local = f.memory.remember({ kind: 'project', text: '项目 A 使用 SQLite', projectPath: f.workspace });
  const global = f.memory.remember({ kind: 'fact', text: '用户使用北京时间' });
  const foreign = f.memory.remember({ kind: 'project', text: '项目 B 使用 Redis', projectPath: f.other });
  const otherOwner = new MemoryService(f.db, 'owner-b');
  const privateItem = otherOwner.remember({ kind: 'fact', text: '另一个用户的私密记忆' });
  f.db.sql.prepare("UPDATE memory_snapshots SET snapshot='invalid JSON' WHERE item_id IN (?,?)")
    .run(foreign.id, privateItem.id);
  const ids = f.memory.recall('', f.workspace, 100, at, at).map(item => item.id).sort();
  assert.deepEqual(ids, [local.id, global.id].sort());
});

test('scope filtering follows each historical snapshot when a correction moves scope', t => {
  let now = '2026-01-01T00:00:00.000Z';
  const f = fixture(t, () => now);
  const item = f.memory.remember({ kind: 'project', text: '原始端口 8787', projectPath: f.workspace,
    validFrom: '2025-01-01' });
  now = '2026-01-02T00:00:00.000Z';
  f.memory.remember({ kind: 'project', text: '临时端口 8790', projectPath: f.other,
    validFrom: '2025-02-01', validUntil: '2025-03-01', expectedVersion: 1 }, item.id);
  assert.equal(f.memory.recall('', f.workspace, 10, '2025-02-10', '2026-01-01T12:00:00Z')[0].version, 1);
  assert.equal(f.memory.recall('', f.workspace, 10, '2025-02-10', '2026-01-03').length, 0);
  assert.equal(f.memory.recall('', f.other, 10, '2025-02-10', '2026-01-03')[0].version, 2);
  assert.equal(f.memory.recall('', f.workspace, 10, '2025-04-01', '2026-01-03')[0].version, 1);
  assert.equal(f.memory.recall('', f.other, 10, '2025-04-01', '2026-01-03').length, 0);
});

test('legacy snapshot migration backfills the scope of every version once', t => {
  let now = '2026-01-01T00:00:00.000Z';
  const f = fixture(t, () => now);
  const item = f.memory.remember({ kind: 'project', text: '端口 8787', projectPath: f.workspace,
    validFrom: '2025-01-01' });
  now = '2026-01-02T00:00:00.000Z';
  f.memory.remember({ kind: 'project', text: '端口 8790', projectPath: f.other,
    expectedVersion: 1, validFrom: '2025-02-01' }, item.id);
  f.db.sql.exec(`DROP INDEX memory_snapshots_scope;
    ALTER TABLE memory_snapshots RENAME TO snapshots_current;
    CREATE TABLE memory_snapshots(item_id TEXT NOT NULL,version INTEGER NOT NULL,snapshot TEXT NOT NULL,PRIMARY KEY(item_id,version));
    INSERT INTO memory_snapshots SELECT item_id,version,snapshot FROM snapshots_current;
    DROP TABLE snapshots_current;`);
  const migrated = new MemoryService(f.db, 'owner-a');
  assert.deepEqual(f.db.sql.prepare('SELECT version,scope FROM memory_snapshots ORDER BY version').all()
    .map(row => [Number(row.version), row.scope]), [[1, f.workspace], [2, f.other]]);
  assert.equal(migrated.recall('', f.workspace, 10, '2025-01-10', '2026-01-03')[0].version, 1);
  assert.equal(migrated.recall('', f.other, 10, '2025-02-10', '2026-01-03')[0].version, 2);
  assert.doesNotThrow(() => new MemoryService(f.db, 'owner-a'));
});

test('allProjects remains explicit and never bypasses owner or active-state isolation', t => {
  const f = fixture(t);
  const a = f.memory.remember({ kind: 'project', text: 'A 环境', projectPath: f.workspace });
  const b = f.memory.remember({ kind: 'project', text: 'B 环境', projectPath: f.other });
  const inactive = f.memory.remember({ kind: 'fact', text: '已经遗忘' });
  f.memory.forget(inactive.id);
  const other = new MemoryService(f.db, 'owner-b');
  other.remember({ kind: 'project', text: '其他用户环境', projectPath: f.workspace });
  assert.deepEqual(f.memory.recall('', f.workspace, 100).map(row => row.id), [a.id]);
  assert.deepEqual(f.memory.recall('', f.workspace, 100, undefined, undefined, true).map(row => row.id).sort(), [a.id, b.id].sort());
});

test('invalid legacy snapshot scope fails migration atomically instead of granting global scope', t => {
  const f = fixture(t);
  const item = f.memory.remember({ kind: 'project', text: '项目私有记忆', projectPath: f.workspace });
  const old = f.db.sql.prepare('SELECT snapshot FROM memory_snapshots WHERE item_id=?').get(item.id).snapshot;
  const invalid = JSON.parse(old); delete invalid.scope;
  f.db.sql.exec(`DROP INDEX memory_snapshots_scope;
    ALTER TABLE memory_snapshots RENAME TO snapshots_current;
    CREATE TABLE memory_snapshots(item_id TEXT NOT NULL,version INTEGER NOT NULL,snapshot TEXT NOT NULL,PRIMARY KEY(item_id,version));
    INSERT INTO memory_snapshots SELECT item_id,version,snapshot FROM snapshots_current;
    DROP TABLE snapshots_current;`);
  f.db.sql.prepare('UPDATE memory_snapshots SET snapshot=? WHERE item_id=?').run(JSON.stringify(invalid), item.id);
  assert.throws(() => new MemoryService(f.db, 'owner-a'), /作用域无效/);
  assert(!f.db.sql.prepare('PRAGMA table_info(memory_snapshots)').all().some(row => row.name === 'scope'));
  assert.equal(Number(f.db.sql.prepare('SELECT count(*) n FROM memory_snapshots').get().n), 1);
  f.db.sql.prepare('UPDATE memory_snapshots SET snapshot=? WHERE item_id=?').run(old, item.id);
  assert.doesNotThrow(() => new MemoryService(f.db, 'owner-a'));
});

test('hybrid search shares one scoped time snapshot and preserves fallback', async t => {
  const f = fixture(t);
  const mine = f.memory.remember({ kind: 'project', text: 'SQLite 用于持久化', projectPath: f.workspace });
  f.memory.remember({ kind: 'project', text: 'Redis 用于缓存', projectPath: f.other });
  const original = f.memory.timeline.at.bind(f.memory.timeline);
  let reads = 0;
  f.memory.timeline.at = (...args) => { reads++; return original(...args); };
  f.memory.attachSemantic(async (_query, candidates) => {
    assert.deepEqual(candidates.map(item => item.id), [mine.id]);
    return candidates.map(item => ({ ...item, semanticScore: .8 }));
  });
  assert.equal((await f.memory.search('数据怎样持久保存', f.workspace, 3))[0].id, mine.id);
  assert.equal(reads, 1);
  f.memory.attachSemantic(async () => { throw Error('model unavailable'); });
  assert.equal((await f.memory.search('SQLite', f.workspace, 3))[0].id, mine.id);
  assert.equal(reads, 2);
});

test('large candidate sets use bounded vector batches without changing stable ranking', async t => {
  const f = fixture(t);
  const items = [];
  f.db.transaction(() => {
    for (let n = 0; n < 600; n++) {
      const item = f.memory.remember({ kind: 'project', text: `独立条目 ${n}`, projectPath: f.workspace });
      vector(f, item, [1, 0]); items.push(item);
    }
  });
  const index = new MemoryIndex(f.db, f.memory, embeddings());
  const statements = traceSql(f.db);
  const found = await index.search('任意查询', items);
  assert.deepEqual(found.map(item => item.id), items.slice(0, 30).map(item => item.id));
  const reads = statements.filter(sql => /FROM json_each\(\?\) requested/.test(sql));
  assert(reads.length > 1 && reads.length < 10, `expected batches rather than 600 individual reads, got ${reads.length}`);
  assert(!statements.some(sql => /SELECT vector FROM memory_vectors WHERE item_id=\?/.test(sql)));
  await index.stop();
});

test('parsed-vector reuse checks replacement content, deletion, version and model revision', async t => {
  const f = fixture(t), embedding = embeddings();
  const item = f.memory.remember({ kind: 'project', text: '向量缓存条目', projectPath: f.workspace });
  vector(f, item, [1, 0]);
  const index = new MemoryIndex(f.db, f.memory, embedding);
  assert.equal((await index.search('query', [item])).length, 1);
  vector(f, item, [-1, 0]);
  assert.equal((await index.search('query', [item])).length, 0, 'same version replacement must replace the parsed vector');
  embedding.revision = 'r2';
  vector(f, item, [1, 0], 'synthetic@r2');
  assert.equal((await index.search('query', [item])).length, 1);
  f.db.sql.prepare('DELETE FROM memory_vectors WHERE item_id=?').run(item.id);
  assert.equal((await index.search('query', [item])).length, 0, 'cached vector must not survive deletion');
  vector(f, item, [1, 0], 'synthetic@r2');
  const next = f.memory.remember({ kind: 'project', text: '纠正后的缓存条目', projectPath: f.workspace,
    expectedVersion: 1 }, item.id);
  assert.equal((await index.search('query', [next])).length, 0, 'new version cannot use old version vector before indexing');
  vector(f, next, [1, 0], 'synthetic@r2');
  assert.equal((await index.search('query', [next]))[0].version, 2);
  f.memory.forget(item.id, true);
  assert.equal((await index.search('query', [next])).length, 0);
  await index.stop();
});

test('parsed vectors are reused within a bounded cache and rebuild cannot reuse old rows', async t => {
  const f = fixture(t), embedding = embeddings(), items = [];
  f.db.transaction(() => {
    for (let n = 0; n < 1100; n++) {
      const item = f.memory.remember({ kind: 'fact', text: `向量缓存的归属条目 ${n}` });
      vector(f, item, [1, 0]); items.push(item);
    }
  });
  const otherOwner = new MemoryService(f.db, 'owner-b');
  const foreign = otherOwner.remember({ kind: 'fact', text: '其他用户的向量必须保留' });
  const orphan = { id: 'unowned-vector', version: 1 };
  vector(f, foreign, [1, 0]); vector(f, orphan, [1, 0]);
  const index = new MemoryIndex(f.db, f.memory, embedding);
  const original = JSON.parse;
  let decoded = 0;
  JSON.parse = (text, ...args) => { if (text === '[1,0]') decoded++; return original(text, ...args); };
  try {
    await index.search('query', items.slice(0, 10));
    assert.equal(decoded, 10);
    await index.search('query', items.slice(0, 10));
    assert.equal(decoded, 10, 'unchanged stored vectors should not be decoded twice');
    await index.search('query', items);
    const previous = decoded;
    await index.search('query', items.slice(0, 1));
    assert.equal(decoded, previous + 1, 'large populations should evict old parsed entries');
    // A rebuild cleans this owner's derived rows. Inactive items must not be
    // reindexed, while foreign and unowned rows are outside this operation.
    f.db.sql.prepare("UPDATE memory_items SET status='inactive' WHERE owner=?").run(f.memory.owner);
    index.rebuild();
    assert.equal((await index.search('query', items)).length, 0);
    assert.equal(f.db.sql.prepare('SELECT count(*) n FROM memory_vectors WHERE item_id=?').get(foreign.id).n, 1);
    assert.equal(f.db.sql.prepare('SELECT count(*) n FROM memory_vectors WHERE item_id=?').get(orphan.id).n, 1);
  } finally { JSON.parse = original; await index.stop(); }
});

test('owner generation drops parsed vectors on the next search after forgetting', async t => {
  const f = fixture(t), embedding = embeddings();
  const forgotten = f.memory.remember({ kind: 'project', text: '待遗忘条目', projectPath: f.workspace });
  const retained = f.memory.remember({ kind: 'project', text: '保留条目', projectPath: f.workspace });
  vector(f, forgotten, [1, 0]); vector(f, retained, [1, 0]);
  const index = new MemoryIndex(f.db, f.memory, embedding), original = JSON.parse;
  let decoded = 0;
  JSON.parse = (text, ...args) => { if (text === '[1,0]') decoded++; return original(text, ...args); };
  try {
    await index.search('query', [forgotten, retained]);
    assert.equal(decoded, 2);
    await index.search('query', [retained]);
    assert.equal(decoded, 2);
    f.memory.forget(forgotten.id, true);
    assert.deepEqual((await index.search('query', [forgotten, retained])).map(row => row.id), [retained.id]);
    assert.equal(decoded, 3, 'generation change clears even retained entries rather than physically keeping old owner vectors');
  } finally { JSON.parse = original; await index.stop(); }
});
