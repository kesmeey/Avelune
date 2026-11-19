import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';

const project = path.resolve(import.meta.dirname, '..');
const hash = value => createHash('sha256').update(value).digest('hex');
const baselineFlag = process.argv.indexOf('--baseline-root');
const baselineRoot = baselineFlag < 0 ? path.join(project, 'bench/memory-optimization/baseline') : path.resolve(process.argv[baselineFlag + 1]);
const hasBaseline = fs.existsSync(path.join(baselineRoot, 'src/memory-maintenance.ts'));
if (baselineFlag >= 0 && !hasBaseline) throw Error('Requested baseline source is unavailable');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'memory-extraction-benchmark-'));
const workspace = path.join(root, 'project'); fs.mkdirSync(workspace);
const plan = {
  version: 1, sizes: [100, 1000], jobs: 4, owner: 'synthetic-extraction-benchmark',
  topics: ['发票归档使用年度目录', '图片上传保留原始比例', '部署日志写入本地文件', '测试报告注明依赖版本', '通知汇总每周发送一次', '静态资源使用内容哈希'],
  sourceTexts: ['收据文件在审批后归档', '账单模板采用统一页脚', '检索报告需说明语料规模', '界面按钮统一使用圆角'],
  corpusRule: 'One global language preference; N-1 project facts labelled SYN-i, cyclic topics. Same workspace and text generator in every arm.',
  responseRule: 'Deterministic stub returns each supplied source verbatim as one project fact candidate, with the original sourceId and quote.',
  arms: ['baseline-separate', 'current-bounded-separate-legacy-payload', 'current-bounded-owned-batch'],
};
const planHash = hash(JSON.stringify(plan));
if (process.argv.includes('--write-report')) {
  const file = path.join(project, 'docs/benchmarks/memory-optimization-20261118/extraction-plan.json');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (fs.existsSync(file) && hash(JSON.stringify(JSON.parse(fs.readFileSync(file, 'utf8')))) !== planHash) throw Error('Frozen extraction comparison plan changed');
  fs.writeFileSync(file, JSON.stringify(plan, null, 2) + '\n');
}
const report = {
  kind: 'offline-extraction-engineering-comparison', version: 1, measuredAt: new Date().toISOString(),
  environment: { node: process.version, platform: process.platform, architecture: process.arch, cpus: os.cpus().length },
  paidRequests: 0, baselineAvailable: hasBaseline, planHash, scriptHash: hash(fs.readFileSync(import.meta.filename)),
  limitations: [
    'All model responses are deterministic stubs. This validates engineering contracts, not LLM extraction quality.',
    'Character and UTF-8 byte counts cover complete prompts including schema, instructions and metadata; they are not provider Token usage.',
    'Batching applies to eligible jobs already queued in one conversation/project. Four independent messages do not always become one request in a live service.',
    'The baseline source snapshot is optional; pass --baseline-root to reproduce a comparison after deployment.',
  ], sourceHashes: {}, cases: [],
};
async function modules(sourceRoot) {
  const load = name => import(pathToFileURL(path.join(sourceRoot, 'src', name + '.ts')).href);
  const [{ AppDatabase }, { MemoryService }, { MemoryMaintenance }, { DurableJobs }] = await Promise.all(['database', 'memory-service', 'memory-maintenance', 'durable-jobs'].map(load));
  return { AppDatabase, MemoryService, MemoryMaintenance, DurableJobs };
}
function fill(db, memory, size) {
  db.transaction(() => {
    memory.remember({ kind: 'preference', key: 'communication.language', value: '中文', text: '用户希望使用中文回答' });
    for (let i = 1; i < size; i++) memory.remember({
      kind: 'fact', text: `实验条目 ${i}：${plan.topics[i % plan.topics.length]}。该记录属于合成基准，维护编号 SYN-${String(i).padStart(5, '0')}。`, projectPath: workspace,
    });
  });
}
async function run(label, size, sourceRoot, batch) {
  const { AppDatabase, MemoryService, MemoryMaintenance, DurableJobs } = await modules(sourceRoot);
  const db = new AppDatabase(path.join(root, label + '-' + size + '.sqlite'));
  const memory = new MemoryService(db, plan.owner), jobs = new DurableJobs(db);
  const prompts = [];
  try {
    fill(db, memory, size);
    const maintenance = new MemoryMaintenance(db, memory, jobs, async (prompt, signal) => {
      signal.throwIfAborted(); prompts.push(prompt);
      const data = JSON.parse(prompt.slice(prompt.indexOf('\n') + 1));
      return JSON.stringify(data.sources.map(source => ({ kind: 'fact', text: source.text, scope: 'project', sourceId: source.id, quote: source.text })));
    }, () => true);
    const pending = [];
    for (const [i, text] of plan.sourceTexts.entries()) {
      const key = 'request-' + i, sourceId = 'user:' + key;
      db.addMessage({ id: sourceId, role: 'user', text, t: new Date().toISOString() }, 'default');
      pending.push(batch ? maintenance.enqueue(key, 'default', workspace)
        : jobs.enqueue('memory_extract', key, { sourceIds: [sourceId], conversationId: 'default', projectPath: workspace }));
    }
    jobs.start();
    for (let i = 0; ; i++) {
      if (pending.every(job => jobs.get(job.id).status === 'completed')) break;
      if (i >= 2000) throw Error('Synthetic extraction comparison did not finish');
      await delay(5);
    }
    assert.equal(memory.proposals().length, 4);
    assert.equal(memory.list().length, size);
    const inputChars = prompts.reduce((sum, prompt) => sum + prompt.length, 0);
    return { label, corpusItems: size, queuedJobs: pending.length, simulatedExtractionCalls: prompts.length,
      inputChars, inputUtf8Bytes: prompts.reduce((sum, prompt) => sum + Buffer.byteLength(prompt), 0),
      perCallChars: prompts.map(prompt => prompt.length), proposals: memory.proposals().length,
      completedJobs: pending.length, allCandidatesStillPending: memory.proposals().every(item => item.status === 'pending'),
    };
  } finally { await jobs.stop(); db.close(); }
}
try {
  for (const [label, sourceRoot] of [['current', project], ...(hasBaseline ? [['baseline', baselineRoot]] : [])]) {
    report.sourceHashes[label] = {};
    for (const name of ['memory-maintenance.ts', 'memory-service.ts', 'memory-extraction-context.ts', 'preferences.ts', 'durable-jobs.ts']) {
      const file = path.join(sourceRoot, 'src', name);
      if (fs.existsSync(file)) report.sourceHashes[label][name] = hash(fs.readFileSync(file));
    }
  }
  for (const size of plan.sizes) {
    const baseline = hasBaseline ? await run('baseline', size, baselineRoot, false) : null;
    const boundedSingle = await run('bounded-single', size, project, false);
    const boundedBatch = await run('bounded-batch', size, project, true);
    report.cases.push({ corpusItems: size, baseline, boundedSingle, boundedBatch,
      fullPromptCharacterReduction: baseline ? {
        boundedSingle: 1 - boundedSingle.inputChars / baseline.inputChars,
        boundedBatch: 1 - boundedBatch.inputChars / baseline.inputChars,
      } : null,
    });
  }
  report.integrityPassed = report.cases.every(item => item.boundedSingle.proposals === 4 && item.boundedBatch.proposals === 4 && (!item.baseline || item.baseline.proposals === 4));
  const output = path.join(project, 'docs/benchmarks/memory-optimization-20261118/extraction.json');
  if (process.argv.includes('--write-report')) { fs.mkdirSync(path.dirname(output), { recursive: true }); fs.writeFileSync(output, JSON.stringify(report, null, 2) + '\n'); }
  console.log(JSON.stringify(report, null, 2));
} finally {
  if (path.dirname(path.resolve(root)) !== path.resolve(os.tmpdir()) || !path.basename(root).startsWith('memory-extraction-benchmark-')) throw Error('Benchmark fixture escaped');
  fs.rmSync(root, { recursive: true, force: true });
}
