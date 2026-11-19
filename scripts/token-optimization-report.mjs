import fs from "node:fs";
import path from "node:path";
import { createHash } from "node:crypto";
import { readLedger, providerUsage, wireRoleAccounting } from "./swe-analysis.mjs";

const root = path.resolve(import.meta.dirname, ".."), previous = "D:/gal/personal-agent-swe-20261117";
const runId = "token-efficiency-20261117-v1", runRoot = path.join(previous, "bench/swe/runs", runId);
const read = file => JSON.parse(fs.readFileSync(file, "utf8"));
const sha = value => createHash("sha256").update(value).digest("hex");
if (!fs.existsSync(path.join(runRoot, "finish.json"))) throw Error("Supplemental run has not finished");
const plan = read(path.join(runRoot, "plan.json")), finish = read(path.join(runRoot, "finish.json"));
const { planHash, ...planBody } = plan, issues = [];
if (sha(JSON.stringify(planBody)) !== planHash) issues.push("Frozen plan hash differs");
const ledger = readLedger(fs.readFileSync(path.join(runRoot, "meter/requests.jsonl"), "utf8"));
issues.push(...ledger.issues);
if (ledger.incompleteTrailingLine || ledger.requests.some(row => row.status === "unsettled")) issues.push("Incomplete/unsettled provider ledger");
let priorRequests = 0;
for (const prior of plan.priorRuns) {
  const bytes = fs.readFileSync(path.join(previous, "bench/swe/runs", prior.runId, "meter/requests.jsonl"));
  const old = readLedger(bytes.toString("utf8"));
  if (sha(bytes) !== prior.ledgerSha256 || old.reservationEvents !== prior.requests || old.issues.length || old.requests.some(row => row.status === "unsettled")) issues.push("Prior ledger differs: " + prior.runId);
  priorRequests += old.reservationEvents;
}
if (priorRequests !== plan.priorRequests || ledger.reservationEvents > plan.maximumNewRequests || priorRequests + ledger.reservationEvents > 600) issues.push("Cross-run authorization differs");
const validGrade = status => ["graded", "empty_patch", "patch_apply_failed"].includes(status);
const results = [];
for (const task of plan.cases) for (const variant of task.variants) {
  const outcome = finish.outcomes.find(row => row.instanceId === task.instance_id)?.variants[variant];
  if (!outcome) { issues.push("Missing assigned task/variant"); continue; }
  const rows = ledger.requests.filter(row => row.instanceId === task.instance_id && row.arm === variant);
  const provider = providerUsage(rows, finish.pricing);
  if (rows.length > 24) issues.push("Per-arm provider budget exceeded");
  const projections = [];
  let workerSessionsAvailable = false;
  if (rows.length) {
    const actualRoot = path.resolve(outcome.caseRoot), relative = path.relative(runRoot, actualRoot);
    if (relative.startsWith("..") || path.isAbsolute(relative)) throw Error("Case evidence path escapes run");
    const manifest = read(path.join(actualRoot, "app-source-manifest.json"));
    for (const [file, expected] of Object.entries(plan.variants[variant].source)) {
      if (manifest.sourceHashes[file] !== expected || sha(fs.readFileSync(path.join(actualRoot, "app", file))) !== expected) issues.push("Actual case source differs: " + variant + "/" + file);
    }
    const gradeFile = path.join(actualRoot, "official-grade.json");
    if (fs.existsSync(gradeFile)) {
      const grade = read(gradeFile);
      if (grade.resolved !== outcome.official.resolved || grade.evaluationStatus !== outcome.official.evaluationStatus) issues.push("Official grade/outcome differs");
    } else if (validGrade(outcome.official?.evaluationStatus)) issues.push("Missing recorded official grade");
    if (outcome.cleanup?.confirmed !== true) issues.push("Actual application cleanup is not confirmed");
    const sessions = path.join(actualRoot, "app/memory/worker-sessions");
    workerSessionsAvailable = fs.existsSync(sessions);
    if (workerSessionsAvailable) for (const name of fs.readdirSync(sessions)) for (const entry of fs.readFileSync(path.join(sessions, name), "utf8").trim().split(/\r?\n/).map(JSON.parse))
      if (entry.type === "custom" && entry.customType === "worker_context_projection") projections.push(entry.data);
  }
  const privateTestStatus = outcome.official?.officialReport?.[task.instance_id]?.tests_status;
  const publicOfficial = {
    resolved: outcome.official?.resolved,
    evaluationStatus: outcome.official?.evaluationStatus,
    testCounts: Object.fromEntries(["FAIL_TO_PASS", "PASS_TO_PASS"].map(kind => [kind, {
      success: Array.isArray(privateTestStatus?.[kind]?.success) ? privateTestStatus[kind].success.length : null,
      failure: Array.isArray(privateTestStatus?.[kind]?.failure) ? privateTestStatus[kind].failure.length : null,
    }])),
  };
  results.push({ instanceId: task.instance_id, variant, status: outcome.status, official: publicOfficial, patchBytes: outcome.patchBytes,
    officialGradeValid: validGrade(outcome.official?.evaluationStatus), appSelfReportedPassed: outcome.appSelfReportedPassed,
    cleanup: outcome.cleanup, provider, roles: wireRoleAccounting(rows, finish.pricing),
    contextProjection: { workerSessionsAvailable, localEvents: projections.length, eventsMayIncludeLocallyRejectedModelAttempts: true, countsOnly: projections } });
}
const pairs = plan.cases.map(task => ({ instanceId: task.instance_id, baseline: results.find(row => row.instanceId === task.instance_id && row.variant === "baseline"), optimized: results.find(row => row.instanceId === task.instance_id && row.variant === "optimized") }));
const comparable = pairs.filter(pair => [pair.baseline, pair.optimized].every(row => row?.officialGradeValid && row.provider.inputComplete && row.provider.reservations > 0));
const joint = comparable.filter(pair => pair.baseline.official.resolved && pair.optimized.official.resolved);
const settled = comparable.filter(pair => pair.baseline.status === "settled" && pair.optimized.status === "settled");
const total = (rows, field) => rows.length && rows.every(row => row[field] !== null) ? rows.reduce((n, row) => n + row[field], 0) : null;
function compare(selected) {
  const full = selected.map(pair => pair.baseline.provider), changed = selected.map(pair => pair.optimized.provider);
  const baselineInput = total(full, "inputTokens"), optimizedInput = total(changed, "inputTokens");
  return { pairs: selected.length, baselineInput, optimizedInput, inputReduction: baselineInput > 0 && optimizedInput !== null ? 1 - optimizedInput / baselineInput : null };
}
const allProvider = providerUsage(ledger.requests, finish.pricing);
const groups = Object.fromEntries(["baseline", "optimized"].map(variant => {
  const selected = results.filter(row => row.variant === variant), requests = ledger.requests.filter(row => row.arm === variant);
  return [variant, { assigned: plan.cases.length, officiallyGraded: selected.filter(row => row.officialGradeValid).length, resolved: selected.filter(row => row.officialGradeValid && row.official.resolved).length,
    appTimeouts: selected.filter(row => row.status === "timed_out").length, appSelfReportedPassed: selected.filter(row => row.appSelfReportedPassed === true).length,
    provider: providerUsage(requests, finish.pricing), roles: wireRoleAccounting(requests, finish.pricing) }];
}));
const summary = { runId, state: finish.state, auditPassed: issues.length === 0, issues, knownDevelopmentTasksNotIndependentHoldout: true,
  budget: { authorizedTotal: 600, priorRequests, supplementalRequests: ledger.reservationEvents, cumulativeRequests: priorRequests + ledger.reservationEvents, remaining: 600 - priorRequests - ledger.reservationEvents },
  allProvider, groups, paired: compare(comparable), jointlySolved: compare(joint), postHocBothAppsSettled: { ...compare(settled), postHocDiagnostic: true }, results,
  interpretation: "Two previously observed tasks, once per variant, three optimizations bundled. Observed total differences are not per-component causal effects or a general SWE score. Local character counters are not provider tokens." };
const n = value => typeof value === "number" ? value.toLocaleString("en-US") : "未知";
const usd = value => typeof value === "number" ? "$" + value.toFixed(6) : "未知";
const change = value => typeof value !== "number" ? "不可计算" : `${value >= 0 ? "减少" : "增加"} ${(Math.abs(value) * 100).toFixed(1)}%`;
const table = (headers, rows) => [headers, headers.map(() => "---"), ...rows].map(row => "| " + row.map(String).join(" | ") + " |").join("\n");
const validation = read(path.join(root, "bench/token-optimization/validation.json"));
const extra = read(path.join(root, "bench/token-optimization/extra-validation.json"));
if ([validation.npmTestExit, validation.dockerTestExit, validation.serverTypecheckExit, extra.integrationExit, extra.completionExit, extra.isolationExit].some(code => code !== 0)) issues.push("Required offline validation did not pass");
summary.auditPassed = issues.length === 0;
if (!summary.auditPassed) throw Error("Final audit failed: " + issues.join("; "));
const replay = read(path.join(root, "docs/benchmarks/token-efficiency-20261117/offline-replay.json"));
const report = `# Token 效率优化与补充回归（2026-11-17）

本次优化 worker 历史、工具结果预览和 reviewer 交接。已写代码并完成离线验证；下表是原 SWE 冻结顺序前两道有效题的改前/改后补充运行，两组都保留任务工具裁剪。它们此前已用于观察和开发，每题每组仅一次，不能当作独立验证集、完整 SWE 成绩或三项改动各自的因果收益。

${table(["组", "官方通过/有效评分", "应用超时", "应用交付自报通过", "输入 Token", "其中缓存输入", "输出 Token", "真实请求", "配置估算 USD"], ["baseline", "optimized"].map(variant => { const group = groups[variant]; return [variant, `${group.resolved}/${group.officiallyGraded}`, group.appTimeouts, group.appSelfReportedPassed, n(group.provider.inputTokens), n(group.provider.cachedInputTokens), n(group.provider.outputTokens), n(group.provider.reservations), usd(group.provider.estimatedUsd)]; }))}

可比配对 ${summary.paired.pairs} 题，观察到总输入 ${change(summary.paired.inputReduction)}；共同通过 ${summary.jointlySolved.pairs} 题，其输入 ${change(summary.jointlySolved.inputReduction)}。小样本及执行轨迹变化限制结论；低消耗如果伴随任务失败，不能写成保持质量的节省。

应用超时与官方补丁通过是不同维度。超时会截短后续执行，不能把全部低消耗归因于优化。另做事后敏感性检查：双方应用均达到settled的配对 ${summary.postHocBothAppsSettled.pairs} 题，观察到输入 ${change(summary.postHocBothAppsSettled.inputReduction)}；settled仅表示应用运行终态稳定，不等于后台任务已完成交付，后者仍看独立验收和交付回执。

${table(["任务", "组", "官方 resolved", "评分状态", "应用状态", "应用交付自报通过", "输入 Token", "输出 Token", "补丁字节", "本地历史投影事件"], results.map(row => [row.instanceId, row.variant, row.official.resolved, row.official.evaluationStatus, row.status, row.appSelfReportedPassed, n(row.provider.inputTokens), n(row.provider.outputTokens), n(row.patchBytes), n(row.contextProjection.localEvents)]))}

模型温度 0、thinking disabled、输出上限 2048、每题每组所有角色合计最多24请求、墙钟360秒，沿用原任务说明、数据和官方判分环境；组顺序交替。所有 PA、worker、reviewer、记忆维护和已发出的重试都计入实际供应商账本。空补丁是有效失败；无有效usage不是0。官方结果与应用自报另存完整分析。费用按项目配置价格和真实缓存回执估算，不是供应商账单。

## 实现

1. worker 在模型请求前投影历史：默认超过32k可见字符才触发，24k为软目标；保留最近4轮、用户约束、错误、写回执和最新文件读取。旧成功结果只有完整artifact或完全相同的后续读取可恢复时才替换；持久会话、工具调用顺序和callId不变。统计custom entry不进入模型。内部执行器可显式关闭投影用于对照，当前没有用户配置入口。
2. shell 结果统一为最多6k序列化JSON字符的预览，保留状态、诊断片段和结尾，完整脱敏日志继续由artifact读取。read超过6k时附原始JSON产物；18k内当前页保持完整，超限只返回完整行并正确推进nextOffset。artifact分页按实际UTF-8字节推进。
3. reviewer 使用最多6k字符的去重证据包，优先未完成项、变更路径和测试自述，完整已捕获证据在当前review run的artifact内按权限分页取回。短包去掉重复说明和零值字段。worker自述、artifact读取均不能代替实际独立验收。验收缓存格式升v4；最终正文已流式输出时不再追加第二份。

以上预算单位均为字符，不冒充模型Token。没有放宽任务授权、角色能力、目录边界或独立验收标准；未修改记忆算法、任务工具分类算法或基于正式结果重选题。

## 离线证据

\`npm test\`、3项真实Docker Sandbox测试、服务端TypeScript、完成与隔离回归均无失败，保留平台条件跳过项；新增针对性测试24项全部通过。另有真实SDK+合成SSE的完整worker→reviewer流程，17次本地模拟请求、0次付费请求，触发5次历史投影，最终验收与清理正常。

旧8题worker轨迹的133次已记录完成请求做只读重放：可见内容累计字符 ${n(replay.history.beforeChars)}→${n(replay.history.afterChars)}，${change(replay.history.reduction)}；单独shell预览字符 ${change(replay.shellPreviewOnly.reduction)}。两项诊断不能相加，也不是provider Token、费用或新通过率。重放仅利用旧轨迹已有的可恢复产物，未模拟新中等read归档后的全部收益。见 [offline-replay.json](offline-replay.json)、[offline-integration.json](offline-integration.json)。

## 额度与复核

原新增授权600次，此前480次，本补充运行 ${summary.budget.supplementalRequests} 次，累计 ${summary.budget.cumulativeRequests}/600，剩余 ${summary.budget.remaining}。本补充全部阶段配置估算 ${usd(allProvider.estimatedUsd)}；剩余额度不自动用完。代理硬上限96，发送前持久化预留，prior账本hash及源码/执行脚本在付费调用前冻结。

机器可读 [live-summary.json](live-summary.json) 保留逐题、逐角色、缺失回执和清理数据；历史投影custom事件可能包含被本地拒绝的调用尝试，不能当作真实供应商调用数或直接折算节省。所有有付费请求的应用均核对实际源文件hash与清理。原始证据在 \`${runRoot}\`，开发目录 \`${root}\`；复核命令 \`node scripts/token-optimization-report.mjs\`，不发付费请求。

本次仅本地更新代码、测试和报告，没有提交、推送或创建PR。
`;
const output = path.join(root, "docs/benchmarks/token-efficiency-20261117");
fs.mkdirSync(output, { recursive: true });
fs.writeFileSync(path.join(output, "live-summary.json"), JSON.stringify(summary, null, 2) + "\n");
fs.writeFileSync(path.join(output, "README.md"), report);
console.log(JSON.stringify({ auditPassed: true, state: finish.state, budget: summary.budget, paired: summary.paired, jointlySolved: summary.jointlySolved, groups: Object.fromEntries(Object.entries(groups).map(([variant, group]) => [variant, { resolved: group.resolved, graded: group.officiallyGraded, provider: group.provider }])) }, null, 2));
