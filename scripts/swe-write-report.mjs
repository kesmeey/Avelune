import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { analyseRun, providerUsage, readLedger } from "./swe-analysis.mjs";

const DEFAULT_RUN_ID = "swe-tools-20261117-v2";
const number = value => typeof value === "number" && Number.isFinite(value);
const n = value => number(value) ? value.toLocaleString("en-US") : "未知";
const pct = value => number(value) ? (value * 100).toFixed(1) + "%" : "不可计算";
const usd = value => number(value) ? "$" + value.toFixed(6) : "未知";
const cell = value => String(value ?? "未知").replaceAll("|", "\\|").replaceAll("\n", " ");
const table = (headers, rows) => [headers, headers.map(() => "---"), ...rows].map(row => "| " + row.map(cell).join(" | ") + " |").join("\n");
const pair = (full, pruned, format = n) => `${format(full)} / ${format(pruned)}`;
const bool = value => value === true ? "是" : value === false ? "否" : "未知";
const grade = row => row.officialGradeValid && !row.infrastructureError ? (row.resolved ? "通过" : "未通过") : "无有效评分";
const change = value => !number(value) ? "不可计算" : value >= 0 ? "减少 " + pct(value) : "增加 " + pct(-value);
const sumKnown = (rows, key) => rows.every(row => number(row[key])) ? rows.reduce((sum, row) => sum + row[key], 0) : null;
const roleName = role => ({ assistant: "PA", worker: "worker", reviewer: "reviewer", maintenance: "记忆维护" }[role] ?? role);

/** Formal reports must never promote a running or operator-stopped pilot to a final result. */
export function assertReportReady(summary, { finishPresent, manipulationCheck, plan }) {
  if (!finishPresent || !summary.final || summary.state !== "finished_all_selected" || summary.runEnd?.kind !== "coordinator_finish") {
    throw Error("Refusing a formal report: finish.json and all selected task outcomes are required");
  }
  if (!summary.auditPassed) throw Error("Refusing a formal report: analysis audit failed: " + summary.auditIssues.join("; "));
  if (summary.formalObservedPairs !== summary.formalSelectedPairs) throw Error("Refusing a formal report: selected formal pairs are incomplete");
  if (!manipulationCheck || manipulationCheck.modelRequests !== 0 || !Array.isArray(manipulationCheck.cases)) {
    throw Error("Missing zero-request initial schema manipulation check");
  }
  const formalIds = plan.cases.filter(row => row.purpose === "formal").map(row => row.instance_id).sort();
  const checkedIds = manipulationCheck.cases.map(row => row.instance).sort();
  if (JSON.stringify(formalIds) !== JSON.stringify(checkedIds)) throw Error("Initial schema check does not match the frozen formal task set");
  if (manipulationCheck.cases.some(row => typeof row.identicalDefinitions !== "boolean")) throw Error("Incomplete initial schema equality evidence");
  if (summary.providerBudget.unresolvedReservations || summary.providerBudget.partialLedgerTail) throw Error("Unsettled or truncated provider ledger");
}

/** Post-hoc local observation, deliberately separate from whole-task paired metrics. */
export function firstAssistantDiagnostic({ summary, requests, pricingByCase = {} }) {
  const exposedIds = summary.cases.filter(row => row.phase === "formal" && row.arm === "pruned" && row.pruningExposure.providerRequestsWithNarrowedTools > 0).map(row => row.instanceId);
  return exposedIds.flatMap(instanceId => ["full", "pruned"].map(arm => {
    const receipt = requests.filter(row => row.instanceId === instanceId && row.phase === "formal" && row.arm === arm && row.role === "assistant" && ![undefined, "reserved", "unsettled"].includes(row.status)).sort((a, b) => a.sequence - b.sequence)[0];
    return {
      instanceId, arm, receiptAvailable: !!receipt,
      sequence: receipt?.sequence ?? null, status: receipt?.status ?? null,
      toolCount: Array.isArray(receipt?.toolNames) ? receipt.toolNames.length : null,
      schemaBytes: receipt?.schemaBytes ?? null,
      provider: receipt ? providerUsage([receipt], pricingByCase[instanceId + "/" + arm] ?? null) : null,
    };
  }));
}

export function loadReportInput(runRoot) {
  const directory = path.resolve(runRoot);
  // Test the coordinator marker before the expensive read-only analysis; --write cannot bypass it.
  if (!fs.existsSync(path.join(directory, "finish.json"))) throw Error("Refusing a formal report: run has no finish.json");
  const plan = JSON.parse(fs.readFileSync(path.join(directory, "plan.json"), "utf8"));
  const manipulationCheck = JSON.parse(fs.readFileSync(path.join(directory, "manipulation-check.json"), "utf8"));
  const definitionsPath = path.join(directory, "manipulation-check-full-definitions.json");
  const fullDefinitionsCheck = fs.existsSync(definitionsPath) ? JSON.parse(fs.readFileSync(definitionsPath, "utf8")) : null;
  if (fullDefinitionsCheck) {
    if (fullDefinitionsCheck.paidRequests !== 0 || fullDefinitionsCheck.allFrozenSourceHashesMatch !== true || fullDefinitionsCheck.frozenPlanHash !== plan.planHash) throw Error("Static full-definition diagnostic does not match the frozen plan/source");
    const expected = manipulationCheck.cases.map(row => row.instance).sort();
    const actual = fullDefinitionsCheck.cases.filter(row => row.purpose === "formal").map(row => row.instanceId).sort();
    if (JSON.stringify(expected) !== JSON.stringify(actual)) throw Error("Static full-definition diagnostic task set differs");
    for (const row of manipulationCheck.cases) {
      const diagnostic = fullDefinitionsCheck.cases.find(item => item.instanceId === row.instance);
      if (diagnostic.identicalSerializedTools !== row.identicalDefinitions) throw Error("Static initial definition equality checks disagree");
    }
  }
  const summary = analyseRun(directory);
  assertReportReady(summary, { finishPresent: true, manipulationCheck, plan });
  const ledger = readLedger(fs.readFileSync(path.join(directory, "meter/requests.jsonl"), "utf8"));
  const outcomes = JSON.parse(fs.readFileSync(path.join(directory, "outcomes.json"), "utf8"));
  const pricingByCase = {};
  for (const task of summary.cases.filter(row => row.phase === "formal" && row.arm === "pruned" && row.pruningExposure.providerRequestsWithNarrowedTools > 0)) {
    for (const arm of ["full", "pruned"]) {
      const caseRoot = outcomes.find(row => row.instanceId === task.instanceId)?.arms?.[arm]?.caseRoot;
      if (!caseRoot) continue;
      const relative = path.relative(directory, path.resolve(caseRoot));
      if (relative.startsWith("..") || path.isAbsolute(relative)) throw Error("Local diagnostic case path escapes run directory");
      const configPath = path.join(caseRoot, "app/config.json");
      if (fs.existsSync(configPath)) pricingByCase[task.instanceId + "/" + arm] = JSON.parse(fs.readFileSync(configPath, "utf8")).pi?.providers?.[0]?.models?.[0]?.cost ?? null;
    }
  }
  const localDiagnostic = firstAssistantDiagnostic({ summary, requests: ledger.requests, pricingByCase });
  return { summary, plan, manipulationCheck, fullDefinitionsCheck, localDiagnostic };
}

export function renderReport({ summary: s, plan, manipulationCheck: m, fullDefinitionsCheck = null, localDiagnostic = null }) {
  const formal = s.cases.filter(row => row.phase === "formal");
  const pairs = plan.cases.filter(row => row.purpose === "formal").map(task => ({
    id: task.instance_id,
    full: formal.find(row => row.instanceId === task.instance_id && row.arm === "full"),
    pruned: formal.find(row => row.instanceId === task.instance_id && row.arm === "pruned"),
    initial: m.cases.find(row => row.instance === task.instance_id),
  }));
  const validPairs = pairs.filter(row => [row.full, row.pruned].every(arm => arm.officialGradeValid && !arm.infrastructureError));
  const invalidFixtures = pairs.filter(row => row.full.fixturePreflightValid === false || row.pruned.fixturePreflightValid === false);
  const unchanged = m.cases.filter(row => row.identicalDefinitions).length;
  const initialChanged = m.cases.filter(row => !row.identicalDefinitions);
  const exposed = pairs.filter(row => row.pruned.pruningExposure.providerRequestsWithNarrowedTools > 0);
  const quality = s.formalPairedQuality;
  const primary = s.inputComparablePairedTasks, joint = s.jointlySolvedPairedTasks;
  const cost = s.allAuthorizedExperimentProviderSpend, budget = s.providerBudget;
  const fullSolved = validPairs.filter(row => row.full.resolved).length;
  const prunedSolved = validPairs.filter(row => row.pruned.resolved).length;
  const officialRows = pairs.map(({ id, full: f, pruned: p }) => [
    id, f.fixturePreflightValid === false || p.fixturePreflightValid === false ? "无效" : f.fixturePreflightValid === true && p.fixturePreflightValid === true ? "有效" : "未确认",
    pair(f, p, grade), pair(f.appSelfReportedPassed, p.appSelfReportedPassed, bool),
    pair(f.provider.inputTokens, p.provider.inputTokens), pair(f.provider.cachedInputTokens, p.provider.cachedInputTokens),
    pair(f.provider.outputTokens, p.provider.outputTokens), pair(f.provider.reservations, p.provider.reservations),
  ]);
  const exposureRows = pairs.map(({ id, full: f, pruned: p, initial }) => [
    id, pair(f.tools.observedSdkCalls, p.tools.observedSdkCalls), pair(f.tools.serviceAttempts, p.tools.serviceAttempts), pair(f.tools.enteredActions, p.tools.enteredActions),
    `${n(initial.fullCount)} → ${n(initial.prunedCount)}；${initial.identicalDefinitions ? "定义完全相同" : "定义不同"}`,
    initial.reason,
    `${n(p.pruningExposure.narrowedSelectionEvents)} / ${n(p.pruningExposure.selectionEvents)}`,
    `${n(p.pruningExposure.providerRequestsWithNarrowedTools)} / ${n(p.provider.reservations)}`,
    bool(p.pruningExposure.wireSelectionCoverageComplete),
  ]);
  const comparisonRows = [
    ["全部正式可比配对（有效官方评分且双方有完整输入回执）", primary],
    ["双方官方都通过的子集", joint],
    ["实际暴露裁剪的有效配对", s.pruningExposedPairedTasks],
    ["实际暴露裁剪且双方官方都通过", s.jointlySolvedPruningExposedPairedTasks],
  ].map(([label, c]) => [label, n(c.pairs), pair(c.fullInputTokens, c.prunedInputTokens), change(c.inputReduction), pair(c.fullRequests, c.prunedRequests), pair(c.fullCachedInputTokens, c.prunedCachedInputTokens), pair(c.fullOutputTokens, c.prunedOutputTokens), pair(c.fullEstimatedUsd, c.prunedEstimatedUsd, usd)]);
  const formalArmRows = ["full", "pruned"].map(arm => {
    const g = s.groups.formal[arm], rows = formal.filter(row => row.arm === arm);
    return [arm, n(g.selectedTasks), n(g.officialValidGrades), n(g.resolved), `${n(g.resolved)} / ${n(g.officialValidGrades)}（${pct(g.resolvedRateAmongValidGrades)}）`, `${n(g.resolved)} / ${n(g.selectedTasks)}（${pct(g.selectedTasks ? g.resolved / g.selectedTasks : null)}，含无有效评分）`, n(g.infrastructureErrors), n(g.appSelfReportedPassedWithValidGrade), n(g.reviewerFalsePasses), n(sumKnown(rows.map(row => row.tools), "serviceAttempts"))];
  });
  const formalTotals = ["full", "pruned"].map(arm => {
    const g = s.groups.formal[arm];
    return [arm, n(g.provider.reservations), n(g.provider.inputTokens), n(g.provider.cachedInputTokens), n(g.provider.outputTokens), usd(g.provider.estimatedUsd), `${n(g.pruningExposure.providerRequestsWithNarrowedTools)} / ${n(g.provider.reservations)}`];
  });
  const roleRows = ["full", "pruned"].flatMap(arm => {
    const g = s.groups.formal[arm];
    return Object.entries(g.wireRoleAccounting).map(([role, data]) => [arm, roleName(role), n(data.reservations), n(data.inputTokens), n(data.cachedInputTokens), n(data.outputTokens), n(data.schemaBytes.total), `${n(g.selectionByRole[role]?.narrowed ?? 0)} / ${n(g.selectionByRole[role]?.selections ?? 0)}`]);
  });
  const runRows = s.experimentRuns.map(run => [
    run.runId, run.state, n(run.requestsByPhase.development ?? 0), n(run.requestsByPhase.formal ?? 0), n(run.provider.reservations),
    n(run.provider.inputTokens), n(run.provider.cachedInputTokens), n(run.provider.outputTokens), usd(run.provider.estimatedUsd),
    Object.entries(run.provider.byStatus).map(([key, value]) => `${key}: ${n(value)}`).join("；"),
  ]);
  const incomplete = [cost.inputComplete ? null : "输入", cost.cacheComplete ? null : "缓存输入", cost.outputComplete ? null : "输出"].filter(Boolean);
  const invalidText = invalidFixtures.map(row => "`" + row.id + "`").join("、") || "无";
  const exposureText = exposed.length ? exposed.map(row => "`" + row.id + "`").join("、") : "无";
  const schemaText = initialChanged.length ? initialChanged.map(row => `\`${row.instance}\`（${n(row.fullCount)}→${n(row.prunedCount)} 个工具）`).join("、") : "无";
  const startedCases = s.cases.filter(row => row.observedOutcome && row.provider.reservations > 0);
  const cleanupMissing = startedCases.filter(row => row.cleanupConfirmed !== true);
  const tick = String.fromCharCode(96);
  const actualModels = [...new Set(formal.flatMap(row => Object.keys(row.provider.returnedModels)))].join("、") || "回执未提供";
  const fullDefinitionText = fullDefinitionsCheck ? "完整定义后验诊断另存 manipulation-check-full-definitions.json，已验证冻结源码哈希与计划一致；它不发送模型请求。" + fullDefinitionsCheck.cases.filter(row => row.purpose === "formal" && !row.identicalSerializedTools).map(row => `${row.instanceId} 的静态序列化工具 JSON 从 ${n(row.full.serializedToolBytes)} 降为 ${n(row.normal.serializedToolBytes)} 字节（${change(row.staticSchemaByteReduction)}）；这只是该次 schema JSON 的字节量，不能当作总输入 Token 节省。`).join("") : "未提供额外的完整定义后验字节量诊断。";
  const localRows = (localDiagnostic ?? []).map(row => [row.instanceId, row.arm, n(row.sequence), row.status ?? "无已结束回执", n(row.toolCount), n(row.schemaBytes), n(row.provider?.inputTokens), n(row.provider?.cachedInputTokens), row.provider?.inputComplete && row.provider?.cacheComplete ? n(row.provider.inputTokens - row.provider.cachedInputTokens) : "未知", n(row.provider?.outputTokens), usd(row.provider?.estimatedUsd)]);
  const localChanges = [...new Set((localDiagnostic ?? []).map(row => row.instanceId))].map(instanceId => {
    const f = localDiagnostic.find(row => row.instanceId === instanceId && row.arm === "full")?.provider;
    const p = localDiagnostic.find(row => row.instanceId === instanceId && row.arm === "pruned")?.provider;
    const inputChange = f?.inputComplete && p?.inputComplete && f.inputTokens > 0 ? 1 - p.inputTokens / f.inputTokens : null;
    const costChange = number(f?.estimatedUsd) && number(p?.estimatedUsd) && f.estimatedUsd > 0 ? 1 - p.estimatedUsd / f.estimatedUsd : null;
    return `${instanceId}：首轮 pruned 总输入${change(inputChange)}，该轮配置估算费用${change(costChange)}。`;
  }).join("\n\n");
  const localTable = localDiagnostic === null ? "未加载首轮回执诊断。" : localRows.length ? table(["任务", "组", "ledger序号", "传输状态", "工具数", "schema字节", "总输入 Token", "缓存输入 Token", "未缓存输入 Token", "输出 Token", "配置估算 USD"], localRows) : "无实际裁剪暴露的正式任务，未构造首轮对照。";
  return `# SWE-bench Lite 工具裁剪 A/B（2026-11-17）

本次正式冻结 ${n(s.formalSelectedPairs)} 题，各执行 full / pruned 一次；${n(validPairs.length)} 题具有双方有效官方评分，${n(invalidFixtures.length)} 题环境预检无效。有效题官方通过为 **full ${n(fullSolved)}/${n(validPairs.length)}、pruned ${n(prunedSolved)}/${n(validPairs.length)}**。${n(primary.pairs)} 个输入完整的有效配对，full / pruned 输入分别为 **${pair(primary.fullInputTokens, primary.prunedInputTokens)} Token**，观察到 pruned ${change(primary.inputReduction)}；这是端到端执行轨迹的描述性差异，**不能归因于工具裁剪节省**。

初始 PA 请求的完整工具定义离线对照中，**${n(unchanged)}/${n(m.cases.length)} 题两组完全相同**；定义发生变化的只有 ${schemaText}。实际转发到模型、且可与工具选择记录关联的裁剪仅出现在 ${exposureText}。多数任务并未实际接受该优化；即使某题接受裁剪，每组只执行一次也不能排除模型与执行轨迹差异。之前合成任务的 **60.6% 不属于 SWE 测量结果，不能迁移到本报告或简历的 SWE 成绩**。

本报告由 ${tick}scripts/swe-write-report.mjs${tick} 调用 ${tick}analyseRun${tick} 生成；只接受 coordinator 已 finish、全部任务已有 outcome、账本审计通过的 run。

## 两组与评测口径

- **pruned**：当前项目的按任务工具裁剪；**full**：只在授权过滤完成后关闭任务裁剪。角色权限、schema、模型、基础代码、预算与提示保持一致。
- 统计实际发往模型的全部 PA、worker、reviewer、记忆维护请求，包含失败与重试；服务端本地拒绝不计为供应商请求，另保留应用尝试数。SDK 工具调用、服务端尝试和实际进入执行分别列出，彼此不能互换。
- 官方 pinned harness 在独立新容器使用隐藏测试判断 resolved。应用 reviewer 自报不是官方通过；空补丁、补丁无法应用等有效失败保留为未通过，环境无效则标为无有效评分。
- 正式样本为原已冻结 20 题的前 ${n(s.formalSelectedPairs)} 题，调整时尚无正式模型结果；没有根据答对与否选题。开发题和 v1 pilot 不计正式效果，但全部计入新授权的 ${n(budget.authorizedNewLimit)} 次额度。该小型固定子集不代表完整 SWE-bench Lite 排行榜。
- 模型配置 ${tick}${plan.settings.model}${tick}，正式 v2 wire 回执记录的模型集合为 ${tick}${actualModels}${tick}，temperature=${plan.settings.temperature}，thinking=${plan.settings.thinking}，单次最大输出 ${n(plan.settings.maxOutputTokens)} Token；每题每组全部角色合计最多 ${n(plan.settings.perCaseTotalModelRequests)} 次模型请求，墙钟最多 ${n(plan.settings.perCaseWallMs / 1000)} 秒，按冻结顺序交替两组先后。

## 官方质量与样本分母

${table(["组", "分配题数", "有效官方评分", "官方通过", "有效题通过率", "通过/全部分配（描述覆盖）", "基础设施/fixture无效", "应用自报通过（有效评分内）", "自报通过但官方失败", "服务端工具尝试（全部分配）"], formalArmRows)}

两组共同通过 ${n(quality.jointlySolved)} 题，仅 full 通过 ${n(quality.onlyFullSolved)} 题，仅 pruned 通过 ${n(quality.onlyPrunedSolved)} 题，两组均未通过 ${n(quality.neitherSolved)} 题。无效 fixture：${invalidText}。这些题保留在 ${n(s.formalSelectedPairs)} 题分配分母和逐题记录中；不把无效环境当作模型答错，也不纳入主要 ${n(validPairs.length)} 题有效配对比较。表中的“通过/全部分配”表示已确认成功的覆盖量，并非将无效题评分为失败后的模型解决率。

## 逐题官方结果与用量

同一格均为 **full / pruned**。缓存输入是输入 Token 的子集，不能再次相加。“未知”表示回执或证据不完整，不能按 0 处理；数字 0 才表示观测到 0。

${table(["任务", "fixture", "官方 resolved", "应用自报通过", "输入 Token", "缓存输入 Token", "输出 Token", "供应商请求"], officialRows)}

## 工具调用与实际优化暴露

SDK 调用/服务端尝试/进入执行仍为 full / pruned。“转发裁剪”以 provider 请求 ID 与应用 selection ID 关联验证；selection 中出现缩减但未发出请求不能算模型接受了裁剪。覆盖为否时，已知裁剪次数只是观测下界。

${table(["任务", "SDK工具调用 F/P", "服务端尝试 F/P", "实际进入执行 F/P", "初始完整定义 F→P", "初始选择原因", "pruned缩减selection/全部", "pruned转发裁剪/全部请求", "wire关联覆盖完整"], exposureRows)}

初始完整定义是否相同来自零付费请求的静态重放 ${tick}manipulation-check.json${tick}，发生在首个正式配对后，未改任务或产品策略。${fullDefinitionText}实际 wire 只记录工具名集合、序列化 schema 字节长度与选择关联；没有完整 wire schema 哈希时，不将“工具名相同/字节数相同”表述为 wire 定义逐字相同。schema 字节长度也不等于供应商计费 Token。

## 事后首轮局部诊断

这是观察到裁剪覆盖后新增的解释性诊断，**不是预先声明的主要指标**。仅取实际暴露裁剪的正式任务，在每组已保存 meter 账本中按序号选首个已结束的 assistant 供应商回执；不发送额外模型请求，不改变正式样本或整题指标。它只描述首轮 PA 请求，**不是整题节省，也不是 SWE 平均收益**。

${localTable}

${localChanges}

两组首轮缓存结构与输出不同，少发输入 Token 不保证费用下降；费用按各 case 配置估算，仍不是供应商账单。任务后续 worker/reviewer/维护调用及执行轨迹不包含在此局部表中，完整消耗以下面的整题配对与全角色结果为准。

## 配对总量与共同通过子集

下表只使用双方具有有效官方评分、双方至少发送过一个请求且输入回执完整的配对；不混入开发题、pilot 或无效 fixture。变化按 ${tick}1 - pruned / full${tick} 计算，负值显示为“增加”。零个配对显示不可计算，不能解释成节省 0%。

${table(["配对子集", "题数", "输入 Token F/P", "pruned输入变化（描述性）", "请求 F/P", "缓存输入 F/P", "输出 F/P", "配置估算 USD F/P"], comparisonRows)}

共同通过子集用于避免“更早失败所以少花 Token”的混淆，但仍是事后子集且每组只跑一次，不能据此认定质量保持不变或得到裁剪的因果效果。实际暴露子集样本尤其少，不能推广为 SWE 编码任务的平均收益。

正式阶段全部分配任务的成本口径（含失败与无效题已发生的请求，与上述有效配对口径分开）：

${table(["组", "请求", "输入 Token", "缓存输入 Token", "输出 Token", "配置估算 USD", "实际裁剪请求/全部"], formalTotals)}

## 全角色消耗与覆盖

${table(["组", "角色", "供应商请求", "输入 Token", "缓存输入 Token", "输出 Token", "序列化schema字节累计", "缩减selection/全部"], roleRows)}

worker/reviewer 原本绕过按任务裁剪，PA 遇到无法识别的文件动作、长问题、歧义或失败恢复也可能回退全部工具。因此 PA 初始工具减少不能等同于全链路减少；维护请求也计入端到端成本。各角色模型请求与应用 HTTP 尝试的对账明细保存在机器可读分析中。

## 全部授权额度与费用

${table(["run", "状态", "开发请求", "正式请求", "全部预留请求", "输入 Token", "缓存输入 Token", "输出 Token", "配置估算 USD", "传输状态"], runRows)}

本次新授权上限 **${n(budget.authorizedNewLimit)} 次**，跨 run 共预留 **${n(budget.reserved)} 次**、已记回执 **${n(budget.settled)} 次**，余量 **${n(budget.remaining)} 次**；v1 ${n(budget.priorReservedRequests)} 次 + 本 run ${n(budget.reservedThisRun)} 次，不能把各 run 额度重复当作 ${n(budget.authorizedNewLimit)} 次。此前独立 100 次授权已用 ${n(s.protocol.previousSeparateAuthorizationRequestsUsed)} 次，与本次新额度单列。

全部阶段合计输入 **${n(cost.inputTokens)}**、缓存输入 **${n(cost.cachedInputTokens)}**、输出 **${n(cost.outputTokens)} Token**，配置估算费用 **${usd(cost.estimatedUsd)}**。${incomplete.length ? `其中${incomplete.join("、")}回执不完整；已知下界分别为输入 ${n(cost.knownReceiptLowerBound.inputTokens)}、缓存输入 ${n(cost.knownReceiptLowerBound.cachedInputTokens)}、输出 ${n(cost.knownReceiptLowerBound.outputTokens)}，下界不能替代完整总量。` : "用量回执完整；缓存输入包含在总输入内。"}费用使用项目各 run 的模型价格配置和实际缓存回执估算，**不是供应商账单**。失败传输仍可能已有完整计费用量，保留其状态与数值，不因失败删除消费。

v1 账本模型字段的 ${tick}unknown${tick} 表示当时没有记录返回的模型标识，不表示请求被路由到“未知模型”；正式模型标识以 v2 正式 wire 回执为准。

## v1 → v2 协议变更与环境

v1 在正式模型执行前停止，仅保留开发试跑。每题所有角色合计 12 次不足以完成多轮修复；同时发现 SSE 终止回执误记、Git safe-directory 设置和现有中文 TaskGraph 对局部禁止修改措辞的只读误判。pvlib 开发环境还因 NumPy 兼容性导致官方标准补丁预检失败。v1 的所有消费和失败证据保留，未混入正式比较。

v2 在正式实验前把预算改为每题每组 ${n(plan.settings.perCaseTotalModelRequests)} 次，使用已通过官方标准补丁环境预检的 marshmallow 开发题、原冻结正式样本前 ${n(s.formalSelectedPairs)} 题。两组共同修正评测基础设施的 SSE 完结记账、Git safe-directory、请求/角色关联元数据；两组统一使用英文正向编码与英文委派提示，避开现有中文误分类。**没有修复生产 TaskGraph，也没有调优工具裁剪算法或根据正式结果改提示。**原始协议原因记录：${tick}${s.protocol.revisionReason ?? "未记录"}${tick}。

数据集 ${tick}${plan.dataset}${tick} 固定 revision ${tick}${plan.datasetRevision}${tick}，官方 harness 固定 commit ${tick}${plan.harnessCommit}${tick}；计划哈希 ${tick}${plan.planHash}${tick}。每个 case 使用全新应用数据库、空记忆、相同代码基线与本地依赖。隐藏答案、测试补丁和官方验收脚本隔离保存，不交给 Agent；工作树移除原 git 历史与远端，仅保留 base tree 和新建单提交，保留官方安装产物。两组共同使用评测专用 Sandbox/请求代理适配；网络关闭，/project 与 /testbed 敏感入口同步遮罩。Windows 上传的 eval.sh 与 patch.diff 只做 LF 规范化，未改变官方测试或评分逻辑。

fixture 的基线与标准补丁预检不发送模型请求。${n(invalidFixtures.length)} 道无效正式 fixture 不替换、不补题，不隐藏在结果外。以至少一次供应商请求确认应用已启动的 ${n(startedCases.length)} 个 task-arm 中，最终资源清理确认缺失 ${n(cleanupMissing.length)} 个；${cleanupMissing.length ? cleanupMissing.map(row => `\`${row.instanceId}/${row.arm}\``).join("、") + "。" : "全部确认清理。"}无效 fixture 在启动应用前退出，不当作清理确认缺失。

## 证据与复核

- [机器可读完整分析](${s.runId}-analysis.json)：每题、每角色、供应商回执完整性、官方质量、裁剪暴露和跨 run 账本对账；审计结果 ${tick}auditPassed=${s.auditPassed}${tick}。
- 本地原始证据：${tick}bench/swe/runs/${s.runId}/plan.json${tick}、${tick}finish.json${tick}、${tick}outcomes.json${tick}、${tick}meter/requests.jsonl${tick}、${tick}manipulation-check.json${tick}；环境预检：${tick}${s.fixturePreflightEvidence?.path ?? "未记录"}${tick}，SHA256 ${tick}${s.fixturePreflightEvidence?.sha256 ?? "未知"}${tick}。这些文件包含内部运行细节，不应直接作为完整公开数据集发布；不包含模型凭据。
- 报告只做本地读取，无付费请求。以下命令在 ${tick}D:\\gal\\personal-agent-swe-20261117${tick} 运行；E 盘发布副本仅包含 benchmark 文件，不含本实验 venv/runs，不能直接在发布副本执行这些命令：

\x60\x60\x60powershell
node scripts/swe-analysis.mjs --run-id ${s.runId}
node scripts/swe-write-report.mjs --run-id ${s.runId}
node scripts/swe-write-report.mjs --run-id ${s.runId} --write
\x60\x60\x60

未结束或审计失败时，生成器拒绝写正式报告；默认命令仅检查，显式 ${tick}--write${tick} 才更新 README 和分析 JSON。生产项目源码未因本实验改变；本次没有提交、推送或创建 PR。

官方方法：[SWE-bench Lite](https://www.swebench.com/lite.html)、[官方评测指南](https://www.swebench.com/SWE-bench/guides/evaluation/)、[固定数据集](https://huggingface.co/datasets/SWE-bench/SWE-bench_Lite/tree/${plan.datasetRevision})。
`;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  const unknown = args.filter((value, index) => value.startsWith("--") && !["--run-id", "--write", "--stdout"].includes(value));
  if (unknown.length) throw Error("Unknown argument: " + unknown.join(", "));
  const runId = args.includes("--run-id") ? args[args.indexOf("--run-id") + 1] : DEFAULT_RUN_ID;
  if (!/^[a-z0-9_.-]{1,80}$/.test(runId ?? "")) throw Error("Invalid run ID");
  const root = path.resolve(import.meta.dirname, "..");
  const input = loadReportInput(path.join(root, "bench/swe/runs", runId));
  const report = renderReport(input);
  if (args.includes("--stdout")) process.stdout.write(report);
  if (args.includes("--write")) {
    const reportDirectory = path.join(root, "docs/benchmarks/swe-20261117");
    fs.mkdirSync(reportDirectory, { recursive: true });
    fs.writeFileSync(path.join(reportDirectory, runId + "-analysis.json"), JSON.stringify(input.summary, null, 2) + "\n");
    fs.writeFileSync(path.join(reportDirectory, "README.md"), report);
  }
  if (!args.includes("--stdout")) console.log(JSON.stringify({
    runId, state: input.summary.state, auditPassed: input.summary.auditPassed,
    selectedFormalPairs: input.summary.formalSelectedPairs,
    validFormalPairs: input.summary.formalOfficiallyGradedPairs,
    providerBudget: input.summary.providerBudget,
    write: args.includes("--write"),
    reportBytes: Buffer.byteLength(report),
  }, null, 2));
}
