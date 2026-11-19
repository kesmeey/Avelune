import fs from "node:fs";
import path from "node:path";
import assert from "node:assert/strict";
import { project, hash, save, rate } from "./experiment-common.mjs";
const dir = path.join(project, "docs/benchmarks"), prefix = "optimization-20261115";
const read = name => JSON.parse(fs.readFileSync(path.join(dir, prefix + "-" + name + ".json"), "utf8").replace(/^\uFEFF/, ""));
const live = read("live"), plan = read("live-plan"), memory = read("memory-results"), memoryPlan = read("memory-final-plan"), offline = read("offline"), runtime = read("runtime"), metrics = read("metrics"), changes = read("changes"), validation = read("validation");
assert.equal(hash(JSON.stringify(plan)), live.planHash);
assert.equal(hash(JSON.stringify(memoryPlan)), memory.planHash);
const ledger = fs.readFileSync(path.join(dir, prefix + "-live-ledger.jsonl"), "utf8").trim().split(/\r?\n/).map(JSON.parse), reserved = ledger.filter(r => r.type === "reserved"), settled = ledger.filter(r => r.type === "settled");
assert.equal(reserved.length, live.requests.length);
assert.equal(settled.length, reserved.length);
assert(reserved.length + 27 <= 100);
assert.equal(new Set(reserved.map(r => r.sequence)).size, reserved.length);
for (const row of live.requests) {
    const receipt = settled.find(r => r.sequence === row.sequence);
    assert.equal(receipt.status, row.status);
    assert.deepEqual(receipt.usage, row.usage);
    assert.deepEqual(receipt.message, row.message);
}
assert.equal(live.evaluations.length, 52);
assert.equal(live.loops.length, 5);
assert(live.loops.every(r => r.passed && r.businessAssertion));
assert.equal(offline.passed, true);
assert.equal(metrics.actualExecutions, metrics.metrics.executions);
assert.equal(metrics.metrics.attempts, metrics.rows.length);
assert.equal(runtime.workflows.length, 3);
assert(runtime.workflows.every(r => r.passed && r.cleanedRuntimes === r.totalRuntimes));
assert.equal(validation.passed, true);
for (const change of changes.changes)
    assert.equal(hash(fs.readFileSync(path.join(project, change.path))), change.afterSha256, "Production source changed: " + change.path);
for (const set of Object.values(memory.sets))
    for (const arm of Object.values(set)) {
        assert.equal(arm.samples.filter(r => r.rank > 0).length, arm.top3.passed);
        assert.equal(arm.negatives.filter(r => r.results.length).length, arm.falsePositives.passed);
        assert.equal(arm.scopeLeaks, 0);
    }
const pricing = live.pricing;
const usage = rows => { const input = rows.reduce((n, r) => n + (r.usage?.prompt_tokens ?? 0), 0), cache = rows.reduce((n, r) => n + (r.usage?.prompt_cache_hit_tokens ?? 0), 0), out = rows.reduce((n, r) => n + (r.usage?.completion_tokens ?? 0), 0); return { requests: rows.length, inputTokens: input, cacheHitTokens: cache, outputTokens: out, estimatedUsd: ((input - cache) * pricing.input + cache * (pricing.cacheRead ?? pricing.input) + out * pricing.output) / 1e6 }; };
const groups = Object.fromEntries(Object.keys(live.summary.groups).map(key => [key, { ...live.summary.groups[key], ...usage(live.requests.filter(r => r.label.startsWith(key + "/"))) }]));
for (const [key, group] of Object.entries(groups)) {
    const [suite, arm] = key.split("/"), rows = live.evaluations.filter(r => r.suite === suite && r.arm === arm), calls = live.requests.filter(r => r.label.startsWith(key + "/")).flatMap(r => r.message?.tool_calls ?? []);
    let jsonValid = 0;
    for (const call of calls)
        try {
            JSON.parse(call.function.arguments);
            jsonValid++;
        }
        catch { }
    assert.equal(jsonValid, group.jsonValidity.passed);
    assert.equal(rows.filter(r => r.grade?.passed).length, group.quality.passed);
}
const total = usage(live.requests);
assert.equal(total.inputTokens, live.summary.inputTokens);
assert.equal(total.estimatedUsd, live.summary.estimatedUsd);
const reduction = 1 - groups["routing/routed"].inputTokens / groups["routing/full"].inputTokens;
const summary = { auditPassed: true, measuredAt: new Date().toISOString(), changes, validation, paid: { previousRequests: 27, newRequests: reserved.length, cumulativeRequests: 27 + reserved.length, authorizedTotal: 100, automaticRetries: 0, ...total }, groups, routingInputReduction: reduction, loops: live.summary.loops, memory: Object.fromEntries(Object.entries(memory.sets).map(([name, arms]) => [name, Object.fromEntries(Object.entries(arms).map(([name, r]) => [name, { top1: r.top1, top3: r.top3, falsePositives: r.falsePositives, scopeLeaks: r.scopeLeaks, latencyMs: r.latencyMs }]))])), metrics: metrics.metrics, runtime: runtime.summary, scriptHashes: Object.fromEntries(fs.readdirSync(path.join(project, "scripts")).filter(n => /^optimization-.*\.mjs$/.test(n)).map(n => ["scripts/" + n, hash(fs.readFileSync(path.join(project, "scripts", n)))])) };
save(path.join(dir, prefix + "-summary.json"), summary);
const pct = n => (n * 100).toFixed(1) + "%", ratio = r => `${r.passed}/${r.total}`, usd = n => "$" + n.toFixed(6), ms = n => n.toFixed(2);
const failureRows = live.evaluations.filter(r => !r.grade?.passed).map(r => `| ${r.suite}/${r.arm}/${r.caseId} | ${r.grade?.arguments.some(a => !a.jsonValid) ? "不是合法 JSON" : "未满足冻结规则"} |`).join("\n");
const remaining = Object.entries(memory.sets).flatMap(([set, arms]) => arms.optimized.negatives.filter(r => r.results.length).map(r => `| ${set} | ${r.query} | ${r.results.map(x => x.body).join("；")} |`)).join("\n");
const text = `# 四项优化及对照实验（2026-11-15）

已实现 remember 参数约束、实际模型网关的任务工具选择、记忆检索改进和工具尝试统计。真实 DeepSeek 本轮 ${reserved.length} 次，加上上一轮 27 次累计 ${27 + reserved.length}/100，失败与重试同样计入；本轮自动重试为 0。仅使用合成任务、临时文件和数据库；没有提交、推送或创建 PR。原始计划、响应、失败样例和逐次额度账本均保留。

**代码变更。** [变更哈希清单](./${prefix}-changes.json) 记录 10 个生产文件的修改前后哈希，基于已有未提交工作继续修改，保留其它文件。共享的 memory-tool-schema 同时用于运行时定义和宿主 Ajv 校验：value 使用明确 JSON 类型，已知偏好键匹配字符串、布尔值或字符串集合，保持自定义键、嵌套 JSON、可选 value 的兼容性；加入合法 JSON 和类型化偏好示例。

网关依据服务端保存的原始用户任务与已认证补充输入选择工具组，不信任模型请求中的任务描述。保留澄清、产物读取、已使用工具和委派生命周期；遇到模糊任务、未知文件动作、扩展工具或错误恢复则退回较完整的已授权集合。worker/reviewer 不做意图缩减。工具选择只缩减模型看到的定义，实际权限仍由 PolicyService/ToolService 校验。付费运行后补充了未知文件动作的保守回退测试，确认冻结的 16 道题工具定义完全未变。

**真实 A/B。** 两组实验分别隔离 schema 与工具选择。模型 ${live.model}，temperature=0、thinking=disabled、输出上限 768 Token，按题交替 A/B 顺序，依次发送。10 对记忆题比较旧/新 schema 的完整工具集；16 对跨领域题比较新 schema 下完整/按任务工具集。冻结计划 SHA-256 ${live.planHash}，见 [计划](./${prefix}-live-plan.json)。判分允许安全查证和同目的并行查询，因此不能把本轮首步分数直接与第一轮严格单动作分数比较。

| 分组 | 单轮动作、参数及任务约束通过 | 参数 JSON 合法 | 输入 Token（含缓存） | 缓存命中输入 Token | 配置估算费用 |
| --- | ---: | ---: | ---: | ---: | ---: |
${Object.entries(groups).map(([name, r]) => `| ${name} | ${ratio(r.quality)} | ${ratio(r.jsonValidity)} | ${r.inputTokens} | ${r.cacheHitTokens} | ${usd(r.estimatedUsd)} |`).join("\n")}

按任务工具选择使输入 Token 减少 ${pct(reduction)}，两组首步判定均 ${ratio(groups["routing/full"].quality)}。这组小样本未观察到判定质量下降，不能据此承诺生产成功率。新 schema 的合法参数 ${ratio(groups["schema/new"].jsonValidity)}，旧 schema 为 ${ratio(groups["schema/old"].jsonValidity)}，只有一个配对差异，尚不能证明通用错误率显著改善。旧 schema 的失败完整保留：

| 样例 | 结果 |
| --- | --- |
${failureRows}

schema 更严格、说明更完整也增加了体积：这 10 对记忆题的输入从 ${groups["schema/old"].inputTokens} 增至 ${groups["schema/new"].inputTokens}（${pct(groups["schema/new"].inputTokens / groups["schema/old"].inputTokens - 1)}）。工具选择按需省去其它领域定义，但不能把 schema 本身描述成节省 Token。缓存差异也使输入缩减不等于费用同比下降：本轮 routing/routed 的未缓存输入较多，配置估算费用高于 routing/full。这里如实保留测得费用，不推断长期账单节省。上述费用按实验时项目配置 input=$${pricing.input}/百万、cacheRead=$${pricing.cacheRead}/百万、output=$${pricing.output}/百万估算，并非供应商账单。

**真实组件闭环。** 在实际 ToolService、MemoryService、FileService 上执行，随后将真实工具结果返回模型。类型化偏好、自定义对象记忆、文件读取、写后回读、已有偏好纠正五个任务 ${ratio(live.summary.loops)} 完成。检查了 SQLite 的最终属性类型、对象值、版本，以及文件内容和回读结果；不是只根据模型“完成”文本判定。此处不是 Docker SDK 的端到端模型实验，Docker 全链路另有模拟模型验证。

| 任务 | 模型请求数 | 工具输出数 | 结果 | 总耗时 ms |
| --- | ---: | ---: | --- | ---: |
${live.loops.map(r => `| ${r.kind} | ${r.requests} | ${r.calls.length} | ${r.passed ? "通过" : "失败"} | ${ms(r.elapsedMs)} |`).join("\n")}

本轮总输入 ${total.inputTokens} Token（缓存 ${total.cacheHitTokens}）、输出 ${total.outputTokens}，配置费用估算 ${usd(total.estimatedUsd)}。[真实原始记录](./${prefix}-live.json)、[逐次额度账本](./${prefix}-live-ledger.jsonl) 可核对全部 ${reserved.length} 次预留和回执；累计还剩 ${100 - 27 - reserved.length} 次授权额度，本轮没有继续消耗。

**记忆检索。** 使用同一固定本地 ONNX 模型和合成数据运行实际 OLD/NEW MemoryService、MemoryIndex。短事实改用原始问题向量，BGE 下限经校准取 0.45；过滤通用中文片段单独触发的关键词匹配，并增加文件路径、HTTP、错误码等精确标识符证据。保留项目、版本、历史时间过滤和向量不可用时的关键词回退。没有重建用户索引或修改用户记忆；现存向量索引可继续使用，因为记忆向量表示未变。

| 数据集 | Top-1 旧→新 | Top-3 旧→新 | 无关查询误召回旧→新 |
| --- | --- | --- | --- |
${Object.entries(memory.sets).map(([name, r]) => `| ${name} | ${ratio(r.baseline.top1)} → ${ratio(r.optimized.top1)} | ${ratio(r.baseline.top3)} → ${ratio(r.optimized.top3)} | ${ratio(r.baseline.falsePositives)} → ${ratio(r.optimized.falsePositives)} |`).join("\n")}

regression 是之前已经看过的 36 正例/30 负例；previousEvaluation 在开发中已经观察，不能称为独立留出集。finalHoldout 是策略最终确定后新冻结、执行前写盘的 16 正例/20 负例，结果显示命中率未退化，但误召回仍 2/20，没有证据表明独立集误召回改善。所有分组跨项目泄露均 0。测试问题来自少量手工事实，不能代表生产分布；原始结果、校准计划及最终计划见 [memory-results](./${prefix}-memory-results.json) 和 [memory-final-plan](./${prefix}-memory-final-plan.json)。

保留了被否决的全局阈值 0.50 试验：它虽然消除旧的两个负例误召回，却让旧 Top-3 从 35/36 掉到 31/36，因此没有采用。见 [calibration](./${prefix}-memory-calibration.json) 和 [analysis](./${prefix}-memory-analysis.json)。优化后仍有的误召回全部保留如下，未再利用最终留出结果调参：

| 数据集 | 查询 | 返回的无关记忆 |
| --- | --- | --- |
${remaining}

**统计补全与工程保护。** 新表 tool_attempts 在校验前记录进入 ToolService 的尝试，区分拒绝、缓存返回、并发共享、实际进入动作、失败、取消和未知结果；未知写入和取消原因分别保留，不把已执行但回执未知的写入算作普通失败。只保存白名单工具名、callId 哈希、状态、错误码和耗时，不保存参数、结果、凭据或原始错误。统计写入失败不会替换业务成功回执，collectionWriteFailures 对管理端暴露采集异常。

新增 GET /api/tool-metrics，可按 runId 查询；运行凭证仅能查看自己的运行，管理端可查看聚合。SDK 在发送 HTTP 前拒绝的参数不会进入 ToolService，接口将既有 tool_invocations 的 SDK 观察计数单独展示，两个层次不能相加。九次故障/重复/取消尝试现在全部可见，实际执行 2 次；此前只数 tool_operations 会漏掉校验拒绝。见 [metrics](./${prefix}-metrics.json)。针对并发未知写入、取消中的未知结果、未知工具名隐私、采集写入故障和跨 run 越权均有回归测试。

工程故障注入再次通过：非法参数、权限拒绝、参数冲突各 30/30 拦截；90 次同 ID 请求只执行 30 次；30 次回执丢失写入不重放，恢复阻塞保持有效。长输出产物与查询并发、HTTP 安全重试检查同样通过。详见 [offline](./${prefix}-offline.json)。这是固定故障场景，不是生产故障率或模型能力。

**验证。** 相关自动测试 ${validation.testsPassed}/${validation.testsTotal}，服务端 TypeScript 检查通过；另外完整 PA→Docker worker→独立 reviewer→持久回执 ${ratio(runtime.summary.workflows)}，运行实例 ${runtime.summary.cleanedRuntimes}/${runtime.summary.totalRuntimes} 状态为 cleaned。Docker 流程用固定本地 SSE，选择与 usage 为脚本给定，不能用它代替真实模型委派成功率。详见 [测试记录](./${prefix}-tests.log)、[runtime](./${prefix}-runtime.json) 和 [统计审计汇总](./${prefix}-summary.json)。

复现需 Node 24.22.2、现有项目依赖，本地 embedding cache 和 Docker。以下离线脚本不调用付费模型：

\`\`\`powershell
node --test scripts/optimization-schema-selftest.mjs scripts/optimization-selection-selftest.mjs scripts/optimization-metrics-selftest.mjs scripts/optimization-memory-selftest.mjs
node scripts/optimization-memory.mjs
node scripts/optimization-offline.mjs
node scripts/optimization-runtime.mjs
node scripts/optimization-report.mjs
\`\`\`

记忆基线源码与哈希已冻结在 memory-baseline-source.json，更新项目后仍可复现 OLD/NEW，不依赖当前 E 盘旧代码。真实模型计划可用 \`node scripts/optimization-live.mjs\` 查看，该命令不发请求。本次付费命令为 \`node scripts/optimization-live.mjs --live --cap 73 --credentials-project E:\\personal-agent\`；已有账本时拒绝再次发送，避免重跑消费额度。原先 experiments-20261115 文件均保留。
`;
fs.writeFileSync(path.join(dir, prefix + ".md"), text);
console.log(JSON.stringify({ auditPassed: true, newPaidRequests: reserved.length, cumulativePaidRequests: 27 + reserved.length, routingTokenReduction: reduction, costs: Object.fromEntries(Object.entries(groups).map(([k, v]) => [k, v.estimatedUsd])), report: path.join(dir, prefix + ".md") }, null, 2));
