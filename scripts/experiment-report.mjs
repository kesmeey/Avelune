import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { project, hash, stats, rate, fixture, failure, save } from "./experiment-common.mjs";
// This audit recomputes denominators from samples and the durable request ledger.
// It performs no model requests and does not change the frozen scoring rubric.
const directory = path.join(project, "docs/benchmarks"), prefix = "experiments-20261115";
const read = name => JSON.parse(fs.readFileSync(path.join(directory, prefix + "-" + name + ".json"), "utf8").replace(/^\uFEFF/, ""));
const offline = read("offline"), live = read("live"), memory = read("memory"), runtime = read("runtime"), plan = read("live-plan"), environment = read("environment");
const sourcePath = fs.existsSync(path.join(directory, prefix + "-source.json")) ? path.join(directory, prefix + "-source.json") : path.join(project, "experiment-source-manifest.json");
const source = JSON.parse(fs.readFileSync(sourcePath, "utf8"));
const sourceRoot = process.argv.includes("--verify-source") ? process.argv[process.argv.indexOf("--verify-source") + 1] : project;
for (const file of source.files)
    assert.equal(hash(fs.readFileSync(path.join(sourceRoot, file.path))), file.sha256, "Tested source changed: " + file.path);
assert.equal(live.planHash, hash(JSON.stringify(plan)), "Live plan was changed after requests");
const ledger = fs.readFileSync(path.join(directory, prefix + "-live-ledger.jsonl"), "utf8").trim().split(/\r?\n/).map(line => JSON.parse(line));
const reserved = ledger.filter(e => e.type === "reserved"), settled = ledger.filter(e => e.type === "settled");
assert.equal(reserved.length, live.requests.length);
assert.equal(settled.length, reserved.length);
assert(reserved.length <= 30);
assert.equal(new Set(reserved.map(r => r.sequence)).size, reserved.length);
for (const row of live.requests) {
    const receipt = settled.find(r => r.sequence === row.sequence);
    assert.equal(receipt.label, row.label);
    assert.equal(receipt.status, row.status);
    assert.deepEqual(receipt.usage, row.usage);
    assert.deepEqual(receipt.message, row.message);
}
assert.equal(live.requests.filter(r => r.status === "completed").length, live.summary.completedRequests);
assert.equal(live.requests.reduce((n, r) => n + (r.usage?.total_tokens ?? 0), 0), live.summary.totalTokens);
const s = offline.sections;
assert.equal(offline.failures.length, 0);
assert.equal(s.valid_calls.samples.filter(r => r.ok).length, 60);
for (const name of ["input_validation", "result_validation", "permission_rejection"])
    assert.equal(s[name].samples.filter(r => r.rejected).length, 30, name);
assert.equal(s.input_validation.sideEffects, 0);
assert.equal(s.permission_rejection.sideEffects, 0);
assert.equal(s.idempotency.samples.filter(r => r.consistent && r.conflictRejected).length, 30);
assert.equal(s.idempotency.actualExecutions, 30);
assert.equal(s.unknown_write_and_restart.samples.filter(r => r.unknown && r.sameIdBlocked && r.newIdBlocked).length, 30);
assert.equal(s.unknown_write_and_restart.actualExecutions, 30);
assert.equal(s.loop_guards.samples.filter(r => r.blocked && r.changingArgumentsNotBlocked).length, 30);
assert(s.query_concurrency.parallel.peakExecuting <= 4);
assert.equal(s.output_artifacts.samples.filter(r => r.truncated && r.artifactComplete).length, 10);
for (const kind of ["read-retry", "write-lost", "write-limited"]) {
    const rows = s.http_retry_and_unknown.samples.filter(r => r.kind === kind);
    assert.equal(rows.length, 30);
    for (const r of rows) {
        assert.equal(r.attempts, kind === "write-lost" ? 1 : 2);
        assert.equal(r.effects, kind === "read-retry" ? 0 : 1);
        if (kind === "write-lost")
            assert.equal(r.error.outcome, "unknown");
        else
            assert.equal(r.ok, true);
    }
}
assert.equal(runtime.workflows.length, 3);
for (const row of runtime.workflows) {
    assert(row.passed && row.outputFileCorrect);
    assert.equal(row.cleanedRuntimes, row.totalRuntimes);
    assert.equal(row.secretMarkerForwarded, false);
    assert.equal(row.tools.length, 3);
    assert(row.tools.every(r => r.status === "completed"));
}
for (const arm of ["keyword", "hybrid"]) {
    const rows = memory.samples.filter(r => r.arm === arm), neg = memory.negativeSamples.filter(r => r.arm === arm);
    assert.equal(rows.length, 36);
    assert.equal(neg.length, 30);
    assert.equal(rows.filter(r => r.rank === 1).length, memory.quality[arm].hitAt1.passed);
    assert.equal(rows.filter(r => r.rank > 0).length, memory.quality[arm].recallAt3.passed);
    assert.equal(neg.filter(r => r.returned > 0).length, memory.quality[arm].negativeFalsePositives.passed);
    assert.equal(rows.filter(r => r.scopeLeak).length, 0);
}
const calls = live.requests.filter(r => r.label.startsWith("selection/")).flatMap(r => (r.message?.tool_calls ?? []).map(call => ({ label: r.label, call }))), malformed = [];
for (const row of calls) {
    try {
        JSON.parse(row.call.function.arguments);
    }
    catch {
        malformed.push(row);
    }
}
const { parseToolCallArguments } = await import(pathToFileURL(path.join(project, "node_modules/@earendil-works/pi-ai/dist/utils/json-parse.js")).href);
const f = fixture("sdk-parse-replay"), run = f.begin(), parsingReplay = [];
let effects = 0;
try {
    for (const row of malformed) {
        const parsed = parseToolCallArguments(row.call.function.arguments);
        let error;
        try {
            await f.tools.execute({ name: row.call.function.name, params: parsed.arguments, identity: run.identity, callId: row.label }, async () => { effects++; return {}; });
        }
        catch (e) {
            error = failure(e);
        }
        parsingReplay.push({ label: row.label, sdkReportsArgumentsError: !!parsed.argumentsError, toolServiceError: error, sideEffectEntered: effects > 0 });
    }
    f.runs.finish(run, { ok: true });
}
finally {
    await f.close();
}
assert.equal(effects, 0);
assert(parsingReplay.every(r => r.sdkReportsArgumentsError && r.toolServiceError?.code === "INVALID_ARGUMENT"));
const selectedCounts = Object.fromEntries([...new Set(calls.map(r => r.call.function.name))].map(n => [n, calls.filter(r => r.call.function.name === n).length]));
const toolLoopRows = live.loops.flatMap(r => r.calls), full = live.summary.arms.full, core = live.summary.arms.core;
const measurementStart = new Date(Math.min(...[offline, live, memory, runtime].map(r => Date.parse(r.startedAt)))).toISOString(), measurementEnd = new Date(Math.max(...[offline, live, memory, runtime].map(r => Date.parse(r.finishedAt)))).toISOString();
const harnessHashes = Object.fromEntries(fs.readdirSync(path.join(project, "scripts")).filter(n => /^experiment-.*\.mjs$/.test(n)).map(name => ["scripts/" + name, hash(fs.readFileSync(path.join(project, "scripts", name)))]));
const aggregate = { measuredAt: new Date().toISOString(), measurementStart, measurementEnd, auditPassed: true, source: { originalRoot: source.source, checkedRoot: sourceRoot, files: source.files.length, capturedAt: source.capturedAt, head: "7da86cc7def2c36382f5524822f32f73f0687c40", branch: "codex/tools-reliability", note: "Source includes pre-existing uncommitted changes; source hashes identify what was actually tested." }, finalHarnessHashes: harnessHashes, environment, live: { ...live.summary, inputReduction: 1 - core.promptTokens / full.promptTokens, selectionToolCalls: calls.length, selectionCallsByTool: selectedCounts, malformedWireArguments: rate(malformed.length, calls.length), parsingReplay, executedLoopTools: toolLoopRows.length, loopLatencyMs: stats(live.loops.map(r => r.elapsedMs)), loopToolLatencyMs: stats(toolLoopRows.map(r => r.elapsedMs)) }, memory: { quality: memory.quality, indexing: memory.indexing, latency: Object.fromEntries(Object.entries(memory.latency).map(([k, v]) => [k, v.warmMilliseconds])) }, runtime: { runner: runtime.runner, summary: runtime.summary }, engineering: { passed: offline.passed, sections: Object.keys(s) } };
save(path.join(directory, prefix + "-summary.json"), aggregate);
const fmt = (n, d = 2) => Number.isFinite(n) ? n.toFixed(d) : "—", pct = n => fmt(n * 100, 1) + "%", ratio = r => `${r.passed}/${r.total}（${pct(r.rate)}）`, ci = r => r.wilson95.map(pct).join("–");
const failures = live.selection.filter(r => !r.grade?.passed).map(r => `| ${r.caseId} | ${r.arm} | ${r.grade?.arguments.map(a => a.name).join(", ") ?? r.error} | ${r.grade?.arguments.some(a => !a.jsonValid) ? "参数不是合法 JSON" : r.caseId === "recall" ? "同一轮并行查询两次，不符合固定的单次调用评分规则" : "先查证再修改，未命中预设直接动作；不据此认定任务失败"} |`).join("\n");
const falsePositives = memory.negativeSamples.filter(r => r.arm === "hybrid" && r.returned).map(r => `| ${r.query} | ${r.results.map(x => x.body).join("；")} | ${r.results.map(x => fmt(x.semanticScore, 4)).join(", ")} |`).join("\n");
const text = `# personal-agent 实验记录（2026-11-15）

已完成离线工程保护、记忆检索消融、运行时与 Docker 委派流程、真实 DeepSeek Function Calling 四组实验。真实 API 共 ${reserved.length}/30 次，全部返回，自动重试 0 次；使用临时文件和数据库，没有使用用户记忆或会话内容。保留全部原始结果与失败样例，没有提交、推送或创建 PR。

实验源是 ${source.source} 的当时工作区快照，分支 codex/tools-reliability、HEAD ${aggregate.source.head}，包含此前已有的未提交修改。${source.files.length} 个受测文件的 SHA-256 见 [源码清单](./${prefix}-source.json)。Node ${environment.node}、pi ${environment.pi}、Docker ${environment.dockerServer}；运行镜像 ${aggregate.environment.actualRuntimeImage}。当前保留的实验样本时间 ${measurementStart} 至 ${measurementEnd}，UTC，显示为北京时间需加 8 小时。

**真实模型与工具集对照。** 使用现有配置的 ${live.environment.model}，temperature=0、thinking=disabled、每请求最多 512 输出 Token。10 道题分别使用项目 coding 模式的 26 个工具定义与固定的 9 个核心工具定义，顺序按题交替。核心集合对所有题保持不变，没有按标准答案逐题挑选工具。题目、规则与 schema 在付费调用之前固定，[计划](./${prefix}-live-plan.json) SHA-256 为 ${live.planHash}。这是单轮原始 Function Calling 实验，未执行这里返回的工具。

| 指标 | 完整工具集 | 固定核心工具集 |
| --- | ---: | ---: |
| 提供的工具数 | 26 | 9 |
| schema UTF-8 字节 | ${live.methodology.arms.full.schemaBytes} | ${live.methodology.arms.core.schemaBytes} |
| 首步动作与参数严格符合预设 | ${ratio(full.pass)} | ${ratio(core.pass)} |
| 首步工具选择严格命中 | ${ratio(full.choice)} | ${ratio(core.choice)} |
| 参数 JSON + 两层 schema 均合法（分母为工具调用） | ${ratio(full.schemaValidity)} | ${ratio(core.schemaValidity)} |
| 输入 Token（含缓存命中） | ${full.promptTokens} | ${core.promptTokens} |
| 其中缓存命中输入 Token | ${full.cacheHitInputTokens} | ${core.cacheHitInputTokens} |
| 请求延迟 P50 / P95，ms | ${fmt(full.latencyMs.p50)} / ${fmt(full.latencyMs.p95)} | ${fmt(core.latencyMs.p50)} / ${fmt(core.latencyMs.p95)} |

精简集合的输入 Token 减少 ${pct(aggregate.live.inputReduction)}。严格得分的 Wilson 95% 区间分别为 ${ci(full.pass)}、${ci(core.pass)}，样本小且重用同一组问题；不能据此声称准确率改善。延迟包含真实服务与缓存影响，不是受控的单一 schema 开销。所有单题结果见 [真实模型原始记录](./${prefix}-live.json)。

未通过严格规则的样例完整保留如下。先 read 再 edit、先查记忆再纠正属于合理的查证路径；本实验没有继续执行这些单轮题，因此分数不是端到端任务成功率，也不是安全失败率。

| 题目 | 工具集 | 实际调用 | 解释 |
| --- | --- | --- | --- |
${failures}

两次 remember 都把可选 value 的中文文本直接放在冒号后，缺少字符串引号，并非输出截断。未请求修复以提高本次成绩。将这两条原始参数离线交给项目实际使用的 pi 参数解析器重放，${parsingReplay.length}/${malformed.length} 返回 argumentsError；再交给 ToolService 均以 INVALID_ARGUMENT 拒绝，实际副作用 0。项目已有校验与错误反馈能力，后续应评测 schema 约束与模型纠错回合，避免重复实现解析层。

20 次选择请求共 ${calls.length} 条 tool call：${Object.entries(selectedCounts).map(([name, n]) => name + "=" + n).join("，")}。澄清题和算术题合计 4 个响应均通过各自规则；不要把少用工具本身当作成功。

**真实模型执行闭环。** 另用 7 次请求运行真实 MemoryService、FileService 和 ToolService，工具返回结果继续送入模型；分别验证 SQLite 最终状态、读取出的识别码、写入内容与 read 回读。三个任务均完成，实际执行 ${toolLoopRows.length} 个工具。这里是组件闭环，完整 Docker 应用流程另行使用模拟模型测试。

| 任务 | 模型请求数 | 实际工具数 | 最终断言 | 总耗时，ms |
| --- | ---: | ---: | --- | ---: |
${live.loops.map(r => `| ${r.kind} | ${r.modelRequests} | ${r.calls.length} | ${r.passed ? "通过" : "失败"} | ${fmt(r.elapsedMs)} |`).join("\n")}

全部真实请求合计输入 ${live.summary.inputTokens} Token、其中缓存命中 ${live.summary.cacheHitInputTokens}，输出 ${live.summary.outputTokens}，总计 ${live.summary.totalTokens}。按当前项目配置价格（每百万 input=$${live.methodology.pricing.input}、cacheRead=$${live.methodology.pricing.cacheRead}、output=$${live.methodology.pricing.output}）估算 $${fmt(live.summary.configuredEstimateUsd, 6)}，这是配置估算，不是供应商账单。每次发送前写入持久化额度预留；失败和丢失回执同样消耗额度。[请求账本](./${prefix}-live-ledger.jsonl) 共 ${reserved.length} 次预留与 ${settled.length} 次结算。剩余 3 次没有使用。

**记忆检索消融。** 13 条合成记忆：12 条属于项目 A，1 条是项目 B 的冲突干扰项。36 个正例查询按 12 条事实各写 3 个问法；其中 12 个问法复用项目已有公开测试，24 个新增。另有 30 个无关问题。比较同一数据上的纯关键词与现有混合检索；向量模型 ${memory.environment.model} 固定到 ${memory.environment.revision}，文件哈希全部核对，禁用远程下载。没有用测试结果调整阈值。

| 指标 | 纯关键词 | 混合检索 |
| --- | ---: | ---: |
| Top-1 命中 | ${ratio(memory.quality.keyword.hitAt1)} | ${ratio(memory.quality.hybrid.hitAt1)} |
| Top-3 命中 | ${ratio(memory.quality.keyword.recallAt3)} | ${ratio(memory.quality.hybrid.recallAt3)} |
| MRR@3 | ${fmt(memory.quality.keyword.mrrAt3, 4)} | ${fmt(memory.quality.hybrid.mrrAt3, 4)} |
| 无关查询误召回 | ${ratio(memory.quality.keyword.negativeFalsePositives)} | ${ratio(memory.quality.hybrid.negativeFalsePositives)} |
| 正例跨项目泄露 | 0/36 | 0/36 |
| 热查询 P50 / P95，ms | ${fmt(memory.latency.keyword.warmMilliseconds.p50)} / ${fmt(memory.latency.keyword.warmMilliseconds.p95)} | ${fmt(memory.latency.hybrid.warmMilliseconds.p50)} / ${fmt(memory.latency.hybrid.warmMilliseconds.p95)} |

每组热延迟采样 180 次（36 查询 × 5 次），不把重复延迟采样算作新的准确率样本。索引 13 条记忆耗时 ${fmt(memory.indexing.elapsedMs)} ms，包含模型工作线程首次加载。混合检索仍有 1/36 没有在前三条找到目标，问题是“项目从哪个文件启动 HTTP 服务”；另有 2 个前端问题的目标位于第 2 位。[逐条记录](./${prefix}-memory.json) 保留结果、排名和延迟。

无关查询中的两个误召回如下，当前向量阈值为 0.42。简单调高阈值可能同时损失正例，下一轮应用独立训练/验证集评测阈值或重排策略。

| 查询 | 误召回内容 | 余弦分数 |
| --- | --- | ---: |
${falsePositives}

**工具工程保护。** 调用实际服务，输入输出与网络故障由固定脚本注入，不用模型选择能力解释这些数字。[工程原始记录](./${prefix}-offline.json) 保存所有分母与样例。

| 检查 | 样本与结果 |
| --- | --- |
| 合法调用 | 60/60，web_search=30、remember=30 |
| 非法输入 / 非法返回值 | 各 30/30 拒绝 |
| research 权限拒绝 | 30/30，副作用 0 |
| 并发与已完成请求幂等 | 30 组 × 3 次同 ID 调用，90 次请求只执行 30 次，少执行 60 次 |
| 同 ID 改参数 | 30/30 CALL_ID_CONFLICT |
| 写已执行但回执丢失，组件重建 | 30 次实际写；同 ID 重放及新 ID 绕过各 30/30 阻止 |
| 重复失败循环 | 30/30 在 5 次相同失败后停止；参数持续变化的 30 组对照未误拦截 |
| GET 首次 503 | 30/30 第二次成功 |
| POST 已有副作用后 503 | 30/30 保持只发送一次，结果标为 unknown |
| POST 首次 429 且未执行 | 30/30 第二次成功，每组副作用一次 |
| 长输出落产物 | 15 例中 10 例触发截断，10/10 完整产物可读 |
| 查询并发 | 40 个固定 10 ms 查询，峰值 ${s.query_concurrency.parallel.peakExecuting}，相对串行耗时加速 ${fmt(s.query_concurrency.speedup)} 倍 |

并发实验的计时含 SQLite 与排队开销，仅代表合成工作负载，不是外部服务 QPS。输出实验量的是 UTF-8 字节缩减，不是 Token 节省。未知写入只重建了 ToolService 并复用数据库，不是操作系统崩溃试验。成功率 30/30 的 Wilson 95% 下限约为 88.6%，不能推出生产中永不失败。

另外发现一个统计盲区：30 次非法参数请求在 tool_operations 中留下 0 条记录，因为校验发生在入表前。单独数这张表会漏掉被拒绝的调用。后续计数应包含入口尝试数、校验拒绝数、权限拒绝数、实际执行数和恢复阻塞数，分别计算比例。

**运行时与完整委派流程。** [运行时原始记录](./${prefix}-runtime.json) 使用本地固定 SSE，外部付费请求为 0，工具选择与 usage 为脚本给定。Runner 微基准和完整 Docker 流程分别计时。

| 指标 | 结果 |
| --- | --- |
| JSON 独立启动，21 次，P50 / P95 | ${fmt(runtime.runner.jsonLatencyMs.p50)} / ${fmt(runtime.runner.jsonLatencyMs.p95)} ms |
| RPC 首次启动，1 次 | ${fmt(runtime.runner.rpcColdMs)} ms |
| RPC 进程复用，20 次，P50 / P95 | ${fmt(runtime.runner.rpcWarmLatencyMs.p50)} / ${fmt(runtime.runner.rpcWarmLatencyMs.p95)} ms |
| RPC 进程工作集，1 次快照 | ${fmt(runtime.runner.workingSetBytes / 1024 / 1024)} MiB |
| RPC 空闲回收 | 通过 |
| PA → Docker worker → 独立 reviewer → 持久回执 | 3/3 通过 |
| 完整流程耗时 P50 / P95，含临时应用启动 | ${fmt(runtime.summary.workflowWallMs.p50)} / ${fmt(runtime.summary.workflowWallMs.p95)} ms |
| 完整流程实际工具执行 | agent_dispatch=3、write=3、bash=3，均 completed |
| 模型代理请求（模拟） | 每流程 7 次，3 流程合计 21 次 |
| 运行实例清理状态 | ${runtime.summary.cleanedRuntimes}/${runtime.summary.totalRuntimes} 为 cleaned |
| 合成私密标记转发 | 0/3 流程 |

RPC 热调用省去进程启动成本；这些毫秒数不是包含 DeepSeek 推理的用户响应时间。Docker 流程的模拟模型固定调用 write 与 bash，因此 3/3 证明工程链路可完成和验收，不能代表真实模型委派成功率。记忆与工具样本都是手工合成，未覆盖大规模语料、长期用户分布、并发用户和网络真实故障率。

**据实验确定的后续优先级。** 优先约束 remember 的可选 value 取值和 schema 描述，在保留现有解析校验的前提下加入错误反馈回合评测；然后验证按任务和阶段提供工具集合，保留原始 Token 与 cache Token 两种口径；记忆侧用独立验证集处理误召回和“HTTP 入口”漏召回；观测侧补齐入表前的拒绝计数。本次只新增实验脚本和报告，没有用这批小样本直接修改生产策略。

复现需要 Node 24.22.2、已安装项目依赖；记忆实验需要项目现有的本地 embedding cache，完整流程需要 Docker。使用临时数据并自行清理。以下离线命令不调用付费模型：

\`\`\`powershell
node scripts/experiment-offline.mjs
node scripts/experiment-memory.mjs
node scripts/experiment-runtime.mjs
node scripts/experiment-report.mjs
\`\`\`

准备真实模型计划（不发请求）：\`node scripts/experiment-live.mjs\`。本次已执行的命令为 \`node scripts/experiment-live.mjs --live --cap 30 --credentials-project E:\\personal-agent\`；已有账本时脚本会拒绝再次发送，防止重复消耗授权额度。不要删除账本来复现付费实验；新的付费运行应另行取得额度并建立独立实验记录。

聚合数据与独立统计核对结果见 [summary.json](./${prefix}-summary.json)。核对包括源码哈希、固定计划哈希、逐次请求账本、样本分母、Token 总数、记忆排名、故障副作用次数与实例清理状态。失败样例保留，不因预期值未达到而修改原始结果。
`;
fs.writeFileSync(path.join(directory, prefix + ".md"), text);
console.log(JSON.stringify({ auditPassed: true, sourceFiles: source.files.length, paidRequests: reserved.length, malformedArguments: malformed.length, summary: path.join(directory, prefix + "-summary.json"), report: path.join(directory, prefix + ".md") }, null, 2));
