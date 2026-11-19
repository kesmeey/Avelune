import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AppDatabase } from '../src/database.ts';
import { MemoryService } from '../src/memory-service.ts';
import { MemoryIndex } from '../src/memory-index.ts';

function fixture(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-index-owners-'));
  const db = new AppDatabase(path.join(root, 'state.sqlite'));
  const a = new MemoryService(db, 'owner-a'), b = new MemoryService(db, 'owner-b');
  const indexes = [];
  function index(memory) {
    const value = new MemoryIndex(db, memory, {
      model: 'owner-boundary-stub', revision: '1',
      embed: async texts => texts.map(() => [1, 0]), close: async () => {},
    });
    indexes.push(value); return value;
  }
  t.after(async () => {
    await Promise.all(indexes.map(value => value.stop())); db.close();
    assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()));
    assert(path.basename(root).startsWith('memory-index-owners-'));
    fs.rmSync(root, { recursive: true, force: true });
  });
  const remember = (memory, text) => memory.remember({ kind: 'fact', text });
  function snapshot(owner) {
    const output = {};
    for (const table of ['memory_search', 'memory_vectors', 'memory_index_jobs'])
      output[table] = db.sql.prepare(
        `SELECT x.* FROM ${table} x JOIN memory_items m ON m.id=x.item_id WHERE m.owner=? ORDER BY x.item_id`,
      ).all(owner).map(row => ({ ...row }));
    return output;
  }
  return { db, a, b, index, remember, snapshot };
}

test('alternating owner indexers finish their own batches without deleting foreign queue rows', async t => {
  const f = fixture(t), aItems = [], bItems = [];
  f.db.transaction(() => {
    for (let n = 0; n < 20; n++) {
      aItems.push(f.remember(f.a, `A 独立事实 ${n}`));
      bItems.push(f.remember(f.b, `B 独立事实 ${n}`));
    }
  });
  const aIndex = f.index(f.a), bIndex = f.index(f.b);
  await aIndex.process();
  assert.equal(f.db.sql.prepare("SELECT count(*) n FROM memory_index_jobs j JOIN memory_items m ON m.id=j.item_id WHERE m.owner='owner-b' AND j.status='queued'").get().n, 20);
  await bIndex.process(); await aIndex.process(); await bIndex.process();
  for (const items of [aItems, bItems]) for (const item of items) {
    assert.equal(f.db.sql.prepare('SELECT status FROM memory_index_jobs WHERE item_id=?').get(item.id).status, 'completed');
    assert.equal(f.db.sql.prepare('SELECT count(*) n FROM memory_vectors WHERE item_id=? AND version=1').get(item.id).n, 1);
  }
  assert.equal(aIndex.status().vectors, 20); assert.equal(bIndex.status().vectors, 20);
});

test('owner startup recovery preserves another owner running, queued and completed index state', async t => {
  const f = fixture(t), aItem = f.remember(f.a, 'A 重启恢复条目');
  const running = f.remember(f.b, 'B 正在索引'), queued = f.remember(f.b, 'B 等待索引'), done = f.remember(f.b, 'B 已有向量');
  f.db.sql.prepare("UPDATE memory_index_jobs SET status='running' WHERE item_id IN (?,?)").run(aItem.id, running.id);
  f.db.sql.prepare("UPDATE memory_index_jobs SET status='completed' WHERE item_id=?").run(done.id);
  f.db.sql.prepare('INSERT INTO memory_vectors VALUES(?,?,?,?)').run(done.id, 1, 'owner-boundary-stub@1', '[1,0]');
  const before = f.snapshot(f.b.owner), aIndex = f.index(f.a), bIndex = f.index(f.b);
  aIndex.start(); await aIndex.process();
  assert.equal(f.db.sql.prepare('SELECT status FROM memory_index_jobs WHERE item_id=?').get(aItem.id).status, 'completed');
  assert.deepEqual(f.snapshot(f.b.owner), before);
  assert.equal(f.db.sql.prepare('SELECT status FROM memory_index_jobs WHERE item_id=?').get(queued.id).status, 'queued');
  assert.equal(aIndex.status().vectors, 1); assert.equal(bIndex.status().vectors, 1);
  assert.deepEqual(bIndex.status().jobs.map(row => [row.status, Number(row.count)]).sort(), [['completed', 1], ['queued', 1], ['running', 1]]);
});

test('owner rebuild leaves all other owner full-text, vectors and queued/running jobs intact', async t => {
  const f = fixture(t), aItem = f.remember(f.a, 'A 重建条目');
  const bDone = f.remember(f.b, 'B 已索引条目'), bIndex = f.index(f.b);
  await bIndex.process();
  const bQueued = f.remember(f.b, 'B 新排队条目'), bRunning = f.remember(f.b, 'B 运行中条目');
  f.db.sql.prepare("UPDATE memory_index_jobs SET status='running' WHERE item_id=?").run(bRunning.id);
  const before = f.snapshot(f.b.owner), aIndex = f.index(f.a);
  aIndex.rebuild(); await aIndex.process();
  assert.deepEqual(f.snapshot(f.b.owner), before);
  assert.equal(f.db.sql.prepare('SELECT count(*) n FROM memory_search WHERE item_id=?').get(aItem.id).n, 1);
  assert.equal(aIndex.status().vectors, 1); assert.equal(bIndex.status().vectors, 1);
  assert.equal(f.db.sql.prepare('SELECT status FROM memory_index_jobs WHERE item_id=?').get(bQueued.id).status, 'queued');
  assert.equal((await f.b.search('B 已索引条目'))[0].id, bDone.id);
});

test('forgetting and rebuilding one owner cannot remove another owner matching source or index', async t => {
  const f = fixture(t);
  const aItem = f.a.remember({ kind: 'fact', text: 'A 必须遗忘的资料', sourceId: 'shared-source' });
  const bItem = f.b.remember({ kind: 'fact', text: 'B 必须保留的资料', sourceId: 'shared-source' });
  const aIndex = f.index(f.a), bIndex = f.index(f.b);
  await aIndex.process(); await bIndex.process();
  const before = f.snapshot(f.b.owner);
  f.a.forget(aItem.id, true, 1); aIndex.rebuild(); await aIndex.process();
  assert.deepEqual(f.snapshot(f.b.owner), before);
  assert.equal(f.a.excluded('shared-source'), true); assert.equal(f.b.excluded('shared-source'), false);
  assert.equal((await f.b.search('B 必须保留的资料'))[0].id, bItem.id);
  assert.equal(aIndex.status().vectors, 0); assert.equal(bIndex.status().vectors, 1);
});
