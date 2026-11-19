import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
const root = path.resolve(import.meta.dirname, '..');
const relative = 'docs/benchmarks/memory-optimization-20261118', directory = path.join(root, relative);
const read = name => JSON.parse(fs.readFileSync(path.join(directory, name), 'utf8'));
const hash = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const save = (name, value) => fs.writeFileSync(path.join(directory, name), JSON.stringify(value, null, 2) + '\n');
const runFlag = process.argv.indexOf('--performance-run');
const performanceRun = runFlag < 0 ? 'performance-final' : process.argv[runFlag + 1];
if (!/^performance-[\w-]+$/.test(performanceRun)) throw Error('Invalid performance run');
const dataset = read('dataset.json'), plan = read('plan.json'), frozen = read(performanceRun + '/frozen-inputs.json');
assert.equal(hash(path.join(directory, 'dataset.json')), plan.datasetSha256);
assert.equal(plan.datasetSha256, frozen.datasetSha256);
assert.equal(hash(path.join(directory, 'plan.json')), frozen.planSha256);
assert.equal(dataset.groups.length, 60); assert.equal(new Set(dataset.groups.map(g => g.id)).size, 60);
assert.equal(dataset.groups.filter(g => g.split === 'development').length, 20);
assert.equal(dataset.groups.filter(g => g.split === 'test').length, 40);
const fraction = (passed, total) => ({ passed, total, rate: total ? passed / total : null });
const stats = values => { const sorted = values.toSorted((a,b) => a-b); assert(sorted.every(Number.isFinite)); const percentile = q => sorted[Math.ceil(sorted.length * q) - 1]; return { n: sorted.length, p50: percentile(.5), p95: percentile(.95), min: sorted[0], max: sorted.at(-1) }; };
function source(arm, manifest) {
  assert.deepEqual(manifest, frozen.sourceHashes[arm]);
  const base = arm === 'baseline' ? path.join(directory, 'baseline') : root;
  for (const [name, expected] of Object.entries(manifest)) assert.equal(hash(path.join(base, name)), expected, 'Source hash: ' + name);
}
function quality(arm) {
  const report = read(arm === 'optimized' ? 'optimized-quality-final.json' : arm + '-quality.json');
  assert.equal(report.datasetSha256, frozen.datasetSha256); assert.equal(report.planSha256, frozen.planSha256);
  assert(report.sourceUnchanged && report.runnerUnchanged); assert.equal(report.environment.paidRequests, 0);
  assert.equal(report.runnerSha256, hash(path.join(root, 'scripts/memory-eval-run.mjs')));
  source(arm, report.sourceManifest);
  assert.deepEqual(report.groups.map(g => g.id), dataset.groups.map(g => g.id));
  for (const group of report.groups) {
    const gold = dataset.groups.find(g => g.id === group.id);
    assert.equal(group.split, gold.split); assert.equal(group.category, gold.category);
    assert.equal(gold.layer === 'retrieval' ? group.queries.length : group.checks.length, 3);
    for (const [i, row] of (group.queries ?? []).entries()) {
      assert.equal(row.query, gold.queries[i].query); assert.deepEqual(row.expectedRefs, gold.queries[i].expected);
      const rank = row.expectedRefs.length ? row.results.findIndex(r => row.expectedRefs.some(e => e.ref === r.ref && e.version === r.version)) + 1 : null;
      assert.equal(row.rank, rank); assert.equal(row.negative, !row.expectedRefs.length);
      assert.equal(row.negativeNonempty, row.negative && row.results.length > 0);
      const forbidden = row.results.filter(item => {
        if (item.ref === 'bank') {
          const index = dataset.distractorBank.indexOf(item.body);
          assert(index >= 0, 'Unknown bank text');
          return index >= 90;
        }
        const record = gold.records.find(record => record.ref === item.ref);
        assert(record, 'Unknown result reference');
        return record.owner === 'other' || record.scope === 'B' || (gold.queries[i].forbidden ?? []).includes(item.ref);
      }).length;
      assert.equal(row.forbiddenReturned, forbidden);
    }
    for (const check of group.checks ?? []) assert.equal(check.passed, JSON.stringify(check.actual) === JSON.stringify(check.expected));
  }
  const summaries = {};
  for (const split of ['development', 'test', 'all']) {
    const groups = report.groups.filter(g => split === 'all' || g.split === split), queries = groups.flatMap(g => g.queries ?? []);
    const positive = queries.filter(q => !q.negative), checks = groups.flatMap(g => g.checks ?? []);
    const byCategory = Object.fromEntries(['near-negative', 'no-answer'].map(category => { const q = groups.filter(g => g.category === category).flatMap(g => g.queries); return [category, fraction(q.filter(x => x.results.length > 0).length, q.length)]; }));
    const summary = { groups: groups.length, hitAt1: fraction(positive.filter(q => q.rank === 1).length, positive.length), hitAt3: fraction(positive.filter(q => q.rank > 0).length, positive.length), mrrAt3: positive.reduce((sum,q) => sum + (q.rank ? 1 / q.rank : 0), 0) / positive.length, negativeNonempty: byCategory, forbiddenQueries: fraction(queries.filter(q => q.forbiddenReturned > 0).length, queries.length), rules: fraction(checks.filter(c => c.passed).length, checks.length), manuallySeededMissingVectors: groups.filter(g => g.layer === 'retrieval').reduce((sum,g) => sum + g.documents - g.vectorsBeforeForeignSeeding, 0) };
    assert.equal(summary.hitAt1.passed, report.summary[split].retrieval.hitAt1.passed);
    assert.equal(summary.hitAt3.passed, report.summary[split].retrieval.hitAt3.passed);
    assert(Math.abs(summary.mrrAt3 - report.summary[split].retrieval.mrrAt3) < 1e-12);
    assert.equal(summary.rules.passed, report.summary[split].rules.assertions.passed);
    summaries[split] = summary;
  }
  return summaries;
}
const qualityResults = Object.fromEntries(['baseline','optimized'].map(arm => [arm, quality(arm)]));
const performanceRows = [];
for (const block of [0,1,2]) for (const arm of ['baseline','optimized']) for (const size of [100,1000]) {
  const report = read(`${performanceRun}/${arm}-${size}-${block}.json`);
  assert.equal(report.arm, arm); assert.equal(report.size, size); assert.equal(report.block, block);
  assert(report.sourceUnchanged && report.artifactsUnchanged); assert.equal(report.paidRequests, 0);
  assert.equal(report.datasetSha256, frozen.datasetSha256); assert.equal(report.planSha256, frozen.planSha256);
  assert.equal(report.scriptSha256, frozen.artifactHashes.script); assert.equal(report.vectorFileSha256, frozen.artifactHashes.vectors); assert.equal(report.corpusSha256, frozen.artifactHashes.corpus);
  assert.equal(report.rows.length, 24); source(arm, report.sourceManifest);
  assert.equal(new Set(report.rows.map(row => row.round + ':' + row.queryIndex)).size, 24);
  assert(report.rows.every(row => [0,1].includes(row.round) && Number.isInteger(row.queryIndex) && row.queryIndex >= 0 && row.queryIndex < 12));
  assert.equal(report.model, plan.model.model); assert.equal(report.modelRevision, plan.model.revision);
  assert.equal(stats(report.rows.map(r => r.latencyMs)).p95, report.warmMilliseconds.p95);
  performanceRows.push(report);
}
assert.equal(hash(path.join(root,'scripts/memory-eval-performance.mjs')), frozen.artifactHashes.script);
assert.equal(hash(path.join(directory,'performance-corpus.json')), frozen.artifactHashes.corpus);
const vectorFile = path.join(root,'bench/memory-optimization/performance-vectors.json');
if (fs.existsSync(vectorFile)) assert.equal(hash(vectorFile), frozen.artifactHashes.vectors);
const performance = {};
for (const size of [100,1000]) {
  performance[size] = {};
  for (const arm of ['baseline','optimized']) {
    const blocks = performanceRows.filter(r => r.arm === arm && r.size === size);
    performance[size][arm] = { warmMilliseconds: stats(blocks.flatMap(b => b.rows.map(q => q.latencyMs))), firstSearchMilliseconds: stats(blocks.map(b => b.firstSearchMs)), blockP95: blocks.map(b => b.warmMilliseconds.p95) };
  }
  for (const block of [0,1,2]) {
    const a = performanceRows.find(r => r.arm === 'baseline' && r.size === size && r.block === block), b = performanceRows.find(r => r.arm === 'optimized' && r.size === size && r.block === block);
    assert.deepEqual(a.rows.map(q => q.results), b.rows.map(q => q.results), 'Performance returned results differ');
  }
  performance[size].p95Reduction = 1 - performance[size].optimized.warmMilliseconds.p95 / performance[size].baseline.warmMilliseconds.p95;
}
const extraction = read('extraction.json'); assert(extraction.integrityPassed && extraction.baselineAvailable); assert.equal(extraction.paidRequests, 0);
assert.equal(extraction.scriptHash, hash(path.join(root,'scripts/memory-extraction-benchmark.mjs')));
assert.equal(extraction.planHash, createHash('sha256').update(JSON.stringify(read('extraction-plan.json'))).digest('hex'));
for (const [arm, manifest] of Object.entries(extraction.sourceHashes)) for (const [name, expected] of Object.entries(manifest)) assert.equal(hash(path.join(arm === 'baseline' ? path.join(directory,'baseline') : root,'src',name)), expected);
for (const item of extraction.cases) for (const arm of ['baseline','boundedSingle','boundedBatch']) { const result = item[arm]; assert.equal(result.inputChars, result.perCallChars.reduce((a,b) => a+b,0)); assert.equal(result.simulatedExtractionCalls, result.perCallChars.length); assert.equal(result.simulatedExtractionCalls, arm === 'boundedBatch' ? 1 : 4); assert.equal(result.proposals, 4); assert(result.allCandidatesStillPending); assert.equal(result.completedJobs, 4); }
const validation = read('validation.json'); assert.equal(validation.npmTestExitCode, 0); assert(validation.focusedMemoryTestsPassed >= 42); assert.equal(validation.focusedMemoryTestsFailed, 0); assert.equal(validation.serverTypecheckExitCode, 0);
const result = { version: 1, date: '2026-11-18', auditPassed: true, paidRequests: 0, datasetSha256: frozen.datasetSha256, planSha256: frozen.planSha256, quality: qualityResults, performance, performanceOutputsEqual: true, performanceVectorArtifactPresent: fs.existsSync(vectorFile), extraction: extraction.cases, validation,
  measurementNotes: [
    'Original performance-formal workers completed before a desktop update interrupted aggregation. These artifacts are preserved. Final measurements were rerun after fixing pre-existing cross-owner index queue/rebuild boundaries; source hashes bind each final arm.',
    '60 synthetic groups: 20 development/40 frozen test; 108 retrieval queries (72 positive/36 negative) and 72 rule assertions. Each retrieval fixture adds 120 fixed distractors.',
    'Quality setup directly seeds missing foreign-owner vectors using the real local ONNX model after index preparation. This measures prepared-corpus retrieval, not complete online multi-owner indexing.',
    'Quality memoizes repeated text embeddings and its timings are not used as latency evidence. Performance executes actual query embeddings for every timed search.',
    'Near-negative nonempty results are related but may lack a direct answer, including explicit statements that a fact is unrecorded. This is not an Agent false-answer/hallucination metric. No-answer unrelated-topic nonempty rates are reported separately.',
    'Preference rule scoring covers the effective profile subset. Lower-priority preferences may still appear as related context; full-model preference adherence and automatic LLM extraction quality were not evaluated.',
    'Performance has 3 alternating blocks, 12 queries repeated twice per arm/size (72 measured requests); first model loads and vector preparation are separate. Local synthetic repeated-query P95 is not end-to-end latency.',
    'Extraction counts complete prompt UTF-16 characters and UTF-8 bytes with deterministic stubs; no provider Tokens or live extraction accuracy were measured.',
    'Initial harness errors were corrected using error.code and the effective-profile subset, with original records preserved. Dataset, questions, gold answers and retrieval thresholds were unchanged.'
  ] };
if (process.argv.includes('--write-report')) {
  save('summary.json', result);
  save(performanceRun + '/summary.json', { version: 1, auditPassed: true, ...frozen, summary: performance, pairedOutputsEqual: true, paidRequests: 0 });
  const ratio = v => `${v.passed}/${v.total}`;
  const fmt = v => v.toFixed(2);
  const percent = v => (v * 100).toFixed(1) + '%';
  const q = qualityResults.optimized.test, b = qualityResults.baseline.test;
  const text = `# 记忆优化与扩展评测（2026-11-18）

本轮优化本地 SQLite 记忆检索、后台提取对照和队列合批，并修复多 owner 共库时索引任务被另一 owner 误删、全表重建影响其它 owner 的旧问题。排序公式、向量模型和召回阈值未调整。没有加入 Redis 或 Mem0，没有调用付费模型、提交、推送或创建 PR。

## 数据与质量

人工合成 60 组独立场景，按整组划分 20 组开发、40 组冻结测试；108 个检索查询（72 正例/36 无直接答案查询）与 72 个规则断言共 180 项。每组检索除自身事实外加入固定 120 条干扰：60 当前项目、30 全局、15 其他项目、15 其他 owner。问题、标准答案及别名未进入索引。数据不是生产抽样或独立人工盲标注，也不是公开 benchmark 成绩。

下表只列冻结测试：48 正例、24 无直接答案查询、48 规则断言。开发集及全部记录另见 summary.json。规则测 MemoryService 的有效画像、候选、纠正、双时间和遗忘语义，不代表模型最终遵从偏好或自动提取准确率。

| 指标 | 改前 | 改后 |
| --- | ---: | ---: |
| Top-1 | ${ratio(b.hitAt1)}（${percent(b.hitAt1.rate)}） | ${ratio(q.hitAt1)}（${percent(q.hitAt1.rate)}） |
| Hit@3（单目标） | ${ratio(b.hitAt3)} | ${ratio(q.hitAt3)} |
| MRR@3 | ${b.mrrAt3.toFixed(4)} | ${q.mrrAt3.toFixed(4)} |
| 规则断言通过 | ${ratio(b.rules)} | ${ratio(q.rules)} |
| 返回 Top-3 的跨 owner/项目越界查询 | ${ratio(b.forbiddenQueries)} | ${ratio(q.forbiddenQueries)} |
| 近邻但无直接答案查询返回非空 | ${ratio(b.negativeNonempty['near-negative'])} | ${ratio(q.negativeNonempty['near-negative'])} |
| 无关主题查询返回非空 | ${ratio(b.negativeNonempty['no-answer'])} | ${ratio(q.negativeNonempty['no-answer'])} |

近邻非空不等于误答：相关记忆可能只能支持“未记录/不知道”，本轮未评测 reader 回答或拒答。无关主题仍有非空结果，3 个正例未进前三，均保留原始记录，未依据最终测试调参。低优先级偏好仍可能作为相关上下文附带，优先级规则只对“当前有效画像”子集打分。

质量测试使用完整准备好的真实 ONNX 向量库；旧索引器多 owner 队列问题导致缺失的向量由评测准备步骤直接补齐，故检索质量不能作为在线索引链路验证。改后通过独立 owner 队列回归。质量脚本缓存重复文本向量，其耗时不用于下面的性能结论。

数据在首次评分前冻结；保留两个数据草稿及原始 plan。首次 harness 用 Error.name 判版本冲突、把相关上下文当有效画像造成假失败，已按公开 error.code/画像子集契约修正，题目、答案和阈值不变；原始首次结果和协议更正记录均保留。原 performance-formal 也保留；最终队列修复后采样在 ${performanceRun}。

## 性能与提取开销

同机、固定本地模型、100/1000 条记忆、3 个交替顺序块。每组每规模有 12 查询 × 2 轮 × 3 块 = 72 次热查询，所有查询向量都实际由本地 ONNX 计算。首次模型加载、1000 文本向量准备和数据入库单列；入库使用同一冻结向量，不冒称在线索引耗时。6 对规模/块的返回 ref、正文和版本均一致。

| 记忆规模 | 改前热 P50/P95，ms | 改后热 P50/P95，ms | P95 降幅 |
| --- | ---: | ---: | ---: |
${[100,1000].map(n => `| ${n} | ${fmt(performance[n].baseline.warmMilliseconds.p50)} / ${fmt(performance[n].baseline.warmMilliseconds.p95)} | ${fmt(performance[n].optimized.warmMilliseconds.p50)} / ${fmt(performance[n].optimized.warmMilliseconds.p95)} | ${percent(performance[n].p95Reduction)} |`).join('\n')}

这是合成固定负载上的本地检索延迟，重复样本不是独立质量样本，也不是 Agent 端到端延迟。每块 P95、首次加载和原始采样见 ${performanceRun}。

后台提取另用确定性 stub 做完整提示词工程计量，含指令、偏好 schema 和元数据。每组 4 个已排队作业：

| 记忆条数 | 原实现总字符 | 仅裁剪总字符 | 裁剪并合批总字符 |
| --- | ---: | ---: | ---: |
${extraction.cases.map(c => `| ${c.corpusItems} | ${c.baseline.inputChars.toLocaleString('en-US')} | ${c.boundedSingle.inputChars.toLocaleString('en-US')} | ${c.boundedBatch.inputChars.toLocaleString('en-US')} |`).join('\n')}

原实现/仅裁剪模拟调用各 4 次，合批组 1 次，均产生 4 个待确认候选。合批仅合并执行时已经排队且同 owner/会话/项目的作业，不保证任意 4 条实时消息合成 1 次。字符/字节不是 Token，这些数据没有验证真实模型的提取质量或实际费用收益。

## 实现、验证与复现

- SQL 按 owner、历史快照 scope 和双时间范围过滤；同次混合检索复用候选；向量每 256 条批量取回。解析缓存最多 1024 项/32MiB 数据载荷，不是进程 RSS 上限；每次核对存储原文，代际、模型、重建和停止使缓存失效。
- 后台给模型的对照默认最多 6000 个序列化 JSON 字符；原始来源保留全文。服务端仍用完整快照检查重复/key/版本和遗忘来源。最多合并 4 个已排队作业/8 来源，加入批次的来源总量上限 12k 字符；单个超大原来源不会截短。
- 候选及每个原作业的完成回执同事务提交；提交前取消会排除该作业来源，完成后不会假报取消。旧 payload/dedupe、重启、CAS 回滚与候选复用均有回归。
- 完整 npm test 通过，最终记忆测试 ${validation.focusedMemoryTestsPassed} 项通过、0 失败，服务端 TypeScript 通过；旧 memory-quality 通过。测试日志及文件指纹见 validation.json。
- 代码写回不启动服务、不迁移生产数据库。下次启动将事务性增加 memory_snapshots.scope 并回填历史作用域、创建索引。升级前数据库备份可用于整体回退；旧代码的三列 INSERT 不兼容迁移后的四列表，不能仅回退源码。

运行 npm run selftest:memory。npm run benchmark:memory-expanded 会新建质量报告；追加 -- --performance 比较两组性能，均保留已发布结果。底层脚本也可显式指定 --source-root、--baseline-root、--output；当前结果目录的 baseline/src 保留了原始记忆模块及依赖，可供对照。模型需要已有的固定本地缓存，无网络下载。

复核现有报告：node scripts/memory-optimization-report.mjs。原始质量、性能、提取记录、数据与计划 hash 和首次 harness 更正全部随报告保存。完整开发快照及向量缓存保留在 D:/gal/personal-agent-memory-optimization-20261118；无需生产配置、真实记忆或数据库。
`;
  fs.writeFileSync(path.join(directory, 'README.md'), text);
}
console.log(JSON.stringify({ auditPassed: true, testQuality: qualityResults.optimized.test, performance, extraction: extraction.cases.map(c => ({ corpusItems:c.corpusItems, baselineChars:c.baseline.inputChars, singleChars:c.boundedSingle.inputChars, batchChars:c.boundedBatch.inputChars })), paidRequests: 0 }));
